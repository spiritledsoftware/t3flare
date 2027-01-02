// @effect-diagnostics nodeBuiltinImport:off
// t3's real ACP adapter (`makeAcpAdapter`) through our Claude & OpenCode flavors: approval-required & model slug
// pinning, and plan-mode edit/exit-plan refusal even under full-access (review F1).
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { makeAcpAdapter, type AcpAdapterRuntimeInput } from "@t3tools/provider-acp/server/adapter";
import { knownProviderFailureMessage } from "@t3tools/provider-core/server/failure";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

import * as TestProviderHost from "../../../t3code/packages/provider-testing/src/TestProviderHost.ts";
import { makeTurnInput } from "t3/src/orchestration-v2/Adapters/AcpAdapter.testkit.ts";
import { acpFlavor, type AcpFlavorOptions } from "../src/provider/cli/acpDriver.ts";
import { guardedRuntime, type AcpCli } from "../src/provider/cli/acpFlavor.ts";
import { CliSpawn, sessionFor } from "../src/provider/cli/wrapper.ts";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const AGENT = path.join(import.meta.dirname, "fixtures/fake-acp-agent.mjs");

const CLAUDE = {
  initialize: {
    protocolVersion: 1,
    agentCapabilities: { loadSession: true, sessionCapabilities: { close: {}, fork: {}, resume: {} } },
    authMethods: [],
    agentInfo: { name: "@agentclientprotocol/claude-agent-acp", title: "Claude Agent", version: "0.106.0" },
  },
  sessionNew: () => ({
    sessionId: "claude-session",
    modes: {
      currentModeId: "default",
      availableModes: ["default", "acceptEdits", "plan"].map((id) => ({ id, name: id })),
    },
    configOptions: [
      {
        id: "mode",
        name: "Mode",
        category: "mode",
        type: "select",
        currentValue: "default",
        options: ["default", "acceptEdits", "plan"].map((value) => ({ value, name: value })),
      },
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "default",
        options: ["default", "comm/claude-sonnet-5-5"].map((value) => ({ value, name: value })),
      },
    ],
  }),
  editOptions: [
    { optionId: "allow-once", name: "Yes", kind: "allow_once" },
    { optionId: "allow-with-updates", name: "Yes, and don't ask again", kind: "allow_always" },
    { optionId: "reject", name: "No", kind: "reject_once" },
  ],
  exitPlanOptions: [
    { optionId: "exit-plan-default", name: "Yes, manually approve edits", kind: "allow_once" },
    { optionId: "reject", name: "No, keep planning", kind: "reject_once" },
  ],
};

const OPENCODE = {
  initialize: {
    protocolVersion: 1,
    agentCapabilities: { loadSession: true, sessionCapabilities: { close: {}, fork: {}, resume: {} } },
    authMethods: [{ id: "opencode-login", name: "Login" }],
    agentInfo: { name: "OpenCode", version: "2.2.7" },
  },
  sessionNew: () => ({
    sessionId: "ses_opencode",
    configOptions: [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "t3flare-endpoint-comm/claude-sonnet-5-5",
        options: [
          { value: "t3flare-endpoint-comm/claude-sonnet-5-5", name: "t3flare-endpoint-comm/claude-sonnet-5-5" },
        ],
      },
      {
        id: "mode",
        name: "Mode",
        category: "mode",
        type: "select",
        currentValue: "build",
        options: ["build", "plan"].map((value) => ({ value, name: value })),
      },
    ],
  }),
  options: [
    { optionId: "once", name: "Allow once", kind: "allow_once" },
    { optionId: "reject", name: "Reject", kind: "reject_once" },
  ],
};

const layerTest = Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, TestProviderHost.layer()).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

interface Script {
  readonly initialize: unknown;
  readonly sessionNew: unknown;
  readonly rejectedModel?: string;
  readonly prompts: ReadonlyArray<ReadonlyArray<Record<string, unknown>>>;
}

const permission = (
  kind: string,
  paths: ReadonlyArray<string>,
  options: ReadonlyArray<unknown>,
  rawInput: unknown = {},
) => ({
  request: {
    method: "session/request_permission",
    params: {
      toolCall: {
        toolCallId: `tc-${kind}-${paths.length}`,
        kind,
        title: `${kind} ${paths.join(" ")}`,
        locations: paths.map((p) => ({ path: p })),
        rawInput,
      },
      options,
    },
  },
});

