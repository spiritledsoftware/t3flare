// Atomic multi-skill batching on `change_skills` (`set_agents`, `enable`, `disable`, `remove`):
// direction-based batch tiering (narrowing = free, any widening or enable = asked), exact per-skill
// `touchedKeys` & before/proposed snapshots, overlap & silent rebase, atomic validation with zero partial
// writes, and a 52-skill serial vs batched benchmark.
import { EMPTY_HARNESS } from "@t3flare/harness-registry";
import { afterEach, describe, expect, it } from "vitest";

import { csrfToken } from "../src/harness/csrf.ts";
import { handleHarness } from "../src/harness/panel.ts";
import { changeText } from "../src/settings/render.ts";
import { HOST, settingsFixture, type SettingsFixture, structured, textOf } from "./settingsFixture.ts";
import { skillMd } from "./skillRepo.fixture.ts";

let fixture: SettingsFixture | undefined;
afterEach(() => {
  fixture?.dispose();
  fixture = undefined;
});

const world = () => {
  fixture = settingsFixture({ harness: EMPTY_HARNESS });
  return fixture;
};

const panelPost = async (f: SettingsFixture, path: string, body: unknown) =>
  handleHarness(
    new Request(`https://${HOST}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: `https://${HOST}`,
        "sec-fetch-site": "same-origin",
        "x-t3flare-csrf": await csrfToken(f.store.csrfKey(), "owner-sub", f.now()),
      },
      body: JSON.stringify(body),
    }),
    f.panel(),
  );

const seedSkills = async (f: SettingsFixture, names: ReadonlyArray<string>) => {
  const files: Record<string, string> = {};
  const folders: Array<string> = [];
  for (const name of names) {
    files[`skills/${name}/SKILL.md`] = skillMd(name, `Skill ${name}.`);
    folders.push(`skills/${name}`);
  }
  const commit = f.github.push("o/r", files);
  const res = await panelPost(f, "/_t3flare/settings/api/skills/install", { source: "o/r", commit, folders });
  expect(res.status).toBe(200);
};

