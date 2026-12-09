// @effect-diagnostics effectFnOpportunity:off anyUnknownInErrorContext:off
// An Effect `HttpServer` for a Durable Object (ADR-0002).
//
// `HttpRouter.serve` registers t3's routes here as it would on Node; the DO's `fetch`
// then calls `handle`. A WebSocket upgrade accepts the server end through `HibernatingSocketHub`
// (`ctx.acceptWebSocket`, the DO Hibernation API), hands a bridged `WebSocket` to t3's RPC or
// preview socket protocol, and returns the client end in a 101 as soon as t3 asks for the upgrade.
// Until then t3 may still answer with an ordinary response (401, 426), which is returned instead.
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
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

/** Bounded wait for in-flight HTTP request fibers to interrupt when disposing the runtime. */
const HTTP_SHUTDOWN_TIMEOUT_MS = 500;

type Handler = {
  readonly context: Context.Context<never>;
  readonly app: Effect.Effect<void, never, HttpServerRequest.HttpServerRequest>;
};

export interface DurableObjectHttp {
  /** Resolves once `HttpRouter.serve` has registered the app. */
  readonly ready: Promise<void>;
  readonly handle: (request: Request) => Promise<Response>;
  /** Aborts open streaming HTTP responses and interrupts active request fibers before runtime disposal. */
  readonly shutdown: () => Promise<void>;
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

const sseDecoder = new TextDecoder();

/** True when an SSE chunk contains only comments (`: ping`) and blank lines, carrying no real event. */
const isSseCommentOnly = (chunk: Uint8Array): boolean => {
  const text = sseDecoder.decode(chunk);
  return text.split(/\r?\n/).every((line) => line.length === 0 || line.startsWith(":"));
};

/**
 * Wraps a streaming `HttpServerResponse.toWeb` body for idle accounting:
 * - SSE (`text/event-stream`): does not block hibernation while idle; touches activity on any real
 *   (non-comment) event chunk so active streams are never cut mid-event.
 * - Non-SSE finite streams: holds `Idle.requestStarted()` until the stream closes, errors, cancels,
 *   or `shutdownSignal` aborts.
 */
const trackStreamingResponse = (webResponse: Response, shutdownSignal: AbortSignal): Response => {
  const body = webResponse.body;
  if (body === null) return webResponse;
  const contentType = webResponse.headers.get("content-type")?.toLowerCase() ?? "";
  const isSse = contentType.includes("text/event-stream");
  const reader = body.getReader();

  if (isSse) {
    const tracked = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          return;
        }
        if (!isSseCommentOnly(value)) Idle.activityTouched();
        controller.enqueue(value);
      },
      cancel(reason) {
        return reader.cancel(reason);
      },
    });
    return new Response(tracked, {
      status: webResponse.status,
      statusText: webResponse.statusText,
      headers: webResponse.headers,
    });
  }

  Idle.requestStarted();
  let ended = false;
  const end = () => {
    if (ended) return;
    ended = true;
    shutdownSignal.removeEventListener("abort", end);
    Idle.requestEnded();
  };
  if (shutdownSignal.aborted) end();
  else shutdownSignal.addEventListener("abort", end, { once: true });

  const tracked = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          end();
          controller.close();
          return;
        }
        controller.enqueue(value);
      } catch (error) {
        end();
        controller.error(error);
      }
    },
    cancel(reason) {
      end();
      return reader.cancel(reason);
    },
  });
  return new Response(tracked, {
    status: webResponse.status,
    statusText: webResponse.statusText,
    headers: webResponse.headers,
  });
};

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

export const make = (sockets: HibernatingSocketHub) => {
  let handler: Handler | undefined;
  let markReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });
  // Aborted when the runtime disposes for hibernation so detached `HttpServerResponse.toWeb`
  // `ReadableStream`s (SSE / event streams) and their heartbeat ticks terminate immediately.
  const shutdownController = new AbortController();
  const activeFibers = new Set<Fiber.Fiber<void>>();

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
              if (resolve === undefined) return;
              const withoutBody = request.method === "HEAD";
              const omitsBody = HttpServerResponse.omitsBody(response, withoutBody);
              // Transfer the request Scope to streaming bodies (matching `HttpEffect.toWebHandlerWith`) so
              // request-scoped resources such as `HttpClient.withScope` stay alive until the stream finishes or aborts.
              const scopedResponse = omitsBody ? response : HttpEffect.scopeTransferToStream(response);
              const requestSignal =
                typeof request.source === "object" &&
                request.source !== null &&
                "signal" in request.source &&
                request.source.signal instanceof AbortSignal
                  ? request.source.signal
                  : undefined;
              const streamSignal =
                requestSignal === undefined
                  ? shutdownController.signal
                  : AbortSignal.any([shutdownController.signal, requestSignal]);
              const webResponse = HttpServerResponse.toWeb(scopedResponse, {
                withoutBody,
                context,
                signal: streamSignal,
              });
              resolve(
                !omitsBody && scopedResponse.body._tag === "Stream"
                  ? trackStreamingResponse(webResponse, streamSignal)
                  : webResponse,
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
      let bridged: globalThis.WebSocket | undefined;
      if (isUpgrade) {
        const pair = new WebSocketPair();
        const [client, socket] = [pair[0], pair[1]];
        const preview = isPreviewStream(request);
        const upgrade = Effect.suspend(() => {
          // Hibernatable WebSocket (`ctx.acceptWebSocket`): RPC sockets can hibernate when idle
          // with edge auto-pong; preview sockets stay counted as active until closed.
          bridged = sockets.accept(socket, preview ? "preview" : "rpc");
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
          ...(preview
            ? {
                source: {
                  value: nodeSocketShim(request, () => {
                    if (bridged !== undefined) bridged.close(1011, "slow viewer");
                    else socket.close(1011, "slow viewer");
                  }),
                },
              }
            : {}),
        });
      }
      settlers.set(serverRequest, settle);
      const fiber = Effect.runForkWith(Context.add(context, HttpServerRequest.HttpServerRequest, serverRequest))(app);
      activeFibers.add(fiber);
      fiber.addObserver((exit) => {
        activeFibers.delete(fiber);
        // Close the Hibernation API socket if the handler exited without closing it (e.g. revoked
        // client session or ended preview stream); no-op if already closed or detached for hibernation.
        bridged?.close(1000);
        if (!settled) {
          settle(new Response(exit._tag === "Success" ? null : "Internal error", { status: 500 }));
        }
      });
    });
  };

  const shutdown = async (): Promise<void> => {
    if (!shutdownController.signal.aborted) shutdownController.abort();
    const fibers = Array.from(activeFibers);
    if (fibers.length === 0) return;
    await Effect.runPromise(
      Effect.forEach(fibers, (fiber) => Fiber.interrupt(fiber).pipe(Effect.ignore), {
        concurrency: "unbounded",
      }).pipe(Effect.timeoutOption(HTTP_SHUTDOWN_TIMEOUT_MS)),
    );
  };

  return { server, http: { ready, handle, shutdown } satisfies DurableObjectHttp };
};

export const layer = (made: ReturnType<typeof make>) => Layer.succeed(HttpServer.HttpServer, made.server);
