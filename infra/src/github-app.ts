// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalTimers:off globalDate:off -- local CLI/onboarding helpers, not a Worker.
// Reusable GitHub App registration, dev.env credential persistence, idempotency checks, and installation polling
// shared by `infra/github-app-setup.ts` and `pnpm onboard github-app`.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { GitHubApp } from "@t3flare/github-app/app";
import { GITHUB_APP_PERMISSIONS } from "@t3flare/github-app/permissions";

/** Where a workstation keeps its deploy secrets (docs/deploy.md). */
export const DEFAULT_DEV_ENV_PATH = join(homedir(), ".config", "t3flare", "dev.env");

/** The app's homepage. */
export const GITHUB_APP_HOMEPAGE = "https://github.com/spiritledsoftware/t3flare";

/** GitHub enforces a 34-character maximum on GitHub App names. */
export const GITHUB_APP_NAME_MAX_LENGTH = 34;

/** GitHub allows an hour between registration and code exchange. */
const REGISTRATION_TIMEOUT_MS = 60 * 60_000;

/** Default polling cadence and timeout when waiting for the user to install the app. */
export const DEFAULT_POLL_INTERVAL_MS = 2_000;
export const DEFAULT_POLL_TIMEOUT_MS = 15 * 60_000;

/**
 * The manifest GitHub registers the app from: public (so it can be installed on the owner's organizations too), with
 * `GITHUB_APP_PERMISSIONS`, no webhook of its own (Triggers make repo webhooks instead, ADR-0049), and back to the setup
 * once registered.
 */
export const githubAppManifest = (options: {
  readonly name: string;
  readonly homepage: string;
  readonly redirect: string;
}) => ({
  name: options.name,
  url: options.homepage,
  redirect_url: options.redirect,
  public: true,
  default_permissions: GITHUB_APP_PERMISSIONS,
  default_events: [],
});

/** The manifest the setup posts to GitHub. */
export type GitHubAppManifest = ReturnType<typeof githubAppManifest>;

/** The shape of a registration's `code` as GitHub hands it out (hex today); anything else is refused. */
const MANIFEST_CODE = /^[A-Za-z0-9_-]{1,128}$/;

/** Whether `code`, from the browser's way back, is one GitHub could have handed out. */
export const isManifestCode = (code: string): boolean => MANIFEST_CODE.test(code);

/**
 * The endpoint that hands over the app registered under `code`. The code arrives on the setup's local page from the
 * browser, so it is checked and encoded before it goes into a URL path.
 */
export const manifestConversionUrl = (code: string): string => {
  if (!MANIFEST_CODE.test(code)) throw new Error("GitHub's registration code is not one it hands out");

  return `https://api.github.com/app-manifests/${encodeURIComponent(code)}/conversions`;
};

/**
 * Computes the default GitHub App name `t3flare-<login>` (or `t3flare-<login>-<suffix>` when avoiding a collision),
 * normalized to lowercase `[a-z0-9-]` and bounded to GitHub's 34-character limit.
 */
export const defaultGitHubAppName = (login: string, suffix?: string): string => {
  const cleanLogin = login
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9-]+/g, "-")
    .replaceAll(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  const cleanSuffix = (suffix ?? "")
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "");

  const base = cleanLogin === "" ? "t3flare" : `t3flare-${cleanLogin}`;
  if (cleanSuffix === "") {
    return base.slice(0, GITHUB_APP_NAME_MAX_LENGTH).replace(/-+$/g, "");
  }

  const tail = `-${cleanSuffix}`;
  const maxPrefix = Math.max(1, GITHUB_APP_NAME_MAX_LENGTH - tail.length);
  const prefix = base.slice(0, maxPrefix).replace(/-+$/g, "");
  return `${prefix}${tail}`;
};

/**
 * Picks an available GitHub App name.
 * If `preferredName` is explicitly provided, uses it verbatim; otherwise starts with `t3flare-<login>` and appends a
 * short collision suffix if `GET /apps/<slug>` reports the name is already taken.
 */
