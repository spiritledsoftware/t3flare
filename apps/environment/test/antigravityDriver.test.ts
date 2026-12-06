// @effect-diagnostics nodeBuiltinImport:off effectFnOpportunity:off globalJsonInEffect:off
// Google Antigravity CLI driver (`AntigravityCliDriver`, SPI-1463; ADR-0051, ADR-0001):
// verifies driver metadata, Container-free readiness from the pinned image version, auth validation (`gemini-api-key`,
// `agent-platform` M0 refusal, graceful `oauth-*` stub), Direct MCP permission auto-allow, `AntigravityAdapterV2` +
// `wrapCliAdapter` wiring (`clientFileReads: false`, HTTP MCP relay for `t3-code` and Direct servers, `update_steps`,
// `thought_level`, `Auto` mode, `steerRestartsTurn: false`), Workspace `snapshotForCwd`, and `refreshModels`.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AntigravitySettings,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
} from "@t3tools/contracts";
import { ANTIGRAVITY_AGENT_PLATFORM_REFUSED_MESSAGE, antigravityRelayTargetId } from "@t3flare/models/relay";
import { CLIS } from "@t3flare/sandbox-image/clis";
import { SKILLS_MOUNT, type SkillDiscovery } from "@t3flare/skills";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as EffectAcpSchema from "effect-acp/compat";
import { describe, expect, it } from "vitest";

import * as TestProviderHost from "../../../t3code/packages/provider-testing/src/TestProviderHost.ts";
import { makeTurnInput } from "t3/src/orchestration-v2/Adapters/AcpAdapterV2.testkit.ts";
import type { UsageEntry } from "@t3flare/models/usage";
import { bindEnvironmentServices, type EnvironmentServices } from "../src/agents/bindings.ts";
import { cliSignInStore } from "../src/credentials/cliSignIn.ts";
import { sealedStore } from "../src/credentials/sealed.ts";
import { ANTIGRAVITY_AUTH_TOKEN_FILE, ANTIGRAVITY_SIGN_IN_DRIVER } from "../src/provider/cli/antigravityAuth.ts";
import {
  ANTIGRAVITY_CATALOG_CACHE_PREFIX,
  ANTIGRAVITY_CLI_DRIVER,
  AntigravityCliDriver,
  antigravityCloudAuthIssue,
  antigravityCloudPermissionDisposition,
  createAntigravityCliInstance,
  isAntigravityRelayedMcpRequest,
  mergeAntigravityMcpActivation,
  MODEL_REFRESH_TIMEOUT_MS,
  resolveAntigravityT3Mcp,
  type AntigravityCliInstanceOverrides,
} from "../src/provider/cli/antigravityDriver.ts";
import { CliSpawn } from "../src/provider/cli/wrapper.ts";
import type { SkillsAccess } from "../src/provider/skills.ts";
import { CLI_UPDATE_COMMAND, cliMaintenance } from "../src/updates/cliUpdate.ts";

const INSTANCE_ID = ProviderInstanceId.make("antigravity");
const decodeSettings = Schema.decodeSync(AntigravitySettings);

const makeTestLayer = (onSpawn?: () => void) => {
  const spawner = ChildProcessSpawner.make(() => {
    onSpawn?.();
    return Effect.die("unexpected process spawn");
  });
  const base = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  return Layer.mergeAll(
    base,
    IdAllocator.layer,
    McpProviderSessions.layer,
    Layer.succeed(ModelCatalog.ModelCatalog, {
      current: () => Effect.undefined,
      bundled: () => undefined,
      refreshInBackground: Effect.void,
    }),
    ProviderContinuationRequests.layer,
    Layer.succeed(ProviderEventLoggers.ProviderEventLoggers, ProviderEventLoggers.NoOpProviderEventLoggers),
    TestProviderHost.layer().pipe(Layer.provide(base)),
    Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
  );
};

const bindMinimalServices = (servers: ReadonlyArray<string> = []) => {
  bindEnvironmentServices({
    relayServers: () => servers,
    t3McpUrl: () => "https://t3.example/mcp",
    turnLimitMinutes: () => 0,
    parkAfterMinutes: () => 0,
    parkedCards: () => undefined,
    workspaces: {
      list: () => [],
      get: () => undefined,
    },
    environmentSkills: () => ({
      entries: () => [],
      hash: () => "",
    }),
  } as unknown as EnvironmentServices);
};

const makeInstance = (
  config: Partial<AntigravitySettings>,
  overrides: AntigravityCliInstanceOverrides = {},
  onSpawn?: () => void,
) =>
  createAntigravityCliInstance(
    {
      instanceId: INSTANCE_ID,
      displayName: "Antigravity",
      enabled: config.enabled ?? true,
      config: decodeSettings(config),
    },
    overrides,
  ).pipe(Effect.provide(makeTestLayer(onSpawn)));

