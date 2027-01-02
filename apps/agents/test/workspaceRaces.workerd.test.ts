// @effect-diagnostics globalTimers:off cryptoRandomUUID:off
// Regression tests for Issue #446 (`WorkspaceDO` TOCTOU across `#usage()`, shared expiry timer, and `#scanSuffix`
// chunked base64 + post-scan `#lastScan` advancement).
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import type { StorageSpyWorkspaceDO } from "./workerd.fixture.ts";

const bindings = env as unknown as {
  WORKSPACE_SPY: DurableObjectNamespace<StorageSpyWorkspaceDO>;
};

const spy = (name: string) => bindings.WORKSPACE_SPY.get(bindings.WORKSPACE_SPY.idFromName(name));

const BASE_CLOCK = 4_000_000_000_000;
const IDLE_MS = 10 * 60_000;

describe("WorkspaceDO race and scan invariants (#446)", () => {
  it("aborts releaseIfIdle and alarm stops when activity arrives during #usage(), and reschedules alarm", async () => {
    // 1. releaseIfIdle: activity arrives during #usage() -> abort stop, keep container running.
    const reclaimWs = spy(`toctou-reclaim-${crypto.randomUUID()}`);
    await reclaimWs.setClock(BASE_CLOCK + IDLE_MS);
    await reclaimWs.setRunning(true);
    await reclaimWs.seedStorage({
      "t3flare:container-leased": true,
      "t3flare:container-last-use": BASE_CLOCK,
      "t3flare:container-started-at": BASE_CLOCK,
    });
    await reclaimWs.configureUsageHook("activity");
    await reclaimWs.resetStopCounts();

    const aborted = await reclaimWs.releaseIfIdle();
    expect(aborted.released).toBe(false);
    expect(aborted.reason).toContain("used in the last");
    expect(await reclaimWs.stopCounts()).toEqual({ stopCalls: 0, usageCalls: 1 });
    expect((await reclaimWs.containerState()).running).toBe(true);

    // Once idle again with no concurrent activity during #usage(), releaseIfIdle stops the container.
    await reclaimWs.advance(IDLE_MS);
    await reclaimWs.configureUsageHook("idle");
    const released = await reclaimWs.releaseIfIdle();
    expect(released).toEqual({ released: true, reason: "idle" });
    expect((await reclaimWs.stopCounts()).stopCalls).toBe(1);

    // 2. alarm: activity arrives during #usage() -> abort stop and reschedule alarm from the new lastUse.
    const alarmWs = spy(`toctou-alarm-${crypto.randomUUID()}`);
    const alarmNow = BASE_CLOCK + IDLE_MS + 60_000;
    await alarmWs.setClock(alarmNow);
    await alarmWs.setRunning(true);
    await alarmWs.seedStorage({
      "t3flare:container-leased": true,
      "t3flare:container-last-use": BASE_CLOCK,
      "t3flare:container-started-at": BASE_CLOCK,
    });
    await alarmWs.configureUsageHook("activity");
    await alarmWs.resetStopCounts();

    await alarmWs.triggerAlarm();
    expect(await alarmWs.stopCounts()).toEqual({ stopCalls: 0, usageCalls: 1 });
    expect((await alarmWs.containerState()).running).toBe(true);
    // Rescheduled alarm must reflect the new `lastUse` (`alarmNow`), not the stale pre-`#usage()` `BASE_CLOCK` (+1s).
    const nextAlarm = await alarmWs.readAlarm();
    expect(nextAlarm).not.toBeNull();
    expect(nextAlarm!).toBeGreaterThan(alarmNow + 1_000);

    // Once idle past idleMs with no concurrent activity during #usage(), alarm stops the container.
    await alarmWs.advance(IDLE_MS + 1_000);
    await alarmWs.configureUsageHook("idle");
    await alarmWs.triggerAlarm();
    expect((await alarmWs.stopCounts()).stopCalls).toBe(1);
  });

  it("does not record command use, persist last-use, or set an alarm when onlyIfRunning answers not-running", async () => {
    const ws = spy(`only-if-running-${crypto.randomUUID()}`);
    await ws.setClock(BASE_CLOCK);
    const outcome = await ws.testExecOnlyIfRunning();
    expect(outcome).toMatchObject({ status: "not-running", exitCode: -1 });
    expect(outcome.lastUse).toBe(outcome.seeded);
    expect(outcome.lastUsePuts).toBe(0);
    expect(outcome.setAlarm).toBe(0);
  });

  it("keeps expiring CLI processes after a terminal opened first and closed, then disarms and re-arms cleanly", async () => {
    const ws = spy(`expire-timer-${crypto.randomUUID()}`);
    const result = await ws.testExpireTimerLifecycle();
    expect(result.processTicks).toBeGreaterThan(0);
    expect(result.armedWhileProcessesRemain).toBe(true);
    expect(result.armedAfterAllDrain).toBe(false);
    expect(result.rearmedAfterNewWork).toBe(true);
  });

  it("encodes large scan payloads in chunks and advances #lastScan only after a valid scan result", async () => {
    const ws = spy(`scan-suffix-${crypto.randomUUID()}`);
    const result = await ws.testScanSuffixLifecycle();
    expect(result.largeRoundTripOk).toBe(true);
    expect(result.afterSuffix).toBe(0);
    expect(result.afterMissing).toBe(0);
    expect(result.afterInvalidJson).toBe(0);
    expect(result.afterSuccess).toBe(result.started);
    expect(result.started).toBeGreaterThan(0);
  });
});