const makeHarness = Effect.fn("makeHarness")(function* (
  cli: AcpCli,
  build: (cwd: string) => Script,
  options: {
    readonly flavor?: Pick<AcpFlavorOptions, "directSignedIn" | "version">;
  } = {},
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3flare-acp-" });
  const scriptPath = path.join(cwd, "..", `${path.basename(cwd)}.script.json`);
  const logPath = path.join(cwd, "..", `${path.basename(cwd)}.log`);
  yield* fileSystem.writeFileString(scriptPath, yield* encodeJson(build(cwd)));
  yield* fileSystem.writeFileString(logPath, "");
  const PATH = yield* Config.String("PATH").pipe(Config.withDefault(""));
  const spawn = Effect.fn("spawn")(function* (input: AcpAdapterRuntimeInput) {
    const {
      processEnvironment: _env,
      runtimePolicy: _policy,
      mcpServers: _mcp,
      acpMcpServers: _acp,
      httpMcpServers: _http,
      ...options
    } = input;
    const context = yield* Layer.build(
      AcpSessionRuntime.layer({
        ...options,
        spawn: {
          command: process.execPath,
          args: [AGENT],
          cwd: input.cwd,
          env: { PATH, FAKE_ACP_SCRIPT: scriptPath, FAKE_ACP_LOG: logPath },
          extendEnv: false,
        },
        authenticateOnAuthRequired: false,
      }),
    );
    return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(Effect.provide(context));
  });
  const driver = ProviderDriverKind.make(cli === "claude" ? "claudeAgent" : "opencode");
  const instanceId = ProviderInstanceId.make(cli === "claude" ? "claudeAgent" : "opencode");
  const adapter = yield* makeAcpAdapter({
    instanceId,
    flavor: acpFlavor(cli, driver, { ...options.flavor, spawn }),
    selfInvocation: { command: "none", entrypoint: undefined },
  });
  const agentLog = () =>
    fs
      .readFileSync(logPath, "utf8")
      .split("\n")
      .filter((line) => line.length > 0)
      .map(
        (line) =>
          JSON.parse(line) as {
            received?: string;
            answered?: string;
            params?: Record<string, unknown>;
            result?: { outcome?: { outcome: string; optionId?: string } };
          },
      );
  return { adapter, instanceId, cwd, agentLog };
});

const session = Effect.fn("session")(function* (
  cli: AcpCli,
  build: (cwd: string) => Script,
  policy: { readonly runtimeMode: string; readonly interactionMode?: "default" | "plan" },
) {
  const { adapter, instanceId, cwd, agentLog } = yield* makeHarness(cli, build);
  const threadId = ThreadId.make(`thread-${cli}`);
  const modelSelection = { instanceId, model: "comm/claude-sonnet-5-5" } as const;
  const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
    runtimeMode: policy.runtimeMode as never,
    interactionMode: policy.interactionMode ?? "default",
    cwd,
  });
  const runtime = yield* adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make(`session-${cli}`),
    modelSelection,
    runtimePolicy,
  });
  const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
  const seen: Array<ProviderAdapter.ProviderAdapterEvent> = [];
  yield* runtime.events.pipe(
    Stream.runForEach((event) => Effect.sync(() => seen.push(event)).pipe(Effect.andThen(Queue.offer(events, event)))),
    Effect.forkScoped,
  );
  const providerThread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
  const startTurn = Effect.fn("startTurn")(function* (ordinal: number) {
    yield* runtime.startTurn(
      makeTurnInput({
        threadId,
        providerThread,
        instanceId,
        runtimePolicy,
        now: yield* DateTime.now,
        ordinal,
        modelSelection,
      }),
    );
  });
  yield* startTurn(1);
  const until = Effect.fn("until")(function* (predicate: (event: ProviderAdapter.ProviderAdapterEvent) => boolean) {
    while (true) {
      const event = yield* Queue.take(events);
      if (predicate(event)) return event;
    }
  }, Effect.timeout("20 seconds"));
  return {
    runtime,
    startTurn,
    until,
    seen,
    agentLog,
    terminal: until((event) => event.type === "turn.terminal"),
  };
});

const pendingRequest = (event: ProviderAdapter.ProviderAdapterEvent) =>
  event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending";
const answers = (log: ReturnType<Effect.Success<ReturnType<typeof session>>["agentLog"]>) =>
  log
    .filter((entry) => entry.answered !== undefined)
    .map((entry) => entry.result?.outcome?.optionId ?? entry.result?.outcome?.outcome);