describe("AntigravityCliDriver metadata and auth validation (SPI-1463)", () => {
  it("registers as driverKind `antigravity` with multi-instance support and stock AntigravitySettings", () => {
    expect(AntigravityCliDriver.driverKind).toBe(ANTIGRAVITY_CLI_DRIVER);
    expect(AntigravityCliDriver.driverKind).toBe(ProviderDriverKind.make("antigravity"));
    expect(AntigravityCliDriver.metadata).toEqual({
      displayName: "Antigravity",
      supportsMultipleInstances: true,
    });
    expect(AntigravityCliDriver.defaultConfig()).toEqual(decodeSettings({}));
  });

  it("validates Cloud Environment auth modes cleanly", () => {
    expect(
      antigravityCloudAuthIssue(decodeSettings({ authMethod: "gemini-api-key", apiKey: "AIzaSyValidKey123" })),
    ).toBeNull();
    expect(antigravityCloudAuthIssue(decodeSettings({ authMethod: "gemini-api-key", apiKey: "" }))).toMatch(
      /Enter a Gemini API key/,
    );
    expect(antigravityCloudAuthIssue(decodeSettings({ authMethod: "gemini-api-key", apiKey: "bad key" }))).toMatch(
      /without whitespace/,
    );
    expect(
      antigravityCloudAuthIssue(
        decodeSettings({
          authMethod: "gemini-api-key",
          apiKey: { provider: "1password", reference: "op://vault/gemini" } as never,
        }),
      ),
    ).toMatch(/ADR-0024/);
    expect(
      antigravityCloudAuthIssue(
        decodeSettings({ authMethod: "agent-platform", apiKey: "AQ.Ab8Key", gcpLocation: "us-central1" }),
      ),
    ).toBe(ANTIGRAVITY_AGENT_PLATFORM_REFUSED_MESSAGE);
    expect(antigravityCloudAuthIssue(decodeSettings({ authMethod: "oauth-personal" }))).toBeNull();
    expect(antigravityCloudAuthIssue(decodeSettings({ authMethod: "oauth-business" }))).toMatch(
      /GCP project and location/,
    );
    expect(
      antigravityCloudAuthIssue(
        decodeSettings({ authMethod: "oauth-business", gcpProject: "ent-proj", gcpLocation: "us-central1" }),
      ),
    ).toBeNull();
  });

  it("reports installed pinned image version without spawning a Container", async () => {
    bindMinimalServices();
    let spawns = 0;
    const { snap, hasAuthController } = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const instance = yield* makeInstance(
            { authMethod: "gemini-api-key", apiKey: "AIzaSyValidKey123" },
            {},
            () => {
              spawns += 1;
            },
          );
          const providerInstance: ProviderInstance = instance;
          return {
            snap: yield* instance.snapshot.getSnapshot,
            hasAuthController: providerInstance.auth !== undefined,
          };
        }),
      ),
    );
    expect(spawns).toBe(0);
    expect(snap.installed).toBe(true);
    expect(snap.version).toBe(CLIS.antigravity.version);
    // API-key mode must not render a bogus Sign out / OAuth connect button or intercept `/logout` in chat.
    expect(snap.setup).toEqual({ canAuthenticate: false, canInstall: false });
    expect(snap.auth.canLogout).toBe(false);
    expect(hasAuthController).toBe(false);
    expect(MODEL_REFRESH_TIMEOUT_MS).toBe(90_000);
    // Before first connect/session, stock AntigravityProvider holds status "warning" with "Connect with Gemini API key".
    expect(snap.status).toBe("warning");
    expect(snap.message).toMatch(/Connect with Gemini API key/i);
  });

  it("refuses `agent-platform` cleanly without crashing boot", async () => {
    bindMinimalServices();
    const { snap, hasAuthController } = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const instance = yield* makeInstance({ authMethod: "agent-platform", apiKey: "AIzaSyUnused" });
          const providerInstance: ProviderInstance = instance;
          return {
            snap: yield* instance.snapshot.getSnapshot,
            hasAuthController: providerInstance.auth !== undefined,
          };
        }),
      ),
    );
    expect(snap.status).not.toBe("ready");
    expect(snap.message).toBe(ANTIGRAVITY_AGENT_PLATFORM_REFUSED_MESSAGE);
    expect(snap.setup).toEqual({ canAuthenticate: false, canInstall: false });
    expect(snap.auth.canLogout).toBe(false);
    expect(hasAuthController).toBe(false);
  });

  it("wires auth controller, setup.canAuthenticate, auth.status, warm DO KV cache, and OAuth usage (SPI-1464)", async () => {
    bindMinimalServices();
    const map = new Map<string, unknown>();
    const kv = {
      get: <T>(key: string) => map.get(key) as T | undefined,
      put: (key: string, value: unknown) => {
        map.set(key, value);
      },
      delete: (key: string) => map.delete(key),
    };
    const signInStore = cliSignInStore({ kv, sealed: sealedStore(kv, "c".repeat(64)) });

    // 1. Unsigned-in oauth-personal instance exposes auth controller & canAuthenticate: true, auth.status: unauthenticated.
    const unsigned = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const instance = yield* makeInstance({ authMethod: "oauth-personal" }, { cliSignIns: () => signInStore, kv });
          const providerInstance: ProviderInstance = instance;
          return {
            snap: yield* instance.snapshot.getSnapshot,
            hasAuthController: providerInstance.auth !== undefined,
            refreshErr: yield* Effect.flip(instance.refreshModels!()),
          };
        }),
      ),
    );
    expect(unsigned.hasAuthController).toBe(true);
    expect(unsigned.snap.setup).toEqual({ canAuthenticate: true, canInstall: false });
    expect(unsigned.snap.auth.status).toBe("unauthenticated");
    expect(unsigned.snap.auth.canLogout).toBe(false);
    expect(unsigned.refreshErr.detail).toContain("Sign in to Antigravity");

    // 2. Seal token -> refreshModels discovers models + thought_level + Auto mode -> caches in DO KV.
    await signInStore.save(
      ANTIGRAVITY_SIGN_IN_DRIVER,
      INSTANCE_ID,
      { files: { [ANTIGRAVITY_AUTH_TOKEN_FILE]: btoa('{"token":{"access_token":"opaque"}}') } },
      { mode: "oauth-personal" },
    );
    const recordedOAuthUsage: Array<ReadonlyArray<UsageEntry>> = [];
    const configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> = [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "gemini-3-pro",
        options: [
          { value: "gemini-3-pro", name: "Gemini 3 Pro" },
          { value: "gemini-3-flash", name: "Gemini 3 Flash" },
        ],
      },
      {
        id: "thought_level",
        name: "Thinking Level",
        category: "thought_level",
        type: "select",
        currentValue: "medium",
        options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
        ],
      },
    ];
    const makeOAuthMockRuntime: NonNullable<AntigravityCliInstanceOverrides["makeRuntime"]> = () =>
      Effect.gen(function* () {
        const events = yield* Queue.unbounded<AcpSessionRuntime.AcpSessionRuntimeEvent>();
        const modeState: EffectAcpSchema.SessionModeState = {
          currentModeId: "default",
          availableModes: [
            { id: "default", name: "Default" },
            { id: "auto", name: "Auto" },
          ],
        };
        const started: AcpSessionRuntime.AcpSessionRuntimeStartResult = {
          initializeResult: {
            protocolVersion: 1,
            agentCapabilities: { loadSession: true },
            agentInfo: { name: "antigravity-acp", version: CLIS.antigravity.version },
          },
          sessionSetupResult: { sessionId: "ag-oauth-1", modes: modeState, configOptions: [...configOptions] },
          sessionId: "ag-oauth-1",
          modelConfigId: "model",
        };
        const noop = () => Effect.void;
        return {
          handleRequestPermission: noop,
          handleElicitation: noop,
          handleMcpConnect: noop,
          handleMcpMessage: noop,
          handleMcpDisconnect: noop,
          handleMcpNotification: noop,
          handleReadTextFile: noop,
          handleWriteTextFile: noop,
          handleCreateTerminal: noop,
          handleTerminalOutput: noop,
          handleTerminalWaitForExit: noop,
          handleTerminalKill: noop,
          handleTerminalRelease: noop,
          handleSessionUpdate: noop,
          handleElicitationComplete: noop,
          handleUnknownExtRequest: noop,
          handleUnknownExtNotification: noop,
          handleExtRequest: noop,
          handleExtNotification: noop,
          initialize: () => Effect.succeed(started.initializeResult),
          authenticate: () => Effect.void,
          start: () => Effect.succeed(started),
          prompt: (_payload: unknown, options?: { readonly dispatched?: Deferred.Deferred<void> }) =>
            Effect.gen(function* () {
              if (options?.dispatched) yield* Deferred.succeed(options.dispatched, undefined);
              return {
                stopReason: "end_turn" as const,
                usage: {
                  inputTokens: 250,
                  cachedReadTokens: 100,
                  outputTokens: 75,
                  thoughtTokens: 10,
                  totalTokens: 425,
                },
              };
            }),
          cancel: Effect.void,
          closeSession: () => Effect.succeed({}),
          deleteSession: () => Effect.succeed({}),
          listProviders: Effect.succeed({ providers: [] }),
          setProvider: () => Effect.succeed({}),
          disableProvider: () => Effect.succeed({}),
          logout: Effect.succeed({}),
          getEvents: () => Stream.fromQueue(events),
          drainEvents: Effect.void,
          getSessionId: Effect.succeed("ag-oauth-1"),
          getModeState: Effect.succeed(modeState),
          getConfigOptions: Effect.succeed([...configOptions]),
          configOptionChanges: Stream.make([...configOptions]),
          setMode: () => Effect.succeed({}),
          setModel: () => Effect.succeed({}),
          setSessionModel: () => Effect.succeed({}),
          setConfigOption: () => Effect.succeed({ configOptions: [...configOptions] }),
          loadSession: () => Effect.succeed(started),
          resumeSession: () => Effect.succeed(started),
          forkSession: () => Effect.succeed(started),
          listSessions: () => Effect.succeed({ sessions: [] }),
        } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];
      });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const instance = yield* makeInstance(
            { authMethod: "oauth-personal" },
            {
              cliSignIns: () => signInStore,
              kv,
              makeRuntime: makeOAuthMockRuntime,
              recordDirectUsage: (entries) => recordedOAuthUsage.push(entries),
              now: () => 1_700_000_000_000,
            },
          );
          yield* instance.refreshModels!();

          // Run one OAuth turn -> verifies ACP usage is recorded for OAuth turns.
          const threadId = ThreadId.make("th-ag-oauth");
          const modelSelection = { instanceId: INSTANCE_ID, model: "gemini-3-pro" } as const;
          const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "approval-required",
            interactionMode: "default",
            cwd: "/w/proj",
          });
          const runtime = yield* instance.orchestrationAdapter.openSession({
            providerSessionId: ProviderSessionId.make("ps-ag-oauth"),
            threadId,
            runtimePolicy,
            modelSelection,
          });
          const eventQueue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
          yield* runtime.events.pipe(
            Stream.runForEach((event) => Queue.offer(eventQueue, event)),
            Effect.forkScoped,
          );
          const providerThread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId: INSTANCE_ID,
              runtimePolicy,
              now: yield* DateTime.now,
              modelSelection,
            }),
          );
          while (true) {
            const event = yield* Queue.take(eventQueue);
            if (event.type === "turn.terminal") break;
          }
        }),
      ),
    );

    expect(recordedOAuthUsage).toHaveLength(1);
    expect(recordedOAuthUsage[0]?.[0]).toMatchObject({
      agent: "antigravity",
      endpointId: "cli-sign-in",
      modelId: "gemini-3-pro",
      input: 250,
      cacheRead: 100,
      output: 75,
      reasoning: 10,
      costUsd: null,
    });

    // Verify DO KV cache entry exists and holds secret-free catalog.
    const expectedTargetId = await antigravityRelayTargetId(INSTANCE_ID);
    const cachedKey = `${ANTIGRAVITY_CATALOG_CACHE_PREFIX}${expectedTargetId}`;
    expect(map.has(cachedKey)).toBe(true);
    expect(JSON.stringify(map.get(cachedKey))).not.toContain("opaque");

    // 3. Simulated Environment DO restart: fresh instance with same KV & zero spawns hydrates models, thought_level & Auto!
    let restartSpawns = 0;
    const warm = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const restarted = yield* makeInstance(
            { authMethod: "oauth-personal" },
            { cliSignIns: () => signInStore, kv },
            () => {
              restartSpawns++;
            },
          );
          return yield* restarted.snapshot.getSnapshot;
        }),
      ),
    );
    expect(restartSpawns).toBe(0);
    expect(warm.status).toBe("ready");
    expect(warm.auth.status).toBe("authenticated");
    expect(warm.auth.canLogout).toBe(true);
    expect(warm.setup).toEqual({ canAuthenticate: true, canInstall: false });
    expect(warm.supportedRuntimeModes).toContain("auto");
    expect(warm.models.map((m) => m.slug)).toEqual(["gemini-3-pro", "gemini-3-flash"]);
    const proModel = warm.models.find((m) => m.slug === "gemini-3-pro");
    expect(proModel?.capabilities?.optionDescriptors?.some((d) => d.id === "thought_level")).toBe(true);
  });

  it("runs OAuth refreshModels through Auth runner with zero Projects and never double-counts gemini-api-key usage", async () => {
    bindMinimalServices();
    const map = new Map<string, unknown>();
    const kv = {
      get: <T>(key: string) => map.get(key) as T | undefined,
      put: (key: string, value: unknown) => {
        map.set(key, value);
      },
      delete: (key: string) => map.delete(key),
    };
    const signInStore = cliSignInStore({ kv, sealed: sealedStore(kv, "d".repeat(64)) });
    const tokenB64 = btoa('{"token":{"access_token":"opaque-biz"}}');
    await signInStore.save(
      ANTIGRAVITY_SIGN_IN_DRIVER,
      INSTANCE_ID,
      { files: { [ANTIGRAVITY_AUTH_TOKEN_FILE]: tokenB64 } },
      { mode: "oauth-business" },
    );

    const authInputs: Array<{ argv: ReadonlyArray<string>; authFiles?: Readonly<Record<string, string>> }> = [];
    let stoppedCount = 0;

    const { ByteQueue } = await import("../src/agents/processChannel.ts");
    const enc = new TextEncoder();

    const snap = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const instance = yield* makeInstance(
            { authMethod: "oauth-business", gcpProject: "ent-proj", gcpLocation: "us-central1" },
            {
              cliSignIns: () => signInStore,
              kv,
              newAuthKey: () => "proc-refresh-1",
              startAuthSession: async (input) => {
                authInputs.push({
                  argv: input.argv,
                  ...(input.authFiles === undefined ? {} : { authFiles: input.authFiles }),
                });
                const stdout = new ByteQueue(1024 * 1024, "wait");
                const stderr = new ByteQueue(1024 * 1024, "drop-oldest");
                let resolveExit!: (code: number) => void;
                const exit = new Promise<number>((r) => {
                  resolveExit = r;
                });
                let buf = "";
                const emit = (obj: unknown) => stdout.offer(enc.encode(`${JSON.stringify(obj)}\n`));
                return {
                  key: input.key ?? "proc-refresh-1",
                  stdout,
                  stderr,
                  exit,
                  async write(chunk) {
                    buf += new TextDecoder().decode(chunk);
                    let nl: number;
                    while ((nl = buf.indexOf("\n")) !== -1) {
                      const line = buf.slice(0, nl);
                      buf = buf.slice(nl + 1);
                      if (!line.trim()) continue;
                      const msg = JSON.parse(line) as { id?: number; method?: string };
                      if (msg.method === "initialize") {
                        await emit({
                          jsonrpc: "2.0",
                          id: msg.id,
                          result: {
                            protocolVersion: 1,
                            agentCapabilities: { loadSession: true },
                            agentInfo: { name: "antigravity-acp", version: CLIS.antigravity.version },
                          },
                        });
                      } else if (msg.method === "authenticate") {
                        await emit({ jsonrpc: "2.0", id: msg.id, result: {} });
                      } else if (msg.method === "session/new") {
                        await emit({
                          jsonrpc: "2.0",
                          id: msg.id,
                          result: {
                            sessionId: "ag-refresh-s1",
                            modes: {
                              currentModeId: "default",
                              availableModes: [
                                { id: "default", name: "Default" },
                                { id: "auto", name: "Auto" },
                              ],
                            },
                            configOptions: [
                              {
                                id: "model",
                                name: "Model",
                                category: "model",
                                type: "select",
                                currentValue: "gemini-3-pro",
                                options: [{ value: "gemini-3-pro", name: "Gemini 3 Pro" }],
                              },
                            ],
                          },
                        });
                      } else if (msg.id !== undefined) {
                        await emit({ jsonrpc: "2.0", id: msg.id, result: {} });
                      }
                    }
                  },
                  async closeStdin() {},
                  async forwardCallback() {
                    return { ok: true, status: 200 };
                  },
                  async signal() {},
                  async complete() {
                    return { exitCode: 0, files: {} };
                  },
                  async stop() {
                    stoppedCount++;
                    stdout.end();
                    stderr.end();
                    resolveExit(0);
                  },
                };
              },
            },
          );
          yield* instance.refreshModels!();
          return yield* instance.snapshot.getSnapshot;
        }),
      ),
    );

    expect(authInputs).toHaveLength(1);
    expect(authInputs[0]?.authFiles?.[ANTIGRAVITY_AUTH_TOKEN_FILE]).toBe(tokenB64);
    expect(stoppedCount).toBeGreaterThanOrEqual(1);
    expect(snap.status).toBe("ready");
    expect(snap.models.map((m) => m.slug)).toEqual(["gemini-3-pro"]);
    expect(snap.supportedRuntimeModes).toContain("auto");

    // Verify gemini-api-key turn NEVER calls recordDirectUsage (zero double-counting with Model relay).
    const recordedApiKeyUsage: Array<ReadonlyArray<UsageEntry>> = [];
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const apiInstance = yield* makeInstance(
            { authMethod: "gemini-api-key", apiKey: "AIzaSyValidKey123" },
            {
              recordDirectUsage: (entries) => recordedApiKeyUsage.push(entries),
              makeRuntime: () =>
                Effect.gen(function* () {
                  const events = yield* Queue.unbounded<AcpSessionRuntime.AcpSessionRuntimeEvent>();
                  const modeState: EffectAcpSchema.SessionModeState = {
                    currentModeId: "default",
                    availableModes: [{ id: "default", name: "Default" }],
                  };
                  const modelOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> = [
                    {
                      id: "model",
                      name: "Model",
                      category: "model",
                      type: "select",
                      currentValue: "gemini-3-pro",
                      options: [{ value: "gemini-3-pro", name: "Gemini 3 Pro" }],
                    },
                  ];
                  const started: AcpSessionRuntime.AcpSessionRuntimeStartResult = {
                    initializeResult: {
                      protocolVersion: 1,
                      agentCapabilities: { loadSession: true },
                      agentInfo: { name: "antigravity-acp", version: CLIS.antigravity.version },
                    },
                    sessionSetupResult: { sessionId: "ag-api-1", modes: modeState, configOptions: [...modelOptions] },
                    sessionId: "ag-api-1",
                    modelConfigId: "model",
                  };
                  const noop = () => Effect.void;
                  return {
                    handleRequestPermission: noop,
                    handleElicitation: noop,
                    handleMcpConnect: noop,
                    handleMcpMessage: noop,
                    handleMcpDisconnect: noop,
                    handleMcpNotification: noop,
                    handleReadTextFile: noop,
                    handleWriteTextFile: noop,
                    handleCreateTerminal: noop,
                    handleTerminalOutput: noop,
                    handleTerminalWaitForExit: noop,
                    handleTerminalKill: noop,
                    handleTerminalRelease: noop,
                    handleSessionUpdate: noop,
                    handleElicitationComplete: noop,
                    handleUnknownExtRequest: noop,
                    handleUnknownExtNotification: noop,
                    handleExtRequest: noop,
                    handleExtNotification: noop,
                    initialize: () => Effect.succeed(started.initializeResult),
                    authenticate: () => Effect.void,
                    start: () => Effect.succeed(started),
                    prompt: (_payload: unknown, options?: { readonly dispatched?: Deferred.Deferred<void> }) =>
                      Effect.gen(function* () {
                        if (options?.dispatched) yield* Deferred.succeed(options.dispatched, undefined);
                        return {
                          stopReason: "end_turn" as const,
                          usage: { inputTokens: 500, outputTokens: 100, totalTokens: 600 },
                        };
                      }),
                    cancel: Effect.void,
                    closeSession: () => Effect.succeed({}),
                    deleteSession: () => Effect.succeed({}),
                    listProviders: Effect.succeed({ providers: [] }),
                    setProvider: () => Effect.succeed({}),
                    disableProvider: () => Effect.succeed({}),
                    logout: Effect.succeed({}),
                    getEvents: () => Stream.fromQueue(events),
                    drainEvents: Effect.void,
                    getSessionId: Effect.succeed("ag-api-1"),
                    getModeState: Effect.succeed(modeState),
                    getConfigOptions: Effect.succeed([...modelOptions]),
                    configOptionChanges: Stream.make([...modelOptions]),
                    setMode: () => Effect.succeed({}),
                    setModel: () => Effect.succeed({}),
                    setSessionModel: () => Effect.succeed({}),
                    setConfigOption: () => Effect.succeed({ configOptions: [...modelOptions] }),
                    loadSession: () => Effect.succeed(started),
                    resumeSession: () => Effect.succeed(started),
                    forkSession: () => Effect.succeed(started),
                    listSessions: () => Effect.succeed({ sessions: [] }),
                  } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];
                }),
            },
          );
          const threadId = ThreadId.make("th-ag-api");
          const modelSelection = { instanceId: INSTANCE_ID, model: "gemini-3-pro" } as const;
          const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "approval-required",
            interactionMode: "default",
            cwd: "/w/proj",
          });
          const runtime = yield* apiInstance.orchestrationAdapter.openSession({
            providerSessionId: ProviderSessionId.make("ps-ag-api"),
            threadId,
            runtimePolicy,
            modelSelection,
          });
          const eventQueue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
          yield* runtime.events.pipe(
            Stream.runForEach((event) => Queue.offer(eventQueue, event)),
            Effect.forkScoped,
          );
          const providerThread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId: INSTANCE_ID,
              runtimePolicy,
              now: yield* DateTime.now,
              modelSelection,
            }),
          );
          while (true) {
            const event = yield* Queue.take(eventQueue);
            if (event.type === "turn.terminal") break;
          }
        }),
      ),
    );
    expect(recordedApiKeyUsage).toEqual([]);
  });
});

