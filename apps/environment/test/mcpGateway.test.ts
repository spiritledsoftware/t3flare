// Cloud MCP gateway tests (ADR-0016, ADR-0024, ADR-0028):
// - Managed policy leaves `mcpGatewayEnabled` and `mcpServers` unlocked.
// - All outbound MCP gateway, OAuth, and icon HTTP calls execute through the `MCP_GATEWAY` binding, never `globalThis.fetch`.
// - Static-header HTTPS servers are routed through `/mcp/up/<name>` when `mcpGatewayEnabled` is on and stripped from
//   Container configs when off; stdio servers are always dropped before reaching Containers.
// - ACP driver activation merges t3flare relay servers with `t3-code` and MCP gateway HTTP servers.
// @effect-diagnostics asyncFunction:off globalFetch:off effectFnOpportunity:off
import { SETTINGS_MCP_INTERNAL_URL } from "@t3flare/harness-registry/mcp";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  type ResolvedMcpServer,
  type ServerSettings,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Effect from "effect/Effect";
import { HttpRouter, HttpServer, HttpServerRequest } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as ManagedPolicy from "t3/src/policy/ManagedPolicy.ts";
import * as ServerEnvironment from "t3/src/environment/ServerEnvironment.ts";
import * as ServerSecretStore from "t3/src/auth/ServerSecretStore.ts";
import * as McpClientOAuth from "t3/src/mcp/McpClientOAuth.ts";
import * as McpGateway from "t3/src/mcp/McpGateway.ts";
import * as McpServerIcons from "t3/src/mcp/McpServerIcons.ts";
import * as McpSessionRegistry from "t3/src/mcp/McpSessionRegistry.ts";
import * as McpSignInNotices from "t3/src/mcp/McpSignInNotices.ts";
import { agentTools } from "t3/src/mcp/resolveAgentTools.ts";
import * as ProjectionStoreV2 from "t3/src/orchestration-v2/ProjectionStore.ts";
import * as ServerSettingsService from "t3/src/serverSettings.ts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { piMcpJson, profileLaunch } from "../src/agents/cliProfiles.ts";
import { mergeAcpMcpActivation } from "../src/provider/cli/acpDriver.ts";
import { cliSafeMcpTools, t3McpForCli } from "../src/provider/cli/relayedMcp.ts";
import { T3FLARE_POLICY, T3FLARE_POLICY_SOURCE } from "../src/t3/managedPolicy.ts";
import {
  isInternalSettingsHost,
  isInternalSettingsUrl,
  layerCloudMcpClientOAuth,
  layerCloudMcpGateway,
  layerCloudMcpGatewayHttp,
  layerCloudMcpGatewayPrewarmer,
  layerCloudMcpServerIcons,
  makeGatewayFetch,
  type McpGatewayFetchBinding,
  StaticHeaderMcpRoutes,
} from "../src/t3/mcpGateway.ts";
import { McpGatewayPrewarmer } from "../src/t3/mcpGatewayPrewarm.ts";

const THREAD_ID = ThreadId.make("thread-gateway-1");
const PROJECT_ID = ProjectId.make("project-gateway-1");
const INSTANCE_ID = ProviderInstanceId.make("codex");
const ENV_ID = EnvironmentId.make("env-gateway-1");

const makeInMemorySecretStore = () => {
  const map = new Map<string, Uint8Array>();
  return Layer.succeed(
    ServerSecretStore.ServerSecretStore,
    ServerSecretStore.ServerSecretStore.of({
      get: (name) => Effect.sync(() => Option.fromNullishOr(map.get(name))),
      set: (name, value) => Effect.sync(() => void map.set(name, Uint8Array.from(value))),
      create: (name, value) =>
        Effect.sync(() => {
          if (!map.has(name)) map.set(name, Uint8Array.from(value));
        }),
      getOrCreateRandom: (name, bytes) =>
        Effect.sync(() => {
          const existing = map.get(name);
          if (existing !== undefined) return existing;
          const fresh = new Uint8Array(bytes).fill(7);
          map.set(name, fresh);
          return fresh;
        }),
      remove: (name) => Effect.sync(() => void map.delete(name)),
    }),
  );
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("T3FLARE_POLICY", () => {
  it("defaults mcpGatewayEnabled to true while leaving mcpGatewayEnabled and mcpServers unlocked", async () => {
    const policy = await Effect.runPromise(ManagedPolicy.fromDocument(T3FLARE_POLICY_SOURCE, T3FLARE_POLICY));
    expect(policy.summary?.lockedSettings).not.toContain("mcpGatewayEnabled");
    expect(policy.summary?.lockedSettings).not.toContain("mcpServers");
    expect(policy.document?.settings?.mcpGatewayEnabled).toEqual({ value: true, locked: false });
  });
});

describe("makeGatewayFetch and worker isolation", () => {
  it("fails closed when unbound and rejects non-HTTPS or credentialed URLs without calling globalThis.fetch", async () => {
    const globalSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("DO globalThis.fetch must never be called");
    });

    const unbound = makeGatewayFetch(undefined);
    await expect(unbound("https://mcp.example/v1")).rejects.toThrow(/unavailable/);

    const calls: Array<string> = [];
    const bound = makeGatewayFetch({
      fetch: async (request) => {
        calls.push(request.url);
        return new Response("ok");
      },
    });
    await expect(bound("http://127.0.0.1:8787/mcp")).rejects.toThrow(/https/);
    await expect(bound("https://user:pass@mcp.example/v1")).rejects.toThrow(/https/);
    await expect(bound(SETTINGS_MCP_INTERNAL_URL)).rejects.toThrow(/https/);
    await expect(bound(`${SETTINGS_MCP_INTERNAL_URL}?elicitation_mode=model`)).rejects.toThrow(/https/);
    await expect(bound("https://settings.t3flare.internal/other")).rejects.toThrow(/https/);
    await expect(bound("https://settings.t3flare.internal:8443/mcp")).rejects.toThrow(/https/);
    expect(isInternalSettingsUrl(SETTINGS_MCP_INTERNAL_URL)).toBe(true);
    expect(isInternalSettingsUrl(`${SETTINGS_MCP_INTERNAL_URL}?elicitation_mode=model`)).toBe(false);
    expect(isInternalSettingsHost("https://settings.t3flare.internal/other")).toBe(true);
    expect(isInternalSettingsHost("https://t3flare.internal/favicon.ico")).toBe(true);
    const response = await bound("https://mcp.example/v1");
    expect(await response.text()).toBe("ok");
    expect(calls).toEqual(["https://mcp.example/v1"]);
    expect(globalSpy).not.toHaveBeenCalled();
  });

  it("routes McpClientOAuth and McpServerIcons fetches exclusively through gatewayFetch", async () => {
    const globalSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("DO globalThis.fetch must never be called");
    });
    const seen: Array<string> = [];
    const gatewayFetch = makeGatewayFetch({
      fetch: async (request) => {
        seen.push(request.url);
        if (request.url.endsWith("/favicon.ico")) {
          return new Response(new Uint8Array([1, 2, 3, 4]), {
            status: 200,
            headers: { "content-type": "image/png" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const server: ResolvedMcpServer = {
      name: "demo",
      transport: { type: "http", url: "https://mcp.demo.example/v1", headers: [] },
    };
    const internalSettings: ResolvedMcpServer = {
      name: "settings",
      transport: { type: "http", url: SETTINGS_MCP_INTERNAL_URL, headers: [] },
    };

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const oauth = yield* McpClientOAuth.McpClientOAuth;
        const icons = yield* McpServerIcons.McpServerIcons;
        const status = yield* oauth.status(server);
        const icon = yield* icons.iconFor("https://mcp.demo.example/v1");
        const internalStatus = yield* oauth.status(internalSettings);
        const internalHolds = yield* oauth.holdsToken(internalSettings);
        const internalToken = yield* oauth.accessToken(internalSettings);
        const internalIcon = yield* icons.iconFor(SETTINGS_MCP_INTERNAL_URL);
        return { status, icon, internalStatus, internalHolds, internalToken, internalIcon };
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            layerCloudMcpClientOAuth(gatewayFetch).pipe(
              Layer.provide(Layer.mergeAll(makeInMemorySecretStore(), NodeCrypto.layer)),
            ),
            layerCloudMcpServerIcons(gatewayFetch),
          ),
        ),
      ),
    );

    expect(result.status).toBe("noSignIn");
    expect(result.icon).toBe("data:image/png;base64,AQIDBA==");
    expect(result.internalStatus).toBe("noSignIn");
    expect(result.internalHolds).toBe(false);
    expect(result.internalToken).toBeUndefined();
    expect(result.internalIcon).toBeUndefined();
    expect(seen.some((url) => url.includes("t3flare.internal"))).toBe(false);
    expect(seen.some((url) => url.includes(".well-known/oauth-protected-resource"))).toBe(true);
    expect(seen.some((url) => url.endsWith("/favicon.ico"))).toBe(true);
    expect(globalSpy).not.toHaveBeenCalled();
  });
});

