// @effect-diagnostics globalDate:off globalTimers:off
// Unit tests for DO WebSocket hibernation, RPC frame classification, idle-socket parking,
// HTTP response stream abortion on shutdown, and the idle-polling Shadows.
import type { DurableObjectState, WebSocket as CfWebSocket } from "@cloudflare/workers-types/index.ts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import { describe, expect, it, vi } from "vitest";

import { SweepWake } from "../src/agents/sweepWake.ts";
import * as Idle from "../src/host/idle.ts";
import {
  classifyRpcClientFrame,
  HibernatingSocketHub,
  voidRpcSuccessExit,
  WS_PING_FRAME,
  WS_PONG_FRAME,
  WS_WAKE_CLOSE_CODE,
} from "../src/platform/hibernatingSockets.ts";
import * as DoHttpServer from "../src/platform/httpServer.ts";
import * as HeapAttributionShadow from "../src/shadows/heapAttribution.ts";
import * as SocketHeartbeatShadow from "../src/shadows/socketHeartbeat.ts";
import * as WatchDirectoryShadow from "../src/shadows/watchDirectoryReplacements.ts";
import { nodeSqlStorage } from "./nodeSqlStorage.ts";

interface FakeSocket {
  readonly ws: CfWebSocket;
  readonly sent: Array<string | ArrayBuffer | ArrayBufferView>;
  closed: { code?: number; reason?: string } | null;
  attachment: unknown;
}

const fakeSocket = (): FakeSocket => {
  const state: FakeSocket = {
    sent: [],
    closed: null,
    attachment: null,
    ws: null as unknown as CfWebSocket,
  };
  const ws = {
    send: (data: string | ArrayBuffer | ArrayBufferView) => {
      state.sent.push(data);
    },
    close: (code?: number, reason?: string) => {
      state.closed = { ...(code === undefined ? {} : { code }), ...(reason === undefined ? {} : { reason }) };
    },
    serializeAttachment: (value: unknown) => {
      state.attachment = value;
    },
    deserializeAttachment: () => state.attachment,
  } as unknown as CfWebSocket;
  return Object.assign(state, { ws });
};

const fakeCtx = () => {
  const accepted = new Map<CfWebSocket, Array<string>>();
  let autoResponse: unknown = null;
  const ctx = {
    acceptWebSocket: (ws: CfWebSocket, tags: Array<string> = []) => {
      accepted.set(ws, tags);
    },
    getWebSockets: (tag?: string) =>
      [...accepted.entries()].filter(([, tags]) => tag === undefined || tags.includes(tag)).map(([ws]) => ws),
    getTags: (ws: CfWebSocket) => accepted.get(ws) ?? [],
    setWebSocketAutoResponse: (pair: unknown) => {
      autoResponse = pair;
    },
    getWebSocketAutoResponse: () => autoResponse,
  } as unknown as DurableObjectState;
  return {
    ctx,
    accepted,
    drop: (ws: CfWebSocket) => accepted.delete(ws),
  };
};

const t3Tables = () => {
  const sql = nodeSqlStorage();
  sql.exec("CREATE TABLE orchestration_v2_projection_runs (run_id TEXT, status TEXT)");
  sql.exec("CREATE TABLE orchestration_v2_projection_provider_sessions (session_id TEXT, status TEXT)");
  sql.exec("CREATE TABLE orchestration_v2_effect_outbox (effect_id TEXT, status TEXT, available_at TEXT)");
  sql.exec("CREATE TABLE scheduled_tasks (task_id TEXT, enabled INTEGER, next_run_at TEXT)");
  sql.exec("CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, payload_json TEXT, deleted_at TEXT)");
  sql.exec(
    "CREATE TABLE orchestration_v2_projection_subagents (thread_id TEXT, subagent_id TEXT, origin TEXT, child_thread_id TEXT, payload_json TEXT)",
  );
  sql.exec(
    "CREATE TABLE peer_environment_links (environment_id TEXT PRIMARY KEY, last_reached_at TEXT, last_error TEXT)",
  );
  return sql;
};

