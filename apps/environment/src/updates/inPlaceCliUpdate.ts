// @effect-diagnostics globalDate:off globalTimers:off cryptoRandomUUID:off
// Staged atomic in-place CLI updates for all five CLI agents (ADR-0054 #385, #386):
// 1. Concurrency: same-CLI press re-attaches to the run in flight; different-CLI press refuses cleanly.
// 2. Resolves latest upstream release metadata fail-closed (`binaryRelease.ts` for Codex/OpenCode/Antigravity,
//    `npmRelease.ts` for Pi/Claude Code).
// 3. Checks t3code's bundled compatibility manifest (`cliCompatibility.ts`) before starting the Builder.
// 4. Stages the candidate in the Builder (`builderStageCliUpdate`) OUTSIDE `EnvironmentDO`'s committed `cliOverrides`
//    store so committed overrides, provider snapshots, advisories, and Workspaces' `lastGood` Base snapshot remain
//    completely untouched while the Builder runs.
// 5. Commits the override atomically in `EnvironmentDO` ONLY after Builder proof succeeds, notifies
//    `cliOverridesChanged()` so provider cards and Claude's bundled model catalog update live with zero DO restart,
//    then commits the Base snapshot in the Builder (`builderCommitCliUpdate`). On failure, leaves committed state untouched.
import {
  type BaseBuildPhase,
  type BaseBuildRecord,
  type BuilderCliOverride,
  STAGED_CLI_UPDATE_OUTPUT_BYTES,
  type StagedCliBuildStatus,
} from "@t3flare/harness-registry";

import type { WorkspaceRpc } from "../agents/rpc.ts";
import type { KvStorage } from "../harness/keys.ts";
import type { AuditEntry } from "../harness/store.ts";
import {
  checkCliCompatibility,
  type CliCompatibilityResult,
  formatCliCompatibilityFailure,
} from "./cliCompatibility.ts";
import { CLI_OVERRIDE_LABELS, type CliOverridesStore, isClaudeAhead } from "./cliOverrides.ts";
import { type CliReleaseResult, resolveCliRelease } from "./npmRelease.ts";
import { compareVersions, isUpdatableCli, type UpdatableCli } from "./pins.ts";

export type { CliReleaseResult };

/** Persisted in-flight staged CLI update record (outside `t3flare:cli:overrides`, survives DO resets). */
export const IN_FLIGHT_CLI_UPDATE_KEY = "t3flare:cli:update:in-flight";
/** Persisted last terminal CLI update outcome so failures and completions stay visible after `IN_FLIGHT_CLI_UPDATE_KEY` is cleared. */
export const LAST_CLI_UPDATE_KEY = "t3flare:cli:update:last";

/** How often the in-place CLI update polls the Builder's staged status (ms). */
const DEFAULT_POLL_MS = 3_000;
/** Gives up just past t3's 30-minute ProviderMaintenanceRunner timeout (ms). */
const DEFAULT_DEADLINE_MS = 31 * 60_000;
/** Maximum log tail characters echoed back to t3's maintenance runner on Builder failure. */
export const FAILURE_OUTPUT_TAIL_CHARS = 1_500;

export interface InFlightCliUpdate {
  readonly id: string;
  readonly cli: UpdatableCli;
  readonly from: string;
  readonly target: BuilderCliOverride;
  readonly startedAt: number;
}

export interface LastCliUpdate {
  readonly id: string;
  readonly cli: UpdatableCli;
  readonly from: string | null;
  readonly to: string | null;
  readonly status: "committed" | "superseded" | "failed";
  readonly startedAt: number;
  readonly endedAt: number;
  readonly message: string;
  readonly phase?: BaseBuildPhase;
  readonly exitCode?: number | null;
  readonly output?: string;
}

export interface CliUpdateView {
  readonly updateId: string;
  readonly cli: UpdatableCli;
  readonly label: string;
  readonly from: string | null;
  readonly to: string | null;
  readonly state: "building" | "ready" | "committed" | "superseded" | "failed";
  readonly startedAt: number;
  readonly updatedAt: number;
  readonly phase?: BaseBuildPhase;
  readonly waitingForBudget?: boolean;
  /** True when `state === "ready"` but no updater loop is actively committing it (e.g. after caller abort or DO reset). */
  readonly awaitingCommit?: boolean;
  readonly mode?: "full" | "incremental";
  readonly message?: string;
  readonly exitCode?: number | null;
  readonly output?: string;
}

export interface InPlaceCliUpdateRunOptions {
  readonly onProgress?: (line: string) => void;
  readonly signal?: AbortSignal;
}

export interface InPlaceCliUpdateAnswer {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly detail?: string;
}

export interface InPlaceCliUpdater {
  run(cli: UpdatableCli, options?: InPlaceCliUpdateRunOptions): Promise<InPlaceCliUpdateAnswer>;
  /** True while an in-place CLI update run is actively executing or committing in this DO. */
  isActive(): boolean;
}

