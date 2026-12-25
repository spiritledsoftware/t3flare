// Key-scoped touched sets, secret-safe before-snapshots, overlap detection, conflict inspection, and variable rebase
// (#366): allows concurrent non-blocking elicitations across disjoint keys, silent rebase when only untouched keys
// moved, and structured moved-key diffs (with secrets redacted) when a touched key moved out-of-band.
import {
  applyChange,
  applyEnvironmentChange,
  applyToolsChange,
  BUILTIN_TOOLS,
  type EnvironmentKey,
  type ExtensionEntry,
  EXTENSIONS,
  fitStoredVariables,
  fitVariables,
  type HarnessChange,
  isRecord,
  isSealedValue,
  mcpServersOf,
  ownEntry,
  resolveEnvironment,
  resolveHarness,
  SETTINGS_SERVER,
  type StoredEnvironment,
  type StoredHarness,
  type ToolsChange,
  type Variable,
} from "@t3flare/harness-registry";

import type { SkillAgentScope } from "@t3flare/skills";

import { canonicalJson } from "../mcp/canonical.ts";
import type { EnvironmentSkillRow, SkillStore } from "../skills/store.ts";
import type { ChangeRecord } from "./changes.ts";
import type { ChangeEntity, ChangeItem } from "./types.ts";

/** One touched key whose live value moved out-of-band since the change was asked (#366). */
export interface MovedKeyConflict {
  readonly key: string;
  readonly expectedBefore: unknown;
  readonly currentValue: unknown;
  readonly proposedValue: unknown;
}

/** Structured out-of-band conflict payload returned instead of permanently closing a change as `moved` (#366). */
export interface OutOfBandConflict {
  readonly kind: "out-of-band";
  readonly changeId: string;
  readonly entity: ChangeEntity;
  readonly expectedRevision: number;
  readonly currentRevision: number;
  readonly conflicts: ReadonlyArray<MovedKeyConflict>;
}

/** One already-open pending change that overlaps a new write's touched keys (#366). */
export interface PendingOverlap {
  readonly id: string;
  readonly tool: string;
  readonly summary: string;
  readonly overlappingKeys: ReadonlyArray<string>;
  readonly createdAt: string;
}

/** A planned write's exact touched keys and secret-safe before/proposed snapshots. */
export interface ChangeScope {
  readonly touchedKeys: ReadonlyArray<string>;
  readonly beforeSnapshots: Readonly<Record<string, unknown>>;
  readonly proposedSnapshots: Readonly<Record<string, unknown>>;
}

/** Live settings state read synchronously for snapshot comparison and rebase. */
export interface LiveState {
  readonly harness: StoredHarness;
  readonly environment: StoredEnvironment;
  readonly skills?: Pick<SkillStore, "get">;
  readonly extensions?: ReadonlyArray<ExtensionEntry>;
}

/**
 * Whether two touched keys overlap: exact match, one is a parent scope of the other (for example `ext:advisor`
 * overlaps `ext:advisor.correctiveTurns`, while `ext:advisor.correctiveTurns` and `ext:advisor.reviewTimeoutSeconds`
 * remain disjoint), or the full `t3:tools` override map against any `t3:tool:*` entry.
 */
export const keysOverlap = (a: string, b: string): boolean =>
  a === b ||
  a.startsWith(`${b}.`) ||
  b.startsWith(`${a}.`) ||
  (a === "t3:tools" && b.startsWith("t3:tool:")) ||
  (b === "t3:tools" && a.startsWith("t3:tool:"));

/** Unique sorted keys in `proposed` that overlap any key in `existing`. */
export const overlappingKeysOf = (
  proposed: ReadonlyArray<string>,
  existing: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const hits = new Set<string>();
  for (const key of proposed) {
    if (existing.some((other) => keysOverlap(key, other))) hits.add(key);
  }
  return [...hits].sort();
};

/** Secret-safe snapshot of one Variable: plaintext value for plain variables, HMAC fingerprint only for secrets. */
const variableSnapshot = (variable: Variable | undefined): unknown =>
  variable === undefined
    ? null
    : variable.secret
      ? { secret: true, fingerprint: variable.fingerprint ?? "" }
      : { secret: false, value: variable.value };

