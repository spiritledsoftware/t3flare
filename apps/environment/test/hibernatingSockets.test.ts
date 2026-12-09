// @effect-diagnostics globalDate:off globalTimers:off
// Unit tests for DO WebSocket hibernation, RPC frame classification, idle-socket parking,
// HTTP response stream abortion on shutdown, and the idle-polling Shadows.
import type { DurableObjectState, WebSocket as CfWebSocket } from "@cloudflare/workers-types/index.ts";
import { WS_METHODS } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import type * as T3HeapAttribution from "t3/src/observability/HeapAttribution.ts";
import type * as T3SocketHeartbeat from "t3/src/socketHeartbeat.ts";
import type * as T3WatchDirectory from "t3/src/watchDirectoryReplacements.ts";
import { describe, expect, it, vi } from "vitest";

import { SweepWake } from "../src/agents/sweepWake.ts";
import * as Idle from "../src/host/idle.ts";
import { runRuntimeCleanups } from "../src/host/memoryCleanup.ts";
import {
  classifyRpcClientFrame,
  CLIENT_ACTIVITY_RPC_TAG,
  HibernatingSocketHub,
  voidRpcSuccessExit,
  WS_PING_FRAME,
  WS_PONG_FRAME,
  WS_WAKE_CLOSE_CODE,
} from "../src/platform/hibernatingSockets.ts";
import * as DoHttpServer from "../src/platform/httpServer.ts";
import * as StateStore from "../src/platform/stateStore.ts";
import * as HeapAttributionShadow from "../src/shadows/heapAttribution.ts";
import * as SocketHeartbeatShadow from "../src/shadows/socketHeartbeat.ts";
import * as WatchDirectoryShadow from "../src/shadows/watchDirectoryReplacements.ts";
import { checkpointTrace } from "../src/workspace/checkpoints.ts";
import { routerTrace, traceProtocol } from "../src/agents/processRouter.ts";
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

    // Visible window with recent Owner input: active.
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

  it("encodes voidRpcSuccessExit as a valid Effect RPC JSON Exit frame and matches WS_METHODS", () => {
    expect(CLIENT_ACTIVITY_RPC_TAG).toBe(WS_METHODS.serverReportClientActivity);
    const wire = voidRpcSuccessExit("42");
    const decoded = RpcSerialization.json.makeUnsafe().decode(wire);
    expect(decoded).toEqual([{ _tag: "Exit", requestId: "42", exit: { _tag: "Success", value: null } }]);
    const activityRpc = Rpc.make(CLIENT_ACTIVITY_RPC_TAG, { payload: Schema.Unknown, success: Schema.Void });
    const parsedExit = Schema.decodeUnknownSync(Schema.toCodecJson(Rpc.exitSchema(activityRpc)))(
      (decoded[0] as { readonly exit: unknown }).exit,
    );
    expect(Exit.isSuccess(parsedExit)).toBe(true);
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
      onWake: () => events.push("wake"),
    });

    const rpc = fakeSocket();
    const bridged = hub.accept(rpc.ws, "rpc");
    expect(events).toEqual(["rpc-open"]);
    expect(rpc.attachment).toEqual({ kind: "rpc" });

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
    expect(rpc.attachment).toEqual({ kind: "rpc" });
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

    // Active Owner return (`visible && recentlyInteracted`) pre-warms via onWake and closes with 1012.
    hub.onMessage(
      rpc.ws,
      JSON.stringify({
        _tag: "Request",
        id: "4",
        tag: "server.reportClientActivity",
        payload: { visible: true, focused: true, recentlyInteracted: true },
      }),
    );
    expect(events).toEqual(["rpc-open", "rpc-activity", "rpc-detach", "wake"]);
    expect(rpc.closed).toEqual({ code: WS_WAKE_CLOSE_CODE, reason: "Environment waking" });
    drop(rpc.ws);
  });

  it("closes all live sockets cleanly on non-hibernating runtime stop (closeAllLiveSockets)", () => {
    const { ctx } = fakeCtx();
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
    const preview = fakeSocket();
    const rpcBridge = hub.accept(rpc.ws, "rpc");
    const previewBridge = hub.accept(preview.ws, "preview");
    const closes: Array<string> = [];
    rpcBridge.addEventListener("close", () => closes.push("rpc"));
    previewBridge.addEventListener("close", () => closes.push("preview"));

    expect(hub.closeAllLiveSockets("Environment restarting")).toBe(2);
    expect(closes).toEqual(["rpc", "preview"]);
    expect(events).toEqual(["rpc-open", "preview-open", "rpc-close", "preview-close"]);
    expect(rpc.closed).toEqual({ code: WS_WAKE_CLOSE_CODE, reason: "Environment restarting" });
    expect(preview.closed).toEqual({ code: WS_WAKE_CLOSE_CODE, reason: "Environment restarting" });
    // Idempotent second call closes zero sockets.
    expect(hub.closeAllLiveSockets("Environment restarting")).toBe(0);
  });

  it("emits close to Effect listeners on server-initiated bridge.close() and supports EventListenerObject removal", () => {
    const { ctx } = fakeCtx();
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
    const seenMessages: Array<unknown> = [];
    const listenerObj = { handleEvent: (e: Event) => seenMessages.push((e as MessageEvent).data) };
    bridged.addEventListener("message", listenerObj);
    bridged.removeEventListener("message", listenerObj);
    hub.onMessage(rpc.ws, WS_PING_FRAME);
    expect(seenMessages).toEqual([]);

    const closeEvents: Array<{ code: number; reason: string }> = [];
    bridged.addEventListener("close", (e: Event) => {
      const ce = e as CloseEvent;
      closeEvents.push({ code: ce.code, reason: ce.reason });
    });

    bridged.close(1009, "buffer full");
    expect(events).toEqual(["rpc-open", "rpc-close"]);
    expect(rpc.closed).toEqual({ code: 1009, reason: "buffer full" });
    expect(closeEvents).toEqual([{ code: 1009, reason: "buffer full" }]);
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

describe("DoHttpServer streaming, shutdown, and preview socket cleanup", () => {
  const makeHub = () => {
    const { ctx } = fakeCtx();
    return new HibernatingSocketHub(ctx, {
      onRpcOpened: () => Idle.rpcSocketOpened(),
      onRpcClosed: () => Idle.rpcSocketClosed(),
      onRpcDetached: () => Idle.rpcSocketDetached(),
      onRpcActivity: () => Idle.activityTouched(),
      onPreviewOpened: () => Idle.socketOpened(),
      onPreviewClosed: () => Idle.socketClosed(),
    });
  };

  it("aborts open SSE streams, distinguishes SSE comments from real events, tracks non-SSE streams, and interrupts active fibers on shutdown()", async () => {
    const made = DoHttpServer.make(makeHub());
    const sseQueue = await Effect.runPromise(Queue.unbounded<Uint8Array>());
    let fiberInterrupted = false;
    const routes = Layer.mergeAll(
      HttpRouter.add(
        "GET",
        "/events",
        Effect.succeed(HttpServerResponse.stream(Stream.fromQueue(sseQueue), { contentType: "text/event-stream" })),
      ),
      HttpRouter.add(
        "GET",
        "/download",
        Effect.succeed(
          HttpServerResponse.stream(Stream.concat(Stream.make(new TextEncoder().encode("chunk-1")), Stream.never), {
            contentType: "application/octet-stream",
          }),
        ),
      ),
      HttpRouter.add(
        "GET",
        "/hang",
        Effect.never.pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              fiberInterrupted = true;
            }),
          ),
        ),
      ),
    );
    const scope = Scope.makeUnsafe();
    await Effect.runPromise(
      Layer.buildWithScope(
        HttpRouter.serve(routes, { disableLogger: true, disableListenLog: true }).pipe(
          Layer.provide(DoHttpServer.layer(made)),
        ),
        scope,
      ),
    );

    // 1. SSE: comment heartbeat does not advance idleSince; real event data does; does not hold inFlight.
    const inFlightBefore = Idle.activity.inFlight;
    Idle.activity.idleSince = 1_000;
    const sseResponse = await made.http.handle(new Request("https://env.example/events"));
    expect(sseResponse.status).toBe(200);
    expect(Idle.activity.inFlight).toBe(inFlightBefore);
    const sseReader = sseResponse.body!.getReader();
    await Effect.runPromise(Queue.offer(sseQueue, new TextEncoder().encode(": ping\n\n")));
    const commentChunk = await sseReader.read();
    expect(new TextDecoder().decode(commentChunk.value)).toBe(": ping\n\n");
    expect(Idle.activity.idleSince).toBe(1_000);
    await Effect.runPromise(Queue.offer(sseQueue, new TextEncoder().encode("data: hi\n\n")));
    const dataChunk = await sseReader.read();
    expect(new TextDecoder().decode(dataChunk.value)).toBe("data: hi\n\n");
    expect(Idle.activity.idleSince).toBeGreaterThan(1_000);

    // 2. Non-SSE finite stream: holds inFlight while open, releases when cancelled or aborted.
    const dlResponse = await made.http.handle(new Request("https://env.example/download"));
    expect(dlResponse.status).toBe(200);
    expect(Idle.activity.inFlight).toBe(inFlightBefore + 1);
    const dlReader = dlResponse.body!.getReader();
    expect(new TextDecoder().decode((await dlReader.read()).value)).toBe("chunk-1");
    expect(Idle.activity.inFlight).toBe(inFlightBefore + 1);

    // 3. Detached hanging fiber starts running.
    const hangPromise = made.http.handle(new Request("https://env.example/hang"));
    await new Promise((resolve) => setTimeout(resolve, 10));

    // 4. shutdown() aborts streams, drops non-SSE inFlight, and interrupts active fibers.
    const sseNext = sseReader.read();
    await made.http.shutdown();
    expect(fiberInterrupted).toBe(true);
    expect(Idle.activity.inFlight).toBe(inFlightBefore);
    const hangRes = await hangPromise;
    expect(hangRes.status).toBe(503);
    const settled = await Promise.race([
      sseNext.then(
        (chunk) => (chunk.done ? "done" : "chunk"),
        () => "aborted",
      ),
      new Promise((resolve) => setTimeout(() => resolve("hung"), 2_000)),
    ]);
    expect(["done", "aborted"]).toContain(settled);
    await dlReader.cancel().catch(() => undefined);
    await Effect.runPromise(Scope.close(scope, { _tag: "Success", value: undefined } as never));
  });

  it("releases Idle.activity.sockets when a preview stream destroys its shimmed socket", async () => {
    const socketsBefore = Idle.activity.sockets;
    const client = fakeSocket();
    const server = fakeSocket();
    const originalPair = (globalThis as Record<string, unknown>).WebSocketPair;
    const NativeResponse = globalThis.Response;
    (globalThis as Record<string, unknown>).WebSocketPair = class {
      0 = client.ws;
      1 = server.ws;
    };
    vi.stubGlobal(
      "Response",
      class extends NativeResponse {
        constructor(body?: BodyInit | null, init?: ResponseInit) {
          if (init?.status === 101) {
            super(null, { status: 200 });
            Object.defineProperty(this, "status", { value: 101 });
            return;
          }
          super(body, init);
        }
      },
    );
    const made = DoHttpServer.make(makeHub());
    let destroyFn: (() => void) | undefined;
    const route = HttpRouter.add(
      "GET",
      "/api/preview-stream/test",
      Effect.gen(function* () {
        const req = yield* HttpServerRequest.HttpServerRequest;
        const source = (req as unknown as { source?: { socket?: { destroy: () => void } } }).source;
        destroyFn = () => source?.socket?.destroy();
        yield* req.upgrade;
        return yield* Effect.never;
      }),
    );
    const scope = Scope.makeUnsafe();
    try {
      await Effect.runPromise(
        Layer.buildWithScope(
          HttpRouter.serve(route, { disableLogger: true, disableListenLog: true }).pipe(
            Layer.provide(DoHttpServer.layer(made)),
          ),
          scope,
        ),
      );
      const response = await made.http.handle(
        new Request("https://env.example/api/preview-stream/test", { headers: { upgrade: "websocket" } }),
      );
      expect(response.status).toBe(101);
      expect(Idle.activity.sockets).toBe(socketsBefore + 1);
      expect(destroyFn).toBeDefined();
      destroyFn!();
      expect(Idle.activity.sockets).toBe(socketsBefore);
      expect(server.closed).toEqual({ code: 1011, reason: "slow viewer" });
    } finally {
      vi.unstubAllGlobals();
      if (originalPair === undefined) delete (globalThis as Record<string, unknown>).WebSocketPair;
      else (globalThis as Record<string, unknown>).WebSocketPair = originalPair;
      await made.http.shutdown();
      await Effect.runPromise(Scope.close(scope, { _tag: "Success", value: undefined } as never));
    }
  });

  it("closes the Hibernation API socket and releases Idle.activity when a WebSocket route handler exits (e.g. session revoked)", async () => {
    const rpcSocketsBefore = Idle.activity.rpcSockets;
    const client = fakeSocket();
    const server = fakeSocket();
    const originalPair = (globalThis as Record<string, unknown>).WebSocketPair;
    const NativeResponse = globalThis.Response;
    (globalThis as Record<string, unknown>).WebSocketPair = class {
      0 = client.ws;
      1 = server.ws;
    };
    vi.stubGlobal(
      "Response",
      class extends NativeResponse {
        constructor(body?: BodyInit | null, init?: ResponseInit) {
          if (init?.status === 101) {
            super(null, { status: 200 });
            Object.defineProperty(this, "status", { value: 101 });
            return;
          }
          super(body, init);
        }
      },
    );
    const revoke = await Effect.runPromise(Deferred.make<void>());
    const made = DoHttpServer.make(makeHub());
    const route = HttpRouter.add(
      "GET",
      "/ws",
      Effect.gen(function* () {
        const req = yield* HttpServerRequest.HttpServerRequest;
        yield* req.upgrade;
        yield* Deferred.await(revoke);
        return HttpServerResponse.empty();
      }),
    );
    const scope = Scope.makeUnsafe();
    try {
      await Effect.runPromise(
        Layer.buildWithScope(
          HttpRouter.serve(route, { disableLogger: true, disableListenLog: true }).pipe(
            Layer.provide(DoHttpServer.layer(made)),
          ),
          scope,
        ),
      );
      const response = await made.http.handle(
        new Request("https://env.example/ws", { headers: { upgrade: "websocket" } }),
      );
      expect(response.status).toBe(101);
      expect(Idle.activity.rpcSockets).toBe(rpcSocketsBefore + 1);
      expect(server.closed).toBeNull();

      // Simulate session invalidation ending the route fiber without explicitly closing the socket.
      await Effect.runPromise(Deferred.succeed(revoke, undefined));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(server.closed).toEqual({ code: 1000 });
      expect(Idle.activity.rpcSockets).toBe(rpcSocketsBefore);
    } finally {
      vi.unstubAllGlobals();
      if (originalPair === undefined) delete (globalThis as Record<string, unknown>).WebSocketPair;
      else (globalThis as Record<string, unknown>).WebSocketPair = originalPair;
      await made.http.shutdown();
      await Effect.runPromise(Scope.close(scope, { _tag: "Success", value: undefined } as never));
    }
  });

  it("transfers the request scope to streaming responses so HttpClient.withScope streams finish and still abort on client disconnect", async () => {
    const made = DoHttpServer.make(makeHub());
    const payload = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } });
    let closedScopes = 0;
    let openAborted = false;
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const signal = init?.signal;
      if (url.endsWith("/hang")) {
        let ctrl: ReadableStreamDefaultController<Uint8Array> | undefined;
        signal?.addEventListener("abort", () => {
          openAborted = true;
          try {
            ctrl?.close();
          } catch {
            // Already closed.
          }
        });
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            ctrl = controller;
          },
        });
        return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      let ctrl: ReadableStreamDefaultController<Uint8Array> | undefined;
      signal?.addEventListener("abort", () => {
        try {
          ctrl?.close();
        } catch {
          // Already closed.
        }
      });
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          ctrl = controller;
        },
        async pull(controller) {
          await Promise.resolve();
          if (signal?.aborted) return;
          controller.enqueue(new TextEncoder().encode(payload));
          controller.close();
        },
      });
      return new Response(body, {
        status: 200,
        headers: { "content-type": "application/json", "mcp-session-id": "sess-1" },
      });
    };

    const proxyHandler = Effect.fn("proxyHandler")(
      function* (upstreamUrl: string) {
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            closedScopes += 1;
          }),
        );
        const client = yield* HttpClient.HttpClient;
        const http = HttpClient.withScope(client);
        const response = yield* http
          .execute(HttpClientRequest.post(upstreamUrl))
          .pipe(Effect.provideService(FetchHttpClient.Fetch, mockFetch));
        return HttpServerResponse.stream(response.stream, {
          status: response.status,
          headers: { "mcp-session-id": response.headers["mcp-session-id"] ?? "" },
          contentType: response.headers["content-type"] ?? "application/json",
        });
      },
      (effect) => effect.pipe(Effect.provide(FetchHttpClient.layer)),
    );

    const routes = Layer.mergeAll(
      HttpRouter.add("*", "/mcp/up/executor", proxyHandler("https://mcp.executor.sh/mcp")),
      HttpRouter.add("GET", "/mcp/up/hang", proxyHandler("https://mcp.executor.sh/hang")),
    );
    const scope = Scope.makeUnsafe();
    try {
      await Effect.runPromise(
        Layer.buildWithScope(
          HttpRouter.serve(routes, { disableLogger: true, disableListenLog: true }).pipe(
            Layer.provide(DoHttpServer.layer(made)),
          ),
          scope,
        ),
      );

      // 1. Streaming response keeps the request scope alive until the body finishes, then closes it.
      const res = await made.http.handle(new Request("https://env.example/mcp/up/executor", { method: "POST" }));
      expect(res.status).toBe(200);
      expect(res.headers.get("mcp-session-id")).toBe("sess-1");
      expect(closedScopes).toBe(0);
      expect(await res.text()).toBe(payload);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(closedScopes).toBe(1);

      // 2. HEAD omits the body, so its request scope closes immediately without leaking.
      const head = await made.http.handle(new Request("https://env.example/mcp/up/executor", { method: "HEAD" }));
      expect(head.status).toBe(200);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(closedScopes).toBe(2);

      // 3. Client disconnect aborts the stream and closes its transferred request scope.
      const abort = new AbortController();
      const hang = await made.http.handle(
        new Request("https://env.example/mcp/up/hang", { method: "GET", signal: abort.signal }),
      );
      expect(hang.status).toBe(200);
      expect(openAborted).toBe(false);
      abort.abort();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(openAborted).toBe(true);
      expect(closedScopes).toBe(3);
    } finally {
      await made.http.shutdown();
      await Effect.runPromise(Scope.close(scope, { _tag: "Success", value: undefined } as never));
    }
  });
});

