// @effect-diagnostics effectFnOpportunity:off globalDate:off
// Pre-warms external `/mcp/up/<name>` gateway handshakes before Antigravity (`agy`) sends ACP `session/new`
// (or `session/load` / `session/resume` / `session/fork`).
//
// `agy` 1.5.27–1.5.28 hard-codes a 5 s deadline in `(*Server).preloadMCPServers` (`session_handlers.go`). Any MCP
// server whose cold `initialize` + `tools/list` takes >5 s (e.g. `executor` exposing dozens of upstream apps in
// 20–30 s) is cancelled at 5 s, left absent for the entire Turn 1, and never reconnected while idle.
//
// Pre-warming runs the upstream handshake (`server/discover` -> stateless `tools/list` for MCP 2026-07-28, or
// `server/discover` -> `initialize` -> `notifications/initialized` -> `tools/list` for 2025-11-25/2025-03-26)
// through the bindings-free `t3flare-mcp` Worker (`gatewayFetch`, ADR-0028) ahead of `session/new`, claims any real
// `mcp-session-id` on the gateway route, and stores a single-use, `(threadId, credentialId, serverName)`-scoped reply
// set. When `agy` connects during `preloadMCPServers`, `layerCloudMcpGatewayHttp` serves those verbatim upstream
// replies (rewriting only the JSON-RPC `id`) in milliseconds, and every subsequent request (`subscriptions/listen`,
// `tools/call`, pagination, SSE, `DELETE`, reconnects) streams straight through to the upstream.
import { MCP_RESULT_KIB } from "@t3flare/harness-registry";
import { SETTINGS_SERVER } from "@t3flare/harness-registry/mcp";
import { mcpServerVariableRecord, type ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpClient, HttpClientError, HttpClientRequest } from "effect/http";
import * as Stream from "effect/Stream";
import type * as EffectAcpSchema from "effect-acp/compat";

import type * as McpClientOAuth from "t3/src/mcp/McpClientOAuth.ts";
import type * as McpGateway from "t3/src/mcp/McpGateway.ts";
import type { McpThreadInvocationScope } from "t3/src/mcp/McpInvocationContext.ts";
import type * as McpSessionRegistry from "t3/src/mcp/McpSessionRegistry.ts";
import { workersLog } from "../platform/workersLog.ts";

/**
 * Guards `McpGatewayPrewarmer` against a hung external MCP server while giving slow OAuth upstreams (e.g. servers
 * loading dozens of connectors that exceed `agy`'s hard-coded 5 s `preloadMCPServers` deadline) generous headroom
 * to complete `initialize` + `tools/list` before ACP `session/new`.
 */
export const ANTIGRAVITY_PREWARM_TIMEOUT_MS = 60_000;

/** Bounds how long an unconsumed pre-warmed handshake stays in Environment DO memory if ACP never connects. */
export const ANTIGRAVITY_PREWARM_TTL_MS = 120_000;

/**
 * Memory-safety cap for buffered pre-warmed handshake responses inside the 128 MB Environment DO isolate; oversized
 * replies are not cached and fall back to normal streaming pass-through.
 */
export const ANTIGRAVITY_PREWARM_MAX_BYTES = MCP_RESULT_KIB * 1024;

const SESSION_HEADER = "mcp-session-id";
const PROTOCOL_VERSION_HEADER = "mcp-protocol-version";
const DISCOVER_PROTOCOL_VERSION = "2026-07-28";
const INITIALIZE_PROTOCOL_VERSION = "2025-11-25";

const ANTIGRAVITY_CLIENT_INFO = { name: "antigravity-client", version: "v1.0.0" } as const;
const ANTIGRAVITY_CLIENT_CAPABILITIES = {
  elicitation: { form: {}, url: {} },
  roots: { listChanged: true },
} as const;

const DISCOVER_RPC_ID = 1;
const INITIALIZE_RPC_ID = 2;
const TOOLS_LIST_RPC_ID = 3;

const DISCOVER_META = {
  "io.modelcontextprotocol/clientCapabilities": ANTIGRAVITY_CLIENT_CAPABILITIES,
  "io.modelcontextprotocol/clientInfo": ANTIGRAVITY_CLIENT_INFO,
  "io.modelcontextprotocol/protocolVersion": DISCOVER_PROTOCOL_VERSION,
} as const;