export const pickAvailableAppName = async (options: {
  readonly login?: string | undefined;
  readonly preferredName?: string | undefined;
  readonly fetch?: ((url: string, init: RequestInit) => Promise<Response>) | undefined;
  readonly randomSuffix?: (() => string) | undefined;
  readonly maxAttempts?: number | undefined;
}): Promise<string> => {
  const preferred = options.preferredName?.trim();
  if (preferred !== undefined && preferred !== "") return preferred;

  const doFetch = options.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
  const nextSuffix = options.randomSuffix ?? (() => randomBytes(2).toString("hex"));
  const maxAttempts = options.maxAttempts ?? 5;
  const login = options.login ?? "";

  let candidate = defaultGitHubAppName(login);
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const response = await doFetch(`https://api.github.com/apps/${encodeURIComponent(candidate)}`, {
        method: "GET",
        headers: {
          accept: "application/vnd.github+json",
          "user-agent": "t3flare",
          "x-github-api-version": "2022-11-28",
        },
      });
      if (response.status === 404) return candidate;
      if (response.status !== 200) return candidate;
    } catch {
      return candidate;
    }
    candidate = defaultGitHubAppName(login, nextSuffix());
  }

  return candidate;
};

/** `value` as one single-quoted shell word, whatever it holds (line breaks included). */
const shellWord = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

/**
 * Whether `assignment` (`NAME=value`, maybe over several lines) leaves a single quote open, so bash reads its value on
 * into the next line.
 */
const quotesOpen = (assignment: string): boolean => {
  const value = assignment.slice(assignment.indexOf("=") + 1);

  // The quotes of `'\''` cancel out; what is left counts once per quote bash sees.
  return (value.replaceAll("'\\''", "").split("'").length - 1) % 2 === 1;
};

/**
 * `text`, a dev.env that `set -a; . dev.env` loads, with `values` set: each assignment it had replaced where it was (all
 * of its lines), the others added at its end, every value single-quoted. Every other line is kept as it is.
 */
export const withDevEnvValues = (text: string, values: Readonly<Record<string, string>>): string => {
  const lines = text === "" ? [] : text.replace(/\n$/, "").split("\n");
  const out: string[] = [];
  const written = new Set<string>();

  for (let at = 0; at < lines.length; at++) {
    const line = lines[at] ?? "";
    const name = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=/.exec(line)?.[1];

    if (name === undefined || !(name in values)) {
      out.push(line);

      continue;
    }

    // Skip the rest of a value that runs over several lines.
    for (let assignment = line; quotesOpen(assignment) && at + 1 < lines.length;) {
      at++;
      assignment = `${assignment}\n${lines[at] ?? ""}`;
    }

    if (!written.has(name)) out.push(`${name}=${shellWord(values[name] ?? "")}`);

    written.add(name);
  }

  for (const [name, value] of Object.entries(values)) {
    if (!written.has(name)) out.push(`${name}=${shellWord(value)}`);
  }

  return `${out.join("\n")}\n`;
};

/** Unquotes a shell value written by `withDevEnvValues` (single-quoted with `'\''`, double-quoted, or bare). */
const unquoteShellValue = (raw: string): string => {
  if (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2) {
    return raw.slice(1, -1).replaceAll("'\\''", "'");
  }
  if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
    return raw.slice(1, -1).replaceAll('\\"', '"').replaceAll("\\n", "\n");
  }
  return raw.trim();
};

/**
 * Parses `NAME=value` assignments from a `dev.env` file, including multiline single-quoted PEM keys written by
 * `withDevEnvValues`.
 */
export const parseDevEnvValues = (text: string): Record<string, string> => {
  const lines = text === "" ? [] : text.replace(/\n$/, "").split("\n");
  const values: Record<string, string> = {};

  for (let at = 0; at < lines.length; at++) {
    const line = lines[at] ?? "";
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (match === null) continue;

    const name = match[1];
    if (name === undefined) continue;

    let assignment = line;
    while (quotesOpen(assignment) && at + 1 < lines.length) {
      at++;
      assignment = `${assignment}\n${lines[at] ?? ""}`;
    }

    const raw = assignment.slice(assignment.indexOf("=") + 1);
    values[name] = unquoteShellValue(raw);
  }

  return values;
};

/** Status of existing GitHub App credentials checked before starting a new registration. */
export type ExistingGitHubAppStatus =
  | { readonly status: "missing" }
  | {
      readonly status: "ready";
      readonly appId: string;
      readonly appAccount: string | undefined;
      readonly accounts: ReadonlyArray<string>;
      readonly problems: ReadonlyArray<string>;
    }
  | {
      readonly status: "uninstalled";
      readonly appId: string;
      readonly appAccount: string | undefined;
      readonly problems: ReadonlyArray<string>;
    }
  | {
      readonly status: "invalid";
      readonly appId: string;
      readonly problems: ReadonlyArray<string>;
    };

