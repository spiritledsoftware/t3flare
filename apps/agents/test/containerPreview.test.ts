// Container preview security & wire-protocol invariants (ADR-0031): reserved port blocking, CSRF/origin validation
// on carried-socket endpoints, binary buffer snapshotting in the client shim, and UTF-8 123-byte close reason truncation.
// @effect-diagnostics globalTimers:off nodeBuiltinImport:off
import vm from "node:vm";

import { describe, expect, it } from "vitest";

import { closeReason, ContainerPreview, type ContainerPreviewDeps } from "../src/workspace/containerPreview.ts";
import { CONTAINER_PREVIEW_HEADER, CONTAINER_PREVIEW_SCRIPT } from "../src/workspace/containerPreviewScript.ts";

const harness = () => {
  const seen: Array<string> = [];
  const deps: ContainerPreviewDeps = {
    running: () => true,
    port: () =>
      ({
        fetch: async (input: string) => {
          seen.push(input);
          return new Response("ok");
        },
      }) as unknown as Fetcher,
    used: async () => undefined,
    hold: () => () => undefined,
    newId: () => "a".repeat(64),
    keepAliveMs: () => 15_000,
    warn: () => undefined,
  };
  return { preview: new ContainerPreview(deps), seen };
};

const at = (path: string, init?: RequestInit) => new Request(`http://5173.t3flare.internal${path}`, init);

describe("ContainerPreview security & wire protocol", () => {
  it("blocks reserved internal ports and rejects carried-socket POSTs missing header, cross-origin, or unknown id", async () => {
    const run = harness();
    expect((await run.preview.serve(new Request("http://8080.t3flare.internal/"), 8080)).status).toBe(404);
    expect((await run.preview.serve(new Request("http://17781.t3flare.internal/"), 17_781)).status).toBe(404);
    expect((await run.preview.serve(at("/__t3flare/ws/send?id=x", { method: "POST", body: "hi" }), 5173)).status).toBe(
      403,
    );
    expect(
      (
        await run.preview.serve(
          at("/__t3flare/ws/send?id=x", {
            method: "POST",
            body: "hi",
            headers: { [CONTAINER_PREVIEW_HEADER]: "1", origin: "https://evil.example" },
          }),
          5173,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await run.preview.serve(
          at("/__t3flare/ws/send?id=x", {
            method: "POST",
            body: "hi",
            headers: { [CONTAINER_PREVIEW_HEADER]: "1", origin: "http://5173.t3flare.internal" },
          }),
          5173,
        )
      ).status,
    ).toBe(404);
    expect(run.seen).toEqual([]);
  });

  it("snapshots caller-mutated binary buffers on send() and enforces RFC 6455's 123-byte UTF-8 close reason limit", async () => {
    const events = new TransformStream<Uint8Array, Uint8Array>();
    const writer = events.writable.getWriter();
    const posts: Array<{ path: string; body: Uint8Array | string }> = [];
    const window: Record<string, unknown> = {
      WebSocket: class NativeWebSocket {},
      fetch: async (path: string, init?: RequestInit) => {
        if (init?.method !== "POST") return new Response(events.readable);
        const body = init.body;
        posts.push({
          path,
          body:
            typeof body === "string"
              ? body
              : body instanceof ArrayBuffer
                ? new Uint8Array(body.slice(0))
                : ArrayBuffer.isView(body)
                  ? new Uint8Array(body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength))
                  : new Uint8Array(await new Response(body).arrayBuffer()),
        });
        return new Response(null, { status: 204 });
      },
    };
    const run = vm.runInThisContext(`(function (window, location) {${CONTAINER_PREVIEW_SCRIPT}})`) as (
      window: Record<string, unknown>,
      location: URL,
    ) => void;
    run(window, new URL("http://6080.t3flare.internal/vnc.html"));
    const socket = new (window.WebSocket as new (url: string) => WebSocket)("ws://6080.t3flare.internal/websockify");
    const opened = new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
    await writer.write(new TextEncoder().encode(`event: open\ndata: ${JSON.stringify({ id: "x", protocol: "" })}\n\n`));
    await opened;
    const buffer = new Uint8Array([1, 2, 3, 4]);
    socket.send(buffer.subarray(1, 3));
    buffer.fill(9);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(posts).toEqual([{ path: "/__t3flare/ws/send?id=x&binary=1", body: new Uint8Array([2, 3]) }]);

    // Close frame UTF-8 truncation (123-byte RFC 6455 cap, never splitting a multibyte char).
    expect(closeReason(`${"a".repeat(122)}é and more`)).toBe("a".repeat(122));
    expect(new TextEncoder().encode(closeReason("é".repeat(100))).length).toBe(122);
  });
});