const DISCOVER_BODY = JSON.stringify({
  jsonrpc: "2.0",
  id: DISCOVER_RPC_ID,
  method: "server/discover",
  params: { _meta: DISCOVER_META },
});
const INITIALIZE_BODY = JSON.stringify({
  jsonrpc: "2.0",
  id: INITIALIZE_RPC_ID,
  method: "initialize",
  params: {
    clientInfo: ANTIGRAVITY_CLIENT_INFO,
    protocolVersion: INITIALIZE_PROTOCOL_VERSION,
    capabilities: ANTIGRAVITY_CLIENT_CAPABILITIES,
  },
});
const INITIALIZED_BODY = JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
const TOOLS_LIST_BODY = JSON.stringify({ jsonrpc: "2.0", id: TOOLS_LIST_RPC_ID, method: "tools/list", params: {} });
const TOOLS_LIST_2026_BODY = JSON.stringify({
  jsonrpc: "2.0",
  id: TOOLS_LIST_RPC_ID,
  method: "tools/list",
  params: { _meta: DISCOVER_META },
});

const isHttpMcpServer = (
  server: EffectAcpSchema.McpServer,
): server is Extract<EffectAcpSchema.McpServer, { readonly type: "http" }> =>
  "type" in server && server.type === "http";

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

export interface GatewayPrewarmTarget {
  readonly name: string;
  /** Raw bearer token (without `Bearer ` prefix), passed to `McpSessionRegistry.resolve`. */
  readonly bearer: string;
}

export interface McpGatewayPrewarmerService {
  readonly prewarm: (targets: ReadonlyArray<GatewayPrewarmTarget>) => Effect.Effect<void>;
}

/**
 * Optional pre-warmer for external `/mcp/up/<name>` MCP servers, provided in `composition.ts` so `AntigravityCliDriver`
 * warms slow OAuth/static-header servers ahead of `agy`'s 5 s `session/new` preload deadline without adding required
 * test-layer dependencies.
 */
export const McpGatewayPrewarmer = Context.Reference<McpGatewayPrewarmerService>(
  "@t3flare/environment/t3/mcpGatewayPrewarm/McpGatewayPrewarmer",
  { defaultValue: () => ({ prewarm: () => Effect.void }) },
);

export interface WarmedHttpReply {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
  readonly rpcId: string | number | undefined;
}

export interface WarmedMcpHandshake {
  readonly threadId: ThreadId;
  readonly credentialId: string;
  readonly serverName: string;
  readonly expiresAt: number;
  readonly sessionId: string | undefined;
  /** False for stateless MCP `2026-07-28` (`server/discover` -> `tools/list` directly without `initialize`). */
  readonly requiresInitialize: boolean;
  discover: WarmedHttpReply | undefined;
  initialize: WarmedHttpReply | undefined;
  initializeServed: boolean;
  initializedPending: boolean;
  toolsList: WarmedHttpReply | undefined;
}

export interface ParsedMcpPostBody {
  readonly method: string | undefined;
  readonly id: string | number | undefined;
  readonly hasCursor: boolean;
}

export const parseMcpPostBody = (body: Uint8Array): ParsedMcpPostBody => {
  try {
    const parsed: unknown = JSON.parse(textDecoder.decode(body));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { method: undefined, id: undefined, hasCursor: false };
    }
    const record = parsed as Record<string, unknown>;
    const method = typeof record.method === "string" ? record.method : undefined;
    const id = typeof record.id === "string" || typeof record.id === "number" ? record.id : undefined;
    const params = record.params;
    const hasCursor =
      typeof params === "object" &&
      params !== null &&
      !Array.isArray(params) &&
      (params as Record<string, unknown>).cursor !== undefined;
    return { method, id, hasCursor };
  } catch {
    return { method: undefined, id: undefined, hasCursor: false };
  }
};

const isJsonRpcEnvelope = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  (value as Record<string, unknown>).jsonrpc === "2.0";

