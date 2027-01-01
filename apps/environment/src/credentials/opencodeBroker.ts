// @effect-diagnostics globalConsole:off
// Single-flight OpenCode Console OAuth broker in the Environment DO (ADR-0051):
// - Owns the real single-use rotating Console `refresh_token` in `SealedStore` (`opencode/<instanceId>/oauth`).
//   The real `refresh_token` NEVER leaves this broker or enters a Container.
// - Serializes every read/refresh/write/sign-out per `instanceId` via a Promise queue (`WeakMap` lock map matching
//   `credentials/broker.ts`) so concurrent spawns or Container refresh requests never double-spend a rotating token.
// - Always seals rotated `{ access, refresh, expiresAt, ttlMs, ... }` to `SealedStore` BEFORE returning to any caller.
// - Keeps the refresh margin strictly above `opencode` v2.6.7's 5-minute `Credential.expiring()` threshold whenever
//   `ttlMs > 5 min` and deduplicates forced refreshes within a 15-second window.
// - On `invalid_grant`, clears the sealed credential, marks status signed out with a fixed problem message, and clears
//   the cached model catalog (`t3flare:opencode:catalog:<instanceId>`).
// - On transient failures, preserves the sealed credential and returns a still-valid access token when `expiresAt > now`.
import { OPENCODE_CONSOLE_URL } from "@t3flare/models/relay";

import type { NamedSecret } from "../endpoints/leak.ts";
import type { KvStorage } from "../harness/keys.ts";
import {
  DEFAULT_OPENCODE_TTL_MS,
  type OpenCodeOAuthCredential,
  type OpenCodeOAuthVendor,
  type PendingOpenCodeSignIn,
  pollOpenCodeSignIn,
  refreshOpenCode,
  revokeOpenCode,
  startOpenCodeSignIn,
} from "./opencodeAuth.ts";
import { CredentialsKeyMissing, type SealedStore } from "./sealed.ts";

/** Secret-free DO KV status key for an OpenCode instance's Console OAuth sign-in. */
export const openCodeStatusKey = (instanceId: string): string => `t3flare:opencode:status:${instanceId}`;
/** DO KV cached model catalog key (cleared on sign-out and `invalid_grant`). */
export const openCodeCatalogCacheKey = (instanceId: string): string => `t3flare:opencode:catalog:${instanceId}`;
/** Sealed store record name for the OpenCode Console OAuth credential (`t3flare/sealed/opencode/<id>/oauth`). */
export const openCodeCredentialName = (instanceId: string): string => `opencode/${instanceId}/oauth`;
/** Sealed store record name for a pending RFC 8628 device attempt (`t3flare/sealed/opencode/<id>/sign-in-pending`). */
export const openCodePendingName = (instanceId: string): string => `opencode/${instanceId}/sign-in-pending`;

/** Dedupe window for concurrent forced refreshes (e.g. parallel 401 retries across processes): 15 seconds. */
export const OPENCODE_FORCE_REFRESH_DEDUPE_MS = 15_000;

/** `opencode` v2.6.7's hardcoded `Credential.expiring()` proactive refresh threshold (5 minutes). */
const OPENCODE_CLI_REFRESH_MARGIN_MS = 5 * 60_000;

/**
 * Adaptive refresh-ahead margin: strictly above `opencode` v2.6.7's 5-minute threshold whenever `ttlMs > 5 min`
 * (`min(6 min, ttlMs - 30 s)`) so proactive refreshes never spin on 10–15 min tokens, falling back to
 * `max(30 s, floor(ttlMs / 3))` for very short lifetimes.
 */
export const openCodeRefreshMarginMs = (ttlMs: number | undefined): number => {
  const life = ttlMs ?? DEFAULT_OPENCODE_TTL_MS;
  return life > OPENCODE_CLI_REFRESH_MARGIN_MS
    ? Math.min(6 * 60_000, life - 30_000)
    : Math.max(30_000, Math.floor(life / 3));
};

/** Secret-free OpenCode Console sign-in status kept in DO KV. Never holds tokens or device codes. */
export interface OpenCodeSignInStatus {
  readonly signedIn: boolean;
  readonly accountId: string | null;
  readonly email: string | null;
  readonly orgId: string | null;
  readonly orgName: string | null;
  readonly signedInAt: number | null;
  readonly expiresAt: number | null;
  readonly refreshedAt: number | null;
  readonly pendingSince: number | null;
  readonly problem: string | null;
  readonly problemAt: number | null;
}

