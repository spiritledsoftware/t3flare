// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalTimers:off globalDate:off -- local CLI Cloudflare OAuth & probe helpers, not a Worker.
import { join } from "node:path";
import { parseArgs } from "node:util";
import { CLOUDFLARE_AUTH_PROVIDER_NAME } from "@alchemy.run/cloudflare/Auth/AuthConfig";
import * as CloudflareOAuthClient from "@alchemy.run/cloudflare/Auth/OAuthClient";
import { ALL_SCOPE_IDS, OFFLINE_ACCESS_SCOPE } from "@alchemy.run/cloudflare/Auth/OAuthScopes";
import { clearStoreCredentials } from "@alchemy.run/cloudflare/StateStore/CredentialsFile";
import { CredentialsStore, CredentialsStoreLive } from "alchemy/Auth/Credentials";
import { DEFAULT_PROFILE_NAME, ProfileStore, ProfileStoreLive, type ProviderConfig } from "alchemy/Auth/Profile";
import { PlatformServices } from "alchemy/Util/PlatformServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import {
  INFRA_DIR,
  type OnboardIO,
  openUrlInBrowser,
  promptLine,
  readTrimmedSecretFile,
  spawnCapture,
} from "./shared.ts";

const CLOUDFLARE_API_BASE = "https://api.cloudflare.com/client/v4";
const ZERO_TRUST_SETUP_URL = "https://one.dash.cloudflare.com/";
const PROBE_POLL_INTERVAL_MS = 3_000;
const PROBE_POLL_TIMEOUT_MS = 10 * 60_000;

export interface CloudflareAccount {
  readonly id: string;
  readonly name: string;
}

export interface ResolvedCloudflareAccess {
  readonly token: string;
  readonly accountId: string;
  readonly profile: string;
  readonly method: "oauth" | "stored" | "env";
}

export interface CloudflareProbeReport {
  readonly containers:
    | { readonly status: "ready" }
    | { readonly status: "upgrade_required"; readonly upgradeUrl: string }
    | { readonly status: "unknown"; readonly httpStatus: number; readonly warning: string };
  readonly access:
    | { readonly status: "ready"; readonly teamDomain: string }
    | { readonly status: "uninitialized"; readonly setupUrl: string }
    | { readonly status: "unknown"; readonly httpStatus: number; readonly warning: string };
  readonly workersDev:
    | { readonly status: "ready"; readonly subdomain: string; readonly registered?: boolean }
    | { readonly status: "unregistered" }
    | { readonly status: "unknown"; readonly httpStatus: number; readonly warning: string };
  readonly userEmail?: string | undefined;
  readonly zones: ReadonlyArray<{ readonly id: string; readonly name: string }>;
}

export interface AuthResult {
  readonly ok: boolean;
  readonly profile: string;
  readonly accountId: string;
  readonly method: "oauth" | "stored" | "env";
  readonly reusedExisting: boolean;
  readonly probes?: CloudflareProbeReport | undefined;
}

const profileLayer = Layer.mergeAll(ProfileStoreLive, CredentialsStoreLive).pipe(Layer.provideMerge(PlatformServices));

const runWithProfileStore = <A, E>(effect: Effect.Effect<A, E, ProfileStore | CredentialsStore>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(profileLayer)));

const cfFetch = async (
  token: string,
  pathname: string,
  init: { readonly method?: string; readonly body?: string; readonly headers?: Readonly<Record<string, string>> } = {},
  fetchImpl: typeof globalThis.fetch = fetch,
): Promise<{ readonly status: number; readonly body: Record<string, unknown> | null }> => {
  const response = await fetchImpl(`${CLOUDFLARE_API_BASE}${pathname}`, {
    ...(init.method !== undefined ? { method: init.method } : {}),
    ...(init.body !== undefined ? { body: init.body } : {}),
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json",
      ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
      ...init.headers,
    },
  });
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  return { status: response.status, body };
};

