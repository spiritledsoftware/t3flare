// @effect-diagnostics effectFnOpportunity:off
// Cloud MCP gateway layers (ADR-0028): mounts t3's MCP gateway (`/mcp/up/*`), `McpClientOAuth`, and `McpServerIcons`
// in the Environment DO while keeping two cloud invariants intact:
//
// 1. Outbound isolation (ADR-0028): every outbound HTTP request from `McpGatewayHttp`, static-header relays,
//    `McpClientOAuth`, and `McpServerIcons` executes through the bindings-free, `global_fetch_strictly_public`
//    `t3flare-mcp` Worker (`MCP_GATEWAY` -> `McpGatewayFetch`), never from the Environment DO's own `fetch`.
// 2. No third-party secret enters a Container (ADR-0016): stock `McpGateway` only routes servers with a T3-held OAuth
//    grant; this layer also routes static-header HTTP servers through `/mcp/up/<name>` behind the thread's T3 bearer so
//    API keys and static Bearer tokens stay in the Environment DO.
import { SETTINGS_MCP_INTERNAL_URL, SETTINGS_SERVER } from "@t3flare/harness-registry/mcp";
import { mcpServerVariableRecord, type ResolvedMcpServer } from "@t3tools/contracts/agentTools";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerSettings as ServerSettingsValue } from "@t3tools/contracts/settings";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import { parseBearerToken } from "t3/src/auth/EnvironmentAuth.ts";
import * as McpClientOAuth from "t3/src/mcp/McpClientOAuth.ts";
import * as McpGateway from "t3/src/mcp/McpGateway.ts";
import * as McpGatewayHttp from "t3/src/mcp/McpGatewayHttp.ts";
import type { McpThreadInvocationScope } from "t3/src/mcp/McpInvocationContext.ts";
import * as McpServerIcons from "t3/src/mcp/McpServerIcons.ts";
import * as McpSessionRegistry from "t3/src/mcp/McpSessionRegistry.ts";
import { gatewayStillAllows } from "t3/src/mcp/mcpGatewayPolicy.ts";
import { agentTools } from "t3/src/mcp/resolveAgentTools.ts";
import * as ProjectionStoreV2 from "t3/src/orchestration-v2/ProjectionStore.ts";
import { requestUrl } from "t3/src/requestUrl.ts";
import * as ServerSettings from "t3/src/serverSettings.ts";

import {
  makeMcpGatewayPrewarmer,
  McpGatewayPrewarmer,
  parseMcpPostBody,
  WarmedMcpHandshakes,
  WarmedMcpHandshakesService,
  type PrewarmRouteHandle,
} from "./mcpGatewayPrewarm.ts";

/** The MCP Worker's `McpGatewayFetch` entrypoint, as bound on the Environment Worker (`MCP_GATEWAY`). */
export interface McpGatewayFetchBinding {
  fetch(request: Request): Promise<Response>;
}

/** Matches stock `McpGatewayHttp`'s 8 MiB request body cap. */
const MAX_REQUEST_BYTES = 8 * 1024 * 1024;
const SESSION_HEADER = "mcp-session-id";

const isForwardedRequestHeader = (name: string): boolean =>
  name === "accept" ||
  name === "content-type" ||
  name === "last-event-id" ||
  (name.startsWith("mcp-") && name !== SESSION_HEADER);

const isForwardedResponseHeader = (name: string): boolean => name === "content-type" || name.startsWith("mcp-");

/** HTTPS URL without embedded userinfo: the only upstream destination t3flare's MCP gateway may contact. */
export const isHttpsWithoutCredentials = (text: string): boolean => {
  if (!URL.canParse(text)) return false;
  const url = new URL(text);
  return url.protocol === "https:" && url.username === "" && url.password === "";
};

/** Whether `text` targets t3flare's reserved virtual `.internal` host (`t3flare.internal` or `*.t3flare.internal`). */
export const isInternalSettingsHost = (text: string): boolean => {
  if (!URL.canParse(text)) return false;
  const host = new URL(text).hostname.toLowerCase();
  return host === "t3flare.internal" || host.endsWith(".t3flare.internal");
};

/** Whether `text` is t3flare's exact virtual internal URL for the built-in Settings MCP server (no query or hash). */
export const isInternalSettingsUrl = (text: string): boolean => {
  if (!URL.canParse(text)) return false;
  const url = new URL(text);
  const expected = new URL(SETTINGS_MCP_INTERNAL_URL);
  return (
    url.protocol === expected.protocol &&
    url.host === expected.host &&
    url.pathname === expected.pathname &&
    url.search === "" &&
    url.hash === "" &&
    url.username === "" &&
    url.password === ""
  );
};

