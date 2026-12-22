// A Workspace's take of a set whose scope changed (#362): the Container's wait is built from the per-agent mounted
// view, so a scope change alone adds and removes the right agent directories and cleans stale entries at once. Fakes,
// no Durable Object; the store itself is `skillSet.workerd.test.ts` (its module reads computer).
import { describe, expect, it } from "vitest";

import { type SkillAgentScope, type SkillSet } from "@t3flare/skills";

import { takeSkillSet } from "../src/workspace/skillSetTake.ts";
import { skillsWaitScript } from "../src/workspace/skillSetWait.ts";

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

  it("takes nothing when the hash is the one held, and waits in the mount root", async () => {
    const { deps } = takeOf(set("empty", {}));
    expect(await takeSkillSet({ ...deps, read: async () => set("h2", {}) }, "empty")).toMatchObject({ taken: false });
    expect(skillsWaitScript("/workspace/.t3flare/skills", 3, "/tmp/none")).toContain("cd /workspace/.t3flare/skills");
  });
});
