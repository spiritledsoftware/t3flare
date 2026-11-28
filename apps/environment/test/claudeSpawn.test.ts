// SPI-1168: the spawner's Claude Code wiring (`spawnCli` for `claude-agent-acp`). With an Anthropic Messages endpoint
// that lists a model, the process runs on the model relay (its handle asked for those endpoints); with none, it is
// refused, saying so (SPI-1176).
import type { ModelEndpoints } from "@t3flare/models/endpoints";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as ChildProcess from "effect/process/ChildProcess";
import * as Stream from "effect/Stream";
import { afterEach, describe, expect, it, vi } from "vitest";

import { bindEnvironmentServices, type EnvironmentServices } from "../src/agents/bindings.ts";
import { spawnCli } from "../src/agents/cliProcess.ts";
import type { ChannelStart } from "../src/agents/processChannel.ts";
import type { CliSignInBundle } from "../src/credentials/cliSignIn.ts";
import { CliSpawn, type CliSession, type CliSessions, wrapCliAdapter } from "../src/provider/cli/wrapper.ts";

const model = (id: string) => ({
  id,
  name: id,
  reasoning: false,
  input: ["text" as const],
  contextWindow: 1,
  maxTokens: 1,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  known: false,
});
const anthropic = (id: string, models: ReadonlyArray<string>) => ({
  id,
  label: id,
  api: "anthropic-messages" as const,
  baseUrl: `https://${id}.example`,
  auth: "api-key" as const,
  headers: {},
  models: models.map(model),
});

const started: Array<ChannelStart> = [];
const bind = (options: { readonly endpoints: ModelEndpoints; readonly claudeSignIn?: CliSignInBundle | undefined }) =>
  bindEnvironmentServices({
    workspaces: {
      list: () => [],
      resolve: (id: string) => (id === "demo" ? { id } : undefined),
      get: () => undefined,
      worktreesOf: () => [],
    },
    agents: {
      WORKSPACES: {
        idFromName: (name: string) => name,
        get: () => ({ takeEnvironmentSkills: async (hash: string) => ({ taken: false, hash }) }),
      },
    },
    environmentSkills: () => ({ hash: () => undefined }),
    modelEndpoints: () => options.endpoints,
    ...(options.claudeSignIn === undefined
      ? {}
      : {
          cliSignIns: {
            available: true,
            has: () => true,
            status: () => ({
              signedIn: true,
              updatedAt: 1,
              fileCount: Object.keys(options.claudeSignIn!.files).length,
            }),
            load: async () => options.claudeSignIn,
            save: async () => undefined,
            delete: async () => false,
            list: () => [],
          },
        }),
    faults: false,
    relayServers: () => [],
    processes: {
      newKey: () => "proc-1",
      start: async (input: ChannelStart) => {
        started.push(input);
        return {
          cli: input.cli,
          pid: 1,
          running: true,
          exit: new Promise(() => undefined),
          kill: () => undefined,
          turn: () => undefined,
          write: async () => undefined,
          closeStdin: async () => undefined,
          stdout: (async function* () {})(),
          stderr: (async function* () {})(),
        };
      },
    },
  } as unknown as EnvironmentServices);

const spawnClaude = (session?: CliSession) =>
  Effect.runPromiseExit(
    spawnCli(ChildProcess.make("claude-agent-acp", [], { cwd: "/w/demo" }) as ChildProcess.StandardCommand).pipe(
      Effect.provideService(CliSpawn, session),
      Effect.scoped,
    ),
  );
const settingsOf = (start: ChannelStart) =>
  JSON.parse(start.files?.find((file) => file.path.endsWith("/managed-settings.json"))?.text ?? "{}") as {
    apiKeyHelper: string;
    availableModels: Array<string>;
    env: Record<string, string>;
  };

afterEach(() => {
  started.length = 0;
  vi.restoreAllMocks();
});

