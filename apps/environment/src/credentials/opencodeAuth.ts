// OpenCode Console RFC 8628 device authorization, refresh, and revocation client (ADR-0051):
// runs strictly inside the Environment DO so single-use rotating Console refresh tokens are owned by one single-flight
// refresher and never enter a Container. Matches `anomalyco/opencode` v2.6.7 wire shapes verified in M0.
//
// Security invariants:
// - Never logs tokens, device codes, user codes, or raw vendor response bodies.
// - All outbound requests use `oauthRequestOptions` (`redirect: "manual"`, bounded timeout).
// - Every failure returns a fixed user-facing message; `400 {"error":"invalid_grant"}` on refresh is distinguished
//   from transient errors so callers clear revoked credentials without signing out on transient outages.
import { outsideTimeoutClause } from "@t3flare/harness-registry";
import { OPENCODE_CONSOLE_ORIGIN } from "@t3flare/models/relay";

import { isRecord, oauthErrorOf, oauthRequestOptions } from "./oauth.ts";

/** Public OAuth client id used by `opencode` v2.6.7 CLI device sign-in. */
export const OPENCODE_CLIENT_ID = "opencode-cli";
/** User-Agent header sent by `opencode` v2.6.7 CLI. */
export const OPENCODE_USER_AGENT = "opencode/latest/2.6.7/cli";
/** RFC 8628 device-code grant type. */
export const OPENCODE_DEVICE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";

/** Default device-code lifetime when omitted by the server (10 min; matches upstream PR #76840). */
const DEFAULT_DEVICE_LIFETIME_MS = 10 * 60_000;
/** Maximum device-code lifetime accepted from the server (1 hour; bounds pending attempt lifetime). */
const MAX_DEVICE_LIFETIME_MS = 60 * 60_000;
/** Minimum device-code lifetime accepted (1 min). */
const MIN_DEVICE_LIFETIME_MS = 60_000;
/** Default access-token lifetime fallback when `expires_in` is omitted (1 hour). */
export const DEFAULT_OPENCODE_TTL_MS = 3_600_000;
/** RFC 8628 §3.2 default poll interval (5 s). */
const DEFAULT_POLL_INTERVAL_MS = 5_000;
/** Lower bound on poll interval (1 s). */
const MIN_POLL_INTERVAL_MS = 1_000;
/** RFC 8628 §3.5 `slow_down` increment (+5 s). */
const SLOW_DOWN_INCREMENT_MS = 5_000;
/** Upper bound on poll interval after `slow_down` backoff (60 s). */
const MAX_POLL_INTERVAL_MS = 60_000;
/** Best-effort revocation timeout (5 s; matches `opencode` v2.6.7 `OpencodePlugin.oauth.revoke`). */
const REVOKE_TIMEOUT_MS = 5_000;
/** Safe user-code pattern (e.g. `ABCD-1234`). */
const USER_CODE = /^[A-Za-z0-9][A-Za-z0-9-]{2,31}$/;
/** Safe OAuth error code pattern. */
const ERROR_CODE = /^[a-z_]{1,64}$/;

export interface OpenCodeOAuthVendor {
  readonly fetch: typeof fetch;
  readonly now: () => number;
  /** Console base URL; defaults to `OPENCODE_CONSOLE_ORIGIN` (`https://opencode.ai/console`). */
  readonly server?: string;
  /** Request timeout override (ms); defaults to `OAUTH_TIMEOUT_MS`. */
  readonly timeoutMs?: number;
  /** Allow `http:` verification URLs (loopback test servers only; production always enforces `https:`). */
  readonly allowHttp?: boolean;
}

/** Sealed pending RFC 8628 device authorization attempt. */
export interface PendingOpenCodeSignIn {
  readonly deviceCode: string;
  readonly userCode: string;
  readonly verificationUri: string;
  readonly intervalMs: number;
  readonly nextPollAt: number;
  readonly expiresAt: number;
  readonly startedAt: number;
}

