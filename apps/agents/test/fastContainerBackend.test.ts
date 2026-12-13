// FastContainerBackend invariants: direct inbound WebSocket upgrade, non-blocking Base snapshot refusal fallback,
// fresh-launch initial watermark fast-path, adopted ignore-mismatch rejection, and outbound /connect fallback.
import { describe, expect, it, vi } from "vitest";

import type { ContainerLaunchSpec, ContainerRuntimeInfo } from "@cloudflare/computer/backends/container";
import {
  ContainerIgnoreMismatchError,
  FastContainerBackend,
  type FastContainerHost,
  type FastStartResult,
} from "../src/workspace/fastContainerBackend.ts";

class FakeWebSocket {
  readonly listeners = new Map<string, Array<() => void>>();
  accepted = false;
  closed = false;

  accept(): void {
    this.accepted = true;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const fn of this.listeners.get("close") ?? []) fn();
  }

  send(_data: unknown): void {}

  addEventListener(type: string, fn: () => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, fn: () => void): void {
    const list = this.listeners.get(type);
    if (list === undefined) return;
    const idx = list.indexOf(fn);
    if (idx >= 0) list.splice(idx, 1);
  }
}

const makeUpgradeResponse = (ws: FakeWebSocket): Response =>
  ({
    status: 101,
    ok: true,
    webSocket: ws as unknown as WebSocket,
    body: null,
  }) as unknown as Response;

const makeJsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const baseHost = (overrides: Partial<FastContainerHost> = {}): FastContainerHost => ({
  start: vi.fn(async () => ({ runtimeId: "rt-1", clientSecret: "secret-1", outcome: "launched" as const })),
  restart: vi.fn(async () => ({ runtimeId: "rt-2", clientSecret: "secret-2", outcome: "launched" as const })),
  interceptOutboundHttp: vi.fn(async () => undefined),
  interceptAllOutboundHttp: vi.fn(async () => undefined),
  fetchPort: vi.fn(async () => new Response("not found", { status: 404 })),
  port: vi.fn(() => ({ fetch: vi.fn(), connect: vi.fn() }) as unknown as Fetcher),
  setInactivityTimeout: vi.fn(async () => undefined),
  status: vi.fn(async () => ({ running: true, exit: null })),
  exitInfo: vi.fn(async () => null),
  ...overrides,
});