describe("change_skills atomic multi-skill batching", () => {
  it("applies batch set_agents, disable, enable, and remove with ADR-0035 direction tiering and +1 revision bumps", async () => {
    const f = world();
    const agent = f.durable("thread-bulk-ops");
    await seedSkills(f, ["alpha", "beta", "gamma"]);
    const rev0 = f.skills.store.revision();
    expect(rev0).toBe(3);

    // 1. Batch set_agents narrowing ("all" -> ["durable", "claude"]): free, applies immediately in 1 call (+1 rev).
    const narrow = await f.call(agent, "change_skills", {
      expectedRevision: rev0,
      op: "set_agents",
      names: ["gamma", "alpha", "gamma"],
      agents: ["claude", "durable"],
    });
    expect(structured(narrow)).toMatchObject({ status: "applied", revision: rev0 + 1 });
    expect(f.skills.store.get("alpha")?.agents).toEqual(["durable", "claude"]);
    expect(f.skills.store.get("gamma")?.agents).toEqual(["durable", "claude"]);
    expect(f.skills.store.get("beta")?.agents).toBe("all");

    // 2. Identical batch set_agents -> unchanged (no revision bump).
    const same = await f.call(agent, "change_skills", {
      expectedRevision: rev0 + 1,
      op: "set_agents",
      names: ["alpha", "gamma"],
      agents: ["durable", "claude"],
    });
    expect(structured(same)).toMatchObject({ status: "unchanged", revision: rev0 + 1 });

    // 3. Mixed batch set_agents: beta narrows ("all" -> ["durable", "codex"]) while alpha widens/moves sideways
    //    (["durable", "claude"] -> ["durable", "codex"]) -> entire batch is asked!
    const mixed = await f.call(agent, "change_skills", {
      expectedRevision: rev0 + 1,
      op: "set_agents",
      names: ["beta", "alpha"],
      agents: ["durable", "codex"],
    });
    const mixedReq = structured(mixed)?.requestId as string;
    expect(mixedReq).toMatch(/^chg_/);
    const mixedRecord = f.deps.changes.get(mixedReq)!;
    expect(mixedRecord.touchedKeys).toEqual(["skill:alpha", "skill:beta"]);
    expect(changeText(mixedRecord.shown!)).toContain("alpha");
    expect(changeText(mixedRecord.shown!)).toContain("beta");
    expect(structured(await f.resume(agent, mixedReq, { action: "accept" }))).toMatchObject({
      status: "applied",
      revision: rev0 + 2,
    });
    expect(f.skills.store.get("alpha")?.agents).toEqual(["durable", "codex"]);
    expect(f.skills.store.get("beta")?.agents).toEqual(["durable", "codex"]);

    // 4. Batch disable -> free, applies immediately (+1 rev).
    const disabled = await f.call(agent, "change_skills", {
      expectedRevision: rev0 + 2,
      op: "disable",
      names: ["alpha", "beta", "gamma"],
    });
    expect(structured(disabled)).toMatchObject({ status: "applied", revision: rev0 + 3 });
    expect(f.skills.store.list().every((s) => !s.enabled)).toBe(true);

    // 5. Batch enable -> asked, pauses for approval and applies atomically on accept (+1 rev).
    const enabled = await f.call(agent, "change_skills", {
      expectedRevision: rev0 + 3,
      op: "enable",
      names: ["alpha", "beta"],
    });
    const enableReq = structured(enabled)?.requestId as string;
    expect(enableReq).toMatch(/^chg_/);
    expect(f.deps.changes.get(enableReq)?.touchedKeys).toEqual(["skill:alpha", "skill:beta"]);
    expect(structured(await f.resume(agent, enableReq, { action: "accept" }))).toMatchObject({
      status: "applied",
      revision: rev0 + 4,
    });
    expect(f.skills.store.get("alpha")?.enabled).toBe(true);
    expect(f.skills.store.get("beta")?.enabled).toBe(true);
    expect(f.skills.store.get("gamma")?.enabled).toBe(false);

    // 6. Batch remove -> free, applies immediately (+1 rev).
    const removed = await f.call(agent, "change_skills", {
      expectedRevision: rev0 + 4,
      op: "remove",
      names: ["alpha", "gamma"],
    });
    expect(structured(removed)).toMatchObject({ status: "applied", revision: rev0 + 5 });
    expect(f.skills.store.list().map((s) => s.name)).toEqual(["beta"]);
  });

  it("enforces exact per-skill touchedKeys, canonical hashing, overlap detection, silent rebase, and out-of-band conflicts", async () => {
    const f = world();
    const agent = f.durable("thread-bulk-scope");
    await seedSkills(f, ["alpha", "beta", "gamma"]);
    const rev0 = f.skills.store.revision();

    // Narrow alpha and beta first so a subsequent widening pauses.
    expect(
      structured(
        await f.call(agent, "change_skills", {
          expectedRevision: rev0,
          op: "set_agents",
          names: ["alpha", "beta"],
          agents: ["durable"],
        }),
      ),
    ).toMatchObject({ status: "applied", revision: rev0 + 1 });

    // Open widening batch on alpha & beta.
    const openBatch = await f.call(agent, "change_skills", {
      expectedRevision: rev0 + 1,
      op: "set_agents",
      names: ["beta", "alpha"],
      agents: ["durable", "claude"],
    });
    const reqId = structured(openBatch)?.requestId as string;
    expect(reqId).toMatch(/^chg_/);

    // Repeating with different order & duplicates reuses the same open change (canonical hash).
    const repeat = await f.call(agent, "change_skills", {
      expectedRevision: rev0 + 1,
      op: "set_agents",
      names: ["alpha", "beta", "alpha"],
      agents: ["claude", "durable"],
    });
    expect(structured(repeat)?.requestId).toBe(reqId);

    // A single-skill write touching beta overlaps on skill:beta.
    const overlap = await f.call(agent, "change_skills", {
      expectedRevision: rev0 + 1,
      op: "disable",
      name: "beta",
    });
    expect(structured(overlap)).toMatchObject({
      status: "conflict",
      reason: "overlap",
      touchedKeys: ["skill:beta"],
    });

    // Disjoint edit on gamma bumps revision without conflicting with alpha/beta -> silent rebase!
    expect(
      (
        await panelPost(f, "/_t3flare/settings/api/skills/agents", {
          name: "gamma",
          agents: ["durable"],
        })
      ).status,
    ).toBe(200);
    expect(structured(await f.resume(agent, reqId, { action: "accept" }))).toMatchObject({
      status: "applied",
      rebased: true,
    });
    expect(f.skills.store.get("alpha")?.agents).toEqual(["durable", "claude"]);
    expect(f.skills.store.get("beta")?.agents).toEqual(["durable", "claude"]);
    expect(f.skills.store.get("gamma")?.agents).toEqual(["durable"]);

    // Out-of-band edit on one skill in a pending batch triggers conflict naming only that skill.
    const revNow = f.skills.store.revision();
    const openAll = await f.call(agent, "change_skills", {
      expectedRevision: revNow,
      op: "set_agents",
      names: ["alpha", "beta"],
      agents: "all",
    });
    const allReq = structured(openAll)?.requestId as string;
    expect(
      (
        await panelPost(f, "/_t3flare/settings/api/skills/agents", {
          name: "beta",
          agents: ["durable", "pi"],
        })
      ).status,
    ).toBe(200);
    const conflict = await f.resume(agent, allReq, { action: "accept" });
    expect(structured(conflict)).toMatchObject({
      status: "conflict",
      reason: "out-of-band",
      changeId: allReq,
      conflicts: [
        {
          key: "skill:beta",
          expectedBefore: { agents: ["durable", "claude"] },
          currentValue: { agents: ["durable", "pi"] },
          proposedValue: { agents: "all" },
        },
      ],
    });
  });

  it("rejects invalid batch inputs and unknown skills atomically with zero partial writes", async () => {
    const f = world();
    const agent = f.durable("thread-bulk-invalid");
    await seedSkills(f, ["alpha", "beta"]);
    const rev = f.skills.store.revision();

    // Both name and names -> refused.
    const both = await f.call(agent, "change_skills", {
      expectedRevision: rev,
      op: "disable",
      name: "alpha",
      names: ["beta"],
    });
    expect(structured(both)).toMatchObject({ status: "refused" });
    expect(textOf(both)).toContain("not both");

    // Empty names -> refused.
    const empty = await f.call(agent, "change_skills", {
      expectedRevision: rev,
      op: "disable",
      names: [],
    });
    expect(structured(empty)).toMatchObject({ status: "refused" });

    // names on install -> refused.
    const onInstall = await f.call(agent, "change_skills", {
      expectedRevision: rev,
      op: "install",
      names: ["alpha"],
      source: "o/r",
      commit: "a".repeat(40),
      folders: ["skills/alpha"],
    });
    expect(structured(onInstall)).toMatchObject({ status: "refused" });

    // Unknown skill mixed with valid skills -> atomic rejection, zero partial writes, revision unchanged!
    const unknown = await f.call(agent, "change_skills", {
      expectedRevision: rev,
      op: "disable",
      names: ["alpha", "does-not-exist", "beta"],
    });
    expect(structured(unknown)).toMatchObject({ status: "refused" });
    expect(textOf(unknown)).toContain("does-not-exist");
    expect(f.skills.store.revision()).toBe(rev);
    expect(f.skills.store.get("alpha")?.enabled).toBe(true);
    expect(f.skills.store.get("beta")?.enabled).toBe(true);
  });

  it("benchmarks 52 serial change_skills calls vs 1 batched change_skills call", async () => {
    const skillNames = Array.from({ length: 52 }, (_, i) => `skill-${String(i + 1).padStart(2, "0")}`);

    // Baseline: 52 serial change_skills calls (narrowing set_agents on 52 skills).
    const fSerial = settingsFixture({ harness: EMPTY_HARNESS });
    try {
      const agent = fSerial.durable("thread-bench-serial");
      await seedSkills(fSerial, skillNames);
      let rev = fSerial.skills.store.revision();
      let serialCalls = 0;
      const t0 = performance.now();
      for (const name of skillNames) {
        const res = await fSerial.call(agent, "change_skills", {
          expectedRevision: rev,
          op: "set_agents",
          name,
          agents: ["durable", "claude"],
        });
        expect(structured(res)).toMatchObject({ status: "applied" });
        rev = structured(res)?.revision as number;
        serialCalls++;
      }
      const serialMs = performance.now() - t0;

      // Batched: 1 change_skills call across all 52 skills.
      const fBatch = settingsFixture({ harness: EMPTY_HARNESS });
      try {
        const batchAgent = fBatch.durable("thread-bench-batch");
        await seedSkills(fBatch, skillNames);
        const batchRev0 = fBatch.skills.store.revision();
        const t1 = performance.now();
        const res = await fBatch.call(batchAgent, "change_skills", {
          expectedRevision: batchRev0,
          op: "set_agents",
          names: skillNames,
          agents: ["durable", "claude"],
        });
        const batchMs = performance.now() - t1;
        expect(structured(res)).toMatchObject({ status: "applied", revision: batchRev0 + 1 });
        expect(fBatch.skills.store.list().every((s) => JSON.stringify(s.agents) === '["durable","claude"]')).toBe(true);

        console.log(
          JSON.stringify({
            benchmark: "change_skills_52_skills",
            serialCalls,
            batchCalls: 1,
            callReductionFactor: serialCalls,
            serialMs: Number(serialMs.toFixed(2)),
            batchMs: Number(batchMs.toFixed(2)),
            msSpeedup: Number((serialMs / Math.max(batchMs, 0.01)).toFixed(2)),
            serialRevisionBumps: rev - 52,
            batchRevisionBumps: 1,
          }),
        );
        expect(serialCalls).toBe(52);
        expect(batchMs).toBeLessThan(serialMs);
      } finally {
        fBatch.dispose();
      }
    } finally {
      fSerial.dispose();
    }
  });
});