/**
 * Checks whether existing GitHub App credentials are valid and already have at least one active installation
 * (personal or org), allowing `github-app:setup` and `pnpm onboard github-app` to short-circuit idempotently.
 */
export const checkExistingGitHubApp = async (options: {
  readonly appId?: string | undefined;
  readonly privateKey?: string | undefined;
  readonly fetch?: ((url: string, init: RequestInit) => Promise<Response>) | undefined;
  readonly now?: (() => number) | undefined;
}): Promise<ExistingGitHubAppStatus> => {
  const appId = options.appId?.trim();
  const privateKey = options.privateKey?.trim();
  if (!appId || !privateKey) return { status: "missing" };

  const doFetch = options.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
  const now = options.now ?? (() => Date.now());

  const installed = await new GitHubApp({
    appId,
    privateKey: options.privateKey ?? privateKey,
    fetch: doFetch,
    now,
  }).tokens();

  const accounts = Object.keys(installed.byAccount).sort();
  if (accounts.length > 0) {
    return {
      status: "ready",
      appId,
      appAccount: installed.appAccount,
      accounts,
      problems: installed.problems,
    };
  }

  if (installed.appAccount !== undefined) {
    return {
      status: "uninstalled",
      appId,
      appAccount: installed.appAccount,
      problems: installed.problems,
    };
  }

  return {
    status: "invalid",
    appId,
    problems: installed.problems,
  };
};

export type PollInstallationOptions = {
  readonly appId: string;
  readonly privateKey: string;
  readonly intervalMs?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly fetch?: ((url: string, init: RequestInit) => Promise<Response>) | undefined;
  readonly now?: (() => number) | undefined;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
  readonly onPoll?: ((attempt: number, problems: ReadonlyArray<string>) => void) | undefined;
  readonly signal?: AbortSignal | undefined;
};

export type PollInstallationResult = {
  readonly accounts: ReadonlyArray<string>;
  readonly appAccount: string | undefined;
  readonly problems: ReadonlyArray<string>;
};

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Polls GitHub every `intervalMs` (default 2s) until the app has at least one active installation (personal OR org)
 * that successfully mints an installation token.
 */
export const pollForInstallation = async (options: PollInstallationOptions): Promise<PollInstallationResult> => {
  const intervalMs = options.intervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_POLL_TIMEOUT_MS;
  const doFetch = options.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? defaultSleep;
  const deadline = now() + timeoutMs;

  let attempt = 0;
  for (;;) {
    if (options.signal?.aborted) {
      throw new Error("Aborted while waiting for a GitHub App installation.");
    }

    attempt++;
    // Fresh instance per poll: GitHubApp caches installation lists and failures across calls.
    const installed = await new GitHubApp({
      appId: options.appId,
      privateKey: options.privateKey,
      fetch: doFetch,
      now,
    }).tokens();

    const accounts = Object.keys(installed.byAccount).sort();
    if (accounts.length > 0) {
      return {
        accounts,
        appAccount: installed.appAccount,
        problems: installed.problems,
      };
    }

    options.onPoll?.(attempt, installed.problems);

    const remaining = deadline - now();
    if (remaining <= 0) {
      throw new Error(
        `Timed out after ${Math.round(timeoutMs / 1000)} s waiting for a GitHub App installation on a personal or organization account.`,
      );
    }

    await sleep(Math.min(intervalMs, remaining));
  }
};

/** Writes `T3FLARE_GITHUB_APP_ID` and `T3FLARE_GITHUB_APP_PRIVATE_KEY` to `dev.env` (`0600`). */
export const storeGitHubAppCredentials = async (options: {
  readonly appId: string;
  readonly privateKey: string;
  readonly devEnvPath?: string | undefined;
}): Promise<string> => {
  const targetPath = options.devEnvPath ?? DEFAULT_DEV_ENV_PATH;
  const values = {
    T3FLARE_GITHUB_APP_ID: options.appId,
    T3FLARE_GITHUB_APP_PRIVATE_KEY: options.privateKey,
  };

  await mkdir(dirname(targetPath), { recursive: true });
  const before = await readFile(targetPath, "utf8").catch(() => "");
  await writeFile(targetPath, withDevEnvValues(before, values), { mode: 0o600 });
  await chmod(targetPath, 0o600);
  return targetPath;
};

