// The Skills HTTP API's agent scope (#362): the overview and a view expose `agents`, an install takes one (validated
// and normalized), an update preserves it unless the request moves it, and `/agents` is the one change that moves it
// alone. Over the fake GitHub, as the panel's own reads are.
import { describe, expect, it } from "vitest";

import { skillsChange, skillsOverview, SKILLS_WRITE_ROUTES, viewSkill } from "../src/skills/api.ts";
import { harnessStore } from "../src/harness/store.ts";
import { skillStore } from "../src/skills/store.ts";
import { fakeGithub, skillMd } from "./skillRepo.fixture.ts";
import { nodeSqlStorage } from "./nodeSqlStorage.ts";

const github = fakeGithub();
const kv = new Map<string, unknown>();
const kvApi = {
  get: <T>(key: string) => kv.get(key) as T | undefined,
  put: <T>(key: string, value: T) => void kv.set(key, value),
};
const store = skillStore({
  sql: nodeSqlStorage(),
  transactionSync: (closure) => closure(),
  harness: harnessStore(kvApi),
  kv: kvApi,
});

const deps = {
  store,
  reader: async () => ({ reader: github.reader, how: "installation" as const }),
  unauthenticated: () => false,
  caller: "test",
  now: () => 1_000,
};

/** `owner/repo` at a commit holding `tools/<name>/SKILL.md`, pushed as a new commit; the commit's SHA. */
const commitOf = (name: string, body = "Steps."): string =>
  github.push("owner/repo", { [`tools/${name}/SKILL.md`]: skillMd(name, body) });

describe("GET /api/skills and /api/skills/view expose agents (#362)", () => {
  it('list each kept skill\'s scope, "all" by default', async () => {
    const commit = commitOf("a");
    await skillsChange(deps, "/install", { source: "owner/repo", commit, folders: ["tools/a"], agents: ["pi"] });
    const commitB = commitOf("b");
    await skillsChange(deps, "/install", { source: "owner/repo", commit: commitB, folders: ["tools/b"] });
    const byName = new Map(skillsOverview(deps).skills.map((row) => [row.name, row.agents]));
    expect(byName.get("a")).toEqual(["pi"]);
    expect(byName.get("b")).toBe("all");
    expect(viewSkill(deps, "a")).toMatchObject({ status: 200 });
    expect((viewSkill(deps, "a") as { json: { skill: { agents: unknown } } }).json.skill.agents).toEqual(["pi"]);
  });
});

describe("POST /api/skills/install takes a scope (#362)", () => {
  it("keeps the named agents, normalized, and refuses an unknown ID or an empty subset", async () => {
    const commit = commitOf("c");
    const answer = await skillsChange(deps, "/install", {
      source: "owner/repo",
      commit,
      folders: ["tools/c"],
      agents: ["claude", "pi", "pi"],
    });
    expect(answer).toMatchObject({ status: 200 });
    expect(store.get("c")?.agents).toEqual(["pi", "claude"]);
    for (const agents of [["claude", "gpt"], [], "codex", { pi: true }])
      expect(
        await skillsChange(deps, "/install", { source: "owner/repo", commit, folders: ["tools/c"], agents }),
      ).toMatchObject({ status: 400 });
  });
});

describe("POST /api/skills/update preserves the scope, or moves it (#362)", () => {
  it("keeps the row's scope when the request names none, and takes the one it names", async () => {
    const first = commitOf("d");
    await skillsChange(deps, "/install", { source: "owner/repo", commit: first, folders: ["tools/d"], agents: ["pi"] });
    const second = commitOf("d", "Newer steps.");
    const kept = await skillsChange(deps, "/update", { name: "d", commit: second });
    expect(kept).toMatchObject({ status: 200 });
    expect(store.get("d")?.agents).toEqual(["pi"]);
    const moved = await skillsChange(deps, "/update", { name: "d", commit: second, agents: "all" });
    expect(moved).toMatchObject({ status: 200 });
    expect(store.get("d")?.agents).toBe("all");
    expect(await skillsChange(deps, "/update", { name: "d", commit: second, agents: ["nope"] })).toMatchObject({
      status: 400,
    });
  });
});

describe("POST /api/skills/agents moves a scope alone (#362)", () => {
  it("updates an installed skill's scope and the set's hash, and refuses what is not the change", async () => {
    expect(SKILLS_WRITE_ROUTES).toContain("/agents");
    const commit = commitOf("e");
    await skillsChange(deps, "/install", { source: "owner/repo", commit, folders: ["tools/e"], agents: ["pi"] });
    const before = store.hash();
    const answer = await skillsChange(deps, "/agents", { name: "e", agents: ["pi", "codex"] });
    expect(answer).toMatchObject({ status: 200, json: { ok: true, action: "skill-scope" } });
    expect(store.get("e")?.agents).toEqual(["codex", "pi"]);
    expect(store.hash()).not.toBe(before);
    expect(await skillsChange(deps, "/agents", { name: "e", agents: "all" })).toMatchObject({
      status: 200,
      json: { ok: true, action: "skill-scope" },
    });
    expect(store.get("e")?.agents).toBe("all");
    // What is not the change: an unknown name, a missing field, a scope that is not one.
    expect(await skillsChange(deps, "/agents", { name: "missing", agents: ["pi"] })).toMatchObject({ status: 404 });
    expect(await skillsChange(deps, "/agents", { name: "e" })).toMatchObject({ status: 400 });
    expect(await skillsChange(deps, "/agents", { name: "e", agents: [] })).toMatchObject({ status: 400 });
    expect(await skillsChange(deps, "/agents", { name: "e", agents: ["agent-7"] })).toMatchObject({ status: 400 });
  });
});