const test = <A, E>(body: Effect.Effect<A, E, Layer.Success<typeof layerTest> | import("effect/Scope").Scope>) =>
  Effect.runPromise(body.pipe(Effect.scoped, Effect.provide(layerTest)));

describe("Claude Code's direct ACP model IDs", () => {
  const SONNET = "claude-sonnet-5-5";
  const OPUS = "claude-opus-5-5";
  const HAIKU = "claude-haiku-5-5";

  const script = (): Script => {
    const sessionNew = CLAUDE.sessionNew();
    return {
      initialize: CLAUDE.initialize,
      sessionNew: {
        ...sessionNew,
        configOptions: sessionNew.configOptions.map((option) =>
          option.id === "model"
            ? {
                ...option,
                currentValue: "sonnet",
                options: ["sonnet", "opus", "haiku"].map((value) => ({ value, name: value })),
              }
            : option,
        ),
      },
      rejectedModel: HAIKU,
      prompts: [],
    };
  };

  const setup = Effect.fn("setupDirectClaude")(function* (model: string, directCliSignIn: boolean, version?: string) {
    const { adapter, instanceId, cwd, agentLog } = yield* makeHarness("claude", script, {
      flavor: { directSignedIn: () => true, ...(version === undefined ? {} : { version }) },
    });
    const threadId = ThreadId.make("claude-model");
    const providerSessionId = ProviderSessionId.make("claude-model-session");
    const modelSelection = { instanceId, model };
    const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
      runtimeMode: "approval-required",
      interactionMode: "default",
      cwd,
    });
    const session = sessionFor(new Map(), providerSessionId, cwd, threadId);
    session.directCliSignIn = directCliSignIn;
    const open = adapter
      .openSession({ threadId, providerSessionId, modelSelection, runtimePolicy })
      .pipe(Effect.provideService(CliSpawn, session));
    return { open, threadId, instanceId, modelSelection, runtimePolicy, agentLog, session };
  });

  it("writes exact IDs on open and model change, and surfaces refusals without retrying an alias", () =>
    test(
      Effect.gen(function* () {
        const { open, threadId, instanceId, modelSelection, runtimePolicy, agentLog, session } = yield* setup(
          SONNET,
          true,
        );
        const runtime = yield* open;
        const providerThread = yield* runtime
          .ensureThread({ threadId, modelSelection, runtimePolicy })
          .pipe(Effect.provideService(CliSpawn, session));
        const terminals = yield* Queue.unbounded<void>();
        yield* runtime.events.pipe(
          Stream.filter((event) => event.type === "turn.terminal"),
          Stream.runForEach(() => Queue.offer(terminals, undefined)),
          Effect.forkScoped,
        );
        const turn = Effect.fn("turn")(function* (model: string, ordinal: number) {
          return yield* runtime
            .startTurn(
              makeTurnInput({
                threadId,
                providerThread,
                instanceId,
                runtimePolicy,
                now: yield* DateTime.now,
                ordinal,
                modelSelection: { instanceId, model },
              }),
            )
            .pipe(Effect.provideService(CliSpawn, session));
        });
        const refused = yield* turn(HAIKU, 1).pipe(Effect.flip);
        expect(knownProviderFailureMessage(refused)).toContain(`did not accept the model "${HAIKU}"`);
        yield* turn(OPUS, 2);
        yield* Queue.take(terminals).pipe(Effect.timeout("20 seconds"));
        expect(
          agentLog().flatMap(({ received, params }) =>
            received === "session/set_config_option" && params?.configId === "model"
              ? [params.value]
              : received === "session/prompt"
                ? ["prompt"]
                : [],
          ),
        ).toEqual([SONNET, HAIKU, OPUS, "prompt"]);
      }),
    ));

  it.each([
    { model: SONNET, direct: false, outcome: "Failure" },
    { model: SONNET, direct: true, version: "2.1.0", outcome: "Failure" },
    { model: "claude-unknown-model", direct: true, outcome: "Failure" },
    { model: "deleted/claude-sonnet-5-5", direct: true, outcome: "Failure" },
    { model: "default", direct: true, outcome: "Success" },
  ])("keeps normal validation for $model (direct=$direct, version=$version)", ({ model, direct, version, outcome }) =>
    test(
      Effect.gen(function* () {
        const { open, agentLog } = yield* setup(model, direct, version);
        expect((yield* open.pipe(Effect.result))._tag).toBe(outcome);
        expect(
          agentLog().some(
            ({ received, params }) => received === "session/set_config_option" && params?.configId === "model",
          ),
        ).toBe(false);
      }),
    ),
  );
});

