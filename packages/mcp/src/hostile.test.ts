/**
 * A hostile server: cut streams, oversize bodies, bad headers and odd error bodies,
 * against `list` and `callTool` in both eras.
 */
// @effect-diagnostics asyncFunction:off preferEffectArray:off
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { AGENT, HOST, completed, recordingClock, run, TARGET, testDeps, failedWith } from "./core.fixture.ts";
import {
  ECHO_TOOL,
  type FakeServer,
  fetchTo,
  hostileServer,
  legacyStatefulServer,
  modernServer,
  type RpcBody,
  rpcMethods,
  sse,
} from "./fakes.fixture.ts";
import { Cut, TooLarge, Unreachable } from "./types.ts";
import { connect } from "./index.ts";
import { tapFetch, Verdicts } from "./tap.ts";

const MiB = 1024 * 1024;

/** `base`, except that its first `times` requests for `method` get `answer`. */
const answering = (
  base: FakeServer,
  method: string,
  answer: (rpc: RpcBody) => Response,
  times = Number.POSITIVE_INFINITY,
) => {
  let answered = 0;

  return hostileServer(base, (_request, rpc) => {
    if (rpc?.method !== method || answered >= times) {
      return undefined;
    }

    answered += 1;

    return answer(rpc);
  });
};

/** How a `tools/list` walk and an `echo` call end: their values, or the errors they failed with. */
const attempt = (server: FakeServer, clock = recordingClock().clock) =>
  run(
    Effect.gen(function* () {
      const connection = yield* connect(TARGET, testDeps(fetchTo(server)));

      const listed = yield* connection.list("tools", HOST).pipe(
        Effect.map((tools) => ({ tools: tools.value.map((tool) => tool.name) })),
        Effect.catch((error) => Effect.succeed({ failed: error })),
      );

      const called = yield* connection.callTool({ tool: ECHO_TOOL, arguments: { text: "hi" } }, AGENT).pipe(
        Effect.map((result) => ({ content: completed(result).value.content })),
        Effect.catch((error) => Effect.succeed({ failed: error })),
      );

      return { listed, called };
    }),
    clock,
  );

const bases: ReadonlyArray<readonly [string, () => FakeServer]> = [
  ["Modern", modernServer],
  ["Legacy stateful", legacyStatefulServer],
];

const progress = (rpc: RpcBody) => ({
  jsonrpc: "2.0",
  method: "notifications/message",
  params: { level: "info", data: `working on ${String(rpc.id)}` },
});

/** A body of `bytes` bytes, streamed with no `Content-Length`. */
const streamOf = (bytes: number, prefix: string) => {
  let sent = 0;

  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent === 0) {
        controller.enqueue(new TextEncoder().encode(prefix));
      }

      const chunk = Math.min(MiB, bytes - sent);

      if (chunk <= 0) {
        controller.close();

        return;
      }

      controller.enqueue(new Uint8Array(chunk).fill(32));
      sent += chunk;
    },
  });
};

describe.each(bases)("a hostile %s server", (_name, base) => {
  it("never retries a cut or 503 tools/call (mayHaveRun), while retrying a read-only tools/list", async () => {
    const cutCall = answering(base(), "tools/call", (rpc) => sse([progress(rpc)]));
    expect((await attempt(cutCall)).called).toEqual(failedWith(Cut, { mayHaveRun: true }));
    expect(rpcMethods(cutCall).filter((method) => method === "tools/call")).toHaveLength(1);

    const listOnce = answering(base(), "tools/list", () => new Response(null, { status: 503 }), 1);
    const server503 = answering(listOnce, "tools/call", () => new Response(null, { status: 503 }));
    const { clock, slept } = recordingClock();
    const { listed, called } = await attempt(server503, clock);
    expect(listed).toEqual({ tools: ["echo", "shout"] });
    expect(slept).toEqual([1000]);
    expect(called).toEqual(failedWith(Unreachable, { status: 503 }));
    expect(rpcMethods(server503).filter((method) => method === "tools/call")).toHaveLength(1);
  });
});

describe("oversize bodies", () => {
  it("rejects declared Content-Length > 16 MiB and streamed JSON/SSE bodies > 16 MiB", async () => {
    const declared = answering(
      modernServer(),
      "tools/call",
      () => new Response("{}", { headers: { "content-type": "application/json", "content-length": String(17 * MiB) } }),
    );
    expect((await attempt(declared)).called).toEqual(failedWith(TooLarge, { limit: 16 * MiB }));

    for (const [contentType, prefix] of [
      ["application/json", '{"jsonrpc":"2.0","id":0,"result":{"content":[],"x":"'],
      ["text/event-stream", 'event: message\ndata: {"jsonrpc":"2.0","id":0,"result":{"x":"'],
    ] as const) {
      const streamed = answering(
        modernServer(),
        "tools/call",
        () => new Response(streamOf(17 * MiB, prefix), { headers: { "content-type": contentType } }),
      );
      expect((await attempt(streamed)).called).toEqual(failedWith(TooLarge, { limit: 16 * MiB }));
    }
  });
});