/** In-process handler for `/mcp/up/settings` (backed by `handleSettingsMcp`). */
export type InternalSettingsMcpHandler = (
  request: Request,
  caller: { readonly kind: "agent"; readonly thread: string; readonly agent: string },
) => Promise<Response>;

/**
 * A `FetchHttpClient.Fetch` backed exclusively by the bindings-free `t3flare-mcp` Worker (`MCP_GATEWAY`).
 * Fails closed when unbound or given a non-HTTPS / credentialed / internal settings URL; never falls back to `globalThis.fetch`.
 */
export const makeGatewayFetch =
  (binding: McpGatewayFetchBinding | undefined): typeof globalThis.fetch =>
  async (input, init) => {
    if (binding === undefined) {
      throw new Error("t3flare: MCP gateway worker binding is unavailable");
    }
    if (init?.signal?.aborted) {
      throw init.signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
    }
    const request = input instanceof Request && init === undefined ? input : new Request(input, init);
    if (!isHttpsWithoutCredentials(request.url) || isInternalSettingsHost(request.url)) {
      throw new Error(`t3flare: MCP gateway requests go only to https URLs without credentials`);
    }
    return binding.fetch(request);
  };

const isInternalServer = (server: ResolvedMcpServer): boolean =>
  server.transport.type === "http" && isInternalSettingsHost(server.transport.url);

/** Wraps `McpClientOAuth.layer` so every OAuth discovery, registration, token exchange, and refresh uses `gatewayFetch`. */
export const layerCloudMcpClientOAuth = (gatewayFetch: typeof globalThis.fetch) =>
  Layer.effect(
    McpClientOAuth.McpClientOAuth,
    Effect.gen(function* () {
      const base = yield* McpClientOAuth.McpClientOAuth;
      const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.provideService(effect, FetchHttpClient.Fetch, gatewayFetch);
      const internalSignInRefused = (server: ResolvedMcpServer) =>
        Effect.fail(
          new McpClientOAuth.McpClientOAuthError({
            server: server.name,
            detail: "t3flare's built-in Settings server does not use OAuth sign-in.",
          }),
        );
      return McpClientOAuth.McpClientOAuth.of({
        start: (server) => (isInternalServer(server) ? internalSignInRefused(server) : run(base.start(server))),
        complete: (server, callbackUrl) =>
          isInternalServer(server) ? internalSignInRefused(server) : run(base.complete(server, callbackUrl)),
        status: (server) => {
          if (isInternalServer(server)) {
            return Effect.succeed(
              server.transport.type === "http" && isInternalSettingsUrl(server.transport.url)
                ? ("noSignIn" as const)
                : ("unreachable" as const),
            );
          }
          return run(base.status(server));
        },
        accessToken: (server, refused) =>
          isInternalServer(server) ? Effect.undefined : run(base.accessToken(server, refused)),
        holdsToken: (server) => (isInternalServer(server) ? Effect.succeed(false) : run(base.holdsToken(server))),
        signOut: (server) => (isInternalServer(server) ? Effect.void : run(base.signOut(server))),
      });
    }),
  ).pipe(Layer.provide(McpClientOAuth.layer.pipe(Layer.provide(FetchHttpClient.layer))));

/** Wraps `McpServerIcons.layer` so every advertised-icon and favicon fetch uses `gatewayFetch`. */
export const layerCloudMcpServerIcons = (gatewayFetch: typeof globalThis.fetch) =>
  Layer.effect(
    McpServerIcons.McpServerIcons,
    Effect.gen(function* () {
      const base = yield* McpServerIcons.McpServerIcons;
      return McpServerIcons.McpServerIcons.of({
        iconFor: (url, headers) =>
          isInternalSettingsHost(url)
            ? Effect.undefined
            : Effect.provideService(base.iconFor(url, headers), FetchHttpClient.Fetch, gatewayFetch),
      });
    }),
  ).pipe(Layer.provide(McpServerIcons.layer.pipe(Layer.provide(FetchHttpClient.layer))));

interface StaticThreadBinding {
  readonly credentialId: string;
  readonly providerInstanceId: ProviderInstanceId;
  readonly upstreams: ReadonlyMap<string, McpGateway.McpGatewayUpstream>;
  readonly sessions: Map<string, Set<string>>;
  readonly revoked: Deferred.Deferred<void>;
}

interface StaticHeaderRoute {
  readonly upstream: McpGateway.McpGatewayUpstream;
  readonly ended: Effect.Effect<void>;
  readonly active: Effect.Effect<boolean>;
  readonly ownsSession: (sessionId: string) => boolean;
  readonly claimSession: (sessionId: string) => void;
  readonly dropSession: (sessionId: string) => void;
}

