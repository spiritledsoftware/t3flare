// Shadow of `t3code/apps/server/src/socketHeartbeat.ts` (ADR-0001).
//
// Stock t3 sends an unsolicited `{"_tag":"Pong"}` frame every 20 s (180 outbound WS messages/hr per
// socket) to survive nginx/ALB 60 s proxy timeouts. Cloudflare WebSockets have no such cutoff, and
// stock clients already send `{"_tag":"Ping"}` every 5–10 s which Cloudflare answers via
// `setWebSocketAutoResponse` without waking the DO.
import * as Duration from "effect/Duration";
import type * as Socket from "effect/socket/Socket";

export const SOCKET_HEARTBEAT_INTERVAL = Duration.seconds(20);
export const SOCKET_HEARTBEAT_FRAME = '{"_tag":"Pong"}';

export function withSocketHeartbeat(socket: Socket.Socket): Socket.Socket {
  return socket;
}
