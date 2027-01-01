// OpenCode Console per-process refresh & API bridge in `WorkspaceProxy` (ADR-0051):
// - `POST /t3flare/opencode-console/auth/device/token`: validates the per-process Console Handle (capped 8 KiB JSON
//   body, `grant_type: "refresh_token"`), asks `WorkspaceDO.opencodeConsoleRefresh` -> `EnvironmentDO.opencodeDirectAccess`
//   with `force: true` (deduped single-flight), and returns a fresh access token while echoing the process Handle as
//   `refresh_token`. The real rotating Console refresh token never enters the Container.
// - `POST /t3flare/opencode-console/auth/oauth/revoke`: returns `200 { ok: true }` locally without forwarding upstream,
//   so a Container process cannot revoke the Owner's shared Console sign-in.
// - `/t3flare/opencode-console/api/...`: validates path segments against traversal/encoding bypasses (`leavesBase`) and
//   proxies to `https://opencode.ai/console/api/...` with allowlisted headers only, `redirect: "manual"`, zero ambient
//   credentials. Null-body statuses (`204`, `205`, `304`) pass through with a null body; safe `https:` / same-origin
//   relative redirects (`301`, `302`, `303`, `307`, `308`) without embedded credentials pass through so `opencode`'s
//   own `follow()` can fetch presigned Console skills and web search gateways while malformed/unsafe redirects fail 502.
// - Every other path under `/t3flare/opencode-console` returns `404`. Never logs tokens, handles, or request/response bodies.
import { OPENCODE_CONSOLE_ORIGIN, OPENCODE_CONSOLE_PREFIX } from "@t3flare/models/relay";
import { HANDLE } from "@t3flare/workspace-client";

import { DROPPED_RESPONSE, leavesBase } from "./modelRelay.ts";
import type { HandleCaller } from "./processHost.ts";
import { declaredLength, readCapped } from "./routedBody.ts";

/** Maximum request body size for `/auth/device/token` refresh requests (8 KiB; guards proxy memory). */
export const MAX_OPENCODE_TOKEN_BODY_BYTES = 8 * 1024;

/** Allowlisted request headers forwarded to `https://opencode.ai/console/api/...` (lowercase). */
const ALLOWED_API_HEADERS: ReadonlySet<string> = new Set([
  "authorization",
  "accept",
  "content-type",
  "x-org-id",
  "user-agent",
  "if-none-match",
]);

/** HTTP statuses that must carry a null body in Fetch / workerd `Response`. */
const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([204, 205, 304]);

/** HTTP redirect statuses allowed to forward when `Location` passes origin/scheme/credential validation. */
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

export type OpenCodeConsoleRefreshAnswer =
  | {
      readonly ok: true;
      readonly handleId: string;
      readonly access: string;
      readonly expiresAt: number;
      readonly orgId: string | null;
    }
  | {
      readonly ok: false;
      readonly handleId: string | null;
      readonly reason: "signed_out" | "transient";
      readonly message: string;
    };

export interface OpenCodeConsoleDeps {
  readonly refresh: (input: { readonly handle: string }) => Promise<OpenCodeConsoleRefreshAnswer>;
  readonly fetch: (request: Request) => Promise<Response>;
  readonly log: (event: Record<string, unknown>) => void;
  readonly now: () => number;
  /** Console upstream origin; defaults to `OPENCODE_CONSOLE_ORIGIN` (`https://opencode.ai/console`). */
  readonly origin?: string;
}

export interface AuthorizeOpenCodeConsoleDeps {
  readonly destroyed: boolean;
  readonly caller: (handle: string | null) => (HandleCaller & { readonly instanceId: string }) | null;
  readonly directAccess: (input: {
    readonly instanceId: string;
  }) => Promise<
    | { readonly ok: true; readonly access: string; readonly expiresAt: number; readonly orgId: string | null }
    | { readonly ok: false; readonly reason: "signed_out" | "transient"; readonly message: string }
  >;
}

