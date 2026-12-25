// Change tiers (ADR-0035 §3, plan D5, refined by #364): whether a Settings change runs on its own (`free`) or waits for
// an answer (`asked`). Decided by direction: what narrows what agents have, reach, spend or run is free; what widens
// it, puts new text or code in front of them, destroys something, or turns off a Guard is asked. Fails closed: anything
// this function does not know (an unknown extension, setting, key or operation, a setting with no declared tier, a tool
// whose own hint is unknown) is asked. A change that moves nothing is `unchanged`.
//
// Pure over the stored entities, so the panel, the Settings server and the tests judge with the same function. It does
// not validate: the registry's change functions refuse what is malformed, before or after this runs.
import {
  applyEnvironmentChange,
  type ContainerResources,
  CONTAINER_SIZES,
  CUSTOM_SIZE,
  type EnvironmentChange,
  ENVIRONMENT_SETTINGS,
  customResources,
  type EnvironmentKey,
  type ResolvedEnvironment,
  resolveEnvironment,
  settingOf,
  type StoredEnvironment,
} from "./environment.ts";
import { type EnvironmentFieldSchema, isOff, isSecretField, type SettingTier } from "./fields.ts";
import { isSealedValue, type Variable } from "./variables.ts";
import {
  type ExtensionEntry,
  EXTENSIONS,
  type HarnessChange,
  type McpChange,
  mcpServersOf,
  movedLimits,
  resolveHarness,
  settingsServerElicitationModeOf,
  type StoredHarness,
} from "./index.ts";
import { type Exposure, type McpServerSetting, ownEntry, SETTINGS_SERVER, SETTINGS_SERVER_LIMITS } from "./mcp.ts";
import {
  applyToolsChange,
  builtinTool,
  movedServerTools,
  movedTools,
  resolveTools,
  type ToolsChange,
} from "./tools.ts";

export type ChangeTier = "free" | "asked";

/**
 * Optional Change-page display metadata for an asked change (`oversize` is added by the Settings server):
 * `"skills"` indicates full SKILL.md text and files are available to inspect on the Change page; `"secret"` marks a
 * page password field when shown on the Change page. Never forces browser-only elicitation.
 */
export type NeedsPage = "secret" | "skills";

export type TierVerdict =
  | { readonly tier: ChangeTier; readonly reasons: ReadonlyArray<string>; readonly needsPage?: NeedsPage }
  /** The change moves nothing: it has no tier, and is answered `unchanged`. */
  | { readonly tier: "unchanged"; readonly reasons: ReadonlyArray<string>; readonly needsPage?: undefined };

/** Settings-server changes judged by `mcpTier`. */
export type McpTierChange = McpChange;

/** An Environment skill's agent scope (`"all"` or a non-empty list of canonical agent IDs, #362/#368). */
export type SkillAgentScopeTier = "all" | ReadonlyArray<string>;

/** One named Environment skill mutation inside a `change_skills` batch (`set_agents`, `enable`, `disable`, `remove`). */
export type BatchSkillsTierItem =
  | { readonly op: "remove"; readonly name: string }
  | { readonly op: "enable"; readonly name: string; readonly enabled: boolean }
  | {
      readonly op: "set_agents";
      readonly name: string;
      readonly before: SkillAgentScopeTier;
      readonly after: SkillAgentScopeTier;
    };

/** The Environment skills' operations (ADR-0033, #368), as a tier sees them. */
export type SkillsTierChange =
  | { readonly op: "install" | "update" | "remove"; readonly name?: string }
  | { readonly op: "enable"; readonly name: string; readonly enabled: boolean }
  | {
      readonly op: "set_agents";
      readonly name: string;
      readonly before: SkillAgentScopeTier;
      readonly after: SkillAgentScopeTier;
    }
  | { readonly op: "batch"; readonly items: ReadonlyArray<BatchSkillsTierItem> };

