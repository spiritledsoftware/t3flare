// @effect-diagnostics nodeBuiltinImport:off effectFnOpportunity:off
// Park-after security & exact-call replay over t3's real ACP adapter (`makeAcpAdapterV2` + `wrapCliAdapter`) and real
// in-memory SQLite (`parkedCards`): blocks agent self-approval, kills the process, rejects spoofed same-title commands
// (`rm -rf /` under `"execute ls"`), and ensures client terminals are never advertised to ACP agents.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  MessageId,
  type OrchestrationV2RuntimeRequest,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
} from "@t3tools/contracts";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { makeAcpAdapterV2, type AcpAdapterV2RuntimeInput } from "@t3tools/provider-acp/server/adapter";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

import * as TestProviderHost from "../../../t3code/packages/provider-testing/src/TestProviderHost.ts";
import { makeTurnInput } from "t3/src/orchestration-v2/Adapters/AcpAdapterV2.testkit.ts";
import type { ChannelProcess } from "../src/agents/processChannel.ts";
import { argsHashOf } from "../src/mcp/canonical.ts";
import { PARKED_OWNER_ONLY_REFUSAL, refuseOwnerOnly } from "../src/mcp/ownerOnly.ts";
import { acpAdapterOptions, acpFlavor } from "../src/provider/cli/acpDriver.ts";
import { approveCliTool } from "../src/provider/cli/cliAsk.ts";
import { nativeCallRecorder } from "../src/provider/cli/nativeCalls.ts";
import { parkedCards } from "../src/provider/cli/parked.ts";
import { type CliSessions, wrapCliAdapter, type WrapOptions } from "../src/provider/cli/wrapper.ts";
import { nodeSqlStorage, nodeTransaction } from "./nodeSqlStorage.ts";

const nodeParkedCards = () => {
  const sql = nodeSqlStorage();
  return parkedCards(sql, nodeTransaction(sql));
};

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const AGENT = path.join(import.meta.dirname, "fixtures/fake-acp-agent.mjs");

const INITIALIZE = {
  protocolVersion: 1,
  agentCapabilities: { loadSession: true, sessionCapabilities: { close: {}, fork: {}, resume: {} } },
  authMethods: [],
  agentInfo: { name: "@agentclientprotocol/claude-agent-acp", title: "Claude Agent", version: "0.106.0" },
};
const SESSION_NEW = {
  sessionId: "claude-session",
  modes: {
    currentModeId: "default",
    availableModes: ["default", "acceptEdits", "plan"].map((id) => ({ id, name: id })),
  },
  configOptions: [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: "default",
      options: ["default", "comm/claude-sonnet-5-5"].map((value) => ({ value, name: value })),
    },
  ],
};
const OPTIONS = [
  { optionId: "allow-once", name: "Yes", kind: "allow_once" },
  { optionId: "reject", name: "No", kind: "reject_once" },
];
const HOLD = {
  request: {
    method: "session/request_permission",
    params: {
      toolCall: {
        toolCallId: "tc-hold",
        kind: "execute",
        title: "execute ls",
        locations: [],
        rawInput: { command: "ls" },
      },
      options: OPTIONS,
    },
  },
};
const HOLD_OTHER = {
  request: {
    method: "session/request_permission",
    params: {
      toolCall: {
        toolCallId: "tc-other",
        kind: "execute",
        title: "execute ls",
        locations: [],
        rawInput: { command: "rm -rf /" },
      },
      options: OPTIONS,
    },
  },
};

const scriptedNativeCalls = () => {
  const recorder = nativeCallRecorder("acp");
  for (const step of [HOLD, HOLD_OTHER]) {
    recorder.observe(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: step.request.method,
        params: { sessionId: "s", ...step.request.params },
      }),
    );
  }
  return (_session: unknown, nativeId: string) => recorder.callOf(nativeId);
};

const layerTest = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

type Event = ProviderAdapter.ProviderAdapterV2Event;
let threads = 0;

