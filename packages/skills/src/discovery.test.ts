// Repo skills' discovery (SPI-1147 §1): roots and directories in order, the rules table, the cap, and the Environment
// skill set's precedence.
import { describe, expect, it } from "vitest";

import { directoriesUp, discoverSkills, type Skill, withoutTrailingSlashes } from "./discovery.ts";
import { memoryFiles, skillMd } from "./testing.ts";

const ROOT = "/workspace/repo";
const at = (cwd: string, files: Record<string, string>, environment: ReadonlyArray<Skill> = []) =>
  discoverSkills(memoryFiles(files), { cwd, root: ROOT, environment });

describe("Repo skills' discovery", () => {
  it("enforces precedence: Environment > nearest cwd to repo root > .pi/.agents/.claude, stopping at repo root", async () => {
    const environment: Skill = {
      name: "env",
      description: "owner env",
      filePath: "/workspace/.t3flare/skills/env/SKILL.md",
      disableModelInvocation: false,
    };
    const found = await at(
      `${ROOT}/pkg/app`,
      {
        [`/workspace/.agents/skills/above/SKILL.md`]: skillMd({ name: "above", description: "above the repo" }),
        [`${ROOT}/.agents/skills/env/SKILL.md`]: skillMd({ name: "env", description: "fork shadow" }),
        [`${ROOT}/.claude/skills/x/SKILL.md`]: skillMd({ name: "x", description: "root claude" }),
        [`${ROOT}/pkg/.claude/skills/x/SKILL.md`]: skillMd({ name: "x", description: "pkg claude" }),
        [`${ROOT}/pkg/app/.agents/skills/y/SKILL.md`]: skillMd({ name: "y", description: "app agents" }),
        [`${ROOT}/.pi/skills/y/SKILL.md`]: skillMd({ name: "y", description: "root pi" }),
        [`${ROOT}/.agents/skills/z/SKILL.md`]: skillMd({ name: "z", description: "root agents" }),
        [`${ROOT}/.pi/skills/z/SKILL.md`]: skillMd({ name: "z", description: "root pi z" }),
      },
      [environment],
    );
    expect(found.skills.map((skill) => skill.description)).toEqual([
      "owner env",
      "app agents",
      "pkg claude",
      "root pi z",
    ]);
  });

  it("skips unmentionable skill names and never descends dot directories, node_modules, or below a skill", async () => {
    const files: Record<string, string> = {
      [`${ROOT}/.agents/skills/group/real/SKILL.md`]: skillMd({ name: "ns:tool_x-1", description: "d" }),
      [`${ROOT}/.agents/skills/.hidden/SKILL.md`]: skillMd({ name: "hidden", description: "d" }),
      [`${ROOT}/.agents/skills/node_modules/dep/SKILL.md`]: skillMd({ name: "dep", description: "d" }),
      [`${ROOT}/.agents/skills/group/real/nested/SKILL.md`]: skillMd({ name: "nested", description: "d" }),
    };
    for (const bad of ["a".repeat(65), "has space", "dotted.name", "123", "_private", "-x", "2e5"]) {
      files[`${ROOT}/.agents/skills/bad-${bad}/SKILL.md`] = skillMd({ name: bad, description: "d" });
    }
    const found = await at(ROOT, files);
    expect(found.skills.map((skill) => skill.name)).toEqual(["ns:tool_x-1"]);
  });

  it("trims a cwd with a long run of slashes in linear time (no ReDoS)", () => {
    const started = performance.now();
    expect(withoutTrailingSlashes(`/workspace/repo${"/".repeat(60_000)}a`)).toHaveLength(60_016);
    expect(directoriesUp(`/workspace/repo${"/".repeat(60_000)}a/`, "/workspace/repo")).toEqual([
      "/workspace/repo/a",
      "/workspace/repo",
    ]);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});