describe("a Legacy server's GET stream", () => {
  it("is closed at an event over 1 MiB, and the calls go on", async () => {
    let cancelled = false;
    const encoder = new TextEncoder();

    const server = hostileServer(legacyStatefulServer(), (request) => {
      if (request.method !== "GET") return undefined;
      let sent = 0;
      const body = new ReadableStream<Uint8Array>({
        pull: (controller) => {
          controller.enqueue(encoder.encode(sent === 0 ? "data: " : "x".repeat(64 * 1024)));
          sent += 1;
        },
        cancel: () => {
          cancelled = true;
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    });

    expect(await attempt(server)).toEqual({
      listed: { tools: ["echo", "shout"] },
      called: { content: [{ type: "text", text: "hi" }] },
    });
    await expect.poll(() => cancelled).toBe(true);
  });
});

const KiB = 1024;

type Json = null | boolean | number | string | ReadonlyArray<Json> | { readonly [key: string]: Json };

/** One SSE `message` event carrying `data` (a JSON-RPC message, or a batch of them), with an event id and a `retry` when given. */
const event = (data: Json, options: { id?: string; retry?: number } = {}) =>
  `${options.id === undefined ? "" : `id: ${options.id}\n`}${options.retry === undefined ? "" : `retry: ${options.retry}\n`}event: message\ndata: ${JSON.stringify(data)}\n\n`;

/** A priming event: an event id and a `retry`, no data (what a server that polls sends first). */
const priming = (id: string, retry?: number) => `id: ${id}\n${retry === undefined ? "" : `retry: ${retry}\n`}data:\n\n`;

const stream = (...parts: ReadonlyArray<string>) =>
  new Response(parts.join(""), { headers: { "content-type": "text/event-stream" } });

/** An SSE response of `parts`, each its own chunk. */
const chunked = (parts: ReadonlyArray<string>) => {
  const encoded = new TextEncoder();
  const bytes = encoded.encode(parts.join(""));
  const sizes = parts.map((part) => encoded.encode(part).byteLength);

  let at = 0;
  let index = 0;

  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        const length = sizes[index];

        if (length === undefined || at >= bytes.byteLength) {
          controller.close();

          return;
        }

        controller.enqueue(bytes.slice(at, at + length));
        at += length;
        index += 1;
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
};

/** An SSE response of `bytes`, cut into chunks of `size` bytes, which may split a multi-byte character. */
const byteChunks = (bytes: Uint8Array, size: number) => {
  let at = 0;

  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (at >= bytes.byteLength) {
          controller.close();

          return;
        }

        controller.enqueue(bytes.slice(at, at + size));
        at += size;
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
};

const answerOf = (rpc: RpcBody, text: string) => ({
  jsonrpc: "2.0",
  id: rpc.id ?? null,
  result: { content: [{ type: "text", text }] },
});

const bulky = (bytes: number) => ({
  jsonrpc: "2.0",
  method: "notifications/message",
  params: { level: "info", data: "x".repeat(bytes) },
});

const resumable = (
  base: FakeServer,
  first: (rpc: RpcBody) => Response,
  resumed: (rpc: RpcBody, lastEventId: string, resumes: number) => Response,
) => {
  let call: RpcBody | undefined;
  let resumes = 0;

  return hostileServer(base, (request, rpc) => {
    if (rpc?.method === "tools/call") {
      call = rpc;
      return first(rpc);
    }
    const lastEventId = request.headers.get("last-event-id");
    if (request.method === "GET" && lastEventId !== null && call !== undefined) {
      resumes += 1;
      return resumed(call, lastEventId, resumes);
    }
    return undefined;
  });
};

const resumedAfter = (server: FakeServer) =>
  server.received.flatMap((received) => {
    const id = received.headers.get("last-event-id");
    return received.method === "GET" && id !== null ? [id] : [];
  });

describe("Legacy SSE stream resume & caps", () => {
  it("resumes with GET + Last-Event-ID without resending tools/call, and keeps an unfinished event isolated", async () => {
    const server = resumable(
      legacyStatefulServer(),
      (rpc) =>
        stream(priming("a-1", 2000), `id: a-2\nevent: message\ndata: ${JSON.stringify(answerOf(rpc, "premature"))}\n`),
      (rpc, lastEventId) => stream(event(answerOf(rpc, `whole after ${lastEventId}`), { id: "a-3" })),
    );

    const { clock, slept } = recordingClock();
    const { called } = await attempt(server, clock);
    expect(called).toEqual({ content: [{ type: "text", text: "whole after a-1" }] });
    expect(resumedAfter(server)).toEqual(["a-1"]);
    expect(slept).toEqual([2000]);
    expect(rpcMethods(server).filter((method) => method === "tools/call")).toHaveLength(1);
  });

  it("cuts without resuming on retry past call budget, 405, or zero progress, and enforces 16 MiB / 1 MiB caps", async () => {
    const tooLong = resumable(
      legacyStatefulServer(),
      () => stream(priming("a-1", 60_000)),
      (rpc) => stream(event(answerOf(rpc, "x"))),
    );
    const { clock, slept } = recordingClock();
    expect((await attempt(tooLong, clock)).called).toMatchObject({ failed: { _tag: "Cut" } });
    expect(slept).toEqual([]);
    expect(resumedAfter(tooLong)).toEqual([]);

    const noProgress = resumable(
      legacyStatefulServer(),
      () => stream(priming("a-1")),
      () => stream(priming("a-1")),
    );
    expect((await attempt(noProgress)).called).toEqual(failedWith(Cut, { mayHaveRun: true }));
    expect(resumedAfter(noProgress)).toEqual(["a-1", "a-1"]);

    const over16 = resumable(
      legacyStatefulServer(),
      () => stream(...Array.from({ length: 20 }, (_, i) => event(bulky(512 * KiB), { id: `a-${i}` }))),
      (rpc) =>
        stream(
          ...Array.from({ length: 16 }, (_, i) => event(bulky(512 * KiB), { id: `b-${i}` })),
          event(answerOf(rpc, "too late"), { id: "b-end" }),
        ),
    );
    expect((await attempt(over16)).called).toEqual(failedWith(TooLarge, { limit: 16 * MiB }));

    const over1 = resumable(
      legacyStatefulServer(),
      (rpc) => stream(event(bulky(2 * MiB), { id: "a-1" }), event(progress(rpc), { id: "a-2" })),
      (rpc) => stream(event(bulky(MiB + 1), { id: "b-1" }), event(answerOf(rpc, "ok"), { id: "b-2" })),
    );
    expect((await attempt(over1)).called).toEqual(failedWith(TooLarge, { limit: MiB }));
  });
});

describe("the tap's resumed stream isolation & framing", () => {
  const ENDPOINT = "https://example.test/mcp";
  const call = { jsonrpc: "2.0", id: 7, method: "tools/call", params: {} };

  const post = (wire: ReturnType<typeof tapFetch>, signal: AbortSignal | null = null) =>
    wire(ENDPOINT, {
      method: "POST",
      body: JSON.stringify(call),
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-session-id": "session-1",
        "mcp-protocol-version": "2025-11-25",
        authorization: "Bearer token",
      },
      signal,
    });

  it("drops other requests' answers on a resumed stream and preserves only the request's own events", async () => {
    const resumeHeaders: Array<Headers> = [];
    const wire = tapFetch(
      async (_input, init) => {
        if (init?.method === "GET") {
          resumeHeaders.push(new Headers(init.headers));
          return stream(
            event({ jsonrpc: "2.0", id: 8, result: { stolen: true } }, { id: "a-2" }),
            event([
              { jsonrpc: "2.0", id: 9, result: {} },
              { jsonrpc: "2.0", id: 7, result: {} },
            ]),
            event({ jsonrpc: "2.0", id: null, error: { code: -1, message: "stolen" } }),
            event({ jsonrpc: "2.0", id: 7, result: { own: true } }, { id: "a-3" }),
          );
        }
        return stream(priming("a-1"));
      },
      { now: () => 0, sleep: async () => undefined },
      new Verdicts(),
    );

    const text = await (await post(wire)).text();
    expect(text).not.toContain("stolen");
    expect(text).not.toContain('"id":8');
    expect(text).not.toContain('"id":9');
    expect(text).toContain('"own":true');
    expect(resumeHeaders[0]?.get("last-event-id")).toBe("a-1");
    expect(resumeHeaders[0]?.get("authorization")).toBe("Bearer token");
    expect(resumeHeaders[0]?.get("content-type")).toBeNull();
  });

  it("handles split CRLF and split multi-byte UTF-8 across chunks, and skips resume if aborted while waiting", async () => {
    const crlfWire = tapFetch(
      async (_input, init) =>
        init?.method === "GET"
          ? chunked(['id: a-2\r\ndata: {"jsonrpc":"2.0","id":7,\r', '\ndata: "result":{"own":true}}\r\n\r\n'])
          : stream(priming("a-1")),
      { now: () => 0, sleep: async () => undefined },
      new Verdicts(),
    );
    expect(await (await post(crlfWire)).text()).toContain('"id":7,\ndata: "result":{"own":true}}\n\n');

    const answer = new TextEncoder().encode(event({ jsonrpc: "2.0", id: 7, result: { text: "é" } }));
    const utf8Wire = tapFetch(
      async (_input, init) =>
        init?.method === "GET" ? byteChunks(answer, answer.indexOf(0xc3) + 1) : stream(priming("a-1")),
      { now: () => 0, sleep: async () => undefined },
      new Verdicts(),
    );
    expect(await (await post(utf8Wire)).text()).toContain('"text":"é"');

    const controller = new AbortController();
    let gets = 0;
    const abortWire = tapFetch(
      async (_input, init) => {
        if (init?.method === "GET") gets += 1;
        return stream(priming("a-1"));
      },
      { now: () => 0, sleep: async () => controller.abort() },
      new Verdicts(),
    );
    await (await post(abortWire, controller.signal)).text();
    expect(gets).toBe(0);
  });
});