/** Discovers Cloudflare accounts visible to `token` (memberships first, then `/accounts` fallback). */
export const discoverCloudflareAccounts = async (
  token: string,
  fetchImpl: typeof globalThis.fetch = fetch,
): Promise<ReadonlyArray<CloudflareAccount>> => {
  const memberships = await cfFetch(token, "/memberships?per_page=50", { method: "GET" }, fetchImpl);
  if (memberships.status === 200 && Array.isArray(memberships.body?.result)) {
    const accounts: CloudflareAccount[] = [];
    for (const entry of memberships.body.result as Array<{
      readonly status?: string;
      readonly account?: { readonly id?: string; readonly name?: string };
    }>) {
      if (entry.account?.id && (entry.status == null || entry.status === "accepted")) {
        accounts.push({ id: entry.account.id, name: entry.account.name ?? entry.account.id });
      }
    }
    if (accounts.length > 0) return accounts;
  }

  const listed = await cfFetch(token, "/accounts?per_page=50", { method: "GET" }, fetchImpl);
  if (listed.status === 200 && Array.isArray(listed.body?.result)) {
    return (listed.body.result as Array<{ readonly id?: string; readonly name?: string }>)
      .filter((entry): entry is { readonly id: string; readonly name?: string } => typeof entry.id === "string")
      .map((entry) => ({ id: entry.id, name: entry.name ?? entry.id }));
  }

  return [];
};

const verifyCloudflareAccess = async (
  token: string,
  accountId: string,
  fetchImpl: typeof globalThis.fetch = fetch,
): Promise<boolean> => {
  const direct = await cfFetch(token, `/accounts/${encodeURIComponent(accountId)}`, { method: "GET" }, fetchImpl);
  if (direct.status === 200 && direct.body?.success !== false) return true;
  // Some OAuth grants read memberships rather than `/accounts/:id`.
  const accounts = await discoverCloudflareAccounts(token, fetchImpl);
  return accounts.some((acc) => acc.id === accountId);
};

const readStoredCloudflareConfig = async (profileName: string): Promise<ProviderConfig | undefined> =>
  runWithProfileStore(
    Effect.gen(function* () {
      const store = yield* ProfileStore;
      const profile = yield* store.getProfile(profileName);
      return profile?.providers[CLOUDFLARE_AUTH_PROVIDER_NAME];
    }),
  ).catch(() => undefined);

const saveOAuthProfileConfig = async (
  profileName: string,
  config: {
    readonly method: "oauth";
    readonly scopes: Array<string>;
    readonly accountId: string;
    readonly clientId: string | undefined;
    readonly access: string;
    readonly refresh: string;
    readonly expires: number;
  },
): Promise<void> =>
  runWithProfileStore(
    Effect.gen(function* () {
      const profiles = yield* ProfileStore;
      const credentials = yield* CredentialsStore;
      const existing = yield* profiles.getProfile(profileName);
      if (existing === undefined) {
        yield* profiles.createProfile(profileName);
      }
      yield* profiles.setProviderConfig(profileName, CLOUDFLARE_AUTH_PROVIDER_NAME, config);
      yield* clearStoreCredentials(credentials, profileName).pipe(Effect.ignore);
    }),
  );

/**
 * Resolves valid Cloudflare credentials from env (`CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID`)
 * or Alchemy's selected profile, proactively refreshing expired OAuth tokens when possible.
 */
export const resolveCloudflareAccess = async (options?: {
  readonly profile?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly fetch?: typeof globalThis.fetch | undefined;
}): Promise<ResolvedCloudflareAccess | undefined> => {
  const env = options?.env ?? process.env;
  const profile = options?.profile ?? env.ALCHEMY_PROFILE ?? DEFAULT_PROFILE_NAME;
  const fetchImpl = options?.fetch ?? fetch;

  const envToken = env.CLOUDFLARE_API_TOKEN?.trim();
  const envAccountId = env.CLOUDFLARE_ACCOUNT_ID?.trim();
  if (envToken && envAccountId) {
    if (await verifyCloudflareAccess(envToken, envAccountId, fetchImpl)) {
      return { token: envToken, accountId: envAccountId, profile, method: "env" };
    }
  }

  const stored = await readStoredCloudflareConfig(profile);
  if (!stored) return undefined;

  if (
    stored.method === "stored" &&
    stored.credentialType === "apiToken" &&
    typeof stored.apiToken === "string" &&
    typeof stored.accountId === "string"
  ) {
    if (await verifyCloudflareAccess(stored.apiToken, stored.accountId, fetchImpl)) {
      return { token: stored.apiToken, accountId: stored.accountId, profile, method: "stored" };
    }
    return undefined;
  }

  if (
    stored.method === "oauth" &&
    typeof stored.access === "string" &&
    typeof stored.refresh === "string" &&
    typeof stored.accountId === "string" &&
    typeof stored.expires === "number" &&
    Array.isArray(stored.scopes)
  ) {
    let accessToken = stored.access;
    if (stored.expires <= Date.now() + 10_000) {
      const creds = {
        type: "oauth" as const,
        clientId: typeof stored.clientId === "string" ? stored.clientId : undefined,
        access: Redacted.make(stored.access),
        refresh: Redacted.make(stored.refresh),
        expires: stored.expires,
        scopes: stored.scopes.filter((s): s is string => typeof s === "string"),
      };
      const client = CloudflareOAuthClient.clientFor(creds);
      if (client === undefined) return undefined;
      try {
        const refreshed = await Effect.runPromise(client.refresh(creds));
        accessToken = Redacted.value(refreshed.access);
        await saveOAuthProfileConfig(profile, {
          method: "oauth",
          accountId: stored.accountId,
          clientId: refreshed.clientId,
          access: accessToken,
          refresh: Redacted.value(refreshed.refresh),
          expires: refreshed.expires,
          scopes: refreshed.scopes,
        });
      } catch {
        return undefined;
      }
    }
    if (await verifyCloudflareAccess(accessToken, stored.accountId, fetchImpl)) {
      return { token: accessToken, accountId: stored.accountId, profile, method: "oauth" };
    }
  }

  return undefined;
};