/** Sealed OpenCode Console OAuth credential owned exclusively by the Environment DO broker. */
export interface OpenCodeOAuthCredential {
  readonly type: "oauth";
  readonly access: string;
  readonly refresh: string;
  /** Access token expiry in epoch milliseconds. */
  readonly expiresAt: number;
  /** Last observed access token lifetime in ms (used to size adaptive refresh margin). */
  readonly ttlMs: number;
  readonly accountId: string | null;
  readonly email: string | null;
  readonly orgId: string | null;
  readonly orgName: string | null;
  /** Vendor rate-limit backoff deadline (epoch ms), if any. */
  readonly earliestRefreshAt?: number | null;
  /** Timestamp (epoch ms) when this credential was last successfully refreshed (for forced-refresh dedupe). */
  readonly lastRefreshedAt?: number | null;
}

export interface OpenCodeStartResult {
  readonly authorizeUrl: string;
  readonly userCode: string;
  readonly expiresAt: number;
  readonly intervalSeconds: number;
  readonly pending: PendingOpenCodeSignIn;
}

export type OpenCodePollResult =
  | { readonly ok: true; readonly credential: OpenCodeOAuthCredential }
  | { readonly ok: false; readonly waiting: PendingOpenCodeSignIn; readonly problem: string }
  | { readonly ok: false; readonly spent: true; readonly problem: string };

export type OpenCodeRefreshResult =
  | { readonly ok: true; readonly credential: OpenCodeOAuthCredential }
  | {
      readonly ok: false;
      readonly refused: boolean;
      readonly code?: string;
      readonly retryAt?: number;
      readonly problem: string;
    };

const JSON_HEADERS = {
  accept: "application/json",
  "content-type": "application/json",
  "user-agent": OPENCODE_USER_AGENT,
} as const;

const positive = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;

const nonEmptyString = (value: unknown): string | null =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : null;

const serverBaseOf = (vendor: OpenCodeOAuthVendor): string =>
  (vendor.server ?? OPENCODE_CONSOLE_ORIGIN).replace(/\/+$/, "");

const intervalMsOf = (seconds: unknown, fallback: number): number =>
  positive(seconds)
    ? Math.min(MAX_POLL_INTERVAL_MS, Math.max(MIN_POLL_INTERVAL_MS, Math.floor(seconds * 1000)))
    : fallback;

const deviceLifetimeMsOf = (seconds: unknown): number =>
  positive(seconds)
    ? Math.min(MAX_DEVICE_LIFETIME_MS, Math.max(MIN_DEVICE_LIFETIME_MS, Math.floor(seconds * 1000)))
    : DEFAULT_DEVICE_LIFETIME_MS;

/**
 * Resolves `verification_uri_complete` (which live OpenCode Console returns as a relative path such as
 * `/console/device?user_code=...&client_id=opencode-cli`) against `${server}/` and enforces scheme/origin safety.
 */
export const resolveOpenCodeVerificationUrl = (raw: unknown, server: string, allowHttp = false): string | undefined => {
  if (typeof raw !== "string" || raw.trim().length === 0) return undefined;
  let serverUrl: URL;
  let parsed: URL;
  try {
    serverUrl = new URL(`${server.replace(/\/+$/, "")}/`);
    parsed = new URL(raw.trim(), serverUrl);
  } catch {
    return undefined;
  }
  const schemeOk = parsed.protocol === "https:" || (allowHttp && parsed.protocol === "http:");
  if (!schemeOk || parsed.username !== "" || parsed.password !== "") return undefined;
  if (parsed.origin !== serverUrl.origin) return undefined;
  return parsed.toString();
};

const retryAfterMsOf = (response: Response, now: number): number | undefined => {
  const raw = response.headers.get("retry-after")?.trim();
  if (raw === undefined || raw === "") return undefined;
  if (/^\d+$/.test(raw)) return now + Math.min(15 * 60_000, Math.max(1_000, Number(raw) * 1000));
  const parsed = Date.parse(raw);
  if (Number.isNaN(parsed) || parsed <= now) return undefined;
  return Math.min(now + 15 * 60_000, parsed);
};

interface ConsoleUser {
  readonly id: string | null;
  readonly email: string | null;
}

interface ConsoleOrg {
  readonly id: string;
  readonly name: string | null;
}