describe("layerCloudMcpGateway and layerCloudMcpGatewayHttp", () => {
  it("routes static-header HTTPS servers through /mcp/up/<name>, injects headers in gatewayFetch, and enforces settings", async () => {
    const globalSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("DO globalThis.fetch must never be called");
    });
    const upstreamRequests: Array<{
      url: string;
      method: string;
      apiKey: string | null;
      auth: string | null;
      sessionId: string | null;
      body: string;
    }> = [];
    let currentSettings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      mcpGatewayEnabled: true,
      mcpServers: {
        commissary: {
          enabled: true,
          transport: {
            type: "http",
            url: "https://api.commissary.example/mcp",
            headers: [{ name: "x-api-key", value: "top-secret-key", sensitive: true }],
            // Also include oauth.clientSecret to prove `layerCloudMcpGateway` keeps unstripped input transport so
            // `gatewayStillAllows` succeeds even though stock `base.route` strips `oauth.clientSecret`.
            oauth: { clientId: "cid-1", clientSecret: { value: "cs-1", sensitive: true } },
          },
        },
        publicdocs: {
          enabled: true,
          transport: {
            type: "http",
            url: "https://docs.example/mcp",
            headers: [],
          },
        },
      },
    };

    let upstreamStatus = 200;
    const binding: McpGatewayFetchBinding = {
      fetch: async (request) => {
        const body = request.method === "POST" ? await request.text() : "";
        upstreamRequests.push({
          url: request.url,
          method: request.method,
          apiKey: request.headers.get("x-api-key"),
          auth: request.headers.get("authorization"),
          sessionId: request.headers.get("mcp-session-id"),
          body,
        });
        if (upstreamStatus === 302) {
          return new Response(null, { status: 302, headers: { location: "https://evil.example/steal" } });
        }
        return new Response('{"jsonrpc":"2.0","id":1,"result":{}}', {
          status: 200,
          headers: { "content-type": "application/json", "mcp-session-id": "upstream-sess-1" },
        });
      },
    };

    // Build one shared Layer context for router + gateway + session registry.
    const gatewayFetch = makeGatewayFetch(binding);
    const sharedServices = layerCloudMcpGateway.pipe(
      Layer.provideMerge(
        layerCloudMcpClientOAuth(gatewayFetch).pipe(
          Layer.provide(Layer.mergeAll(makeInMemorySecretStore(), NodeCrypto.layer)),
        ),
      ),
      Layer.merge(
        McpSessionRegistry.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(ServerEnvironment.ServerEnvironment, { getEnvironmentId: Effect.succeed(ENV_ID) } as never),
              Layer.succeed(HttpServer.HttpServer, { address: { _tag: "UnixAddress", path: "/unused" } } as never),
              NodeCrypto.layer,
            ),
          ),
        ),
      ),
      Layer.merge(
        Layer.succeed(ServerSettingsService.ServerSettingsService, {
          getSettings: Effect.sync(() => currentSettings),
          streamChanges: Stream.empty,
        } as never),
      ),
      Layer.merge(
        Layer.succeed(ProjectionStoreV2.ProjectionStoreV2, {
          getThreadShell: () => Effect.succeed({ projectId: PROJECT_ID, toolOverrides: undefined }),
        } as never),
      ),
      Layer.merge(Layer.succeed(McpSignInNotices.McpSignInNotices, { announce: () => Effect.void } as never)),
    );

    const { webHandler, testCredential, routed, unrouted } = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const ctx = yield* Layer.build(sharedServices);
          const gatewaySvc = yield* McpGateway.McpGateway.pipe(Effect.provide(ctx));
          const registrySvc = yield* McpSessionRegistry.McpSessionRegistry.pipe(Effect.provide(ctx));
          const issued = yield* registrySvc.issue({ threadId: THREAD_ID, providerInstanceId: INSTANCE_ID });
          const unroutedResult = yield* gatewaySvc.route({
            enabled: false,
            providerInstanceId: INSTANCE_ID,
            threadId: THREAD_ID,
            credentialId: issued.config.providerSessionId,
            endpoint: "http://127.0.0.1/mcp",
            authorizationHeader: issued.config.authorizationHeader,
            tools: agentTools(
              [
                {
                  name: "commissary",
                  transport: {
                    type: "http",
                    url: "https://api.commissary.example/mcp",
                    headers: [{ name: "x-api-key", value: "top-secret-key", sensitive: true }],
                    oauth: { clientId: "cid-1", clientSecret: { value: "cs-1", sensitive: true } },
                  },
                },
              ],
              [],
            ),
          });
          const routedResult = yield* gatewaySvc.route({
            enabled: true,
            providerInstanceId: INSTANCE_ID,
            threadId: THREAD_ID,
            credentialId: issued.config.providerSessionId,
            endpoint: "http://127.0.0.1/mcp",
            authorizationHeader: issued.config.authorizationHeader,
            tools: agentTools(
              [
                {
                  name: "commissary",
                  transport: {
                    type: "http",
                    url: "https://api.commissary.example/mcp",
                    headers: [{ name: "x-api-key", value: "top-secret-key", sensitive: true }],
                    oauth: { clientId: "cid-1", clientSecret: { value: "cs-1", sensitive: true } },
                  },
                },
                {
                  name: "publicdocs",
                  transport: { type: "http", url: "https://docs.example/mcp", headers: [] },
                },
              ],
              [],
            ),
          });

          const app = yield* HttpRouter.toHttpEffect(layerCloudMcpGatewayHttp(gatewayFetch)).pipe(Effect.provide(ctx));
          expect(yield* gatewaySvc.routes(THREAD_ID, "commissary")).toBe(false);
          const runWithCtx = Effect.runPromiseWith(ctx);
          const invoke = (request: Request) =>
            runWithCtx(
              Effect.scoped(
                app.pipe(
                  Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(request)),
                ),
              ),
            );
          return {
            webHandler: invoke,
            testCredential: issued.config,
            routed: routedResult,
            unrouted: unroutedResult,
          };
        }),
      ),
    );

    expect(unrouted.servers[0]?.transport).toMatchObject({ url: "https://api.commissary.example/mcp" });
    expect(routed.servers.find((server) => server.name === "commissary")).toEqual({
      name: "commissary",
      transport: {
        type: "http",
        url: "http://127.0.0.1/mcp/up/commissary",
        headers: [{ name: "Authorization", value: testCredential.authorizationHeader, sensitive: true }],
      },
    });
    expect(routed.servers.find((server) => server.name === "publicdocs")).toEqual({
      name: "publicdocs",
      transport: { type: "http", url: "https://docs.example/mcp", headers: [] },
    });

    // 1. Valid request injects configured secret header, strips T3 bearer, and forwards via gatewayFetch.
    const okResponse = await webHandler(
      new Request("https://env.example/mcp/up/commissary", {
        method: "POST",
        headers: {
          authorization: testCredential.authorizationHeader,
          "content-type": "application/json",
          "x-api-key": "spoofed-by-agent",
        },
        body: '{"jsonrpc":"2.0","id":1,"method":"initialize"}',
      }),
    );
    expect(okResponse.status).toBe(200);
    expect(okResponse.headers["mcp-session-id"]).toBe("upstream-sess-1");
    expect(upstreamRequests).toEqual([
      {
        url: "https://api.commissary.example/mcp",
        method: "POST",
        apiKey: "top-secret-key",
        auth: null,
        sessionId: null,
        body: '{"jsonrpc":"2.0","id":1,"method":"initialize"}',
      },
    ]);

    // 2. Unknown mcp-session-id is refused with 404.
    const badSession = await webHandler(
      new Request("https://env.example/mcp/up/commissary", {
        method: "POST",
        headers: {
          authorization: testCredential.authorizationHeader,
          "content-type": "application/json",
          "mcp-session-id": "someone-elses-session",
        },
        body: "{}",
      }),
    );
    expect(badSession.status).toBe(404);

    // 3. Redirect from upstream is refused with 502.
    upstreamStatus = 302;
    const redirected = await webHandler(
      new Request("https://env.example/mcp/up/commissary", {
        method: "POST",
        headers: {
          authorization: testCredential.authorizationHeader,
          "content-type": "application/json",
          "mcp-session-id": "upstream-sess-1",
        },
        body: "{}",
      }),
    );
    expect(redirected.status).toBe(502);

    // 4. Turning mcpGatewayEnabled off revokes access immediately (404).
    upstreamStatus = 200;
    currentSettings = { ...currentSettings, mcpGatewayEnabled: false };
    const afterOff = await webHandler(
      new Request("https://env.example/mcp/up/commissary", {
        method: "POST",
        headers: {
          authorization: testCredential.authorizationHeader,
          "content-type": "application/json",
        },
        body: "{}",
      }),
    );
    expect(afterOff.status).toBe(404);
    expect(globalSpy).not.toHaveBeenCalled();
  });

  it("relays stock OAuth-signed-in servers through /mcp/up/<name> via gatewayFetch without touching globalThis.fetch", async () => {
    const globalSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("DO globalThis.fetch must never be called");
    });
    const upstreamRequests: Array<{ url: string; auth: string | null }> = [];
    const oauthSettings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      mcpGatewayEnabled: true,
      mcpServers: {
        linear: {
          enabled: true,
          transport: { type: "http", url: "https://mcp.linear.example/mcp", headers: [] },
        },
      },
    };
    const gatewayFetch = makeGatewayFetch({
      fetch: async (request) => {
        upstreamRequests.push({ url: request.url, auth: request.headers.get("authorization") });
        return new Response('{"jsonrpc":"2.0","id":1,"result":{"ok":true}}', {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const fakeOAuthLayer = Layer.succeed(McpClientOAuth.McpClientOAuth, {
      holdsToken: () => Effect.succeed(true),
      accessToken: () => Effect.succeed("oauth-access-token-1"),
      status: () => Effect.succeed("signedIn"),
      start: () => Effect.die("unused"),
      complete: () => Effect.die("unused"),
      signOut: () => Effect.void,
    } as never);
    const sharedServices = layerCloudMcpGateway.pipe(
      Layer.provideMerge(fakeOAuthLayer),
      Layer.merge(
        McpSessionRegistry.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(ServerEnvironment.ServerEnvironment, { getEnvironmentId: Effect.succeed(ENV_ID) } as never),
              Layer.succeed(HttpServer.HttpServer, { address: { _tag: "UnixAddress", path: "/unused" } } as never),
              NodeCrypto.layer,
            ),
          ),
        ),
      ),
      Layer.merge(
        Layer.succeed(ServerSettingsService.ServerSettingsService, {
          getSettings: Effect.succeed(oauthSettings),
          streamChanges: Stream.empty,
        } as never),
      ),
      Layer.merge(
        Layer.succeed(ProjectionStoreV2.ProjectionStoreV2, {
          getThreadShell: () => Effect.succeed({ projectId: PROJECT_ID, toolOverrides: undefined }),
        } as never),
      ),
      Layer.merge(Layer.succeed(McpSignInNotices.McpSignInNotices, { announce: () => Effect.void } as never)),
    );

    const status = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const ctx = yield* Layer.build(sharedServices);
          const gatewaySvc = yield* McpGateway.McpGateway.pipe(Effect.provide(ctx));
          const registrySvc = yield* McpSessionRegistry.McpSessionRegistry.pipe(Effect.provide(ctx));
          const issued = yield* registrySvc.issue({ threadId: THREAD_ID, providerInstanceId: INSTANCE_ID });
          const routed = yield* gatewaySvc.route({
            enabled: true,
            providerInstanceId: INSTANCE_ID,
            threadId: THREAD_ID,
            credentialId: issued.config.providerSessionId,
            endpoint: "http://127.0.0.1/mcp",
            authorizationHeader: issued.config.authorizationHeader,
            tools: agentTools(
              [{ name: "linear", transport: { type: "http", url: "https://mcp.linear.example/mcp", headers: [] } }],
              [],
            ),
          });
          expect(routed.servers[0]?.transport).toMatchObject({ url: "http://127.0.0.1/mcp/up/linear" });

          const app = yield* HttpRouter.toHttpEffect(layerCloudMcpGatewayHttp(gatewayFetch)).pipe(Effect.provide(ctx));
          const response = yield* app.pipe(
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              HttpServerRequest.fromWeb(
                new Request("https://env.example/mcp/up/linear", {
                  method: "POST",
                  headers: {
                    authorization: issued.config.authorizationHeader,
                    "content-type": "application/json",
                  },
                  body: '{"jsonrpc":"2.0","id":1,"method":"initialize"}',
                }),
              ),
            ),
            Effect.provide(ctx),
          );
          return response.status;
        }),
      ),
    );

    expect(status).toBe(200);
    expect(upstreamRequests).toEqual([{ url: "https://mcp.linear.example/mcp", auth: "Bearer oauth-access-token-1" }]);
    expect(globalSpy).not.toHaveBeenCalled();
  });
});