const NOT_SIGNED_IN: OpenCodeSignInStatus = {
  signedIn: false,
  accountId: null,
  email: null,
  orgId: null,
  orgName: null,
  signedInAt: null,
  expiresAt: null,
  refreshedAt: null,
  pendingSince: null,
  problem: null,
  problemAt: null,
};

/** Result returned by `EnvironmentDO.opencodeDirectAccess` (and `OpenCodeBroker.access`): NEVER includes `refresh_token`. */
export type OpenCodeDirectAccessResult =
  | {
      readonly ok: true;
      readonly access: string;
      readonly expiresAt: number;
      readonly orgId: string | null;
    }
  | {
      readonly ok: false;
      readonly reason: "signed_out" | "transient";
      readonly message: string;
    };

/** Internal broker access result with non-secret account metadata for building `opencode-auth.json`. */
export type OpenCodeBrokerAccess =
  | {
      readonly ok: true;
      readonly access: string;
      readonly expiresAt: number;
      readonly accountId: string | null;
      readonly email: string | null;
      readonly orgId: string | null;
      readonly orgName: string | null;
    }
  | {
      readonly ok: false;
      readonly reason: "signed_out" | "transient";
      readonly message: string;
    };

export type OpenCodePollCompletion =
  | { readonly ok: true; readonly status: OpenCodeSignInStatus }
  | {
      readonly ok: false;
      readonly waiting: true;
      readonly nextPollAt: number;
      readonly intervalMs: number;
      readonly problem: string;
    }
  | { readonly ok: false; readonly waiting?: false; readonly problem: string };

export type OpenCodeDirectLaunchResult =
  | {
      readonly ok: true;
      readonly authFiles: Readonly<Record<string, string>>;
      readonly expiresAt: number;
      readonly orgId: string | null;
    }
  | {
      readonly ok: false;
      readonly reason: "signed_out" | "transient";
      readonly message: string;
    };

export interface OpenCodeBroker {
  readonly available: boolean;
  status(instanceId: string): OpenCodeSignInStatus;
  start(instanceId: string): Promise<{
    readonly authorizeUrl: string;
    readonly userCode: string;
    readonly expiresAt: number;
    readonly intervalSeconds: number;
  }>;
  poll(instanceId: string): Promise<OpenCodePollCompletion>;
  cancelPending(instanceId: string): Promise<void>;
  access(instanceId: string, options?: { readonly force?: boolean }): Promise<OpenCodeBrokerAccess>;
  /** Narrow RPC view for `WorkspaceDO.opencodeConsoleRefresh` / `EnvironmentDO.opencodeDirectAccess`. */
  directAccess(instanceId: string, options?: { readonly force?: boolean }): Promise<OpenCodeDirectAccessResult>;
  /** Builds ephemeral `opencode-auth.json` (with `refresh: ""` and `server: OPENCODE_CONSOLE_URL`) for direct spawn. */
  directLaunchCredential(instanceId: string): Promise<OpenCodeDirectLaunchResult>;
  /** Sealed `refresh_token` as stored (read without renewing) for the admin leak check (`POST /_t3flare/check/leak`). */
  secrets(instanceId: string): Promise<ReadonlyArray<NamedSecret>>;
  signOut(instanceId: string): Promise<{ readonly signedOut: boolean; readonly revoked: boolean }>;
}

export interface OpenCodeBrokerDeps {
  readonly kv: KvStorage & { delete(key: string): unknown };
  readonly sealed: SealedStore;
  readonly vendor: OpenCodeOAuthVendor;
  readonly now?: () => number;
}

/** Per-instance single-flight lock map per storage instance (matches `credentials/broker.ts`). */
const locks = new WeakMap<object, Map<string, Promise<unknown>>>();

const log = (event: Record<string, unknown>) => console.log(JSON.stringify({ t3flare: "opencode-oauth", ...event }));

const isValidCredential = (value: unknown): value is OpenCodeOAuthCredential => {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    record.type === "oauth" &&
    typeof record.access === "string" &&
    record.access.length > 0 &&
    typeof record.refresh === "string" &&
    record.refresh.length > 0 &&
    typeof record.expiresAt === "number" &&
    Number.isFinite(record.expiresAt)
  );
};

const isValidPending = (value: unknown): value is PendingOpenCodeSignIn => {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.deviceCode === "string" &&
    record.deviceCode.length > 0 &&
    typeof record.userCode === "string" &&
    typeof record.verificationUri === "string" &&
    typeof record.intervalMs === "number" &&
    typeof record.nextPollAt === "number" &&
    typeof record.expiresAt === "number"
  );
};