/** Secret-safe snapshot of one kept Environment skill (metadata, digest and agent scope, never file bodies). */
const skillSnapshot = (row: EnvironmentSkillRow | undefined): unknown =>
  row === undefined
    ? null
    : {
        repo: row.repo,
        path: row.path,
        ref: row.ref,
        commit: row.commit,
        digest: row.digest,
        enabled: row.enabled,
        agents: row.agents,
      };

/**
 * Secret-safe snapshot of one extension setting: checks raw `stored.global.extensions` first because `resolveHarness`
 * blanks sealed secret extension settings (`""`), converting sealed values to `{ secret: true, fingerprint }`.
 */
const extensionSettingSnapshotFrom = (
  stored: StoredHarness,
  extId: string,
  settingKey: string,
  extensions: ReadonlyArray<ExtensionEntry>,
): unknown => {
  const rawStored = ownEntry(ownEntry(stored.global.extensions, extId)?.settings, settingKey);
  if (isSealedValue(rawStored)) return { secret: true, fingerprint: rawStored.fingerprint };
  return ownEntry(resolveHarness(stored, {}, extensions).extensions[extId]?.settings, settingKey) ?? null;
};

/** Synchronously reads the canonical secret-safe snapshot for a single touched key from live state. */
export const snapshotForKey = (key: string, state: LiveState): unknown => {
  if (key.startsWith("env:var:")) {
    const name = key.slice("env:var:".length);
    const variable = fitVariables(state.environment.settings.variables).find((entry) => entry.name === name);
    return variableSnapshot(variable);
  }
  if (key.startsWith("env:")) {
    const field = key.slice("env:".length) as EnvironmentKey;
    const resolved: Readonly<Record<string, unknown>> = resolveEnvironment(state.environment);
    return ownEntry(resolved, field) ?? null;
  }
  if (key.startsWith("ext:")) {
    const rest = key.slice("ext:".length);
    const dot = rest.indexOf(".");
    const extensions = state.extensions ?? EXTENSIONS;
    if (dot === -1) return resolveHarness(state.harness, {}, extensions).extensions[rest]?.enabled ?? false;
    const extId = rest.slice(0, dot);
    const settingKey = rest.slice(dot + 1);
    return extensionSettingSnapshotFrom(state.harness, extId, settingKey, extensions);
  }
  if (key.startsWith("tool:")) {
    const name = key.slice("tool:".length);
    return ownEntry(resolveHarness(state.harness).tools, name) ?? null;
  }
  if (key === "t3:exposure") return resolveHarness(state.harness).t3.exposure;
  if (key === "t3:tools") return state.harness.global.t3?.tools ?? {};
  if (key.startsWith("t3:tool:")) {
    const name = key.slice("t3:tool:".length);
    return ownEntry(state.harness.global.t3?.tools, name) ?? null;
  }
  if (key === "settings-server") return mcpServersOf(state.harness)[SETTINGS_SERVER] ?? null;
  if (key.startsWith("skill:")) {
    const name = key.slice("skill:".length);
    return skillSnapshot(state.skills?.get(name));
  }
  return null;
};

/** Caps displayed string values in conflict diffs so large setup/mise files stay readable and bounded in API/MCP responses. */
const CONFLICT_STRING_MAX = 1024;

/**
 * Redacts a snapshot value before returning it in a conflict diff over HTTP or MCP: secret variables become
 * `{ secret: true, redacted: true }` (no plaintext, no sealed ciphertext, no fingerprint), nested `sealed`/`fingerprint`
 * properties are stripped defensively, and very long strings are truncated for readability.
 */
export const redactConflictValue = (value: unknown): unknown => {
  if (typeof value === "string") {
    return value.length <= CONFLICT_STRING_MAX
      ? value
      : `${value.slice(0, CONFLICT_STRING_MAX)}… [${value.length} chars]`;
  }
  if (Array.isArray(value)) return value.map(redactConflictValue);
  if (isRecord(value)) {
    if (value.secret === true) return { secret: true, redacted: true };
    return Object.fromEntries(
      Object.entries(value).flatMap(([k, inner]) =>
        k === "fingerprint" || k === "sealed" ? [] : [[k, redactConflictValue(inner)]],
      ),
    );
  }
  return value;
};