export type TierInput =
  | {
      readonly entity: "extension";
      readonly stored: StoredHarness;
      readonly change: HarnessChange;
      readonly extensions?: ReadonlyArray<ExtensionEntry>;
    }
  | {
      readonly entity: "mcp";
      readonly stored: StoredHarness;
      readonly change: McpTierChange;
    }
  | {
      readonly entity: "tools";
      readonly stored: StoredHarness;
      readonly change: ToolsChange;
      /** Whether t3 asks for its tool in every request (`anthropic/alwaysLoad`), undefined when unknown (not listed). */
      readonly asksForDirect?: (tool: string) => boolean | undefined;
    }
  | { readonly entity: "environment"; readonly stored: StoredEnvironment; readonly change: EnvironmentChange }
  | { readonly entity: "skills"; readonly change: SkillsTierChange };

/** The order Exposure widens in (plan D5): `hidden` < `codemode` < `deferred` = `direct`. */
const EXPOSURE_RANK: Readonly<Record<Exposure, number>> = { hidden: 0, codemode: 1, deferred: 2, direct: 2 };

/** An Exposure's rank; one this function does not know ranks above every other (fails closed). */
const rankOf = (exposure: unknown): number =>
  typeof exposure === "string" ? (ownEntry(EXPOSURE_RANK, exposure) ?? 3) : 3;

/** One part of a change: whether it is asked, and why in words. */
interface Part {
  readonly asked: boolean;
  readonly reason: string;
}

/** The verdict over the parts that move something: asked when any is (plan D5: a call that moves several things). */
const verdictOf = (parts: ReadonlyArray<Part>, needsPage?: NeedsPage): TierVerdict => {
  if (parts.length === 0) return { tier: "unchanged", reasons: [] };
  const asked = parts.filter((part) => part.asked);
  return {
    tier: asked.length > 0 ? "asked" : "free",
    reasons: (asked.length > 0 ? asked : parts).map((part) => part.reason),
    ...(needsPage === undefined ? {} : { needsPage }),
  };
};

/**
 * Where a value ranks for its tier rule: an `off` setting's 0 (no limit, SPI-1386) ranks above every finite limit unless
 * its schema declares `offRank: "low"` (where 0 means a disabled lockout/cooldown — the loosest value, not unbounded);
 * any other value ranks as itself.
 */
const offRank = (schema: EnvironmentFieldSchema | undefined, value: unknown): unknown =>
  schema !== undefined && isOff(schema, value) && !(schema.type === "integer" && schema.offRank === "low")
    ? Number.POSITIVE_INFINITY
    : value;

/** A value as a reason shows it: an `off` setting's 0 as its off word (`offLabel`: "never", "no budget"), else "off". */
const shownValue = (schema: EnvironmentFieldSchema | undefined, value: unknown): string =>
  schema !== undefined && isOff(schema, value)
    ? ((schema.type === "integer" || schema.type === "ports" ? schema.offLabel : undefined) ?? "off")
    : JSON.stringify(value);

/** A file setting's value as a reason shows it: its bytes, never its text (#364). */
const shownFile = (value: unknown): string =>
  typeof value === "string" ? `${new TextEncoder().encode(value).length} bytes of UTF-8` : String(value);

/** One Variable as `fitVariables` reads it, or undefined when the value is not one. */
const variableOf = (value: unknown): Variable | undefined =>
  typeof value === "object" && value !== null && typeof (value as Variable).name === "string"
    ? (value as Variable)
    : undefined;

/** Whether two Variables as `fitVariables` reads them are the same one: name, secret, value and fingerprint (#364). */
const sameVariable = (before: Variable | undefined, after: Variable | undefined): boolean =>
  before !== undefined &&
  after !== undefined &&
  before.name === after.name &&
  before.secret === after.secret &&
  before.value === after.value &&
  (before.fingerprint ?? null) === (after.fingerprint ?? null);

/**
 * One setting's move from `rawBefore` to `rawAfter` under its tier rule; `schema`, its own, ranks an `off` setting's 0
 * (the reason shows the raw values, the rule compares the ranked ones).
 */
