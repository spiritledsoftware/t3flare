// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalConsole:off -- local CLI onboarding helpers, not a Worker.
import { spawn } from "node:child_process";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import * as readline from "node:readline/promises";
import { DEFAULT_DEV_ENV_PATH, parseDevEnvValues, withDevEnvValues } from "../github-app.ts";

export { DEFAULT_DEV_ENV_PATH };

export const REPO_ROOT = resolve(import.meta.dirname, "../../..");
export const INFRA_DIR = join(REPO_ROOT, "infra");
export const ENVIRONMENT_DIR = join(REPO_ROOT, "apps/environment");

export const CANONICAL_REPO = "spiritledsoftware/t3flare";
export const CANONICAL_GIT_URL = `https://github.com/${CANONICAL_REPO}.git`;

export interface OnboardIO {
  readonly json: boolean;
  readonly nonInteractive: boolean;
  readonly isInteractive: boolean;
  /** Informational line: goes to stderr in `--json` mode, stdout otherwise. */
  readonly info: (message: string) => void;
  /** Always goes to stderr (progress, warnings, prompts). */
  readonly warn: (message: string) => void;
  /** Always goes to stderr. */
  readonly error: (message: string) => void;
  /** Emits the single structured JSON payload on stdout. */
  readonly writeJson: (value: unknown) => void;
}

export const createOnboardIO = (options: {
  readonly json: boolean;
  readonly nonInteractive: boolean;
  readonly stdout?: (chunk: string) => void;
  readonly stderr?: (chunk: string) => void;
  readonly isTTY?: boolean;
}): OnboardIO => {
  const writeOut = options.stdout ?? ((chunk: string) => process.stdout.write(chunk));
  const writeErr = options.stderr ?? ((chunk: string) => process.stderr.write(chunk));
  const isTTY = options.isTTY ?? Boolean(process.stdin.isTTY && (process.stderr.isTTY || process.stdout.isTTY));
  return {
    json: options.json,
    nonInteractive: options.nonInteractive,
    isInteractive: !options.nonInteractive && isTTY,
    info: (message: string) => {
      if (options.json) writeErr(`${message}\n`);
      else writeOut(`${message}\n`);
    },
    warn: (message: string) => writeErr(`${message}\n`),
    error: (message: string) => writeErr(`${message}\n`),
    writeJson: (value: unknown) => writeOut(`${JSON.stringify(value, null, 2)}\n`),
  };
};

/** Whether any CI environment variable is set (`CI` non-empty). */
export const isCiEnvironment = (env: Readonly<Record<string, string | undefined>> = process.env): boolean => {
  const raw = env.CI;
  return typeof raw === "string" && raw.trim() !== "";
};

/** Whether a single-quoted assignment in `dev.env` spans into the next line. */
const quotesOpen = (assignment: string): boolean => {
  const value = assignment.slice(assignment.indexOf("=") + 1);
  return (value.replaceAll("'\\''", "").split("'").length - 1) % 2 === 1;
};

/**
 * Removes assignments for `keys` from a `dev.env` file while preserving all unrelated lines, comments,
 * and multi-line single-quoted values.
 */
export const withoutDevEnvKeys = (text: string, keys: ReadonlyArray<string>): string => {
  if (text === "" || keys.length === 0) return text;
  const remove = new Set(keys);
  const lines = text.replace(/\n$/, "").split("\n");
  const out: string[] = [];

  for (let at = 0; at < lines.length; at++) {
    const line = lines[at] ?? "";
    const name = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=/.exec(line)?.[1];
    if (name === undefined || !remove.has(name)) {
      out.push(line);
      continue;
    }
    for (let assignment = line; quotesOpen(assignment) && at + 1 < lines.length;) {
      at++;
      assignment = `${assignment}\n${lines[at] ?? ""}`;
    }
  }

  return out.length === 0 ? "" : `${out.join("\n")}\n`;
};

