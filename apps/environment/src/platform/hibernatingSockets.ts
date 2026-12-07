// Hibernatable WebSocket bridge for the Environment DO (ADR-0002, ADR-0003).
//
// Cloudflare Durable Objects can only hibernate when every WebSocket is accepted through
// `ctx.acceptWebSocket` (not `ws.accept()`), no JS timers remain active, and no HTTP response
// stream is open. Because Effect RPC keeps per-connection stream fibers in memory while t3 runs,
// we bridge hibernatable WebSockets into Effect's `Socket` while awake, auto-respond to Effect
// RPC's 5 s `{"_tag":"Ping"}` frames at the Cloudflare edge via `setWebSocketAutoResponse`,
// answer idle `server.reportClientActivity` polls in place without booting t3, and cleanly close
// hibernating sockets with 1012 on any real wake so clients reconnect and re-subscribe.
import type {
  DurableObjectState,
  WebSocket as CfWebSocket,
  WebSocketRequestResponsePair as WebSocketRequestResponsePairType,
} from "@cloudflare/workers-types/index.ts";

declare const WebSocketRequestResponsePair: typeof WebSocketRequestResponsePairType | undefined;

/** Effect RPC JSON ping/pong wire frames (effect/rpc RpcMessage + RpcSerialization.json). */
export const WS_PING_FRAME = '{"_tag":"Ping"}';
export const WS_PONG_FRAME = '{"_tag":"Pong"}';

/** RFC 6455 Service Restart: triggers an immediate transient reconnect in stock T3 clients. */
export const WS_WAKE_CLOSE_CODE = 1012;
export const WS_WAKE_CLOSE_REASON = "Environment waking";

/** Stock T3 clients send this RPC every 25 s even while hidden/unfocused. */
export const CLIENT_ACTIVITY_RPC_TAG = "server.reportClientActivity";

export type SocketKind = "rpc" | "preview";

export interface SocketAttachment {
  readonly kind: SocketKind;
}

export type RpcClientFrame =
  | { readonly kind: "ping" }
  | { readonly kind: "control" }
  | { readonly kind: "client-activity"; readonly id: string | number | undefined; readonly active: boolean }
  | { readonly kind: "rpc" };

/**
 * Classifies an inbound `/ws` Effect RPC JSON frame to distinguish liveness/housekeeping traffic
 * from real Owner activity.
 */
export const classifyRpcClientFrame = (message: string | ArrayBuffer): RpcClientFrame => {
  if (typeof message !== "string") return { kind: "rpc" };
  if (message === WS_PING_FRAME) return { kind: "ping" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(message);
  } catch {
    return { kind: "rpc" };
  }
  if (typeof parsed !== "object" || parsed === null) return { kind: "rpc" };
  const record = parsed as Record<string, unknown>;
  switch (record._tag) {
    case "Ping":
      return { kind: "ping" };
    case "Pong":
    case "Ack":
    case "Interrupt":
    case "Eof":
      return { kind: "control" };
    case "Request": {
      if (record.tag !== CLIENT_ACTIVITY_RPC_TAG) return { kind: "rpc" };
      const id = typeof record.id === "string" || typeof record.id === "number" ? record.id : undefined;
      const payload =
        typeof record.payload === "object" && record.payload !== null
          ? (record.payload as Record<string, unknown>)
          : undefined;
      // Only a visible window with recent Owner input counts as active; an open window left
      // untouched overnight stops reporting `recentlyInteracted` after 45 s.
      const active = payload?.visible === true && payload?.recentlyInteracted === true;
      return { kind: "client-activity", id, active };
    }
    default:
      return { kind: "rpc" };
  }
};

/** Exact Effect RPC JSON Exit frame for a void-returning RPC (`Rpc.exitSchema` over `Schema.Void`). */
export const voidRpcSuccessExit = (requestId: string | number): string =>
  JSON.stringify({ _tag: "Exit", requestId, exit: { _tag: "Success", value: null } });

/** Closes a server-side Cloudflare WebSocket without throwing on already-closed or reserved codes. */
const safeClose = (ws: CfWebSocket, code?: number, reason?: string): void => {
  try {
    if (code !== undefined && code !== 1005 && code !== 1006 && code !== 1015) {
      ws.close(code, reason);
    } else {
      ws.close();
    }
  } catch {
    try {
      ws.close();
    } catch {
      // Already closed.
    }
  }
};

