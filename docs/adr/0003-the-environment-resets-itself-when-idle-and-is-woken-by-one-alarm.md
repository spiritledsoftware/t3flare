# The Environment resets itself when idle and is woken by one alarm

t3 runs many in-process timers (a 5 s Scheduler tick, `Schedule.spaced` reactors). Any pending `setTimeout` keeps a Durable Object from being evicted, so left alone the Environment DO would stay resident forever. Instead, when there is no client socket, no in-flight request, no open run or provider session and no claimable outbox effect for about 60 s (superseded by SPI-1366's refinement below: now the default of `idleAfterSeconds`), the DO host reads the next due time (outbox, scheduled tasks, usage-limit resets), sets one alarm for it, and calls `ctx.abort()`. That is the same reset an eviction or a deploy performs, so idling exercises exactly the restart path t3 must survive anyway (ADR-0004). The next request or alarm boots t3 again.

## Consequences

- **Module state can outlive a reset.** The step 0 spike found that a warm isolate keeps module-level state across `ctx.abort()`: boot then skips module evaluation (0.2–0.5 s, against 2.5 s cold). Node never shows t3 this, because a restarted process starts empty. Any t3 module-level mutable singleton therefore persists across an Environment restart, whether from idling, eviction or deploy. Each nightly bump runs a check that boots t3 twice in one isolate and reports the module-level state that survived, and module-level state that matters is a Patch candidate.
- PR watch and sync polling do not run while idle; GitHub webhooks are the later answer.
- **The alarm must be durable before the reset.** On production, an alarm set just before `ctx.abort()` was lost: the reset discarded the not-yet-durable write (local workerd kept it). The host awaits `ctx.storage.sync()` between `setAlarm` and `abort()`, and reads the alarm back for its log (step 1, `docs-archive-1:docs/steps/step-1.md`).
- **What counts as due** is read from t3's own tables: the earliest pending outbox effect, the earliest enabled scheduled task, and the earliest usage-limit recovery (the query of t3's `ProjectionStoreV2.getLimitRecoveryWakeAt`). What keeps it awake: a client socket, a request in flight (admin routes excepted), a run or provider session in a live status, or an outbox effect claimable now. The host checks every 10 s.
- **What survives in practice.** Step 1's check (`/_t3flare/check/reboot`, run by the acceptance test on every bump) boots t3, disposes it and boots it again in the same isolate, and lists the module bindings that differ from their state at module evaluation. At `v0.1.9-nightly.20261110.4478` there are two, both harmless: `generatedServiceInstanceId` (`packages/shared/src/observability.ts`), and `activeMcpSessionRegistry` (`apps/server/src/mcp/McpSessionRegistry.ts`), which the next boot replaces.

## Considered Options

- **Disposing only the Effect runtime in place**: the first design. It is not a clean restart either (module state survives) and it leaves the DO resident until eviction, so it buys nothing over `ctx.abort()`.

## Refinement (step 2b)

- **Terminal output is not activity.** The Workspace DOs' pushes (`EnvironmentDO.terminalOutput`) never boot t3 and are
  not counted as requests, so a chatty shell with no client cannot keep the Environment awake (ADR-0021).
- **The Workspace sweep's due time joins the one alarm.** An alarm due only for the sweep runs it without booting t3,
  then arms again for t3's own due work (`docs-archive-1:docs/steps/step-2b.md`).

## Refinement (SPI-1024): the reads of t3's tables fail safe

The idle check reads t3's private tables, which a nightly can rename or reshape ([fragility U2](../upstream-fragility.md#u2-the-idle-reset-reads-t3s-private-tables)). A read that fails now means "don't know", never "no work":