describe("ACP adapter flavors (Claude Code & OpenCode)", () => {
  it("asks the owner at approval-required and pins the endpoint model slug on Claude Code", () =>
    test(
      Effect.gen(function* () {
        const harness = yield* session(
          "claude",
          (cwd) => ({
            initialize: CLAUDE.initialize,
            sessionNew: CLAUDE.sessionNew(),
            prompts: [
              [
                permission("edit", [`${cwd}/a.txt`], CLAUDE.editOptions),
                permission("execute", [cwd], CLAUDE.editOptions),
              ],
            ],
          }),
          { runtimeMode: "approval-required" },
        );
        const first = yield* harness.until(pendingRequest);
        if (first.type !== "runtime_request.updated") throw new Error("expected a request");
        yield* harness.runtime.respondToRuntimeRequest({
          requestId: first.runtimeRequest.id,
          decision: "acceptForSession",
        });
        const second = yield* harness.until(pendingRequest);
        if (second.type !== "runtime_request.updated") throw new Error("expected a request");
        yield* harness.runtime.respondToRuntimeRequest({ requestId: second.runtimeRequest.id, decision: "accept" });
        const terminal = yield* harness.terminal;
        expect(terminal.type === "turn.terminal" && terminal.status).toBe("completed");
        const log = harness.agentLog();
        expect(answers(log)).toEqual(["allow-with-updates", "allow-once"]);
        expect(
          log.find((e) => e.received === "session/set_config_option" && e.params?.configId === "model")?.params?.value,
        ).toBe("comm/claude-sonnet-5-5");
      }),
    ));

  it("captures Claude's plan with distinct planIds across turns and denies exit-plan even under full-access (review F1)", () =>
    test(
      Effect.gen(function* () {
        const harness = yield* session(
          "claude",
          () => ({
            initialize: CLAUDE.initialize,
            sessionNew: CLAUDE.sessionNew(),
            prompts: [
              [
                permission("switch_mode", [], CLAUDE.exitPlanOptions, { plan: "# Plan\n1. Write d.txt" }),
                { result: { stopReason: "cancelled" } },
              ],
              [
                permission("switch_mode", [], CLAUDE.exitPlanOptions, { plan: "# Plan 2\n1. Write e.txt" }),
                { result: { stopReason: "cancelled" } },
              ],
            ],
          }),
          { runtimeMode: "full-access", interactionMode: "plan" },
        );
        const firstTerminal = yield* harness.terminal;
        expect(firstTerminal.type === "turn.terminal" && firstTerminal.status).toBe("completed");
        yield* harness.startTurn(2);
        const secondTerminal = yield* harness.until((event) => event.type === "turn.terminal");
        expect(secondTerminal.type === "turn.terminal" && secondTerminal.status).toBe("completed");
        expect(answers(harness.agentLog())).toEqual(["reject", "reject"]);
        const plans = harness.seen.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "proposed_plan" ? [event.turnItem] : [],
        );
        expect(plans.map((plan) => plan.markdown)).toEqual(["# Plan\n1. Write d.txt", "# Plan 2\n1. Write e.txt"]);
        expect(new Set(plans.map((plan) => plan.planId)).size).toBe(2);
        expect(new Set(plans.map((plan) => plan.runId)).size).toBe(2);
      }),
    ));

  it("runs a plan turn as OpenCode's plan agent and denies its edits even under full-access", () =>
    test(
      Effect.gen(function* () {
        const harness = yield* session(
          "opencode",
          (cwd) => ({
            initialize: OPENCODE.initialize,
            sessionNew: OPENCODE.sessionNew(),
            prompts: [[permission("edit", [`${cwd}/d.txt`], OPENCODE.options)]],
          }),
          { runtimeMode: "full-access", interactionMode: "plan" },
        );
        yield* harness.terminal;
        const log = harness.agentLog();
        expect(
          log.some(
            (e) =>
              e.received === "session/set_config_option" && e.params?.configId === "mode" && e.params.value === "plan",
          ),
        ).toBe(true);
        expect(answers(log)).toEqual(["reject"]);
      }),
    ));

  it("preserves planCaptured across ACP v2 state_update:idle before prompt() resolves and resets cleanly on later turns (#447)", async () => {
    let onUpdate: ((notification: EffectAcpSchema.SessionNotification) => Effect.Effect<void>) | undefined;
    let onPermission:
      | ((
          params: EffectAcpSchema.RequestPermissionRequest,
          context: unknown,
        ) => Effect.Effect<EffectAcpSchema.RequestPermissionResponse>)
      | undefined;
    let turn = 0;
    const delivered: Array<EffectAcpSchema.SessionNotification> = [];

    const idleNotification = (
      stopReason: "cancelled" | "error",
      error?: unknown,
    ): EffectAcpSchema.SessionNotification =>
      ({
        sessionId: "claude-session",
        update: {
          sessionUpdate: "state_update",
          state: "idle",
          stopReason,
          ...(error === undefined ? {} : { error }),
        },
      }) as unknown as EffectAcpSchema.SessionNotification;

    const exitPlanRequest = (toolCallId: string): EffectAcpSchema.RequestPermissionRequest =>
      ({
        sessionId: "claude-session",
        toolCall: {
          toolCallId,
          kind: "switch_mode",
          title: "ExitPlanMode",
          rawInput: { plan: "# Plan\n1. Ship fix" },
        },
        options: CLAUDE.exitPlanOptions,
      }) as unknown as EffectAcpSchema.RequestPermissionRequest;

    const fakeRuntime = {
      getModeState: Effect.succeed({ currentModeId: "plan", availableModes: [{ id: "plan", name: "plan" }] }),
      getConfigOptions: Effect.succeed([]),
      handleSessionUpdate: (handler: NonNullable<typeof onUpdate>) =>
        Effect.sync(() => {
          onUpdate = handler;
        }),
      handleRequestPermission: (handler: NonNullable<typeof onPermission>) =>
        Effect.sync(() => {
          onPermission = handler;
        }),
      prompt: () =>
        Effect.gen(function* () {
          turn += 1;
          if (turn === 1) {
            // ACP v2: ExitPlanMode denied -> state_update:idle(cancelled) arrives BEFORE prompt() resolves as cancelled.
            yield* onPermission!(exitPlanRequest("tc-plan-1"), {});
            yield* onUpdate!(idleNotification("cancelled"));
            return { stopReason: "cancelled" } as EffectAcpSchema.PromptResponse;
          }
          if (turn === 2) {
            // Subsequent non-captured turn: neither state_update:idle nor prompt() may be rewritten.
            yield* onUpdate!(idleNotification("cancelled"));
            return { stopReason: "cancelled" } as EffectAcpSchema.PromptResponse;
          }
          // Turn 3 (reverse ordering): prompt() resolves before state_update:idle(error) arrives.
          yield* onPermission!(exitPlanRequest("tc-plan-3"), {});
          return { stopReason: "cancelled" } as EffectAcpSchema.PromptResponse;
        }),
    } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];

    const wrapped = guardedRuntime("claude", fakeRuntime);
    const results = await Effect.runPromise(
      Effect.gen(function* () {
        yield* wrapped.handleSessionUpdate((notification) =>
          Effect.sync(() => {
            delivered.push(notification);
          }),
        );
        yield* wrapped.handleRequestPermission(() =>
          Effect.succeed({ outcome: { outcome: "selected", optionId: "reject" } }),
        );
        const turn1 = yield* wrapped.prompt({ prompt: [] });
        const turn2 = yield* wrapped.prompt({ prompt: [] });
        const turn3 = yield* wrapped.prompt({ prompt: [] });
        yield* onUpdate!(idleNotification("error", { message: "interrupted" }));
        // A stray second idle(cancelled) after turn 3 already settled must NOT be rewritten.
        yield* onUpdate!(idleNotification("cancelled"));
        return { turn1, turn2, turn3 };
      }),
    );

    expect(results.turn1.stopReason).toBe("end_turn");
    expect(results.turn2.stopReason).toBe("cancelled");
    expect(results.turn3.stopReason).toBe("end_turn");

    const idleUpdates = delivered
      .map((notification) => notification.update as unknown as Record<string, unknown>)
      .filter((update) => update.sessionUpdate === "state_update" && update.state === "idle");
    expect(idleUpdates).toEqual([
      { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" },
      { sessionUpdate: "state_update", state: "idle", stopReason: "cancelled" },
      { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" },
      { sessionUpdate: "state_update", state: "idle", stopReason: "cancelled" },
    ]);
  });
});