describe("FastContainerBackend", () => {
  it("connects via direct inbound WebSocket, overlaps egress/postStart, and short-circuits initial watermarks on fresh memory launch", async () => {
    const ws = new FakeWebSocket();
    let probeCount = 0;
    let egressDone = false;
    let postStartDone = false;
    let authHeader: string | null = null;
    let startedSpec: ContainerLaunchSpec | undefined;

    const host = baseHost({
      startFast: vi.fn(async (spec): Promise<FastStartResult> => {
        startedSpec = spec;
        return {
          info: { runtimeId: "rt-fresh", clientSecret: "sec-abc", outcome: "launched" },
          postStart: new Promise((resolve) =>
            setTimeout(() => {
              postStartDone = true;
              resolve();
            }, 20),
          ),
        };
      }),
      interceptOutboundHttp: vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 15));
        egressDone = true;
      }),
      fetchPort: vi.fn(async (_port, input, init) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        if (url === "http://container/api" && headers.get("upgrade") === "websocket") {
          authHeader = headers.get("authorization");
          probeCount++;
          if (probeCount < 2) throw new Error("The container is not listening in the TCP address 10.0.0.1:8080");
          return makeUpgradeResponse(ws);
        }
        if (url === "http://container/__computerd/info") {
          return makeJsonResponse(200, {
            mountPoint: "/workspace",
            ignore: { supported: true, patterns: ["**/node_modules"] },
          });
        }
        if (url === "http://container/api") {
          return new Response("unauthorized", { status: 401 });
        }
        return new Response("not found", { status: 404 });
      }),
    });

    const backend = new FastContainerBackend({
      container: () => ({ getWorkspaceContainer: () => host }),
      workspace: { binding: "WORKSPACES", id: "ws-1" },
      name: "WorkspaceContainer",
      instance: "standard-3",
      ignore: ["**/node_modules"],
      heartbeatIntervalMs: 0,
    });

    const handle = await backend.connect();
    expect(startedSpec?.env.COMPUTERD_DB).toBe("memory");
    expect(authHeader).toBe("Bearer sec-abc");
    expect(ws.accepted).toBe(true);
    expect(egressDone).toBe(true);
    expect(postStartDone).toBe(true);
    expect(handle.runtimeId).toBe("rt-fresh");

    // Initial watermarks and hasObjects calls on fresh in-memory launch resolve locally without hitting the WS,
    // even after a property check like `typeof sync.applyChangePack` (which @cloudflare/computer's runPushBlock performs).
    const wm = await handle.rpc.sync.watermarks();
    expect(wm).toEqual({ currentRev: 0, pushRev: 0, fetchCursor: { rev: 0, path: null } });
    expect(typeof handle.rpc.sync.applyChangePack).toBe("function");
    const have = await handle.rpc.sync.hasObjects([new Uint8Array([1, 2, 3])]);
    expect(have).toEqual([]);

    await handle.close();
    expect(ws.closed).toBe(true);
  });

  it("races snapshot refusal concurrently with polling and falls back to image immediately without sleeping 1s", async () => {
    const ws = new FakeWebSocket();
    let rejectMonitor!: (err: Error) => void;
    const monitorPromise = new Promise<void>((_resolve, reject) => {
      rejectMonitor = reject;
    });
    const destroyed = vi.fn(async () => undefined);
    const refused = vi.fn();
    const restored = vi.fn();
    let fellBackToImage = false;
    const startFromImage = vi.fn(async (): Promise<ContainerRuntimeInfo> => {
      fellBackToImage = true;
      return { runtimeId: "rt-image", clientSecret: "sec-img", outcome: "launched" };
    });

    const host = baseHost({
      startFast: vi.fn(async (): Promise<FastStartResult> => ({
        info: { runtimeId: "rt-snap", clientSecret: "sec-snap", outcome: "launched" },
        snapshotWatch: {
          snapshotId: "snap-missing",
          monitor: () => monitorPromise,
          destroy: destroyed,
          refused,
          restored,
          startFromImage,
        },
      })),
      fetchPort: vi.fn(async (_port, input, init) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        if (url === "http://container/api" && headers.get("upgrade") === "websocket") {
          if (!fellBackToImage) throw new Error("The container is not listening in the TCP address 10.0.0.1:8080");
          return makeUpgradeResponse(ws);
        }
        if (url === "http://container/__computerd/info") {
          return makeJsonResponse(200, { mountPoint: "/workspace", ignore: { supported: true, patterns: [] } });
        }
        if (url === "http://container/api") return new Response("unauthorized", { status: 401 });
        return new Response("not found", { status: 404 });
      }),
    });

    // Reject monitor after 25 ms (well below the legacy 1000 ms blocking window).
    setTimeout(() => rejectMonitor(new Error('Snapshot "snap-missing" was not found.')), 25);

    const startedAt = Date.now();
    const backend = new FastContainerBackend({
      container: () => ({ getWorkspaceContainer: () => host }),
      workspace: { binding: "WORKSPACES", id: "ws-2" },
      name: "WorkspaceContainer",
      instance: "standard-3",
      ignore: [],
      heartbeatIntervalMs: 0,
    });

    const handle = await backend.connect();
    const elapsedMs = Date.now() - startedAt;

    expect(destroyed).toHaveBeenCalledTimes(1);
    expect(refused).toHaveBeenCalledWith("snap-missing", 'Snapshot "snap-missing" was not found.', false);
    expect(restored).not.toHaveBeenCalled();
    expect(startFromImage).toHaveBeenCalledTimes(1);
    expect(handle.runtimeId).toBe("rt-image");
    expect(elapsedMs).toBeLessThan(500);

    await handle.close();
  });

  it("rejects adopted containers whose MOUNT_IGNORE diverges with ContainerIgnoreMismatchError", async () => {
    const ws = new FakeWebSocket();
    const host = baseHost({
      startFast: vi.fn(async (): Promise<FastStartResult> => ({
        info: { runtimeId: "rt-adopted", clientSecret: "sec-1", outcome: "adopted" },
      })),
      fetchPort: vi.fn(async (_port, input, init) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        if (url === "http://container/api" && headers.get("upgrade") === "websocket") return makeUpgradeResponse(ws);
        if (url === "http://container/__computerd/info") {
          return makeJsonResponse(200, {
            mountPoint: "/workspace",
            ignore: { supported: true, patterns: ["**/node_modules"] },
          });
        }
        if (url === "http://container/api") return new Response("unauthorized", { status: 401 });
        return new Response("not found", { status: 404 });
      }),
    });

    const backend = new FastContainerBackend({
      container: () => ({ getWorkspaceContainer: () => host }),
      workspace: { binding: "WORKSPACES", id: "ws-3" },
      name: "WorkspaceContainer",
      instance: "standard-3",
      ignore: ["**/node_modules", "/repo/sub/**"],
      heartbeatIntervalMs: 0,
    });

    await expect(backend.connect()).rejects.toBeInstanceOf(ContainerIgnoreMismatchError);
    expect(ws.closed).toBe(true);
  });

  it("rejects connect and closes WebSocket when unauthenticated /api does not return 401", async () => {
    const ws = new FakeWebSocket();
    const host = baseHost({
      startFast: vi.fn(async (): Promise<FastStartResult> => ({
        info: { runtimeId: "rt-noauth", clientSecret: "sec-1", outcome: "launched" },
      })),
      fetchPort: vi.fn(async (_port, input, init) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        if (url === "http://container/api" && headers.get("upgrade") === "websocket") return makeUpgradeResponse(ws);
        if (url === "http://container/__computerd/info") {
          return makeJsonResponse(200, { mountPoint: "/workspace", ignore: { supported: true, patterns: [] } });
        }
        if (url === "http://container/api") return new Response("ok", { status: 200 });
        return new Response("not found", { status: 404 });
      }),
    });

    const backend = new FastContainerBackend({
      container: () => ({ getWorkspaceContainer: () => host }),
      workspace: { binding: "WORKSPACES", id: "ws-4" },
      name: "WorkspaceContainer",
      instance: "standard-3",
      ignore: [],
      heartbeatIntervalMs: 0,
    });

    await expect(backend.connect()).rejects.toThrow(/stage=auth/);
    expect(ws.closed).toBe(true);
  });

  it("awaits egress interception before falling back to POST /connect when direct /api does not upgrade", async () => {
    const order: Array<string> = [];
    const serverWs = new FakeWebSocket();
    const clientWs = new FakeWebSocket();
    const origWebSocketPair = (globalThis as { WebSocketPair?: unknown }).WebSocketPair;
    const OrigResponse = globalThis.Response;
    (globalThis as { WebSocketPair?: unknown }).WebSocketPair = class {
      0 = clientWs;
      1 = serverWs;
    };
    // Node's Undici Response rejects status 101; workerd accepts `{ status: 101, webSocket }`.
    (globalThis as { Response: unknown }).Response = new Proxy(OrigResponse, {
      construct(Target, args: [BodyInit | null | undefined, (ResponseInit & { webSocket?: unknown }) | undefined]) {
        if (args[1]?.status === 101) {
          return { status: 101, ok: true, webSocket: args[1].webSocket, body: null } as unknown as Response;
        }
        return new Target(args[0], args[1]);
      },
    });

    try {
      let backend!: FastContainerBackend;
      const host = baseHost({
        startFast: vi.fn(async (): Promise<FastStartResult> => ({
          info: { runtimeId: "rt-fb", clientSecret: "sec-fb", outcome: "launched" },
        })),
        interceptOutboundHttp: vi.fn(async () => {
          await new Promise((resolve) => setTimeout(resolve, 25));
          order.push("egress");
        }),
        fetchPort: vi.fn(async (_port, input, init) => {
          const url = String(input);
          const headers = new Headers(init?.headers);
          if (url === "http://container/api" && headers.get("upgrade") === "websocket") {
            return new Response("upgrade not supported", { status: 426 });
          }
          if (url === "http://container/connect" && init?.method === "POST") {
            order.push("connect");
            // Simulate computerd rejecting wrong token first, then opening outbound WS with the real token.
            const bad = await backend.handleFetch(
              new Request("http://computer.internal/api", {
                headers: { upgrade: "websocket", authorization: "Bearer wrong" },
              }),
            );
            expect(bad.status).toBe(401);
            const good = await backend.handleFetch(
              new Request("http://computer.internal/api", {
                headers: { upgrade: "websocket", authorization: "Bearer sec-fb" },
              }),
            );
            expect(good.status).toBe(101);
            return new Response("ok", { status: 200 });
          }
          if (url === "http://container/__computerd/info") {
            return makeJsonResponse(200, { mountPoint: "/workspace", ignore: { supported: true, patterns: [] } });
          }
          if (url === "http://container/api") return new Response("unauthorized", { status: 401 });
          return new Response("not found", { status: 404 });
        }),
      });

      backend = new FastContainerBackend({
        container: () => ({ getWorkspaceContainer: () => host }),
        workspace: { binding: "WORKSPACES", id: "ws-5" },
        name: "WorkspaceContainer",
        instance: "standard-3",
        ignore: [],
        heartbeatIntervalMs: 0,
      });

      const handle = await backend.connect();
      expect(order).toEqual(["egress", "connect"]);
      expect(serverWs.accepted).toBe(true);
      await handle.close();
      expect(serverWs.closed).toBe(true);
    } finally {
      (globalThis as { WebSocketPair?: unknown }).WebSocketPair = origWebSocketPair;
      globalThis.Response = OrigResponse;
    }
  });
});
