// Real workerd test for Cloudflare Durable Object WebSocket Hibernation API integration:
// verifies real `ctx.setWebSocketAutoResponse` Ping->Pong, `ctx.acceptWebSocket` + attachment survival,
// detach-without-close for hibernation, idle `server.reportClientActivity` fast-path reply through
// real `webSocketMessage`, and clean 1012 close on wake against real Miniflare/workerd WebSockets.
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import {
  voidRpcSuccessExit,
  WS_PING_FRAME,
  WS_PONG_FRAME,
  WS_WAKE_CLOSE_CODE,
} from "../src/platform/hibernatingSockets.ts";
import type { TestObject } from "./workerd.fixture.ts";

declare global {
  namespace Cloudflare {
    interface Env {
      readonly TEST_OBJECTS: DurableObjectNamespace;
    }
  }
}

describe("HibernatingSocketHub in workerd", () => {
  it("registers edge Ping->Pong auto-response, preserves sockets across detach, replies to idle polls, and closes with 1012 on wake", async () => {
    const stub = env.TEST_OBJECTS.getByName("hibernate-ws");
    const response = await stub.fetch("https://env.example/ws", { headers: { upgrade: "websocket" } });
    expect(response.status).toBe(101);
    const client = response.webSocket!;
    client.accept();

    const received: Array<string> = [];
    const nextMessage = () =>
      new Promise<string>((resolve) => {
        const handler = (event: MessageEvent) => {
          if (typeof event.data === "string") {
            client.removeEventListener("message", handler);
            resolve(event.data);
          }
        };
        client.addEventListener("message", handler);
      });
    client.addEventListener("message", (event) => {
      if (typeof event.data === "string") received.push(event.data);
    });
    const closedPromise = new Promise<{ code: number; reason: string }>((resolve) => {
      client.addEventListener("close", (event) => {
        resolve({ code: event.code, reason: event.reason });
      });
    });

    // Verify auto-response pair is installed and detach socket into hibernating state.
    await runInDurableObject(stub, (instance, state) => {
      const hub = (instance as unknown as TestObject).hub;
      const auto = state.getWebSocketAutoResponse();
      expect(auto?.request).toBe(WS_PING_FRAME);
      expect(auto?.response).toBe(WS_PONG_FRAME);
      expect(state.getWebSockets("rpc")).toHaveLength(1);
      expect(hub.hibernatingCount()).toBe(0);

      expect(hub.detachRpcSocketsForHibernation()).toBe(1);
      expect(state.getWebSockets("rpc")).toHaveLength(1);
      expect(hub.hibernatingCount()).toBe(1);
      expect(state.getWebSockets("rpc")[0]!.deserializeAttachment()).toEqual({ kind: "rpc", hibernating: true });
    });

    // 1. Edge auto-response answers `{"_tag":"Ping"}` with `{"_tag":"Pong"}` without waking webSocketMessage.
    const pongPromise = nextMessage();
    client.send(WS_PING_FRAME);
    expect(await pongPromise).toBe(WS_PONG_FRAME);

    // 2. Idle `server.reportClientActivity` returns void Exit over real `webSocketMessage` without closing.
    const exitPromise = nextMessage();
    client.send(
      JSON.stringify({
        _tag: "Request",
        id: "99",
        tag: "server.reportClientActivity",
        payload: { visible: false, focused: false, recentlyInteracted: false },
      }),
    );
    expect(await exitPromise).toBe(voidRpcSuccessExit("99"));

    // 3. Active user return (`visible && recentlyInteracted`) closes with 1012 so client reconnects cleanly.
    client.send(
      JSON.stringify({
        _tag: "Request",
        id: "100",
        tag: "server.reportClientActivity",
        payload: { visible: true, focused: true, recentlyInteracted: true },
      }),
    );
    const closed = await closedPromise;
    expect(closed.code).toBe(WS_WAKE_CLOSE_CODE);
    expect(closed.reason).toBe("Environment waking");
  });

  it("closes parked hibernating sockets with 1012 on server-side wake (closeHibernatedSockets)", async () => {
    const stub = env.TEST_OBJECTS.getByName("hibernate-ws-wake");
    const response = await stub.fetch("https://env.example/ws", { headers: { upgrade: "websocket" } });
    expect(response.status).toBe(101);
    const client = response.webSocket!;
    client.accept();

    const closedPromise = new Promise<{ code: number; reason: string }>((resolve) => {
      client.addEventListener("close", (event) => {
        resolve({ code: event.code, reason: event.reason });
      });
    });

    await runInDurableObject(stub, (instance) => {
      const hub = (instance as unknown as TestObject).hub;
      expect(hub.detachRpcSocketsForHibernation()).toBe(1);
      expect(hub.closeHibernatedSockets("Environment woke")).toBe(1);
    });

    const closed = await closedPromise;
    expect(closed.code).toBe(WS_WAKE_CLOSE_CODE);
    expect(closed.reason).toBe("Environment woke");
  });
});