type ListenerEntry = {
  readonly raw: unknown;
  readonly fn: (event: unknown) => void;
  readonly once: boolean;
};

/**
 * Minimal WebSocket shim fed to Effect's `Socket.fromWebSocket` when the underlying Cloudflare
 * WebSocket is managed by the DO Hibernation API (`ctx.acceptWebSocket`). Events arrive via the
 * DO's `webSocketMessage`/`webSocketClose`/`webSocketError` methods instead of `addEventListener`.
 *
 * When `detachForHibernation()` is called, the shim closes Effect's view of the socket so all RPC
 * fibers and subscriptions tear down cleanly while leaving the real Cloudflare WebSocket open.
 */
class HibernatingSocketBridge {
  readonly ws: CfWebSocket;
  readonly kind: SocketKind;
  binaryType = "arraybuffer";
  #closed = false;
  #detached = false;
  readonly #listeners = new Map<string, Set<ListenerEntry>>();
  readonly #onClose: () => void;

  constructor(ws: CfWebSocket, kind: SocketKind, onClose: () => void) {
    this.ws = ws;
    this.kind = kind;
    this.#onClose = onClose;
  }

  get readyState(): number {
    return this.#closed || this.#detached ? 3 : 1;
  }

  addEventListener(type: string, listener: unknown, options?: boolean | { readonly once?: boolean }): void {
    const fn =
      typeof listener === "function"
        ? (listener as (event: unknown) => void)
        : typeof listener === "object" &&
            listener !== null &&
            "handleEvent" in listener &&
            typeof (listener as { handleEvent: unknown }).handleEvent === "function"
          ? (event: unknown) => (listener as { handleEvent: (event: unknown) => void }).handleEvent(event)
          : undefined;
    if (fn === undefined) return;
    const once = typeof options === "object" && options !== null && options.once === true;
    let set = this.#listeners.get(type);
    if (set === undefined) {
      set = new Set();
      this.#listeners.set(type, set);
    }
    set.add({ raw: listener, fn, once });
  }

  removeEventListener(type: string, listener: unknown): void {
    const set = this.#listeners.get(type);
    if (set === undefined) return;
    for (const entry of set) {
      if (entry.raw === listener || entry.fn === listener) set.delete(entry);
    }
  }

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (this.#closed || this.#detached) return;
    try {
      this.ws.send(data);
    } catch {
      // Closed by peer; Cloudflare will deliver webSocketClose/webSocketError.
    }
  }