const settingPart = (
  name: string,
  tier: SettingTier | undefined,
  rawBefore: unknown,
  rawAfter: unknown,
  schema?: EnvironmentFieldSchema,
): Part => {
  const shown = `${name}: ${shownValue(schema, rawBefore)} to ${shownValue(schema, rawAfter)}`;
  // Compared as ranked: an `off` setting's 0 above every limit.
  const before = offRank(schema, rawBefore);
  const after = offRank(schema, rawAfter);
  if (tier === "free") return { asked: false, reason: `${shown} (free in either direction)` };
  if (tier === "down-free") {
    const down =
      (typeof after === "boolean" && after === false) ||
      (typeof after === "number" && typeof before === "number" && after < before);
    return down ? { asked: false, reason: `${shown} (turned down)` } : { asked: true, reason: `${shown} (turned up)` };
  }
  if (tier === "up-free") {
    // Only an integer raised is free; anything else (a lowered one, a value that is not a number) is asked.
    const up = typeof after === "number" && typeof before === "number" && after > before;
    return up ? { asked: false, reason: `${shown} (turned up)` } : { asked: true, reason: `${shown} (turned down)` };
  }
  if (tier === "removal-free") {
    // Variables (#364): free when every one kept is the same one and at least one is gone; adding or changing one is
    // new text in front of every command, so it is asked.
    const beforeVars = Array.isArray(rawBefore) ? (rawBefore as ReadonlyArray<unknown>).map(variableOf) : [];
    const afterVars = Array.isArray(rawAfter) ? (rawAfter as ReadonlyArray<unknown>).map(variableOf) : [];
    const removalsOnly =
      afterVars.length < beforeVars.length &&
      afterVars.every((afterVar) => beforeVars.some((beforeVar) => sameVariable(beforeVar, afterVar)));
    return removalsOnly
      ? { asked: false, reason: `${name}: ${beforeVars.length} to ${afterVars.length} (removed)` }
      : { asked: true, reason: `${name}: ${beforeVars.length} to ${afterVars.length} (set anew)` };
  }
  if (tier === "clear-free") {
    // A file setting (#364): cleared, nothing of it runs in a Container again, so it narrows; any other change is new
    // text or code in front of agents.
    return rawAfter === "" && rawBefore !== ""
      ? { asked: false, reason: `${name}: ${shownFile(rawBefore)} to empty (cleared)` }
      : { asked: true, reason: `${name}: ${shownFile(rawBefore)} to ${shownFile(rawAfter)} (new text)` };
  }
  return { asked: true, reason: `${shown} (every change to it is asked)` };
};

const extensionTier = (
  stored: StoredHarness,
  change: HarnessChange,
  extensionsList: ReadonlyArray<ExtensionEntry> = EXTENSIONS,
): TierVerdict => {
  const entry = extensionsList.find((each) => each.id === change.extension);
  if (entry === undefined)
    return { tier: "asked", reasons: [`${change.extension}: not an extension this registry knows`] };
  const current = resolveHarness(stored, {}, extensionsList).extensions[entry.id]!;
  const parts: Array<Part> = [];
  // Only `false` narrows; anything else that is not `true` would resolve to the default, so it is asked (fails closed).
  if (change.enabled !== undefined && typeof change.enabled !== "boolean")
    parts.push({ asked: true, reason: `${entry.id}: a switch that is not true or false` });
  else if (change.enabled !== undefined && change.enabled !== current.enabled) {
    if (change.enabled) parts.push({ asked: true, reason: `${entry.id}: turned on` });
    else if (entry.guard === true) parts.push({ asked: true, reason: `${entry.id}: a Guard turned off` });
    else parts.push({ asked: false, reason: `${entry.id}: turned off` });
  }
  for (const [key, value] of Object.entries(change.settings ?? {})) {
    const setting = ownEntry(entry.settings, key);
    if (setting === undefined) {
      parts.push({ asked: true, reason: `${entry.id}.${key}: not a setting this registry knows` });
      continue;
    }
    if (isSecretField(setting.schema)) {
      const rawBefore = stored.global.extensions?.[entry.id]?.settings?.[key];
      const hadSecret = isSealedValue(rawBefore);
      if (!hadSecret && value === "") continue;
      if (hadSecret && isSealedValue(value) && rawBefore.fingerprint === value.fingerprint) continue;
      const action = value === "" ? "secret value cleared" : hadSecret ? "secret value changed" : "secret value set";
      parts.push({ asked: true, reason: `${entry.id}.${key}: ${action} (every change to it is asked)` });
      continue;
    }
    const before = current.settings[key];
    if (before === value) continue;
    // A Guard's settings are asked whatever their own rule (plan D5).
    parts.push(
      settingPart(`${entry.id}.${key}`, entry.guard === true ? undefined : setting.tier, before, value, setting.schema),
    );
  }
  return verdictOf(parts);
};

