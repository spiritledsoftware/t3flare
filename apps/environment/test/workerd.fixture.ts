// The test Worker for the `workerd` project (vitest.config.ts): one plain Durable Object whose storage the
// tests drive with `runInDurableObject`, plus a hibernatable WebSocket hub for testing DO hibernation.
import { DurableObject } from "cloudflare:workers";

import { HibernatingSocketHub } from "../src/platform/hibernatingSockets.ts";

export class TestObject extends DurableObject<Cloudflare.Env> {
  readonly hub: HibernatingSocketHub;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.hub = new HibernatingSocketHub(
      ctx as unknown as import("@cloudflare/workers-types/index.ts").DurableObjectState,
      {
        onRpcOpened: () => undefined,
        onRpcClosed: () => undefined,
        onRpcDetached: () => undefined,
        onRpcActivity: () => undefined,
        onPreviewOpened: () => undefined,
        onPreviewClosed: () => undefined,
      },
    );
    this.hub.installAutoResponse();
  }

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      const pair = new WebSocketPair();
      const [client, server] = [pair[0], pair[1]];
      this.hub.accept(server as unknown as import("@cloudflare/workers-types/index.ts").WebSocket, "rpc");
      return new Response(null, { status: 101, webSocket: client });
    }
    return new Response("ok");
  }

  override webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    this.hub.onMessage(ws as unknown as import("@cloudflare/workers-types/index.ts").WebSocket, message);
  }

  override webSocketClose(ws: WebSocket, code: number, reason: string, wasClean: boolean): void {
    this.hub.onClose(ws as unknown as import("@cloudflare/workers-types/index.ts").WebSocket, code, reason, wasClean);
  }

  override webSocketError(ws: WebSocket, error: unknown): void {
    this.hub.onError(ws as unknown as import("@cloudflare/workers-types/index.ts").WebSocket, error);
  }
}

export default {
  fetch: () => new Response("t3flare test worker"),
};