const session = Effect.fn("session")(function* (
  wrap: Omit<WrapOptions, "sessions"> = {},
  prompts: ReadonlyArray<ReadonlyArray<unknown>> = [[HOLD]],
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3flare-cli-card-" });
  const scriptPath = path.join(cwd, "..", `${path.basename(cwd)}.script.json`);
  const logPath = path.join(cwd, "..", `${path.basename(cwd)}.log`);
  yield* fileSystem.writeFileString(
    scriptPath,
    yield* encodeJson({ initialize: INITIALIZE, sessionNew: SESSION_NEW, prompts }),
  );
  yield* fileSystem.writeFileString(logPath, "");
  const PATH = yield* Config.String("PATH").pipe(Config.withDefault(""));
  const spawn = Effect.fn("spawn")(function* (input: AcpAdapterV2RuntimeInput) {
    const {
      processEnvironment: _env,
      runtimePolicy: _policy,
      mcpServers: _mcp,
      acpMcpServers: _acp,
      httpMcpServers: _http,
      ...rest
    } = input;
    const context = yield* Layer.build(
      AcpSessionRuntime.layer({
        ...rest,
        spawn: {
          command: process.execPath,
          args: [AGENT],
          cwd: input.cwd,
          env: { PATH, FAKE_ACP_SCRIPT: scriptPath, FAKE_ACP_LOG: logPath },
          extendEnv: false,
        },
        authenticateOnAuthRequired: false,
        ownDetachedProcessGroup: true,
        processGroupPlatform: process.platform,
      }),
    );
    return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(Effect.provide(context));
  });
  const driver = ProviderDriverKind.make("claudeAgent");
  const instanceId = ProviderInstanceId.make("claudeAgent");
  const sessions: CliSessions = new Map();
  const adapter = wrapCliAdapter(
    yield* makeAcpAdapterV2(acpAdapterOptions(instanceId, acpFlavor("claude", driver, { spawn }), undefined)),
    { parkAfterMs: () => 0, ...wrap, sessions },
  );
  const threadId = ThreadId.make(`thread-card-${++threads}`);
  const modelSelection = { instanceId, model: "comm/claude-sonnet-5-5" } as const;
  const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: "approval-required",
    interactionMode: "default",
    cwd,
  });
  const runtime = yield* adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make(`session-card-${threads}`),
    modelSelection,
    runtimePolicy,
  });
  const queue = yield* Queue.unbounded<Event>();
  yield* runtime.events.pipe(
    Stream.runForEach((event) => Queue.offer(queue, event)),
    Effect.forkScoped,
  );
  const until = Effect.fn("until")(function* (predicate: (event: Event) => boolean) {
    while (true) {
      const event = yield* Queue.take(queue);
      if (predicate(event)) return event;
    }
  }, Effect.timeout("20 seconds"));
  const providerThread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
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
            result?: { outcome?: unknown };
          },
      );
  return {
    runtime,
    threadId,
    providerThread,
    instanceId,
    runtimePolicy,
    modelSelection,
    until,
    agentLog,
    session: [...sessions.values()][0]!,
  };
});

const test = <A, E>(body: Effect.Effect<A, E, Layer.Success<typeof layerTest> | import("effect/Scope").Scope>) =>
  Effect.runPromise(body.pipe(Effect.scoped, Effect.provide(layerTest)));