const fetchConsoleUser = async (vendor: OpenCodeOAuthVendor, server: string, access: string): Promise<ConsoleUser> => {
  try {
    const response = await vendor.fetch(`${server}/api/user`, {
      method: "GET",
      headers: {
        accept: "application/json",
        authorization: `Bearer ${access}`,
        "user-agent": OPENCODE_USER_AGENT,
      },
      ...oauthRequestOptions({ timeoutMs: vendor.timeoutMs }),
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      return { id: null, email: null };
    }
    const body: unknown = await response.json().catch(() => undefined);
    const data = isRecord(body) && isRecord(body.data) ? body.data : isRecord(body) ? body : undefined;
    if (data === undefined) return { id: null, email: null };
    return { id: nonEmptyString(data.id), email: nonEmptyString(data.email) };
  } catch {
    return { id: null, email: null };
  }
};

const fetchConsoleOrgs = async (
  vendor: OpenCodeOAuthVendor,
  server: string,
  access: string,
): Promise<ReadonlyArray<ConsoleOrg>> => {
  try {
    const response = await vendor.fetch(`${server}/api/orgs`, {
      method: "GET",
      headers: {
        accept: "application/json",
        authorization: `Bearer ${access}`,
        "user-agent": OPENCODE_USER_AGENT,
      },
      ...oauthRequestOptions({ timeoutMs: vendor.timeoutMs }),
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      return [];
    }
    const body: unknown = await response.json().catch(() => undefined);
    const list = Array.isArray(body) ? body : isRecord(body) && Array.isArray(body.data) ? body.data : [];
    const orgs: Array<ConsoleOrg> = [];
    for (const item of list) {
      if (!isRecord(item)) continue;
      const id = nonEmptyString(item.id);
      if (id === null) continue;
      orgs.push({ id, name: nonEmptyString(item.name) });
    }
    return orgs;
  } catch {
    return [];
  }
};

/**
 * Selects the Console organization matching `anomalyco/opencode`'s `opencode.ts`:
 * matches `tokenOrgId` when present, otherwise sorts by `name` then `id` and picks the first.
 */
export const selectOpenCodeOrg = (
  orgs: ReadonlyArray<ConsoleOrg>,
  tokenOrgId: string | null,
): { readonly orgId: string | null; readonly orgName: string | null } => {
  if (tokenOrgId !== null) {
    const matched = orgs.find((org) => org.id === tokenOrgId);
    return { orgId: tokenOrgId, orgName: matched?.name ?? null };
  }
  if (orgs.length === 0) return { orgId: null, orgName: null };
  const sorted = [...orgs].sort((a, b) => (a.name ?? "").localeCompare(b.name ?? "") || a.id.localeCompare(b.id));
  const first = sorted[0]!;
  return { orgId: first.id, orgName: first.name };
};

/** Starts an RFC 8628 device authorization flow against OpenCode Console. */
export const startOpenCodeSignIn = async (vendor: OpenCodeOAuthVendor): Promise<OpenCodeStartResult> => {
  const server = serverBaseOf(vendor);
  let response: Response;
  try {
    response = await vendor.fetch(`${server}/auth/device/code`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ client_id: OPENCODE_CLIENT_ID, supports_org_scope: true }),
      ...oauthRequestOptions({ timeoutMs: vendor.timeoutMs }),
    });
  } catch (error) {
    throw new Error(
      `OpenCode Console could not be reached${outsideTimeoutClause(error, vendor.timeoutMs)}. Start sign-in again.`,
    );
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error(`OpenCode Console did not start device sign-in (HTTP ${response.status}). Start sign-in again.`);
  }
  const body: unknown = await response.json().catch(() => undefined);
  if (!isRecord(body)) {
    throw new Error("OpenCode Console returned an unusable device sign-in response. Start sign-in again.");
  }
  const deviceCode = nonEmptyString(body.device_code);
  const userCode = nonEmptyString(body.user_code);
  const verificationUri =
    resolveOpenCodeVerificationUrl(body.verification_uri_complete, server, vendor.allowHttp === true) ??
    resolveOpenCodeVerificationUrl(body.verification_uri, server, vendor.allowHttp === true);
  if (deviceCode === null || userCode === null || !USER_CODE.test(userCode) || verificationUri === undefined) {
    throw new Error("OpenCode Console returned an unusable device sign-in response. Start sign-in again.");
  }
  const now = vendor.now();
  const intervalMs = intervalMsOf(body.interval, DEFAULT_POLL_INTERVAL_MS);
  const lifetimeMs = deviceLifetimeMsOf(body.expires_in);
  const pending: PendingOpenCodeSignIn = {
    deviceCode,
    userCode,
    verificationUri,
    intervalMs,
    nextPollAt: now + intervalMs,
    expiresAt: now + lifetimeMs,
    startedAt: now,
  };
  return {
    authorizeUrl: verificationUri,
    userCode,
    expiresAt: pending.expiresAt,
    intervalSeconds: intervalMs / 1000,
    pending,
  };
};

