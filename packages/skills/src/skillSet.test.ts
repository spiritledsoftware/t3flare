// The Environment skill set as it travels (SPI-1148): its hash, and the path rule both the install and every Workspace
// apply, so a set the Environment keeps is always one a Workspace can mount.
import { describe, expect, it } from "vitest";

import {
  EMPTY_SKILL_SET_HASH,
  sha256Hex,
  skillFilePathProblem,
  skillSetHash,
  skillSetOf,
  skillSetProblem,
  withEnvironmentSkillsFor,
} from "./skillSet.ts";
import { environmentPrecedenceOf } from "./cliRoots.ts";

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
});

describe("CLI skill precedence (SPI-1153)", () => {
  it("resolves per-root precedence and picks the deepest root a path is below", () => {
    const repoSkill = (name: string, root: string) => ({
      name,
      description: `Repo ${name}.`,
      filePath: `/workspace/repo/${root}/${name}/SKILL.md`,
      disableModelInvocation: false,
    });
    const answer = withEnvironmentSkillsFor(
      (skill) => (skill.filePath.includes("/.opencode/") ? "repo" : "environment"),
      [
        { name: "a", description: "Env a.", disableModelInvocation: false },
        { name: "b", description: "Env b.", disableModelInvocation: false },
      ],
      { skills: [repoSkill("a", ".opencode/skills"), repoSkill("b", ".agents/skills")], skipped: [], omitted: 0 },
    );
    expect(answer.skills.map((skill) => skill.filePath)).toEqual([
      "/workspace/.agents/skills/b/SKILL.md",
      "/workspace/repo/.opencode/skills/a/SKILL.md",
    ]);
    expect(
      environmentPrecedenceOf("opencode", "/workspace/repo/.agents/skills/vendored/.opencode/skills/x/SKILL.md"),
    ).toBe("repo");
    expect(environmentPrecedenceOf("codex", "/workspace/repo/pkg/.agents/skills/x/SKILL.md")).toBe("both");
    expect(environmentPrecedenceOf("opencode", "/elsewhere/x/SKILL.md")).toBe("environment");
  });
});