const selectAccountId = async (
  accounts: ReadonlyArray<CloudflareAccount>,
  requestedAccountId: string | undefined,
  io: OnboardIO,
): Promise<string> => {
  if (requestedAccountId) {
    return requestedAccountId.trim().toLowerCase();
  }
  if (accounts.length === 0) {
    throw new Error("No Cloudflare accounts are visible to this credential. Pass --account-id <32-hex-id>.");
  }
  if (accounts.length === 1) {
    const only = accounts[0]!;
    io.warn(`Using Cloudflare account ${only.name} (${only.id}).`);
    return only.id;
  }
  if (!io.isInteractive) {
    const listing = accounts.map((a) => `${a.name} (${a.id})`).join(", ");
    throw new Error(`Multiple Cloudflare accounts found (${listing}). Re-run with --account-id <id>.`);
  }
  io.warn("Available Cloudflare accounts:");
  for (const [index, account] of accounts.entries()) {
    io.warn(`  ${index + 1}. ${account.name} (${account.id})`);
  }
  const choice = await promptLine("Select account number or paste account ID", "1");
  const asNum = Number(choice);
  if (Number.isInteger(asNum) && asNum >= 1 && asNum <= accounts.length) {
    return accounts[asNum - 1]!.id;
  }
  return choice.trim().toLowerCase();
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const sanitizeSubdomainCandidate = (raw: string): string =>
  raw
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9-]+/g, "-")
    .replaceAll(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63);

/**
 * Probes Containers/Workers Paid, Zero Trust Access, `workers.dev` subdomain, user email, and zones
 * for the authenticated Cloudflare account.
 */