export interface InPlaceCliUpdaterDeps {
  readonly kv: KvStorage & { delete(key: string): unknown };
  readonly cliOverrides: CliOverridesStore;
  readonly builder: () => Pick<
    WorkspaceRpc,
    "builderStageCliUpdate" | "builderStagedCliStatus" | "builderCommitCliUpdate"
  > &
    Partial<Pick<WorkspaceRpc, "builderRecord">>;
  readonly noteBaseBuild?: (record: BaseBuildRecord) => void;
  readonly audit?: (entry: AuditEntry) => void;
  /** Acquires an idle-reset hold for the duration of an active CLI update run and returns a release callback. */
  readonly holdIdle?: () => () => void;
  readonly resolveRelease?: (cli: UpdatableCli) => Promise<CliReleaseResult>;
  readonly checkCompatibility?: (cli: UpdatableCli, version: string) => CliCompatibilityResult;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly newId?: () => string;
  readonly pollMs?: number;
  readonly deadlineMs?: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const isTime = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

const parseInFlight = (raw: unknown): InFlightCliUpdate | undefined => {
  if (!isRecord(raw) || typeof raw.id !== "string" || !isUpdatableCli(raw.cli) || typeof raw.from !== "string") {
    return undefined;
  }
  if (!isRecord(raw.target) || typeof raw.target.version !== "string" || !isTime(raw.startedAt)) return undefined;
  return raw as unknown as InFlightCliUpdate;
};

const parseLastCliUpdate = (raw: unknown): LastCliUpdate | undefined => {
  if (
    !isRecord(raw) ||
    typeof raw.id !== "string" ||
    !isUpdatableCli(raw.cli) ||
    (raw.from !== null && typeof raw.from !== "string") ||
    (raw.to !== null && typeof raw.to !== "string") ||
    (raw.status !== "committed" && raw.status !== "superseded" && raw.status !== "failed") ||
    !isTime(raw.startedAt) ||
    !isTime(raw.endedAt) ||
    typeof raw.message !== "string"
  ) {
    return undefined;
  }
  return raw as unknown as LastCliUpdate;
};

const fromStagedRecord = (
  staged: NonNullable<BaseBuildRecord["stagedCliUpdate"]>,
  inFlight?: InFlightCliUpdate,
  active = false,
): CliUpdateView => {
  const cli = staged.cli;
  const from = inFlight?.cli === cli ? inFlight.from : null;
  const to = inFlight?.cli === cli ? inFlight.target.version : staged.version;
  const startedAt = inFlight?.startedAt ?? staged.since;
  const base = {
    updateId: staged.updateId,
    cli,
    label: CLI_OVERRIDE_LABELS[cli],
    from,
    to,
    startedAt,
    updatedAt: staged.at,
  };
  if (staged.state === "building") {
    return {
      ...base,
      state: "building",
      ...(staged.phase === undefined ? {} : { phase: staged.phase }),
      ...(staged.waitingForBudget === true ? { waitingForBudget: true } : {}),
      ...(staged.mode === undefined ? {} : { mode: staged.mode }),
      ...(staged.reason === undefined ? {} : { message: staged.reason }),
    };
  }
  if (staged.state === "ready") {
    return {
      ...base,
      state: "ready",
      ...(active ? {} : { awaitingCommit: true }),
      message: active
        ? "Proved in the Base snapshot Builder; committing override…"
        : "Proved in the Base snapshot Builder; press Update again to commit.",
    };
  }
  if (staged.state === "committed") {
    return {
      ...base,
      state: "committed",
      ...(staged.reason === undefined ? {} : { message: staged.reason }),
    };
  }
  return {
    ...base,
    state: "failed",
    ...(staged.failure === undefined
      ? { message: "Failed in the Base snapshot Builder." }
      : {
          phase: staged.failure.phase,
          exitCode: staged.failure.exitCode,
          message: staged.failure.message,
          output: staged.failure.output,
        }),
  };
};

const fromLastRecord = (last: LastCliUpdate): CliUpdateView => ({
  updateId: last.id,
  cli: last.cli,
  label: CLI_OVERRIDE_LABELS[last.cli],
  from: last.from,
  to: last.to,
  state: last.status,
  startedAt: last.startedAt,
  updatedAt: last.endedAt,
  message: last.message,
  ...(last.phase === undefined ? {} : { phase: last.phase }),
  ...(last.exitCode === undefined ? {} : { exitCode: last.exitCode }),
  ...(last.output === undefined ? {} : { output: last.output }),
});

/**
 * Unified read of the active or most recent in-place CLI update across `EnvironmentDO` KV (`IN_FLIGHT_CLI_UPDATE_KEY`,
 * `LAST_CLI_UPDATE_KEY`) and the Builder's reported `BaseBuildRecord.stagedCliUpdate`.
 */
export const readCliUpdateView = (
  kv: Pick<KvStorage, "get">,
  baseBuild?: BaseBuildRecord,
  options?: { readonly active?: boolean },
): CliUpdateView | null => {
  const active = options?.active === true;
  const inFlight = parseInFlight(kv.get<unknown>(IN_FLIGHT_CLI_UPDATE_KEY));
  const last = parseLastCliUpdate(kv.get<unknown>(LAST_CLI_UPDATE_KEY));
  const staged = baseBuild?.stagedCliUpdate;
  if (inFlight !== undefined) {
    if (staged !== undefined && staged.updateId === inFlight.id) {
      if (staged.state === "failed" || staged.state === "committed") {
        return fromStagedRecord(staged, inFlight, active);
      }
      if (last !== undefined && last.id === inFlight.id && last.status === "failed") {
        return fromLastRecord(last);
      }
      return fromStagedRecord(staged, inFlight, active);
    }
    if (last !== undefined && last.id === inFlight.id && last.status === "failed") {
      return fromLastRecord(last);
    }
    return {
      updateId: inFlight.id,
      cli: inFlight.cli,
      label: CLI_OVERRIDE_LABELS[inFlight.cli],
      from: inFlight.from,
      to: inFlight.target.version,
      state: "building",
      startedAt: inFlight.startedAt,
      updatedAt: inFlight.startedAt,
      phase: "starting",
    };
  }
  if (staged !== undefined && staged.state === "building") {
    return fromStagedRecord(staged, undefined, active);
  }
  if (last !== undefined) {
    if (staged !== undefined && staged.updateId !== last.id && staged.at > last.endedAt) {
      return fromStagedRecord(staged, undefined, active);
    }
    return fromLastRecord(last);
  }
  if (staged !== undefined) {
    return fromStagedRecord(staged, undefined, active);
  }
  return null;
};

const iso = (at: number): string => new Date(at).toISOString();

const updateSubject = (view: Pick<CliUpdateView, "label" | "from" | "to">): string => {
  if (view.from !== null && view.to !== null && view.from !== view.to)
    return `${view.label} ${view.from} -> ${view.to}`;
  if (view.to !== null) return `${view.label} ${view.to}`;
  return view.label;
};

/** One-line Status summary of a `CliUpdateView` (ISO timestamps formatted locally by the Settings page). */
export const describeCliUpdate = (view: CliUpdateView): string => {
  const subject = updateSubject(view);
  switch (view.state) {
    case "building": {
      const step =
        view.waitingForBudget === true ? "waiting for room under the Container budget" : (view.phase ?? "starting");
      const mode = view.mode === undefined ? "" : `, ${view.mode}`;
      return `updating ${subject} since ${iso(view.startedAt)} (${step}${mode})`;
    }
    case "ready":
      return view.awaitingCommit === true
        ? `proved ${subject} at ${iso(view.updatedAt)}; press Update again to commit`
        : `proved ${subject} at ${iso(view.updatedAt)}; committing override`;
    case "committed":
      return `updated ${subject} at ${iso(view.updatedAt)}`;
    case "superseded":
      return `${subject} already at or above the deployed Workspace image floor (${iso(view.updatedAt)})`;
    case "failed": {
      const phase = view.phase === undefined ? "" : ` during ${view.phase}`;
      const exit = typeof view.exitCode === "number" ? ` (exit ${view.exitCode})` : "";
      const detail = view.message ? `: ${view.message}` : "";
      return `${subject} failed ${iso(view.updatedAt)}${phase}${exit}${detail}`;
    }
  }
};

const capOutput = (output: string | undefined): string | undefined => {
  if (output === undefined || output === "") return undefined;
  return output.length <= STAGED_CLI_UPDATE_OUTPUT_BYTES ? output : output.slice(-STAGED_CLI_UPDATE_OUTPUT_BYTES);
};

const phaseProgressText = (label: string, version: string, status: StagedCliBuildStatus): string => {
  if (status.waitingForBudget === true) {
    return `Builder (${label} ${version}): waiting for room under the Container budget…`;
  }
  switch (status.phase) {
    case "starting":
      return `Builder (${label} ${version}): starting Container…`;
    case "running":
      return `Builder (${label} ${version}): installing CLI override…`;
    case "snapshotting":
      return `Builder (${label} ${version}): taking Base snapshot…`;
    case "proving":
      return `Builder (${label} ${version}): proving Base snapshot…`;
    default:
      return `Builder (${label} ${version}): building…`;
  }
};

const formatBuilderFailure = (cli: UpdatableCli, status: StagedCliBuildStatus): string => {
  const label = CLI_OVERRIDE_LABELS[cli];
  const failure = status.failure;
  if (failure === undefined) {
    return `The in-place update of ${label} failed in the Base snapshot Builder.\n`;
  }
  const exitText = failure.exitCode === null ? "" : ` (exit ${failure.exitCode})`;
  const head = `The in-place update of ${label} failed during ${failure.phase}${exitText}: ${failure.message}`;
  const tail = failure.output.trim();
  if (tail === "") return `${head}\n`;
  if (tail.length <= FAILURE_OUTPUT_TAIL_CHARS) return `${head}\n${tail}\n`;
  const shown = tail.slice(-FAILURE_OUTPUT_TAIL_CHARS);
  return `${head}\n[output truncated to last ${FAILURE_OUTPUT_TAIL_CHARS} characters (FAILURE_OUTPUT_TAIL_CHARS)]\n${shown}\n`;
};

const isCandidateAhead = (candidate: BuilderCliOverride, store: CliOverridesStore): boolean => {
  if (candidate.kind === "npm" && candidate.cli === "claude") {
    return isClaudeAhead(candidate, store.effectiveClaude());
  }
  return compareVersions(candidate.version, store.effectiveVersion(candidate.cli)) > 0;
};

const describeTarget = (label: string, from: string, target: BuilderCliOverride): string =>
  target.kind === "npm" && target.cli === "claude" && target.version === from
    ? `${label} ${target.version} (adapter ${target.packageVersion}, SDK ${target.sdkVersion})`
    : `${label} ${from} -> ${target.version}`;

const describeCommitStdout = (label: string, from: string, target: BuilderCliOverride): string =>
  target.kind === "npm" && target.cli === "claude" && target.version === from
    ? `Updated ${label} (${target.version}, adapter ${target.packageVersion}, SDK ${target.sdkVersion}) in the Base snapshot. New Containers will use it; running Containers keep their current version until restarted.\n`
    : `Updated ${label} from ${from} to ${target.version} in the Base snapshot. New Containers will use ${target.version}; running Containers keep their current version until restarted.\n`;

interface ActiveRun {
  readonly cli: UpdatableCli;
  readonly promise: Promise<InPlaceCliUpdateAnswer>;
  readonly listeners: Set<(line: string) => void>;
  readonly callers: Set<symbol>;
  readonly abortController: AbortController;
  lastProgress: string | undefined;
}

const emitProgress = (run: ActiveRun, line: string): void => {
  if (line === "" || run.lastProgress === line) return;
  run.lastProgress = line;
  for (const listener of run.listeners) {
    try {
      listener(line);
    } catch {
      // A progress listener's error never stops the update.
    }
  }
};

export const inPlaceCliUpdater = (deps: InPlaceCliUpdaterDeps): InPlaceCliUpdater => {
  const now = deps.now ?? (() => Date.now());
  const customSleep = deps.sleep;
  const newId = deps.newId ?? (() => crypto.randomUUID());
  const resolveRelease = deps.resolveRelease ?? ((cli: UpdatableCli) => resolveCliRelease(cli));
  const checkCompat = deps.checkCompatibility ?? checkCliCompatibility;
  const pollMs = deps.pollMs ?? DEFAULT_POLL_MS;
  const deadlineMs = deps.deadlineMs ?? DEFAULT_DEADLINE_MS;

  let activeRun: ActiveRun | undefined;
  let lastRunPromise: Promise<unknown> | undefined;

  const waitStep = (ms: number, signal: AbortSignal): Promise<void> => {
    if (signal.aborted) return Promise.resolve();
    if (customSleep !== undefined) {
      return new Promise<void>((resolve, reject) => {
        const onAbort = () => resolve();
        signal.addEventListener("abort", onAbort, { once: true });
        customSleep(ms).then(
          () => {
            signal.removeEventListener("abort", onAbort);
            resolve();
          },
          (error) => {
            signal.removeEventListener("abort", onAbort);
            reject(error);
          },
        );
      });
    }
    return new Promise<void>((resolve) => {
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  };

  const recordAudit = (action: string, cli: UpdatableCli, after: unknown, before?: unknown): void => {
    deps.audit?.({
      at: now(),
      entity: "cli-overrides",
      caller: "provider-update",
      action,
      target: cli,
      ...(before === undefined ? {} : { before }),
      after,
    });
  };

  const recordLast = (entry: LastCliUpdate): void => {
    deps.kv.put(LAST_CLI_UPDATE_KEY, entry);
  };

  const refreshBaseBuild = async (): Promise<void> => {
    if (deps.noteBaseBuild === undefined) return;
    const readRecord = deps.builder().builderRecord;
    if (typeof readRecord !== "function") return;
    try {
      const record = await readRecord();
      deps.noteBaseBuild(record);
    } catch {
      // Best-effort refresh; Builder reports asynchronously too.
    }
  };

  const commitProved = async (inFlight: InFlightCliUpdate, run?: ActiveRun): Promise<InPlaceCliUpdateAnswer> => {
    const label = CLI_OVERRIDE_LABELS[inFlight.cli];
    const { target } = inFlight;
    if (run !== undefined) emitProgress(run, `Committing ${label} ${target.version} override…`);
    const setResult =
      target.kind === "binary"
        ? deps.cliOverrides.set(target.cli, {
            version: target.version,
            artifact: {
              url: target.url,
              algorithm: target.algorithm,
              digest: target.digest,
              ...(target.build === undefined ? {} : { build: target.build }),
            },
            updatedAt: now(),
          })
        : target.cli === "claude"
          ? deps.cliOverrides.set("claude", {
              version: target.version,
              packageVersion: target.packageVersion,
              sdkVersion: target.sdkVersion,
              updatedAt: now(),
            })
          : deps.cliOverrides.set("pi", {
              version: target.version,
              updatedAt: now(),
            });
    if (!setResult.ok) {
      deps.kv.delete(IN_FLIGHT_CLI_UPDATE_KEY);
      const endedAt = now();
      recordLast({
        id: inFlight.id,
        cli: inFlight.cli,
        from: inFlight.from,
        to: target.version,
        status: "failed",
        startedAt: inFlight.startedAt,
        endedAt,
        message: setResult.error,
      });
      recordAudit("cli-update.failed", inFlight.cli, {
        updateId: inFlight.id,
        from: inFlight.from,
        to: target.version,
        message: setResult.error,
      });
      return { exitCode: 1, stdout: "", stderr: `Failed to commit ${label} override: ${setResult.error}\n` };
    }
    if (setResult.pruned) {
      // A newer Workspace image floor (>= target.version) deployed while this staged build ran: do not promote the stale snapshot.
      deps.kv.delete(IN_FLIGHT_CLI_UPDATE_KEY);
      const endedAt = now();
      recordLast({
        id: inFlight.id,
        cli: inFlight.cli,
        from: inFlight.from,
        to: target.version,
        status: "superseded",
        startedAt: inFlight.startedAt,
        endedAt,
        message: `Superseded by deployed Workspace image floor (>= ${target.version}).`,
      });
      recordAudit("cli-update.pruned", inFlight.cli, {
        updateId: inFlight.id,
        from: inFlight.from,
        to: target.version,
        reason: "superseded by Workspace image floor",
      });
      return {
        exitCode: 0,
        stdout: `${label} is already at or above ${target.version} on the deployed Workspace image floor.\n`,
        stderr: "",
        detail: `${inFlight.cli}@${target.version} (superseded by floor)`,
      };
    }
    try {
      const record = await deps.builder().builderCommitCliUpdate({ updateId: inFlight.id });
      deps.noteBaseBuild?.(record);
    } catch {
      // Builder auto-adopts the proved staged snapshot on next poke if commit RPC fails transiently.
    }
    deps.kv.delete(IN_FLIGHT_CLI_UPDATE_KEY);
    const endedAt = now();
    recordLast({
      id: inFlight.id,
      cli: inFlight.cli,
      from: inFlight.from,
      to: target.version,
      status: "committed",
      startedAt: inFlight.startedAt,
      endedAt,
      message: describeTarget(label, inFlight.from, target),
    });
    recordAudit(
      "cli-update.committed",
      inFlight.cli,
      {
        updateId: inFlight.id,
        from: inFlight.from,
        to: target.version,
        ...(target.kind === "npm" && target.cli === "claude"
          ? { packageVersion: target.packageVersion, sdkVersion: target.sdkVersion }
          : {}),
        overrides: setResult.after,
      },
      setResult.before,
    );
    return {
      exitCode: 0,
      stdout: describeCommitStdout(label, inFlight.from, target),
      stderr: "",
      detail:
        target.kind === "npm" && target.cli === "claude"
          ? `${inFlight.cli}@${target.version}+${target.packageVersion} (${inFlight.id})`
          : `${inFlight.cli}@${target.version} (${inFlight.id})`,
    };
  };

  const deadlineLabel = `${Math.max(1, Math.round(deadlineMs / 60_000))}-minute CLI update wait limit`;

  const canceledAnswer = (cli: UpdatableCli): InPlaceCliUpdateAnswer => ({
    exitCode: 130,
    stdout: "",
    stderr: `The in-place update of ${CLI_OVERRIDE_LABELS[cli]} was canceled by the caller; any staged build in the Base snapshot Builder will finish on its own.\n`,
  });

  const pollUntilDone = async (inFlight: InFlightCliUpdate, run: ActiveRun): Promise<InPlaceCliUpdateAnswer> => {
    const label = CLI_OVERRIDE_LABELS[inFlight.cli];
    const started = now();
    for (;;) {
      if (run.abortController.signal.aborted) return canceledAnswer(inFlight.cli);
      let status: StagedCliBuildStatus;
      try {
        status = await deps.builder().builderStagedCliStatus({ updateId: inFlight.id });
      } catch (error) {
        if (run.abortController.signal.aborted) return canceledAnswer(inFlight.cli);
        if (now() - started > deadlineMs) {
          const message = `Lost contact with the Builder past the ${deadlineLabel}: ${error instanceof Error ? error.message : String(error)}`;
          recordLast({
            id: inFlight.id,
            cli: inFlight.cli,
            from: inFlight.from,
            to: inFlight.target.version,
            status: "failed",
            startedAt: inFlight.startedAt,
            endedAt: now(),
            message,
          });
          recordAudit("cli-update.failed", inFlight.cli, {
            updateId: inFlight.id,
            from: inFlight.from,
            to: inFlight.target.version,
            message,
          });
          return {
            exitCode: 1,
            stdout: "",
            stderr: `The in-place update of ${label} lost contact with the Builder past the ${deadlineLabel}: ${error instanceof Error ? error.message : String(error)}\n`,
          };
        }
        await waitStep(pollMs, run.abortController.signal);
        continue;
      }
      if (status.state === "ready") return commitProved(inFlight, run);
      if (status.state === "failed") {
        deps.kv.delete(IN_FLIGHT_CLI_UPDATE_KEY);
        const failure = status.failure;
        const output = capOutput(failure?.output);
        recordLast({
          id: inFlight.id,
          cli: inFlight.cli,
          from: inFlight.from,
          to: inFlight.target.version,
          status: "failed",
          startedAt: inFlight.startedAt,
          endedAt: failure?.at ?? now(),
          message: failure?.message ?? "Failed in the Base snapshot Builder.",
          ...(failure === undefined ? {} : { phase: failure.phase, exitCode: failure.exitCode }),
          ...(output === undefined ? {} : { output }),
        });
        recordAudit("cli-update.failed", inFlight.cli, {
          updateId: inFlight.id,
          from: inFlight.from,
          to: inFlight.target.version,
          ...(failure === undefined ? {} : { phase: failure.phase, exitCode: failure.exitCode }),
          message: failure?.message ?? "Failed in the Base snapshot Builder.",
        });
        await refreshBaseBuild();
        return {
          exitCode: 1,
          stdout: "",
          stderr: formatBuilderFailure(inFlight.cli, status),
          detail: inFlight.id,
        };
      }
      if (status.state === "unknown") {
        deps.kv.delete(IN_FLIGHT_CLI_UPDATE_KEY);
        const message = "Lost staged Builder state. Press Update to retry.";
        recordLast({
          id: inFlight.id,
          cli: inFlight.cli,
          from: inFlight.from,
          to: inFlight.target.version,
          status: "failed",
          startedAt: inFlight.startedAt,
          endedAt: now(),
          message,
        });
        recordAudit("cli-update.failed", inFlight.cli, {
          updateId: inFlight.id,
          from: inFlight.from,
          to: inFlight.target.version,
          message,
        });
        await refreshBaseBuild();
        return {
          exitCode: 1,
          stdout: "",
          stderr: `The in-place update of ${label} lost its staged Builder state. Press Update to retry.\n`,
          detail: inFlight.id,
        };
      }
      emitProgress(run, phaseProgressText(label, inFlight.target.version, status));
      if (now() - started > deadlineMs) {
        const message = `Exceeded the ${deadlineLabel} while still building (${status.phase ?? "starting"}).`;
        recordLast({
          id: inFlight.id,
          cli: inFlight.cli,
          from: inFlight.from,
          to: inFlight.target.version,
          status: "failed",
          startedAt: inFlight.startedAt,
          endedAt: now(),
          ...(status.phase === undefined ? {} : { phase: status.phase }),
          message,
        });
        recordAudit("cli-update.failed", inFlight.cli, {
          updateId: inFlight.id,
          from: inFlight.from,
          to: inFlight.target.version,
          ...(status.phase === undefined ? {} : { phase: status.phase }),
          message,
        });
        return {
          exitCode: 1,
          stdout: "",
          stderr: `The in-place update of ${label} exceeded the ${deadlineLabel} and is still building in the Base snapshot Builder (${status.phase ?? "starting"}). Press Update again to follow it.\n`,
          detail: inFlight.id,
        };
      }
      await waitStep(pollMs, run.abortController.signal);
    }
  };

  const execute = async (cli: UpdatableCli, run: ActiveRun): Promise<InPlaceCliUpdateAnswer> => {
    const label = CLI_OVERRIDE_LABELS[cli];
    const startedAt = now();
    // Reconcile any persisted in-flight staged update from before a DO reset (fail closed on transient Builder errors).
    const persisted = parseInFlight(deps.kv.get<unknown>(IN_FLIGHT_CLI_UPDATE_KEY));
    if (persisted !== undefined) {
      let status: StagedCliBuildStatus;
      try {
        status = await deps.builder().builderStagedCliStatus({ updateId: persisted.id });
      } catch (error) {
        return {
          exitCode: 1,
          stdout: "",
          stderr: `Could not check the in-progress update of ${CLI_OVERRIDE_LABELS[persisted.cli]} in the Builder: ${error instanceof Error ? error.message : String(error)}. Press Update again to retry.\n`,
        };
      }
      if (status.state === "building") {
        if (persisted.cli === cli) {
          if (parseLastCliUpdate(deps.kv.get<unknown>(LAST_CLI_UPDATE_KEY))?.id === persisted.id) {
            deps.kv.delete(LAST_CLI_UPDATE_KEY);
          }
          emitProgress(run, phaseProgressText(label, persisted.target.version, status));
          return pollUntilDone(persisted, run);
        }
        return {
          exitCode: 1,
          stdout: "",
          stderr: `An update of ${CLI_OVERRIDE_LABELS[persisted.cli]} is already in progress in the Builder. Wait for it to finish before updating ${label}.\n`,
        };
      }
      if (status.state === "ready") {
        const committed = await commitProved(persisted, persisted.cli === cli ? run : undefined);
        if (persisted.cli === cli) return committed;
        // Persisted update for another CLI finished cleanly; continue to update `cli`.
      } else {
        // Builder definitively reported `failed` or `unknown`: persist failure and clear stale in-flight record without touching committed overrides.
        deps.kv.delete(IN_FLIGHT_CLI_UPDATE_KEY);
        const failure = status.failure;
        const output = capOutput(failure?.output);
        recordLast({
          id: persisted.id,
          cli: persisted.cli,
          from: persisted.from,
          to: persisted.target.version,
          status: "failed",
          startedAt: persisted.startedAt,
          endedAt: failure?.at ?? now(),
          message:
            status.state === "failed"
              ? (failure?.message ?? "Failed in the Base snapshot Builder.")
              : "Lost staged Builder state.",
          ...(failure === undefined ? {} : { phase: failure.phase, exitCode: failure.exitCode }),
          ...(output === undefined ? {} : { output }),
        });
        recordAudit("cli-update.failed", persisted.cli, {
          updateId: persisted.id,
          from: persisted.from,
          to: persisted.target.version,
          ...(failure === undefined ? {} : { phase: failure.phase, exitCode: failure.exitCode }),
          message:
            status.state === "failed"
              ? (failure?.message ?? "Failed in the Base snapshot Builder.")
              : "Lost staged Builder state.",
        });
      }
    }

    if (run.abortController.signal.aborted) return canceledAnswer(cli);

    // 1. Resolve upstream candidate release metadata fail-closed.
    emitProgress(run, `Resolving latest ${label} release…`);
    const resolved = await resolveRelease(cli);
    if (run.abortController.signal.aborted) return canceledAnswer(cli);
    if (!resolved.ok) {
      const runningVersion = deps.cliOverrides.effectiveVersion(cli);
      const id = newId();
      recordLast({
        id,
        cli,
        from: runningVersion,
        to: null,
        status: "failed",
        startedAt,
        endedAt: now(),
        message: resolved.error,
      });
      recordAudit("cli-update.failed", cli, { from: runningVersion, message: resolved.error });
      return { exitCode: 1, stdout: "", stderr: `${resolved.error}\n` };
    }
    const candidate = resolved.release;
    const runningVersion = deps.cliOverrides.effectiveVersion(cli);

    // 2. Already up to date?
    if (!isCandidateAhead(candidate, deps.cliOverrides)) {
      recordAudit("cli-update.noop", cli, { version: runningVersion, reason: "already at newest version" });
      return {
        exitCode: 0,
        stdout: `${label} is already at ${runningVersion} (the newest version).\n`,
        stderr: "",
        detail: `${cli}@${runningVersion} (unchanged)`,
      };
    }

    // 3. Compatibility gate against t3code's bundled model-manifest.json before touching the Builder.
    emitProgress(run, `Checking t3code compatibility for ${label} ${candidate.version}…`);
    const compat = checkCompat(cli, candidate.version);
    if (!compat.ok) {
      const failureText = formatCliCompatibilityFailure(compat);
      const id = newId();
      recordLast({
        id,
        cli,
        from: runningVersion,
        to: candidate.version,
        status: "failed",
        startedAt,
        endedAt: now(),
        message: failureText,
      });
      recordAudit("cli-update.failed", cli, {
        from: runningVersion,
        to: candidate.version,
        message: failureText,
      });
      return {
        exitCode: 1,
        stdout: "",
        stderr: `Refusing to update ${label}: ${failureText}\n`,
      };
    }

    if (run.abortController.signal.aborted) return canceledAnswer(cli);

    // 4. Stage candidate outside committed `cliOverrides` and start Builder proof.
    const updateId = newId();
    const inFlight: InFlightCliUpdate = {
      id: updateId,
      cli,
      from: runningVersion,
      target: candidate,
      startedAt: now(),
    };
    deps.kv.put(IN_FLIGHT_CLI_UPDATE_KEY, inFlight);
    recordAudit("cli-update.started", cli, {
      updateId,
      from: runningVersion,
      to: candidate.version,
      ...(candidate.kind === "npm" && candidate.cli === "claude"
        ? { packageVersion: candidate.packageVersion, sdkVersion: candidate.sdkVersion }
        : {}),
    });
    emitProgress(run, `Staging ${describeTarget(label, runningVersion, candidate)} in Base snapshot Builder…`);
    let initial: StagedCliBuildStatus;
    try {
      initial = await deps.builder().builderStageCliUpdate({
        updateId,
        override: candidate,
        reason: `CLI update: ${describeTarget(label, runningVersion, candidate)}`,
      });
    } catch (error) {
      deps.kv.delete(IN_FLIGHT_CLI_UPDATE_KEY);
      const message = error instanceof Error ? error.message : String(error);
      recordLast({
        id: updateId,
        cli,
        from: runningVersion,
        to: candidate.version,
        status: "failed",
        startedAt: inFlight.startedAt,
        endedAt: now(),
        message,
      });
      recordAudit("cli-update.failed", cli, {
        updateId,
        from: runningVersion,
        to: candidate.version,
        message,
      });
      return {
        exitCode: 1,
        stdout: "",
        stderr: `Could not start in-place update of ${label}: ${message}\n`,
      };
    }
    if (initial.state === "ready") return commitProved(inFlight, run);
    if (initial.state === "failed") {
      deps.kv.delete(IN_FLIGHT_CLI_UPDATE_KEY);
      const failure = initial.failure;
      const output = capOutput(failure?.output);
      recordLast({
        id: updateId,
        cli,
        from: runningVersion,
        to: candidate.version,
        status: "failed",
        startedAt: inFlight.startedAt,
        endedAt: failure?.at ?? now(),
        message: failure?.message ?? "Failed in the Base snapshot Builder.",
        ...(failure === undefined ? {} : { phase: failure.phase, exitCode: failure.exitCode }),
        ...(output === undefined ? {} : { output }),
      });
      recordAudit("cli-update.failed", cli, {
        updateId,
        from: runningVersion,
        to: candidate.version,
        ...(failure === undefined ? {} : { phase: failure.phase, exitCode: failure.exitCode }),
        message: failure?.message ?? "Failed in the Base snapshot Builder.",
      });
      await refreshBaseBuild();
      return { exitCode: 1, stdout: "", stderr: formatBuilderFailure(cli, initial), detail: updateId };
    }
    emitProgress(run, phaseProgressText(label, candidate.version, initial));
    return pollUntilDone(inFlight, run);
  };

  return {
    isActive: () => activeRun !== undefined && !activeRun.abortController.signal.aborted,
    run: (cli, options) => {
      const signal = options?.signal;
      if (signal?.aborted === true) {
        return Promise.resolve(canceledAnswer(cli));
      }
      if (activeRun !== undefined && activeRun.abortController.signal.aborted) {
        activeRun = undefined;
      }
      // Check in-memory active run synchronously before any `await` so concurrent presses have zero race window.
      if (activeRun !== undefined && activeRun.cli !== cli) {
        return Promise.resolve({
          exitCode: 1,
          stdout: "",
          stderr: `An update of ${CLI_OVERRIDE_LABELS[activeRun.cli]} is already in progress. Wait for it to finish before updating ${CLI_OVERRIDE_LABELS[cli]}.\n`,
        });
      }
      let run = activeRun;
      if (run === undefined) {
        const releaseHold = deps.holdIdle?.();
        const abortController = new AbortController();
        const listeners = new Set<(line: string) => void>();
        const callers = new Set<symbol>();
        const waitForPrevious = lastRunPromise;
        const created: ActiveRun = {
          cli,
          promise: undefined as unknown as Promise<InPlaceCliUpdateAnswer>,
          listeners,
          callers,
          abortController,
          lastProgress: undefined,
        };
        const runExecution =
          waitForPrevious === undefined
            ? execute(cli, created)
            : (async (): Promise<InPlaceCliUpdateAnswer> => {
                await new Promise<void>((resolve) => {
                  if (abortController.signal.aborted) {
                    resolve();
                    return;
                  }
                  const onAbort = () => resolve();
                  abortController.signal.addEventListener("abort", onAbort, { once: true });
                  void waitForPrevious.finally(() => {
                    abortController.signal.removeEventListener("abort", onAbort);
                    resolve();
                  });
                });
                if (abortController.signal.aborted) return canceledAnswer(cli);
                return execute(cli, created);
              })();
        const promise = runExecution.finally(() => {
          releaseHold?.();
          if (activeRun === created) activeRun = undefined;
          if (lastRunPromise === promise) lastRunPromise = undefined;
        });
        (created as { promise: Promise<InPlaceCliUpdateAnswer> }).promise = promise;
        lastRunPromise = promise;
        activeRun = created;
        run = created;
      }

      const callerId = Symbol("cli-update-caller");
      const listener = options?.onProgress;
      const detach = () => {
        run.callers.delete(callerId);
        if (listener !== undefined) run.listeners.delete(listener);
      };
      const abortRunIfOrphaned = () => {
        if (run.callers.size === 0) {
          run.abortController.abort();
          if (activeRun === run) activeRun = undefined;
        }
      };

      run.callers.add(callerId);
      if (listener !== undefined) {
        run.listeners.add(listener);
        if (run.lastProgress !== undefined) {
          try {
            listener(run.lastProgress);
          } catch {
            // Ignore listener errors.
          }
        }
      }

      if (signal === undefined) {
        return run.promise.finally(detach);
      }
      if (signal.aborted) {
        detach();
        abortRunIfOrphaned();
        return Promise.resolve(canceledAnswer(cli));
      }

      return new Promise<InPlaceCliUpdateAnswer>((resolve, reject) => {
        let settled = false;
        const onAbort = () => {
          if (settled) return;
          settled = true;
          detach();
          abortRunIfOrphaned();
          resolve(canceledAnswer(cli));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        run.promise.then(
          (answer) => {
            if (settled) return;
            settled = true;
            signal.removeEventListener("abort", onAbort);
            detach();
            resolve(answer);
          },
          (error) => {
            if (settled) return;
            settled = true;
            signal.removeEventListener("abort", onAbort);
            detach();
            reject(error);
          },
        );
      });
    },
  };
};
