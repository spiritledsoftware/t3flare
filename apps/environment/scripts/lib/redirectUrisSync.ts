// @effect-diagnostics globalFetch:off globalTimers:off globalDate:off
// Deploy-time sync for Owner-client redirect URIs (ADR-0053): `alchemy.run.ts` reads the live Environment's redirect
// URIs before reconciling `SettingsAccess`, and `stage.ts` marks the applied revision after `alchemy deploy` succeeds.
import { validateRedirectUris } from "../../src/settings/redirectUris.ts";
import type { AdminCall } from "./modelEndpoint.ts";

export const REDIRECT_URIS_PANEL_PATH = "/_t3flare/settings/api/mcp/redirect-uris";
export const REDIRECT_URIS_APPLIED_PANEL_PATH = `${REDIRECT_URIS_PANEL_PATH}/applied`;

/** How long one live fetch waits before timing out (10s, with 1 retry = 20s max so recovery deploys never stall). */
const FETCH_TIMEOUT_MS = 10_000;
/** Pause between the initial live fetch and its single retry on 5xx/network errors. */
const RETRY_DELAY_MS = 1_500;
/** Pause between post-deploy `/applied` attempts while a fresh Worker or rotated Access service token warms up. */
const MARK_APPLIED_RETRY_MS = 3_000;

export type LiveRedirectUrisResult =
  | { readonly kind: "ok"; readonly uris: ReadonlyArray<string>; readonly revision: number }
  | { readonly kind: "upgrade" }
  | { readonly kind: "unavailable"; readonly reason: string };

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const isValidRevision = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/**
 * Reads the live Environment's stored Owner-client redirect URIs via the stage's Access service token and admin token.
 * Distinguishes steady-state (`ok`), pre-feature Worker (`upgrade`, panel 404 with `x-content-type-options: nosniff`),
 * and recovery/auth/malformed failures (`unavailable`, where Alchemy omits `allowedUris` so Cloudflare's live
 * `observed.allowedUris` stays untouched).
 */
export const fetchLiveRedirectUris = async (input: {
  readonly host: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly adminToken: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly timeoutMs?: number;
  readonly retries?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}): Promise<LiveRedirectUrisResult> => {
  const fetcher = input.fetch ?? globalThis.fetch;
  const timeoutMs = input.timeoutMs ?? FETCH_TIMEOUT_MS;
  const maxAttempts = 1 + (input.retries ?? 1);
  const sleep = input.sleep ?? defaultSleep;
  const endpoint = `https://${input.host}${REDIRECT_URIS_PANEL_PATH}`;

  let lastReason = "unknown error";
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const response = await fetcher(endpoint, {
        method: "GET",
        redirect: "manual",
        headers: {
          "cf-access-client-id": input.clientId,
          "cf-access-client-secret": input.clientSecret,
          authorization: `Bearer ${input.adminToken}`,
          accept: "application/json",
        },
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (response.status === 404) {
        // `panel.ts` sets `x-content-type-options: nosniff` on every response (including 404 for routes a pre-feature
        // Worker does not have yet), whereas `worker.ts` returns bare `404 Not found\n` when Access/admin auth fails.
        if (response.headers.get("x-content-type-options") === "nosniff") return { kind: "upgrade" };
        return { kind: "unavailable", reason: "HTTP 404 (panel auth refused or endpoint unreachable)" };
      }
      if (response.status === 200) {
        let body: unknown;
        try {
          body = await response.json();
        } catch {
          return { kind: "unavailable", reason: "invalid JSON from redirect-uris endpoint" };
        }
        if (typeof body !== "object" || body === null) {
          return { kind: "unavailable", reason: "non-object JSON from redirect-uris endpoint" };
        }
        const record = body as { uris?: unknown; revision?: unknown };
        if (!isValidRevision(record.revision)) {
          return { kind: "unavailable", reason: "missing or invalid revision from redirect-uris endpoint" };
        }
        const validated = validateRedirectUris(record.uris);
        if (!validated.ok) {
          return { kind: "unavailable", reason: `invalid redirect URIs from live Environment: ${validated.error}` };
        }
        return { kind: "ok", uris: validated.uris, revision: record.revision };
      }

      lastReason = `HTTP ${response.status}`;
      // Retry only 5xx (transient Worker/edge errors); 3xx/4xx (e.g. Access 302 login redirect, 401/403) fail immediately.
      if (response.status < 500) return { kind: "unavailable", reason: lastReason };
    } catch (error: unknown) {
      lastReason = error instanceof Error ? error.message : String(error);
    }

    if (attempt < maxAttempts) await sleep(RETRY_DELAY_MS);
  }
  return { kind: "unavailable", reason: lastReason };
};

/**
 * Notifies the deployed Environment that `{ revision, uris }` were reconciled onto `SettingsAccess`, retrying transient
 * post-deploy warmup and Access service-token propagation errors (including `worker.ts` 404 refusals and 429) up to
 * `waitMs`.
 */
export const markAppliedRedirectUris = async (
  admin: AdminCall,
  applied: { readonly revision: number; readonly uris: ReadonlyArray<string> },
  options: {
    readonly waitMs: number;
    readonly sleep?: (ms: number) => Promise<void>;
    readonly now?: () => number;
  },
): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> => {
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const deadline = now() + options.waitMs;
  let lastError = "no response";
  for (;;) {
    try {
      const response = await admin("POST", REDIRECT_URIS_APPLIED_PANEL_PATH, {
        revision: applied.revision,
        uris: applied.uris,
      });
      if (response.status === 200) return { ok: true };
      const body = response.text.trim();
      lastError = body === "" ? `HTTP ${response.status}` : `HTTP ${response.status}: ${body}`;
      // Genuine validation (400) or non-service-token caller (403) errors do not improve on retry; 404/401/408/429/5xx
      // can occur transiently while Access propagates a newly created or rotated service token (`worker.ts` returns 404).
      if (response.status === 400 || response.status === 403) {
        return { ok: false, error: lastError };
      }
    } catch (error: unknown) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    if (now() >= deadline) return { ok: false, error: lastError };
    await sleep(MARK_APPLIED_RETRY_MS);
  }
};