export const probeCloudflareAccount = async (options: {
  readonly token: string;
  readonly accountId: string;
  readonly io: OnboardIO;
  readonly wait?: boolean | undefined;
  readonly openBrowser?: boolean | undefined;
  readonly requestedSubdomain?: string | undefined;
  readonly fetch?: typeof globalThis.fetch | undefined;
}): Promise<CloudflareProbeReport> => {
  const { token, accountId, io } = options;
  const fetchImpl = options.fetch ?? fetch;
  const shouldWait = options.wait ?? true;
  const shouldOpen = options.openBrowser ?? io.isInteractive;

  // 1. Containers / Workers Paid probe
  const upgradeUrl = `https://dash.cloudflare.com/${accountId}/workers/plans`;
  const checkContainers = () =>
    cfFetch(token, `/accounts/${encodeURIComponent(accountId)}/containers/me`, { method: "GET" }, fetchImpl);

  let containers: CloudflareProbeReport["containers"];
  const firstContainers = await checkContainers();
  if (firstContainers.status === 200) {
    containers = { status: "ready" };
    io.warn("[ok] Cloudflare Workers Paid / Containers: ready");
  } else if (firstContainers.status === 403) {
    io.warn("[action] Workers Paid plan is required for Cloudflare Containers.");
    io.warn(`         Upgrade here: ${upgradeUrl}`);
    if (shouldOpen) openUrlInBrowser(upgradeUrl);

    if (shouldWait && io.isInteractive) {
      io.warn("Waiting for Workers Paid / Containers to activate (polling every 3s)...");
      const deadline = Date.now() + PROBE_POLL_TIMEOUT_MS;
      let ready = false;
      while (Date.now() < deadline) {
        await sleep(PROBE_POLL_INTERVAL_MS);
        const retry = await checkContainers();
        if (retry.status === 200) {
          ready = true;
          break;
        }
      }
      containers = ready ? { status: "ready" } : { status: "upgrade_required", upgradeUrl };
      if (ready) io.warn("[ok] Cloudflare Workers Paid / Containers: activated");
    } else {
      containers = { status: "upgrade_required", upgradeUrl };
    }
  } else {
    const warning = `Containers probe returned HTTP ${firstContainers.status}; proceeding anyway.`;
    io.warn(`[warn] ${warning}`);
    containers = { status: "unknown", httpStatus: firstContainers.status, warning };
  }

  // 2. Zero Trust Access organization probe
  const checkAccessOrg = async (): Promise<{ readonly status: number; readonly teamDomain?: string }> => {
    const res = await cfFetch(
      token,
      `/accounts/${encodeURIComponent(accountId)}/access/organizations`,
      { method: "GET" },
      fetchImpl,
    );
    const result = res.body?.result as { readonly auth_domain?: string } | undefined;
    const authDomain = typeof result?.auth_domain === "string" ? result.auth_domain.trim() : "";
    return { status: res.status, ...(authDomain ? { teamDomain: authDomain } : {}) };
  };

  let access: CloudflareProbeReport["access"];
  const firstAccess = await checkAccessOrg();
  if (firstAccess.teamDomain) {
    access = { status: "ready", teamDomain: firstAccess.teamDomain };
    io.warn(`[ok] Zero Trust Access team domain: ${firstAccess.teamDomain}`);
  } else if (firstAccess.status === 404 || firstAccess.status === 200) {
    io.warn("[action] Cloudflare Zero Trust Access is not initialized on this account yet.");
    io.warn(`         Pick a free team name at: ${ZERO_TRUST_SETUP_URL}`);
    if (shouldOpen) openUrlInBrowser(ZERO_TRUST_SETUP_URL);

    if (shouldWait && io.isInteractive) {
      io.warn("Waiting for Zero Trust Access organization (polling every 3s)...");
      const deadline = Date.now() + PROBE_POLL_TIMEOUT_MS;
      let teamDomain: string | undefined;
      while (Date.now() < deadline) {
        await sleep(PROBE_POLL_INTERVAL_MS);
        const retry = await checkAccessOrg();
        if (retry.teamDomain) {
          teamDomain = retry.teamDomain;
          break;
        }
      }
      access = teamDomain
        ? { status: "ready", teamDomain }
        : { status: "uninitialized", setupUrl: ZERO_TRUST_SETUP_URL };
      if (teamDomain) io.warn(`[ok] Zero Trust Access team domain: ${teamDomain}`);
    } else {
      access = { status: "uninitialized", setupUrl: ZERO_TRUST_SETUP_URL };
    }
  } else {
    const warning = `Zero Trust Access probe returned HTTP ${firstAccess.status}; set T3FLARE_ACCESS_TEAM_DOMAIN manually if needed.`;
    io.warn(`[warn] ${warning}`);
    access = { status: "unknown", httpStatus: firstAccess.status, warning };
  }

  // 3. workers.dev subdomain probe (offer PUT registration on 404)
  const subRes = await cfFetch(
    token,
    `/accounts/${encodeURIComponent(accountId)}/workers/subdomain`,
    { method: "GET" },
    fetchImpl,
  );
  const existingSubdomain = (subRes.body?.result as { readonly subdomain?: string } | undefined)?.subdomain?.trim();
  let workersDev: CloudflareProbeReport["workersDev"];
  if (subRes.status === 200 && existingSubdomain) {
    workersDev = { status: "ready", subdomain: existingSubdomain };
    io.warn(`[ok] workers.dev subdomain: ${existingSubdomain}.workers.dev`);
  } else if (subRes.status === 404) {
    let desired = options.requestedSubdomain ? sanitizeSubdomainCandidate(options.requestedSubdomain) : "";
    if (!desired && io.isInteractive) {
      io.warn("This Cloudflare account does not have a workers.dev subdomain registered yet.");
      const entered = await promptLine("Register a workers.dev subdomain (leave blank to skip)");
      desired = sanitizeSubdomainCandidate(entered);
    }
    if (desired) {
      const reg = await cfFetch(
        token,
        `/accounts/${encodeURIComponent(accountId)}/workers/subdomain`,
        { method: "PUT", body: JSON.stringify({ subdomain: desired }) },
        fetchImpl,
      );
      if (reg.status === 200 && reg.body?.success !== false) {
        workersDev = { status: "ready", subdomain: desired, registered: true };
        io.warn(`[ok] Registered workers.dev subdomain: ${desired}.workers.dev`);
      } else {
        const warning = `Failed to register workers.dev subdomain "${desired}" (HTTP ${reg.status}).`;
        io.warn(`[warn] ${warning}`);
        workersDev = { status: "unregistered" };
      }
    } else {
      workersDev = { status: "unregistered" };
      io.warn("[warn] No workers.dev subdomain registered yet. Re-run with --subdomain <name> to register one.");
    }
  } else {
    const warning = `workers.dev subdomain probe returned HTTP ${subRes.status}.`;
    io.warn(`[warn] ${warning}`);
    workersDev = { status: "unknown", httpStatus: subRes.status, warning };
  }

  // 4. Best-effort email & zones discovery for downstream `config` / `domain`
  const userRes = await cfFetch(token, "/user", { method: "GET" }, fetchImpl).catch(() => ({
    status: 0,
    body: null,
  }));
  const rawUserEmail = (userRes.body?.result as { readonly email?: unknown } | undefined)?.email;
  const userEmail =
    userRes.status === 200 && typeof rawUserEmail === "string" ? rawUserEmail.trim() || undefined : undefined;

  const zonesRes = await cfFetch(
    token,
    `/zones?account.id=${encodeURIComponent(accountId)}&per_page=50`,
    { method: "GET" },
    fetchImpl,
  ).catch(() => ({ status: 0, body: null }));
  const zones =
    zonesRes.status === 200 && Array.isArray(zonesRes.body?.result)
      ? (zonesRes.body.result as Array<{ readonly id?: string; readonly name?: string }>)
          .filter(
            (z): z is { readonly id: string; readonly name: string } =>
              typeof z.id === "string" && typeof z.name === "string",
          )
          .map((z) => ({ id: z.id, name: z.name }))
      : [];

  return { containers, access, workersDev, userEmail, zones };
};