/** Companion route table for static-header HTTP servers proxied through `/mcp/up/<name>` alongside OAuth servers. */
export class StaticHeaderMcpRoutes extends Context.Service<
  StaticHeaderMcpRoutes,
  {
    readonly upstream: (scope: McpThreadInvocationScope, name: string) => Effect.Effect<StaticHeaderRoute | undefined>;
    readonly isInternalSettings: (threadId: ThreadId, credentialId: string, name: string) => Effect.Effect<boolean>;
  }
>()("@t3flare/environment/t3/mcpGateway/StaticHeaderMcpRoutes") {}

const sameStaticUpstreams = (
  binding: StaticThreadBinding,
  upstreams: ReadonlyMap<string, McpGateway.McpGatewayUpstream>,
): boolean => {
  if (binding.upstreams.size !== upstreams.size) return false;
  for (const [name, upstream] of upstreams) {
    const known = binding.upstreams.get(name);
    if (known === undefined || JSON.stringify(known) !== JSON.stringify(upstream)) return false;
  }
  return true;
};

/**
 * Wraps stock `McpGateway.layer` so static-header HTTPS MCP servers (e.g. API key / Bearer header) are also routed
 * through `/mcp/up/<name>` when gateway routing is enabled, keeping their secret headers out of Containers (ADR-0016).
 */
