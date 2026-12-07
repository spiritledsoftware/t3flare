// @effect-diagnostics effectFnOpportunity:off anyUnknownInErrorContext:off
// An Effect `HttpServer` for a Durable Object (ADR-0002).
//
// `HttpRouter.serve` registers t3's routes here as it would on Node; the DO's `fetch`
// then calls `handle`. A WebSocket upgrade is a plain accepted WebSocketPair: the
// request's `upgrade` hands the server end to t3's RPC socket protocol, and the client
// end goes back in a 101 as soon as t3 asks for the upgrade. Until then t3 may still
// answer with an ordinary response (401, 426), which is returned instead.
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as NetAddress from "effect/net/NetAddress";
import * as Socket from "effect/socket/Socket";
import type { WebSocketPair as WebSocketPairType } from "@cloudflare/workers-types/index.ts";

import * as Idle from "../host/idle.ts";
import type { HibernatingSocketHub } from "./hibernatingSockets.ts";

declare const WebSocketPair: typeof WebSocketPairType;

type Handler = {
  readonly context: Context.Context<never>;
  readonly app: Effect.Effect<void, never, HttpServerRequest.HttpServerRequest>;
};

export interface DurableObjectHttp {
  /** Resolves once `HttpRouter.serve` has registered the app. */
  readonly ready: Promise<void>;
  readonly handle: (request: Request) => Promise<Response>;
  /** Aborts any open streaming HTTP responses (SSE / chunked bodies) so the DO can hibernate cleanly. */
  readonly abortStreams: () => void;
}

/**
 * Each request's settle, keyed by the `HttpServerRequest` handed to the app. Looked up along the request's prototype
 * chain, as a property stashed on it would be: an upgrade's request is an `Object.create` over the one built from the web
 * request, and a request derived the same way still finds it.
 */
const settlers = new WeakMap<object, (response: Response) => void>();

const settlerOf = (request: object): ((response: Response) => void) | undefined => {
  for (let at: object | null = request; at !== null; at = Object.getPrototypeOf(at) as object | null) {
    const settle = settlers.get(at);
    if (settle !== undefined) return settle;
  }
  return undefined;
};

const PREVIEW_STREAM_PREFIX = "/api/preview-stream/";
const isPreviewStream = (request: Request) => new URL(request.url).pathname.startsWith(PREVIEW_STREAM_PREFIX);

/**
 * What t3's preview stream reads of a Node `IncomingMessage` (H1): the web request itself, as Effect's own fields read it
 * (`url`, `method`, `headers`), with a `socket`. t3 deletes a key off `headers`, which on a web `Headers` is a no-op.
 */
export const nodeSocketShim = (
  request: Request,
  destroy: () => void,
): Request & { readonly socket: { readonly writableLength: number; destroy(): void } } => {
  const socket = {
    writableLength: 0,
    destroy: () => {
      try {
        destroy();
      } catch {
        // Already closed.
      }
    },
  };
  return new Proxy(request, {
    get: (target, key) => {
      if (key === "socket") return socket;
      const value = Reflect.get(target, key, target) as unknown;
      return typeof value === "function" ? (value as (...args: Array<unknown>) => unknown).bind(target) : value;
    },
  }) as Request & { readonly socket: typeof socket };
};

export const make = (sockets?: HibernatingSocketHub) => {
  let handler: Handler | undefined;
  let markReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });
  // Aborted when the runtime disposes for hibernation so detached `HttpServerResponse.toWeb`
  // `ReadableStream`s (SSE / event streams) and their heartbeat ticks terminate immediately.
  const shutdownController = new AbortController();

  const server = HttpServer.make({
    address: NetAddress.inetAddressFromIpStringUnsafe("0.0.0.0", 443),
    serve: (httpEffect, middleware) =>
      Effect.gen(function* () {
        const context = yield* Effect.context<never>();
        const app = HttpEffect.toHandled(
          httpEffect,
          (request, response) =>
            Effect.sync(() => {
              const resolve = settlerOf(request);
              resolve?.(
                HttpServerResponse.toWeb(response, {
                  withoutBody: request.method === "HEAD",
                  context,
                  signal: shutdownController.signal,
                }),
              );
            }),
          middleware,
        ) as Handler["app"];
        handler = { context, app };
        markReady();
      }),
  });

  const handle = async (request: Request): Promise<Response> => {
    await ready;
    const { context, app } = handler!;
    const isUpgrade = request.headers.get("upgrade")?.toLowerCase() === "websocket";
    return new Promise<Response>((resolve) => {
      let settled = false;
      const settle = (response: Response) => {
        if (settled) return;
        settled = true;
        resolve(response);
      };
      let serverRequest = HttpServerRequest.fromWeb(request);
      if (isUpgrade) {
        const pair = new WebSocketPair();
        const [client, socket] = [pair[0], pair[1]];
        const preview = isPreviewStream(request);
        const upgrade = Effect.suspend(() => {
          let bridged: globalThis.WebSocket;
          if (sockets !== undefined) {
            // Hibernatable WebSocket (`ctx.acceptWebSocket`): RPC sockets can hibernate when idle
            // with edge auto-pong; preview sockets stay counted as active until closed.
            bridged = sockets.accept(socket, preview ? "preview" : "rpc");
          } else {
            socket.accept();
            Idle.socketOpened();
            let closed = false;
            const onClose = () => {
              if (closed) return;
              closed = true;
              Idle.socketClosed();
            };
            socket.addEventListener("close", onClose);
            socket.addEventListener("error", onClose);
            bridged = socket as unknown as globalThis.WebSocket;
          }
          // The 101 must reach the client before t3 starts writing frames.
          settle(new Response(null, { status: 101, webSocket: client } as ResponseInit));
          return Socket.fromWebSocket(Effect.succeed(bridged));
        });
        serverRequest = Object.create(serverRequest, {
          upgrade: { value: upgrade },
          upgradeWith: { value: () => upgrade },
          // G11 (review H1): t3's preview stream reads the Node request behind its upgrade
          // (`NodeHttpServerRequest.toIncomingMessage`): its headers, and its socket's `writableLength` before each frame
          // and `destroy()` for a slow viewer. Here that socket is the WebSocketPair: workerd has no buffered-bytes figure
          // (no `bufferedAmount`, M0), so `writableLength` reads 0 and the 8 MiB slow-viewer guard never fires (R7); one
          // frame in flight, acked by the viewer, still bounds what waits.
          ...(preview ? { source: { value: nodeSocketShim(request, () => socket.close(1011, "slow viewer")) } } : {}),
        });
      }
      settlers.set(serverRequest, settle);
      const fiber = Effect.runForkWith(Context.add(context, HttpServerRequest.HttpServerRequest, serverRequest))(app);
      fiber.addObserver((exit) => {
        if (!settled) {
          settle(new Response(exit._tag === "Success" ? null : "Internal error", { status: 500 }));
        }
      });
    });
  };

  const abortStreams = () => {
    if (!shutdownController.signal.aborted) shutdownController.abort();
  };

  return { server, http: { ready, handle, abortStreams } satisfies DurableObjectHttp };
};

export const layer = (made: ReturnType<typeof make>) => Layer.succeed(HttpServer.HttpServer, made.server);
