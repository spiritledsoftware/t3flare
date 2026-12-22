// The Workspace's held skill set (#362), under workerd where its module lives (it reads computer): the store keeps
// each skill's agent scope and lists the durable view at its own mount, a replace is wholesale, and a failed remount
// falls back to the held set with its scope intact.
import { describe, expect, it } from "vitest";

import { type SkillAgentScope, type SkillSet } from "@t3flare/skills";

import { mountWithFallback, skillSetStore } from "../src/workspace/skillSet.ts";

const md = (name: string) => `---\nname: ${name}\ndescription: The ${name} skill.\n---\nSteps.\n`;

/** A `SyncKvStorage` over a Map, as the DO's own storage behaves for these keys. */
const kv = (): SyncKvStorage => {
  const map = new Map<string, unknown>();
  return {
    get: <T>(key: string): T | undefined => map.get(key) as T | undefined,
    put: <T>(key: string, value: T): void => {
      map.set(key, value);
    },
    delete: (key: string): boolean => map.delete(key),
    list: <T>(options?: { prefix?: string }): Iterable<[string, T]> =>
      [...map.entries()].filter(([key]) => key.startsWith(options?.prefix ?? "")) as Iterable<[string, T]>,
  };
};

const storeOf = (kvStorage: SyncKvStorage) =>
  skillSetStore({ kv: kvStorage, transactionSync: <T>(closure: () => T) => closure() });

const store = () => {
  const kvStorage = kv();
  return { store: storeOf(kvStorage), kv: kvStorage };
};

const set = (hash: string, files: Record<string, string>, agents?: Record<string, SkillAgentScope>): SkillSet => ({
  hash,
  files,
  ...(agents === undefined ? {} : { agents }),
});

describe("skillSetStore (#362)", () => {
  it("keeps each skill's scope, lists the durable view at its own mount, and replaces a scope change wholesale", () => {
    const { store: held } = store();
    held.replace(set("h1", { "a/SKILL.md": md("a") }, { a: ["pi", "durable"] }));
    expect(held.agents()).toEqual({ a: ["pi", "durable"] });
    expect(held.listing().map((skill) => skill.filePath)).toEqual(["/workspace/.t3flare/skills/durable/a/SKILL.md"]);
    // A skill not scoped to durable is not in its view; one scoped to all is. A wire set names only non-"all" scopes,
    // and the store keeps what it is given, its projection reading a "all" entry the same as none.
    held.replace(set("h2", { "a/SKILL.md": md("a"), "b/SKILL.md": md("b") }, { a: ["pi"], b: "all" }));
    expect(held.listing().map((skill) => skill.name)).toEqual(["b"]);
    expect(held.files()).toEqual({ "a/SKILL.md": md("a"), "b/SKILL.md": md("b") });
    expect(held.agents()).toEqual({ a: ["pi"], b: "all" });
  });

  it("serves no listing held from before #362, which named the flat mount", () => {
    const { kv: kvStorage } = store();
    // What an upgraded Workspace's storage holds: the flat mount's listing under the hash it was taken at.
    kvStorage.put("t3flare:skills:hash", "h1");
    kvStorage.put("t3flare:skills:listing", [
      {
        name: "a",
        description: "The a skill.",
        filePath: "/workspace/.agents/skills/a/SKILL.md",
        disableModelInvocation: false,
      },
    ]);
    const held = storeOf(kvStorage);
    expect(held.hash()).toBe("h1");
    expect(held.listing()).toEqual([]);
    // The next take replaces it wholesale (the Environment's hash moved with the projection).
    held.replace(set("h2", { "a/SKILL.md": md("a") }));
    expect(held.listing().map((skill) => skill.filePath)).toEqual(["/workspace/.t3flare/skills/durable/a/SKILL.md"]);
  });

  it("keeps the held set's scope when a remount falls back to it", async () => {
    const { store: held } = store();
    held.replace(set("h1", { "a/SKILL.md": md("a") }, { a: ["pi"] }));
    const answer = await mountWithFallback(
      held,
      // The new set's remount fails; the held set's succeeds, so that is what the mount serves again (E1 is only
      // reached when that fails too).
      async () => {
        if (held.hash() === "h2") throw new Error("no mount");
      },
      set("h2", { "a/SKILL.md": md("a") }),
      () => undefined,
    );
    expect(answer.error).toBeDefined();
    expect(held.hash()).toBe("h1");
    expect(held.agents()).toEqual({ a: ["pi"] });
  });
});