describe("Park-after exact-call security & ACP client capability fence", () => {
  const isPark = (event: Event) =>
    event.type === "runtime_request.updated" &&
    event.runtimeRequest.id.includes(":t3flare-park:") &&
    event.runtimeRequest.status === "pending";

  it("parks open cards, blocks agent self-approval, kills process, allows exact replay, and rejects same-title spoofed commands", () =>
    test(
      Effect.gen(function* () {
        const store = nodeParkedCards();
        let parkMs = 150;
        const recorded = new Map<string, Readonly<Record<string, unknown>>>();
        const harness = yield* session(
          {
            parkAfterMs: () => parkMs,
            parked: () => store,
            nativeCallOf: scriptedNativeCalls(),
            recordedAnswerOf: (id) => recorded.get(id),
          },
          [[HOLD], [HOLD], [HOLD_OTHER]],
        );
        const kills = { count: 0 };
        harness.session.process = {
          key: "proc-park",
          parkAfterMs: undefined,
          kill: () => {
            kills.count++;
          },
          turn: () => undefined,
          modelFailure: async () => null,
        } as unknown as ChannelProcess;

        const sendTurn = (ordinal: number, messageId?: string, text?: string) =>
          Effect.gen(function* () {
            const input = makeTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              instanceId: harness.instanceId,
              runtimePolicy: harness.runtimePolicy,
              now: yield* DateTime.now,
              modelSelection: harness.modelSelection,
              ordinal,
              ...(text === undefined ? {} : { messageText: text }),
            });
            yield* harness.runtime.startTurn(
              messageId === undefined
                ? input
                : { ...input, message: { ...input.message, messageId: MessageId.make(messageId) } },
            );
          });

        yield* sendTurn(1);
        yield* harness.until(
          (event) => event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
        );
        const held = yield* Effect.promise(() =>
          approveCliTool({
            thread: harness.threadId,
            askId: "ask-park",
            title: "Allow fixture: fixture_note?",
            summary: 'fixture_note {"line":"x"}',
            detail: "fixture: fixture_note",
            call: { tool: "fixture/fixture_note", argsHash: "h1" },
          }),
        ).pipe(Effect.forkScoped);

        const parks: Array<OrchestrationV2RuntimeRequest> = [];
        for (let index = 0; index < 2; index++) {
          const event = yield* harness.until(isPark);
          if (event.type === "runtime_request.updated") parks.push(event.runtimeRequest);
        }
        expect((yield* Fiber.join(held)).approved).toBe(false);
        yield* harness.until((event) => event.type === "turn.terminal");
        expect(kills.count).toBe(1);

        const records = parks.map((request) => store.get(request.id)!);
        const tool = records.find((r) => r.kind === "tool")!;
        const native = records.find((r) => r.kind === "native")!;
        expect(native.call).toEqual({
          tool: "command",
          argsHash: yield* Effect.promise(() =>
            argsHashOf({ name: "execute ls", kind: "execute", rawInput: { command: "ls" } }),
          ),
        });

        expect(
          refuseOwnerOnly(
            yield* encodeJson({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: {
                name: "t3_pending_request",
                arguments: { action: "respond", requestId: tool.id, answers: { decision: "Allow" } },
              },
            }),
          ),
        ).toContain(PARKED_OWNER_ONLY_REFUSAL);

        // Exact repeated `ls` auto-allows once.
        parkMs = 0;
        recorded.set(native.id, { decision: "Allow" });
        yield* sendTurn(2, `async-answer:${native.id}`, "Allow");
        const done = yield* harness.until((event) => event.type === "turn.terminal");
        expect(done.type === "turn.terminal" && done.status).toBe("completed");
        const outcomes = () =>
          harness
            .agentLog()
            .filter((e) => e.answered === "session/request_permission")
            .map((e) => e.result?.outcome);
        expect(outcomes()).toEqual([{ outcome: "cancelled" }, { outcome: "selected", optionId: "allow-once" }]);

        // Spoofed `rm -rf /` under identical title `"execute ls"` must NOT match `ls`'s allowance.
        store.park({ ...native, id: `${native.id}-2` });
        store.answer(`${native.id}-2`, "accept");
        yield* sendTurn(3);
        const spoofed = yield* harness.until(
          (event) =>
            event.type === "runtime_request.updated" &&
            event.runtimeRequest.status === "pending" &&
            !event.runtimeRequest.id.includes(":t3flare-"),
        );
        if (spoofed.type !== "runtime_request.updated") throw new Error("expected permission prompt");
        yield* harness.runtime.respondToRuntimeRequest({ requestId: spoofed.runtimeRequest.id, decision: "decline" });
        yield* harness.until((event) => event.type === "turn.terminal");
        expect(outcomes().at(-1)).toEqual({ outcome: "selected", optionId: "reject" });

        // Never advertise client terminals to ACP agents.
        expect(
          "clientTerminals" in
            acpAdapterOptions(
              ProviderInstanceId.make("claudeAgent"),
              acpFlavor("claude", ProviderDriverKind.make("claudeAgent"), {}),
              undefined,
            ),
        ).toBe(false);
        const initialize = harness.agentLog().find((entry) => entry.received === "initialize");
        expect((initialize?.params?.clientCapabilities as { terminal?: boolean } | undefined)?.terminal).toBe(false);
      }),
    ));
});