/** Reads and parses `~/.config/t3flare/dev.env` (missing file returns empty values). */
export const readDevEnvFile = async (
  devEnvPath: string = DEFAULT_DEV_ENV_PATH,
): Promise<{ readonly raw: string; readonly values: Record<string, string> }> => {
  const raw = await readFile(devEnvPath, "utf8").catch(() => "");
  return { raw, values: parseDevEnvValues(raw) };
};

/**
 * Updates `~/.config/t3flare/dev.env` (`0600`), setting `set` keys and removing `unset` keys while
 * preserving every unrelated existing key and comment.
 */
export const updateDevEnvFile = async (options: {
  readonly devEnvPath?: string | undefined;
  readonly set?: Readonly<Record<string, string>> | undefined;
  readonly unset?: ReadonlyArray<string> | undefined;
}): Promise<string> => {
  const targetPath = options.devEnvPath ?? DEFAULT_DEV_ENV_PATH;
  await mkdir(dirname(targetPath), { recursive: true });
  const before = await readFile(targetPath, "utf8").catch(() => "");
  let next = options.unset && options.unset.length > 0 ? withoutDevEnvKeys(before, options.unset) : before;
  if (options.set && Object.keys(options.set).length > 0) {
    next = withDevEnvValues(next, options.set);
  }
  await writeFile(targetPath, next, { mode: 0o600 });
  await chmod(targetPath, 0o600);
  return targetPath;
};