const extractJsonRpcMessage = (
  body: Uint8Array,
  contentType: string | undefined,
): Record<string, unknown> | undefined => {
  const lower = (contentType ?? "").toLowerCase();
  const text = textDecoder.decode(body);
  if (lower.includes("text/event-stream")) {
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data.length === 0) continue;
      try {
        const parsed: unknown = JSON.parse(data);
        if (isJsonRpcEnvelope(parsed) && ("result" in parsed || "error" in parsed)) {
          return parsed;
        }
      } catch {
        // Ignore non-JSON SSE data frames.
      }
    }
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return isJsonRpcEnvelope(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Rewrites ONLY the JSON-RPC `id` in a pre-warmed `application/json` or `text/event-stream` reply to match the
 * incoming client's `id`, leaving every other byte/event frame untouched. Returns `body` unchanged when `toId` is
 * absent or matches `fromId`, or when `body` is not JSON-RPC (e.g. a plain-text HTTP 404/405 for `server/discover`).
 */
export const rewriteJsonRpcReplyId = (
  body: Uint8Array,
  contentType: string | undefined,
  fromId: string | number | undefined,
  toId: string | number | undefined,
): Uint8Array => {
  if (fromId === undefined || toId === undefined || fromId === toId) return body;
  const lower = (contentType ?? "").toLowerCase();
  const text = textDecoder.decode(body);
  if (lower.includes("text/event-stream")) {
    let changed = false;
    const rewritten = text
      .split("\n")
      .map((rawLine) => {
        const hasCr = rawLine.endsWith("\r");
        const line = hasCr ? rawLine.slice(0, -1) : rawLine;
        if (!line.startsWith("data:")) return rawLine;
        const rawData = line.slice(5);
        const leadingSpace = rawData.startsWith(" ") ? " " : "";
        const trimmed = rawData.trim();
        if (trimmed.length === 0) return rawLine;
        try {
          const parsed: unknown = JSON.parse(trimmed);
          if (isJsonRpcEnvelope(parsed) && parsed.id === fromId) {
            changed = true;
            return `data:${leadingSpace}${JSON.stringify({ ...parsed, id: toId })}${hasCr ? "\r" : ""}`;
          }
        } catch {
          // Leave non-JSON SSE lines untouched.
        }
        return rawLine;
      })
      .join("\n");
    return changed ? textEncoder.encode(rewritten) : body;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (isJsonRpcEnvelope(parsed) && parsed.id === fromId) {
      return textEncoder.encode(JSON.stringify({ ...parsed, id: toId }));
    }
  } catch {
    // Plain-text or non-JSON error body: return verbatim.
  }
  return body;
};

/** Extracts external `/mcp/up/<name>` servers (excluding internal `settings`) from an ACP activation's HTTP server list. */
export const extractGatewayPrewarmTargets = (
  servers: ReadonlyArray<EffectAcpSchema.McpServer> | undefined,
  t3McpUrl: string,
): ReadonlyArray<GatewayPrewarmTarget> => {
  if (servers === undefined || servers.length === 0 || t3McpUrl.length === 0) return [];
  const gatewayPrefix = `${t3McpUrl.replace(/\/$/, "")}/up/`;
  const seen = new Set<string>();
  const targets: Array<GatewayPrewarmTarget> = [];
  for (const server of servers) {
    if (!isHttpMcpServer(server)) continue;
    if (server.name === SETTINGS_SERVER || seen.has(server.name)) continue;
    if (server.url !== `${gatewayPrefix}${server.name}`) continue;
    const auth = server.headers?.find((header) => header.name.toLowerCase() === "authorization")?.value;
    if (typeof auth !== "string") continue;
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    const bearer = match?.[1]?.trim();
    if (bearer === undefined || bearer.length === 0) continue;
    seen.add(server.name);
    targets.push({ name: server.name, bearer });
  }
  return targets;
};

const keyOf = (threadId: ThreadId, credentialId: string, serverName: string): string =>
  `${threadId}\0${credentialId}\0${serverName}`;

export interface ConsumedWarmedReply {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
  readonly sessionId: string | undefined;
}

/**
 * In-memory, single-use store of pre-warmed MCP gateway handshakes shared between `McpGatewayPrewarmer`,
 * `layerCloudMcpGateway` (eviction on thread/credential/server/policy change), and `layerCloudMcpGatewayHttp`.
 */
export class WarmedMcpHandshakes {
  private readonly entries = new Map<string, WarmedMcpHandshake>();
  private readonly inFlight = new Map<string, Deferred.Deferred<void>>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  private getLive(key: string): WarmedMcpHandshake | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry;
  }

  has(threadId: ThreadId, credentialId: string, serverName: string): boolean {
    return this.getLive(keyOf(threadId, credentialId, serverName)) !== undefined;
  }

  hasUnconsumed(threadId: ThreadId, credentialId: string, serverName: string): boolean {
    const entry = this.getLive(keyOf(threadId, credentialId, serverName));
    if (entry === undefined) return false;
    return entry.requiresInitialize
      ? !entry.initializeServed && (entry.initialize !== undefined || entry.discover !== undefined)
      : entry.discover !== undefined;
  }

  set(entry: WarmedMcpHandshake): void {
    this.entries.set(keyOf(entry.threadId, entry.credentialId, entry.serverName), entry);
  }

  delete(threadId: ThreadId, credentialId: string, serverName: string): void {
    this.entries.delete(keyOf(threadId, credentialId, serverName));
  }

  evictThread(threadId: ThreadId): void {
    for (const [key, entry] of this.entries) {
      if (entry.threadId === threadId) this.entries.delete(key);
    }
  }

  evictCredential(credentialId: string): void {
    for (const [key, entry] of this.entries) {
      if (entry.credentialId === credentialId) this.entries.delete(key);
    }
  }

  evictServer(serverName: string): void {
    for (const [key, entry] of this.entries) {
      if (entry.serverName === serverName) this.entries.delete(key);
    }
  }

  evictAll(): void {
    this.entries.clear();
  }

  /** Deduplicates concurrent pre-warm attempts for the same `(threadId, credentialId, serverName)` key. */
  singleFlight(
    threadId: ThreadId,
    credentialId: string,
    serverName: string,
    work: Effect.Effect<void>,
  ): Effect.Effect<void> {
    const key = keyOf(threadId, credentialId, serverName);
    const inFlight = this.inFlight;
    return Effect.suspend(() => {
      const existing = inFlight.get(key);
      if (existing !== undefined) {
        return Deferred.await(existing);
      }
      if (this.hasUnconsumed(threadId, credentialId, serverName)) {
        return Effect.void;
      }
      return Effect.gen(function* () {
        const done = yield* Deferred.make<void>();
        inFlight.set(key, done);
        yield* work.pipe(
          Effect.ensuring(
            Effect.sync(() => {
              inFlight.delete(key);
            }).pipe(Effect.andThen(Deferred.succeed(done, undefined)), Effect.ignore),
          ),
        );
      });
    });
  }

  /**
   * Attempts to consume one matching pre-warmed handshake step for an incoming `/mcp/up/<name>` POST.
   * Returns `undefined` when the request is not part of the pre-warmed handshake (caller streams it upstream).
   */
  consume(
    threadId: ThreadId,
    credentialId: string,
    serverName: string,
    incomingSessionId: string | undefined,
    parsed: ParsedMcpPostBody,
  ): ConsumedWarmedReply | undefined {
    const key = keyOf(threadId, credentialId, serverName);
    const entry = this.getLive(key);
    if (entry === undefined || parsed.method === undefined) return undefined;

    if (parsed.method === "server/discover" && incomingSessionId === undefined && entry.discover !== undefined) {
      const reply = entry.discover;
      entry.discover = undefined;
      if (entry.initialize === undefined && entry.toolsList === undefined) {
        this.entries.delete(key);
      }
      return {
        status: reply.status,
        headers: reply.headers,
        body: rewriteJsonRpcReplyId(reply.body, reply.headers["content-type"], reply.rpcId, parsed.id),
        sessionId: reply.headers[SESSION_HEADER],
      };
    }

    if (parsed.method === "initialize" && incomingSessionId === undefined && entry.initialize !== undefined) {
      const reply = entry.initialize;
      entry.initialize = undefined;
      entry.discover = undefined;
      entry.initializeServed = true;
      if (!entry.initializedPending && entry.toolsList === undefined) {
        this.entries.delete(key);
      }
      return {
        status: reply.status,
        headers: reply.headers,
        body: rewriteJsonRpcReplyId(reply.body, reply.headers["content-type"], reply.rpcId, parsed.id),
        sessionId: entry.sessionId,
      };
    }

    if (
      parsed.method === "notifications/initialized" &&
      entry.initializeServed &&
      entry.initializedPending &&
      incomingSessionId === entry.sessionId
    ) {
      entry.initializedPending = false;
      if (entry.toolsList === undefined) {
        this.entries.delete(key);
      }
      return {
        status: 202,
        headers: entry.sessionId === undefined ? {} : { [SESSION_HEADER]: entry.sessionId },
        body: new Uint8Array(0),
        sessionId: entry.sessionId,
      };
    }

    if (
      parsed.method === "tools/list" &&
      !parsed.hasCursor &&
      (!entry.requiresInitialize || entry.initializeServed) &&
      entry.toolsList !== undefined &&
      incomingSessionId === entry.sessionId
    ) {
      const reply = entry.toolsList;
      entry.toolsList = undefined;
      this.entries.delete(key);
      return {
        status: reply.status,
        headers: reply.headers,
        body: rewriteJsonRpcReplyId(reply.body, reply.headers["content-type"], reply.rpcId, parsed.id),
        sessionId: entry.sessionId,
      };
    }

    return undefined;
  }
}