export const layerCloudMcpGateway = Layer.effectContext(
  Effect.gen(function* () {
    const base = yield* McpGateway.McpGateway;
    const bindings = yield* Ref.make(new Map<ThreadId, StaticThreadBinding>());
    const policyEpoch = yield* Ref.make(yield* Deferred.make<void>());
    const serverEpochs = yield* Ref.make(new Map<string, Deferred.Deferred<void>>());
    const warmed = new WarmedMcpHandshakes();

    const serverEpoch = Effect.fnUntraced(function* (name: string) {
      const known = (yield* Ref.get(serverEpochs)).get(name);
      if (known !== undefined) return known;
      const fresh = yield* Deferred.make<void>();
      return yield* Ref.modify(serverEpochs, (current) => {
        const raced = current.get(name);
        return raced !== undefined ? [raced, current] : [fresh, new Map(current).set(name, fresh)];
      });
    });

    const removeWhere = (drop: (threadId: ThreadId, binding: StaticThreadBinding) => boolean) =>
      Ref.modify(bindings, (map) => {
        const removed: Array<StaticThreadBinding> = [];
        const next = new Map(map);
        for (const [threadId, binding] of map) {
          if (!drop(threadId, binding)) continue;
          next.delete(threadId);
          removed.push(binding);
        }
        return [removed, removed.length === 0 ? map : next] as const;
      }).pipe(
        Effect.flatMap((removed) =>
          Effect.forEach(removed, (binding) => Deferred.succeed(binding.revoked, undefined), { discard: true }),
        ),
      );

    const route = Effect.fn("CloudMcpGateway.route")(function* (input: McpGateway.McpGatewayRouteInput) {
      const baseRouted = yield* base.route(input);
      // Keep unstripped input transports by name: stock `base.route` strips `oauth.clientSecret` from un-routed
      // servers, which would cause `gatewayStillAllows` to reject static-header servers that also configure an OAuth
      // client secret.
      const inputByName = new Map(input.tools.servers.map((server) => [server.name, server]));
      const gatewayPrefix = `${input.endpoint}/up/`;
      const upstreams = new Map<string, McpGateway.McpGatewayUpstream>();
      const servers: Array<ResolvedMcpServer> = [];
      for (const server of baseRouted.servers) {
        const isInternalSettings =
          server.name === SETTINGS_SERVER &&
          server.transport.type === "http" &&
          isInternalSettingsUrl(server.transport.url);
        const isStaticHeader =
          input.enabled &&
          server.transport.type === "http" &&
          !server.transport.url.startsWith(gatewayPrefix) &&
          server.transport.headers.length > 0 &&
          isHttpsWithoutCredentials(server.transport.url);
        if (isInternalSettings || isStaticHeader) {
          const original = inputByName.get(server.name);
          const upstreamTransport =
            original !== undefined && original.transport.type === "http" ? original.transport : server.transport;
          upstreams.set(server.name, { name: server.name, transport: upstreamTransport });
          servers.push({
            name: server.name,
            transport: {
              type: "http",
              url: `${gatewayPrefix}${server.name}`,
              headers: [{ name: "Authorization", value: input.authorizationHeader, sensitive: true }],
            },
          });
          continue;
        }
        servers.push(server);
      }
      if (upstreams.size === 0) {
        yield* removeWhere((threadId) => threadId === input.threadId);
      } else {
        const previous = (yield* Ref.get(bindings)).get(input.threadId);
        const same =
          previous !== undefined &&
          previous.credentialId === input.credentialId &&
          previous.providerInstanceId === input.providerInstanceId &&
          sameStaticUpstreams(previous, upstreams);
        if (!same) {
          yield* removeWhere((threadId) => threadId === input.threadId);
          const binding: StaticThreadBinding = {
            credentialId: input.credentialId,
            providerInstanceId: input.providerInstanceId,
            upstreams,
            sessions: new Map(),
            revoked: yield* Deferred.make<void>(),
          };
          yield* Ref.update(bindings, (map) => new Map(map).set(input.threadId, binding));
        }
      }
      return agentTools(servers, baseRouted.disabledSkills, baseRouted.disabledAgentMcpServers);
    });

    const staticUpstream = Effect.fn("StaticHeaderMcpRoutes.upstream")(function* (
      scope: McpThreadInvocationScope,
      name: string,
    ) {
      const binding = (yield* Ref.get(bindings)).get(scope.thread.threadId);
      if (binding === undefined || binding.credentialId !== scope.thread.providerSessionId) return undefined;
      const target = binding.upstreams.get(name);
      if (target === undefined) return undefined;
      const epoch = yield* Ref.get(policyEpoch);
      const serverEnded = yield* serverEpoch(name);
      const sessions = binding.sessions.get(name) ?? new Set<string>();
      binding.sessions.set(name, sessions);
      return {
        upstream: target,
        ended: Effect.raceAll([Deferred.await(binding.revoked), Deferred.await(epoch), Deferred.await(serverEnded)]),
        active: Effect.all([
          Deferred.isDone(binding.revoked),
          Deferred.isDone(epoch),
          Deferred.isDone(serverEnded),
        ]).pipe(Effect.map((done) => !done.some(Boolean))),
        ownsSession: (sessionId: string) => sessions.has(sessionId),
        claimSession: (sessionId: string) => void sessions.add(sessionId),
        dropSession: (sessionId: string) => void sessions.delete(sessionId),
      } satisfies StaticHeaderRoute;
    });

    const bumpPolicyChanged = (settings: ServerSettingsValue) =>
      Effect.gen(function* () {
        warmed.evictAll();
        const fresh = yield* Deferred.make<void>();
        const ended = yield* Ref.getAndSet(policyEpoch, fresh);
        yield* Deferred.succeed(ended, undefined);
        yield* base.policyChanged(settings);
      });

    const gateway = McpGateway.McpGateway.of({
      route,
      // Stdio MCP servers never run in the Environment DO (ADR-0016, ADR-0028).
      stdio: () => Effect.succeed(undefined),
      signInTarget: base.signInTarget,
      upstream: base.upstream,
      signInRequired: base.signInRequired,
      // Delegate `routes` strictly to stock OAuth routing so `McpSignIn.connectSignedIn` reopens and re-runs `route()`
      // after a mid-session OAuth sign-in rather than keeping a static-header server pinned to static headers.
      routes: base.routes,
      forgetThread: Effect.fn("CloudMcpGateway.forgetThread")(function* (threadId: ThreadId) {
        warmed.evictThread(threadId);
        yield* removeWhere((candidate) => candidate === threadId);
        yield* base.forgetThread(threadId);
      }),
      revokeCredential: Effect.fn("CloudMcpGateway.revokeCredential")(function* (credentialId: string) {
        warmed.evictCredential(credentialId);
        yield* removeWhere((_, binding) => binding.credentialId === credentialId);
        yield* base.revokeCredential(credentialId);
      }),
      policyChanged: bumpPolicyChanged,
      serverChanged: Effect.fn("CloudMcpGateway.serverChanged")(function* (name: string) {
        warmed.evictServer(name);
        const ended = yield* Ref.modify(serverEpochs, (current) => {
          const next = new Map(current);
          next.delete(name);
          return [current.get(name), next] as const;
        });
        if (ended !== undefined) yield* Deferred.succeed(ended, undefined);
        yield* base.serverChanged(name);
      }),
      threadsOffering: Effect.fn("CloudMcpGateway.threadsOffering")(function* (name: string) {
        const baseThreads = yield* base.threadsOffering(name);
        const staticThreads = [...(yield* Ref.get(bindings))]
          .filter(([, binding]) => binding.upstreams.has(name))
          .map(([threadId]) => threadId);
        return [...new Set([...baseThreads, ...staticThreads])];
      }),
    });

    const isInternalSettingsRoute = Effect.fn("StaticHeaderMcpRoutes.isInternalSettings")(function* (
      threadId: ThreadId,
      credentialId: string,
      name: string,
    ) {
      if (name !== SETTINGS_SERVER) return false;
      const binding = (yield* Ref.get(bindings)).get(threadId);
      if (binding === undefined || binding.credentialId !== credentialId) return false;
      const target = binding.upstreams.get(name);
      return target !== undefined && isInternalSettingsUrl(target.transport.url);
    });

    const staticRoutes = StaticHeaderMcpRoutes.of({
      upstream: staticUpstream,
      isInternalSettings: isInternalSettingsRoute,
    });
    return Context.make(McpGateway.McpGateway, gateway).pipe(
      Context.add(StaticHeaderMcpRoutes, staticRoutes),
      Context.add(WarmedMcpHandshakesService, warmed),
    );
  }),
).pipe(Layer.provide(McpGateway.layer));

