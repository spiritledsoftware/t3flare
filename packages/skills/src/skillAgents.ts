// The agents an Environment skill may be scoped to (#362): Pi Durable by its own name and the five CLI agents
// (SPI-1151). A skill's scope says which of them see it: `"all"`, kept distinct from listing every ID so an agent added
// later is in by itself, or a non-empty subset. The Environment validates a scope on write and stores the subset as
// sorted, deduplicated JSON; a NULL column (a row from before #362) is `"all"`.

import type { CliAgent } from "./cliRoots.ts";

/** An agent an Environment skill may be scoped to: Pi Durable, or one of the CLI agents (SPI-1151). */
export type SkillAgent = "durable" | CliAgent;

/**
 * The canonical agent IDs, in the order the Settings page shows them (#362). `durable` is Pi Durable; the rest are
 * `CLI_AGENTS`' own names.
 */
export const SKILL_AGENTS = [
  "durable",
  "codex",
  "pi",
  "claude",
  "opencode",
  "antigravity",
] as const satisfies ReadonlyArray<SkillAgent>;

/** Which agents see an Environment skill: every one, or a non-empty subset of `SKILL_AGENTS`. */
export type SkillAgentScope = "all" | readonly SkillAgent[];

export const isSkillAgent = (value: unknown): value is SkillAgent =>
  typeof value === "string" && (SKILL_AGENTS as ReadonlyArray<string>).includes(value);

/** Why `value` is not a scope an Environment skill may take, or undefined when it is one. */
export const skillAgentScopeProblem = (value: unknown): string | undefined => {
  if (value === "all") return undefined;
  if (!Array.isArray(value) || value.length === 0)
    return `is ${JSON.stringify(value)}; agents is "all" or a non-empty array of ${SKILL_AGENTS.join(", ")}`;
  for (const id of value)
    if (!isSkillAgent(id)) return `holds ${JSON.stringify(id)}, which is not one of ${SKILL_AGENTS.join(", ")}`;
  return undefined;
};

/** A scope that passed `skillAgentScopeProblem`, with its IDs deduplicated and in `SKILL_AGENTS`' order. */
export const normalizeSkillAgentScope = (scope: SkillAgentScope): SkillAgentScope => {
  if (scope === "all") return "all";
  const order = new Map(SKILL_AGENTS.map((agent, index) => [agent, index] as const));
  return [...new Set(scope)].sort((a, b) => order.get(a)! - order.get(b)!);
};

/** Whether `scope` (validated, or read back from a row) lets `agent` see the skill. */
export const scopeIncludes = (scope: SkillAgentScope, agent: SkillAgent): boolean =>
  scope === "all" || scope.includes(agent);

/**
 * The agents a scope's skills are mounted for (#362): `"all"` is each of `SKILL_AGENTS`, so an agent added later is in
 * by itself; a subset is itself.
 */
export const agentsOfScope = (scope: SkillAgentScope): readonly SkillAgent[] =>
  scope === "all" ? SKILL_AGENTS : scope;