const WAITING_TEXT = "Waiting for you to approve OpenCode sign-in in your browser.";
const EXPIRED_TEXT = "OpenCode's device code expired before it was approved. Start sign-in again.";

/** Polls OpenCode Console once for a pending RFC 8628 device authorization attempt. */
export const pollOpenCodeSignIn = async (
  vendor: OpenCodeOAuthVendor,
  pending: PendingOpenCodeSignIn,
): Promise<OpenCodePollResult> => {
  const now = vendor.now();
  if (now >= pending.expiresAt) return { ok: false, spent: true, problem: EXPIRED_TEXT };
  if (now < pending.nextPollAt) return { ok: false, waiting: pending, problem: WAITING_TEXT };

  const wait = (problem: string, intervalMs = pending.intervalMs): OpenCodePollResult => {
    const capped = Math.min(MAX_POLL_INTERVAL_MS, Math.max(MIN_POLL_INTERVAL_MS, intervalMs));
    return {
      ok: false,
      problem,
      waiting: { ...pending, intervalMs: capped, nextPollAt: vendor.now() + capped },
    };
  };

  const server = serverBaseOf(vendor);
  let response: Response;
  try {
    response = await vendor.fetch(`${server}/auth/device/token`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        grant_type: OPENCODE_DEVICE_GRANT_TYPE,
        device_code: pending.deviceCode,
        client_id: OPENCODE_CLIENT_ID,
      }),
      ...oauthRequestOptions({ timeoutMs: vendor.timeoutMs }),
    });
  } catch (error) {
    return wait(
      `OpenCode Console could not be reached${outsideTimeoutClause(error, vendor.timeoutMs)}: still waiting.`,
    );
  }

  const body: unknown = await response.json().catch(() => undefined);
  if (!isRecord(body)) {
    return wait(`OpenCode Console did not answer the sign-in poll (HTTP ${response.status}): still waiting.`);
  }

  const access = nonEmptyString(body.access_token);
  const refresh = nonEmptyString(body.refresh_token);
  if (!response.ok || access === null || refresh === null) {
    const errorCode = typeof body.error === "string" && ERROR_CODE.test(body.error) ? body.error : undefined;
    switch (errorCode) {
      case "authorization_pending":
        return wait(WAITING_TEXT);
      case "slow_down":
        return wait(WAITING_TEXT, intervalMsOf(body.interval, pending.intervalMs + SLOW_DOWN_INCREMENT_MS));
      case "expired_token":
        return { ok: false, spent: true, problem: EXPIRED_TEXT };
      case "access_denied":
        return { ok: false, spent: true, problem: "OpenCode sign-in was declined. Start sign-in again to retry." };
      default: {
        if (response.status === 429) {
          const retryAt = retryAfterMsOf(response, vendor.now());
          const backoffMs =
            retryAt === undefined
              ? pending.intervalMs + SLOW_DOWN_INCREMENT_MS
              : Math.max(MIN_POLL_INTERVAL_MS, retryAt - vendor.now());
          return wait(WAITING_TEXT, backoffMs);
        }
        if (response.status >= 400 && response.status < 500 && errorCode !== undefined) {
          return {
            ok: false,
            spent: true,
            problem: `OpenCode Console refused the device sign-in (${errorCode}). Start sign-in again.`,
          };
        }
        return wait(`OpenCode Console did not answer the sign-in poll (HTTP ${response.status}): still waiting.`);
      }
    }
  }

  const grantedAt = vendor.now();
  const ttlMs = positive(body.expires_in) ? Math.floor(body.expires_in * 1000) : DEFAULT_OPENCODE_TTL_MS;
  const tokenOrgId = nonEmptyString(body.org_id);
  const [user, orgs] = await Promise.all([
    fetchConsoleUser(vendor, server, access),
    fetchConsoleOrgs(vendor, server, access),
  ]);
  const org = selectOpenCodeOrg(orgs, tokenOrgId);
  return {
    ok: true,
    credential: {
      type: "oauth",
      access,
      refresh,
      expiresAt: grantedAt + ttlMs,
      ttlMs,
      accountId: user.id,
      email: user.email,
      orgId: org.orgId,
      orgName: org.orgName,
      earliestRefreshAt: null,
      lastRefreshedAt: grantedAt,
    },
  };
};

