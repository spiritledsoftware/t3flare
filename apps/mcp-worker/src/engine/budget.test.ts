// The budget's leases are Promise-based, so this file is too.
// @effect-diagnostics asyncFunction:off globalTimers:off newPromise:off
import { describe, expect, it } from "vitest";
import { makeBudget, POOL_CALL_LIMIT } from "./budget.ts";
import { MiB } from "./units.ts";

/** Whether `promise` has settled once pending callbacks have run. */
const settled = async (promise: Promise<unknown>) => {
  let done = false;

  void promise.then(() => {
    done = true;
  });

  await new Promise((resolve) => setTimeout(resolve, 0));

  return done;
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("the byte budget", () => {
  it("breaks pool deadlocks one call at a time (including when idle holders cannot free enough)", async () => {
    const budget = makeBudget();
    const [idle, a, b, c] = [budget.lease(), budget.lease(), budget.lease(), budget.lease()];

    await idle.charge(512);
    await a.charge(3 * MiB);
    await b.charge(3 * MiB);
    await c.charge(2 * MiB - 512);

    const more = [a.charge(MiB), b.charge(MiB), c.charge(MiB)] as const;
    expect(await settled(more[0])).toBe(true);
    expect(await settled(more[1])).toBe(false);
    expect(await settled(more[2])).toBe(false);

    // Over budget, `a` proceeds until it moves to the large slot and returns its pool bytes.
    expect(await settled(a.charge(MiB))).toBe(true);
    expect(await settled(more[1])).toBe(true);
    expect(await settled(more[2])).toBe(true);
  });

  it("lets a second waiter in over budget only once the first has left the pool", async () => {
    const budget = makeBudget();
    const [a, b, c, d] = [budget.lease(), budget.lease(), budget.lease(), budget.lease()];

    await a.charge(512);
    await b.charge(3 * MiB);
    await c.charge(3 * MiB);
    await d.charge(2 * MiB - 512);

    const more = [a.charge(MiB), b.charge(MiB), c.charge(MiB), d.charge(MiB)] as const;
    expect(await settled(more[0])).toBe(true);
    void budget.lease().charge(1);
    expect(await settled(more[1])).toBe(false);

    a.release();
    expect(await settled(more[1])).toBe(true);
    expect(await settled(more[2])).toBe(false);
  });

  it("counts a call waiting for the large slot as one that will return pool bytes, and drops released waiters", async () => {
    const budget = makeBudget();
    const [large, growing, a, b] = [budget.lease(), budget.lease(), budget.lease(), budget.lease()];

    await large.charge(10 * MiB);
    await growing.charge(3 * MiB);
    await a.charge(3 * MiB);
    await b.charge(2 * MiB);

    const moving = growing.charge(2 * MiB);
    const more = [a.charge(MiB), b.charge(MiB)] as const;
    for (const charge of [moving, ...more]) expect(await settled(charge)).toBe(false);

    large.release();
    for (const charge of [moving, ...more]) expect(await settled(charge)).toBe(true);

    const budget2 = makeBudget();
    const [h1, h2, waiting] = [budget2.lease(), budget2.lease(), budget2.lease()];
    await h1.charge(POOL_CALL_LIMIT);
    await h2.charge(POOL_CALL_LIMIT);
    const stuck = waiting.charge(MiB);
    expect(await settled(stuck)).toBe(false);
    waiting.release();
    expect(await settled(stuck)).toBe(true);
    h1.release();
    expect(await settled(budget2.lease().charge(POOL_CALL_LIMIT))).toBe(true);
  });

  it("wakes a waiter that started waiting before the holder's lease began to expire", async () => {
    let now = 0;
    const budget = makeBudget({ now: () => now, recheckMs: 20 });
    const [holder, waiting] = [budget.lease(), budget.lease()];

    await holder.charge(10 * MiB);
    const stuck = waiting.charge(10 * MiB);
    expect(await settled(stuck)).toBe(false);

    holder.expireIn(50);
    now = 50;
    await sleep(60);
    expect(await settled(stuck)).toBe(true);
  });
});