/** Fetches the active GitHub login via `gh api user --jq .login`, returning `undefined` if unavailable. */
export const resolveGitHubLogin = (): Promise<string | undefined> =>
  new Promise((resolve) => {
    const child = spawn("gh", ["api", "user", "--jq", ".login"], { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
    child.on("error", () => resolve(undefined));
    child.on("close", (code) => {
      const trimmed = out.trim();
      resolve(code === 0 && trimmed !== "" ? trimmed : undefined);
    });
  });

/** The app GitHub made from the manifest, as its conversion endpoint answers. */
type RegisteredApp = {
  readonly id: number;
  readonly slug: string;
  readonly pem: string;
  readonly html_url: string;
  readonly owner: { readonly login: string; readonly type?: string } | null;
};

const appSettingsUrl = (app: RegisteredApp): string =>
  app.owner?.type === "Organization"
    ? `https://github.com/organizations/${app.owner.login}/settings/apps/${app.slug}`
    : `https://github.com/settings/apps/${app.slug}`;

const openUrlInBrowser = (url: string): void => {
  const opener = process.platform === "darwin" ? "open" : "xdg-open";
  spawn(opener, [url], { stdio: "ignore", detached: true })
    .on("error", () => undefined)
    .unref();
};

const manifestPage = (action: string, manifest: GitHubAppManifest): string => `<!doctype html>
<meta charset="utf-8"><title>t3flare's GitHub App</title>
<form id="register" action="${action}" method="post">
  <input type="hidden" name="manifest" value="${JSON.stringify(manifest).replaceAll("&", "&amp;").replaceAll('"', "&quot;")}">
  <p>Taking you to GitHub to register the app&hellip; <button>Continue</button></p>
</form>
<script>document.getElementById("register").submit();</script>`;

export type RunGitHubAppSetupOptions = {
  readonly name?: string | undefined;
  readonly force?: boolean | undefined;
  readonly nonInteractive?: boolean | undefined;
  readonly openBrowser?: boolean | undefined;
  readonly devEnvPath?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly log?: ((message: string) => void) | undefined;
  readonly onUrl?: ((kind: "register" | "install", url: string) => void) | undefined;
  readonly pollIntervalMs?: number | undefined;
  readonly pollTimeoutMs?: number | undefined;
  readonly fetch?: ((url: string, init: RequestInit) => Promise<Response>) | undefined;
  readonly resolveLogin?: (() => Promise<string | undefined>) | undefined;
};

export type GitHubAppSetupResult = {
  readonly skipped: boolean;
  readonly appId: string;
  readonly appName?: string | undefined;
  readonly slug?: string | undefined;
  readonly htmlUrl?: string | undefined;
  readonly settingsUrl?: string | undefined;
  readonly appAccount: string | undefined;
  readonly accounts: ReadonlyArray<string>;
  readonly devEnvPath: string;
};

/**
 * Runs the full idempotent GitHub App setup flow:
 * 1. Short-circuits if valid credentials + an active installation already exist (unless `force: true`).
 * 2. Registers a new app named `t3flare-<github-login>` (with collision suffix fallback) via GitHub's manifest flow.
 * 3. Writes `T3FLARE_GITHUB_APP_ID` and `T3FLARE_GITHUB_APP_PRIVATE_KEY` only to `~/.config/t3flare/dev.env` (`0600`).
 * 4. Polls every ~2s until any active personal or organization installation is detected.
 */
export const runGitHubAppSetup = async (options: RunGitHubAppSetupOptions = {}): Promise<GitHubAppSetupResult> => {
  const devEnvPath = options.devEnvPath ?? DEFAULT_DEV_ENV_PATH;
  const log = options.log ?? (() => undefined);
  const doFetch = options.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
  const shouldOpenBrowser = options.openBrowser ?? !options.nonInteractive;

  if (!options.force) {
    const devEnvText = await readFile(devEnvPath, "utf8").catch(() => "");
    const devEnvValues = parseDevEnvValues(devEnvText);
    const env = options.env ?? process.env;
    const existingAppId = env.T3FLARE_GITHUB_APP_ID || devEnvValues.T3FLARE_GITHUB_APP_ID;
    const existingPrivateKey = env.T3FLARE_GITHUB_APP_PRIVATE_KEY || devEnvValues.T3FLARE_GITHUB_APP_PRIVATE_KEY;

    const existing = await checkExistingGitHubApp({
      appId: existingAppId,
      privateKey: existingPrivateKey,
      fetch: doFetch,
    });

    if (existing.status === "ready") {
      log(
        `GitHub App ${existing.appId} is already configured and installed on ${existing.accounts.join(", ")}. Pass --force to register a new app.`,
      );
      return {
        skipped: true,
        appId: existing.appId,
        appAccount: existing.appAccount,
        accounts: existing.accounts,
        devEnvPath,
      };
    }
  }

  const login = await (options.resolveLogin ?? resolveGitHubLogin)();
  const appName = await pickAvailableAppName({
    login,
    preferredName: options.name,
    fetch: doFetch,
  });

  const state = randomBytes(16).toString("hex");
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  // SAFETY: a server listening on a TCP port has an address with a port.
  const { port } = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${port}`;
  const manifest = githubAppManifest({
    name: appName,
    homepage: GITHUB_APP_HOMEPAGE,
    redirect: `${origin}/registered`,
  });
  const action = `https://github.com/settings/apps/new?state=${state}`;

  const codePromise = new Promise<string>((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error("GitHub did not send the browser back within the hour")),
      REGISTRATION_TIMEOUT_MS,
    );

    server.on("request", (request, response) => {
      const url = new URL(request.url ?? "/", origin);

      if (url.pathname === "/") {
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        response.end(manifestPage(action, manifest));
        return;
      }

      const given = url.searchParams.get("code");
      if (
        url.pathname !== "/registered" ||
        url.searchParams.get("state") !== state ||
        given === null ||
        !isManifestCode(given)
      ) {
        response.writeHead(404).end();
        return;
      }

      response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      response.end("The GitHub App is registered. Go back to the terminal.");
      clearTimeout(timeout);
      resolve(given);
    });
  });

  const registerUrl = `${origin}/`;
  log(`Register the GitHub App "${appName}" in your browser:`);
  log(`\n  ${registerUrl}\n`);
  options.onUrl?.("register", registerUrl);
  if (shouldOpenBrowser) openUrlInBrowser(registerUrl);

  let code: string;
  try {
    code = await codePromise;
  } finally {
    server.close();
  }

  const conversion = await doFetch(manifestConversionUrl(code), {
    method: "POST",
    headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
  });
  if (!conversion.ok) {
    throw new Error(`GitHub did not hand the app over (${conversion.status})`);
  }

  // SAFETY: GitHub's documented answer to a manifest's conversion.
  const app = (await conversion.json()) as RegisteredApp;
  log(`Registered ${app.html_url} (app ID ${app.id}).`);

  await storeGitHubAppCredentials({
    appId: String(app.id),
    privateKey: app.pem,
    devEnvPath,
  });
  log(`Wrote T3FLARE_GITHUB_APP_ID and T3FLARE_GITHUB_APP_PRIVATE_KEY into ${devEnvPath}.`);

  const installUrl = `https://github.com/apps/${app.slug}/installations/new`;
  log(
    "\nInstall the GitHub App on your personal account or organization, choosing the repositories the cloud should work on:",
  );
  log(`\n  ${installUrl}\n`);
  options.onUrl?.("install", installUrl);
  if (shouldOpenBrowser) openUrlInBrowser(installUrl);

  log("Waiting for an active installation (polling every 2s)...");
  const installed = await pollForInstallation({
    appId: String(app.id),
    privateKey: app.pem,
    intervalMs: options.pollIntervalMs,
    timeoutMs: options.pollTimeoutMs,
    fetch: doFetch,
  });

  log(`Installed on ${installed.accounts.join(", ")}: a GitHub token was minted for each.`);

  const settings = appSettingsUrl(app);
  log(
    `\nDone. Repos can be added to the installation later in GitHub's settings (Settings → Applications → ${app.slug} → Configure).`,
  );
  log(
    `Optional: give the app t3flare's logo, docs/assets/t3flare-app-icon.png, under Display information at ${settings}.`,
  );

  return {
    skipped: false,
    appId: String(app.id),
    appName,
    slug: app.slug,
    htmlUrl: app.html_url,
    settingsUrl: settings,
    appAccount: installed.appAccount,
    accounts: installed.accounts,
    devEnvPath,
  };
};