const mcpTier = (stored: StoredHarness, change: McpTierChange): TierVerdict => {
  const server = change.server;
  const servers = mcpServersOf(stored);
  const current = ownEntry(servers, server);
  const isSettingsServer = current?.kind === "settings";
  // The Settings server's own entry follows the direction rule as any entry does (#364, superseding plan D5's
  // asked-in-either-direction for it): narrowing it — turning it or its writes off, hiding its tools, tightening a
  // limit — is free; widening it, and a change of its Elicitation mode, is asked.
  if (current === undefined) return { tier: "asked", reasons: [`${server}: not a server in the set`] };
  const parts: Array<Part> = [];
  if (change.enabled !== undefined && typeof change.enabled !== "boolean")
    parts.push({ asked: true, reason: `${server}: a switch that is not true or false` });
  else if (change.enabled !== undefined && change.enabled !== current.enabled) {
    parts.push(
      change.enabled
        ? { asked: true, reason: `${server}: turned on` }
        : { asked: false, reason: `${server}: turned off` },
    );
  }
  // The Settings server's writes switch (plan D2): only its own entry has one, so every move of it is judged by
  // direction — off narrows what its callers may do, on widens it.
  if (change.writes !== undefined && !isSettingsServer)
    parts.push({ asked: true, reason: `${server}: has no writes switch` });
  else if (change.writes !== undefined && change.writes !== (current.writes ?? true)) {
    parts.push(
      change.writes
        ? { asked: true, reason: `${server}: write tools turned on` }
        : { asked: false, reason: `${server}: write tools turned off` },
    );
  }
  if (change.elicitationMode !== undefined) {
    const before = settingsServerElicitationModeOf(stored);
    if (change.elicitationMode !== before) {
      parts.push({ asked: true, reason: `${server}: elicitation mode ${before} to ${change.elicitationMode}` });
    }
  }
  // The Settings server's limits (SPI-1322): each that moves is a part under its own declared rule (#364), so
  // tightening one (lowering counts, or lengthening the strike window, lock or repeat) is free and loosening it is
  // asked; one that stays (a form posts every limit on each save) is none, so a save that moves nothing is `unchanged`.
  if (change.limits !== undefined && !isSettingsServer) parts.push({ asked: true, reason: `${server}: has no limits` });
  else if (change.limits !== undefined) {
    for (const { key, before, after } of movedLimits(stored, change.limits)) {
      const name = `${server}.limits.${key}`;
      const limit = ownEntry(SETTINGS_SERVER_LIMITS, key);
      parts.push(
        before === undefined
          ? { asked: true, reason: `${name}: not a limit this registry knows` }
          : settingPart(name, limit?.tier, before, after, limit?.schema),
      );
    }
  }
  const exposureAfter = change.exposure ?? current.exposure;
  if (change.exposure !== undefined && change.exposure !== current.exposure) {
    const up = rankOf(change.exposure) > rankOf(current.exposure);
    parts.push({ asked: up, reason: `${server}: Exposure ${current.exposure} to ${change.exposure}` });
  }
  // Each tool named, against its effective Exposure before and after (its own, else the server's).
  for (const [tool, exposure] of Object.entries(change.toolExposure ?? {})) {
    const toolOwn = ownEntry(current.toolExposure, tool);
    const before = toolOwn ?? current.exposure;
    const after = exposure ?? exposureAfter;
    if (before === after && (exposure ?? undefined) === toolOwn) continue;
    if (before === after) {
      // Its own Exposure set or cleared to what it already was: nothing an agent sees moves.
      parts.push({ asked: false, reason: `${server}/${tool}: Exposure stays ${after}` });
      continue;
    }
    parts.push({ asked: rankOf(after) > rankOf(before), reason: `${server}/${tool}: Exposure ${before} to ${after}` });
  }
  return verdictOf(parts);
};