/** Parses `owner/name` from a GitHub HTTPS or SSH git remote URL. */
export const parseGitHubRepoFromRemote = (remoteUrl: string): string | undefined => {
  const trimmed = remoteUrl.trim();
  if (trimmed === "") return undefined;
  const patterns = [
    /^https?:\/\/(?:[^@/\s]+@)?github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/i,
    /^git@github\.com:([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?$/i,
    /^ssh:\/\/git@github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(trimmed);
    if (match?.[1] && match[2]) {
      return `${match[1]}/${match[2]}`;
    }
  }
  return undefined;
};

export interface ProdStagePaths {
  readonly accessFile: string;
  readonly envFile: string;
}

export const prodStagePaths = (repoRoot: string = REPO_ROOT): ProdStagePaths => {
  const stagesDir = join(repoRoot, "apps/environment/.alchemy/stages");
  return {
    accessFile: join(stagesDir, "prod.access.json"),
    envFile: join(stagesDir, "prod.env.json"),
  };
};

export interface ProdCredentials {
  readonly url: string;
  readonly host: string;
  readonly settingsMcpUrl: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly adminToken: string;
}

/**
 * Loads live `prod` URL, Access service token credentials, and `T3FLARE_ADMIN_TOKEN` from
 * `apps/environment/.alchemy/stages/prod.access.json` and `prod.env.json` (with env overrides).
 */
export const readProdCredentials = async (options?: {
  readonly repoRoot?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}): Promise<ProdCredentials> => {
  const env = options?.env ?? process.env;
  const paths = prodStagePaths(options?.repoRoot ?? REPO_ROOT);

  let accessData: {
    readonly url?: string;
    readonly settingsMcpUrl?: string;
    readonly clientId?: string;
    readonly clientSecret?: string;
  } = {};
  try {
    accessData = JSON.parse(await readFile(paths.accessFile, "utf8")) as typeof accessData;
  } catch {
    if (!env.T3_URL || !env.T3FLARE_ACCESS_CLIENT_ID || !env.T3FLARE_ACCESS_CLIENT_SECRET) {
      throw new Error(
        `No deployed prod credentials found at ${paths.accessFile}. Deploy prod first with \`pnpm onboard deploy\`.`,
      );
    }
  }

  let envData: { readonly T3FLARE_ADMIN_TOKEN?: string } = {};
  try {
    envData = JSON.parse(await readFile(paths.envFile, "utf8")) as typeof envData;
  } catch {
    if (!env.T3FLARE_ADMIN_TOKEN) {
      throw new Error(
        `No prod stage tokens found at ${paths.envFile}. Deploy prod from this checkout first with \`pnpm onboard deploy\`.`,
      );
    }
  }

  const url = (env.T3_URL ?? accessData.url ?? "").trim();
  const clientId = (env.T3FLARE_ACCESS_CLIENT_ID ?? accessData.clientId ?? "").trim();
  const clientSecret = (env.T3FLARE_ACCESS_CLIENT_SECRET ?? accessData.clientSecret ?? "").trim();
  const adminToken = (env.T3FLARE_ADMIN_TOKEN ?? envData.T3FLARE_ADMIN_TOKEN ?? "").trim();

  if (!url) throw new Error("prod URL is missing from prod.access.json.");
  if (!clientId || !clientSecret)
    throw new Error("Access service token credentials are missing from prod.access.json.");
  if (!adminToken) throw new Error("T3FLARE_ADMIN_TOKEN is missing from prod.env.json.");

  const parsed = new URL(url);
  const host = parsed.host;
  const settingsMcpUrl = accessData.settingsMcpUrl ?? `https://${host}/_t3flare/mcp`;

  return {
    url: parsed.origin,
    host,
    settingsMcpUrl,
    clientId,
    clientSecret,
    adminToken,
  };
};

export interface AdminResponse {
  readonly status: number;
  readonly text: string;
  readonly json: unknown;
}

/** Sends an authenticated admin/settings API request to `prod` using Access service token + admin bearer token. */
export const prodAdminRequest = async (
  creds: ProdCredentials,
  method: "GET" | "POST",
  pathname: string,
  body?: unknown,
  fetchImpl: typeof globalThis.fetch = fetch,
): Promise<AdminResponse> => {
  const response = await fetchImpl(new URL(pathname, creds.url), {
    method,
    redirect: "manual",
    headers: {
      "cf-access-client-id": creds.clientId,
      "cf-access-client-secret": creds.clientSecret,
      authorization: `Bearer ${creds.adminToken}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: response.status, text, json };
};

export interface SpawnCaptureResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs a child process and captures stdout and stderr without polluting the parent's streams. */
export const spawnCapture = (
  command: string,
  args: ReadonlyArray<string>,
  options?: {
    readonly cwd?: string | undefined;
    readonly env?: Readonly<Record<string, string | undefined>> | undefined;
    readonly input?: string | undefined;
  },
): Promise<SpawnCaptureResult> =>
  new Promise((resolvePromise) => {
    const child = spawn(command, [...args], {
      cwd: options?.cwd,
      env: options?.env ? { ...process.env, ...options.env } : process.env,
      stdio: [options?.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", (err) => {
      resolvePromise({ status: 127, stdout, stderr: stderr || err.message });
    });
    child.on("close", (code) => {
      resolvePromise({ status: code ?? 1, stdout, stderr });
    });
    if (options?.input !== undefined && child.stdin) {
      child.stdin.end(options.input);
    }
  });

/**
 * Runs a child process streaming output live to the user.
 * In `--json` mode, child stdout is redirected to `process.stderr` so parent stdout stays strictly valid JSON.
 */
export const spawnStreaming = (
  command: string,
  args: ReadonlyArray<string>,
  options: {
    readonly cwd?: string | undefined;
    readonly env?: Readonly<Record<string, string | undefined>> | undefined;
    readonly json: boolean;
    readonly input?: string | undefined;
  },
): Promise<{ readonly status: number; readonly output: string }> =>
  new Promise((resolvePromise) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env ? { ...process.env, ...options.env } : process.env,
      stdio: [options.input !== undefined ? "pipe" : "inherit", "pipe", "pipe"],
    });
    let output = "";
    const outStream = options.json ? process.stderr : process.stdout;
    child.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      outStream.write(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      process.stderr.write(chunk);
    });
    child.on("error", (err) => {
      process.stderr.write(`Failed to start ${command}: ${err.message}\n`);
      resolvePromise({ status: 127, output: output || err.message });
    });
    child.on("close", (code) => {
      resolvePromise({ status: code ?? 1, output });
    });
    if (options.input !== undefined && child.stdin) {
      child.stdin.end(options.input);
    }
  });

/** Validates that a URL uses an http(s) scheme before handing it to an OS browser opener. */
export const parseSafeBrowserUrl = (url: string): string | null => {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.toString();
  } catch {
    return null;
  }
};

/** Opens a URL in the user's browser on a best-effort basis without blocking. */
export const openUrlInBrowser = (url: string): void => {
  const safeUrl = parseSafeBrowserUrl(url);
  if (safeUrl === null) return;
  const child =
    process.platform === "darwin"
      ? spawn("open", [safeUrl], { stdio: "ignore", detached: true })
      : process.platform === "win32"
        ? spawn("rundll32.exe", ["url.dll,FileProtocolHandler", safeUrl], { stdio: "ignore", detached: true })
        : spawn("xdg-open", [safeUrl], { stdio: "ignore", detached: true });
  child.on("error", () => undefined).unref();
};

/** Prompts the user for a line of input on stderr (never polluting stdout). */
export const promptLine = async (question: string, defaultValue?: string): Promise<string> => {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    const suffix = defaultValue ? ` [${defaultValue}]` : "";
    const answer = (await rl.question(`${question}${suffix}: `)).trim();
    return answer === "" ? (defaultValue ?? "") : answer;
  } finally {
    rl.close();
  }
};

/** Prompts the user for a yes/no confirmation on stderr. */
export const promptConfirm = async (question: string, defaultYes = true): Promise<boolean> => {
  const hint = defaultYes ? "[Y/n]" : "[y/N]";
  const answer = (await promptLine(`${question} ${hint}`)).toLowerCase();
  if (answer === "") return defaultYes;
  return answer === "y" || answer === "yes";
};

/**
 * Prompts the user for a secret on a TTY without echoing characters.
 * Never prints or logs the entered secret.
 */
export const promptSecret = (question: string): Promise<string> =>
  new Promise((resolvePromise, rejectPromise) => {
    if (!process.stdin.isTTY) {
      rejectPromise(new Error("Cannot read secret interactively without a TTY. Pass a secret file flag instead."));
      return;
    }
    process.stderr.write(`${question}: `);
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");

    let value = "";
    const cleanup = () => {
      stdin.off("data", onData);
      stdin.setRawMode(Boolean(wasRaw));
      stdin.pause();
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\u0003") {
          cleanup();
          process.stderr.write("\n");
          rejectPromise(new Error("Cancelled."));
          return;
        }
        if (ch === "\r" || ch === "\n") {
          cleanup();
          process.stderr.write("\n");
          resolvePromise(value.trim());
          return;
        }
        if (ch === "\u007f" || ch === "\b") {
          value = value.slice(0, -1);
          continue;
        }
        value += ch;
      }
    };
    stdin.on("data", onData);
  });

/** Reads and trims a secret from a local file without ever echoing its contents in errors. */
export const readTrimmedSecretFile = async (filePath: string, label: string): Promise<string> => {
  let content: string;
  try {
    content = await readFile(filePath, "utf8");
  } catch (error) {
    throw new Error(
      `Could not read ${label} file "${filePath}": ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const trimmed = content.trim();
  if (trimmed === "") {
    throw new Error(`${label} file "${filePath}" is empty.`);
  }
  return trimmed;
};

export interface McpSnippets {
  readonly url: string;
  readonly t3Code: string;
  readonly claudeCode: string;
  readonly codexToml: string;
  readonly cursorJson: string;
}

/**
 * Generates ready-to-paste `t3flare-settings` MCP snippets for T3 Code, Claude Code, Codex, and Cursor.
 * Always uses the bare `https://<host>/_t3flare/mcp` URL (never `?elicitation_mode=`).
 */
export const buildMcpSnippets = (host: string): McpSnippets => {
  const cleanHost = host
    .trim()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "");
  const url = `https://${cleanHost}/_t3flare/mcp`;
  return {
    url,
    t3Code: JSON.stringify({ name: "t3flare-settings", server: { url, enabled: true } }, null, 2),
    claudeCode: `claude mcp add --transport http t3flare-settings ${url}`,
    codexToml: `[mcp_servers.t3flare-settings]\nurl = "${url}"`,
    cursorJson: JSON.stringify({ mcpServers: { "t3flare-settings": { url } } }, null, 2),
  };
};