/** UTF-8 string to base64 (shared by `opencodeBroker.ts` and `opencodeCatalog.ts`). */
export const encodeUtf8Base64 = (text: string): string => {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary);
};

/**
 * Builds the exact `opencode --standalone auth import` JSON payload verified against `opencode` v2.6.7 in M0.
 * Never carries a real Console `refresh_token` (`refresh` stays `""`; `t3flare-opencode` injects the per-process
 * Console handle for direct runs, while the Auth-runner catalog probe leaves `refresh: ""` and `expires: 0`).
 */
export const buildOpenCodeAuthImportJson = (input: {
  readonly access: string;
  readonly expires: number;
  readonly server: string;
  readonly accountId?: string | null;
  readonly email?: string | null;
  readonly orgId?: string | null;
  readonly orgName?: string | null;
}): string => {
  const metadata: Record<string, string> = { server: input.server };
  if (input.accountId) metadata.accountID = input.accountId;
  if (input.email) metadata.email = input.email;
  if (input.orgId) metadata.orgID = input.orgId;
  if (input.orgName) metadata.orgName = input.orgName;
  return `${JSON.stringify(
    [
      {
        id: "cred_t3flare_opencode",
        integrationID: "opencode",
        label: input.orgName ?? input.email ?? "OpenCode account",
        active: true,
        value: {
          type: "oauth",
          methodID: "device",
          refresh: "",
          access: input.access,
          expires: Math.max(0, Math.floor(input.expires)),
          metadata,
        },
      },
    ],
    null,
    2,
  )}\n`;
};