/** Each tool's Exposure before and after, as MCP tools' are judged: widening is asked, narrowing free. */
const toolsTier = (
  stored: StoredHarness,
  change: ToolsChange,
  asksForDirect: (tool: string) => boolean | undefined,
): TierVerdict => {
  const applied = applyToolsChange(stored, change);
  // Malformed: the change function refuses it; until then it is asked.
  if (!applied.ok) return { tier: "asked", reasons: [applied.error] };
  const moved = (move: { readonly tool: string; readonly before: Exposure; readonly after: Exposure }): Part => ({
    asked: rankOf(move.after) > rankOf(move.before),
    reason: `${move.tool}: Exposure ${move.before} to ${move.after}`,
  });
  const parts: Array<Part> = [];
  for (const move of movedTools(resolveTools(stored.global), resolveTools(applied.harness.global), asksForDirect)) {
    parts.push(moved(move));
    // Hiding code mode or tool search narrows it but widens the tools that fall back (codemode.ts), MCP servers' too.
    const widens = builtinTool(move.tool)?.hidingWidens;
    if (move.after === "hidden" && widens !== undefined)
      parts.push({ asked: true, reason: `${move.tool} hidden: ${widens}` });
  }
  // A preset moves MCP servers' tools too; a preset rewriting the Settings server's own entry stays asked, one that
  // moves no tool's Exposure (a redundant own Exposure cleared) included (#364 narrows the single change to the
  // server's own entry, `mcpTier`; a preset is a bulk move of every tool at once, not a narrowing).
  const [before, after] = [mcpServersOf(stored), mcpServersOf(applied.harness)];
  let settingsMoved = false;
  for (const move of movedServerTools(before, after)) {
    const part = moved(move);
    settingsMoved ||= move.server === SETTINGS_SERVER;
    parts.push(
      move.server === SETTINGS_SERVER
        ? { asked: true, reason: `${part.reason} (the Settings server's own entry)` }
        : part,
    );
  }
  // A preset changes only an entry's Exposures.
  const exposuresOf = (server: McpServerSetting | undefined) =>
    JSON.stringify([
      server?.exposure,
      Object.entries(server?.toolExposure ?? {}).sort(([a], [b]) => a.localeCompare(b)),
    ]);
  if (exposuresOf(before[SETTINGS_SERVER]) !== exposuresOf(after[SETTINGS_SERVER]) && !settingsMoved) {
    parts.push({
      asked: true,
      reason: `${SETTINGS_SERVER}: its own entry rewritten (the Settings server's own entry)`,
    });
  }
  return verdictOf(parts);
};

/**
 * The Container size's move (#364, `size-free`): free when it shrinks — every resource at most the before one's and one
 * less, the custom size read from each side's own resolved resources — and asked when it widens or moves sideways.
 */
const sizePart = (key: EnvironmentKey, before: ResolvedEnvironment, after: ResolvedEnvironment): Part => {
  const resources = (resolved: ResolvedEnvironment): ContainerResources | undefined =>
    resolved.containerSize === CUSTOM_SIZE
      ? customResources(resolved)
      : (ownEntry(CONTAINER_SIZES, resolved.containerSize)?.resources as ContainerResources | undefined);
  const dims = ["vcpu", "memoryMib", "diskMb"] as const;
  const beforeRes = resources(before);
  const afterRes = resources(after);
  const shrinks =
    beforeRes !== undefined &&
    afterRes !== undefined &&
    dims.every((dim) => afterRes[dim] <= beforeRes[dim]) &&
    dims.some((dim) => afterRes[dim] < beforeRes[dim]);
  const shown = `${key}: ${String(before.containerSize)} to ${String(after.containerSize)}`;
  return shrinks ? { asked: false, reason: `${shown} (turned down)` } : { asked: true, reason: `${shown} (turned up)` };
};

/**
 * One Environment setting's move under its own rule (#364): `size-free` needs the resolved records either side (a
 * custom size's resources are three other settings); every other rule takes its values alone, as `settingPart` reads
 * them.
 */
const environmentPart = (key: EnvironmentKey, before: ResolvedEnvironment, after: ResolvedEnvironment): Part =>
  settingOf(key).tier === "size-free"
    ? sizePart(key, before, after)
    : settingPart(key, settingOf(key).tier, before[key], after[key], settingOf(key).schema);

