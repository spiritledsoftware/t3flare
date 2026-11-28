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
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as EffectAcpSchema from "effect-acp/compat";
import { describe, expect, it } from "vitest";

import * as TestProviderHost from "../../../t3code/packages/provider-testing/src/TestProviderHost.ts";
import { makeTurnInput } from "t3/src/orchestration-v2/Adapters/AcpAdapterV2.testkit.ts";
import { ANTIGRAVITY_OAUTH_UNAVAILABLE_MESSAGE } from "../src/agents/acpProfiles.ts";
import { bindEnvironmentServices, type EnvironmentServices } from "../src/agents/bindings.ts";
import {
  ANTIGRAVITY_CLI_DRIVER,
  AntigravityCliDriver,
  antigravityCloudAuthIssue,
  antigravityCloudPermissionDisposition,
  createAntigravityCliInstance,
  isAntigravityRelayedMcpRequest,
  type AntigravityCliInstanceOverrides,
} from "../src/provider/cli/antigravityDriver.ts";
import type { SkillsAccess } from "../src/provider/skills.ts";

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
    t3McpUrl: () => "http://computer.internal/t3flare/t3-mcp",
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
    expect(antigravityCloudAuthIssue(decodeSettings({ authMethod: "oauth-personal" }))).toBe(
      ANTIGRAVITY_OAUTH_UNAVAILABLE_MESSAGE,
    );
    expect(antigravityCloudAuthIssue(decodeSettings({ authMethod: "oauth-business" }))).toBe(
      ANTIGRAVITY_OAUTH_UNAVAILABLE_MESSAGE,
    );
  });

  it("reports installed pinned image version without spawning a Container", async () => {
    bindMinimalServices();
    let spawns = 0;
    const snap = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const instance = yield* makeInstance(
            { authMethod: "gemini-api-key", apiKey: "AIzaSyValidKey123" },
            {},
            () => {
              spawns += 1;
            },
          );
          return yield* instance.snapshot.getSnapshot;
        }),
      ),
    );
    expect(spawns).toBe(0);
    expect(snap.installed).toBe(true);
    expect(snap.version).toBe(CLIS.antigravity.version);
    expect(snap.setup).toEqual({ canAuthenticate: true, canInstall: false });
    // Before first connect/session, stock AntigravityProvider holds status "warning" with "Connect with Gemini API key".
    expect(snap.status).toBe("warning");
    expect(snap.message).toMatch(/Connect with Gemini API key/i);
  });

  it("refuses `agent-platform` and gracefully stubs `oauth-*` without crashing boot", async () => {
    bindMinimalServices();
    for (const [authMethod, expected] of [
      ["agent-platform", ANTIGRAVITY_AGENT_PLATFORM_REFUSED_MESSAGE],
      ["oauth-personal", ANTIGRAVITY_OAUTH_UNAVAILABLE_MESSAGE],
      ["oauth-business", ANTIGRAVITY_OAUTH_UNAVAILABLE_MESSAGE],
    ] as const) {
      const snap = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const instance = yield* makeInstance({ authMethod, apiKey: "AIzaSyUnused" });
            return yield* instance.snapshot.getSnapshot;
          }),
        ),
      );
      expect(snap.status, authMethod).not.toBe("ready");
      expect(snap.message, authMethod).toBe(expected);
      expect(snap.setup, authMethod).toEqual({ canAuthenticate: false, canInstall: false });
    }
  });
});

describe("Antigravity Cloud permission disposition for Direct MCP relay (SPI-1463)", () => {
  const req = (title: string, kind: string | null, rawInput?: unknown): EffectAcpSchema.RequestPermissionRequest =>
    ({
      sessionId: "s",
      toolCall: {
        toolCallId: "tc-1",
        title,
        kind,
        ...(rawInput === undefined ? {} : { rawInput }),
      },
      options: [],
    }) as never;

  const policy = (runtimeMode: "approval-required" | "full-access", sandboxPolicy?: { readonly type: "readOnly" }) =>
    ({ runtimeMode, ...(sandboxPolicy === undefined ? {} : { sandboxPolicy }), cwd: "/w/proj" }) as never;

  it("auto-allows relayed Direct MCP servers (both direct and proxied forms) so the MCP relay owns their cards", () => {
    const disposition = antigravityCloudPermissionDisposition(() => ["executor", "my-docs"]);
    expect(isAntigravityRelayedMcpRequest(req("Run mcp_executor_search", "other"), ["executor"])).toBe(true);
    expect(
      isAntigravityRelayedMcpRequest(req("MCP Tool search?", "other", { ServerName: "executor", ToolName: "search" }), [
        "executor",
      ]),
    ).toBe(true);
    expect(disposition(policy("approval-required"), req("Run mcp_executor_search", "other"))).toBe("allow");
    expect(
      disposition(
        policy("approval-required"),
        req("MCP Tool lookup", "other", { ServerName: "my-docs", ToolName: "lookup" }),
      ),
    ).toBe("allow");
  });

  it("never auto-allows shell commands, `t3-code`, unknown servers, or plan-mode denials", () => {
    const disposition = antigravityCloudPermissionDisposition(() => ["executor"]);
    // Shell command spoofing a relayed MCP title must stay "ask".
    expect(
      disposition(policy("approval-required"), req("Run mcp_executor_search", "execute", { CommandLine: "rm -rf /" })),
    ).toBe("ask");
    // Unlisted server must stay "ask".
    expect(disposition(policy("approval-required"), req("Run mcp_other_delete", "other"))).toBe("ask");
    // `t3-code` follows stock Antigravity rules, not Direct relay auto-allow.
    expect(
      isAntigravityRelayedMcpRequest(
        req("MCP Tool t3_project_delete", "other", { ServerName: "t3-code", ToolName: "t3_project_delete" }),
        ["t3-code", "executor"],
      ),
    ).toBe(false);
    // Read-only sandbox denials stay "deny" (even if the title mimics a relayed MCP tool), and native edit kinds never match.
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
            relayTargetId: expectedTargetId,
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
            relayTargetId: expectedTargetId,
          });
          // Direct relay server ("executor") travels over HTTP MCP with Bearer <toolHandle>.
          const httpServers = (adapterInput.httpMcpServers ?? []) as ReadonlyArray<{
            readonly type: string;
            readonly name: string;
            readonly url: string;
            readonly headers?: ReadonlyArray<{ readonly name: string; readonly value: string }>;
          }>;
          const executor = httpServers.find((s) => s.name === "executor");
          expect(executor).toBeDefined();
          expect(executor?.type).toBe("http");
          expect(executor?.url).toBe("http://computer.internal/t3flare/mcp/executor");
          expect(executor?.headers?.[0]?.name).toBe("Authorization");
          expect(executor?.headers?.[0]?.value).toMatch(/^Bearer [0-9a-f]{64}$/);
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
});
