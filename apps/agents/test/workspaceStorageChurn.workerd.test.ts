// @effect-diagnostics globalTimers:off cryptoRandomUUID:off
// T3F-20: verifies WorkspaceDO throttles LAST_USE_KEY writes, caches alarm/idleMs/lastUse in memory, batches
// containerState() reads, avoids double-reading LAST_USE_KEY in alarm(), and recovers cleanly after DO eviction.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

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

describe("WorkspaceDO storage churn (T3F-20)", () => {
  it("20 rapid activity updates within 2 s do 1 LAST_USE_KEY put, 0 gets, 1 launch kv.get, and 1 getAlarm/setAlarm", async () => {
    const ws = spy(`burst-${crypto.randomUUID()}`);
    await ws.setClock(BASE_CLOCK);
    await ws.resetCounts();

    for (let i = 0; i < 20; i++) {
      await ws.advance(100);
      await ws.simulateUse();
    }

    const counts = await ws.counts();
    expect(counts).toEqual({
      getSingle: 0,
      getBatch: 0,
      lastUseGets: 0,
      lastUsePuts: 1,
      launchKvGets: 1,
      getAlarm: 1,
      setAlarm: 1,
      deleteAlarm: 0,
    });

    // Advancing past the 5 s persist interval writes LAST_USE_KEY again without re-reading getAlarm or LAUNCH_KEY.
    await ws.advance(5_000);
    await ws.simulateUse();
    const afterWindow = await ws.counts();
    expect(afterWindow.lastUsePuts).toBe(2);
    expect(afterWindow.lastUseGets).toBe(0);
    expect(afterWindow.launchKvGets).toBe(1);
    expect(afterWindow.getAlarm).toBe(1);
  });

  it("containerState() makes 1 batched storage.get instead of 3 sequential calls", async () => {
    const ws = spy(`state-${crypto.randomUUID()}`);
    await ws.seedStorage({
      "t3flare:container-leased": true,
      "t3flare:container-last-use": BASE_CLOCK + 123,
      "t3flare:container-started-at": BASE_CLOCK,
    });
    await ws.resetCounts();

    const state = await ws.containerState();
    expect(state.leased).toBe(true);
    expect(state.lastUse).toBe(BASE_CLOCK + 123);
    expect(state.startedAt).toBe(BASE_CLOCK);

    const counts = await ws.counts();
    expect(counts.getBatch).toBe(1);
    expect(counts.getSingle).toBe(0);
  });

  it("eviction safety: fresh instance reads persisted LAST_USE_KEY from storage and persists on first use", async () => {
    const name = `evict-${crypto.randomUUID()}`;
    const persistedAt = BASE_CLOCK;
    await spy(name).seedStorage({
      "t3flare:container-last-use": persistedAt,
    });
    await spy(name).evict();

    // Fresh DO instance has #lastUse === undefined and #lastUsePersistedAt === 0.
    await afterEvict(() => spy(name).setClock(persistedAt + 10_000));
    await spy(name).resetCounts();

    // Scheduling an alarm without knownLastUse reads LAST_USE_KEY once from storage and schedules based on it.
    await spy(name).scheduleAlarmOnly();
    const afterSchedule = await spy(name).counts();
    expect(afterSchedule.lastUseGets).toBe(1);
    expect(afterSchedule.setAlarm).toBe(1);

    // First #noteUse() on the fresh instance persists LAST_USE_KEY immediately because #lastUsePersistedAt === 0.
    await spy(name).advance(1_000);
    const usedAt = await spy(name).simulateUse();
    const afterUse = await spy(name).counts();
    expect(afterUse.lastUsePuts).toBe(1);
    expect(afterUse.lastUseGets).toBe(1);
    expect((await spy(name).containerState()).lastUse).toBe(usedAt);
  });

  it("alarm() reads LAST_USE_KEY at most once on a cold instance, 0 times when warm, and skips getAlarm", async () => {
    const name = `alarm-${crypto.randomUUID()}`;
    const started = BASE_CLOCK;
    await spy(name).seedStorage({
      "t3flare:container-leased": true,
      "t3flare:container-last-use": started,
      "t3flare:container-started-at": started,
    });
    await spy(name).evict();

    await afterEvict(() => spy(name).setClock(started + 10_000));
    await spy(name).setRunning(true);
    await spy(name).resetCounts();

    // Cold instance: reads LAST_USE_KEY once (never twice across idle check + #scheduleAlarm) and skips getAlarm.
    await spy(name).triggerAlarm();
    const coldCounts = await spy(name).counts();
    expect(coldCounts.lastUseGets).toBe(1);
    expect(coldCounts.getAlarm).toBe(0);
    expect(coldCounts.setAlarm).toBe(1);
    expect(await spy(name).readAlarm()).not.toBeNull();

    // Warm instance: subsequent alarm reads LAST_USE_KEY 0 times and still skips getAlarm.
    await spy(name).advance(10_000);
    await spy(name).resetCounts();
    await spy(name).triggerAlarm();
    const warmCounts = await spy(name).counts();
    expect(warmCounts.lastUseGets).toBe(0);
    expect(warmCounts.getAlarm).toBe(0);
    expect(warmCounts.setAlarm).toBe(1);
  });
});