export class WarmedMcpHandshakesService extends Context.Service<WarmedMcpHandshakesService, WarmedMcpHandshakes>()(
  "@t3flare/environment/t3/mcpGatewayPrewarm/WarmedMcpHandshakesService",
) {}

const isForwardedResponseHeader = (name: string): boolean => name === "content-type" || name.startsWith("mcp-");

class ResponseTooLarge {
  readonly _tag = "ResponseTooLarge";
}

const isEmptyBodyError = (error: HttpClientError.HttpClientError): boolean => error.reason._tag === "EmptyBodyError";

class SseResponseComplete {
  readonly _tag = "SseResponseComplete";
}

const concatChunks = (chunks: ReadonlyArray<Uint8Array>, size: number): Uint8Array => {
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
};

const hasCompleteSseRpcReply = (bytes: Uint8Array, expectedRpcId: string | number): boolean => {
  const text = textDecoder.decode(bytes);
  const frames = text.split(/\r?\n\r?\n/);
  // All frames before the last element are terminated by a blank line.
  for (let index = 0; index < frames.length - 1; index += 1) {
    for (const line of frames[index]!.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data.length === 0) continue;
      try {
        const parsed: unknown = JSON.parse(data);
        if (isJsonRpcEnvelope(parsed) && parsed.id === expectedRpcId && ("result" in parsed || "error" in parsed)) {
          return true;
        }
      } catch {
        // Ignore non-JSON SSE data frames.
      }
    }
  }
  return false;
};