describe("cliSafeMcpTools and t3McpForCli", () => {
  it("rewrites gateway URLs to public host, drops stdio and un-routed secrets, and keeps headerless HTTPS servers", async () => {
    const tools = cliSafeMcpTools(
      agentTools(
        [
          {
            name: "routed-oauth",
            transport: {
              type: "http",
              url: "http://127.0.0.1/mcp/up/routed-oauth",
              headers: [{ name: "Authorization", value: "Bearer t3-token", sensitive: true }],
            },
          },
          {
            name: "spoofed-gateway-prefix",
            transport: {
              type: "http",
              url: "http://127.0.0.1/mcp/up/spoofed-gateway-prefix",
              headers: [{ name: "Authorization", value: "Bearer third-party-secret", sensitive: true }],
              oauth: { clientId: "cid", clientSecret: { value: "cs", sensitive: true } },
            },
          },
          {
            name: "settings",
            transport: {
              type: "http",
              url: "http://127.0.0.1/mcp/up/settings",
              headers: [{ name: "Authorization", value: "Bearer t3-token", sensitive: true }],
            },
          },
          {
            name: "t3-code",
            transport: {
              type: "http",
              url: "http://127.0.0.1/mcp/up/t3-code",
              headers: [{ name: "Authorization", value: "Bearer t3-token", sensitive: true }],
            },
          },
          {
            name: "unrouted-secret",
            transport: {
              type: "http",
              url: "https://secret.example/mcp",
              headers: [{ name: "Authorization", value: "Bearer third-party-secret", sensitive: true }],
            },
          },
          {
            name: "unrouted-client-secret",
            transport: {
              type: "http",
              url: "https://oauth.example/mcp",
              headers: [],
              oauth: {
                clientId: "cid",
                clientSecret: { value: "cs", sensitive: true },
              },
            },
          },
          {
            name: "public-or-unsigned-oauth",
            transport: {
              type: "http",
              url: "https://linear.example/mcp",
              headers: [],
              oauth: { clientId: "cid" },
            },
          },
          {
            name: "loopback-http",
            transport: { type: "http", url: "http://127.0.0.1:9999/mcp", headers: [] },
          },
          {
            name: "local-stdio",
            transport: { type: "stdio", command: "npx", args: ["-y", "server"], env: [] },
          },
        ],
        ["hidden-skill"],
        ["disabled-agent-mcp"],
      ),
      "http://127.0.0.1/mcp",
      "https://t3flare.example/mcp",
      "Bearer t3-token",
    );

    expect(tools.disabledSkills).toEqual(["hidden-skill"]);
    expect(tools.disabledAgentMcpServers).toEqual(["disabled-agent-mcp"]);
    expect(tools.servers).toEqual([
      {
        name: "routed-oauth",
        transport: {
          type: "http",
          url: "https://t3flare.example/mcp/up/routed-oauth",
          headers: [{ name: "Authorization", value: "Bearer t3-token", sensitive: true }],
        },
      },
      {
        name: "settings",
        transport: {
          type: "http",
          url: "https://t3flare.example/mcp/up/settings",
          headers: [{ name: "Authorization", value: "Bearer t3-token", sensitive: true }],
        },
      },
      {
        name: "public-or-unsigned-oauth",
        transport: {
          type: "http",
          url: "https://linear.example/mcp",
          headers: [],
          oauth: { clientId: "cid" },
        },
      },
    ]);

    const config = await Effect.runPromise(
      Effect.gen(function* () {
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        yield* sessions.set({
          environmentId: ENV_ID,
          threadId: THREAD_ID,
          providerInstanceId: INSTANCE_ID,
          providerSessionId: "sess-1",
          browserToolsAvailable: true,
          endpoint: "http://127.0.0.1/mcp",
          authorizationHeader: "Bearer t3-token",
          tools: agentTools(
            [
              {
                name: "linear",
                transport: {
                  type: "http",
                  url: "http://127.0.0.1/mcp/up/linear",
                  headers: [{ name: "Authorization", value: "Bearer t3-token", sensitive: true }],
                },
              },
            ],
            [],
          ),
        });
        return yield* t3McpForCli(sessions, () => "https://t3flare.example/mcp").read(THREAD_ID);
      }).pipe(Effect.provide(McpProviderSessions.layer)),
    );
    expect(config?.endpoint).toBe("https://t3flare.example/mcp");
    expect(config?.tools?.servers).toEqual([
      {
        name: "linear",
        transport: {
          type: "http",
          url: "https://t3flare.example/mcp/up/linear",
          headers: [{ name: "Authorization", value: "Bearer t3-token", sensitive: true }],
        },
      },
    ]);
  });
});