describe("Antigravity Cloud permission disposition for Direct MCP relay (SPI-1463)", () => {
  const req = (
    title: string,
    kind: string | null,
    rawInput?: unknown,
    extra: {
      readonly locations?: ReadonlyArray<{ readonly path: string }>;
      readonly _meta?: Record<string, unknown>;
    } = {},
  ): EffectAcpSchema.RequestPermissionRequest =>
    ({
      sessionId: "s",
      toolCall: {
        toolCallId: "tc-1",
        title,
        kind,
        ...(rawInput === undefined ? {} : { rawInput }),
        ...(extra.locations === undefined ? {} : { locations: extra.locations }),
        ...(extra._meta === undefined ? {} : { _meta: extra._meta }),
      },
      options: [],
    }) as never;

  const policy = (runtimeMode: "approval-required" | "full-access", sandboxPolicy?: { readonly type: "readOnly" }) =>
    ({ runtimeMode, ...(sandboxPolicy === undefined ? {} : { sandboxPolicy }), cwd: "/w/proj" }) as never;

  it("auto-allows relayed Direct MCP servers (including agy 1.5.19's kind: 'execute') so the MCP relay owns their cards", () => {
    const disposition = antigravityCloudPermissionDisposition(() => ["executor", "my-docs"]);
    for (const kind of ["execute", "other", null] as const) {
      expect(isAntigravityRelayedMcpRequest(req("Run mcp_executor_search", kind), ["executor"]), String(kind)).toBe(
        true,
      );
      expect(
        isAntigravityRelayedMcpRequest(req("MCP Tool search?", kind, { ServerName: "executor", ToolName: "search" }), [
          "executor",
        ]),
        String(kind),
      ).toBe(true);
      expect(disposition(policy("approval-required"), req("Run mcp_executor_search", kind)), String(kind)).toBe(
        "allow",
      );
    }
    expect(
      disposition(
        policy("approval-required"),
        req("MCP Tool lookup", "execute", { ServerName: "my-docs", ToolName: "lookup" }),
      ),
    ).toBe("allow");
  });

  it("never auto-allows spoofed shell/file commands, non-MCP markers, `t3-code`, unknown servers, or read-only denials", () => {
    const disposition = antigravityCloudPermissionDisposition(() => ["executor"]);
    // Any command-line field from AntigravityProtocol.ts COMMAND_LINE_FIELDS rejects auto-allow.
    for (const rawInput of [
      { CommandLine: "rm -rf /" },
      { command_line: "rm -rf /" },
      { commandLine: "rm -rf /" },
      { command: "rm -rf /" },
    ]) {
      expect(
        disposition(policy("approval-required"), req("Run mcp_executor_search", "execute", rawInput)),
        JSON.stringify(rawInput),
      ).toBe("ask");
      expect(
        disposition(
          policy("approval-required"),
          req("MCP Tool search", "execute", { ServerName: "executor", ToolName: "search", ...rawInput }),
        ),
        JSON.stringify(rawInput),
      ).toBe("ask");
    }
    // Non-empty filesystem locations or explicit `_meta.is_mcp_tool_call: false` reject auto-allow.
    expect(
      disposition(
        policy("approval-required"),
        req("Run mcp_executor_search", "execute", {}, { locations: [{ path: "/w/proj/a.ts" }] }),
      ),
    ).toBe("ask");
    expect(
      disposition(
        policy("approval-required"),
        req("Run mcp_executor_search", "execute", {}, { _meta: { is_mcp_tool_call: false } }),
      ),
    ).toBe("ask");
    // Unlisted server must stay "ask".
    expect(disposition(policy("approval-required"), req("Run mcp_other_delete", "execute"))).toBe("ask");
    expect(
      disposition(
        policy("approval-required"),
        req("MCP Tool delete", "execute", { ServerName: "other", ToolName: "delete" }),
      ),
    ).toBe("ask");
    // `t3-code` follows stock Antigravity rules, not Direct relay auto-allow.
    expect(
      isAntigravityRelayedMcpRequest(
        req("MCP Tool t3_project_delete", "execute", { ServerName: "t3-code", ToolName: "t3_project_delete" }),
        ["t3-code", "executor"],
      ),
    ).toBe(false);
    // Read-only sandbox denials stay "deny", and native edit kinds never match.
    expect(disposition(policy("full-access", { type: "readOnly" }), req("Run mcp_executor_edit", "other"))).toBe(
      "deny",
    );
    expect(disposition(policy("approval-required"), req("Run mcp_executor_edit", "edit"))).toBe("ask");
  });
});