const sameVariable = (a: Variable, b: Variable): boolean =>
  a.secret === b.secret && a.value === b.value && a.fingerprint === b.fingerprint;

/** Touched keys and before/proposed snapshots for a validated `change_environment` call. */
export const scopeForEnvironment = (
  stored: StoredEnvironment,
  settings: Readonly<Record<string, unknown>>,
): ChangeScope => {
  const applied = applyEnvironmentChange(stored, { settings });
  if (!applied.ok) return { touchedKeys: [], beforeSnapshots: {}, proposedSnapshots: {} };
  const beforeResolved: Readonly<Record<string, unknown>> = resolveEnvironment(stored);
  const afterResolved: Readonly<Record<string, unknown>> = resolveEnvironment(applied.environment);
  const touchedKeys: Array<string> = [];
  const beforeSnapshots: Record<string, unknown> = {};
  const proposedSnapshots: Record<string, unknown> = {};

  for (const key of applied.changed) {
    if (key === "variables") {
      const beforeVars = new Map(fitVariables(stored.settings.variables).map((v) => [v.name, v]));
      const afterVars = new Map(fitVariables(applied.environment.settings.variables).map((v) => [v.name, v]));
      const names = [...new Set([...beforeVars.keys(), ...afterVars.keys()])].sort();
      for (const name of names) {
        const before = beforeVars.get(name);
        const after = afterVars.get(name);
        if (before !== undefined && after !== undefined && sameVariable(before, after)) continue;
        const scopedKey = `env:var:${name}`;
        touchedKeys.push(scopedKey);
        beforeSnapshots[scopedKey] = variableSnapshot(before);
        proposedSnapshots[scopedKey] = variableSnapshot(after);
      }
      continue;
    }
    const scopedKey = `env:${key}`;
    touchedKeys.push(scopedKey);
    beforeSnapshots[scopedKey] = ownEntry(beforeResolved, key) ?? null;
    proposedSnapshots[scopedKey] = ownEntry(afterResolved, key) ?? null;
  }

  return { touchedKeys: [...new Set(touchedKeys)].sort(), beforeSnapshots, proposedSnapshots };
};

/** Touched keys and before/proposed snapshots for a validated `change_extension` call. */
export const scopeForExtension = (
  stored: StoredHarness,
  change: HarnessChange,
  extensions: ReadonlyArray<ExtensionEntry> = EXTENSIONS,
): ChangeScope => {
  const applied = applyChange(stored, change, extensions);
  if (!applied.ok) return { touchedKeys: [], beforeSnapshots: {}, proposedSnapshots: {} };
  const beforeExt = resolveHarness(stored, {}, extensions).extensions[change.extension];
  const afterExt = resolveHarness(applied.harness, {}, extensions).extensions[change.extension];
  const touchedKeys: Array<string> = [];
  const beforeSnapshots: Record<string, unknown> = {};
  const proposedSnapshots: Record<string, unknown> = {};

  if (change.enabled !== undefined && (beforeExt?.enabled ?? false) !== (afterExt?.enabled ?? false)) {
    const key = `ext:${change.extension}`;
    touchedKeys.push(key);
    beforeSnapshots[key] = beforeExt?.enabled ?? false;
    proposedSnapshots[key] = afterExt?.enabled ?? false;
  }
  for (const settingKey of Object.keys(change.settings ?? {})) {
    const beforeVal = extensionSettingSnapshotFrom(stored, change.extension, settingKey, extensions);
    const afterVal = extensionSettingSnapshotFrom(applied.harness, change.extension, settingKey, extensions);
    if (canonicalJson(beforeVal) === canonicalJson(afterVal)) continue;
    const key = `ext:${change.extension}.${settingKey}`;
    touchedKeys.push(key);
    beforeSnapshots[key] = beforeVal;
    proposedSnapshots[key] = afterVal;
  }
  return { touchedKeys: [...new Set(touchedKeys)].sort(), beforeSnapshots, proposedSnapshots };
};