describe("classifyRpcClientFrame", () => {
  it("distinguishes pings, control frames, idle vs active client activity reports, and real RPCs", () => {
    expect(classifyRpcClientFrame(WS_PING_FRAME)).toEqual({ kind: "ping" });
    expect(classifyRpcClientFrame('{"_tag":"Pong"}')).toEqual({ kind: "control" });
    expect(classifyRpcClientFrame('{"_tag":"Ack","requestId":"1"}')).toEqual({ kind: "control" });
    expect(classifyRpcClientFrame('{"_tag":"Interrupt","requestId":"1"}')).toEqual({ kind: "control" });
    expect(classifyRpcClientFrame('{"_tag":"Eof"}')).toEqual({ kind: "control" });

    // Background / untouched overnight window: idle.
    expect(
      classifyRpcClientFrame(
        JSON.stringify({
          _tag: "Request",
          id: "7",
          tag: "server.reportClientActivity",
          payload: { visible: false, focused: false, recentlyInteracted: false },
          headers: [],
        }),
      ),
    ).toEqual({ kind: "client-activity", id: "7", active: false });

    // Visible & focused window left untouched past 45 s: still idle.
    expect(
      classifyRpcClientFrame(
        JSON.stringify({
          _tag: "Request",
          id: 8,
          tag: "server.reportClientActivity",
          payload: { visible: true, focused: true, recentlyInteracted: false },
          headers: [],
        }),
      ),
    ).toEqual({ kind: "client-activity", id: 8, active: false });

    // Visible window with recent user input: active.
    expect(
      classifyRpcClientFrame(
        JSON.stringify({
          _tag: "Request",
          id: "9",
          tag: "server.reportClientActivity",
          payload: { visible: true, focused: true, recentlyInteracted: true },
          headers: [],
        }),
      ),
    ).toEqual({ kind: "client-activity", id: "9", active: true });

    // Any other RPC, binary frame, or malformed JSON counts as real RPC activity.
    expect(
      classifyRpcClientFrame(JSON.stringify({ _tag: "Request", id: "10", tag: "server.probe", payload: {} })),
    ).toEqual({ kind: "rpc" });
    expect(classifyRpcClientFrame(new ArrayBuffer(4))).toEqual({ kind: "rpc" });
    expect(classifyRpcClientFrame("{not-json")).toEqual({ kind: "rpc" });
  });

  it("encodes voidRpcSuccessExit as a valid Effect RPC JSON Exit frame", () => {
    const wire = voidRpcSuccessExit("42");
    const decoded = RpcSerialization.json.makeUnsafe().decode(wire);
    expect(decoded).toEqual([{ _tag: "Exit", requestId: "42", exit: { _tag: "Success", value: null } }]);
  });
});

