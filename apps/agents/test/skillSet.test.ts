// A Workspace's take of a set whose scope changed (#362): the Container's wait is built from the per-agent mounted
// view, so a scope change alone adds and removes the right agent directories and cleans stale entries at once. Fakes,
// no Durable Object; the store itself is `skillSet.workerd.test.ts` (its module reads computer).
import { describe, expect, it } from "vitest";

import { type SkillAgentScope, type SkillSet } from "@t3flare/skills";

import { takeSkillSet } from "../src/workspace/skillSetTake.ts";
import { type LegacySkillsSweepState, sweepLegacySkillsMount } from "../src/workspace/skillSetWait.ts";

const md = (name: string) => `---\nname: ${name}\ndescription: The ${name} skill.\n---\nSteps.\n`;

const set = (hash: string, files: Record<string, string>, agents?: Record<string, SkillAgentScope>): SkillSet => ({
  hash,
  files,
  ...(agents === undefined ? {} : { agents }),
});

/** The take's store, held in memory: what the Workspace's `skillSetStore` answers it for. */
const heldStore = (held: SkillSet) => {
  let current = held;
  let refusal: { readonly hash: string; readonly message: string } | undefined;
  return {
    hash: () => current.hash,
    files: () => current.files,
    agents: () => current.agents ?? {},
    refused: () => refusal,
    refuse: (next: { readonly hash: string; readonly message: string }) => void (refusal = next),
    clearRefused: () => void (refusal = undefined),
    /** What a mount does to the store: the held set becomes what was mounted. */
    replace: (next: SkillSet) => void (current = next),
  };
};

/** The take's deps over a store holding `held`, recording what was mounted and what the Container's wait was told. */
const takeOf = (held: SkillSet) => {
  const storage = heldStore(held);
  const mounted: Array<SkillSet> = [];
  const waits: Array<unknown> = [];
  return {
    deps: {
      workspace: "w",
      store: storage,
      read: async () => undefined,
      mount: async (next: SkillSet) => {
        mounted.push(next);
        storage.replace(next);
        return {};
      },
      report: async () => undefined,
      awaitContainer: async (expectation: unknown) => {
        waits.push(expectation);
        return undefined;
      },
      warn: () => undefined,
    },
    mounted,
    waits,
  };
};

describe("takeSkillSet (#362)", () => {
  it("takes a set whose scope alone moved, mounting it and waiting for the added agent directory", async () => {
    const { deps, mounted, waits } = takeOf(set("h1", { "a/SKILL.md": md("a") }, { a: ["pi"] }));
    const scope: SkillSet = set("h2", { "a/SKILL.md": md("a") }, { a: ["pi", "claude"] });
    const answer = await takeSkillSet({ ...deps, read: async () => scope }, "h2");
    expect(answer).toMatchObject({ taken: true, hash: "h2" });
    expect(mounted).toEqual([scope]);
    expect(waits[0]).toMatchObject({ present: [{ path: "claude/a/SKILL.md" }], removed: [] });
  });

  it("waits for the removed agent directories when a scope narrows, so stale entries are cleaned at once", async () => {
    const { deps, waits } = takeOf(set("h1", { "a/SKILL.md": md("a") }, { a: ["pi", "claude", "codex"] }));
    const narrowed: SkillSet = set("h2", { "a/SKILL.md": md("a") }, { a: ["pi"] });
    await takeSkillSet({ ...deps, read: async () => narrowed }, "h2");
    expect(waits[0]).toMatchObject({ present: [], removed: ["claude/a/SKILL.md", "codex/a/SKILL.md"] });
  });

  it("takes nothing when the hash is the one held", async () => {
    const { deps } = takeOf(set("empty", {}));
    expect(await takeSkillSet({ ...deps, read: async () => set("h2", {}) }, "empty")).toMatchObject({ taken: false });
  });
});

describe("sweepLegacySkillsMount (#362)", () => {
  it("persists pending before deleting the mount and retries fs.rm after a transient failure", async () => {
    let state: LegacySkillsSweepState | undefined;
    let mounted = true;
    const events: Array<string> = [];
    let rmCalls = 0;

    const run = () =>
      sweepLegacySkillsMount({
        state: () => state,
        setState: (next) => {
          events.push(`state:${next}`);
          state = next;
        },
        mounted: () => mounted,
        deleteMount: () => {
          events.push("deleteMount");
          mounted = false;
        },
        removeFiles: async () => {
          rmCalls += 1;
          events.push(`rm:${rmCalls}`);
          if (rmCalls === 1) throw new Error("EROFS");
        },
        warn: () => void events.push("warn"),
      });

    await expect(run()).rejects.toThrow("EROFS");
    // `"pending"` was persisted before deleting `_vfs_mounts`, and `"done"` was not written after `fs.rm` threw.
    expect(state).toBe("pending");
    expect(mounted).toBe(false);
    expect(events).toEqual(["state:pending", "warn", "deleteMount", "rm:1"]);

    // Second attempt sees `mounted === false` but `state === "pending"`, so it still runs `fs.rm` and then marks done.
    await run();
    expect(state).toBe("done");
    expect(events).toEqual(["state:pending", "warn", "deleteMount", "rm:1", "rm:2", "state:done"]);

    // Third attempt is a no-op once done.
    await run();
    expect(rmCalls).toBe(2);
  });

  it("marks a fresh workspace done immediately without running fs.rm", async () => {
    let state: LegacySkillsSweepState | undefined;
    let rmCalls = 0;
    await sweepLegacySkillsMount({
      state: () => state,
      setState: (next) => void (state = next),
      mounted: () => false,
      deleteMount: () => {
        throw new Error("should not delete");
      },
      removeFiles: async () => {
        rmCalls += 1;
      },
      warn: () => {
        throw new Error("should not warn");
      },
    });
    expect(state).toBe("done");
    expect(rmCalls).toBe(0);
  });
});