/** Touched keys and before/proposed snapshots for a validated `change_tools` call. */
export const scopeForTools = (stored: StoredHarness, change: ToolsChange): ChangeScope => {
  const applied = applyToolsChange(stored, change);
  if (!applied.ok) return { touchedKeys: [], beforeSnapshots: {}, proposedSnapshots: {} };
  const beforeState: LiveState = { harness: stored, environment: { revision: 0, settings: {} } };
  const afterState: LiveState = { harness: applied.harness, environment: { revision: 0, settings: {} } };
  const beforeResolved = resolveHarness(stored);
  const afterResolved = resolveHarness(applied.harness);
  const keys = new Set<string>();

  if (change.preset !== undefined) {
    // Include every built-in tool (hidden ones too) and the full `t3:tools` map so an out-of-band unhide or new
    // `t3.tools` override is detected as a conflict instead of being silently overwritten by `withPreset`.
    for (const tool of BUILTIN_TOOLS) keys.add(`tool:${tool.name}`);
    keys.add("t3:exposure");
    keys.add("t3:tools");
    for (const name of new Set([
      ...Object.keys(stored.global.t3?.tools ?? {}),
      ...Object.keys(applied.harness.global.t3?.tools ?? {}),
      ...Object.keys(change.t3?.tools ?? {}),
    ])) {
      keys.add(`t3:tool:${name}`);
    }
    keys.add("settings-server");
  } else {
    for (const name of Object.keys(change.tools ?? {})) {
      if (beforeResolved.tools[name] !== afterResolved.tools[name]) keys.add(`tool:${name}`);
    }
    if (change.t3?.exposure !== undefined && beforeResolved.t3.exposure !== afterResolved.t3.exposure) {
      keys.add("t3:exposure");
    }
    for (const name of Object.keys(change.t3?.tools ?? {})) {
      const beforeVal = ownEntry(stored.global.t3?.tools, name) ?? null;
      const afterVal = ownEntry(applied.harness.global.t3?.tools, name) ?? null;
      if (beforeVal !== afterVal) keys.add(`t3:tool:${name}`);
    }
  }

  const touchedKeys = [...keys].sort();
  const beforeSnapshots: Record<string, unknown> = {};
  const proposedSnapshots: Record<string, unknown> = {};
  for (const key of touchedKeys) {
    beforeSnapshots[key] = snapshotForKey(key, beforeState);
    proposedSnapshots[key] = snapshotForKey(key, afterState);
  }
  return { touchedKeys, beforeSnapshots, proposedSnapshots };
};

/** Touched keys and before/proposed snapshots for one or more named skills (`enable`, `disable`, `remove`, `update`, `set_agents`). */
export const scopeForNamedSkills = (
  store: Pick<SkillStore, "get">,
  input:
    | { readonly op: "enable" | "disable" | "remove"; readonly names: ReadonlyArray<string> }
    | { readonly op: "update"; readonly names: ReadonlyArray<string>; readonly commit: string }
    | { readonly op: "set_agents"; readonly names: ReadonlyArray<string>; readonly agents: SkillAgentScope },
): ChangeScope => {
  const touchedKeys: Array<string> = [];
  const beforeSnapshots: Record<string, unknown> = {};
  const proposedSnapshots: Record<string, unknown> = {};
  for (const name of [...new Set(input.names)].sort()) {
    const key = `skill:${name}`;
    const row = store.get(name);
    const before = skillSnapshot(row);
    let proposed: unknown;
    if (input.op === "remove") {
      proposed = null;
    } else if (input.op === "update") {
      proposed =
        row === undefined ? null : { ...(skillSnapshot(row) as Record<string, unknown>), commit: input.commit };
    } else if (input.op === "set_agents") {
      proposed =
        row === undefined ? null : { ...(skillSnapshot(row) as Record<string, unknown>), agents: input.agents };
    } else {
      proposed =
        row === undefined
          ? null
          : { ...(skillSnapshot(row) as Record<string, unknown>), enabled: input.op === "enable" };
    }
    touchedKeys.push(key);
    beforeSnapshots[key] = before;
    proposedSnapshots[key] = proposed;
  }
  return { touchedKeys, beforeSnapshots, proposedSnapshots };
};

