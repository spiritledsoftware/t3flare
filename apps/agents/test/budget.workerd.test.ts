// ContainerBudget DO on real workerd SQLite: lease cap/release, renewal vs exact expiry, and lowering budget below
// running holders without breaking renewals.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import type { FakeClockContainerBudget, SettingContainerBudget } from "./workerd.fixture.ts";

const LEASE_MS = 300;
const bindings = env as unknown as {
  CONTAINER_BUDGET: DurableObjectNamespace<FakeClockContainerBudget>;
  SETTING_BUDGET: DurableObjectNamespace<SettingContainerBudget>;
};
const budget = () => bindings.CONTAINER_BUDGET.get(bindings.CONTAINER_BUDGET.newUniqueId());
const settingBudget = () => bindings.SETTING_BUDGET.get(bindings.SETTING_BUDGET.newUniqueId());

describe("ContainerBudget", () => {
  it("enforces the lease limit, allows holder re-acquire, and frees room on release", async () => {
    const b = budget();
    expect((await b.acquire("a")).ok).toBe(true);
    expect((await b.acquire("b")).ok).toBe(true);
    expect((await b.acquire("c")).ok).toBe(false);
    expect((await b.acquire("a")).ok).toBe(true);
    await b.release("a");
    expect((await b.acquire("c")).ok).toBe(true);
  });

  it("keeps renewed leases alive and expires unrenewed leases at exact LEASE_MS", async () => {
    const b = budget();
    await b.acquire("running");
    await b.acquire("lost");
    await b.advance(LEASE_MS - 1);
    expect((await b.state()).leases.map((l) => l.holder)).toEqual(["running", "lost"]);
    expect((await b.renew("running")).ok).toBe(true);
    await b.advance(1);
    expect((await b.state()).leases.map((l) => l.holder)).toEqual(["running"]);
    expect((await b.renew("lost")).ok).toBe(false);
    expect((await b.acquire("next")).ok).toBe(true);
  });

  it("when lowered below running count, keeps existing renewals working while refusing new starts until room opens", async () => {
    const b = settingBudget();
    expect((await b.acquire("a", 2)).ok).toBe(true);
    expect((await b.acquire("b", 2)).ok).toBe(true);
    expect(await b.acquire("c", 1)).toMatchObject({ ok: false, running: ["a", "b"], max: 1 });
    expect((await b.renew("a")).ok).toBe(true);
    expect((await b.renew("b")).ok).toBe(true);
    await b.release("a");
    expect((await b.acquire("c", 1)).ok).toBe(false);
    await b.release("b");
    expect((await b.acquire("c", 1)).ok).toBe(true);
  });

  it("renew() performs 1 KV read and 1 KV write without re-reading leases or budget", async () => {
    const b = settingBudget();
    expect((await b.acquire("holder", 2)).ok).toBe(true);
    await b.advance(100);
    await b.resetKvCounts();

    const renewed = await b.renew("holder");
    expect(renewed).toMatchObject({ ok: true, running: ["holder"] });
    expect(await b.kvCounts()).toEqual({ gets: 1, puts: 1, budgetGets: 0 });
  });

  it("tracks leases accurately at budget === 0 and enforces immediately when raised", async () => {
    const b = settingBudget();
    expect((await b.acquire("a", 0)).ok).toBe(true);
    expect((await b.acquire("b", 0)).ok).toBe(true);
    expect((await b.renew("a")).ok).toBe(true);

    const snapshot = await b.state();
    expect(snapshot.max).toBe(0);
    expect(snapshot.leases.map((l) => l.holder).sort()).toEqual(["a", "b"]);

    const refused = await b.acquire("c", 1);
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.max).toBe(1);
      expect([...refused.running].sort()).toEqual(["a", "b"]);
    }
  });
});
