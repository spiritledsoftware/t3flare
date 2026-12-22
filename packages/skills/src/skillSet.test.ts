// The Environment skill set as it travels (SPI-1148; #362 scoped per agent): its hash over the mounted view, the path
// rule both the install and every Workspace apply, the per-agent projection of the mount, and the merge that filters
// each agent's own skills — so a set the Environment keeps is always one a Workspace can mount, and no agent sees
// another's.
import { describe, expect, it } from "vitest";

import {
  agentProjectedFiles,
  EMPTY_SKILL_SET_HASH,
  environmentSkillPath,
  listingOfSet,
  sha256Hex,
  skillFilePathProblem,
  skillSetHash,
  skillSetOf,
  skillSetProblem,
  SKILLS_MOUNT_ROOT,
  withEnvironmentSkills,
  withEnvironmentSkillsFor,
} from "./skillSet.ts";
import { environmentPrecedenceOf } from "./cliRoots.ts";
import { type SkillAgentScope, SKILL_AGENTS } from "./skillAgents.ts";

describe("skillSetHash", () => {
  it("is order-independent and matches the per-file digest hash", async () => {
    expect(await skillSetHash({})).toBe(EMPTY_SKILL_SET_HASH);
    const set = await skillSetOf({ "a/SKILL.md": "x", "a/ref/notes.md": "é漢" });
    expect(await skillSetHash({ "a/ref/notes.md": "é漢", "a/SKILL.md": "x" })).toBe(set.hash);
    const fromDigests = await skillSetHash(
      {},
      {
        "a/SKILL.md": "2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881",
        "a/ref/notes.md": await sha256Hex("é漢"),
      },
    );
    expect(fromDigests).toBe(set.hash);
  });
});

describe("skillFilePathProblem & skillSetProblem", () => {
  it("refuses path traversal, control chars, file/dir collisions, and UTF-8 byte overflows", () => {
    for (const path of ["a\\b/SKILL.md", "a/\0", "a/b\nc", "a/\u001b", "a//b", "a/./b", "a/../b", "/a", "a/"])
      expect(skillFilePathProblem(path)).toBeDefined();
    expect(skillFilePathProblem(`a/${"x".repeat(256)}`)).toMatch(/255/);
    expect(skillFilePathProblem(`a/${"漢".repeat(90)}/${"漢".repeat(90)}`)).toMatch(/512/);
    expect(skillSetProblem({ hash: "h", files: { "a/b": "x", "a/b/c": "y" } })).toMatch(/also a directory/);
  });

  it("refuses a set whose agent scopes are not scopes, and accepts one whose entries are", () => {
    expect(skillSetProblem({ hash: "h", files: {}, agents: { a: ["nobody"] } })).toMatch(/agents/);
    expect(skillSetProblem({ hash: "h", files: {}, agents: { a: [] } })).toMatch(/agents/);
    expect(skillSetProblem({ hash: "h", files: {}, agents: ["pi"] })).toMatch(/no agents/);
    expect(skillSetProblem({ hash: "h", files: {}, agents: { a: ["pi", "claude"] } })).toBeUndefined();
  });
});

describe("agentProjectedFiles (#362)", () => {
  const md = (name: string) => `---\nname: ${name}\ndescription: The ${name} skill.\n---\nSteps.\n`;
  const files = { "a/SKILL.md": md("a"), "a/ref/notes.md": "n", "b/SKILL.md": md("b") };

  it("mounts a skill under each agent it is scoped to, and under every agent by default", () => {
    expect(Object.keys(agentProjectedFiles(files)).sort()).toEqual(
      SKILL_AGENTS.flatMap((agent) => [`${agent}/a/SKILL.md`, `${agent}/a/ref/notes.md`, `${agent}/b/SKILL.md`]).sort(),
    );
    const scoped = agentProjectedFiles(files, { a: ["pi", "durable"], b: "all" });
    expect(scoped["pi/a/SKILL.md"]).toBe(md("a"));
    expect(scoped["durable/a/SKILL.md"]).toBe(md("a"));
    expect(Object.keys(scoped).some((path) => path.startsWith("codex/a/"))).toBe(false);
    expect(Object.keys(scoped).filter((path) => path.endsWith("b/SKILL.md"))).toHaveLength(SKILL_AGENTS.length);
    // An agent scoped to no skills has no directory at all — which is why the Container's lock makes all six (#362):
    // a CLI linking into its own could not make one there once the parent is read-only.
    expect(
      Object.keys(agentProjectedFiles(files, { a: ["pi"], b: ["pi"] })).every((path) => path.startsWith("pi/")),
    ).toBe(true);
  });

  it("lists each agent's own skills at its own mount, and none of another's", () => {
    const projected = agentProjectedFiles(files, { a: ["pi", "durable"], b: "all" });
    expect(listingOfSet(projected, "durable").map((skill) => skill.filePath)).toEqual([
      `${SKILLS_MOUNT_ROOT}/durable/a/SKILL.md`,
      `${SKILLS_MOUNT_ROOT}/durable/b/SKILL.md`,
    ]);
    expect(listingOfSet(projected, "claude").map((skill) => skill.name)).toEqual(["b"]);
    expect(listingOfSet(projected, "codex").map((skill) => skill.name)).toEqual(["b"]);
  });
});