/** Refreshes a single-use rotating OpenCode Console refresh token. */
export const refreshOpenCode = async (
  vendor: OpenCodeOAuthVendor,
  credential: OpenCodeOAuthCredential,
): Promise<OpenCodeRefreshResult> => {
  const server = serverBaseOf(vendor);
  let response: Response;
  try {
    response = await vendor.fetch(`${server}/auth/device/token`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        grant_type: "refresh_token",
        refresh_token: credential.refresh,
        client_id: OPENCODE_CLIENT_ID,
      }),
      ...oauthRequestOptions({ timeoutMs: vendor.timeoutMs }),
    });
  } catch (error) {
    return {
      ok: false,
      refused: false,
      problem: `OpenCode Console could not be reached${outsideTimeoutClause(error, vendor.timeoutMs)}`,
    };
  }

  if (!response.ok) {
    const { code } = await oauthErrorOf(response);
    const refused = response.status === 400 && code === "invalid_grant";
    const retryAt = response.status === 429 ? retryAfterMsOf(response, vendor.now()) : undefined;
    return {
      ok: false,
      refused,
      ...(code === undefined ? {} : { code }),
      ...(retryAt === undefined ? {} : { retryAt }),
      problem: refused
        ? "OpenCode Console refused the sign-in refresh (invalid_grant)"
        : `OpenCode Console refresh failed (HTTP ${response.status})`,
    };
  }

  const body: unknown = await response.json().catch(() => undefined);
  if (!isRecord(body)) {
    return { ok: false, refused: false, problem: "OpenCode Console returned an unusable refresh response" };
  }
  const access = nonEmptyString(body.access_token);
  const rotatedRefresh = body.refresh_token === undefined ? credential.refresh : nonEmptyString(body.refresh_token);
  if (access === null || rotatedRefresh === null) {
    return { ok: false, refused: false, problem: "OpenCode Console returned an incomplete refresh response" };
  }
  const now = vendor.now();
  const ttlMs = positive(body.expires_in) ? Math.floor(body.expires_in * 1000) : credential.ttlMs;
  const tokenOrgId = nonEmptyString(body.org_id);
  return {
    ok: true,
    credential: {
      ...credential,
      access,
      refresh: rotatedRefresh,
      expiresAt: now + ttlMs,
      ttlMs,
      orgId: tokenOrgId ?? credential.orgId,
      earliestRefreshAt: null,
      lastRefreshedAt: now,
    },
  };
};

/** Best-effort revocation of an OpenCode Console refresh token family (5 s timeout). */
export const revokeOpenCode = async (
  vendor: OpenCodeOAuthVendor,
  refreshToken: string,
): Promise<{ readonly confirmed: boolean }> => {
  if (refreshToken.trim() === "") return { confirmed: false };
  const server = serverBaseOf(vendor);
  try {
    const response = await vendor.fetch(`${server}/auth/oauth/revoke`, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/x-www-form-urlencoded",
        "user-agent": OPENCODE_USER_AGENT,
      },
      body: new URLSearchParams({
        token: refreshToken,
        token_type_hint: "refresh_token",
        client_id: OPENCODE_CLIENT_ID,
      }).toString(),
      ...oauthRequestOptions({ timeoutMs: Math.min(vendor.timeoutMs ?? REVOKE_TIMEOUT_MS, REVOKE_TIMEOUT_MS) }),
    });
    void response.body?.cancel().catch(() => undefined);
    return { confirmed: response.ok };
  } catch {
    return { confirmed: false };
  }
};