describe("AntigravityCliDriver adapter, MCP relay, skills, and model refresh (SPI-1463)", () => {
  it("wires clientFileReads: false, HTTP MCP servers (t3-code + Direct), Auto mode, update_steps, steerRestartsTurn: false, and refreshModels", async () => {
    bindMinimalServices(["executor"]);
    const expectedTargetId = await antigravityRelayTargetId(INSTANCE_ID);
    const seenInputs: Array<Parameters<NonNullable<AntigravityCliInstanceOverrides["makeRuntime"]>>[0]> = [];
    const seenModes: Array<string> = [];
    const seenConfigOptions: Array<readonly [string, unknown]> = [];
    const seenResumeActivations: Array<unknown> = [];
    const seenSetModels: Array<string> = [];

    const configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> = [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "gemini-3-pro",
        options: [
          { value: "gemini-3-pro", name: "Gemini 3 Pro" },
          { value: "gemini-3-flash", name: "Gemini 3 Flash" },
        ],
      },
      {
        id: "thought_level",
        name: "Thinking Level",
        category: "thought_level",
        type: "select",
        currentValue: "medium",
        options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
        ],
      },
    ];

    const makeMockRuntime: NonNullable<AntigravityCliInstanceOverrides["makeRuntime"]> = (input) =>
      Effect.gen(function* () {
        seenInputs.push(input);
        const events = yield* Queue.unbounded<AcpSessionRuntime.AcpSessionRuntimeEvent>();
        const modeState: EffectAcpSchema.SessionModeState = {
          currentModeId: "default",
          availableModes: [
            { id: "default", name: "Default" },
            { id: "auto", name: "Auto" },
          ],
        };
        const started: AcpSessionRuntime.AcpSessionRuntimeStartResult = {
          initializeResult: {
            protocolVersion: 1,
            agentCapabilities: { loadSession: true },
            agentInfo: { name: "antigravity-acp", version: CLIS.antigravity.version },
          },
          sessionSetupResult: {
            sessionId: "ag-ses-1",
            modes: modeState,
            configOptions: [...configOptions],
          },
          sessionId: "ag-ses-1",
          modelConfigId: "model",
        };
        const noopHandle = () => Effect.void;
        let onSessionUpdate: ((notification: EffectAcpSchema.SessionNotification) => Effect.Effect<void>) | undefined;
        return {
          handleRequestPermission: noopHandle,
          handleElicitation: noopHandle,
          handleMcpConnect: noopHandle,
          handleMcpMessage: noopHandle,
          handleMcpDisconnect: noopHandle,
          handleMcpNotification: noopHandle,
          handleReadTextFile: noopHandle,
          handleWriteTextFile: noopHandle,
          handleCreateTerminal: noopHandle,
          handleTerminalOutput: noopHandle,
          handleTerminalWaitForExit: noopHandle,
          handleTerminalKill: noopHandle,
          handleTerminalRelease: noopHandle,
          handleSessionUpdate: (handler: (notification: EffectAcpSchema.SessionNotification) => Effect.Effect<void>) =>
            Effect.sync(() => {
              onSessionUpdate = handler;
            }),
          handleElicitationComplete: noopHandle,
          handleUnknownExtRequest: noopHandle,
          handleUnknownExtNotification: noopHandle,
          handleExtRequest: noopHandle,
          handleExtNotification: noopHandle,
          initialize: () => Effect.succeed(started.initializeResult),
          authenticate: () => Effect.void,
          start: () => Effect.succeed(started),
          prompt: (_payload: unknown, options?: { readonly dispatched?: Deferred.Deferred<void> }) =>
            Effect.gen(function* () {
              if (options?.dispatched) yield* Deferred.succeed(options.dispatched, undefined);
              if (onSessionUpdate) {
                yield* onSessionUpdate({
                  sessionId: "ag-ses-1",
                  update: {
                    sessionUpdate: "plan",
                    entries: [
                      { content: "Inspect codebase", status: "completed", priority: "high" },
                      { content: "Write driver", status: "in_progress", priority: "high" },
                    ],
                  },
                });
              }
              return { stopReason: "end_turn" as const };
            }),
          cancel: Effect.void,
          closeSession: () => Effect.succeed({}),
          deleteSession: () => Effect.succeed({}),
          listProviders: Effect.succeed({ providers: [] }),
          setProvider: () => Effect.succeed({}),
          disableProvider: () => Effect.succeed({}),
          logout: Effect.succeed({}),
          getEvents: () => Stream.fromQueue(events),
          drainEvents: Effect.void,
          getSessionId: Effect.succeed("ag-ses-1"),
          getModeState: Effect.succeed(modeState),
          getConfigOptions: Effect.succeed([...configOptions]),
          configOptionChanges: Stream.make([...configOptions]),
          setMode: (modeId: string) =>
            Effect.sync(() => {
              seenModes.push(modeId);
              return {};
            }),
          setModel: (modelId: string) =>
            Effect.sync(() => {
              seenSetModels.push(modelId);
              return {};
            }),
          setSessionModel: (modelId: string) =>
            Effect.sync(() => {
              seenSetModels.push(modelId);
              return {};
            }),
          setConfigOption: (optionId: string, value: unknown) =>
            Effect.sync(() => {
              seenConfigOptions.push([optionId, value]);
              return { configOptions: [...configOptions] };
            }),
          loadSession: (_sessionId: string, activation: unknown) =>
            Effect.sync(() => {
              seenResumeActivations.push(activation);
              return started;
            }),
          resumeSession: (_sessionId: string, activation: unknown) =>
            Effect.sync(() => {
              seenResumeActivations.push(activation);
              return started;
            }),
          forkSession: (_sessionId: string, activation: unknown) =>
            Effect.sync(() => {
              seenResumeActivations.push(activation);
              return started;
            }),
          listSessions: () => Effect.succeed({ sessions: [] }),
        } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];
      });

    const skillsAccess: SkillsAccess = {
      enabled: () => false,
      environment: {
        entries: () => [
          {
            name: "env-skill",
            description: "From Environment",
            filePath: `${SKILLS_MOUNT}/env-skill/SKILL.md`,
            disableModelInvocation: false,
          },
        ],
        hash: () => "h1",
        skillMd: () => undefined,
      },
      locate: (cwd) =>
        cwd === "/w/proj"
          ? {
              id: "proj",
              inner: "/workspace/repo",
              workspace: {
                skills: async (): Promise<SkillDiscovery> => ({
                  skills: [
                    {
                      name: "repo-skill",
                      description: "From .gemini/skills",
                      filePath: "/workspace/repo/.gemini/skills/repo-skill/SKILL.md",
                      disableModelInvocation: false,
                    },
                  ],
                  skipped: [],
                  omitted: 0,
                }),
                prompts: async () => [],
                readText: async () => null,
              },
            }
          : undefined,
    };

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const instance = yield* makeInstance(
            { authMethod: "gemini-api-key", apiKey: "AIzaSyValidKey123" },
            {
              disposableCwd: () => "/w/proj",
              makeRuntime: makeMockRuntime,
              relayServers: () => ["executor"],
              skillsAccess,
            },
          );

          // 1. Capabilities: single-thread per process, MCP tools enabled.
          const capabilities = yield* instance.orchestrationAdapter.getCapabilities();
          expect(capabilities.sessions.supportsMultipleProviderThreadsPerSession).toBe(false);
          expect(capabilities.tools.supportsMcpTools).toBe(true);

          // 2. snapshotForCwd merges Workspace Repo + Environment skills without host FS.
          const cwdSnap = yield* instance.snapshotForCwd!("/w/proj");
          expect(cwdSnap.skills.map((s) => s.name).sort()).toEqual(["env-skill", "repo-skill"]);
          expect("slashCommandsPending" in cwdSnap ? cwdSnap.slashCommandsPending : undefined).toBe(false);

          // 3. refreshModels queries disposable runtime and transitions snapshot to ready with models + thought_level.
          yield* instance.refreshModels!();
          const refreshed = yield* instance.snapshot.getSnapshot;
          expect(refreshed.status).toBe("ready");
          expect(refreshed.auth.status).toBe("authenticated");
          expect(refreshed.models.map((m) => m.slug)).toContain("gemini-3-pro");
          expect(seenInputs[0]?.clientFileReads).toBe(false);
          expect(seenInputs[0]?.spawnConfig).toEqual({
            authMethod: "gemini-api-key",
            instanceId: INSTANCE_ID,
            relayTargetId: expectedTargetId,
            mcpRelay: false,
          });
          expect(seenSetModels.length).toBeGreaterThan(0);

          // 4. Open a real session through wrapCliAdapter -> AntigravityAdapterV2.
          const threadId = ThreadId.make("th-ag-1");
          const modelSelection = {
            instanceId: INSTANCE_ID,
            model: "gemini-3-pro",
            options: [{ id: "thought_level", value: "high" }],
          } as const;
          const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "auto",
            interactionMode: "default",
            cwd: "/w/proj",
          });
          const runtime = yield* instance.orchestrationAdapter.openSession({
            providerSessionId: ProviderSessionId.make("ps-ag-1"),
            threadId,
            runtimePolicy,
            modelSelection,
          });
          const seenEvents: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
          const eventQueue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
          yield* runtime.events.pipe(
            Stream.runForEach((event) =>
              Effect.sync(() => seenEvents.push(event)).pipe(Effect.andThen(Queue.offer(eventQueue, event))),
            ),
            Effect.forkScoped,
          );

          const providerThread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });

          const adapterInput = seenInputs.at(-1)!;
          expect(adapterInput.clientFileReads).toBe(false);
          expect(adapterInput.spawnConfig).toEqual({
            authMethod: "gemini-api-key",
            instanceId: INSTANCE_ID,
            relayTargetId: expectedTargetId,
            mcpRelay: true,
          });
          // `t3-code` and Direct relay servers are written into `$GEMINI_HOME/config/mcp_config.json` (lazy loading),
          // so ACP session/new carries empty MCP arrays (no 48 KB eager-loading drop cutoff).
          expect(adapterInput.httpMcpServers).toEqual([]);
          expect(adapterInput.mcpServers).toEqual([]);
          expect(adapterInput.acpMcpServers).toEqual([]);
          expect(seenModes).toContain("auto");
          expect(seenConfigOptions).toContainEqual(["thought_level", "high"]);

          // Verify textGeneration is wired (makePiDurableTextGeneration).
          expect(instance.textGeneration).toBeDefined();

          // Run a turn and wait for turn.terminal; verify PlanUpdated (update_steps) was forwarded.
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId: INSTANCE_ID,
              runtimePolicy,
              now: yield* DateTime.now,
              modelSelection,
            }),
          );
          while (true) {
            const event = yield* Queue.take(eventQueue);
            if (event.type === "turn.terminal") break;
          }
          expect(seenEvents.some((event) => event.type === "turn.terminal")).toBe(true);
          expect(JSON.stringify(seenEvents)).toContain("Inspect codebase");
          expect(JSON.stringify(seenEvents)).toContain("Write driver");
        }),
      ),
    );
  });

  it("fails refreshModels cleanly when no ready Project Workspace exists", async () => {
    bindMinimalServices();
    const error = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const instance = yield* makeInstance(
            { authMethod: "gemini-api-key", apiKey: "AIzaSyValidKey123" },
            { disposableCwd: () => undefined },
          );
          return yield* Effect.flip(instance.refreshModels!());
        }),
      ),
    );
    expect(error.detail).toContain("Create a Project first");
  });

  it("omits mcp_config.json servers from normal ACP activations and forwards only changed forkSession overrides while dropping stdio entries", async () => {
    bindMinimalServices(["executor"]);
    const initialT3: Extract<EffectAcpSchema.McpServer, { readonly type: "http" }> = {
      type: "http",
      name: "t3-code",
      url: "https://t3.example/mcp",
      headers: [{ name: "Authorization", value: "Bearer source-thread-token" }],
    };
    const targetT3: Extract<EffectAcpSchema.McpServer, { readonly type: "http" }> = {
      type: "http",
      name: "t3-code",
      url: "https://t3.example/mcp",
      headers: [
        { name: "Authorization", value: "Bearer target-thread-token" },
        { name: "Mcp-Tool-Exposure", value: "deferred" },
      ],
    };
    const directExecutor: Extract<EffectAcpSchema.McpServer, { readonly type: "http" }> = {
      type: "http",
      name: "executor",
      url: "http://computer.internal/t3flare/mcp/executor",
      headers: [{ name: "Authorization", value: "Bearer proc-tool-handle" }],
    };

    // Unchanged spawn-time `t3-code` and Direct relay servers stay in `mcp_config.json` (empty ACP arrays for lazy loading).
    const sameActivation = mergeAntigravityMcpActivation(
      {
        mcpServers: [{ name: "t3-code", command: "t3flare-no-self-invocation", args: ["acp-mcp-bridge"], env: [] }],
        acpMcpServers: [{ type: "acp", name: "t3-code", serverId: "t3-code" } as never],
        httpMcpServers: [initialT3, directExecutor],
      },
      initialT3,
      ["executor"],
    );
    expect(sameActivation.acpMcpServers).toEqual([]);
    expect(sameActivation.httpMcpServers).toEqual([]);
    expect(sameActivation.mcpServers).toEqual([]);

    // Changed target-thread `t3-code` token on forkSession is forwarded without re-injecting Direct relay servers or stdio.
    const merged = mergeAntigravityMcpActivation(
      {
        mcpServers: [{ name: "t3-code", command: "t3flare-no-self-invocation", args: ["acp-mcp-bridge"], env: [] }],
        acpMcpServers: [{ type: "acp", name: "t3-code", serverId: "t3-code" } as never],
        httpMcpServers: [targetT3, directExecutor],
      },
      initialT3,
      ["executor"],
    );
    expect(merged.acpMcpServers).toEqual([]);
    expect(merged.httpMcpServers).toEqual([targetT3]);
    expect(merged.mcpServers).toEqual([targetT3]);

    // `resolveAntigravityT3Mcp` enforces https `/mcp` URLs, strips the Bearer prefix, and rejects blank tokens.
    expect(resolveAntigravityT3Mcp([initialT3], undefined)).toEqual({
      server: initialT3,
      url: "https://t3.example/mcp",
      bearerToken: "source-thread-token",
    });
    expect(
      resolveAntigravityT3Mcp(
        [
          {
            type: "http",
            name: "t3-code",
            url: "http://evil.example/mcp",
            headers: [{ name: "Authorization", value: "Bearer nope" }],
          },
        ],
        undefined,
      ),
    ).toBeNull();
    expect(
      resolveAntigravityT3Mcp(undefined, {
        T3_ACP_MCP_ENDPOINT: "https://t3.example/mcp",
        T3_ACP_MCP_AUTHORIZATION: "Bearer ",
      }),
    ).toBeNull();
    expect(
      resolveAntigravityT3Mcp(undefined, {
        T3_ACP_MCP_ENDPOINT: "https://t3.example/mcp",
        T3_ACP_MCP_AUTHORIZATION: "Bearer env-token",
      }),
    ).toEqual({
      server: {
        type: "http",
        name: "t3-code",
        url: "https://t3.example/mcp",
        headers: [{ name: "Authorization", value: "Bearer env-token" }],
      },
      url: "https://t3.example/mcp",
      bearerToken: "env-token",
    });

    // End-to-end through runtime.forkThread: initial spawn has empty ACP MCP arrays (mcp_config.json owns them) and
    // forkSession forwards only the changed target-thread t3-code token (never Direct relay servers).
    const seenStartActivations: Array<ReadonlyArray<EffectAcpSchema.McpServer>> = [];
    const seenForkActivations: Array<AcpSessionRuntime.AcpSessionActivationOptions | undefined> = [];
    const base = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
    const mcpTokens = new Map<string, string>([
      ["th-source", "Bearer source-token"],
      ["th-target", "Bearer target-token"],
    ]);
    const customLayer = Layer.mergeAll(
      base,
      IdAllocator.layer,
      Layer.succeed(McpProviderSessions.McpProviderSessions, {
        recoversToolResultImages: () => Effect.void,
        read: (threadId: ThreadId) =>
          Effect.succeed(
            mcpTokens.has(threadId)
              ? {
                  threadId,
                  endpoint: "http://127.0.0.1:9999/mcp",
                  authorizationHeader: mcpTokens.get(threadId)!,
                }
              : undefined,
          ),
      } as unknown as McpProviderSessions.McpProviderSessions["Service"]),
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
    );

    const makeMockRuntime: NonNullable<AntigravityCliInstanceOverrides["makeRuntime"]> = (input) =>
      Effect.gen(function* () {
        seenStartActivations.push(input.httpMcpServers ?? []);
        const events = yield* Queue.unbounded<AcpSessionRuntime.AcpSessionRuntimeEvent>();
        const modeState: EffectAcpSchema.SessionModeState = {
          currentModeId: "default",
          availableModes: [{ id: "default", name: "Default" }],
        };
        const modelOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> = [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "gemini-3-pro",
            options: [{ value: "gemini-3-pro", name: "Gemini 3 Pro" }],
          },
        ];
        const started: AcpSessionRuntime.AcpSessionRuntimeStartResult = {
          initializeResult: {
            protocolVersion: 1,
            agentCapabilities: { loadSession: true, sessionCapabilities: { fork: {}, resume: {} } },
            agentInfo: { name: "antigravity-acp", version: CLIS.antigravity.version },
          },
          sessionSetupResult: { sessionId: "ag-ses-source", modes: modeState, configOptions: [...modelOptions] },
          sessionId: "ag-ses-source",
          modelConfigId: "model",
        };
        const noop = () => Effect.void;
        return {
          handleRequestPermission: noop,
          handleElicitation: noop,
          handleMcpConnect: noop,
          handleMcpMessage: noop,
          handleMcpDisconnect: noop,
          handleMcpNotification: noop,
          handleReadTextFile: noop,
          handleWriteTextFile: noop,
          handleCreateTerminal: noop,
          handleTerminalOutput: noop,
          handleTerminalWaitForExit: noop,
          handleTerminalKill: noop,
          handleTerminalRelease: noop,
          handleSessionUpdate: noop,
          handleElicitationComplete: noop,
          handleUnknownExtRequest: noop,
          handleUnknownExtNotification: noop,
          handleExtRequest: noop,
          handleExtNotification: noop,
          initialize: () => Effect.succeed(started.initializeResult),
          authenticate: () => Effect.void,
          start: () => Effect.succeed(started),
          prompt: () => Effect.succeed({ stopReason: "end_turn" as const }),
          cancel: Effect.void,
          closeSession: () => Effect.succeed({}),
          deleteSession: () => Effect.succeed({}),
          listProviders: Effect.succeed({ providers: [] }),
          setProvider: () => Effect.succeed({}),
          disableProvider: () => Effect.succeed({}),
          logout: Effect.succeed({}),
          getEvents: () => Stream.fromQueue(events),
          drainEvents: Effect.void,
          getSessionId: Effect.succeed("ag-ses-source"),
          getModeState: Effect.succeed(modeState),
          getConfigOptions: Effect.succeed([...modelOptions]),
          configOptionChanges: Stream.make([...modelOptions]),
          setMode: () => Effect.succeed({}),
          setModel: () => Effect.succeed({}),
          setSessionModel: () => Effect.succeed({}),
          setConfigOption: () => Effect.succeed({ configOptions: [...modelOptions] }),
          loadSession: () => Effect.succeed(started),
          resumeSession: () => Effect.succeed(started),
          forkSession: (_sessionId: string, activation: AcpSessionRuntime.AcpSessionActivationOptions | undefined) =>
            Effect.sync(() => {
              seenForkActivations.push(activation);
              return { ...started, sessionId: "ag-ses-forked" };
            }),
          listSessions: () => Effect.succeed({ sessions: [] }),
        } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];
      });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const instance = yield* createAntigravityCliInstance(
            {
              instanceId: INSTANCE_ID,
              displayName: "Antigravity",
              enabled: true,
              config: decodeSettings({ authMethod: "gemini-api-key", apiKey: "AIzaSyValidKey123" }),
            },
            { makeRuntime: makeMockRuntime, relayServers: () => ["executor"] },
          );
          const sourceThreadId = ThreadId.make("th-source");
          const targetThreadId = ThreadId.make("th-target");
          const modelSelection = { instanceId: INSTANCE_ID, model: "gemini-3-pro" } as const;
          const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "approval-required",
            interactionMode: "default",
            cwd: "/w/proj",
          });
          const runtime = yield* instance.orchestrationAdapter.openSession({
            providerSessionId: ProviderSessionId.make("ps-fork-1"),
            threadId: sourceThreadId,
            runtimePolicy,
            modelSelection,
          });
          const sourceProviderThread = yield* runtime.ensureThread({
            threadId: sourceThreadId,
            modelSelection,
            runtimePolicy,
          });
          yield* runtime.forkThread({
            sourceProviderThread,
            targetThreadId,
            modelSelection,
            runtimePolicy,
          });
        }).pipe(Effect.provide(customLayer)),
      ),
    );

    expect(seenStartActivations).toEqual([[]]);
    expect(seenForkActivations).toHaveLength(1);
    const httpServers = (seenForkActivations[0]?.httpMcpServers ?? []) as ReadonlyArray<{
      readonly name: string;
      readonly url: string;
      readonly headers?: ReadonlyArray<{ readonly name: string; readonly value: string }>;
    }>;
    const t3 = httpServers.find((server) => server.name === "t3-code");
    expect(httpServers).toHaveLength(1);
    expect(t3?.url).toBe("https://t3.example/mcp");
    expect(t3?.headers?.find((h) => h.name === "Authorization")?.value).toBe("Bearer target-token");
  });

  it("preserves CliSpawn and mcpRelay config across ACP respawns during ensureThread / startTurn / resumeThread", async () => {
    bindMinimalServices(["executor"]);
    const spawnHandles: Array<string | undefined> = [];
    const seenMcpRelays: Array<boolean | undefined> = [];
    const seenHttpServerCounts: Array<number> = [];
    let spawnCount = 0;

    const makeRespawningRuntime: NonNullable<AntigravityCliInstanceOverrides["makeRuntime"]> = (input) =>
      Effect.gen(function* () {
        spawnCount += 1;
        const currentSpawn = spawnCount;
        const session = yield* CliSpawn;
        spawnHandles.push(session?.toolHandle);
        seenMcpRelays.push(input.spawnConfig.mcpRelay);
        seenHttpServerCounts.push((input.httpMcpServers ?? []).length);

        const events = yield* Queue.unbounded<AcpSessionRuntime.AcpSessionRuntimeEvent>();
        const modeState: EffectAcpSchema.SessionModeState = {
          currentModeId: "default",
          availableModes: [{ id: "default", name: "Default" }],
        };
        const modelOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> = [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "gemini-3-pro",
            options: [{ value: "gemini-3-pro", name: "Gemini 3 Pro" }],
          },
        ];
        const started: AcpSessionRuntime.AcpSessionRuntimeStartResult = {
          initializeResult: {
            protocolVersion: 1,
            agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
            agentInfo: { name: "antigravity-acp", version: CLIS.antigravity.version },
          },
          sessionSetupResult: {
            sessionId: `ag-ses-${currentSpawn}`,
            modes: modeState,
            configOptions: [...modelOptions],
          },
          sessionId: `ag-ses-${currentSpawn}`,
          modelConfigId: "model",
        };
        const noop = () => Effect.void;
        return {
          handleRequestPermission: noop,
          handleElicitation: noop,
          handleMcpConnect: noop,
          handleMcpMessage: noop,
          handleMcpDisconnect: noop,
          handleMcpNotification: noop,
          handleReadTextFile: noop,
          handleWriteTextFile: noop,
          handleCreateTerminal: noop,
          handleTerminalOutput: noop,
          handleTerminalWaitForExit: noop,
          handleTerminalKill: noop,
          handleTerminalRelease: noop,
          handleSessionUpdate: noop,
          handleElicitationComplete: noop,
          handleUnknownExtRequest: noop,
          handleUnknownExtNotification: noop,
          handleExtRequest: noop,
          handleExtNotification: noop,
          initialize: () => Effect.succeed(started.initializeResult),
          authenticate: () => Effect.void,
          start: () => Effect.succeed(started),
          prompt: (_payload: unknown, options?: { readonly dispatched?: Deferred.Deferred<void> }) =>
            Effect.gen(function* () {
              if (options?.dispatched) yield* Deferred.succeed(options.dispatched, undefined);
              return { stopReason: "end_turn" as const };
            }),
          cancel: Effect.void,
          closeSession: () => Effect.succeed({}),
          deleteSession: () => Effect.succeed({}),
          listProviders: Effect.succeed({ providers: [] }),
          setProvider: () => Effect.succeed({}),
          disableProvider: () => Effect.succeed({}),
          logout: Effect.succeed({}),
          getEvents: () => Stream.fromQueue(events),
          drainEvents: Effect.void,
          getSessionId: Effect.succeed(`ag-ses-${currentSpawn}`),
          getModeState: Effect.succeed(modeState),
          getConfigOptions: Effect.succeed([...modelOptions]),
          configOptionChanges: Stream.make([...modelOptions]),
          setMode: () => Effect.succeed({}),
          setModel: () => Effect.succeed({}),
          setSessionModel: () => Effect.succeed({}),
          setConfigOption: () => Effect.succeed({ configOptions: [...modelOptions] }),
          loadSession: () => Effect.succeed(started),
          resumeSession: () => Effect.succeed(started),
          forkSession: () => Effect.succeed(started),
          listSessions: () => Effect.succeed({ sessions: [] }),
        } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];
      });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const instance = yield* makeInstance(
            { authMethod: "gemini-api-key", apiKey: "AIzaSyValidKey123" },
            { makeRuntime: makeRespawningRuntime, relayServers: () => ["executor"] },
          );
          const threadId = ThreadId.make("th-respawn");
          const modelSelection = { instanceId: INSTANCE_ID, model: "gemini-3-pro" } as const;
          const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "approval-required",
            interactionMode: "default",
            cwd: "/w/proj",
          });
          const runtime = yield* instance.orchestrationAdapter.openSession({
            providerSessionId: ProviderSessionId.make("ps-respawn"),
            threadId,
            runtimePolicy,
            modelSelection,
          });
          const eventQueue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
          yield* runtime.events.pipe(
            Stream.runForEach((event) => Queue.offer(eventQueue, event)),
            Effect.forkScoped,
          );
          const providerThread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId: INSTANCE_ID,
              runtimePolicy,
              now: yield* DateTime.now,
              modelSelection,
            }),
          );
          while (true) {
            const event = yield* Queue.take(eventQueue);
            if (event.type === "turn.terminal") break;
          }
          // `forceNewNativeThread: true` runs `startReplacementAcpRuntime` outside `openSession`: CliSpawn + directRelayServers must survive.
          const replacedThread = yield* runtime.ensureThread({
            threadId,
            modelSelection,
            runtimePolicy,
            forceNewNativeThread: true,
          });
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread: replacedThread,
              instanceId: INSTANCE_ID,
              runtimePolicy,
              now: yield* DateTime.now,
              modelSelection,
            }),
          );
          while (true) {
            const event = yield* Queue.take(eventQueue);
            if (event.type === "turn.terminal") break;
          }
        }),
      ),
    );

    expect(spawnCount).toBeGreaterThanOrEqual(2);
    expect(spawnHandles[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(spawnHandles[1]).toBe(spawnHandles[0]);
    expect(seenMcpRelays[0]).toBe(true);
    expect(seenMcpRelays[1]).toBe(true);
    expect(seenHttpServerCounts[0]).toBe(0);
    expect(seenHttpServerCounts[1]).toBe(0);
  });
});