/**
 * Provides `McpGatewayPrewarmer` backed by `WarmedMcpHandshakesService` and `gatewayFetch`, so `AntigravityCliDriver`
 * can warm slow external `/mcp/up/<name>` servers ahead of `agy`'s 5 s `session/new` preload deadline.
 */
export const layerCloudMcpGatewayPrewarmer = (
  gatewayFetch: typeof globalThis.fetch,
  options?: { readonly timeoutMs?: number; readonly now?: () => number },
) =>
  Layer.effect(
    McpGatewayPrewarmer,
    Effect.gen(function* () {
      const store = yield* WarmedMcpHandshakesService;
      const registry = yield* McpSessionRegistry.McpSessionRegistry;
      const gateway = yield* McpGateway.McpGateway;
      const staticRoutes = yield* StaticHeaderMcpRoutes;
      const oauth = yield* McpClientOAuth.McpClientOAuth;
      const settings = yield* ServerSettings.ServerSettingsService;
      const projections = yield* ProjectionStoreV2.ProjectionStoreV2;
      const client = yield* HttpClient.HttpClient;

      const stillAllowed = (threadId: ThreadId, upstream: McpGateway.McpGatewayUpstream) =>
        Effect.gen(function* () {
          return gatewayStillAllows(yield* settings.getSettings, yield* projections.getThreadShell(threadId), upstream);
        }).pipe(Effect.orElseSucceed(() => false));

      const resolveRoute = Effect.fn("CloudMcpGatewayPrewarmer.resolveRoute")(function* (
        scope: McpThreadInvocationScope,
        name: string,
      ): Effect.fn.Return<PrewarmRouteHandle | undefined> {
        const oauthRoute = yield* gateway.upstream(scope, name);
        if (oauthRoute !== undefined) {
          return {
            kind: "oauth",
            upstream: oauthRoute.upstream,
            ended: oauthRoute.ended,
            active: oauthRoute.active,
            claimSession: oauthRoute.claimSession,
            setSignInRequired: oauthRoute.setSignInRequired,
          };
        }
        const staticRoute = yield* staticRoutes.upstream(scope, name);
        if (staticRoute === undefined) return undefined;
        if (name === SETTINGS_SERVER && isInternalSettingsUrl(staticRoute.upstream.transport.url)) return undefined;
        if (yield* oauth.holdsToken(staticRoute.upstream)) return undefined;
        return {
          kind: "static",
          upstream: staticRoute.upstream,
          ended: staticRoute.ended,
          active: staticRoute.active,
          claimSession: staticRoute.claimSession,
        };
      });

      return makeMcpGatewayPrewarmer({
        store,
        registry,
        oauth,
        client,
        gatewayFetch,
        resolveRoute,
        stillAllowed,
        ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        ...(options?.now === undefined ? {} : { now: options.now }),
      });
    }),
  ).pipe(Layer.provide(FetchHttpClient.layer));

class RequestTooLarge {
  readonly _tag = "RequestTooLarge";
}

const readBounded = (request: HttpServerRequest.HttpServerRequest) =>
  Effect.suspend(() => {
    const chunks: Array<Uint8Array> = [];
    let size = 0;
    return request.stream.pipe(
      Stream.runForEach((chunk) =>
        Effect.suspend(() => {
          size += chunk.byteLength;
          if (size > MAX_REQUEST_BYTES) return Effect.fail(new RequestTooLarge());
          chunks.push(chunk);
          return Effect.void;
        }),
      ),
      Effect.map(() => {
        const body = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          body.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return body;
      }),
    );
  });

const refuse = (status: number, error: string, message: string) =>
  HttpServerResponse.jsonUnsafe({ error, message }, { status, headers: { "cache-control": "no-store" } });

/**
 * Mounts stock `McpGatewayHttp.layer` (`/mcp/up/*`) with two cloud additions:
 * 1. Every outbound upstream request runs with `FetchHttpClient.Fetch = gatewayFetch` (in the `t3flare-mcp` Worker).
 * 2. Requests targeting a static-header server tracked by `StaticHeaderMcpRoutes` are relayed directly with their
 *    configured headers injected on the last hop.
 */
