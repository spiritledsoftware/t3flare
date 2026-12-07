# The Environment is one Durable Object, and clients connect over a plain WebSocket

The cloud Environment's control plane (t3's orchestrator, projections, auth, `/ws` and `/mcp`) runs in a single **Environment DO**, not in a Container, because an always-on Container costs about $28–54 a month and a DO is billed only while active. There is one Environment DO per deploy: t3's orchestrator assumes one serialized command stream and one SQL database, and there is one user.

Clients connect over a plain, accepted (non-hibernating) WebSocket that carries t3's Effect RPC unchanged. t3's `ws.ts` already lets us supply the upgraded socket. The DO stays resident while a client is connected: with the desktop app open all day that is about 343k GB-s a month, within the 400k included, and at worst one more $12.50 block.

## Considered Options

- **Hibernatable WebSockets**: Effect RPC keeps per-client stream fibers in memory, so we would own a re-subscribe layer forever to save a few dollars. Revisit if a month's bill exceeds 400k GB-s, as "hibernate, auto-pong, and close sockets on a real wake so clients reconnect".
- **Sharding per project**: rewrites t3's EventSink and ProjectionStore.

## Refinement (2026-12-07): hibernatable WebSockets with edge auto-pong and 1012 wake reconnect

Production telemetry showed the single `EnvironmentDO` staying active 24/7 (~11,059 GB-s/day, ~332k GB-s/month on a single idle client) whenever an Owner left a browser tab or desktop window open overnight, exceeding the original assumption above. Revisiting the Considered Option as planned:

- **Every `/ws` and `/api/preview-stream/*` WebSocket is accepted through Cloudflare's DO Hibernation API** (`ctx.acceptWebSocket` in `apps/environment/src/platform/hibernatingSockets.ts`), bridged into Effect's `Socket.fromWebSocket` while t3 is running.
- **Zero-wake edge auto-pong.** `ctx.setWebSocketAutoResponse` maps Effect RPC's 5 s `{"_tag":"Ping"}` to `{"_tag":"Pong"}` at the Cloudflare edge without waking the DO, and t3's 20 s server heartbeat (`socketHeartbeat.ts`) is shadowed to a pass-through (ADR-0001).
- **Idle `server.reportClientActivity` polls do not wake t3.** Stock t3 web clients (`apps/web/src/lib/backgroundActivityReporter.ts`) currently send `server.reportClientActivity` every 25 s even while hidden/unfocused, with dynamic `id`/`observedAt` payloads that cannot match `setWebSocketAutoResponse`. While hibernated, `EnvironmentDO.webSocketMessage` answers idle reports (`!(visible && recentlyInteracted)`) in place with the exact Effect RPC void success Exit frame and zero SQLite/KV reads or writes (reducing that poll in hidden tabs is a separate upstream `t3code` follow-up).
- **Real wake closes with 1012.** On active Owner interaction, any non-housekeeping RPC frame, or a runtime boot from another wake source (alarm, `sessionPush`, `/mcp`, HTTP request), `HibernatingSocketHub` pre-warms `EnvironmentDO.boot("ws-wake")` and closes hibernated sockets with RFC 6455 `1012` (`Service Restart`). Stock T3 clients immediately reconnect and re-subscribe against the freshly booted Effect runtime, avoiding a custom re-subscribe layer.
- **Preview stream sockets do not hibernate.** `/api/preview-stream/*` sockets are tagged `"preview"` and stay counted as active work (`Idle.activity.sockets`) until closed.