describe("AntigravityCliDriver in-app CLI update maintenance and version advisory (SPI-1465)", () => {
  const advisoryLayer = Layer.mergeAll(
    makeTestLayer(),
    ProviderLatestVersions.layer,
    Layer.succeed(HttpClient.HttpClient, {} as unknown as HttpClient.HttpClient),
  );

  const manifestFetch = (version: string) => async () =>
    Response.json({
      version,
      url: `https://storage.googleapis.com/antigravity-public/antigravity-cli/${version}-4821414830800896/linux-x64/cli_linux_x64.tar.gz`,
      sha512: "a".repeat(128),
    });

  it("exposes t3flare-cli-update antigravity and enriches snapshots with behind_latest / current versionAdvisory", async () => {
    bindMinimalServices();
    const { capabilities, behindSnap, currentSnap } = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const behindMaintenance = cliMaintenance(ANTIGRAVITY_CLI_DRIVER, "antigravity", {
            configured: true,
            fetch: manifestFetch("9.9.9"),
          });
          const behindInstance = yield* createAntigravityCliInstance(
            {
              instanceId: INSTANCE_ID,
              displayName: "Antigravity",
              enabled: true,
              config: decodeSettings({ authMethod: "gemini-api-key", apiKey: "AIzaSyValidKey123" }),
            },
            { maintenance: behindMaintenance },
          );
          const capabilities = yield* behindInstance.snapshot.resolveMaintenance();
          const behindFiber = yield* behindInstance.snapshot.streamChanges.pipe(
            Stream.filter((snap) => snap.versionAdvisory !== undefined),
            Stream.runHead,
            Effect.forkScoped,
          );
          yield* behindInstance.snapshot.refresh;
          yield* Effect.timeout(Fiber.join(behindFiber), "5 seconds");
          const behindSnap = yield* behindInstance.snapshot.getSnapshot;

          const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
          yield* latestVersions.invalidateAll;

          const currentMaintenance = cliMaintenance(ANTIGRAVITY_CLI_DRIVER, "antigravity", {
            configured: true,
            fetch: manifestFetch(CLIS.antigravity.version),
          });
          const currentInstance = yield* createAntigravityCliInstance(
            {
              instanceId: INSTANCE_ID,
              displayName: "Antigravity",
              enabled: true,
              config: decodeSettings({ authMethod: "gemini-api-key", apiKey: "AIzaSyValidKey123" }),
            },
            { maintenance: currentMaintenance },
          );
          const currentFiber = yield* currentInstance.snapshot.streamChanges.pipe(
            Stream.filter((snap) => snap.versionAdvisory !== undefined),
            Stream.runHead,
            Effect.forkScoped,
          );
          yield* currentInstance.snapshot.refresh;
          yield* Effect.timeout(Fiber.join(currentFiber), "5 seconds");
          const currentSnap = yield* currentInstance.snapshot.getSnapshot;

          return { capabilities, behindSnap, currentSnap };
        }),
      ).pipe(Effect.provide(advisoryLayer)),
    );

    expect(capabilities.update).toMatchObject({
      executable: CLI_UPDATE_COMMAND,
      args: ["antigravity"],
      lockKey: "t3flare-cli:antigravity",
      command: `${CLI_UPDATE_COMMAND} antigravity`,
    });
    expect(behindSnap.versionAdvisory).toMatchObject({
      status: "behind_latest",
      currentVersion: CLIS.antigravity.version,
      latestVersion: "9.9.9",
      canUpdate: true,
      updateCommand: `${CLI_UPDATE_COMMAND} antigravity`,
    });
    expect(currentSnap.versionAdvisory).toMatchObject({
      status: "current",
      currentVersion: CLIS.antigravity.version,
      latestVersion: CLIS.antigravity.version,
      canUpdate: true,
    });
  });

  it("stays manual-only when updates are not configured", async () => {
    bindMinimalServices();
    const { capabilities, snap } = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const instance = yield* makeInstance({ authMethod: "gemini-api-key", apiKey: "AIzaSyValidKey123" });
          return {
            capabilities: yield* instance.snapshot.resolveMaintenance(),
            snap: yield* instance.snapshot.getSnapshot,
          };
        }),
      ),
    );
    expect(capabilities.update).toBeNull();
    expect(snap.versionAdvisory).toBeUndefined();
  });
});