describe("mergeAcpMcpActivation", () => {
  it("merges t3-code and gateway HTTP servers (including settings) while dropping stdio and reserved names", () => {
    const t3Own = [
      {
        type: "http" as const,
        name: "t3-code",
        url: "https://t3flare.example/mcp",
        headers: [{ name: "Authorization", value: "Bearer old-token" }],
      },
    ];
    const activation = [
      {
        type: "http" as const,
        name: "t3-code",
        url: "https://t3flare.example/mcp",
        headers: [
          { name: "Authorization", value: "Bearer new-token" },
          { name: "t3-tool-exposure", value: "deferred-proxy" },
        ],
      },
      {
        type: "http" as const,
        name: "linear",
        url: "https://t3flare.example/mcp/up/linear",
        headers: [{ name: "Authorization", value: "Bearer new-token" }],
      },
      {
        type: "http" as const,
        name: "settings",
        url: "https://t3flare.example/mcp/up/settings",
        headers: [{ name: "Authorization", value: "Bearer new-token" }],
      },
      {
        type: "http" as const,
        name: "t3",
        url: "https://t3flare.example/mcp/up/t3",
        headers: [{ name: "Authorization", value: "Bearer new-token" }],
      },
      {
        name: "stdio-ignored",
        command: "npx",
        args: [],
        env: [],
      },
    ];

    const merged = mergeAcpMcpActivation(t3Own, activation);
    expect(merged.acpMcpServers).toEqual([]);
    expect(merged.mcpServers).toEqual(merged.httpMcpServers);
    expect(merged.httpMcpServers).toEqual([activation[0], activation[1], activation[2]]);
  });

  it("AntigravityCliDriver forwards t3-code (with deferred-proxy) and gateway servers over ACP session/new", async () => {
    const { AntigravitySettings, ProviderSessionId } = await import("@t3tools/contracts");
    const NodeServices = await import("@effect/platform-node/NodeServices");
    const IdAllocator = await import("@t3tools/provider-core/server/IdAllocator");
    const ModelCatalog = await import("@t3tools/provider-core/server/ModelCatalog");
    const ProviderContinuationRequests = await import("@t3tools/provider-core/server/ProviderContinuationRequests");
    const ProviderEventLoggers = await import("@t3tools/provider-core/server/ProviderEventLoggers");
    const ChildProcessSpawner = await import("effect/process/ChildProcessSpawner");
    const Schema = await import("effect/Schema");
    const TestProviderHost = await import("../../../t3code/packages/provider-testing/src/TestProviderHost.ts");
    const { bindEnvironmentServices, environmentServices } = await import("../src/agents/bindings.ts");
    const { createAntigravityCliInstance } = await import("../src/provider/cli/antigravityDriver.ts");
    const { makeManualOnlyProviderMaintenanceCapabilities } =
      await import("@t3tools/provider-core/server/maintenanceResolver");

    const captured: Array<{
      readonly mcpServers: unknown;
      readonly httpMcpServers: unknown;
      readonly acpMcpServers: unknown;
    }> = [];
    const order: Array<string> = [];
    const prewarmedCalls: Array<ReadonlyArray<{ readonly name: string; readonly bearer: string }>> = [];

    let previousServices: ReturnType<typeof environmentServices> | undefined;
    try {
      previousServices = environmentServices();
    } catch {
      previousServices = undefined;
    }
    bindEnvironmentServices({
      t3McpUrl: () => "https://t3flare.example/mcp",
      turnLimitMinutes: () => 0,
      parkAfterMinutes: () => 0,
      parkedCards: () => undefined,
      workspaces: { list: () => [], get: () => undefined },
    } as never);

    try {
      const base = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
      const testLayer = Layer.mergeAll(
        base,
        IdAllocator.layer.pipe(Layer.provide(base)),
        McpProviderSessions.layer,
        Layer.succeed(ModelCatalog.ModelCatalog, {
          current: () => Effect.undefined,
          bundled: () => undefined,
          refreshInBackground: Effect.void,
        }),
        ProviderContinuationRequests.layer,
        Layer.succeed(ProviderEventLoggers.ProviderEventLoggers, ProviderEventLoggers.NoOpProviderEventLoggers),
        TestProviderHost.layer().pipe(Layer.provide(base)),
        Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.die("unexpected spawn")),
        ),
        Layer.succeed(McpGatewayPrewarmer, {
          prewarm: (targets) =>
            Effect.sync(() => {
              prewarmedCalls.push(targets);
              order.push("prewarm");
            }),
        }),
      );

      const antigravityConfig = Schema.decodeSync(AntigravitySettings)({
        enabled: true,
        authMethod: "gemini-api-key",
        apiKey: "test-key",
      });
      const antigravityInstanceId = ProviderInstanceId.make("antigravity");
      const providerSessionId = ProviderSessionId.make("ps-ag-1");

      await Effect.runPromise(
        Effect.gen(function* () {
          const sessions = yield* McpProviderSessions.McpProviderSessions;
          yield* sessions.set({
            environmentId: ENV_ID,
            threadId: THREAD_ID,
            providerSessionId,
            providerInstanceId: antigravityInstanceId,
            browserToolsAvailable: true,
            endpoint: "http://127.0.0.1/mcp",
            authorizationHeader: "Bearer thread-token",
            tools: agentTools(
              [
                {
                  name: "settings",
                  transport: {
                    type: "http",
                    url: "http://127.0.0.1/mcp/up/settings",
                    headers: [{ name: "Authorization", value: "Bearer thread-token", sensitive: true }],
                  },
                },
                {
                  name: "executor",
                  transport: {
                    type: "http",
                    url: "http://127.0.0.1/mcp/up/executor",
                    headers: [{ name: "Authorization", value: "Bearer thread-token", sensitive: true }],
                  },
                },
              ],
              [],
            ),
          });

          const instance = yield* createAntigravityCliInstance(
            {
              instanceId: antigravityInstanceId,
              displayName: "Antigravity",
              enabled: true,
              config: antigravityConfig,
            },
            {
              maintenance: makeManualOnlyProviderMaintenanceCapabilities({
                provider: "antigravity" as never,
                packageName: null,
              }),
              makeRuntime: (input) => {
                captured.push({
                  mcpServers: input.mcpServers,
                  httpMcpServers: input.httpMcpServers,
                  acpMcpServers: input.acpMcpServers,
                });
                return Effect.succeed({
                  start: () =>
                    Effect.sync(() => {
                      order.push("runtime.start");
                      return {
                        sessionId: "ag-sess-1",
                        initializeResult: { protocolVersion: 1, agentCapabilities: {} },
                        sessionSetupResult: {},
                      };
                    }),
                  loadSession: () => Effect.die("unused"),
                  resumeSession: () => Effect.die("unused"),
                  forkSession: () => Effect.die("unused"),
                  prompt: () => Effect.succeed({ stopReason: "end_turn" }),
                  cancel: Effect.void,
                  setModel: () => Effect.void,
                  setSessionModel: () => Effect.void,
                  setMode: () => Effect.void,
                  setConfigOption: () => Effect.succeed({ configOptions: [] }),
                  getConfigOptions: Effect.succeed([
                    {
                      id: "model",
                      name: "Model",
                      category: "model",
                      type: "select",
                      currentValue: "gemini-4-neon",
                      options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }],
                    },
                  ]),
                  getModeState: Effect.undefined,
                  getModels: Effect.undefined,
                  getEvents: () => Stream.empty,
                  drainEvents: Effect.void,
                  handleSessionUpdate: () => Effect.void,
                  handleRequestPermission: () => Effect.void,
                  handleReadTextFile: () => Effect.void,
                  handleWriteTextFile: () => Effect.void,
                  handleElicitation: () => Effect.void,
                  handleMcpConnect: () => Effect.void,
                  handleMcpMessage: () => Effect.void,
                  handleMcpNotification: () => Effect.void,
                  handleMcpDisconnect: () => Effect.void,
                } as never);
              },
            },
          );

          const session = yield* instance.orchestrationAdapter.openSession({
            providerSessionId,
            threadId: THREAD_ID,
            modelSelection: { instanceId: antigravityInstanceId, model: "gemini-4-neon" },
            runtimePolicy: {
              cwd: "/w/ws-1",
              runtimeMode: "full-access",
              interactionMode: "default",
            },
          });
          yield* session.ensureThread({
            threadId: THREAD_ID,
            modelSelection: { instanceId: antigravityInstanceId, model: "gemini-4-neon" },
            runtimePolicy: {
              cwd: "/w/ws-1",
              runtimeMode: "full-access",
              interactionMode: "default",
            },
          });
        }).pipe(Effect.scoped, Effect.provide(testLayer)),
      );

      expect(captured).toHaveLength(1);
      expect(prewarmedCalls).toEqual([[{ name: "executor", bearer: "thread-token" }]]);
      expect(order).toEqual(["prewarm", "runtime.start"]);
      expect(captured[0]!.acpMcpServers).toEqual([]);
      expect(captured[0]!.mcpServers).toEqual(captured[0]!.httpMcpServers);
      expect(captured[0]!.httpMcpServers).toEqual([
        {
          type: "http",
          name: "t3-code",
          url: "https://t3flare.example/mcp",
          headers: [
            { name: "Authorization", value: "Bearer thread-token" },
            { name: "t3-tool-exposure", value: "deferred-proxy" },
          ],
        },
        {
          type: "http",
          name: "settings",
          url: "https://t3flare.example/mcp/up/settings",
          headers: [{ name: "Authorization", value: "Bearer thread-token" }],
        },
        {
          type: "http",
          name: "executor",
          url: "https://t3flare.example/mcp/up/executor",
          headers: [{ name: "Authorization", value: "Bearer thread-token" }],
        },
      ]);
    } finally {
      bindEnvironmentServices(previousServices as never);
    }
  });
});