describe("Idle-polling Shadows, memory cleanup, and SweepWake cleanup", () => {
  it("matches upstream module export types for all three Shadows", () => {
    const watchShadow = WatchDirectoryShadow satisfies typeof T3WatchDirectory;
    const heartbeatShadow = SocketHeartbeatShadow satisfies typeof T3SocketHeartbeat;
    const heapShadow = HeapAttributionShadow satisfies typeof T3HeapAttribution;
    expect(typeof watchShadow.watchDirectoryPath).toBe("function");
    expect(typeof heartbeatShadow.withSocketHeartbeat).toBe("function");
    expect(typeof heapShadow.make).toBe("function");
  });

  it("clears module-level diagnostic buffers on runRuntimeCleanups()", () => {
    traceProtocol("codex", "test", "detail");
    checkpointTrace.push({ at: 1, op: "capture", cwd: "/w/a", by: "do", ms: 1 });
    StateStore.get("/w/a");
    expect(routerTrace().length).toBeGreaterThan(0);
    expect(checkpointTrace.length).toBeGreaterThan(0);
    expect(Object.keys(StateStore.workspacePathAccesses()).length).toBeGreaterThan(0);

    runRuntimeCleanups();
    expect(routerTrace()).toEqual([]);
    expect(checkpointTrace).toEqual([]);
    expect(StateStore.workspacePathAccesses()).toEqual({});
  });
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
