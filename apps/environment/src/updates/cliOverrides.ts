// @effect-diagnostics globalDate:off
// Sparse per-CLI version overrides in the Environment DO (ADR-0054, #384): each CLI agent's effective version resolves
// to the newer of the Workspace image's baked-in CLI pin (floor from `CLIS`) and any stored CLI override. Overrides at
// or below the deployed Workspace image floor are ignored and automatically pruned so a newer Workspace image never
// downgrades a CLI and restores a clean floor.
import {
  type BuilderCliOverride,
  builderCliOverride,
  builderCliOverrides,
  isBinaryUpdateCli,
  isSemverVersion,
} from "@t3flare/harness-registry";
import { CLIS } from "@t3flare/sandbox-image/clis";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

import type { KvStorage } from "../harness/keys.ts";
import type { CliUpdateView } from "./inPlaceCliUpdate.ts";
import { compareVersions, UPDATABLE_CLIS, type UpdatableCli } from "./pins.ts";

export const CLI_OVERRIDES_KEY = "t3flare:cli:overrides";

/** Display order for CLI agents in Status / Settings views. */
export const CLI_OVERRIDE_ORDER = [
  "codex",
  "claude",
  "opencode",
  "pi",
  "antigravity",
] as const satisfies ReadonlyArray<UpdatableCli>;

export const CLI_OVERRIDE_LABELS: Readonly<Record<UpdatableCli, string>> = {
  codex: "Codex",
  claude: "Claude Code",
  opencode: "OpenCode",
  pi: "Pi",
  antigravity: "Antigravity",
};

/** Verified upstream release artifact metadata stored beside a binary CLI override (ADR-0054 #385). */
export interface BinaryCliArtifact {
  readonly url: string;
  readonly algorithm: "sha256" | "sha512";
  readonly digest: string;
  readonly build?: string;
}

export interface SimpleCliOverride {
  readonly version: string;
  readonly updatedAt: number;
  readonly artifact?: BinaryCliArtifact;
}

export interface ClaudeCliOverride {
  readonly version: string;
  readonly packageVersion: string;
  readonly sdkVersion: string;
  readonly updatedAt: number;
}

export type CliOverrideFor<C extends UpdatableCli> = C extends "claude" ? ClaudeCliOverride : SimpleCliOverride;

export type StoredCliOverrides = {
  readonly [C in UpdatableCli]?: CliOverrideFor<C>;
};

export interface CliFloors {
  readonly codex: { readonly version: string };
  readonly opencode: { readonly version: string };
  readonly antigravity: { readonly version: string };
  readonly pi: { readonly version: string };
  readonly claude: { readonly version: string; readonly packageVersion: string; readonly sdkVersion: string };
}

export interface CliVersionStatus {
  readonly cli: UpdatableCli;
  readonly label: string;
  readonly floor: string;
  readonly override: string | null;
  readonly effective: string;
  readonly updatedAt: number | null;
  readonly floorPackageVersion?: string;
  readonly floorSdkVersion?: string;
  readonly overridePackageVersion?: string | null;
  readonly overrideSdkVersion?: string | null;
  readonly effectivePackageVersion?: string;
  readonly effectiveSdkVersion?: string;
}

export interface CliOverridesView {
  readonly clis: ReadonlyArray<CliVersionStatus>;
  readonly activeCount: number;
  /** Active or most recent in-place CLI update status (live Builder phase or persisted outcome). */
  readonly stagedCliUpdate?: CliUpdateView | null;
}

export type SetCliOverrideInput<C extends UpdatableCli> = C extends "claude"
  ? {
      readonly version: string;
      readonly packageVersion: string;
      readonly sdkVersion: string;
      readonly updatedAt?: number;
    }
  : {
      readonly version: string;
      readonly updatedAt?: number;
      readonly artifact?: BinaryCliArtifact;
    };

export type SetCliOverrideResult =
  | {
      readonly ok: true;
      readonly pruned: boolean;
      readonly changed: boolean;
      readonly before: StoredCliOverrides;
      readonly after: StoredCliOverrides;
    }
  | { readonly ok: false; readonly error: string };

export interface ResetCliOverridesResult {
  readonly changed: boolean;
  readonly removed: ReadonlyArray<UpdatableCli>;
  readonly before: StoredCliOverrides;
  readonly after: StoredCliOverrides;
}