describe("spawnCli for Claude Code", () => {
  it("runs it on the Anthropic Messages endpoints through the relay", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    bind({ endpoints: { revision: 1, endpoints: [anthropic("comm", ["claude-haiku-5-5"]), anthropic("empty", [])] } });
    expect((await spawnClaude())._tag).toBe("Success");
    const start = started[0]!;
    expect(start.modelRelay).toEqual(["comm"]);
    expect(start.env.ANTHROPIC_BASE_URL).toBe("http://computer.internal/t3flare/model/_");
    expect(settingsOf(start)).toMatchObject({
      apiKeyHelper: "/opt/t3flare/bin/t3flare-claude-handle",
      availableModels: ["comm/claude-haiku-5-5"],
    });
  });

  it("refuses it without an endpoint for its API, saying so and where to add one (SPI-1176)", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    bind({ endpoints: { revision: 1, endpoints: [anthropic("empty", [])] } });
    const exit = await spawnClaude();
    expect(exit._tag).toBe("Failure");
    expect(String(exit._tag === "Failure" ? exit.cause : "")).toContain(
      "Claude Code has no Model endpoint to run on: it needs one that speaks Anthropic Messages and that lists a model",
    );
    expect(started).toEqual([]);
  });

  it("launches in direct CLI sign-in mode with authFiles and switches to relay mode for a relay Model endpoint slug", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const authFiles = {
      "claude/.credentials.json": Buffer.from('{"claudeAiOauth":{"accessToken":"opaque"}}').toString("base64"),
    };
    bind({
      endpoints: { revision: 1, endpoints: [anthropic("comm", ["claude-haiku-5-5"])] },
      claudeSignIn: { files: authFiles },
    });

    const makeSession = (model: string): CliSession => ({
      thread: "thread-1",
      process: undefined,
      runtimeMode: undefined,
      interactionMode: undefined,
      workspace: "demo",
      turnActive: false,
      limitFiber: undefined,
      toolHandle: "h",
      model,
    });

    const directSession = makeSession("claude-sonnet-5-5");
    expect((await spawnClaude(directSession))._tag).toBe("Success");
    expect(directSession.directCliSignIn).toBe(true);
    expect(started[0]?.authFiles).toEqual(authFiles);
    expect(started[0]?.modelRelay).toBeUndefined();
    expect(settingsOf(started[0]!)).toMatchObject({ apiKeyHelper: "", allowedProviders: ["anthropic"] });

    const relaySession = makeSession("comm/claude-haiku-5-5");
    expect((await spawnClaude(relaySession))._tag).toBe("Success");
    expect(relaySession.directCliSignIn).toBe(false);
    expect(started[1]?.authFiles).toBeUndefined();
    expect(started[1]?.modelRelay).toEqual(["comm"]);
    expect(settingsOf(started[1]!).apiKeyHelper).toBe("/opt/t3flare/bin/t3flare-claude-handle");
  });

  it("provides CliSpawn on ensureThread/startTurn restarts and updates session.model on mid-session switches (SPI-1466)", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const authFiles = {
      "claude/.credentials.json": Buffer.from('{"claudeAiOauth":{"accessToken":"opaque"}}').toString("base64"),
    };
    bind({
      endpoints: { revision: 1, endpoints: [anthropic("comm", ["claude-haiku-5-5"])] },
      claudeSignIn: { files: authFiles },
    });

    const driver = ProviderDriverKind.make("claudeAgent");
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const providerSessionId = ProviderSessionId.make("ps-1");
    const providerThreadId = ProviderThreadId.make("pt-1");
    const threadId = ThreadId.make("thread-1");
    const seenSessions: Array<{ where: string; model: string | undefined; direct: boolean | undefined }> = [];

    const spawnInside = Effect.fn("spawnInside")(function* (where: string) {
      yield* spawnCli(
        ChildProcess.make("claude-agent-acp", [], { cwd: "/w/demo" }) as ChildProcess.StandardCommand,
      ).pipe(Effect.scoped);
      const current = yield* CliSpawn;
      seenSessions.push({ where, model: current?.model, direct: current?.directCliSignIn });
    });

    const innerAdapter = {
      instanceId,
      driver,
      getCapabilities: () => Effect.succeed({} as never),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
      openSession: Effect.fn("openSession")(function* () {
        yield* spawnInside("openSession");
        return {
          providerSession: { id: providerSessionId, capabilities: {} } as never,
          events: Stream.empty,
          ensureThread: Effect.fn("ensureThread")(function* () {
            yield* spawnInside("ensureThread");
            return { id: providerThreadId } as never;
          }),
          resumeThread: () => Effect.succeed({ id: providerThreadId } as never),
          applyModelSelection: () => Effect.void,
          startTurn: () => spawnInside("startTurn"),
          steerTurn: () => spawnInside("steerTurn"),
          compactThread: () => spawnInside("compactThread"),
          resumeTurn: () => spawnInside("resumeTurn"),
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: () => Effect.void,
          forkThread: Effect.fn("forkThread")(function* () {
            yield* spawnInside("forkThread");
            return { id: providerThreadId } as never;
          }),
          rollbackThread: () =>
            Effect.succeed({ providerThread: { id: providerThreadId }, messages: [], runtimeRequests: [] } as never),
        } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime;
      }),
    } as unknown as ProviderAdapter.ProviderAdapterV2["Service"];

    const sessions: CliSessions = new Map();
    const wrapped = wrapCliAdapter(innerAdapter, {
      sessions,
      takeEnvironmentSkills: () => Effect.void,
      turnLimitMs: () => 0,
    });

    // 1. Relay thread: openSession -> ensureThread restart -> startTurn restart WITHOUT modelSelection keeps relay mode & zero authFiles.
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* wrapped.openSession({
            providerSessionId,
            threadId,
            modelSelection: { provider: driver, model: "comm/claude-haiku-5-5" },
            runtimePolicy: { cwd: "/w/demo", runtimeMode: "approval-required", interactionMode: "default" },
          } as never);
          yield* runtime.ensureThread({ threadId, cwd: "/w/demo" } as never);
          yield* runtime.startTurn({
            threadId,
            runId: RunId.make("run-1"),
            rootNodeId: "node-1" as never,
            providerThread: { id: providerThreadId } as never,
            providerTurnOrdinal: 1,
            runtimePolicy: { cwd: "/w/demo", runtimeMode: "approval-required", interactionMode: "default" },
            message: { messageId: "msg-1", text: "hi", attachments: [] },
          } as never);
        }),
      ),
    );
    expect(seenSessions).toEqual([
      { where: "openSession", model: "comm/claude-haiku-5-5", direct: false },
      { where: "ensureThread", model: "comm/claude-haiku-5-5", direct: false },
      { where: "startTurn", model: "comm/claude-haiku-5-5", direct: false },
    ]);
    expect(started.map((s) => ({ relay: s.modelRelay, auth: s.authFiles !== undefined }))).toEqual([
      { relay: ["comm"], auth: false },
      { relay: ["comm"], auth: false },
      { relay: ["comm"], auth: false },
    ]);

    // 2. CLI sign-in thread: startTurn restart preserves directCliSignIn=true and updates session.model on mid-session model switch.
    seenSessions.length = 0;
    started.length = 0;
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* wrapped.openSession({
            providerSessionId,
            threadId,
            modelSelection: { provider: driver, model: "claude-sonnet-5-5" },
            runtimePolicy: { cwd: "/w/demo", runtimeMode: "approval-required", interactionMode: "default" },
          } as never);
          yield* runtime.applyModelSelection!({
            providerThread: { id: providerThreadId } as never,
            modelSelection: { instanceId, model: "claude-opus-5-5" },
          });
          expect(sessions.get(providerSessionId)?.model).toBe("claude-opus-5-5");
          yield* runtime.startTurn({
            threadId,
            runId: RunId.make("run-2"),
            rootNodeId: "node-2" as never,
            providerThread: { id: providerThreadId } as never,
            providerTurnOrdinal: 2,
            modelSelection: { provider: driver, model: "claude-haiku-5-5" },
            runtimePolicy: { cwd: "/w/demo", runtimeMode: "approval-required", interactionMode: "default" },
            message: { messageId: "msg-2", text: "next", attachments: [] },
          } as never);
          expect(sessions.get(providerSessionId)?.model).toBe("claude-haiku-5-5");
          yield* runtime.steerTurn({
            threadId,
            runId: RunId.make("run-2"),
            providerThread: { id: providerThreadId } as never,
            providerTurnId: "pturn-1" as never,
            modelSelection: { instanceId, model: "claude-sonnet-5-5" },
            message: { messageId: "msg-3", text: "steer", attachments: [] },
          } as never);
          expect(sessions.get(providerSessionId)?.model).toBe("claude-sonnet-5-5");
          yield* runtime.forkThread({
            sourceProviderThread: { id: providerThreadId } as never,
            targetThreadId: ThreadId.make("thread-2"),
            modelSelection: { instanceId, model: "claude-opus-5-5" },
          });
          expect(sessions.get(providerSessionId)?.model).toBe("claude-opus-5-5");
          yield* runtime.compactThread!({
            threadId,
            runId: RunId.make("run-3"),
            rootNodeId: "node-3" as never,
            providerThread: { id: providerThreadId } as never,
            providerTurnOrdinal: 3,
            runtimePolicy: { cwd: "/w/demo", runtimeMode: "approval-required", interactionMode: "default" },
            message: { messageId: "msg-4", text: "", attachments: [] },
          } as never);
          yield* runtime.resumeTurn!({
            threadId,
            runId: RunId.make("run-4"),
            rootNodeId: "node-4" as never,
            providerThread: { id: providerThreadId } as never,
            providerTurnOrdinal: 4,
            runtimePolicy: { cwd: "/w/demo", runtimeMode: "approval-required", interactionMode: "default" },
            messageId: "msg-5" as never,
          } as never);
        }),
      ),
    );
    expect(seenSessions).toEqual([
      { where: "openSession", model: "claude-sonnet-5-5", direct: true },
      { where: "startTurn", model: "claude-haiku-5-5", direct: true },
      { where: "steerTurn", model: "claude-sonnet-5-5", direct: true },
      { where: "forkThread", model: "claude-opus-5-5", direct: true },
      { where: "compactThread", model: "claude-opus-5-5", direct: true },
      { where: "resumeTurn", model: "claude-opus-5-5", direct: true },
    ]);
    expect(started.every((s) => s.modelRelay === undefined && s.authFiles !== undefined)).toBe(true);
  });
});