const readBoundedStream = (
  stream: Stream.Stream<Uint8Array, HttpClientError.HttpClientError>,
  contentType: string | undefined,
  expectedRpcId: string | number | undefined,
) =>
  Effect.suspend(() => {
    const chunks: Array<Uint8Array> = [];
    let size = 0;
    const stopOnSseReply =
      expectedRpcId !== undefined && (contentType ?? "").toLowerCase().includes("text/event-stream");
    return stream.pipe(
      Stream.catchIf(isEmptyBodyError, () => Stream.empty),
      Stream.runForEach((chunk) =>
        Effect.suspend<void, ResponseTooLarge | SseResponseComplete, never>(() => {
          size += chunk.byteLength;
          if (size > ANTIGRAVITY_PREWARM_MAX_BYTES) return Effect.fail(new ResponseTooLarge());
          chunks.push(chunk);
          if (stopOnSseReply && hasCompleteSseRpcReply(concatChunks(chunks, size), expectedRpcId)) {
            return Effect.fail(new SseResponseComplete());
          }
          return Effect.void;
        }),
      ),
      Effect.catchTag("SseResponseComplete", () => Effect.void),
      Effect.map(() => concatChunks(chunks, size)),
    );
  });

export interface PrewarmRouteHandle {
  readonly kind: "oauth" | "static";
  readonly upstream: McpGateway.McpGatewayUpstream;
  readonly ended: Effect.Effect<void>;
  readonly active: Effect.Effect<boolean>;
  readonly claimSession: (sessionId: string) => void;
  readonly setSignInRequired?: (required: boolean) => void;
}

export interface PrewarmDeps {
  readonly store: WarmedMcpHandshakes;
  readonly registry: McpSessionRegistry.McpSessionRegistry["Service"];
  readonly oauth: McpClientOAuth.McpClientOAuth["Service"];
  readonly client: HttpClient.HttpClient;
  readonly gatewayFetch: typeof globalThis.fetch;
  readonly resolveRoute: (
    scope: McpThreadInvocationScope,
    name: string,
  ) => Effect.Effect<PrewarmRouteHandle | undefined>;
  readonly stillAllowed: (threadId: ThreadId, upstream: McpGateway.McpGatewayUpstream) => Effect.Effect<boolean>;
  readonly timeoutMs?: number;
  readonly now?: () => number;
}

const collectHeaders = (headers: Readonly<Record<string, string | undefined>>): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [header, value] of Object.entries(headers)) {
    const lower = header.toLowerCase();
    if (value !== undefined && isForwardedResponseHeader(lower)) out[lower] = value;
  }
  return out;
};