/** Touched key and before/proposed snapshot for a named skill operation (`enable`, `disable`, `remove`, `update`, `set_agents`). */
export const scopeForNamedSkill = (
  store: Pick<SkillStore, "get">,
  input:
    | { readonly op: "enable" | "disable" | "remove"; readonly name: string }
    | { readonly op: "update"; readonly name: string; readonly commit: string }
    | { readonly op: "set_agents"; readonly name: string; readonly agents: SkillAgentScope },
): ChangeScope =>
  input.op === "update"
    ? scopeForNamedSkills(store, { op: "update", names: [input.name], commit: input.commit })
    : input.op === "set_agents"
      ? scopeForNamedSkills(store, { op: "set_agents", names: [input.name], agents: input.agents })
      : scopeForNamedSkills(store, { op: input.op, names: [input.name] });

/** Touched keys and before/proposed snapshots derived from a previewed `skills` ChangeItem (`install` or `update`). */
export const scopeForSkillsItem = (
  store: Pick<SkillStore, "get">,
  item: Extract<ChangeItem, { readonly kind: "skills" }>,
): ChangeScope => {
  const touchedKeys: Array<string> = [];
  const beforeSnapshots: Record<string, unknown> = {};
  const proposedSnapshots: Record<string, unknown> = {};
  for (const skill of item.skills) {
    const key = `skill:${skill.name}`;
    const existing = store.get(skill.name);
    touchedKeys.push(key);
    beforeSnapshots[key] = skillSnapshot(existing);
    proposedSnapshots[key] = {
      repo: item.repo,
      path: skill.path,
      ref: item.ref,
      commit: item.commit,
      digest: skill.digest,
      enabled: existing === undefined ? true : existing.enabled,
      agents: item.agents ?? (existing === undefined ? "all" : existing.agents),
    };
  }
  return { touchedKeys: [...new Set(touchedKeys)].sort(), beforeSnapshots, proposedSnapshots };
};

/** Touched scope for `purge_workspace`. */
export const scopeForPurge = (workspaceId: string): ChangeScope => {
  const key = `workspace:${workspaceId}`;
  return { touchedKeys: [key], beforeSnapshots: {}, proposedSnapshots: {} };
};

/**
 * Compares `record`'s recorded `beforeSnapshots` against live state for every key in `record.touchedKeys`.
 * Returns `undefined` for legacy rows without scope metadata, an empty array when all touched keys are unchanged
 * (safe to silently rebase), or the exact list of redacted moved-key conflicts.
 */
export const inspectRecordConflicts = (
  record: Pick<ChangeRecord, "touchedKeys" | "beforeSnapshots" | "proposedSnapshots">,
  state: LiveState,
): ReadonlyArray<MovedKeyConflict> | undefined => {
  if (record.touchedKeys === undefined || record.beforeSnapshots === undefined) return undefined;
  const conflicts: Array<MovedKeyConflict> = [];
  for (const key of record.touchedKeys) {
    const expectedBefore = ownEntry(record.beforeSnapshots, key) ?? null;
    const current = snapshotForKey(key, state) ?? null;
    if (canonicalJson(expectedBefore) !== canonicalJson(current)) {
      const proposed = ownEntry(record.proposedSnapshots, key) ?? null;
      conflicts.push({
        key,
        expectedBefore: redactConflictValue(expectedBefore),
        currentValue: redactConflictValue(current),
        proposedValue: redactConflictValue(proposed),
      });
    }
  }
  return conflicts;
};

/**
 * Narrows a stored change's arguments to ONLY the keys present in `touchedKeys` (and merges touched `env:var:*` entries
 * onto live Variables), guaranteeing `applyOpenChange` can never clobber an out-of-band edit to an unchanged key that
 * was omitted from `touchedKeys` (#366).
 */
