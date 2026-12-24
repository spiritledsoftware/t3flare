// @effect-diagnostics globalDate:off globalTimers:off cryptoRandomUUID:off
// Staged atomic in-place CLI updates for binary CLI agents (ADR-0054 #385):
// 1. Concurrency: same-CLI press re-attaches to the run in flight; different-CLI press refuses cleanly.
// 2. Resolves latest release & verified cryptographic digest fail-closed (`binaryRelease.ts`).
// 3. Checks t3code's bundled compatibility manifest (`cliCompatibility.ts`) before starting the Builder.
// 4. Stages the candidate in the Builder (`builderStageCliUpdate`) OUTSIDE `EnvironmentDO`'s committed `cliOverrides`
//    store so committed overrides, provider snapshots, advisories, and Workspaces' `lastGood` Base snapshot remain
//    completely untouched while the Builder runs.
// 5. Commits the override atomically in `EnvironmentDO` ONLY after Builder proof succeeds, notifies
//    `cliOverridesChanged()` so provider cards update live with zero DO restart, then commits the Base snapshot in the
//    Builder (`builderCommitCliUpdate`). On failure, leaves all committed state untouched.
import type { BaseBuildRecord, BinaryUpdateCli, StagedCliBuildStatus } from "@t3flare/harness-registry";

import type { WorkspaceRpc } from "../agents/rpc.ts";
import type { KvStorage } from "../harness/keys.ts";
import { type BinaryCliOverride, type BinaryReleaseResult, resolveBinaryCliRelease } from "./binaryRelease.ts";
import {
  checkCliCompatibility,
  type CliCompatibilityResult,
  formatCliCompatibilityFailure,
} from "./cliCompatibility.ts";
import { CLI_OVERRIDE_LABELS, type CliOverridesStore } from "./cliOverrides.ts";
import { compareVersions } from "./pins.ts";

/** Persisted in-flight staged CLI update record (outside `t3flare:cli:overrides`, survives DO resets). */
export const IN_FLIGHT_CLI_UPDATE_KEY = "t3flare:cli:update:in-flight";

/** How often the in-place CLI update polls the Builder's staged status (ms). */
const DEFAULT_POLL_MS = 3_000;
/** Gives up just past t3's 30-minute ProviderMaintenanceRunner timeout (ms). */
const DEFAULT_DEADLINE_MS = 31 * 60_000;
/** Maximum log tail characters echoed back to t3's maintenance runner on Builder failure. */
export const FAILURE_OUTPUT_TAIL_CHARS = 1_500;

export interface InFlightCliUpdate {
  readonly id: string;
  readonly cli: BinaryUpdateCli;
  readonly from: string;
  readonly target: BinaryCliOverride;
  readonly startedAt: number;
}

export interface InPlaceCliUpdateAnswer {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly detail?: string;
}

export interface InPlaceCliUpdater {
  run(cli: BinaryUpdateCli): Promise<InPlaceCliUpdateAnswer>;
}

export interface InPlaceCliUpdaterDeps {
  readonly kv: KvStorage & { delete(key: string): unknown };
  readonly cliOverrides: CliOverridesStore;
  readonly builder: () => Pick<
    WorkspaceRpc,
    "builderStageCliUpdate" | "builderStagedCliStatus" | "builderCommitCliUpdate"
  >;
  readonly noteBaseBuild?: (record: BaseBuildRecord) => void;
  /** Acquires an idle-reset hold for the duration of an active CLI update run and returns a release callback. */
  readonly holdIdle?: () => () => void;
  readonly resolveRelease?: (cli: BinaryUpdateCli) => Promise<BinaryReleaseResult>;
  readonly checkCompatibility?: (cli: BinaryUpdateCli, version: string) => CliCompatibilityResult;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly newId?: () => string;
  readonly pollMs?: number;
  readonly deadlineMs?: number;
}