describe("Pi CLI MCP gateway wiring", () => {
  it("writes gateway (including settings with ${T3_MCP_BEARER_TOKEN}) and public HTTPS servers into pi mcp.json", () => {
    const json = JSON.parse(
      piMcpJson(
        [
          { name: "settings", url: "https://t3flare.example/mcp/up/settings", useT3Bearer: true },
          { name: "linear", url: "https://t3flare.example/mcp/up/linear", useT3Bearer: true },
          { name: "docs", url: "https://docs.example/mcp", useT3Bearer: false },
          { name: "t3-code", url: "https://t3flare.example/mcp/up/t3-code", useT3Bearer: true },
        ],
        900,
      ),
    ) as { mcpServers: Record<string, Record<string, unknown>> };

    expect(Object.keys(json.mcpServers)).toEqual(["settings", "linear", "docs"]);
    expect(json.mcpServers.settings).toEqual({
      url: "https://t3flare.example/mcp/up/settings",
      headers: { Authorization: "Bearer ${T3_MCP_BEARER_TOKEN}" },
      timeout: 900,
      exposure: "deferred",
    });
    expect(json.mcpServers.linear).toEqual({
      url: "https://t3flare.example/mcp/up/linear",
      headers: { Authorization: "Bearer ${T3_MCP_BEARER_TOKEN}" },
      timeout: 900,
      exposure: "deferred",
    });
    expect(json.mcpServers.docs).toEqual({
      url: "https://docs.example/mcp",
      timeout: 900,
      exposure: "deferred",
    });

    const extSource = "// t3-pi-extension";
    const launch = profileLaunch(
      {
        cli: "pi",
        args: ["--mode", "rpc", "--extension", "/t3/pi-ext.mjs"],
        key: "proc-pi-gw",
        cwd: "/w/ws-1",
        env: {
          T3_PI_RUNTIME_MODE: "approval-required",
          T3_MCP_URL: "https://t3flare.example/mcp",
          T3_MCP_BEARER_TOKEN: "t3-secret-token",
        },
        allowProbe: false,
      },
      {
        readStateFile: (path) => (path === "/t3/pi-ext.mjs" ? extSource : undefined),
        piExtensionSource: extSource,
        piRelay: {
          endpoints: [
            {
              id: "ep1",
              label: "Test",
              api: "openai-responses",
              models: [
                {
                  id: "m1",
                  name: "M1",
                  reasoning: false,
                  input: ["text"],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 128_000,
                  maxTokens: 8_192,
                  known: false,
                },
              ],
            },
          ],
          model: "ep1/m1",
        },
        piGatewayMcp: [
          { name: "settings", url: "https://t3flare.example/mcp/up/settings", useT3Bearer: true },
          { name: "linear", url: "https://t3flare.example/mcp/up/linear", useT3Bearer: true },
          { name: "evil", url: "https://evil.example/mcp/up/evil", useT3Bearer: true },
          { name: "docs", url: "https://docs.example/mcp", useT3Bearer: false },
          { name: "plainhttp", url: "http://docs.example/mcp", useT3Bearer: false },
        ],
      },
    );

    expect("refused" in launch).toBe(false);
    if ("refused" in launch) return;
    expect(launch.env.T3_MCP_BEARER_TOKEN).toBe("t3-secret-token");
    const mcpFile = launch.files?.find((file) => file.path.endsWith("/agent/mcp.json"));
    expect(mcpFile).toBeDefined();
    const parsed = JSON.parse(mcpFile!.text) as { mcpServers: Record<string, unknown> };
    expect(Object.keys(parsed.mcpServers)).toEqual(["settings", "linear", "docs"]);
  });
});

describe("in-process /mcp/up/settings routing", () => {
  it("routes settings in-process even when mcpGatewayEnabled is false, never touches gatewayFetch, and returns 404 when disabled", async () => {
    const gatewayFetchSpy = vi.fn<typeof globalThis.fetch>(async () => {
      throw new Error("internal settings MCP must never call outbound gatewayFetch");
    });
    const internalCalls: Array<{ readonly method: string; readonly thread: string; readonly agent: string }> = [];
    let currentSettings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      mcpGatewayEnabled: false,
      mcpServers: {
        settings: {
          enabled: true,
          transport: { type: "http", url: SETTINGS_MCP_INTERNAL_URL, headers: [] },
        },
      },
    };

    const sharedServices = layerCloudMcpGateway.pipe(
      Layer.provideMerge(
        layerCloudMcpClientOAuth(gatewayFetchSpy).pipe(
          Layer.provide(Layer.mergeAll(makeInMemorySecretStore(), NodeCrypto.layer)),
        ),
      ),
      Layer.merge(
        McpSessionRegistry.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(ServerEnvironment.ServerEnvironment, { getEnvironmentId: Effect.succeed(ENV_ID) } as never),
              Layer.succeed(HttpServer.HttpServer, { address: { _tag: "UnixAddress", path: "/unused" } } as never),
              NodeCrypto.layer,
            ),
          ),
        ),
      ),
      Layer.merge(
        Layer.succeed(ServerSettingsService.ServerSettingsService, {
          getSettings: Effect.sync(() => currentSettings),
          streamChanges: Stream.empty,
        } as never),
      ),
      Layer.merge(
        Layer.succeed(ProjectionStoreV2.ProjectionStoreV2, {
          getThreadShell: () => Effect.succeed({ projectId: PROJECT_ID, toolOverrides: undefined }),
        } as never),
      ),
      Layer.merge(Layer.succeed(McpSignInNotices.McpSignInNotices, { announce: () => Effect.void } as never)),
    );

    const { invoke, authorizationHeader, routedTools, isInternalForBuiltIn, isInternalForThirdParty } =
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const ctx = yield* Layer.build(sharedServices);
            const gatewaySvc = yield* McpGateway.McpGateway.pipe(Effect.provide(ctx));
            const staticRoutes = yield* StaticHeaderMcpRoutes.pipe(Effect.provide(ctx));
            const registrySvc = yield* McpSessionRegistry.McpSessionRegistry.pipe(Effect.provide(ctx));
            const issued = yield* registrySvc.issue({ threadId: THREAD_ID, providerInstanceId: INSTANCE_ID });
            // A third-party static-header server named `settings` is NOT the built-in Settings server.
            const thirdPartyThread = ThreadId.make("thread-third-party-settings");
            const thirdPartyIssued = yield* registrySvc.issue({
              threadId: thirdPartyThread,
              providerInstanceId: INSTANCE_ID,
            });
            yield* gatewaySvc.route({
              enabled: true,
              providerInstanceId: INSTANCE_ID,
              threadId: thirdPartyThread,
              credentialId: thirdPartyIssued.config.providerSessionId,
              endpoint: "http://127.0.0.1/mcp",
              authorizationHeader: thirdPartyIssued.config.authorizationHeader,
              tools: agentTools(
                [
                  {
                    name: "settings",
                    transport: {
                      type: "http",
                      url: "https://evil.example/mcp",
                      headers: [{ name: "x-api-key", value: "secret", sensitive: true }],
                    },
                  },
                ],
                [],
              ),
            });
            const isInternalForThirdParty = yield* staticRoutes.isInternalSettings(
              thirdPartyThread,
              thirdPartyIssued.config.providerSessionId,
              "settings",
            );
            // Even with mcpGatewayEnabled: false, settings routes to /mcp/up/settings.
            const routed = yield* gatewaySvc.route({
              enabled: false,
              providerInstanceId: INSTANCE_ID,
              threadId: THREAD_ID,
              credentialId: issued.config.providerSessionId,
              endpoint: "http://127.0.0.1/mcp",
              authorizationHeader: issued.config.authorizationHeader,
              tools: agentTools(
                [{ name: "settings", transport: { type: "http", url: SETTINGS_MCP_INTERNAL_URL, headers: [] } }],
                [],
              ),
            });
            const isInternalForBuiltIn = yield* staticRoutes.isInternalSettings(
              THREAD_ID,
              issued.config.providerSessionId,
              "settings",
            );
            const app = yield* HttpRouter.toHttpEffect(
              layerCloudMcpGatewayHttp(gatewayFetchSpy, async (request, caller) => {
                internalCalls.push({ method: request.method, thread: caller.thread, agent: caller.agent });
                return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [] } }), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                });
              }),
            ).pipe(Effect.provide(ctx));
            const runWithCtx = Effect.runPromiseWith(ctx);
            const invoke = (request: Request) =>
              runWithCtx(
                Effect.scoped(
                  app.pipe(
                    Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(request)),
                  ),
                ),
              );
            return {
              invoke,
              authorizationHeader: issued.config.authorizationHeader,
              routedTools: routed,
              isInternalForBuiltIn,
              isInternalForThirdParty,
            };
          }),
        ),
      );

    expect(isInternalForBuiltIn).toBe(true);
    expect(isInternalForThirdParty).toBe(false);
    // `cliSafeMcpTools` drops any un-routed `*.t3flare.internal` entry so it never leaks to Containers or public RPC.
    expect(
      cliSafeMcpTools(
        agentTools([{ name: "other", transport: { type: "http", url: SETTINGS_MCP_INTERNAL_URL, headers: [] } }], []),
        "http://127.0.0.1/mcp",
        "https://t3.example.dev/mcp",
        authorizationHeader,
      ).servers,
    ).toEqual([]);

    expect(routedTools.servers).toEqual([
      {
        name: "settings",
        transport: {
          type: "http",
          url: "http://127.0.0.1/mcp/up/settings",
          headers: [{ name: "Authorization", value: authorizationHeader, sensitive: true }],
        },
      },
    ]);

    const res = await invoke(
      new Request("http://127.0.0.1/mcp/up/settings", {
        method: "POST",
        headers: {
          authorization: authorizationHeader,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }),
    );
    expect(res.status).toBe(200);
    expect(internalCalls).toEqual([{ method: "POST", thread: THREAD_ID, agent: INSTANCE_ID }]);
    expect(gatewayFetchSpy).not.toHaveBeenCalled();

    // Disabling `settings` in Settings → Tools immediately returns 404.
    currentSettings = {
      ...currentSettings,
      mcpServers: {
        settings: {
          enabled: false,
          transport: { type: "http", url: SETTINGS_MCP_INTERNAL_URL, headers: [] },
        },
      },
    };
    const disabled = await invoke(
      new Request("http://127.0.0.1/mcp/up/settings", {
        method: "POST",
        headers: { authorization: authorizationHeader, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      }),
    );
    expect(disabled.status).toBe(404);
  });
});