export const isOpenCodeConsolePath = (pathname: string): boolean =>
  pathname === OPENCODE_CONSOLE_PREFIX || pathname.startsWith(`${OPENCODE_CONSOLE_PREFIX}/`);

const jsonResponse = (status: number, body: Record<string, unknown>): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

/**
 * Validates an upstream 3xx `Location` header before forwarding the redirect to `opencode` in the Container:
 * allows explicit `https://` URLs or clean single-slash same-origin relative paths (`/…`) with zero embedded
 * credentials (`username`/`password`). Rejects protocol-relative (`//…`, `/\…`, `\\…`), backslash-prefixed, `http:`,
 * `javascript:`, credentialed, or malformed URLs before forwarding.
 */
const isSafeRedirectLocation = (rawLocation: string | null, base: URL): boolean => {
  const trimmed = rawLocation?.trim() ?? "";
  if (trimmed === "" || /^[/\\]{2}/.test(trimmed) || trimmed.startsWith("\\")) return false;
  let resolved: URL;
  try {
    resolved = new URL(trimmed, base);
  } catch {
    return false;
  }
  if (resolved.username !== "" || resolved.password !== "") return false;
  if (/^https:\/\//i.test(trimmed)) return resolved.protocol === "https:";
  return trimmed.startsWith("/") && resolved.origin === base.origin;
};

/**
 * Workspace DO side of `/t3flare/opencode-console/auth/device/token`: verifies `handle` belongs to a live process
 * started with `opencodeConsole` (rejects unknown, exited, and model-relay handles) and fetches a fresh access token
 * from the Environment DO's single-flight OpenCode broker.
 */
export const authorizeOpenCodeConsoleRefresh = async (
  input: { readonly handle: string },
  deps: AuthorizeOpenCodeConsoleDeps,
): Promise<OpenCodeConsoleRefreshAnswer> => {
  if (deps.destroyed) {
    return { ok: false, handleId: null, reason: "signed_out", message: "this Workspace was deleted" };
  }
  const caller = deps.caller(input.handle);
  if (caller === null) {
    return { ok: false, handleId: null, reason: "signed_out", message: "unknown or revoked Console handle" };
  }
  try {
    const access = await deps.directAccess({ instanceId: caller.instanceId });
    if (!access.ok) {
      return { ok: false, handleId: caller.key, reason: access.reason, message: access.message };
    }
    return {
      ok: true,
      handleId: caller.key,
      access: access.access,
      expiresAt: access.expiresAt,
      orgId: access.orgId,
    };
  } catch {
    return {
      ok: false,
      handleId: caller.key,
      reason: "transient",
      message: "OpenCode Console broker did not answer",
    };
  }
};

/** Handles a Container request under `/t3flare/opencode-console`. */
export const handleOpenCodeConsole = async (request: Request, deps: OpenCodeConsoleDeps): Promise<Response> => {
  const started = deps.now();
  const url = new URL(request.url);
  const subpath = url.pathname.startsWith(OPENCODE_CONSOLE_PREFIX)
    ? url.pathname.slice(OPENCODE_CONSOLE_PREFIX.length)
    : "";

  const log = (route: string, status: number, extra: Record<string, unknown> = {}) =>
    deps.log({
      t3flare: "opencode-console",
      route,
      method: request.method,
      status,
      ms: deps.now() - started,
      ...extra,
    });

  if (subpath === "/auth/device/token") {
    if (request.method !== "POST") {
      log("token", 405);
      return jsonResponse(405, { error: "invalid_request" });
    }
    const read = await readCapped(request.body, declaredLength(request.headers), MAX_OPENCODE_TOKEN_BODY_BYTES);
    if ("tooLarge" in read) {
      log("token", 413);
      return jsonResponse(413, {
        error: "invalid_request",
        error_description: `Request body exceeds MAX_OPENCODE_TOKEN_BODY_BYTES (${MAX_OPENCODE_TOKEN_BODY_BYTES} bytes)`,
      });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(read.bytes));
    } catch {
      log("token", 400, { why: "malformed-json" });
      return jsonResponse(400, { error: "invalid_request" });
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      log("token", 400, { why: "invalid-body" });
      return jsonResponse(400, { error: "invalid_request" });
    }
    const record = parsed as Record<string, unknown>;
    const grantType = record.grant_type;
    const handle = typeof record.refresh_token === "string" ? record.refresh_token.trim() : "";
    if (grantType !== "refresh_token" || !HANDLE.test(handle)) {
      log("token", 400, { why: "invalid-grant-or-handle" });
      return jsonResponse(400, { error: "invalid_grant" });
    }
    let refreshed: OpenCodeConsoleRefreshAnswer;
    try {
      refreshed = await deps.refresh({ handle });
    } catch {
      log("token", 503, { why: "workspace-unreachable" });
      return jsonResponse(503, { error: "temporarily_unavailable" });
    }
    if (!refreshed.ok) {
      const status = refreshed.reason === "signed_out" ? 400 : 503;
      log("token", status, { handle: refreshed.handleId, reason: refreshed.reason });
      return jsonResponse(status, {
        error: refreshed.reason === "signed_out" ? "invalid_grant" : "temporarily_unavailable",
      });
    }
    const expiresIn = Math.max(60, Math.floor((refreshed.expiresAt - deps.now()) / 1000));
    log("token", 200, { handle: refreshed.handleId, expiresIn });
    return jsonResponse(200, {
      access_token: refreshed.access,
      refresh_token: handle,
      expires_in: expiresIn,
      ...(refreshed.orgId === null ? {} : { org_id: refreshed.orgId }),
    });
  }

  if (subpath === "/auth/oauth/revoke") {
    if (request.method !== "POST") {
      log("revoke", 405);
      return jsonResponse(405, { error: "invalid_request" });
    }
    // Never forward upstream: a Container cannot revoke the Owner's shared Console sign-in.
    void request.body?.cancel().catch(() => undefined);
    log("revoke", 200, { localOnly: true });
    return jsonResponse(200, { ok: true });
  }

  if (subpath.startsWith("/api/")) {
    if (leavesBase(subpath)) {
      log("api", 400, { why: "invalid-path" });
      return jsonResponse(400, { error: "invalid_request" });
    }
    const origin = (deps.origin ?? OPENCODE_CONSOLE_ORIGIN).replace(/\/+$/, "");
    const target = new URL(`${origin}${subpath}${url.search}`);
    const headers = new Headers();
    for (const [name, value] of request.headers) {
      if (ALLOWED_API_HEADERS.has(name.toLowerCase())) headers.set(name, value);
    }
    const hasBody = request.method !== "GET" && request.method !== "HEAD";
    let upstream: Response;
    try {
      upstream = await deps.fetch(
        new Request(target, {
          method: request.method,
          headers,
          body: hasBody ? request.body : null,
          redirect: "manual",
          signal: request.signal,
          ...({ duplex: "half" } as RequestInit),
        }),
      );
    } catch (error) {
      log("api", 502, { why: error instanceof Error ? error.name : "error" });
      return jsonResponse(502, { error: "bad_gateway" });
    }
    if (upstream.status >= 300 && upstream.status < 400 && upstream.status !== 304) {
      const safe =
        REDIRECT_STATUSES.has(upstream.status) && isSafeRedirectLocation(upstream.headers.get("location"), target);
      if (!safe) {
        void upstream.body?.cancel().catch(() => undefined);
        log("api", 502, { why: `unsafe-redirect-${upstream.status}` });
        return jsonResponse(502, { error: "bad_gateway" });
      }
    }
    const responseHeaders = new Headers();
    for (const [name, value] of upstream.headers) {
      if (!DROPPED_RESPONSE.has(name.toLowerCase())) responseHeaders.append(name, value);
    }
    if (NULL_BODY_STATUSES.has(upstream.status)) {
      void upstream.body?.cancel().catch(() => undefined);
      log("api", upstream.status);
      return new Response(null, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers: responseHeaders,
      });
    }
    log("api", upstream.status);
    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: responseHeaders,
    });
  }

  log("unknown", 404);
  return jsonResponse(404, { error: "not_found" });
};
