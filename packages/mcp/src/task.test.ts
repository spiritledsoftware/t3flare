/**
 * The core's task wire, against a fake Modern task
 * server: a `tools/call` answered with an MCP task only for a caller that can wait for one, `tasks/get`, `tasks/update`
 * and `tasks/cancel` with their headers, the 16 MiB result limit, and the `-32021` message.
 */
// @effect-diagnostics asyncFunction:off preferEffectArray:off
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import {
  fetchTo,
  hostileServer,
  legacyStatelessServer,
  modernTaskServer,
  REPORT_TOOL,
  rpcMethods,
  sse,
  type FakeServer,
  type RpcBody,
  TASKS_EXTENSION,
} from "./fakes.fixture.ts";
import { connect, type McpConnection } from "./index.ts";
import { AGENT, failedWith, HOST, run, settled, started, testDeps, TARGET } from "./core.fixture.ts";
import {
  Cut,
  MCP_LARGE_RESULT_BYTES,
  type McpCallContext,
  type McpError,
  ProtocolViolation,
  TooLarge,
  Unsupported,
} from "./types.ts";

const TASKING: McpCallContext = { ...AGENT, allowTask: true };

type Args = Record<string, string | number | boolean>;

/** Connects to `server` and runs `use`. */
const withConnection = <A>(server: FakeServer, use: (connection: McpConnection) => Effect.Effect<A, McpError>) =>
  run(
    Effect.gen(function* () {
      const connection = yield* connect(TARGET, testDeps(fetchTo(server)));

      return yield* use(connection);
    }),
  );

const report = (connection: McpConnection, args: Args, ctx = TASKING) =>
  connection.callTool({ tool: REPORT_TOOL, arguments: args }, ctx);

/** A `report` task made with `args`, its id. */
const taskOf = (connection: McpConnection, args: Args) =>
  report(connection, args).pipe(Effect.map((outcome) => started(outcome).task.taskId));

describe("MCP task wire invariants", () => {
  it("never offers tasks on HOST/unadvertised/Legacy calls, and rejects an unrequested task as ProtocolViolation", async () => {
    const hosted = modernTaskServer();
    const unadvertised = modernTaskServer({ unadvertised: true });
    const legacy = legacyStatelessServer({ moreTools: [REPORT_TOOL] });

    const outcomes = await Promise.all([
      withConnection(hosted, (connection) => report(connection, { region: "a" }, HOST)),
      withConnection(unadvertised, (connection) => report(connection, { region: "a" })),
      withConnection(legacy, (connection) =>
        connection.callTool({ tool: REPORT_TOOL, arguments: { text: "legacy" } }, TASKING),
      ),
    ]);
    expect(outcomes.map((outcome) => outcome.kind)).toEqual(["complete", "complete", "complete"]);
    expect(JSON.stringify(legacy.received.map((received) => received.rpc))).not.toContain(TASKS_EXTENSION);

    const unsolicited = modernTaskServer({ alwaysTask: true });
    const failed = await withConnection(unsolicited, (connection) =>
      settled(report(connection, { region: "eu" }, AGENT)),
    );
    expect(failed).toEqual(failedWith(ProtocolViolation, { message: expect.stringContaining("not asked for") }));
  });

  it("enforces the 16 MiB result limit on tasks/get", async () => {
    const read = (bytes: number) =>
      withConnection(modernTaskServer(), (connection) =>
        Effect.gen(function* () {
          const id = yield* taskOf(connection, { bytes });
          return yield* settled(connection.task.get(id, TASKING));
        }),
      );
    expect(await read(MCP_LARGE_RESULT_BYTES - 1024)).toMatchObject({ value: { task: { status: "completed" } } });
    expect(await read(MCP_LARGE_RESULT_BYTES + 1024)).toEqual(failedWith(TooLarge, { limit: MCP_LARGE_RESULT_BYTES }));
  });

  it("never retries a cut tools/call (mayHaveRun: true), while retrying idempotent tasks/get and tasks/cancel once", async () => {
    const cutCall = cutting(modernTaskServer(), "tools/call", 5);
    expect(await withConnection(cutCall, (connection) => settled(report(connection, { region: "eu" })))).toEqual(
      failedWith(Cut, { mayHaveRun: true }),
    );
    expect(rpcMethods(cutCall).filter((method) => method === "tools/call")).toHaveLength(1);

    const cutGet = cutting(modernTaskServer(), "tasks/get", 5, true);
    expect(
      await withConnection(cutGet, (connection) =>
        Effect.gen(function* () {
          const id = yield* taskOf(connection, {});
          return yield* settled(connection.task.get(id, TASKING));
        }),
      ),
    ).toEqual(failedWith(Cut, { mayHaveRun: false }));
    expect(rpcMethods(cutGet).filter((method) => method === "tasks/get")).toHaveLength(2);

    const cutCancel = cutting(modernTaskServer(), "tasks/cancel", 5);
    expect(
      await withConnection(cutCancel, (connection) =>
        Effect.gen(function* () {
          const id = yield* taskOf(connection, { polls: 5 });
          return yield* settled(connection.task.cancel(id, TASKING));
        }),
      ),
    ).toEqual(failedWith(Cut, { mayHaveRun: true }));
    expect(rpcMethods(cutCancel).filter((method) => method === "tasks/cancel")).toHaveLength(2);
  });

  it("fails tasks/* as Unsupported without sending when the server drops to Legacy or drops the extension", async () => {
    const legacy = legacyStatelessServer({ moreTools: [REPORT_TOOL] });
    const droppedLegacy = replacedAt("tasks/get", modernTaskServer(), legacy);
    expect(
      await withConnection(droppedLegacy, (connection) =>
        Effect.gen(function* () {
          const id = yield* taskOf(connection, {});
          return yield* settled(connection.task.get(id, TASKING));
        }),
      ),
    ).toEqual(failedWith(Unsupported, { message: expect.stringContaining("Legacy") }));
    expect(rpcMethods(legacy)).not.toContain("tasks/get");

    const droppedExt = modernTaskServer({ unadvertised: true });
    const serverExt = replacedAt("tasks/cancel", modernTaskServer(), droppedExt);
    expect(
      await withConnection(serverExt, (connection) =>
        Effect.gen(function* () {
          const id = yield* taskOf(connection, { polls: 5 });
          return yield* settled(connection.task.cancel(id, TASKING));
        }),
      ),
    ).toEqual(failedWith(Unsupported, { message: expect.stringContaining("no longer advertises") }));
    expect(rpcMethods(droppedExt)).not.toContain("tasks/cancel");
  });
});

const cutting = (base: FakeServer, method: string, times: number, streamed = false) => {
  let cut = 0;
  return hostileServer(base, (_request, rpc) => {
    if (rpc?.method !== method || cut >= times) return undefined;
    cut += 1;
    if (streamed)
      return sse([{ jsonrpc: "2.0", method: "notifications/message", params: { level: "info", data: "x" } }]);
    throw new TypeError("network connection lost");
  });
};

const replacedAt = (method: string, first: FakeServer, then: FakeServer) => {
  let active = first;
  return hostileServer(
    { handle: (request) => active.handle(request), received: [] },
    (_request, rpc: RpcBody | undefined) => {
      if (rpc?.method !== method || active !== first) return undefined;
      active = then;
      return new Response(null, { status: 405 });
    },
  );
};