describe("HibernatingSocketHub", () => {
  it("tracks activity only on real RPCs, detaches RPC sockets cleanly for hibernation, and handles hibernated messages without waking", () => {
    const { ctx, drop } = fakeCtx();
    const events: Array<string> = [];
    const hub = new HibernatingSocketHub(ctx, {
      onRpcOpened: () => events.push("rpc-open"),
      onRpcClosed: () => events.push("rpc-close"),
      onRpcDetached: () => events.push("rpc-detach"),
      onRpcActivity: () => events.push("rpc-activity"),
      onPreviewOpened: () => events.push("preview-open"),
      onPreviewClosed: () => events.push("preview-close"),
    });

    const rpc = fakeSocket();
    const bridged = hub.accept(rpc.ws, "rpc");
    expect(events).toEqual(["rpc-open"]);
    expect(rpc.attachment).toEqual({ kind: "rpc", hibernating: false });

    const effectMessages: Array<unknown> = [];
    const effectCloses: Array<unknown> = [];
    bridged.addEventListener("message", (e: Event) => effectMessages.push((e as MessageEvent).data));
    bridged.addEventListener("close", (e: Event) => effectCloses.push(e));

    // While live: Ping and idle reportClientActivity reach Effect but do NOT bump rpc-activity.
    const idleReport = JSON.stringify({
      _tag: "Request",
      id: "1",
      tag: "server.reportClientActivity",
      payload: { visible: false, focused: false, recentlyInteracted: false },
    });
    hub.onMessage(rpc.ws, WS_PING_FRAME);
    hub.onMessage(rpc.ws, idleReport);
    expect(events).toEqual(["rpc-open"]);
    expect(effectMessages).toEqual([WS_PING_FRAME, idleReport]);

    // Real RPC bumps rpc-activity.
    const realRpc = JSON.stringify({ _tag: "Request", id: "2", tag: "projects.list", payload: {} });
    hub.onMessage(rpc.ws, realRpc);
    expect(events).toEqual(["rpc-open", "rpc-activity"]);

    // Detaching for hibernation notifies Effect of close WITHOUT closing the real Cloudflare WebSocket.
    expect(hub.detachRpcSocketsForHibernation()).toBe(1);
    expect(rpc.closed).toBeNull();
    expect(rpc.attachment).toEqual({ kind: "rpc", hibernating: true });
    expect(effectCloses).toHaveLength(1);
    expect(hub.hibernatingCount()).toBe(1);
    expect(events).toEqual(["rpc-open", "rpc-activity", "rpc-detach"]);

    // Teardown writes/closes from Effect after detach must not touch the real socket.
    bridged.send("late-frame");
    bridged.close(1000, "teardown");
    expect(rpc.sent).toEqual([]);
    expect(rpc.closed).toBeNull();

    // While hibernated: Ping -> Pong, Ack -> ignored, idle reportClientActivity -> void Exit, socket stays open.
    hub.onMessage(rpc.ws, WS_PING_FRAME);
    hub.onMessage(rpc.ws, '{"_tag":"Ack","requestId":"9"}');
    hub.onMessage(
      rpc.ws,
      JSON.stringify({
        _tag: "Request",
        id: "3",
        tag: "server.reportClientActivity",
        payload: { visible: true, focused: true, recentlyInteracted: false },
      }),
    );
    expect(rpc.sent).toEqual([WS_PONG_FRAME, voidRpcSuccessExit("3")]);
    expect(rpc.closed).toBeNull();

    // Active user return (`visible && recentlyInteracted`) closes with 1012 so client reconnects cleanly.
    hub.onMessage(
      rpc.ws,
      JSON.stringify({
        _tag: "Request",
        id: "4",
        tag: "server.reportClientActivity",
        payload: { visible: true, focused: true, recentlyInteracted: true },
      }),
    );
    expect(rpc.closed).toEqual({ code: WS_WAKE_CLOSE_CODE, reason: "Environment waking" });
    drop(rpc.ws);
  });

  it("closes hibernated sockets on wake without touching newly connected live sockets or preview sockets", () => {
    const { ctx } = fakeCtx();
    const hub = new HibernatingSocketHub(ctx, {
      onRpcOpened: () => undefined,
      onRpcClosed: () => undefined,
      onRpcDetached: () => undefined,
      onRpcActivity: () => undefined,
      onPreviewOpened: () => undefined,
      onPreviewClosed: () => undefined,
    });

    const parked = fakeSocket();
    hub.accept(parked.ws, "rpc");
    hub.detachRpcSocketsForHibernation();

    const live = fakeSocket();
    hub.accept(live.ws, "rpc");

    const preview = fakeSocket();
    hub.accept(preview.ws, "preview");

    // Preview sockets are not detached by detachRpcSocketsForHibernation, and live sockets are untouched by closeHibernatedSockets.
    expect(hub.closeHibernatedSockets("Environment woke")).toBe(1);
    expect(parked.closed).toEqual({ code: WS_WAKE_CLOSE_CODE, reason: "Environment woke" });
    expect(live.closed).toBeNull();
    expect(preview.closed).toBeNull();
  });
});