- **No reset on a failed read.** If any idle query errors (a table or column gone), the Environment does not reset; it logs `idle-check-unreadable` as an error and reads again only after 10 minutes (superseded by SPI-1366's refinement below: it reads again at the next check). Staying up costs money; resetting under a turn ends the turn (ADR-0004), and a wrong alarm loses a wake.
- **An unknown status is open.** A run or provider session counts as open unless its status is a settled one (runs: `completed`, `interrupted`, `failed`, `cancelled`, `rolled_back`; sessions: `ready`, `stopped`, `error`), so a status a nightly adds keeps the Environment up.
- **An alarm that cannot read its due work boots t3** rather than arming for a time it cannot know (`alarm-due-unreadable`).
- The health route shows a failed read as `{ unreadable }` under `openWork` or `nextDue`.

## Refinement (SPI-1145): admin calls hold the Environment while in flight

An admin call (`/_t3flare/*`) used to be left out of the requests in flight, so a long one, such as a `workspace-call` running a command in the Container, could be cut short by the idle reset with a 500, and its command with it.

- **An admin call in flight holds the Environment up**, as a hold does: the idle check does not reset it, forced or not.
- **It is not activity.** Ending one does not restart the idle delay, so an admin poll (the health route every few seconds) cannot keep the Environment awake for good. The health route shows the count as `adminInFlight`, apart from `inFlight`.
- **The idle check itself is not counted** (`POST /_t3flare/idle-check`): it runs the check, and counted, it would always find itself in flight.

## Refinement (SPI-1366, 2026-11-23): the idle delay and the wakes are Environment settings

Supersedes the fixed values above: the idle delay of about 60 s, the 10-minute back-off after a failed read, and the
PR watch's and the Remote tasks' fixed wakes.

- **The idle delay is `idleAfterSeconds`** (60 by default, `down-free`): a longer one keeps t3 resident, and billed. A
  test's or the acceptance stage's `T3FLARE_IDLE_AFTER_MS` still wins over it.
- **A failed read is read again at the next idle check**, not 10 minutes later: the read is one cheap query, and the
  back-off only delayed noticing a fix. The error is logged when what failed changes, not at every check.
- **The PR watch's wake is `prWatchWakeMinutes`** (10, `up-free`: a shorter one boots t3 more often), and **the Remote
  tasks' retry waits 5, 15, then `remoteRetryMinutes`** (30, `up-free`), each capped at it.
- **Safe mode follows `safeModeAfterFailures`** failed boots in a row (3, `down-free`). (Superseded by ADR-0032's SPI-1387 refinement: the Remote retry and safe mode's count are fixed constants, 30 minutes and 3.)

All four are in the Settings page's Sleep and wake row, read at each use.

## Refinement (2026-12-07): idle hibernation in place, lazy wake constructor, and HTTP stream shutdown

An idle `/ws` client no longer keeps the Environment DO resident (ADR-0002's 2026-12-07 refinement):

- **Idle RPC sockets allow idling.** `/ws` connections are tracked apart from preview sockets (`Idle.activity.rpcSockets` vs `Idle.activity.sockets`). Only real RPC frames and active `server.reportClientActivity` reports (`visible && recentlyInteracted`) advance `idleSince`; pings, control frames, and idle activity polls do not.
- **Hibernate in place when sockets are connected; `ctx.abort()` when none are.** When `checkIdle()` finds the Environment idle, it writes the alarm and closes any leftover Browser Run sessions, syncs storage, reads back the alarm, and re-checks that no activity or open SQLite work resumed during the awaits. If hibernatable WebSockets are still attached, it stops the idle check and quiet sweep timers, drops parked allowances, writes `t3flare:runtime-active = false`, detaches the RPC socket bridges (keeping the underlying Cloudflare WebSockets open), disposes t3's Effect runtime in place (clearing module-level diagnostic buffers `routerTrace`, `checkpointTrace`, `workspacePathAccesses`), and syncs storage so Cloudflare hibernates the DO. With zero sockets connected, `checkIdle()` stops those timers and still resets via `ctx.abort()`.
- **HTTP stream shutdown and accounting.** `DurableObjectHttp.shutdown()` aborts open streaming responses (`HttpServerResponse.toWeb` `signal`, cutting idle SSE streams such as `eventStreamResponse`) and interrupts in-flight request fibers (bounded to 500 ms) before `Scope.close`. Non-SSE streaming bodies hold `Idle.activity.inFlight` until closed or aborted; SSE streams touch `idleSince` on real event chunks but not on `: ping` comment heartbeats.
- **Zero-storage wake constructor.** `EnvironmentDO`'s constructor performs only in-memory state reset and `HibernatingSocketHub` setup; storage bindings, SQLite DDL (`parkedCards`, `workspaceRegistry`, `usageStore`, `limitStore`, `previewStore`), and KV reads run lazily on the first non-hibernated entry point (`#ensureInitialized()`), so a hibernated DO woken solely to answer an idle `server.reportClientActivity` frame executes zero SQLite or KV operations.
- **Trace flush batching.** `composition.ts` sets t3's `traceBatchWindowMs` to `TRACE_BATCH_WINDOW_MS` (5 s, up from 200 ms) to cut continuous 1 MiB `t3flare_files` BLOB rewrites while awake without changing the internal `TRACE_KIB` / `TRACE_FILES` named constants.