export interface CliOverridesStore {
  load(): StoredCliOverrides;
  effectiveVersion(cli: UpdatableCli): string;
  effectiveClaude(): { readonly version: string; readonly packageVersion: string; readonly sdkVersion: string };
  effectivePinVersion(cli: UpdatableCli): string;
  /** Active overrides with verified Builder install specs, sorted canonically for `BaseBuild` and `baseKey`. */
  builderOverrides(): ReadonlyArray<BuilderCliOverride>;
  view(): CliOverridesView;
  set<C extends UpdatableCli>(cli: C, input: SetCliOverrideInput<C>): SetCliOverrideResult;
  reset(cli?: UpdatableCli): ResetCliOverridesResult;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const isValidTimestamp = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

const parseBinaryArtifact = (
  cli: UpdatableCli,
  version: string,
  raw: unknown,
): { readonly ok: true; readonly artifact: BinaryCliArtifact | undefined } | { readonly ok: false } => {
  if (raw === undefined) return { ok: true, artifact: undefined };
  if (!isBinaryUpdateCli(cli) || !isRecord(raw)) return { ok: false };
  const validated = builderCliOverride({
    kind: "binary",
    cli,
    version,
    url: raw.url,
    algorithm: raw.algorithm,
    digest: raw.digest,
    ...(raw.build === undefined ? {} : { build: raw.build }),
  });
  if (validated === undefined || validated.kind !== "binary") return { ok: false };
  return {
    ok: true,
    artifact: {
      url: validated.url,
      algorithm: validated.algorithm,
      digest: validated.digest,
      ...(validated.build === undefined ? {} : { build: validated.build }),
    },
  };
};

const parseSimpleOverride = (cli: UpdatableCli, raw: unknown): SimpleCliOverride | undefined => {
  if (!isRecord(raw) || !isSemverVersion(raw.version) || !isValidTimestamp(raw.updatedAt)) return undefined;
  const parsedArtifact = parseBinaryArtifact(cli, raw.version, raw.artifact);
  if (!parsedArtifact.ok) return undefined;
  return {
    version: raw.version,
    updatedAt: raw.updatedAt,
    ...(parsedArtifact.artifact === undefined ? {} : { artifact: parsedArtifact.artifact }),
  };
};

const parseClaudeOverride = (raw: unknown): ClaudeCliOverride | undefined => {
  if (
    !isRecord(raw) ||
    !isSemverVersion(raw.version) ||
    !isSemverVersion(raw.packageVersion) ||
    !isSemverVersion(raw.sdkVersion) ||
    !isValidTimestamp(raw.updatedAt)
  ) {
    return undefined;
  }
  return {
    version: raw.version,
    packageVersion: raw.packageVersion,
    sdkVersion: raw.sdkVersion,
    updatedAt: raw.updatedAt,
  };
};

/** Whether a candidate Claude Code tuple is strictly ahead of `current` without downgrading any component. */
export const isClaudeAhead = (
  candidate: { readonly version: string; readonly packageVersion: string; readonly sdkVersion: string },
  current: { readonly version: string; readonly packageVersion: string; readonly sdkVersion: string },
): boolean => {
  const versionCmp = compareVersions(candidate.version, current.version);
  const packageCmp = compareVersions(candidate.packageVersion, current.packageVersion);
  const sdkCmp = compareVersions(candidate.sdkVersion, current.sdkVersion);
  return versionCmp >= 0 && packageCmp >= 0 && sdkCmp >= 0 && (versionCmp > 0 || packageCmp > 0 || sdkCmp > 0);
};

/** Whether a stored override is strictly ahead of the deployed Workspace image floor without downgrading any component. */
export const isOverrideAboveFloor = (
  cli: UpdatableCli,
  entry: SimpleCliOverride | ClaudeCliOverride,
  floors: CliFloors = CLIS,
): boolean => {
  if (cli === "claude") return isClaudeAhead(entry as ClaudeCliOverride, floors.claude);
  return compareVersions(entry.version, floors[cli].version) > 0;
};

const sameEntry = (
  cli: UpdatableCli,
  a: SimpleCliOverride | ClaudeCliOverride | undefined,
  b: SimpleCliOverride | ClaudeCliOverride | undefined,
): boolean => {
  if (a === undefined || b === undefined) return a === b;
  if (cli === "claude") {
    const ca = a as ClaudeCliOverride;
    const cb = b as ClaudeCliOverride;
    return ca.version === cb.version && ca.packageVersion === cb.packageVersion && ca.sdkVersion === cb.sdkVersion;
  }
  const sa = a as SimpleCliOverride;
  const sb = b as SimpleCliOverride;
  return (
    sa.version === sb.version &&
    sa.artifact?.url === sb.artifact?.url &&
    sa.artifact?.algorithm === sb.artifact?.algorithm &&
    sa.artifact?.digest === sb.artifact?.digest &&
    sa.artifact?.build === sb.artifact?.build
  );
};

export const cliOverridesStore = (
  kv: KvStorage & { delete?(key: string): unknown },
  options: {
    readonly floors?: CliFloors;
    readonly now?: () => number;
    readonly onChanged?: () => void;
  } = {},
): CliOverridesStore => {
  const floors = options.floors ?? CLIS;
  const now = options.now ?? Date.now;

  const persist = (next: StoredCliOverrides): void => {
    if (Object.keys(next).length === 0) {
      if (typeof kv.delete === "function") kv.delete(CLI_OVERRIDES_KEY);
      else kv.put(CLI_OVERRIDES_KEY, {});
      return;
    }
    kv.put(CLI_OVERRIDES_KEY, next);
  };

  const load = (): StoredCliOverrides => {
    const raw = kv.get<unknown>(CLI_OVERRIDES_KEY);
    if (raw === undefined) return {};
    if (!isRecord(raw)) {
      persist({});
      return {};
    }
    const clean: { [C in UpdatableCli]?: CliOverrideFor<C> } = {};
    let dirty = false;
    for (const key of Object.keys(raw)) {
      if (!(UPDATABLE_CLIS as ReadonlyArray<string>).includes(key)) {
        dirty = true;
        continue;
      }
      const cli = key as UpdatableCli;
      const value = raw[key];
      if (value === undefined) continue;
      if (cli === "claude") {
        const parsed = parseClaudeOverride(value);
        if (parsed === undefined || !isOverrideAboveFloor("claude", parsed, floors)) {
          dirty = true;
          continue;
        }
        clean.claude = parsed;
      } else {
        const parsed = parseSimpleOverride(cli, value);
        if (parsed === undefined || !isOverrideAboveFloor(cli, parsed, floors)) {
          dirty = true;
          continue;
        }
        clean[cli] = parsed;
      }
    }
    if (dirty) persist(clean);
    return clean;
  };

  const effectiveVersion = (cli: UpdatableCli): string => load()[cli]?.version ?? floors[cli].version;

  const effectiveClaude = () => {
    const override = load().claude;
    return override === undefined
      ? {
          version: floors.claude.version,
          packageVersion: floors.claude.packageVersion,
          sdkVersion: floors.claude.sdkVersion,
        }
      : {
          version: override.version,
          packageVersion: override.packageVersion,
          sdkVersion: override.sdkVersion,
        };
  };

  const effectivePinVersion = (cli: UpdatableCli): string =>
    cli === "claude" ? effectiveClaude().packageVersion : effectiveVersion(cli);

  const builderOverrides = (): ReadonlyArray<BuilderCliOverride> => {
    const active = load();
    const list: Array<BuilderCliOverride> = [];
    for (const cli of CLI_OVERRIDE_ORDER) {
      if (cli === "claude") {
        const entry = active.claude;
        if (entry === undefined) continue;
        const validated = builderCliOverride({
          kind: "npm",
          cli: "claude",
          version: entry.version,
          packageVersion: entry.packageVersion,
          sdkVersion: entry.sdkVersion,
        });
        if (validated !== undefined) list.push(validated);
        continue;
      }
      if (cli === "pi") {
        const entry = active.pi;
        if (entry === undefined) continue;
        const validated = builderCliOverride({
          kind: "npm",
          cli: "pi",
          version: entry.version,
        });
        if (validated !== undefined) list.push(validated);
        continue;
      }
      const entry = active[cli];
      if (entry?.artifact === undefined) continue;
      const validated = builderCliOverride({
        kind: "binary",
        cli,
        version: entry.version,
        url: entry.artifact.url,
        algorithm: entry.artifact.algorithm,
        digest: entry.artifact.digest,
        ...(entry.artifact.build === undefined ? {} : { build: entry.artifact.build }),
      });
      if (validated !== undefined) list.push(validated);
    }
    return builderCliOverrides(list);
  };

  const view = (): CliOverridesView => {
    const active = load();
    const clis: Array<CliVersionStatus> = CLI_OVERRIDE_ORDER.map((cli) => {
      if (cli === "claude") {
        const override = active.claude;
        return {
          cli,
          label: CLI_OVERRIDE_LABELS[cli],
          floor: floors.claude.version,
          override: override?.version ?? null,
          effective: override?.version ?? floors.claude.version,
          updatedAt: override?.updatedAt ?? null,
          floorPackageVersion: floors.claude.packageVersion,
          floorSdkVersion: floors.claude.sdkVersion,
          overridePackageVersion: override?.packageVersion ?? null,
          overrideSdkVersion: override?.sdkVersion ?? null,
          effectivePackageVersion: override?.packageVersion ?? floors.claude.packageVersion,
          effectiveSdkVersion: override?.sdkVersion ?? floors.claude.sdkVersion,
        };
      }
      const override = active[cli];
      return {
        cli,
        label: CLI_OVERRIDE_LABELS[cli],
        floor: floors[cli].version,
        override: override?.version ?? null,
        effective: override?.version ?? floors[cli].version,
        updatedAt: override?.updatedAt ?? null,
      };
    });
    return {
      clis,
      activeCount: clis.filter((entry) => entry.override !== null).length,
    };
  };

  const set = <C extends UpdatableCli>(cli: C, input: SetCliOverrideInput<C>): SetCliOverrideResult => {
    const updatedAt = input.updatedAt ?? now();
    if (!isValidTimestamp(updatedAt)) return { ok: false, error: "updatedAt must be a finite non-negative timestamp." };
    let entry: SimpleCliOverride | ClaudeCliOverride;
    if (cli === "claude") {
      const claudeInput = input as SetCliOverrideInput<"claude">;
      if (
        !isSemverVersion(claudeInput.version) ||
        !isSemverVersion(claudeInput.packageVersion) ||
        !isSemverVersion(claudeInput.sdkVersion)
      ) {
        return {
          ok: false,
          error: "Claude CLI override requires valid semver version, packageVersion, and sdkVersion.",
        };
      }
      entry = {
        version: claudeInput.version,
        packageVersion: claudeInput.packageVersion,
        sdkVersion: claudeInput.sdkVersion,
        updatedAt,
      };
    } else {
      const simpleInput = input as SetCliOverrideInput<"codex">;
      if (!isSemverVersion(simpleInput.version)) {
        return { ok: false, error: `${CLI_OVERRIDE_LABELS[cli]} CLI override requires a valid semver version.` };
      }
      const parsedArtifact = parseBinaryArtifact(cli, simpleInput.version, simpleInput.artifact);
      if (!parsedArtifact.ok) {
        return { ok: false, error: `${CLI_OVERRIDE_LABELS[cli]} CLI override has an invalid verified artifact.` };
      }
      entry = {
        version: simpleInput.version,
        updatedAt,
        ...(parsedArtifact.artifact === undefined ? {} : { artifact: parsedArtifact.artifact }),
      };
    }

    const before = load();
    if (!isOverrideAboveFloor(cli, entry, floors)) {
      if (before[cli] === undefined) {
        return { ok: true, pruned: true, changed: false, before, after: before };
      }
      const { [cli]: _dropped, ...rest } = before;
      persist(rest);
      options.onChanged?.();
      return { ok: true, pruned: true, changed: true, before, after: rest };
    }

    const changed = !sameEntry(cli, before[cli], entry);
    const after: StoredCliOverrides = { ...before, [cli]: entry };
    persist(after);
    if (changed) options.onChanged?.();
    return { ok: true, pruned: false, changed, before, after };
  };

  const reset = (cli?: UpdatableCli): ResetCliOverridesResult => {
    const before = load();
    if (cli === undefined) {
      const removed = CLI_OVERRIDE_ORDER.filter((name) => before[name] !== undefined);
      if (removed.length === 0) return { changed: false, removed: [], before, after: before };
      persist({});
      options.onChanged?.();
      return { changed: true, removed, before, after: {} };
    }
    if (before[cli] === undefined) return { changed: false, removed: [], before, after: before };
    const { [cli]: _dropped, ...after } = before;
    persist(after);
    options.onChanged?.();
    return { changed: true, removed: [cli], before, after };
  };

  return { load, effectiveVersion, effectiveClaude, effectivePinVersion, builderOverrides, view, set, reset };
};

/** One-line summary for Status (`harnessStatus` / `get_status`). */
export const describeCliOverrides = (view: CliOverridesView): string => {
  const active = view.clis.filter((entry) => entry.override !== null);
  if (active.length === 0) return "none (all at Workspace image floor)";
  const list = active.map((entry) => `${entry.cli} ${entry.override}`).join(", ");
  return `${active.length} active (${list})`;
};

// Live change notification for CLI drivers in the Environment DO isolate (mirrors `endpoints/changes.ts`).
const listeners = new Set<() => void>();

/** Hear each CLI override change; the returned function stops listening. */
export const onCliOverridesChanged = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/** CLI overrides changed: notify every live CLI driver so snapshots & advisories refresh without a DO restart. */
export const cliOverridesChanged = (): void => {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // A listener's failure is its own.
    }
  }
};

/** Runs `refresh` whenever CLI overrides change while the caller's Effect scope is open. */
export const refreshOnCliOverridesChanged = <E, R>(
  refresh: Effect.Effect<unknown, E, R>,
): Effect.Effect<void, never, R | Scope.Scope> =>
  Effect.gen(function* () {
    const services = yield* Effect.context<R>();
    const stopHearing = onCliOverridesChanged(() => void Effect.runForkWith(services)(refresh));
    yield* Effect.addFinalizer(() => Effect.sync(stopHearing));
  });