describe("Idle verdict with hibernatable RPC sockets", () => {
  it("allows idle hibernation when only idle RPC sockets are open, while active preview sockets still hold awake", () => {
    const sql = t3Tables();
    const now = new Date("2026-12-07T12:00:00.000Z");
    Object.assign(Idle.activity, {
      sockets: 0,
      rpcSockets: 1,
      inFlight: 0,
      adminInFlight: 0,
      idleSince: now.getTime() - 120_000,
    });
    expect(Idle.idleVerdict(sql, now).reset).toBe(true);

    // Real RPC activity postpones hibernation.
    vi.useFakeTimers({ now });
    try {
      Idle.activityTouched();
    } finally {
      vi.useRealTimers();
    }
    expect(Idle.idleVerdict(sql, now)).toEqual({ reset: false, why: "not idle long enough" });

    // A non-hibernatable preview socket still prevents idle reset even after idleAfterMs.
    Object.assign(Idle.activity, {
      sockets: 1,
      rpcSockets: 0,
      idleSince: now.getTime() - 120_000,
    });
    expect(Idle.idleVerdict(sql, now)).toEqual({ reset: false, why: "1 client sockets" });
    Object.assign(Idle.activity, { sockets: 0, rpcSockets: 0 });
  });
});

describe("DoHttpServer stream abortion on shutdown", () => {
  it("aborts open streaming HTTP responses (SSE) when abortStreams() is called", async () => {
    const made = DoHttpServer.make();
    const route = HttpRouter.add(
      "GET",
      "/events",
      Effect.succeed(
        HttpServerResponse.stream(Stream.concat(Stream.make(new TextEncoder().encode("data: hi\n\n")), Stream.never), {
          contentType: "text/event-stream",
        }),
      ),
    );
    const scope = Scope.makeUnsafe();
    await Effect.runPromise(
      Layer.buildWithScope(
        HttpRouter.serve(route, { disableLogger: true, disableListenLog: true }).pipe(
          Layer.provide(DoHttpServer.layer(made)),
        ),
        scope,
      ),
    );
    const response = await made.http.handle(new Request("https://env.example/events"));
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(new TextDecoder().decode(first.value)).toBe("data: hi\n\n");

    const next = reader.read();
    made.http.abortStreams();
    // Aborting the shutdown signal terminates the detached ReadableStream (done or abort rejection).
    const settled = await Promise.race([
      next.then(
        (chunk) => (chunk.done ? "done" : "chunk"),
        () => "aborted",
      ),
      new Promise((resolve) => setTimeout(() => resolve("hung"), 2_000)),
    ]);
    expect(["done", "aborted"]).toContain(settled);
    await Effect.runPromise(Scope.close(scope, { _tag: "Success", value: undefined } as never));
  });
});

describe("Idle-polling Shadows and SweepWake cleanup", () => {
  it("watchDirectoryReplacements shadow completes watchDirectoryPath without polling and marks watchDirectoryEntry ready", async () => {
    const items = await Effect.runPromise(
      Stream.runCollect(WatchDirectoryShadow.watchDirectoryPath("/t3/themes", Stream.never, Effect.succeed(false))),
    );
    expect(items).toEqual([]);

    const ready = await Effect.runPromise(Deferred.make<void>());
    await Effect.runPromise(Stream.runDrain(WatchDirectoryShadow.watchDirectoryEntry("/t3/themes", ready)));
    expect(await Effect.runPromise(Deferred.isDone(ready))).toBe(true);
  });

  it("socketHeartbeat shadow returns the socket unchanged without adding a 20 s Pong fiber", () => {
    const sentinel = { reader: Effect.never, writer: Effect.never } as never;
    expect(SocketHeartbeatShadow.withSocketHeartbeat(sentinel)).toBe(sentinel);
  });

  it("heapAttribution shadow returns the tracer unchanged with an Effect.void runner", async () => {
    const tracer = Tracer.make({ span: (options) => new Tracer.NativeSpan(options) });
    const result = await Effect.runPromise(HeapAttributionShadow.make(tracer));
    expect(result.tracer).toBe(tracer);
    await Effect.runPromise(Effect.scoped(result.run));
  });

  it("SweepWake.cancelQuiet clears a pending debounce timer without running the sweep", async () => {
    vi.useFakeTimers();
    try {
      let sweeps = 0;
      const wake = new SweepWake({
        now: () => Date.now(),
        nextSweep: () => Date.now() + 60_000,
        setNextSweep: () => undefined,
        arm: async () => undefined,
        sweep: async () => {
          sweeps++;
          return "ok";
        },
        failed: () => undefined,
      });
      wake.wake();
      wake.cancelQuiet();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(sweeps).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