export const rebaseArgsForTool = (
  tool: string,
  args: Readonly<Record<string, unknown>>,
  touchedKeys: ReadonlyArray<string> | undefined,
  live: LiveState,
): Readonly<Record<string, unknown>> => {
  if (touchedKeys === undefined) return args;
  const touched = new Set(touchedKeys);

  if (tool === "change_environment") {
    const rawSettings = isRecord(args.settings) ? args.settings : undefined;
    if (rawSettings === undefined) return args;
    const filtered: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(rawSettings)) {
      if (key === "variables") continue;
      if (touched.has(`env:${key}`)) filtered[key] = value;
    }
    const touchedVarNames = touchedKeys
      .filter((key) => key.startsWith("env:var:"))
      .map((key) => key.slice("env:var:".length));
    if (touchedVarNames.length > 0 && Object.hasOwn(rawSettings, "variables")) {
      const liveMap = new Map<string, unknown>(
        fitStoredVariables(live.environment.settings.variables).map((variable) => [variable.name, variable]),
      );
      const proposedList = Array.isArray(rawSettings.variables) ? rawSettings.variables : [];
      const proposedNames = new Set<string>();
      for (const entry of proposedList) {
        if (isRecord(entry) && typeof entry.name === "string") proposedNames.add(entry.name);
      }
      const touchedVarSet = new Set(touchedVarNames);
      // Remove touched variables that were deleted by this change.
      for (const name of touchedVarSet) {
        if (!proposedNames.has(name)) liveMap.delete(name);
      }
      // Preserve the caller's ordering for touched additions and updates.
      for (const entry of proposedList) {
        if (isRecord(entry) && typeof entry.name === "string" && touchedVarSet.has(entry.name)) {
          liveMap.set(entry.name, entry);
        }
      }
      filtered.variables = [...liveMap.values()];
    }
    return { ...args, settings: filtered };
  }

  if (tool === "change_extension") {
    const extension = typeof args.extension === "string" ? args.extension : undefined;
    if (extension === undefined) return args;
    const out: Record<string, unknown> = { ...args };
    if (!touched.has(`ext:${extension}`)) delete out.enabled;
    if (isRecord(args.settings)) {
      const filteredSettings: Record<string, unknown> = {};
      for (const [settingKey, value] of Object.entries(args.settings)) {
        if (touched.has(`ext:${extension}.${settingKey}`)) filteredSettings[settingKey] = value;
      }
      if (Object.keys(filteredSettings).length > 0) out.settings = filteredSettings;
      else delete out.settings;
    }
    return out;
  }

  if (tool === "change_tools") {
    // A `preset` write tracks every built-in tool, `t3:exposure`, `t3:tools`, and `settings-server`, so it replays whole.
    if (args.preset !== undefined && args.preset !== null) return args;
    const out: Record<string, unknown> = { ...args };
    if (isRecord(args.tools)) {
      const filteredTools: Record<string, unknown> = {};
      for (const [name, value] of Object.entries(args.tools)) {
        if (touched.has(`tool:${name}`)) filteredTools[name] = value;
      }
      if (Object.keys(filteredTools).length > 0) out.tools = filteredTools;
      else delete out.tools;
    }
    if (isRecord(args.t3)) {
      const filteredT3: Record<string, unknown> = {};
      if (args.t3.exposure !== undefined && touched.has("t3:exposure")) filteredT3.exposure = args.t3.exposure;
      if (isRecord(args.t3.tools)) {
        const filteredT3Tools: Record<string, unknown> = {};
        for (const [name, value] of Object.entries(args.t3.tools)) {
          if (touched.has(`t3:tool:${name}`)) filteredT3Tools[name] = value;
        }
        if (Object.keys(filteredT3Tools).length > 0) filteredT3.tools = filteredT3Tools;
      }
      if (Object.keys(filteredT3).length > 0) out.t3 = filteredT3;
      else delete out.t3;
    }
    return out;
  }

  return args;
};

/** Concise, secret-safe summary of an open change for overlap conflict errors. */
export const pendingChangeSummary = (
  record: Pick<ChangeRecord, "tool" | "entity" | "shown" | "touchedKeys">,
): string => {
  const reasons = record.shown?.reasons;
  if (reasons !== undefined && reasons.length > 0) return reasons.join("; ");
  const subject = record.shown?.subject ?? record.entity;
  const keys =
    record.touchedKeys !== undefined && record.touchedKeys.length > 0 ? ` (${record.touchedKeys.join(", ")})` : "";
  return `${record.tool} on ${subject}${keys}`;
};