const environmentTier = (stored: StoredEnvironment, change: EnvironmentChange): TierVerdict => {
  for (const key of Object.keys(change.settings))
    if (ownEntry(ENVIRONMENT_SETTINGS as Readonly<Record<string, unknown>>, key) === undefined)
      return { tier: "asked", reasons: [`${key}: not a setting this registry knows`] };
  const applied = applyEnvironmentChange(stored, change);
  // Malformed: the change function refuses it; until then it is asked.
  if (!applied.ok) return { tier: "asked", reasons: [applied.error] };
  const before = resolveEnvironment(stored);
  const after = resolveEnvironment(applied.environment);
  return verdictOf(applied.changed.map((key) => environmentPart(key, before, after)));
};

const shownSkillScope = (scope: SkillAgentScopeTier): string => (scope === "all" ? "all agents" : scope.join(", "));

const isValidScopeTier = (scope: unknown): scope is SkillAgentScopeTier =>
  scope === "all" ||
  (Array.isArray(scope) && scope.length > 0 && scope.every((id) => typeof id === "string" && id.trim() !== ""));

const skillItemParts = (change: BatchSkillsTierItem): ReadonlyArray<Part> => {
  const { name } = change;
  switch (change.op) {
    case "remove":
      // Removing a skill narrows what agents have (#364); installing, updating and enabling stay asked.
      return [{ asked: false, reason: `${name}: removed` }];
    case "enable":
      return [
        change.enabled ? { asked: true, reason: `${name}: enabled` } : { asked: false, reason: `${name}: disabled` },
      ];
    case "set_agents": {
      if (!isValidScopeTier(change.before) || !isValidScopeTier(change.after))
        return [{ asked: true, reason: `${name}: invalid agent scope` }];
      if (change.before === "all" && change.after === "all") return [];
      // `"all"` is distinct from listing every current agent (includes future agents too): moving from `"all"` to any
      // explicit non-empty subset narrows (`free`), and moving from any subset to `"all"` widens (`asked`).
      if (change.before === "all") {
        return [
          {
            asked: false,
            reason: `${name}: agent scope ${shownSkillScope(change.before)} to ${shownSkillScope(change.after)} (narrowed)`,
          },
        ];
      }
      if (change.after === "all") {
        return [
          {
            asked: true,
            reason: `${name}: agent scope ${shownSkillScope(change.before)} to ${shownSkillScope(change.after)} (widened)`,
          },
        ];
      }
      const beforeSet = new Set(change.before);
      const afterSet = new Set(change.after);
      const allInBefore = [...afterSet].every((id) => beforeSet.has(id));
      if (allInBefore && afterSet.size === beforeSet.size) return [];
      const narrowed = allInBefore && afterSet.size < beforeSet.size;
      return [
        {
          asked: !narrowed,
          reason: `${name}: agent scope ${shownSkillScope(change.before)} to ${shownSkillScope(change.after)} (${narrowed ? "narrowed" : "widened"})`,
        },
      ];
    }
  }
};

const skillsTier = (change: SkillsTierChange): TierVerdict => {
  const name = "name" in change && change.name !== undefined ? change.name : "skills";
  switch (change.op) {
    case "install":
      return verdictOf([{ asked: true, reason: `${name}: installed` }], "skills");
    case "update":
      return verdictOf([{ asked: true, reason: `${name}: updated` }], "skills");
    case "remove":
      return verdictOf(skillItemParts({ op: "remove", name }));
    case "enable":
      return verdictOf(skillItemParts(change));
    case "set_agents":
      return verdictOf(skillItemParts(change));
    case "batch":
      return verdictOf(change.items.flatMap(skillItemParts));
    default:
      return { tier: "asked", reasons: ["an operation this registry does not know"] };
  }
};

/** The Change tier of one Settings change against the stored entity it changes (plan D5). */
export const tierOf = (input: TierInput): TierVerdict => {
  switch (input.entity) {
    case "extension":
      return extensionTier(input.stored, input.change, input.extensions);
    case "tools":
      return toolsTier(input.stored, input.change, input.asksForDirect ?? (() => undefined));
    case "mcp":
      return mcpTier(input.stored, input.change);
    case "environment":
      return environmentTier(input.stored, input.change);
    case "skills":
      return skillsTier(input.change);
    default:
      return { tier: "asked", reasons: ["an entity this registry does not know"] };
  }
};