  close(code?: number, reason?: string): void {
    if (this.#closed) return;
    this.#closed = true;
    if (!this.#detached) {
      this.#onClose();
      safeClose(this.ws, code, reason);
      this.#emit("close", { code: code ?? 1000, reason: reason ?? "", wasClean: true });
      this.#listeners.clear();
    }
  }

  dispatchMessage(data: string | ArrayBuffer): void {
    if (this.#closed || this.#detached) return;
    this.#emit("message", { data });
  }

  dispatchClose(code: number, reason: string, wasClean: boolean): void {
    if (this.#closed || this.#detached) return;
    this.#closed = true;
    this.#emit("close", { code, reason, wasClean });
    this.#listeners.clear();
  }

  dispatchError(error: unknown): void {
    if (this.#closed || this.#detached) return;
    this.#emit("error", { error });
  }

  /**
   * Detaches Effect's socket consumer from the underlying Cloudflare WebSocket so the Effect
   * runtime can dispose cleanly while the real WebSocket remains open for hibernation.
   */
  detachForHibernation(): void {
    if (this.#detached || this.#closed) return;
    this.#detached = true;
    this.#emit("close", { code: 1000, reason: "Environment hibernating", wasClean: true });
    this.#listeners.clear();
  }

  #emit(type: string, event: unknown): void {
    const set = this.#listeners.get(type);
    if (set === undefined) return;
    for (const entry of Array.from(set)) {
      if (entry.once) set.delete(entry);
      try {
        entry.fn(event);
      } catch {
        // Let other listeners run.
      }
    }
  }
}

export interface HibernatingSocketHubCallbacks {
  readonly onRpcOpened: () => void;
  readonly onRpcClosed: () => void;
  readonly onRpcDetached: () => void;
  readonly onRpcActivity: () => void;
  readonly onPreviewOpened: () => void;
  readonly onPreviewClosed: () => void;
  /** Called right before closing a hibernated RPC socket with 1012 so the DO can pre-warm t3's runtime. */
  readonly onWake?: () => void;
}

/**
 * Coordinates hibernatable WebSockets for `EnvironmentDO`.
 *
 * - Accepts upgrades with `ctx.acceptWebSocket(ws, [kind])` and registers `setWebSocketAutoResponse`
 *   for Effect RPC `Ping` -> `Pong`.
 * - Bridges active sockets into Effect's `Socket.fromWebSocket` while t3 is running.
 * - Detaches RPC sockets on idle hibernation without closing the underlying WebSocket.
 * - Handles inbound messages on hibernating sockets without booting t3 for pings, control frames,
 *   and idle `server.reportClientActivity` polls; closes with 1012 on any real wake.
 */
export class HibernatingSocketHub {
  readonly #ctx: DurableObjectState;
  readonly #callbacks: HibernatingSocketHubCallbacks;
  readonly #bridges = new Map<CfWebSocket, HibernatingSocketBridge>();

  constructor(ctx: DurableObjectState, callbacks: HibernatingSocketHubCallbacks) {
    this.#ctx = ctx;
    this.#callbacks = callbacks;
  }

  /** Installs Cloudflare's zero-wake auto-response for Effect RPC `Ping` -> `Pong`. */
  installAutoResponse(): void {
    if (
      typeof this.#ctx.setWebSocketAutoResponse === "function" &&
      typeof WebSocketRequestResponsePair === "function"
    ) {
      this.#ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(WS_PING_FRAME, WS_PONG_FRAME));
    }
  }

  /**
   * Accepts a newly upgraded server WebSocket via the Hibernation API and returns a
   * `WebSocket`-compatible bridge for Effect's `Socket.fromWebSocket`.
   */
  accept(socket: CfWebSocket, kind: SocketKind): globalThis.WebSocket {
    this.#ctx.acceptWebSocket(socket, [kind]);
    try {
      socket.serializeAttachment({ kind } satisfies SocketAttachment);
    } catch {
      // Ignore if mock WebSocket does not implement attachments.
    }
    if (kind === "rpc") this.#callbacks.onRpcOpened();
    else this.#callbacks.onPreviewOpened();

    const bridge = new HibernatingSocketBridge(socket, kind, () => {
      this.#releaseBridge(socket);
    });
    this.#bridges.set(socket, bridge);
    return bridge as unknown as globalThis.WebSocket;
  }

  /** Handles `EnvironmentDO.webSocketMessage`. */
  onMessage(ws: CfWebSocket, message: string | ArrayBuffer): void {
    const bridge = this.#bridges.get(ws);
    if (bridge !== undefined) {
      if (bridge.kind === "rpc") {
        const frame = classifyRpcClientFrame(message);
        if (frame.kind === "rpc" || (frame.kind === "client-activity" && frame.active)) {
          this.#callbacks.onRpcActivity();
        }
      }
      bridge.dispatchMessage(message);
      return;
    }

    // Socket is hibernating (either parked in place or survived DO eviction).
    const kind = this.#kindOf(ws);
    if (kind !== "rpc") {
      safeClose(ws, WS_WAKE_CLOSE_CODE, WS_WAKE_CLOSE_REASON);
      return;
    }
    const frame = classifyRpcClientFrame(message);
    if (frame.kind === "ping") {
      try {
        ws.send(WS_PONG_FRAME);
      } catch {
        // Ignore send failure on closing socket.
      }
      return;
    }
    if (frame.kind === "control") return;
    if (frame.kind === "client-activity" && !frame.active) {
      if (frame.id !== undefined) {
        try {
          ws.send(voidRpcSuccessExit(frame.id));
        } catch {
          // Ignore send failure on closing socket.
        }
      }
      return;
    }
    // Active Owner interaction or real RPC request: pre-warm the runtime and close with 1012 so
    // the client immediately reconnects to a freshly booted runtime with live subscriptions.
    try {
      this.#callbacks.onWake?.();
    } catch {
      // Never prevent the 1012 close that triggers client reconnect.
    }
    safeClose(ws, WS_WAKE_CLOSE_CODE, WS_WAKE_CLOSE_REASON);
  }

  /** Handles `EnvironmentDO.webSocketClose`. */
  onClose(ws: CfWebSocket, code: number, reason: string, wasClean: boolean): void {
    this.#releaseBridge(ws)?.dispatchClose(code, reason, wasClean);
    safeClose(ws, code, reason);
  }

  /** Handles `EnvironmentDO.webSocketError`. */
  onError(ws: CfWebSocket, error: unknown): void {
    this.#releaseBridge(ws)?.dispatchError(error);
    safeClose(ws, 1011, "WebSocket error");
  }

  /**
   * Closes every live (attached) WebSocket with 1012 when the runtime stops or restarts without
   * hibernating, so Effect listeners unwind, idle socket counts drop to zero, and clients reconnect.
   */
  closeAllLiveSockets(reason: string): number {
    let closed = 0;
    for (const [ws, bridge] of Array.from(this.#bridges.entries())) {
      this.#releaseBridge(ws);
      bridge.dispatchClose(WS_WAKE_CLOSE_CODE, reason, true);
      safeClose(ws, WS_WAKE_CLOSE_CODE, reason);
      closed++;
    }
    return closed;
  }

  /**
   * Detaches every live RPC socket from Effect's `Socket` before disposing t3's runtime so the
   * underlying Cloudflare WebSockets stay open for hibernation.
   */
  detachRpcSocketsForHibernation(): number {
    let detached = 0;
    for (const [ws, bridge] of Array.from(this.#bridges.entries())) {
      if (bridge.kind !== "rpc") continue;
      this.#bridges.delete(ws);
      this.#callbacks.onRpcDetached();
      bridge.detachForHibernation();
      detached++;
    }
    return detached;
  }

  /**
   * Closes every hibernating (unattached) WebSocket with 1012 so clients immediately reconnect to
   * a freshly booted runtime (e.g. after an alarm wake, `sessionPush`, or another client's boot).
   */
  closeHibernatedSockets(reason: string = WS_WAKE_CLOSE_REASON): number {
    if (typeof this.#ctx.getWebSockets !== "function") return 0;
    let closed = 0;
    for (const ws of this.#ctx.getWebSockets()) {
      if (this.#bridges.has(ws)) continue;
      safeClose(ws, WS_WAKE_CLOSE_CODE, reason);
      closed++;
    }
    return closed;
  }

  /** Total WebSockets currently held by the DO runtime (attached + hibernating). */
  connectedCount(): number {
    if (typeof this.#ctx.getWebSockets !== "function") return this.#bridges.size;
    return this.#ctx.getWebSockets().length;
  }

  /** WebSockets currently parked in hibernation (not attached to a live Effect runtime). */
  hibernatingCount(): number {
    if (typeof this.#ctx.getWebSockets !== "function") return 0;
    let count = 0;
    for (const ws of this.#ctx.getWebSockets()) {
      if (!this.#bridges.has(ws)) count++;
    }
    return count;
  }

  #releaseBridge(ws: CfWebSocket): HibernatingSocketBridge | undefined {
    const bridge = this.#bridges.get(ws);
    if (bridge === undefined) return undefined;
    this.#bridges.delete(ws);
    if (bridge.kind === "rpc") this.#callbacks.onRpcClosed();
    else this.#callbacks.onPreviewClosed();
    return bridge;
  }

  #kindOf(ws: CfWebSocket): SocketKind {
    try {
      const attachment = ws.deserializeAttachment() as Partial<SocketAttachment> | null | undefined;
      if (attachment?.kind === "rpc" || attachment?.kind === "preview") return attachment.kind;
    } catch {
      // Fall through to tags.
    }
    if (typeof this.#ctx.getTags === "function") {
      const tags = this.#ctx.getTags(ws);
      if (tags.includes("preview")) return "preview";
      if (tags.includes("rpc")) return "rpc";
    }
    return "rpc";
  }
}