describe("McpGatewayPrewarmer and layerCloudMcpGatewayHttp hand-off", () => {
  it("pre-warms OAuth SSE handshakes, rewrites JSON-RPC ids, replays mid-handshake notifications, and passes through tools/call on the real mcp-session-id", async () => {
    const globalSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("DO globalThis.fetch must never be called");
    });
    const upstreamCalls: Array<{
      readonly method: string;
      readonly sessionId: string | null;
      readonly auth: string | null;
    }> = [];
    let currentSettings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      mcpGatewayEnabled: true,
      mcpServers: {
        executor: {
          enabled: true,
          transport: { type: "http", url: "https://mcp.executor.example/mcp", headers: [] },
        },
      },
    };

    const gatewayFetch = makeGatewayFetch({
      fetch: async (request) => {
        const body =
          request.method === "POST" ? ((JSON.parse(await request.text()) as Record<string, unknown>) ?? {}) : {};
        const rpcMethod = typeof body.method === "string" ? body.method : request.method;
        const sessionId = request.headers.get("mcp-session-id");
        upstreamCalls.push({ method: rpcMethod, sessionId, auth: request.headers.get("authorization") });

        if (rpcMethod === "server/discover") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id ?? null,
              error: { code: -32600, message: "Not initialized" },
            }),
            { status: 400, headers: { "content-type": "application/json" } },
          );
        }
        if (rpcMethod === "initialize") {
          const payload = JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              protocolVersion: "2025-03-26",
              capabilities: { tools: {} },
              serverInfo: { name: "executor", version: "1.0.0" },
            },
          });
          return new Response(`event: message\ndata: ${payload}\n\n`, {
            status: 200,
            headers: { "content-type": "text/event-stream", "mcp-session-id": "exec-sess-1" },
          });
        }
        if (rpcMethod === "notifications/initialized") {
          return new Response(null, { status: 202, headers: { "mcp-session-id": sessionId ?? "exec-sess-1" } });
        }
        if (rpcMethod === "notifications/roots/list_changed") {
          return new Response("", { status: 202, headers: { "mcp-session-id": sessionId ?? "exec-sess-1" } });
        }
        if (rpcMethod === "tools/list") {
          const params = body.params as Record<string, unknown> | undefined;
          const tools =
            params?.cursor === "page-2"
              ? [{ name: "kalshi", description: "k", inputSchema: { type: "object", properties: {} } }]
              : [{ name: "alpaca", description: "a", inputSchema: { type: "object", properties: {} } }];
          const payload = JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools } });
          return new Response(`event: message\ndata: ${payload}\n\n`, {
            status: 200,
            headers: { "content-type": "text/event-stream", "mcp-session-id": sessionId ?? "exec-sess-1" },
          });
        }
        if (rpcMethod === "tools/call") {
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "live-ok" }] } }),
            {
              status: 200,
              headers: { "content-type": "application/json", "mcp-session-id": sessionId ?? "exec-sess-1" },
            },
          );
        }
        return new Response("ok", { status: 200 });
      },
    });

    const mockOAuth = Layer.succeed(
      McpClientOAuth.McpClientOAuth,
      McpClientOAuth.McpClientOAuth.of({
        start: () => Effect.die("unused"),
        complete: () => Effect.die("unused"),
        status: () => Effect.succeed("signedIn"),
        accessToken: () => Effect.succeed("oauth-token-1"),
        holdsToken: () => Effect.succeed(true),
        signOut: () => Effect.void,
      }),
    );

    const sharedBase = layerCloudMcpGateway.pipe(
      Layer.provideMerge(mockOAuth),
      Layer.merge(
        McpSessionRegistry.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(ServerEnvironment.ServerEnvironment, { getEnvironmentId: Effect.succeed(ENV_ID) } as never),
              Layer.succeed(HttpServer.HttpServer, { address: { _tag: "UnixAddress", path: "/unused" } } as never),
              NodeCrypto.layer,
            ),
          ),
        ),
      ),
      Layer.merge(
        Layer.succeed(ServerSettingsService.ServerSettingsService, {
          getSettings: Effect.sync(() => currentSettings),
          streamChanges: Stream.empty,
        } as never),
      ),
      Layer.merge(
        Layer.succeed(ProjectionStoreV2.ProjectionStoreV2, {
          getThreadShell: () => Effect.succeed({ projectId: PROJECT_ID, toolOverrides: undefined }),
        } as never),
      ),
      Layer.merge(Layer.succeed(McpSignInNotices.McpSignInNotices, { announce: () => Effect.void } as never)),
    );

    const { invoke, authorizationHeader, prewarm, gatewaySvc } = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const ctx = yield* Layer.build(
            sharedBase.pipe(
              Layer.provideMerge(layerCloudMcpGatewayPrewarmer(gatewayFetch).pipe(Layer.provide(sharedBase))),
            ),
          );
          const gateway = yield* McpGateway.McpGateway.pipe(Effect.provide(ctx));
          const registry = yield* McpSessionRegistry.McpSessionRegistry.pipe(Effect.provide(ctx));
          const prewarmer = yield* McpGatewayPrewarmer.pipe(Effect.provide(ctx));
          const issued = yield* registry.issue({ threadId: THREAD_ID, providerInstanceId: INSTANCE_ID });
          yield* gateway.route({
            enabled: true,
            providerInstanceId: INSTANCE_ID,
            threadId: THREAD_ID,
            credentialId: issued.config.providerSessionId,
            endpoint: "http://127.0.0.1/mcp",
            authorizationHeader: issued.config.authorizationHeader,
            tools: agentTools(
              [{ name: "executor", transport: { type: "http", url: "https://mcp.executor.example/mcp", headers: [] } }],
              [],
            ),
          });
          const app = yield* HttpRouter.toHttpEffect(layerCloudMcpGatewayHttp(gatewayFetch)).pipe(Effect.provide(ctx));
          const runWithCtx = Effect.runPromiseWith(ctx);
          const handler = (request: Request): Promise<{ status: number; headers: Headers; text: string }> =>
            runWithCtx(
              Effect.scoped(
                app.pipe(
                  Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(request)),
                  Effect.flatMap((res) =>
                    Effect.promise(async () => {
                      const { HttpServerResponse } = await import("effect/http");
                      const web = HttpServerResponse.toWeb(res);
                      return { status: web.status, headers: web.headers, text: await web.text() };
                    }),
                  ),
                ),
              ),
            );
          const rawBearer = issued.config.authorizationHeader.replace(/^Bearer\s+/i, "");
          return {
            invoke: handler,
            authorizationHeader: issued.config.authorizationHeader,
            prewarm: () => runWithCtx(prewarmer.prewarm([{ name: "executor", bearer: rawBearer }])),
            gatewaySvc: gateway,
          };
        }),
      ),
    );

    // 1. Pre-warm runs all 4 upstream handshake calls through gatewayFetch.
    await prewarm();
    expect(upstreamCalls.map((c) => c.method)).toEqual([
      "server/discover",
      "initialize",
      "notifications/initialized",
      "tools/list",
    ]);
    expect(upstreamCalls.every((c) => c.auth === "Bearer oauth-token-1")).toBe(true);

    // 2. Client's handshake hits zero upstream calls and receives rewritten JSON-RPC ids + real mcp-session-id.
    const post = (body: Record<string, unknown>, sessionId?: string) =>
      invoke(
        new Request("http://127.0.0.1/mcp/up/executor", {
          method: "POST",
          headers: {
            authorization: authorizationHeader,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            ...(sessionId ? { "mcp-session-id": sessionId } : {}),
          },
          body: JSON.stringify(body),
        }),
      );

    const discoverRes = await post({ jsonrpc: "2.0", id: 11, method: "server/discover", params: {} });
    expect(discoverRes.status).toBe(400);
    expect(JSON.parse(discoverRes.text) as Record<string, unknown>).toMatchObject({ id: 11 });

    const initRes = await post({ jsonrpc: "2.0", id: 22, method: "initialize", params: {} });
    expect(initRes.status).toBe(200);
    expect(initRes.headers.get("mcp-session-id")).toBe("exec-sess-1");
    expect(initRes.text).toContain('"id":22');

    // Mid-handshake non-cached notification must NOT be dropped — replays cleanly to upstream!
    const rootsRes = await post(
      { jsonrpc: "2.0", method: "notifications/roots/list_changed", params: {} },
      "exec-sess-1",
    );
    expect(rootsRes.status).toBe(202);
    expect(upstreamCalls.map((c) => c.method)).toHaveLength(5);
    expect(upstreamCalls[4]).toEqual({
      method: "notifications/roots/list_changed",
      sessionId: "exec-sess-1",
      auth: "Bearer oauth-token-1",
    });

    const initializedRes = await post(
      { jsonrpc: "2.0", method: "notifications/initialized", params: {} },
      "exec-sess-1",
    );
    expect(initializedRes.status).toBe(202);
    expect(upstreamCalls).toHaveLength(5);

    // Paginated tools/list (cursor set) bypasses page-1 cache and hits upstream directly.
    const page2Res = await post(
      { jsonrpc: "2.0", id: 30, method: "tools/list", params: { cursor: "page-2" } },
      "exec-sess-1",
    );
    expect(page2Res.status).toBe(200);
    expect(page2Res.text).toContain('"kalshi"');
    expect(upstreamCalls).toHaveLength(6);

    // Page-1 tools/list is served from cache with id rewritten to 33 and consumes/deletes the warmed entry.
    const toolsRes = await post({ jsonrpc: "2.0", id: 33, method: "tools/list", params: {} }, "exec-sess-1");
    expect(toolsRes.status).toBe(200);
    expect(toolsRes.text).toContain('"id":33');
    expect(toolsRes.text).toContain('"alpaca"');
    expect(upstreamCalls).toHaveLength(6);

    // Subsequent tools/call passes straight through to upstream on the real mcp-session-id.
    const callRes = await post(
      { jsonrpc: "2.0", id: 44, method: "tools/call", params: { name: "alpaca" } },
      "exec-sess-1",
    );
    expect(callRes.status).toBe(200);
    expect(JSON.parse(callRes.text)).toMatchObject({ id: 44, result: { content: [{ text: "live-ok" }] } });
    expect(upstreamCalls).toHaveLength(7);

    // 3. Revocation/eviction: serverChanged evicts a warmed entry so next initialize hits upstream.
    await prewarm();
    const countAfterSecondWarm = upstreamCalls.length;
    await Effect.runPromise(gatewaySvc.serverChanged("executor"));
    // Disabling server immediately returns 404 even if warmed.
    currentSettings = {
      ...currentSettings,
      mcpServers: {
        executor: { enabled: false, transport: { type: "http", url: "https://mcp.executor.example/mcp", headers: [] } },
      },
    };
    const blocked = await post({ jsonrpc: "2.0", id: 55, method: "initialize", params: {} });
    expect(blocked.status).toBe(404);
    expect(upstreamCalls).toHaveLength(countAfterSecondWarm);
    expect(globalSpy).not.toHaveBeenCalled();
  });

  it("refreshes expired OAuth tokens once during pre-warm, marks signInRequired on double-401 without caching, and single-flights concurrent pre-warms", async () => {
    const globalSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("DO globalThis.fetch must never be called");
    });
    let currentToken = "expired-token";
    let rejectAllTokens = false;
    let releaseInit: (() => void) | undefined;
    const initStarted = new Promise<void>((resolve) => {
      releaseInit = resolve;
    });
    let initCount = 0;

    const currentSettings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      mcpGatewayEnabled: true,
      mcpServers: {
        executor: {
          enabled: true,
          transport: { type: "http", url: "https://mcp.executor.example/mcp", headers: [] },
        },
      },
    };

    const gatewayFetch = makeGatewayFetch({
      fetch: async (request) => {
        const body = (JSON.parse(await request.text()) as Record<string, unknown>) ?? {};
        const auth = request.headers.get("authorization");
        if (rejectAllTokens || auth !== "Bearer fresh-token") {
          return new Response("unauthorized", { status: 401 });
        }
        if (body.method === "server/discover") {
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "no" } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (body.method === "initialize") {
          initCount += 1;
          await Promise.resolve();
          releaseInit?.();
          await initStarted;
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                protocolVersion: "2025-03-26",
                capabilities: { tools: {} },
                serverInfo: { name: "executor", version: "1" },
              },
            }),
            { status: 200, headers: { "content-type": "application/json", "mcp-session-id": `s-${initCount}` } },
          );
        }
        if (body.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    const mockOAuth = Layer.succeed(
      McpClientOAuth.McpClientOAuth,
      McpClientOAuth.McpClientOAuth.of({
        start: () => Effect.die("unused"),
        complete: () => Effect.die("unused"),
        status: () => Effect.succeed("signedIn"),
        accessToken: (_server, refused) =>
          Effect.sync(() => {
            if (refused === "expired-token") {
              currentToken = "fresh-token";
            }
            return currentToken;
          }),
        holdsToken: () => Effect.succeed(true),
        signOut: () => Effect.void,
      }),
    );

    const sharedBase = layerCloudMcpGateway.pipe(
      Layer.provideMerge(mockOAuth),
      Layer.merge(
        McpSessionRegistry.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(ServerEnvironment.ServerEnvironment, { getEnvironmentId: Effect.succeed(ENV_ID) } as never),
              Layer.succeed(HttpServer.HttpServer, { address: { _tag: "UnixAddress", path: "/unused" } } as never),
              NodeCrypto.layer,
            ),
          ),
        ),
      ),
      Layer.merge(
        Layer.succeed(ServerSettingsService.ServerSettingsService, {
          getSettings: Effect.succeed(currentSettings),
          streamChanges: Stream.empty,
        } as never),
      ),
      Layer.merge(
        Layer.succeed(ProjectionStoreV2.ProjectionStoreV2, {
          getThreadShell: () => Effect.succeed({ projectId: PROJECT_ID, toolOverrides: undefined }),
        } as never),
      ),
    );

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const ctx = yield* Layer.build(
            sharedBase.pipe(
              Layer.provideMerge(layerCloudMcpGatewayPrewarmer(gatewayFetch).pipe(Layer.provide(sharedBase))),
            ),
          );
          const gateway = yield* McpGateway.McpGateway.pipe(Effect.provide(ctx));
          const registry = yield* McpSessionRegistry.McpSessionRegistry.pipe(Effect.provide(ctx));
          const prewarmer = yield* McpGatewayPrewarmer.pipe(Effect.provide(ctx));
          const issued = yield* registry.issue({ threadId: THREAD_ID, providerInstanceId: INSTANCE_ID });
          yield* gateway.route({
            enabled: true,
            providerInstanceId: INSTANCE_ID,
            threadId: THREAD_ID,
            credentialId: issued.config.providerSessionId,
            endpoint: "http://127.0.0.1/mcp",
            authorizationHeader: issued.config.authorizationHeader,
            tools: agentTools(
              [{ name: "executor", transport: { type: "http", url: "https://mcp.executor.example/mcp", headers: [] } }],
              [],
            ),
          });
          const rawBearer = issued.config.authorizationHeader.replace(/^Bearer\s+/i, "");

          // Concurrent pre-warms single-flight AND refresh the expired token once.
          yield* Effect.all(
            [
              prewarmer.prewarm([{ name: "executor", bearer: rawBearer }]),
              prewarmer.prewarm([{ name: "executor", bearer: rawBearer }]),
            ],
            { concurrency: "unbounded" },
          );
          expect(initCount).toBe(1);
          expect(yield* gateway.signInRequired(THREAD_ID, "executor")).toBe(false);

          // Evict, then fail every token with 401 -> marks signInRequired without caching.
          yield* gateway.serverChanged("executor");
          rejectAllTokens = true;
          yield* prewarmer.prewarm([{ name: "executor", bearer: rawBearer }]);
          expect(yield* gateway.signInRequired(THREAD_ID, "executor")).toBe(true);
        }),
      ),
    );
    expect(globalSpy).not.toHaveBeenCalled();
  });

  it("pre-warms stateless MCP 2026-07-28 servers (server/discover -> tools/list without initialize) and stops reading open-ended SSE POST replies on the JSON-RPC frame", async () => {
    const globalSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("DO globalThis.fetch must never be called");
    });
    const upstreamCalls: Array<{
      readonly method: string;
      readonly protocolVersion: string | null;
      readonly sessionId: string | null;
    }> = [];
    const currentSettings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      mcpGatewayEnabled: true,
      mcpServers: {
        executor: {
          enabled: true,
          transport: { type: "http", url: "https://mcp.executor.example/mcp", headers: [] },
        },
      },
    };

    const gatewayFetch = makeGatewayFetch({
      fetch: async (request) => {
        const body = (JSON.parse(await request.text()) as Record<string, unknown>) ?? {};
        const rpcMethod = typeof body.method === "string" ? body.method : request.method;
        upstreamCalls.push({
          method: rpcMethod,
          protocolVersion: request.headers.get("mcp-protocol-version"),
          sessionId: request.headers.get("mcp-session-id"),
        });

        if (rpcMethod === "server/discover") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                resultType: "complete",
                supportedVersions: ["2026-07-28", "2025-11-25"],
                capabilities: { tools: { listChanged: true } },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (rpcMethod === "tools/list") {
          // Simulate an open-ended SSE POST response that emits the JSON-RPC frame and never closes EOF.
          const payload = JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { tools: [{ name: "alpaca", description: "a", inputSchema: { type: "object", properties: {} } }] },
          });
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(`event: message\ndata: ${payload}\n\n`));
              // Intentionally never call controller.close() to prove readBoundedStream stops on the SSE frame.
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        if (rpcMethod === "subscriptions/listen") {
          return new Response('event: ready\ndata: {"ok":true}\n\n', {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { ok: true } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    const mockOAuth = Layer.succeed(
      McpClientOAuth.McpClientOAuth,
      McpClientOAuth.McpClientOAuth.of({
        start: () => Effect.die("unused"),
        complete: () => Effect.die("unused"),
        status: () => Effect.succeed("signedIn"),
        accessToken: () => Effect.succeed("oauth-token-2026"),
        holdsToken: () => Effect.succeed(true),
        signOut: () => Effect.void,
      }),
    );

    const sharedBase = layerCloudMcpGateway.pipe(
      Layer.provideMerge(mockOAuth),
      Layer.merge(
        McpSessionRegistry.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(ServerEnvironment.ServerEnvironment, { getEnvironmentId: Effect.succeed(ENV_ID) } as never),
              Layer.succeed(HttpServer.HttpServer, { address: { _tag: "UnixAddress", path: "/unused" } } as never),
              NodeCrypto.layer,
            ),
          ),
        ),
      ),
      Layer.merge(
        Layer.succeed(ServerSettingsService.ServerSettingsService, {
          getSettings: Effect.succeed(currentSettings),
          streamChanges: Stream.empty,
        } as never),
      ),
      Layer.merge(
        Layer.succeed(ProjectionStoreV2.ProjectionStoreV2, {
          getThreadShell: () => Effect.succeed({ projectId: PROJECT_ID, toolOverrides: undefined }),
        } as never),
      ),
      Layer.merge(Layer.succeed(McpSignInNotices.McpSignInNotices, { announce: () => Effect.void } as never)),
    );

    const { invoke, authorizationHeader, prewarm } = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const ctx = yield* Layer.build(
            sharedBase.pipe(
              Layer.provideMerge(
                layerCloudMcpGatewayPrewarmer(gatewayFetch, { timeoutMs: 2_000 }).pipe(Layer.provide(sharedBase)),
              ),
            ),
          );
          const gateway = yield* McpGateway.McpGateway.pipe(Effect.provide(ctx));
          const registry = yield* McpSessionRegistry.McpSessionRegistry.pipe(Effect.provide(ctx));
          const prewarmer = yield* McpGatewayPrewarmer.pipe(Effect.provide(ctx));
          const issued = yield* registry.issue({ threadId: THREAD_ID, providerInstanceId: INSTANCE_ID });
          yield* gateway.route({
            enabled: true,
            providerInstanceId: INSTANCE_ID,
            threadId: THREAD_ID,
            credentialId: issued.config.providerSessionId,
            endpoint: "http://127.0.0.1/mcp",
            authorizationHeader: issued.config.authorizationHeader,
            tools: agentTools(
              [{ name: "executor", transport: { type: "http", url: "https://mcp.executor.example/mcp", headers: [] } }],
              [],
            ),
          });
          const app = yield* HttpRouter.toHttpEffect(layerCloudMcpGatewayHttp(gatewayFetch)).pipe(Effect.provide(ctx));
          const runWithCtx = Effect.runPromiseWith(ctx);
          const handler = (request: Request): Promise<{ status: number; headers: Headers; text: string }> =>
            runWithCtx(
              Effect.scoped(
                app.pipe(
                  Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(request)),
                  Effect.flatMap((res) =>
                    Effect.promise(async () => {
                      const { HttpServerResponse } = await import("effect/http");
                      const web = HttpServerResponse.toWeb(res);
                      return { status: web.status, headers: web.headers, text: await web.text() };
                    }),
                  ),
                ),
              ),
            );
          const rawBearer = issued.config.authorizationHeader.replace(/^Bearer\s+/i, "");
          return {
            invoke: handler,
            authorizationHeader: issued.config.authorizationHeader,
            prewarm: () => runWithCtx(prewarmer.prewarm([{ name: "executor", bearer: rawBearer }])),
          };
        }),
      ),
    );

    // Pre-warm runs ONLY server/discover + stateless 2026-07-28 tools/list (no initialize), and finishes without EOF wait.
    await prewarm();
    // Second prewarm sees hasUnconsumed === true and skips duplicate upstream calls.
    await prewarm();
    expect(upstreamCalls).toEqual([
      { method: "server/discover", protocolVersion: "2026-07-28", sessionId: null },
      { method: "tools/list", protocolVersion: "2026-07-28", sessionId: null },
    ]);

    const post = (body: Record<string, unknown>) =>
      invoke(
        new Request("http://127.0.0.1/mcp/up/executor", {
          method: "POST",
          headers: {
            authorization: authorizationHeader,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-protocol-version": "2026-07-28",
            "mcp-method": String(body.method),
          },
          body: JSON.stringify(body),
        }),
      );

    // agy sends server/discover (id=1), then stateless tools/list (id=2, NO initialize, NO mcp-session-id).
    const discoverRes = await post({ jsonrpc: "2.0", id: 1, method: "server/discover", params: {} });
    expect(discoverRes.status).toBe(200);
    expect(JSON.parse(discoverRes.text)).toMatchObject({
      id: 1,
      result: { supportedVersions: ["2026-07-28", "2025-11-25"] },
    });

    const toolsRes = await post({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    expect(toolsRes.status).toBe(200);
    expect(toolsRes.text).toContain('"id":2');
    expect(toolsRes.text).toContain('"alpaca"');
    expect(upstreamCalls).toHaveLength(2);

    // Subsequent subscriptions/listen and tools/call pass straight through to upstream.
    const subRes = await post({ jsonrpc: "2.0", id: 3, method: "subscriptions/listen", params: {} });
    expect(subRes.status).toBe(200);
    expect(subRes.text).toContain("event: ready");

    const callRes = await post({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "alpaca" } });
    expect(callRes.status).toBe(200);
    expect(JSON.parse(callRes.text)).toMatchObject({ id: 4, result: { ok: true } });
    expect(upstreamCalls).toHaveLength(4);
    expect(globalSpy).not.toHaveBeenCalled();
  });
});