/** Stores a Cloudflare API token in Alchemy's profile via `alchemy profile edit --method stored`. */
const storeApiTokenInAlchemyProfile = async (options: {
  readonly profile: string;
  readonly token: string;
  readonly accountId: string;
}): Promise<void> => {
  const existing = await readStoredCloudflareConfig(options.profile);
  const actionFlag = existing !== undefined ? "--reconfigure" : "--add";
  const alchemyBin = join(INFRA_DIR, "node_modules/.bin/alchemy");
  const res = await spawnCapture(
    alchemyBin,
    [
      "profile",
      "edit",
      "--profile",
      options.profile,
      actionFlag,
      CLOUDFLARE_AUTH_PROVIDER_NAME,
      "--method",
      "stored",
      "--set",
      "apiToken=-",
      "--set",
      `accountId=${options.accountId}`,
      "--config",
      "github.ts",
    ],
    {
      cwd: INFRA_DIR,
      input: `${options.token}\n`,
    },
  );
  if (res.status !== 0) {
    throw new Error(`alchemy profile edit failed (exit ${res.status}): ${(res.stderr || res.stdout).trim()}`);
  }
};

export interface RunAuthOptions {
  readonly profile?: string | undefined;
  readonly tokenFile?: string | undefined;
  readonly accountId?: string | undefined;
  readonly subdomain?: string | undefined;
  readonly force?: boolean | undefined;
  readonly skipProbes?: boolean | undefined;
  readonly wait?: boolean | undefined;
  readonly noBrowser?: boolean | undefined;
}

