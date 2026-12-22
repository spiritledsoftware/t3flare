// The canonical agent IDs and a skill's scope (#362): validation, normalization, and which agents a scope covers —
// `"all"` kept distinct from listing all six, so an agent added later is in by itself.
import { describe, expect, it } from "vitest";

import {
  agentsOfScope,
  isSkillAgent,
  normalizeSkillAgentScope,
  scopeIncludes,
  skillAgentScopeProblem,
  SKILL_AGENTS,
} from "./skillAgents.ts";

describe("skillAgentScopeProblem", () => {
  it('accepts "all" and non-empty subsets of the canonical IDs, and nothing else', () => {
    expect(skillAgentScopeProblem("all")).toBeUndefined();
    expect(skillAgentScopeProblem(["durable"])).toBeUndefined();
    expect(skillAgentScopeProblem([...SKILL_AGENTS])).toBeUndefined();
    // Duplicates are the normalizer's, not the validator's: `["pi", "pi"]` is accepted and deduplicated on write.
    expect(skillAgentScopeProblem(["pi", "pi"])).toBeUndefined();
    for (const bad of [[], ["durable", "gpt"], "codex", ["codex", 7], null])
      expect(skillAgentScopeProblem(bad)).toBeDefined();
    expect(skillAgentScopeProblem([""])).toMatch(/not one of/);
  });
});

describe("normalizeSkillAgentScope", () => {
  it('deduplicates and orders a subset by SKILL_AGENTS, and keeps "all" as itself', () => {
    expect(normalizeSkillAgentScope(["opencode", "pi", "durable", "pi"])).toEqual(["durable", "pi", "opencode"]);
    expect(normalizeSkillAgentScope("all")).toBe("all");
  });
});

describe("agentsOfScope", () => {
  it('covers every agent for "all" and only the subset\'s own for a subset', () => {
    expect(agentsOfScope("all")).toEqual(SKILL_AGENTS);
    expect(agentsOfScope(["codex", "pi"])).toEqual(["codex", "pi"]);
  });
});

describe("scopeIncludes", () => {
  it('lets every agent into "all", and a subset\'s own only', () => {
    expect(scopeIncludes("all", "durable")).toBe(true);
    expect(scopeIncludes(["pi", "claude"], "claude")).toBe(true);
    expect(scopeIncludes(["pi", "claude"], "opencode")).toBe(false);
    expect(isSkillAgent("antigravity")).toBe(true);
    expect(isSkillAgent("cursor")).toBe(false);
  });
});