/**
 * Builds `McpGatewayPrewarmerService`: executes external `/mcp/up/<name>` handshakes in parallel through
 * `gatewayFetch` (bindings-free `t3flare-mcp` Worker) and populates `WarmedMcpHandshakes` on success.
 */
export const makeMcpGatewayPrewarmer = (deps: PrewarmDeps): McpGatewayPrewarmerService => {
  const timeoutMs = deps.timeoutMs ?? ANTIGRAVITY_PREWARM_TIMEOUT_MS;
  const now = deps.now ?? Date.now;

  const prewarmOne = Effect.fn("McpGatewayPrewarmer.prewarmOne")(function* (target: GatewayPrewarmTarget) {
    const scope = yield* deps.registry.resolve(target.bearer);
    if (scope === undefined) return;
    const threadId = scope.thread.threadId;
    const credentialId = scope.thread.providerSessionId;

    yield* deps.store.singleFlight(
      threadId,
      credentialId,
      target.name,
      Effect.gen(function* () {
        const route = yield* deps.resolveRoute(scope, target.name);
        if (route === undefined) return;
        if (!(yield* deps.stillAllowed(threadId, route.upstream))) return;

        const authorized = Effect.gen(function* () {
          const current = yield* deps.registry.resolve(target.bearer);
          return (
            current?.thread.providerSessionId === credentialId &&
            current.thread.threadId === threadId &&
            (yield* route.active) &&
            (yield* deps.stillAllowed(threadId, route.upstream))
          );
        });

        const whileRouted = <A, E, R>(work: Effect.Effect<A, E, R>) =>
          Effect.raceFirst(work.pipe(Effect.map((value) => ({ value }))), route.ended.pipe(Effect.as(undefined)));

        const configuredBase = mcpServerVariableRecord(route.upstream.transport.headers);
        const configuredOAuth = Object.fromEntries(
          Object.entries(configuredBase).filter(([header]) => header.toLowerCase() !== "authorization"),
        );

        let oauthToken: string | undefined;
        if (route.kind === "oauth") {
          const resolved = yield* whileRouted(deps.oauth.accessToken(route.upstream));
          if (resolved === undefined || resolved.value === undefined) return;
          oauthToken = resolved.value;
        }

        const sendRaw = (
          bodyText: string,
          extraHeaders: Readonly<Record<string, string>>,
          token: string | undefined,
          expectedRpcId: string | number | undefined,
        ) =>
          Effect.scoped(
            Effect.gen(function* () {
              const http = HttpClient.withScope(deps.client);
              const baseHeaders: Record<string, string> = {
                accept: "application/json, text/event-stream",
                ...extraHeaders,
              };
              let outgoing = HttpClientRequest.post(route.upstream.transport.url).pipe(
                HttpClientRequest.setHeaders(
                  route.kind === "oauth"
                    ? { ...configuredOAuth, ...baseHeaders }
                    : { ...baseHeaders, ...configuredBase },
                ),
                HttpClientRequest.bodyUint8Array(textEncoder.encode(bodyText), "application/json"),
              );
              if (route.kind === "oauth" && token !== undefined) {
                outgoing = HttpClientRequest.bearerToken(outgoing, token);
              }
              const response = yield* http.execute(outgoing).pipe(
                Effect.provideService(FetchHttpClient.Fetch, deps.gatewayFetch),
                Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
                Effect.provideService(HttpClient.TracerPropagationEnabled, false),
                Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
              );
              const headers = collectHeaders(response.headers);
              const body = yield* readBoundedStream(
                response.stream.pipe(Stream.interruptWhen(route.ended)),
                headers["content-type"],
                expectedRpcId,
              );
              return {
                status: response.status,
                headers,
                body,
              };
            }),
          );

        const postStep = (
          bodyText: string,
          extraHeaders: Readonly<Record<string, string>>,
          expectedRpcId: string | number | undefined,
          allowNotImplemented = false,
        ) =>
          Effect.gen(function* () {
            if (!(yield* authorized)) return undefined;
            const first = yield* whileRouted(sendRaw(bodyText, extraHeaders, oauthToken, expectedRpcId));
            if (first === undefined) return undefined;
            let reply = first.value;
            if (reply.status === 401 && route.kind === "oauth" && oauthToken !== undefined) {
              const refreshed = yield* whileRouted(deps.oauth.accessToken(route.upstream, oauthToken));
              if (refreshed === undefined) return undefined;
              if (refreshed.value === undefined || refreshed.value === oauthToken) {
                route.setSignInRequired?.(true);
                return undefined;
              }
              oauthToken = refreshed.value;
              if (!(yield* authorized)) return undefined;
              const retried = yield* whileRouted(sendRaw(bodyText, extraHeaders, oauthToken, expectedRpcId));
              if (retried === undefined) return undefined;
              reply = retried.value;
              if (reply.status === 401) {
                route.setSignInRequired?.(true);
                return undefined;
              }
            }
            if (
              reply.status === 401 ||
              (reply.status >= 300 && reply.status < 400) ||
              (reply.status >= 500 && !(allowNotImplemented && reply.status === 501))
            ) {
              return undefined;
            }
            return reply;
          });

        const startedAt = now();

        // Step 1: `server/discover` (matches `agy` 1.5.27–1.5.28's first probe).
        const discoverReply = yield* postStep(
          DISCOVER_BODY,
          {
            "mcp-method": "server/discover",
            [PROTOCOL_VERSION_HEADER]: DISCOVER_PROTOCOL_VERSION,
          },
          DISCOVER_RPC_ID,
          true,
        );
        if (discoverReply === undefined) return;

        const discoverJson = extractJsonRpcMessage(discoverReply.body, discoverReply.headers["content-type"]);
        const discoverResult =
          discoverReply.status >= 200 &&
          discoverReply.status < 300 &&
          discoverJson !== undefined &&
          !("error" in discoverJson) &&
          typeof discoverJson.result === "object" &&
          discoverJson.result !== null &&
          !Array.isArray(discoverJson.result)
            ? (discoverJson.result as Record<string, unknown>)
            : undefined;

        const warmedDiscover: WarmedHttpReply = {
          status: discoverReply.status,
          headers: discoverReply.headers,
          body: discoverReply.body,
          rpcId: discoverJson !== undefined ? DISCOVER_RPC_ID : undefined,
        };

        // Case A: upstream returned tools inline in `server/discover`.
        if (discoverResult !== undefined && Array.isArray(discoverResult.tools)) {
          const discoverSessionId = discoverReply.headers[SESSION_HEADER];
          if (discoverSessionId !== undefined) route.claimSession(discoverSessionId);
          route.setSignInRequired?.(false);
          deps.store.set({
            threadId,
            credentialId,
            serverName: target.name,
            expiresAt: now() + ANTIGRAVITY_PREWARM_TTL_MS,
            sessionId: discoverSessionId,
            requiresInitialize: false,
            discover: warmedDiscover,
            initialize: undefined,
            initializeServed: false,
            initializedPending: false,
            toolsList: undefined,
          });
          workersLog("log", {
            t3flare: "mcp-gateway-prewarmed",
            server: target.name,
            durationMs: now() - startedAt,
            stateful: discoverSessionId !== undefined,
            protocol: DISCOVER_PROTOCOL_VERSION,
          });
          return;
        }

        // Case B: upstream advertises stateless MCP `2026-07-28` (`supportedVersions` includes `"2026-07-28"`).
        // `agy` 1.5.27–1.5.28 skips `initialize` + `notifications/initialized` and sends stateless `tools/list` directly.
        const supportsStateless2026 =
          discoverResult !== undefined &&
          Array.isArray(discoverResult.supportedVersions) &&
          discoverResult.supportedVersions.includes(DISCOVER_PROTOCOL_VERSION);

        if (supportsStateless2026) {
          const discoverSessionId = discoverReply.headers[SESSION_HEADER];
          const toolsReply = yield* postStep(
            TOOLS_LIST_2026_BODY,
            {
              "mcp-method": "tools/list",
              [PROTOCOL_VERSION_HEADER]: DISCOVER_PROTOCOL_VERSION,
              ...(discoverSessionId === undefined ? {} : { [SESSION_HEADER]: discoverSessionId }),
            },
            TOOLS_LIST_RPC_ID,
          );
          if (toolsReply === undefined || toolsReply.status < 200 || toolsReply.status >= 300) return;
          const toolsJson = extractJsonRpcMessage(toolsReply.body, toolsReply.headers["content-type"]);
          if (toolsJson === undefined || "error" in toolsJson || !("result" in toolsJson)) return;
          if (!(yield* authorized)) return;

          if (discoverSessionId !== undefined) route.claimSession(discoverSessionId);
          route.setSignInRequired?.(false);
          deps.store.set({
            threadId,
            credentialId,
            serverName: target.name,
            expiresAt: now() + ANTIGRAVITY_PREWARM_TTL_MS,
            sessionId: discoverSessionId,
            requiresInitialize: false,
            discover: warmedDiscover,
            initialize: undefined,
            initializeServed: false,
            initializedPending: false,
            toolsList: {
              status: toolsReply.status,
              headers: toolsReply.headers,
              body: toolsReply.body,
              rpcId: TOOLS_LIST_RPC_ID,
            },
          });
          workersLog("log", {
            t3flare: "mcp-gateway-prewarmed",
            server: target.name,
            durationMs: now() - startedAt,
            stateful: discoverSessionId !== undefined,
            protocol: DISCOVER_PROTOCOL_VERSION,
          });
          return;
        }

        // Case C: legacy MCP handshake (`initialize` -> `notifications/initialized` -> `tools/list`).
        const initReply = yield* postStep(INITIALIZE_BODY, {}, INITIALIZE_RPC_ID);
        if (initReply === undefined || initReply.status < 200 || initReply.status >= 300) return;
        const initJson = extractJsonRpcMessage(initReply.body, initReply.headers["content-type"]);
        if (
          initJson === undefined ||
          "error" in initJson ||
          typeof initJson.result !== "object" ||
          initJson.result === null
        ) {
          return;
        }

        const sessionId = initReply.headers[SESSION_HEADER];
        const initResult = initJson.result as Record<string, unknown>;
        const negotiatedVersion =
          typeof initResult.protocolVersion === "string" && initResult.protocolVersion.length > 0
            ? initResult.protocolVersion
            : INITIALIZE_PROTOCOL_VERSION;
        const sessionHeaders: Record<string, string> = {
          [PROTOCOL_VERSION_HEADER]: negotiatedVersion,
          ...(sessionId === undefined ? {} : { [SESSION_HEADER]: sessionId }),
        };

        // Step 3: `notifications/initialized`.
        const initializedReply = yield* postStep(INITIALIZED_BODY, sessionHeaders, undefined);
        if (initializedReply === undefined || initializedReply.status < 200 || initializedReply.status >= 300) {
          return;
        }

        // Step 4: `tools/list` (page 1).
        const toolsReply = yield* postStep(TOOLS_LIST_BODY, sessionHeaders, TOOLS_LIST_RPC_ID);
        if (toolsReply === undefined || toolsReply.status < 200 || toolsReply.status >= 300) return;
        const toolsJson = extractJsonRpcMessage(toolsReply.body, toolsReply.headers["content-type"]);
        if (toolsJson === undefined || "error" in toolsJson || !("result" in toolsJson)) return;
        if (!(yield* authorized)) return;

        if (sessionId !== undefined) route.claimSession(sessionId);
        route.setSignInRequired?.(false);
        deps.store.set({
          threadId,
          credentialId,
          serverName: target.name,
          expiresAt: now() + ANTIGRAVITY_PREWARM_TTL_MS,
          sessionId,
          requiresInitialize: true,
          discover: warmedDiscover,
          initialize: {
            status: initReply.status,
            headers: initReply.headers,
            body: initReply.body,
            rpcId: INITIALIZE_RPC_ID,
          },
          initializeServed: false,
          initializedPending: true,
          toolsList: {
            status: toolsReply.status,
            headers: toolsReply.headers,
            body: toolsReply.body,
            rpcId: TOOLS_LIST_RPC_ID,
          },
        });
        workersLog("log", {
          t3flare: "mcp-gateway-prewarmed",
          server: target.name,
          durationMs: now() - startedAt,
          stateful: sessionId !== undefined,
          protocol: negotiatedVersion,
        });
      }).pipe(
        Effect.timeoutOrElse({
          duration: Duration.millis(timeoutMs),
          orElse: () =>
            Effect.sync(() => {
              workersLog("warn", {
                t3flare: "mcp-gateway-prewarm-timeout",
                server: target.name,
                timeoutMs,
              });
            }),
        }),
        Effect.catch((cause) =>
          Effect.sync(() => {
            workersLog("warn", {
              t3flare: "mcp-gateway-prewarm-failed",
              server: target.name,
              reason: typeof cause === "object" && cause !== null && "_tag" in cause ? String(cause._tag) : "error",
            });
          }),
        ),
      ),
    );
  });

  return {
    prewarm: (targets) =>
      targets.length === 0
        ? Effect.void
        : Effect.forEach(targets, prewarmOne, { concurrency: "unbounded", discard: true }),
  };
};