export const runAuth = async (io: OnboardIO, options: RunAuthOptions = {}): Promise<AuthResult> => {
  const profile = options.profile ?? process.env.ALCHEMY_PROFILE ?? DEFAULT_PROFILE_NAME;
  const shouldOpenBrowser = !options.noBrowser && io.isInteractive;

  // Path A: explicit `--token-file` or `CLOUDFLARE_API_TOKEN` stored into Alchemy profile
  const envToken = process.env.CLOUDFLARE_API_TOKEN?.trim();
  const useStoredToken = Boolean(options.tokenFile) || (Boolean(envToken) && Boolean(options.force));

  let resolved: ResolvedCloudflareAccess | undefined;
  let reusedExisting = false;

  if (options.tokenFile || useStoredToken) {
    const token = options.tokenFile
      ? await readTrimmedSecretFile(options.tokenFile, "Cloudflare API token")
      : (envToken ?? "");
    if (!token) throw new Error("Cloudflare API token is empty.");
    const accounts = await discoverCloudflareAccounts(token);
    const accountId = await selectAccountId(accounts, options.accountId ?? process.env.CLOUDFLARE_ACCOUNT_ID, io);
    await storeApiTokenInAlchemyProfile({ profile, token, accountId });
    io.warn(`[ok] Saved stored Cloudflare API token to Alchemy profile "${profile}" (account ${accountId}).`);
    resolved = { token, accountId, profile, method: "stored" };
  } else {
    // Path B: reuse existing valid Alchemy `default` profile unless `--force`
    if (!options.force) {
      const existing = await resolveCloudflareAccess({ profile });
      if (existing) {
        reusedExisting = true;
        resolved = existing;
        io.warn(
          `[ok] Using existing Cloudflare credentials from profile "${profile}" (account ${existing.accountId}).`,
        );
      }
    }

    // Path C: if env token is present and no profile exists, store it directly
    if (!resolved && envToken) {
      const accounts = await discoverCloudflareAccounts(envToken);
      const accountId = await selectAccountId(accounts, options.accountId ?? process.env.CLOUDFLARE_ACCOUNT_ID, io);
      await storeApiTokenInAlchemyProfile({ profile, token: envToken, accountId });
      io.warn(`[ok] Stored CLOUDFLARE_API_TOKEN in Alchemy profile "${profile}" (account ${accountId}).`);
      resolved = { token: envToken, accountId, profile, method: "stored" };
    }

    // Path D: RFC 8628 Cloudflare OAuth device flow via `alchemy/Auth`
    if (!resolved) {
      const scopes = [...ALL_SCOPE_IDS];
      const authorization = await Effect.runPromise(
        CloudflareOAuthClient.deviceAuthorize([...scopes, OFFLINE_ACCESS_SCOPE]),
      );

      io.warn("");
      io.warn("Authorize Cloudflare in your browser:");
      io.warn(`  URL:  ${authorization.verificationUriComplete}`);
      io.warn(`  Code: ${authorization.userCode}`);
      io.warn("");
      if (shouldOpenBrowser) {
        openUrlInBrowser(authorization.verificationUriComplete);
      }
      io.warn("Waiting for Cloudflare approval...");

      const oauthCreds = await Effect.runPromise(CloudflareOAuthClient.deviceToken(authorization));
      const accessToken = Redacted.value(oauthCreds.access);
      const accounts = await discoverCloudflareAccounts(accessToken);
      const accountId = await selectAccountId(accounts, options.accountId, io);

      await saveOAuthProfileConfig(profile, {
        method: "oauth",
        scopes,
        accountId,
        clientId: oauthCreds.clientId ?? CloudflareOAuthClient.OAUTH_CLIENT_ID,
        access: accessToken,
        refresh: Redacted.value(oauthCreds.refresh),
        expires: oauthCreds.expires,
      });

      io.warn(`[ok] Connected Cloudflare via OAuth into Alchemy profile "${profile}" (account ${accountId}).`);
      resolved = { token: accessToken, accountId, profile, method: "oauth" };
    }
  }

  const probes = options.skipProbes
    ? undefined
    : await probeCloudflareAccount({
        token: resolved.token,
        accountId: resolved.accountId,
        io,
        wait: options.wait ?? true,
        openBrowser: shouldOpenBrowser,
        requestedSubdomain: options.subdomain,
      });

  return {
    ok: true,
    profile: resolved.profile,
    accountId: resolved.accountId,
    method: resolved.method,
    reusedExisting,
    ...(probes === undefined ? {} : { probes }),
  };
};

export const runAuthCommand = async (args: ReadonlyArray<string>, io: OnboardIO): Promise<number> => {
  const { values } = parseArgs({
    args: [...args],
    options: {
      profile: { type: "string" },
      "token-file": { type: "string" },
      "account-id": { type: "string" },
      subdomain: { type: "string" },
      force: { type: "boolean", default: false },
      "skip-probes": { type: "boolean", default: false },
      "no-wait": { type: "boolean", default: false },
      "no-browser": { type: "boolean", default: false },
    },
  });

  const result = await runAuth(io, {
    profile: values.profile,
    tokenFile: values["token-file"],
    accountId: values["account-id"],
    subdomain: values.subdomain,
    force: values.force,
    skipProbes: values["skip-probes"],
    wait: !values["no-wait"],
    noBrowser: values["no-browser"],
  });

  if (io.json) io.writeJson(result);
  return result.ok ? 0 : 1;
};