export const createOpenCodeBroker = (deps: OpenCodeBrokerDeps): OpenCodeBroker => {
  const { kv, sealed, vendor } = deps;
  const now = deps.now ?? vendor.now;

  const queue = (() => {
    let map = locks.get(kv);
    if (map === undefined) locks.set(kv, (map = new Map()));
    return map;
  })();

  const serial = <T>(instanceId: string, task: () => Promise<T>): Promise<T> => {
    const next = (queue.get(instanceId) ?? Promise.resolve()).then(task);
    queue.set(
      instanceId,
      next.catch(() => undefined),
    );
    return next;
  };

  const status = (instanceId: string): OpenCodeSignInStatus => ({
    ...NOT_SIGNED_IN,
    ...kv.get<OpenCodeSignInStatus>(openCodeStatusKey(instanceId)),
  });

  const setStatus = (instanceId: string, patch: Partial<OpenCodeSignInStatus>): OpenCodeSignInStatus => {
    const next = { ...status(instanceId), ...patch };
    kv.put(openCodeStatusKey(instanceId), next);
    return next;
  };

  const readCredential = async (instanceId: string): Promise<OpenCodeOAuthCredential | undefined> => {
    const raw = await sealed.open(openCodeCredentialName(instanceId));
    if (raw === undefined) return undefined;
    try {
      const parsed: unknown = JSON.parse(raw);
      return isValidCredential(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  };

  const writeCredential = async (instanceId: string, credential: OpenCodeOAuthCredential): Promise<void> => {
    await sealed.put(openCodeCredentialName(instanceId), JSON.stringify(credential));
  };

  const readPending = async (
    instanceId: string,
  ): Promise<{ readonly raw: string; readonly pending: PendingOpenCodeSignIn } | undefined> => {
    const raw = await sealed.open(openCodePendingName(instanceId));
    if (raw === undefined) return undefined;
    try {
      const parsed: unknown = JSON.parse(raw);
      return isValidPending(parsed) ? { raw, pending: parsed } : undefined;
    } catch {
      return undefined;
    }
  };

  const granted = (credential: OpenCodeOAuthCredential): OpenCodeBrokerAccess => ({
    ok: true,
    access: credential.access,
    expiresAt: credential.expiresAt,
    accountId: credential.accountId,
    email: credential.email,
    orgId: credential.orgId,
    orgName: credential.orgName,
  });

  const isFresh = (credential: OpenCodeOAuthCredential): boolean =>
    now() + openCodeRefreshMarginMs(credential.ttlMs) < credential.expiresAt;

  const signedOutFailure = (instanceId: string): OpenCodeBrokerAccess => ({
    ok: false,
    reason: "signed_out",
    message: status(instanceId).problem ?? "OpenCode is not signed in. Sign in under Settings → Providers → OpenCode.",
  });

  const renewLocked = async (instanceId: string, force: boolean): Promise<OpenCodeBrokerAccess> => {
    const current = await readCredential(instanceId);
    if (current === undefined) return signedOutFailure(instanceId);

    const ts = now();
    if (!force && isFresh(current)) return granted(current);
    if (
      force &&
      typeof current.lastRefreshedAt === "number" &&
      ts - current.lastRefreshedAt < OPENCODE_FORCE_REFRESH_DEDUPE_MS &&
      current.expiresAt > ts
    ) {
      return granted(current);
    }

    const fallbackOrTransient = (problem: string): OpenCodeBrokerAccess =>
      current.expiresAt > now() ? granted(current) : { ok: false, reason: "transient", message: problem };

    if (typeof current.earliestRefreshAt === "number" && current.earliestRefreshAt > ts) {
      return fallbackOrTransient("OpenCode Console rate-limited token refresh; retrying shortly.");
    }

    const refreshed = await refreshOpenCode(vendor, current);
    if (!refreshed.ok) {
      if (refreshed.refused) {
        sealed.remove(openCodeCredentialName(instanceId));
        kv.delete(openCodeCatalogCacheKey(instanceId));
        const problem = "OpenCode sign-in expired or was revoked. Sign in again in Settings → Providers → OpenCode.";
        setStatus(instanceId, {
          signedIn: false,
          accountId: null,
          email: null,
          orgId: null,
          orgName: null,
          expiresAt: null,
          problem,
          problemAt: now(),
        });
        log({ instanceId, event: "refresh", ok: false, refused: true, code: refreshed.code ?? null });
        return { ok: false, reason: "signed_out", message: problem };
      }

      log({
        instanceId,
        event: "refresh",
        ok: false,
        refused: false,
        code: refreshed.code ?? null,
        keptValidAccess: current.expiresAt > now(),
      });
      if (refreshed.retryAt !== undefined) {
        try {
          await writeCredential(instanceId, { ...current, earliestRefreshAt: refreshed.retryAt });
        } catch {
          // Best-effort backoff persistence.
        }
      }
      setStatus(instanceId, {
        problem: `${refreshed.problem}; it will be retried automatically.`,
        problemAt: now(),
      });
      return fallbackOrTransient(refreshed.problem);
    }

    try {
      // CRITICAL INVARIANT: always seal the rotated token pair BEFORE returning to any caller.
      await writeCredential(instanceId, refreshed.credential);
    } catch {
      log({ instanceId, event: "refresh", ok: false, saved: false });
      setStatus(instanceId, {
        problem: "The refreshed OpenCode sign-in could not be saved; retry or sign in again.",
        problemAt: now(),
      });
      return { ok: false, reason: "transient", message: "The refreshed OpenCode sign-in could not be saved." };
    }

    setStatus(instanceId, {
      signedIn: true,
      orgId: refreshed.credential.orgId,
      expiresAt: refreshed.credential.expiresAt,
      refreshedAt: now(),
      problem: null,
      problemAt: null,
    });
    log({ instanceId, event: "refresh", ok: true, expiresAt: refreshed.credential.expiresAt });
    return granted(refreshed.credential);
  };

  const access = async (instanceId: string, options?: { readonly force?: boolean }): Promise<OpenCodeBrokerAccess> => {
    const force = options?.force === true;
    const stored = await readCredential(instanceId);
    if (stored === undefined) return signedOutFailure(instanceId);
    if (!force && isFresh(stored)) return granted(stored);
    return serial(instanceId, () => renewLocked(instanceId, force));
  };

  const directAccess = async (
    instanceId: string,
    options?: { readonly force?: boolean },
  ): Promise<OpenCodeDirectAccessResult> => {
    const result = await access(instanceId, options);
    if (!result.ok) return result;
    return {
      ok: true,
      access: result.access,
      expiresAt: result.expiresAt,
      orgId: result.orgId,
    };
  };

  const directLaunchCredential = async (instanceId: string): Promise<OpenCodeDirectLaunchResult> => {
    const result = await access(instanceId);
    if (!result.ok) return result;
    const authJson = buildOpenCodeAuthImportJson({
      access: result.access,
      expires: result.expiresAt,
      server: OPENCODE_CONSOLE_URL,
      accountId: result.accountId,
      email: result.email,
      orgId: result.orgId,
      orgName: result.orgName,
    });
    return {
      ok: true,
      authFiles: { "opencode-auth.json": encodeUtf8Base64(authJson) },
      expiresAt: result.expiresAt,
      orgId: result.orgId,
    };
  };

  const start = async (instanceId: string) => {
    if (!sealed.available) throw new CredentialsKeyMissing();
    const started = await startOpenCodeSignIn(vendor);
    await serial(instanceId, async () => {
      await sealed.put(openCodePendingName(instanceId), JSON.stringify(started.pending));
      setStatus(instanceId, {
        pendingSince: started.pending.startedAt,
        problem: null,
        problemAt: null,
      });
    });
    log({ instanceId, event: "start", expiresAt: started.expiresAt });
    return {
      authorizeUrl: started.authorizeUrl,
      userCode: started.userCode,
      expiresAt: started.expiresAt,
      intervalSeconds: started.intervalSeconds,
    };
  };

  const poll = async (instanceId: string): Promise<OpenCodePollCompletion> => {
    const current = await readPending(instanceId);
    if (current === undefined) {
      return { ok: false, problem: "No OpenCode sign-in is in progress. Start sign-in again." };
    }
    const polled = await pollOpenCodeSignIn(vendor, current.pending);
    const settled = await serial(
      instanceId,
      async (): Promise<{
        readonly completion: OpenCodePollCompletion;
        readonly supersededRefresh?: string;
      }> => {
        const still = (await sealed.open(openCodePendingName(instanceId))) === current.raw;
        if (!polled.ok && "waiting" in polled) {
          if (still) {
            const serialized = JSON.stringify(polled.waiting);
            if (serialized !== current.raw) {
              await sealed.put(openCodePendingName(instanceId), serialized);
            }
          }
          return {
            completion: {
              ok: false,
              waiting: true,
              nextPollAt: polled.waiting.nextPollAt,
              intervalMs: polled.waiting.intervalMs,
              problem: polled.problem,
            },
          };
        }
        if (!polled.ok) {
          if (still) {
            sealed.remove(openCodePendingName(instanceId));
            setStatus(instanceId, {
              pendingSince: null,
              problem: polled.problem,
              problemAt: now(),
            });
          }
          log({ instanceId, event: "poll", ok: false, spent: true });
          return { completion: { ok: false, problem: polled.problem } };
        }
        if (!still) {
          return {
            completion: {
              ok: false,
              problem: "This OpenCode sign-in was cancelled or replaced before it finished. Start sign-in again.",
            },
            supersededRefresh: polled.credential.refresh,
          };
        }
        await writeCredential(instanceId, polled.credential);
        sealed.remove(openCodePendingName(instanceId));
        const nextStatus = setStatus(instanceId, {
          signedIn: true,
          accountId: polled.credential.accountId,
          email: polled.credential.email,
          orgId: polled.credential.orgId,
          orgName: polled.credential.orgName,
          signedInAt: now(),
          expiresAt: polled.credential.expiresAt,
          refreshedAt: null,
          pendingSince: null,
          problem: null,
          problemAt: null,
        });
        log({ instanceId, event: "complete", ok: true, expiresAt: polled.credential.expiresAt });
        return { completion: { ok: true, status: nextStatus } };
      },
    );

    if (settled.supersededRefresh !== undefined) {
      await revokeOpenCode(vendor, settled.supersededRefresh).catch(() => undefined);
    }
    return settled.completion;
  };

  const cancelPending = async (instanceId: string): Promise<void> => {
    await serial(instanceId, async () => {
      sealed.remove(openCodePendingName(instanceId));
      setStatus(instanceId, { pendingSince: null });
    });
  };

  const signOut = async (instanceId: string): Promise<{ readonly signedOut: boolean; readonly revoked: boolean }> => {
    // Perform every local storage deletion atomically inside `serial(instanceId)` so a queued `start()` can never
    // race against an unlocked cleanup step.
    const taken = await serial(instanceId, async () => {
      let current: OpenCodeOAuthCredential | undefined;
      try {
        current = await readCredential(instanceId);
      } finally {
        sealed.remove(openCodePendingName(instanceId));
        sealed.remove(openCodeCredentialName(instanceId));
        kv.delete(openCodeCatalogCacheKey(instanceId));
        setStatus(instanceId, { ...NOT_SIGNED_IN });
      }
      return current;
    });
    const revoked = taken !== undefined ? (await revokeOpenCode(vendor, taken.refresh)).confirmed : false;
    log({ instanceId, event: "sign-out", hadToken: taken !== undefined, revoked });
    return { signedOut: taken !== undefined, revoked };
  };

  const secrets = async (instanceId: string): Promise<ReadonlyArray<NamedSecret>> => {
    const current = await readCredential(instanceId);
    return current === undefined ? [] : [{ name: `opencode-oauth:${instanceId}:refresh`, value: current.refresh }];
  };

  return {
    available: sealed.available,
    status,
    start,
    poll,
    cancelPending,
    access,
    directAccess,
    directLaunchCredential,
    secrets,
    signOut,
  };
};