export const layerCloudMcpGatewayHttp = (
  gatewayFetch: typeof globalThis.fetch,
  settingsMcp?: InternalSettingsMcpHandler,
) =>
  McpGatewayHttp.layer.pipe(
    Layer.provide(
      Layer.effect(
        HttpRouter.HttpRouter,
        Effect.gen(function* () {
          const router = yield* HttpRouter.HttpRouter;
          const settings = yield* ServerSettings.ServerSettingsService;
          const registry = yield* McpSessionRegistry.McpSessionRegistry;
          const gateway = yield* McpGateway.McpGateway;
          const oauth = yield* McpClientOAuth.McpClientOAuth;
          const staticRoutes = yield* StaticHeaderMcpRoutes;
          const warmed = yield* WarmedMcpHandshakesService;
          const projections = yield* ProjectionStoreV2.ProjectionStoreV2;
          const client = yield* HttpClient.HttpClient;

          // Preserves `request`'s prototype chain so `DoHttpServer.settlerOf(request)` still finds its settler if a
          // buffered POST misses the warmed handshake cache and falls back to stock `McpGatewayHttp`.
          const replayableRequest = (
            request: HttpServerRequest.HttpServerRequest,
            body: Uint8Array,
          ): HttpServerRequest.HttpServerRequest =>
            Object.create(request, {
              stream: { value: Stream.make(body), configurable: true },
              arrayBuffer: { value: Effect.sync(() => body.slice().buffer), configurable: true },
              text: { value: Effect.sync(() => new TextDecoder().decode(body)), configurable: true },
            }) as HttpServerRequest.HttpServerRequest;

          const stillAllowed = (threadId: ThreadId, upstream: McpGateway.McpGatewayUpstream) =>
            Effect.gen(function* () {
              const current = yield* settings.getSettings;
              return gatewayStillAllows(current, yield* projections.getThreadShell(threadId), upstream);
            }).pipe(Effect.orElseSucceed(() => false));

          const handleInternalSettingsRoute = Effect.fn("CloudMcpGatewayHttp.handleInternalSettingsRoute")(function* (
            request: HttpServerRequest.HttpServerRequest,
            method: "GET" | "POST" | "DELETE",
            bearer: string,
            scope: McpThreadInvocationScope,
            route: StaticHeaderRoute,
          ) {
            if (settingsMcp === undefined) {
              return refuse(502, "mcp_upstream_unreachable", "The built-in Settings MCP server is unavailable.");
            }
            if (!(yield* stillAllowed(scope.thread.threadId, route.upstream)) || !(yield* route.active)) {
              return HttpServerResponse.empty({ status: 404 });
            }
            const resolved = yield* registry.resolve(bearer);
            if (
              resolved === undefined ||
              resolved.thread.threadId !== scope.thread.threadId ||
              resolved.thread.providerSessionId !== scope.thread.providerSessionId
            ) {
              return HttpServerResponse.empty({ status: 404 });
            }
            let body: Uint8Array | undefined;
            if (method === "POST") {
              const declared = Number(request.headers["content-length"] ?? "0");
              if (declared > MAX_REQUEST_BYTES) return HttpServerResponse.empty({ status: 413 });
              const read = yield* readBounded(request).pipe(Effect.catchTag("RequestTooLarge", () => Effect.undefined));
              if (read === undefined) return HttpServerResponse.empty({ status: 413 });
              body = read;
            }
            const forwarded = new Headers();
            for (const [header, value] of Object.entries(request.headers)) {
              const lower = header.toLowerCase();
              if (
                value !== undefined &&
                (lower === "accept" ||
                  lower === "content-type" ||
                  lower === "last-event-id" ||
                  lower.startsWith("mcp-"))
              ) {
                forwarded.set(header, Array.isArray(value) ? value.join(", ") : value);
              }
            }
            const internalRequest = new Request(SETTINGS_MCP_INTERNAL_URL, {
              method,
              headers: forwarded,
              ...(body === undefined ? {} : { body: new Uint8Array(body) }),
            });
            const response = yield* Effect.promise(() =>
              settingsMcp(internalRequest, {
                kind: "agent",
                thread: scope.thread.threadId,
                agent: scope.thread.providerInstanceId,
              }).catch(
                () =>
                  new Response(JSON.stringify({ error: "settings_mcp_failed" }), {
                    status: 502,
                    headers: { "content-type": "application/json" },
                  }),
              ),
            );
            const headers: Record<string, string> = { "cache-control": "no-store, no-transform" };
            response.headers.forEach((value, header) => {
              const lower = header.toLowerCase();
              if (isForwardedResponseHeader(lower) || lower === "allow") headers[lower] = value;
            });
            if (response.body !== null) {
              const stream = Stream.fromReadableStream({
                evaluate: () => response.body!,
                onError: (cause) => cause,
              }).pipe(Stream.interruptWhen(route.ended));
              return HttpServerResponse.stream(stream, {
                status: response.status,
                headers,
                ...(headers["content-type"] ? { contentType: headers["content-type"] } : {}),
              });
            }
            return HttpServerResponse.empty({ status: response.status, headers });
          });

          const handleStaticRoute = Effect.fn("CloudMcpGatewayHttp.handleStaticRoute")(function* (
            request: HttpServerRequest.HttpServerRequest,
            method: "GET" | "POST" | "DELETE",
            bearer: string,
            scope: McpThreadInvocationScope,
            name: string,
            route: StaticHeaderRoute,
          ) {
            if (!(yield* stillAllowed(scope.thread.threadId, route.upstream))) {
              return HttpServerResponse.empty({ status: 404 });
            }
            const sessionId = request.headers[SESSION_HEADER];
            if (sessionId !== undefined && !route.ownsSession(sessionId)) {
              return HttpServerResponse.empty({ status: 404 });
            }
            let body: Uint8Array | undefined;
            if (method === "POST") {
              const declared = Number(request.headers["content-length"] ?? "0");
              if (declared > MAX_REQUEST_BYTES) return HttpServerResponse.empty({ status: 413 });
              const read = yield* readBounded(request).pipe(
                Effect.asSome,
                Effect.catchTags({ RequestTooLarge: () => Effect.succeedNone }),
              );
              if (Option.isNone(read)) return HttpServerResponse.empty({ status: 413 });
              body = read.value;
            }
            const forwarded: Record<string, string> = {};
            for (const [header, value] of Object.entries(request.headers)) {
              if (value !== undefined && isForwardedRequestHeader(header)) forwarded[header] = value;
            }
            if (sessionId !== undefined) forwarded[SESSION_HEADER] = sessionId;
            const configured = mcpServerVariableRecord(route.upstream.transport.headers);
            // Configured static headers always win over client-forwarded headers (and `isForwardedRequestHeader`
            // already restricts forwarded headers to accept/content-type/last-event-id/mcp-*).
            const http = HttpClient.withScope(client);
            let outgoing = HttpClientRequest.make(method)(route.upstream.transport.url).pipe(
              HttpClientRequest.setHeaders({ ...forwarded, ...configured }),
            );
            if (body !== undefined) {
              outgoing = HttpClientRequest.bodyUint8Array(
                outgoing,
                body,
                request.headers["content-type"] ?? "application/json",
              );
            }
            const current = yield* registry.resolve(bearer);
            const ok =
              current?.thread.providerSessionId === scope.thread.providerSessionId &&
              current.thread.threadId === scope.thread.threadId &&
              (yield* route.active) &&
              (yield* stillAllowed(scope.thread.threadId, route.upstream));
            if (!ok) return HttpServerResponse.empty({ status: 404 });

            const sent = yield* Effect.raceFirst(
              http.execute(outgoing).pipe(
                Effect.provideService(FetchHttpClient.Fetch, gatewayFetch),
                Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
                Effect.provideService(HttpClient.TracerPropagationEnabled, false),
                Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
                Effect.map((value) => ({ value })),
              ),
              route.ended.pipe(Effect.as(undefined)),
            ).pipe(
              Effect.orElseSucceed(() =>
                refuse(502, "mcp_upstream_unreachable", "The MCP server couldn't be reached."),
              ),
            );
            if (sent === undefined) return HttpServerResponse.empty({ status: 404 });
            if (HttpServerResponse.isHttpServerResponse(sent)) return sent;
            const response = sent.value;
            if (response.status >= 300 && response.status < 400) {
              return refuse(502, "mcp_upstream_redirect", `${name} answered with a redirect.`);
            }
            const issued = response.headers[SESSION_HEADER];
            if (issued !== undefined && response.status < 300) route.claimSession(issued);
            if (method === "DELETE" && sessionId !== undefined && response.status < 300) {
              route.dropSession(sessionId);
            }
            const headers: Record<string, string> = { "cache-control": "no-store, no-transform" };
            for (const [header, value] of Object.entries(response.headers)) {
              if (value !== undefined && isForwardedResponseHeader(header)) headers[header] = value;
            }
            return HttpServerResponse.stream(response.stream.pipe(Stream.interruptWhen(route.ended)), {
              status: response.status,
              headers,
              ...(headers["content-type"] ? { contentType: headers["content-type"] } : {}),
            });
          });

          return {
            ...router,
            add: (method, path, handler, options) => {
              const invokeStock = (request: HttpServerRequest.HttpServerRequest) => {
                const effect =
                  typeof handler === "function"
                    ? handler(request)
                    : Effect.isEffect(handler)
                      ? handler
                      : Effect.succeed(handler);
                return Effect.provideService(effect, FetchHttpClient.Fetch, gatewayFetch);
              };
              return router.add(
                method,
                path,
                Effect.gen(function* () {
                  const request = yield* HttpServerRequest.HttpServerRequest;
                  const url = requestUrl(request);
                  const reqMethod = request.method;
                  if (
                    request.headers.origin === undefined &&
                    Option.isSome(url) &&
                    url.value.pathname.startsWith(McpGateway.MCP_GATEWAY_PATH_PREFIX) &&
                    (reqMethod === "POST" || reqMethod === "GET" || reqMethod === "DELETE")
                  ) {
                    const name = url.value.pathname.slice(McpGateway.MCP_GATEWAY_PATH_PREFIX.length);
                    if (name.length > 0 && !name.includes("/")) {
                      const bearer = parseBearerToken(request) ?? "";
                      const scope = bearer.length > 0 ? yield* registry.resolve(bearer) : undefined;
                      if (scope !== undefined) {
                        const threadId = scope.thread.threadId;
                        const credentialId = scope.thread.providerSessionId;
                        // Prefer stock OAuth routing whenever an OAuth route or token is active so a server that gained
                        // an OAuth grant mid-session never stays pinned to static headers.
                        const oauthRoute = yield* gateway.upstream(scope, name);
                        const staticRoute =
                          oauthRoute === undefined ? yield* staticRoutes.upstream(scope, name) : undefined;
                        const isInternalSettings =
                          staticRoute !== undefined &&
                          name === SETTINGS_SERVER &&
                          isInternalSettingsUrl(staticRoute.upstream.transport.url);

                        if (isInternalSettings && staticRoute !== undefined) {
                          return yield* handleInternalSettingsRoute(request, reqMethod, bearer, scope, staticRoute);
                        }

                        const staticActive =
                          staticRoute !== undefined && !(yield* oauth.holdsToken(staticRoute.upstream));
                        const activeRoute = oauthRoute ?? (staticActive ? staticRoute : undefined);

                        if (reqMethod === "DELETE") {
                          warmed.delete(threadId, credentialId, name);
                        }

                        let effectiveRequest = request;
                        if (
                          reqMethod === "POST" &&
                          activeRoute !== undefined &&
                          warmed.has(threadId, credentialId, name)
                        ) {
                          const incomingSessionId = request.headers[SESSION_HEADER];
                          const routeOk =
                            (yield* activeRoute.active) &&
                            (yield* stillAllowed(threadId, activeRoute.upstream)) &&
                            (incomingSessionId === undefined || activeRoute.ownsSession(incomingSessionId));
                          if (!routeOk) {
                            warmed.delete(threadId, credentialId, name);
                          } else {
                            const declared = Number(request.headers["content-length"] ?? "0");
                            if (declared > MAX_REQUEST_BYTES) return HttpServerResponse.empty({ status: 413 });
                            const read = yield* readBounded(request).pipe(
                              Effect.asSome,
                              Effect.catchTags({ RequestTooLarge: () => Effect.succeedNone }),
                            );
                            if (Option.isNone(read)) return HttpServerResponse.empty({ status: 413 });
                            const body = read.value;
                            const hit = warmed.consume(
                              threadId,
                              credentialId,
                              name,
                              incomingSessionId,
                              parseMcpPostBody(body),
                            );
                            if (hit !== undefined) {
                              const headers: Record<string, string> = {
                                "cache-control": "no-store, no-transform",
                                ...hit.headers,
                              };
                              return hit.body.byteLength === 0
                                ? HttpServerResponse.empty({ status: hit.status, headers })
                                : HttpServerResponse.uint8Array(hit.body, {
                                    status: hit.status,
                                    headers,
                                    ...(headers["content-type"] ? { contentType: headers["content-type"] } : {}),
                                  });
                            }
                            effectiveRequest = replayableRequest(request, body);
                          }
                        }

                        if (oauthRoute === undefined && staticRoute !== undefined && staticActive) {
                          return yield* handleStaticRoute(
                            effectiveRequest,
                            reqMethod,
                            bearer,
                            scope,
                            name,
                            staticRoute,
                          );
                        }
                        if (effectiveRequest !== request) {
                          return yield* invokeStock(effectiveRequest).pipe(
                            Effect.provideService(HttpServerRequest.HttpServerRequest, effectiveRequest),
                          );
                        }
                      }
                    }
                  }
                  return yield* invokeStock(request);
                }) as never,
                options,
              );
            },
          };
        }),
      ).pipe(Layer.provide(FetchHttpClient.layer)),
    ),
  );