const formatBuilderFailure = (cli: BinaryUpdateCli, status: StagedCliBuildStatus): string => {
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

export const inPlaceCliUpdater = (deps: InPlaceCliUpdaterDeps): InPlaceCliUpdater => {
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const newId = deps.newId ?? (() => crypto.randomUUID());
  const resolveRelease = deps.resolveRelease ?? ((cli: BinaryUpdateCli) => resolveBinaryCliRelease(cli));
  const checkCompat = deps.checkCompatibility ?? checkCliCompatibility;
  const pollMs = deps.pollMs ?? DEFAULT_POLL_MS;
  const deadlineMs = deps.deadlineMs ?? DEFAULT_DEADLINE_MS;

  let activeRun: { readonly cli: BinaryUpdateCli; readonly promise: Promise<InPlaceCliUpdateAnswer> } | undefined;

  const commitProved = async (inFlight: InFlightCliUpdate): Promise<InPlaceCliUpdateAnswer> => {
    const label = CLI_OVERRIDE_LABELS[inFlight.cli];
    const { target } = inFlight;
    const setResult = deps.cliOverrides.set(inFlight.cli, {
      version: target.version,
      artifact: {
        url: target.url,
        algorithm: target.algorithm,
        digest: target.digest,
        ...(target.build === undefined ? {} : { build: target.build }),
      },
      updatedAt: now(),
    });
    if (!setResult.ok) {
      deps.kv.delete(IN_FLIGHT_CLI_UPDATE_KEY);
      return { exitCode: 1, stdout: "", stderr: `Failed to commit ${label} override: ${setResult.error}\n` };
    }
    if (setResult.pruned) {
      // A newer Workspace image floor (>= target.version) deployed while this staged build ran: do not promote the stale snapshot.
      deps.kv.delete(IN_FLIGHT_CLI_UPDATE_KEY);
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
    return {
      exitCode: 0,
      stdout: `Updated ${label} from ${inFlight.from} to ${target.version} in the Base snapshot. New Containers will use ${target.version}; running Containers keep their current version until restarted.\n`,
      stderr: "",
      detail: `${inFlight.cli}@${target.version} (${inFlight.id})`,
    };
  };

  const deadlineLabel = `${Math.max(1, Math.round(deadlineMs / 60_000))}-minute CLI update wait limit`;

  const pollUntilDone = async (inFlight: InFlightCliUpdate): Promise<InPlaceCliUpdateAnswer> => {
    const label = CLI_OVERRIDE_LABELS[inFlight.cli];
    const started = now();
    for (;;) {
      let status: StagedCliBuildStatus;
      try {
        status = await deps.builder().builderStagedCliStatus({ updateId: inFlight.id });
      } catch (error) {
        if (now() - started > deadlineMs) {
          return {
            exitCode: 1,
            stdout: "",
            stderr: `The in-place update of ${label} lost contact with the Builder past the ${deadlineLabel}: ${error instanceof Error ? error.message : String(error)}\n`,
          };
        }
        await sleep(pollMs);
        continue;
      }
      if (status.state === "ready") return commitProved(inFlight);
      if (status.state === "failed") {
        deps.kv.delete(IN_FLIGHT_CLI_UPDATE_KEY);
        return {
          exitCode: 1,
          stdout: "",
          stderr: formatBuilderFailure(inFlight.cli, status),
          detail: inFlight.id,
        };
      }
      if (status.state === "unknown") {
        deps.kv.delete(IN_FLIGHT_CLI_UPDATE_KEY);
        return {
          exitCode: 1,
          stdout: "",
          stderr: `The in-place update of ${label} lost its staged Builder state. Press Update to retry.\n`,
          detail: inFlight.id,
        };
      }
      if (now() - started > deadlineMs) {
        return {
          exitCode: 1,
          stdout: "",
          stderr: `The in-place update of ${label} exceeded the ${deadlineLabel} and is still building in the Base snapshot Builder (${status.phase ?? "starting"}). Press Update again to follow it.\n`,
          detail: inFlight.id,
        };
      }
      await sleep(pollMs);
    }
  };

  const execute = async (cli: BinaryUpdateCli): Promise<InPlaceCliUpdateAnswer> => {
    const label = CLI_OVERRIDE_LABELS[cli];
    // Reconcile any persisted in-flight staged update from before a DO reset (fail closed on transient Builder errors).
    const persisted = deps.kv.get<InFlightCliUpdate>(IN_FLIGHT_CLI_UPDATE_KEY);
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
        if (persisted.cli === cli) return pollUntilDone(persisted);
        return {
          exitCode: 1,
          stdout: "",
          stderr: `An update of ${CLI_OVERRIDE_LABELS[persisted.cli]} is already in progress in the Builder. Wait for it to finish before updating ${label}.\n`,
        };
      }
      if (status.state === "ready") {
        const committed = await commitProved(persisted);
        if (persisted.cli === cli) return committed;
        // Persisted update for another CLI finished cleanly; continue to update `cli`.
      } else {
        // Builder definitively reported `failed` or `unknown`: clear stale record without touching committed overrides.
        deps.kv.delete(IN_FLIGHT_CLI_UPDATE_KEY);
      }
    }

    // 1. Resolve upstream candidate release and cryptographic digest fail-closed.
    const resolved = await resolveRelease(cli);
    if (!resolved.ok) {
      return { exitCode: 1, stdout: "", stderr: `${resolved.error}\n` };
    }
    const candidate = resolved.release;
    const runningVersion = deps.cliOverrides.effectiveVersion(cli);

    // 2. Already up to date?
    if (compareVersions(candidate.version, runningVersion) <= 0) {
      return {
        exitCode: 0,
        stdout: `${label} is already at ${runningVersion} (the newest version).\n`,
        stderr: "",
        detail: `${cli}@${runningVersion} (unchanged)`,
      };
    }

    // 3. Compatibility gate against t3code's bundled model-manifest.json before touching the Builder.
    const compat = checkCompat(cli, candidate.version);
    if (!compat.ok) {
      return {
        exitCode: 1,
        stdout: "",
        stderr: `Refusing to update ${label}: ${formatCliCompatibilityFailure(compat)}\n`,
      };
    }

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
    let initial: StagedCliBuildStatus;
    try {
      initial = await deps.builder().builderStageCliUpdate({
        updateId,
        override: candidate,
        reason: `CLI update: ${label} ${runningVersion} -> ${candidate.version}`,
      });
    } catch (error) {
      deps.kv.delete(IN_FLIGHT_CLI_UPDATE_KEY);
      return {
        exitCode: 1,
        stdout: "",
        stderr: `Could not start in-place update of ${label}: ${error instanceof Error ? error.message : String(error)}\n`,
      };
    }
    if (initial.state === "ready") return commitProved(inFlight);
    if (initial.state === "failed") {
      deps.kv.delete(IN_FLIGHT_CLI_UPDATE_KEY);
      return { exitCode: 1, stdout: "", stderr: formatBuilderFailure(cli, initial), detail: updateId };
    }
    return pollUntilDone(inFlight);
  };

  return {
    run: (cli) => {
      // Check in-memory active run synchronously before any `await` so concurrent presses have zero race window.
      if (activeRun !== undefined) {
        if (activeRun.cli === cli) return activeRun.promise;
        return Promise.resolve({
          exitCode: 1,
          stdout: "",
          stderr: `An update of ${CLI_OVERRIDE_LABELS[activeRun.cli]} is already in progress. Wait for it to finish before updating ${CLI_OVERRIDE_LABELS[cli]}.\n`,
        });
      }
      const releaseHold = deps.holdIdle?.();
      let promise!: Promise<InPlaceCliUpdateAnswer>;
      promise = execute(cli).finally(() => {
        releaseHold?.();
        if (activeRun?.promise === promise) activeRun = undefined;
      });
      activeRun = { cli, promise };
      return promise;
    },
  };
};