describe("CLI skill precedence (SPI-1153) and agent scoping (#362)", () => {
  const repoSkill = (name: string, root: string) => ({
    name,
    description: `Repo ${name}.`,
    filePath: `/workspace/repo/${root}/${name}/SKILL.md`,
    disableModelInvocation: false,
  });
  const entry = (name: string, agents: SkillAgentScope) => ({
    name,
    description: `Env ${name}.`,
    disableModelInvocation: false,
    agents,
  });
  const repo = (skills: ReadonlyArray<ReturnType<typeof repoSkill>>) => ({ skills, skipped: [], omitted: 0 });

  it("resolves per-root precedence, at the asking agent's own mount, and picks the deepest root a path is below", () => {
    const answer = withEnvironmentSkillsFor(
      (skill) => (skill.filePath.includes("/.opencode/") ? "repo" : "environment"),
      [entry("a", "all"), entry("b", "all")],
      repo([repoSkill("a", ".opencode/skills"), repoSkill("b", ".agents/skills")]),
      "opencode",
    );
    expect(answer.skills.map((skill) => skill.filePath)).toEqual([
      `${SKILLS_MOUNT_ROOT}/opencode/b/SKILL.md`,
      "/workspace/repo/.opencode/skills/a/SKILL.md",
    ]);
    expect(answer.skipped.map((skip) => skip.path)).toEqual([
      "/workspace/repo/.agents/skills/b/SKILL.md",
      `${SKILLS_MOUNT_ROOT}/opencode/a/SKILL.md`,
    ]);
    expect(
      environmentPrecedenceOf("opencode", "/workspace/repo/.agents/skills/vendored/.opencode/skills/x/SKILL.md"),
    ).toBe("repo");
    expect(environmentPrecedenceOf("codex", "/workspace/repo/pkg/.agents/skills/x/SKILL.md")).toBe("both");
    expect(environmentPrecedenceOf("opencode", "/elsewhere/x/SKILL.md")).toBe("environment");
  });

  it("shows an agent only the skills scoped to it, so no agent leaks another's", () => {
    const environment = [entry("d-only", ["durable"]), entry("for-pi", ["pi"]), entry("everyone", "all")];
    const own: Readonly<Record<string, ReadonlyArray<string>>> = {
      durable: ["d-only", "everyone"],
      pi: ["for-pi", "everyone"],
      codex: ["everyone"],
      claude: ["everyone"],
      opencode: ["everyone"],
      antigravity: ["everyone"],
    };
    for (const agent of SKILL_AGENTS) {
      const answer = withEnvironmentSkillsFor(() => "environment", environment, repo([]), agent);
      expect(answer.skills.map((skill) => skill.filePath)).toEqual(
        own[agent]!.map((name) => environmentSkillPath(agent, name)),
      );
    }
  });

  it("drops anything the Workspace listed under the mount root, and merges Pi Durable's view at the durable mount", () => {
    const listed = {
      skills: [
        { ...repoSkill("old", ".agents/skills"), filePath: `${SKILLS_MOUNT_ROOT}/old/SKILL.md` },
        repoSkill("x", ".agents/skills"),
      ],
      skipped: [{ path: `${SKILLS_MOUNT_ROOT}/gone/SKILL.md`, reason: "listed under the mount" }],
      omitted: 0,
    };
    const answer = withEnvironmentSkills([entry("x", "all")], listed);
    expect(answer.skills.map((skill) => skill.filePath)).toEqual([`${SKILLS_MOUNT_ROOT}/durable/x/SKILL.md`]);
    expect(answer.skipped.map((skip) => skip.path)).toEqual(["/workspace/repo/.agents/skills/x/SKILL.md"]);
  });
});
