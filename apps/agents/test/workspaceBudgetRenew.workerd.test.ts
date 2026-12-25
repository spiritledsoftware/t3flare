// @effect-diagnostics globalTimers:off cryptoRandomUUID:off
// T3F-06: verifies WorkspaceDO throttles ContainerBudget.renew() RPCs in alarm() to RENEW_EVERY_MS instead of every
// 30 s alarm, recovers immediately after DO eviction, and supports short test lease windows.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { LEASE_MS } from "../src/budget.ts";
import type { StorageSpyWorkspaceDO } from "./workerd.fixture.ts";

const bindings = env as unknown as {
  WORKSPACE_SPY: DurableObjectNamespace<StorageSpyWorkspaceDO>;
};

const spy = (name: string) => bindings.WORKSPACE_SPY.get(bindings.WORKSPACE_SPY.idFromName(name));

/** After `evict()`, wait until the next call lands on the freshly instantiated DO. */
const afterEvict = async <T>(call: () => Promise<T>): Promise<T> => {
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (error) {
      if (attempt >= 10) throw error;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
};

const BASE_CLOCK = 4_000_000_000_000;

describe("WorkspaceDO ContainerBudget renew throttling (T3F-06)", () => {
  it("10 consecutive 30 s alarms over 5 min trigger 1 renew RPC instead of 10 (-90%)", async () => {
    const ws = spy(`renew-throttle-${crypto.randomUUID()}`);
    await ws.setClock(BASE_CLOCK);
    await ws.setRunning(true);
    await ws.setFakeBudgetLeaseMs(LEASE_MS);
    await ws.seedStorage({
      "t3flare:container-leased": true,
      "t3flare:container-last-use": BASE_CLOCK,
      "t3flare:container-started-at": BASE_CLOCK,
    });

    // Establish initial in-memory lease at t = 0 (equivalent to acquire / first renew after boot).
    await ws.triggerAlarm();
    expect(await ws.budgetRenewCalls()).toBe(1);

    // 10 consecutive 30 s alarms over 5 min (t = 30s .. 300s): only the 10th (at 5 min) renews.
    await ws.resetBudgetCounts();
    for (let i = 1; i <= 10; i++) {
      await ws.advance(30_000);
      await ws.simulateUse();
      await ws.triggerAlarm();
      expect(await ws.budgetRenewCalls()).toBe(i < 10 ? 0 : 1);
    }

    // Second 5-min window (t = 330s .. 600s): again only 1 renew at the 10th alarm.
    await ws.resetBudgetCounts();
    for (let i = 1; i <= 10; i++) {
      await ws.advance(30_000);
      await ws.simulateUse();
      await ws.triggerAlarm();
      expect(await ws.budgetRenewCalls()).toBe(i < 10 ? 0 : 1);
    }
  });

  it("eviction recovery: fresh DO instance renews immediately on next alarm, then throttles again", async () => {
    const name = `renew-evict-${crypto.randomUUID()}`;
    await spy(name).seedStorage({
      "t3flare:container-leased": true,
      "t3flare:container-last-use": BASE_CLOCK,
      "t3flare:container-started-at": BASE_CLOCK,
    });
    await spy(name).evict();

    // Fresh DO instance has #leaseUntil === undefined and #leaseRenewedAt === undefined.
    await afterEvict(() => spy(name).setClock(BASE_CLOCK + 30_000));
    await spy(name).setRunning(true);
    await spy(name).setFakeBudgetLeaseMs(LEASE_MS);
    await spy(name).resetBudgetCounts();

    // First alarm after eviction renews immediately.
    await spy(name).triggerAlarm();
    expect(await spy(name).budgetRenewCalls()).toBe(1);

    // Next 30 s alarm skips renew because the in-memory lease was populated.
    await spy(name).advance(30_000);
    await spy(name).triggerAlarm();
    expect(await spy(name).budgetRenewCalls()).toBe(1);
  });

  it("supports short lease windows without letting a short test lease expire", async () => {
    const ws = spy(`renew-short-${crypto.randomUUID()}`);
    await ws.setClock(BASE_CLOCK);
    await ws.setRunning(true);
    await ws.setFakeBudgetLeaseMs(10_000);
    await ws.seedStorage({
      "t3flare:container-leased": true,
      "t3flare:container-last-use": BASE_CLOCK,
      "t3flare:container-started-at": BASE_CLOCK,
    });

    await ws.triggerAlarm();
    await ws.resetBudgetCounts();

    // 4 s into a 10 s lease (margin = 5 s): skip renew.
    await ws.advance(4_000);
    await ws.triggerAlarm();
    expect(await ws.budgetRenewCalls()).toBe(0);

    // 5 s into a 10 s lease: renew fires on time.
    await ws.advance(1_000);
    await ws.triggerAlarm();
    expect(await ws.budgetRenewCalls()).toBe(1);
  });
});
