// @effect-diagnostics globalDate:off globalConsole:off globalTimers:off cryptoRandomUUID:off
// The Workspace DO (ADR-0008, ADR-0009; step 2a plan): one `@cloudflare/computer` Workspace, its files in this object's
// SQLite, its commands on the Worker Shell or, for real binaries, in the Container this object starts itself
// (`schedulingPolicy: "durable_object"`). This keeps what step 2a needs and grows by milestone.
//
// It is a plain DurableObject: computer reaches it through `__getWorkspaceStub()` with raw Workers RPC, and its Worker
// Shell calls back into it through `WorkspaceServiceProxy` (exported by the Worker's entry).
import {
  Workspace as ComputerWorkspace,
  type WorkspaceBackend,
  type WorkspaceSpan,
  type WorkspaceStub,
} from "@cloudflare/computer";
import {
  type ContainerLaunchSpec,
  type ContainerRuntimeInfo,
  type IWorkspaceContainerAPI,
  withWorkspaceContainer,
} from "@cloudflare/computer/backends/container";
import { WorkerShellBackend } from "@cloudflare/computer/backends/worker-shell";
import {
  type EnvRequest,
  type EnvResponse,
  type HostOperation,
  withHarnessKept,
  WorkspaceEnvHost,
} from "@t3flare/computer-env";
import { COMMAND_ENV, OWNER_HOME } from "@t3flare/sandbox-image/env";
import { DurableObject } from "cloudflare:workers";

import type {
  AgentTerminalRequest,
  AgentTerminalResult,
  AuthRunnerCallbackAnswer,
  AuthRunnerCallbackInput,
  AuthRunnerResultAnswer,
  AuthRunnerStartAnswer,
  AuthRunnerStartInput,
  CheckpointAnswer,
  CheckpointOp,
  CloneInput,
  FsAnswer,
  GitAnswer,
  GitRun,
  ProcessAnswer,
  ProcessInputAnswer,
  ProcessReadAnswer,
  ProcessReadInput,
  ProcessStartAnswer,
  ProcessStartInput,
  ProvisionInfo,
  TerminalAnswer,
  TerminalOpenInput,
} from "@t3flare/workspace-client";
import {
  type CliAgent,
  isCliAgent,
  type PromptTemplate,
  type SkillDiscovery,
  SKILLS_MOUNT_ROOT,
} from "@t3flare/skills";
import {
  describeFailure,
  gitOutputCut,
  HARNESS_ROOT,
  MOUNT_LIMIT,
  mountLimitHit,
  REPO_ROOT,
  startRefusal,
  withMountLimitMessage,
} from "@t3flare/workspace-client";

import * as git from "isomorphic-git";

import { CREDENTIAL_HELPER, CREDENTIAL_PATH } from "./credentialHelper.ts";
import { USAGE_SCRIPT } from "./usageScript.ts";
import { BUDGET_NAME, type ContainerBudget, RENEW_EVERY_MS } from "../budget.ts";
import { type EnvironmentDO, environmentStub } from "../environment.ts";
import {
  AUTH_RUNNER,
  BASE_BUILD_TEXT_CHARACTERS,
  type BaseBuildRecord,
  type BuilderCliOverride,
  BUILDERS,
  cliProcessesPerWorkspace,
  EMPTY_ENVIRONMENT,
  FIRST_PROMPT_SECONDS,
  fitVariableEnv,
  GIT_READS_KEPT,
  PORT_PROBE_MS,
  RECLAIM_PROTECTION_SECONDS,
  type ResolvedEnvironment,
  resolveEnvironment,
  SETTINGS_READ_MS,
  SKILLS_WAIT_SECONDS,
  type StagedCliBuildStatus,
  STOP_GRACE_SECONDS,
  TEMP_FILES_HOURS,
} from "@t3flare/harness-registry";
import { BaseBuild } from "./baseBuild.ts";
import {
  checkpointLimit,
  cloneLimit,
  commandLimit,
  type ExecLimit,
  limitNoted,
  spawnTimed,
  type TimedBy,
} from "./execLimit.ts";
import {
  BASE_WAIT_POLL_MS,
  baseIdOf,
  type BasePick,
  type BaseSettings,
  BaseWaitBackend,
  type LaunchFrom,
  launchFrom,
  planBase,
  startSpec,
  waitForBase,
  waitLimitMs,
} from "./baseStart.ts";
import {
  FastContainerBackend,
  type FastContainerHost,
  type FastStartResult,
  type SnapshotWatch,
} from "./fastContainerBackend.ts";
import {
  type BuilderKind,
  builderKindOf,
  builderMark,
  platformContainer,
  proposedSetup,
  workspaceImage,
} from "./builder.ts";
import {
  advanceFetchCursor,
  changedBetween,
  currentRevision,
  fetchedThrough,
  pushedThrough,
  type RepoFileSizes,
  repoFileSizes,
} from "./changeLog.ts";
import {
  type ContainerLaunch,
  launchOf,
  secretValuesOf,
  shownLaunch,
  takeEnvironment,
  type TakenEnvironment,
  type TerminalHold,
  terminalHoldOf,
  terminalHoldsOf,
  withContainerSteps,
} from "./containerLaunch.ts";
import { ContainerSetup, type ContainerSetupState } from "./containerSetup.ts";
import { type ContainerExec, ContainerSteps, runBoundedExit, sequenced } from "./containerStep.ts";
import { GlobalMise, type GlobalMiseState } from "./globalMise.ts";
import { StoppedExecs, StoppedExecsBackend } from "./stoppedExecs.ts";
import {
  commandEnvOf,
  COMPUTER_RUNTIME_KEY,
  ContainerStepsBackend,
  readyForSpawn,
  spawnRuntime,
} from "./containerStepsGate.ts";
import { commandEnv, VariablesBackend } from "./variables.ts";
import { reclaimFor } from "./reclaim.ts";
import { killInRunningContainer, killTerminalMarkers } from "./containerKill.ts";
import { ContainerPreview } from "./containerPreview.ts";
import { type PortProbe, probeRunningPort, scanRunningContainer, stopGroupInRunningContainer } from "./ports.ts";
import { type KillAnswer, killAnswer } from "@t3flare/sandbox-image/kill";
import type { PortScan } from "@t3flare/sandbox-image/ports";
import { authoredScript, captureScript, restoreScript, shellWord } from "./checkpointScripts.ts";
import { captureTurn, type LastCapture } from "./checkpointCapture.ts";
import { FileIndex } from "./fileIndex.ts";
import { type FileChunk, fileOps, grepPaths } from "./files.ts";
import { diffScript, execOutput } from "./execOutput.ts";
import { gitAnswerOf, gitExecOf, gitOutcome, keptFor, keptWhole } from "./gitOutput.ts";
import { dropOrphanedRuns, gitDeadline, RunCancels } from "./runCancels.ts";
import {
  deleteRef,
  diffCommits,
  type GitFs,
  parentsOf,
  resolveRefOnly,
  resolverFor,
  type Repo,
  repoFacts,
  withinGuard,
} from "./gitRepo.ts";
import { containerPatterns, ContainerOnlyBackend, containerScript, submodulePaths } from "./containerOnly.ts";
import { isomorphicFs } from "./isoFs.ts";
import { CREDENTIAL_HELPER_VERSION } from "./credentialHelper.ts";
import {
  allowedRead,
  keepPrimed,
  passiveDecision,
  primeReads,
  primeReadsFor,
  withoutOwnGitDir,
} from "./gitDirReads.ts";
import { leakFlag } from "./leakFlag.ts";
import { type StaleOutcome, staleRead } from "./staleReads.ts";
import { type CachedAnswer, keepsAnswer, readCache, readKey } from "./readCache.ts";
import { VfsCompactor, type VfsCompactResult } from "./vfsCompact.ts";
import { authorizeModelRelay, type ModelRelayAsk, type ModelRelayGrant } from "./modelRelay.ts";
import { authorizeOpenCodeConsoleRefresh, type OpenCodeConsoleRefreshAnswer } from "./opencodeConsole.ts";
import { RelayFailures } from "./relayFailures.ts";
import { EndpointKeyPatterns, leakTargets } from "./endpointKeys.ts";
import {
  CLI_AUTH_BLOCKED_FILENAMES,
  type CredentialPattern,
  type LeakScanAnswer,
  type LeakScanInput,
  leakScanArgv,
  patternOf,
} from "@t3flare/sandbox-image/leakscan";
import { CLI_HOMES } from "@t3flare/sandbox-image/process";
import type { EndpointFailureRecord } from "@t3flare/session-protocol";
import { AuthRunner, isAuthRunnerOf, platformAuthRunnerContainer } from "./authRunner.ts";
import { cleanupHomeArgv, materializeAuthArgv } from "./authRunnerScripts.ts";
import { ProcessHost, type ProcessMarker } from "./processHost.ts";
import { scrollbackStore } from "./agentScrollback.ts";
import { AgentTerminals, type ForgottenExit } from "./agentTerminals.ts";
import { workspacePrompts, workspaceSkills } from "./skills.ts";
import { mountWithFallback, skillSetMount, skillSetStore } from "./skillSet.ts";
import { keepPriorSkills, type LegacySkillsSweepState, sweepLegacySkillsMount } from "./skillSetWait.ts";
import { awaitContainerCopy, type TakeAnswer, takeSkillSet } from "./skillSetTake.ts";
import { ContainerGate } from "./containerGate.ts";
import { endTerminalsPastHolds, type AppliedHolds } from "./terminalHolds.ts";
import { OwnerPreviewInput, someoneWorks } from "./previewInput.ts";
import { type HoldSources, idleStopHeld, reclaimBusy } from "./containerHolds.ts";
import { InitialSyncRefused, TerminalHost } from "./terminalHost.ts";
import { TerminalSync } from "./terminalSync.ts";
import { placeSecretFile, type SecretFileAnswer, type SecretFileDeps, sweepSecretFiles } from "./secretFiles.ts";
import {
  carryInScript,
  carryOutScript,
  parseBundleAnswer,
  parseCarryOut,
  parseTips,
  worktreeBundleScript,
  worktreeCloneScript,
  worktreeFinishScript,
} from "./worktreeScripts.ts";
import {
  CONTAINER_BACKEND,
  CONTAINER_IGNORE,
  WORKER_SHELL_BACKEND,
  WORKSPACE_BINDING,
  WORKSPACE_CONTAINER,
  WORKSPACE_ROOT,
} from "./constants.ts";

export interface WorkspaceEnv {
  readonly LOADER: WorkerLoader;
  /** This namespace: a worktree Workspace reads its project's bundle from the project's object (step 2b). */
  readonly WORKSPACES: DurableObjectNamespace<WorkspaceDO>;
  /** The Environment DO, the token broker (ADR-0018): the credential helper's tokens come from it. */
  readonly ENVIRONMENT: DurableObjectNamespace<EnvironmentDO>;
  /** The identity of commits the agent makes (step 2a; defaults below). */
  readonly T3FLARE_GIT_NAME?: string;
  readonly T3FLARE_GIT_EMAIL?: string;
  readonly CONTAINER_BUDGET: DurableObjectNamespace<ContainerBudget>;
  /** Overrides the launch's prompt hold, `terminalPromptHoldMinutes` (the stage's idle-hold check). */
  readonly T3FLARE_TERMINAL_PROMPT_IDLE_MS?: string;
  /** Overrides the launch's busy hold, `terminalBusyHoldMinutes` (the stage's idle-hold check). */
  readonly T3FLARE_TERMINAL_IDLE_MS?: string;
  /** Test stages only: the stage-only probes and faults answer. */
  readonly T3FLARE_FAULTS?: string;
  /** Test override matching `ContainerBudget`'s `T3FLARE_MAX_CONTAINERS`: disables deferred `budget === 0` lease overlap. */
  readonly T3FLARE_MAX_CONTAINERS?: string;
}

export interface ExecInput {
  /** A bash script, run on the chosen backend. */
  readonly script: string;
  readonly backend?: "container" | "worker-shell";
  /** Inside the Workspace (`/workspace/…`). */
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly stdin?: string;
  /** Its deadline; none: the command time limit's (`commandMinutes`). */
  readonly timeoutMs?: number;
  /**
   * The limit behind `timeoutMs`, named in the answer's stderr when the command runs out its deadline (SPI-1430,
   * `execLimit.ts`). Without `timeoutMs` it is the command time limit; a deadline with none names nothing.
   */
  readonly limit?: ExecLimit | undefined;
  /** A read t3 makes on its own: it does not keep the Container up (no last-use update). */
  readonly passive?: boolean;
  /** Never start a stopped Container: answer status `not-running` instead (SPI-1148's wait for a running Container's copy). */
  readonly onlyIfRunning?: boolean;
  /** The caller's id, by which `cancelRun` ends this command (SPI-1364: a git command t3 gave up on). */
  readonly runId?: string;
  /**
   * Answer the output whole, and save none of it in the Workspace's files: only for a script that bounds its own output
   * (SPI-1364, `execOutput.ts`). Else computer's default applies: its last 2,000 lines or 64 KiB, silently.
   */
  readonly wholeOutput?: boolean;
}

export interface ExecResult {
  readonly exitCode: number;
  readonly status: string;
  readonly stdout: string;
  readonly stderr: string;
  readonly ms: number;
}

/** One file operation of the Environment's (`fs`). */
export type FsOp =
  | { readonly op: "stat"; readonly path: string; readonly follow?: boolean }
  | {
      readonly op: "read";
      readonly path: string;
      readonly range?: { readonly offset: number; readonly length: number };
    }
  | {
      readonly op: "write";
      readonly path: string;
      readonly data: Uint8Array | string;
      readonly options?: { readonly append?: boolean; readonly exclusive?: boolean };
    }
  | { readonly op: "readdir"; readonly path: string }
  | { readonly op: "mkdir"; readonly path: string; readonly recursive?: boolean }
  | {
      readonly op: "remove";
      readonly path: string;
      readonly options?: { readonly recursive?: boolean; readonly force?: boolean };
    }
  | { readonly op: "rename"; readonly path: string; readonly to: string }
  | { readonly op: "realPath"; readonly path: string }
  /** `limit` absent: every match (SPI-1364; each caller passes its own). */
  | { readonly op: "find"; readonly path: string; readonly pattern?: string; readonly limit?: number }
  /** SPI-1364: every entry under `path`, cut to fit `maxBytes` of a DO RPC answer, the cut named; the walk bounded and the index kept per revision (`FileIndex`, SPI-1392). */
  | { readonly op: "index"; readonly path: string; readonly maxBytes: number }
  | {
      readonly op: "grep";
      readonly path: string;
      readonly pattern: string;
      readonly options?: {
        readonly ignoreCase?: boolean;
        readonly regex?: boolean;
        readonly limit?: number;
        readonly include?: string;
      };
    };

const LAST_USE_KEY = "t3flare:container-last-use";
/** Minimum interval between `LAST_USE_KEY` storage writes during command bursts (`#lastUse` updates in memory immediately). */
const LAST_USE_PERSIST_INTERVAL_MS = 5_000;
/** When the Container started (its lease taken): the idle stop logs its lifetime (cost audit F2). */
const STARTED_AT_KEY = "t3flare:container-started-at";
/**
 * The Environment settings this object last took (ADR-0032): a Container start whose read of the Environment's gets no
 * answer in time starts with these.
 */
const ENVIRONMENT_KEY = "t3flare:environment";
/** What the Container last started with (size, `instance`, idle time): a running Container keeps them until it stops. */
const LAUNCH_KEY = "t3flare:container-launch";
/** Set by `destroy()` (review F4): every RPC but provisioning refuses, so a purged Workspace is never recreated. */
const DESTROYED_KEY = "t3flare:destroyed";
/** The reason `destroy` restarts the object with, which the Environment's `makeEmpty` retries on (routingFileSystem.ts). */
const RESTARTED_AFTER_DESTROY = "t3flare: workspace destroyed";
/** A worktree's copy of its project's untracked files (step 2b, plan section 4.2), linked at the project's t3 path in its Container. */
export const PROJECT_ROOT_VIEW = `${HARNESS_ROOT}/project-root`;
const LEASED_KEY = "t3flare:container-leased";
/** Set by `closeContainer()` (a tombstoned worktree): no Container start until provisioning or `reopenContainer()`. */
const CONTAINER_CLOSED_KEY = "t3flare:container-closed";
export { CREDENTIAL_HELPER, CREDENTIAL_PATH };
const WORKSPACE_ID_KEY = "t3flare:workspace-id";
/** A trigger's reason as the Builder keeps it (`BASE_BUILD_TEXT_CHARACTERS`). */
const reasonOf = (input: { readonly reason: unknown }): string =>
  String(input.reason).slice(0, BASE_BUILD_TEXT_CHARACTERS);
/** Set on a Builder's object (SPI-1332; `builderMark`): its alarm drives the build, never a Workspace's idle stop. */
const BUILDER_MARK_KEY = "t3flare:builder";
/** Set on the Auth runner's object (ADR-0051, SPI-1461): its alarm cleans up orphaned Auth runner Containers. */
const AUTH_RUNNER_MARK_KEY = "t3flare:auth-runner";
/** Test stages only (SPI-1333): the snapshot id the next start from a Base snapshot, fresh or not, hands the platform (`faultBaseSnapshot`). */
const BASE_FAULT_KEY = "t3flare:fault:base-snapshot";
/** A cached token is renewed this long before it expires. */
const TOKEN_RENEW_MS = 5 * 60_000;
/** The markers of the shells this object started (orphans after a restart are killed by them). */
const TERMINAL_MARKERS_KEY = "t3flare:terminal-markers";
/** The agent's Terminals' markers (SPI-1057), and the last id of each kind per owner Session. */
const AGENT_TERMINAL_MARKERS_KEY = "t3flare:agent-terminal-markers";
const AGENT_TERMINAL_IDS_KEY = "t3flare:agent-terminal-ids";
/** Step 4a: the markers of the CLI processes this object started, with their Environment epoch. */
const PROCESS_MARKERS_KEY = "t3flare:process-markers";
/** Step 4a (review F6): this object's boot counter, the process channel's epoch. */
const BOOT_COUNT_KEY = "t3flare:boot-count";

/** An RPC's CLI agent argument (SPI-1151): absent (the Durable agent's) or one of `CLI_AGENTS`, else refused. */
const cliAgentArgument = (agent: unknown): void => {
  if (agent !== undefined && !isCliAgent(agent)) throw new Error(`t3flare: no CLI agent ${JSON.stringify(agent)}`);
};

/** Set when the sync guard found a credential in the Workspace: the key is to be rotated (review F3). */
const LEAK_FLAG_KEY = "t3flare:credential-leak";
/** Where the sync guard moves a file holding a credential: the Container's own disk, never synced. */
const QUARANTINE = "/var/lib/t3flare/quarantine";
/** Directories the sync guard never reads: they stay on the Container's disk (`CONTAINER_IGNORE`). */
const SCAN_SKIP = [
  "node_modules",
  ".venv",
  "target",
  ".cache",
  ".pnpm-store",
  "__pycache__",
  ".turbo",
  ".next",
  ".gradle",
];
/** How often terminals' heartbeats are checked while any is open. */
const TERMINAL_EXPIRE_EVERY_MS = 15_000;
/**
 * Guards `#sandboxWorks()` against a stalled `bwrap` probe under Container memory pressure so CLI launches cannot
 * wedge permanently on startup; a healthy probe finishes in well under a second.
 */
const SANDBOX_PROBE_TIMEOUT_MS = 15_000;
/**
 * Guards `#ensureSkillsLocked()` against a stalled skills read-only mount exec under Container memory pressure so
 * terminal and CLI spawns cannot wedge permanently; normal runs finish in ~1.5 ms.
 */
const SKILLS_LOCK_TIMEOUT_MS = 30_000;
/**
 * Guards `ProcessHost.materializeAuth` and `cleanupHome` against a stalled exec or stdin pipe under Container memory
 * pressure so CLI startup and teardown cannot wedge indefinitely; normal runs finish in milliseconds.
 */
const CLI_HOME_OP_TIMEOUT_MS = 30_000;

/** The last checkpoint captured: its commit, the files' revision then, and HEAD then (the alias above the guard). */
const LAST_CAPTURE_KEY = "t3flare:last-capture";
/** While a worktree is being made: its project's submodule paths (`#containerPatterns`). */
const SUBMODULE_HINT_KEY = "t3flare:submodule-hint";
/** Where Environment skills were mounted before #362 (SPI-1148's flat mount): a root no Workspace defines since. */
const LEGACY_SKILLS_MOUNT = "/workspace/.agents/skills";
/** Durable state of the legacy mount sweep (#362): `"pending"` while in flight, `"done"` (or legacy `true`) once swept. */
const LEGACY_SKILLS_SWEPT_KEY = "t3flare:skills:legacy-mount-swept";
/** Cached `repoFileSizes` for `REPO_ROOT`, keyed by the repo revision so cold wakes skip full VFS tree walks. */
const REPO_SIZES_KEY = "t3flare:repo-sizes";

/** t3's repository probe, answered from the Workspace's own files when it was never answered (`#emulatedRead`). */
const VCS_DETECT = "rev-parse --is-inside-work-tree --show-toplevel --git-common-dir";

/** No-op span handle passed to `ComputerWorkspace`'s `observer` callbacks (only lifecycle tracking is needed). */
const NOOP_SPAN: WorkspaceSpan = { setAttribute() {} };

/** `ComputerWorkspace` filesystem mutation spans tracked by `VfsCompactor` so compaction never races staged writes. */
const TRACKED_FS_SPANS = new Set([
  "workspace.fs.writeFile",
  "workspace.fs.rm",
  "workspace.fs.rename",
  "workspace.fs.mkdir",
  "workspace.fs.symlink",
]);

/** Chunk size for `encodeBase64Utf8`: guards `String.fromCharCode`'s argument stack against large scan payloads. */
const BASE64_CHUNK_BYTES = 0x8000;

/** Encodes UTF-8 text to base64 in chunks so large payloads never overflow `String.fromCharCode`'s call stack. */
export const encodeBase64Utf8 = (text: string): string => {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK_BYTES) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + BASE64_CHUNK_BYTES));
  }
  return btoa(binary);
};

/**
 * Single periodic expiry loop shared by Terminals and CLI processes: always expires both active sets, stays armed
 * until both Terminals and CLI processes are empty after a tick settles, and never skips one opened after the timer
 * started.
 */
export class ExpireTimer {
  readonly #intervalMs: number;
  readonly #active: () => boolean;
  readonly #tick: () => Promise<void>;
  #timer: ReturnType<typeof setInterval> | undefined;
  #inFlight = false;

  constructor(options: {
    readonly intervalMs: number;
    readonly active: () => boolean;
    readonly tick: () => Promise<void>;
  }) {
    this.#intervalMs = options.intervalMs;
    this.#active = options.active;
    this.#tick = options.tick;
  }

  get armed(): boolean {
    return this.#timer !== undefined;
  }

  ensure(): void {
    if (!this.#active() || this.#timer !== undefined) return;
    this.#timer = setInterval(() => {
      void this.#run();
    }, this.#intervalMs);
  }

  clear(): void {
    if (this.#timer === undefined) return;
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  async #run(): Promise<void> {
    if (this.#inFlight) return;
    this.#inFlight = true;
    try {
      await this.#tick();
    } finally {
      this.#inFlight = false;
    }
    if (!this.#active()) this.clear();
  }
}

const ContainerHost = withWorkspaceContainer(class extends DurableObject<WorkspaceEnv> {});

export class WorkspaceDO extends ContainerHost {
  readonly #workspace: ComputerWorkspace;
  /** The Environment skill set the mount at `SKILLS_MOUNT_ROOT` serves, one directory per agent (#362): empty until one is handed over. */
  readonly #skillSet: ReturnType<typeof skillSetStore>;
  /** What the Workspace had at the mount before it existed, moved aside once (`#ready`). */
  #priorChecked: Promise<void> | undefined;
  /** The pre-#362 Environment skills mount's VFS entries, swept once ever (`#sweepLegacySkillsMount`). */
  #legacySkillsSwept: Promise<void> | undefined;
  /** Patch 0011's secret files swept once this wake (`#ready`). */
  #secretsSwept: Promise<void> | undefined;
  /** The launch (its start time) whose lock failure was logged (SPI-1148, plan §4.3). */
  #lockFailureLogged: number | undefined;
  readonly #reads: ReturnType<typeof readCache>;
  /** The file index t3's search and lists read (FsOp `index`), kept per path for the repo's revision (SPI-1392). */
  readonly #fileIndex: FileIndex;
  readonly #container: ContainerOnlyBackend;
  /** The Session's `ComputerExecutionEnv` file operations (the agent's tools), answered here. */
  readonly #host: WorkspaceEnvHost;
  #hostReady: Promise<void> | undefined;
  /** Commands running now: the Container is not stopped under them. */
  #running = 0;
  /** True while `stopContainer()` is shutting the Container down, so concurrent reclaim/alarm ticks do not double-stop. */
  #stopping = false;
  /** VFS compaction & tombstone pruning coordinator (`vfsCompact.ts`). */
  readonly #compactor: VfsCompactor;
  /** Revision-keyed caches for `repoFileSizes` and `withinGuard`, avoiding repeated full VFS tree walks. */
  #repoSizesCache: { readonly rev: number; readonly sizes: RepoFileSizes } | undefined;
  #withinGuardCache: { readonly rev: number; readonly within: boolean } | undefined;
  /** Whether the Container may start, and the starts under way (`containerGate.ts`). */
  /**
   * Set by `destroy` until the object restarts: this instance's in-memory computer outlived the storage it wiped, so a
   * provisioning call that lands before the restart fails with the restart's reason and is sent again to the new one.
   */
  #restarting = false;
  readonly #gate = new ContainerGate({
    closed: () => this.ctx.storage.kv.get<number>(CONTAINER_CLOSED_KEY) !== undefined,
    setClosed: (closed) =>
      closed
        ? this.ctx.storage.kv.put(CONTAINER_CLOSED_KEY, Date.now())
        : this.ctx.storage.kv.delete(CONTAINER_CLOSED_KEY),
  });
  /** This instance (review F11): the adapter learns from a new epoch that the old instance's terminals are gone. */
  readonly #epoch = crypto.randomUUID();
  readonly #terminals: TerminalHost;
  /** The agent's Terminals and Background jobs (SPI-1057): a second host, its output rendered here. */
  readonly #agentHost: TerminalHost;
  readonly #agentTerminals: AgentTerminals;
  readonly #terminalSync: TerminalSync;
  readonly #expireTimer: ExpireTimer;
  /** The CLI processes (step 4a). */
  readonly #processes: ProcessHost;
  /** SPI-1172: each CLI process's last model relay failure this turn, by process key (`modelRelayOutcome`). */
  readonly #relayFailures = new RelayFailures();
  /** This object's boot counter (review F6): the process channel's epoch, durable, never a UUID. */
  readonly #boot: number;
  /** When the sync guard last scanned (its files changed after this are scanned next). */
  #lastScan = 0;
  /** A CLI process ran since the last scan: the next pull is scanned even if none runs now. */
  #cliSinceScan = false;
  /** Patterns of the git tokens this object handed to the Container lately. */
  readonly #tokenPatterns: Array<CredentialPattern> = [];
  /** The Model endpoints' keys the model relay used here (SPI-1167), by hash, by endpoint: the sync guard's too. */
  readonly #endpointKeys = new EndpointKeyPatterns();
  /** The token the credential helper is given, until shortly before it expires. */
  #token: { readonly token: string; readonly expiresAt: number } | undefined;
  /** t3's git commands by run id, to end one t3 gave up on (SPI-1364, `runCancels.ts`). */
  readonly #runCancels = new RunCancels({
    now: () => Date.now(),
    later: (run, ms) => void setTimeout(run, ms),
    // SPI-1382: the one log of a git run ended because the Environment restarted, whichever call taught the newer epoch.
    dropped: (run) =>
      console.warn(
        JSON.stringify({
          t3flare: "git-run-dropped",
          workspace: this.#workspaceId() ?? null,
          runId: run.id,
          runEpoch: run.runEpoch,
          environmentEpoch: run.environmentEpoch,
          why: "the Environment restarted after this git command began, so nothing is left to cancel it or read its answer",
        }),
      ),
  });
  /** Commands the Session stopped before they were sent (during a start's install): never sent (`stoppedExecs.ts`). */
  readonly #stoppedExecs = new StoppedExecs();
  /** The Global mise config's lay-down, once per Container (SPI-1150, ADR-0032's Global mise config refinement). */
  readonly #globalMise: GlobalMise;
  /** The dotfiles' mise file again after the Container setup (ADR-0047 §10). */
  readonly #globalMiseAfterSetup: GlobalMise;
  /** The Container setup, once per Container after the lay-down (ADR-0047 §7). */
  readonly #containerSetup: ContainerSetup;
  /** The once-per-Container steps in order: the lay-down, then the Container setup. Every active command waits for them. */
  readonly #steps: ContainerSteps;
  /** The runtime id of the Container computer last connected to (its lay-down's key). */
  #runtime: string | undefined;
  /** The runtime id of the running Container that has completed an initial push + fetch-cursor alignment. */
  #syncedRuntime: string | undefined;
  /** The runtime id of the running Container whose Environment skills read-only bind lock succeeded. */
  #skillsLockedRuntime: string | undefined;
  /** Set before any Container command, setup script, terminal, or CLI process that may write under `/workspace`. */
  #workspaceTouchedOnContainer = false;
  /** Whether bubblewrap works in the running Container (review F5): probed once per Container start. */
  #sandbox: Promise<boolean> | undefined;
  /** G11: when a command of the Workspace's last ran (not t3's passive reads): someone works here. */
  #lastCommandAt = 0;
  /** G11: open carried sockets of Container previews; each holds the Container within the cap (`#previewHolds`). */
  #previewHolds = 0;
  /** SPI-1448: the Owner's last input in a preview tab, on the running Container (`previewInput.ts`). */
  readonly #ownerPreviewInput = new OwnerPreviewInput({
    running: () => this.containerRunning(),
    now: () => Date.now(),
  });
  /** G11 (ADR-0031): the Container previews' server. */
  readonly #preview = new ContainerPreview({
    running: () => this.containerRunning(),
    port: (port) => this.ctx.container!.getTcpPort(port),
    used: async () => {
      if (!this.#someoneWorks()) return;
      const now = await this.#noteUse();
      await this.#scheduleAlarm(now);
    },
    hold: () => {
      this.#previewHolds++;
      void this.#scheduleAlarm().catch(() => undefined);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        this.#previewHolds--;
      };
    },
    newId: () => {
      const bytes = crypto.getRandomValues(new Uint8Array(32));
      return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    },
    keepAliveMs: () => 15_000,
    warn: (message) => console.warn(JSON.stringify({ t3flare: "container-preview", message })),
  });

  constructor(ctx: DurableObjectState, env: WorkspaceEnv) {
    super(ctx, env);
    const ref = { binding: WORKSPACE_BINDING, id: ctx.id.toString() };
    // Made again for each Container start whose ignore patterns differ: submodules stay on the Container's disk.
    this.#container = new ContainerOnlyBackend({
      make: (patterns, connectTimeoutMs) =>
        new FastContainerBackend({
          container: () => ({ getWorkspaceContainer: () => this.#budgeted(this.getWorkspaceContainer()) }),
          workspace: ref,
          name: WORKSPACE_CONTAINER,
          // Each start's own size replaces it (`#budgeted`); a start never omits it (an omitted one starts `lite`).
          instance: launchOf({ settings: resolveEnvironment(EMPTY_ENVIRONMENT), source: "default" }).instance,
          ignore: [...patterns],
          connectTimeoutMs,
        }),
      // SPI-1364: the start wait the last start took (`containerConnectSeconds`); computer reads it before this start's.
      connectTimeoutMs: () => this.#keptSettings().containerConnectSeconds * 1000,
      initial: containerPatterns(CONTAINER_IGNORE, []),
      patterns: () => this.#containerPatterns(),
      stop: async () => {
        if (this.ctx.container?.running === true) await this.ctx.container.destroy();
      },
      log: (event) => console.log(JSON.stringify({ ...event, workspace: this.#workspaceId() ?? null })),
      // Every connect: the Container's runtime id, its steps' key (`ContainerStepsBackend` runs them before a command).
      connected: async (handle) => {
        if (handle.runtimeId !== undefined && handle.runtimeId !== this.#runtime) {
          this.#workspaceTouchedOnContainer = false;
        }
        this.#runtime = handle.runtimeId;
        // Start GlobalMise concurrently with reconcileWatermarks + pushOnce when it needs to run (it only touches
        // `/var/lib/t3flare/mise` and `/root`, never `/workspace`). Passive-only reads never trigger steps.
        const passiveOnly = this.#passiveContainerConnects > 0 && this.#activeContainerConnects === 0;
        if (!passiveOnly && handle.runtimeId !== undefined && this.#globalMise.due(handle.runtimeId)) {
          void this.#globalMise.ensure(handle.runtimeId).catch(() => undefined);
        }
      },
    });
    // A once-per-Container step's script on the running Container: the owner's Variables reach it as every command (a
    // mirror a tool's install reads, a token a setup clones with); COMMAND_ENV and `env` win.
    const stepExec =
      (env: Readonly<Record<string, string>>) =>
      async (argv: ReadonlyArray<string>, stdin: string): Promise<ContainerExec> => {
        const container = this.ctx.container;
        if (container === undefined || !container.running) throw new Error("the Container is not running");
        const process = await container.exec([...argv], {
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
          env: commandEnv(this.#variables(), COMMAND_ENV, env),
        });
        // Write and close stdin inside the `output` promise flow so `kill()` can abort a stalled write immediately.
        const writeStdin = (async () => {
          const writer = process.stdin?.getWriter();
          if (writer === undefined) return;
          try {
            if (stdin.length > 0) await writer.write(new TextEncoder().encode(stdin));
            await writer.close();
          } catch {
            // Process exited early or was killed before consuming stdin (e.g. broken pipe or deadline).
          } finally {
            writer.releaseLock();
          }
        })();
        return {
          output: Promise.all([writeStdin, process.output(), process.exitCode.catch(() => null)]).then(
            ([, output, exitCode]) => ({
              stdout: new TextDecoder().decode(output.stdout),
              exitCode,
            }),
          ),
          kill: () => process.kill(9),
        };
      };
    // A step counts as a command: no idle stop, and "in use" to a reclaim (ADR-0032's Global mise config refinement).
    const hold = () => {
      this.#running++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        this.#running--;
      };
    };
    const used = async () => {
      const now = await this.#noteUse();
      await this.#scheduleAlarm(now);
    };
    this.#globalMise = new GlobalMise({
      exec: stepExec({}),
      launch: () => ctx.storage.kv.get<ContainerLaunch>(LAUNCH_KEY)?.globalMise,
      hold,
      used,
      report: (report) =>
        ctx.waitUntil(
          environmentStub(this.env.ENVIRONMENT)
            .noteGlobalMise(report)
            .then(
              () => undefined,
              () => undefined,
            ),
        ),
      storage: ctx.storage.kv,
      workspace: () => this.#workspaceId() ?? null,
      now: () => Date.now(),
      log: (event) => console.log(JSON.stringify(event)),
      fromBase: () => baseIdOf(ctx.storage.kv.get<ContainerLaunch>(LAUNCH_KEY)?.from) !== undefined,
    });
    this.#containerSetup = new ContainerSetup({
      // As root in / with HOME=/root (ADR-0047): the wrapper sets both too.
      exec: (argv, stdin) => {
        this.#workspaceTouchedOnContainer = true;
        return stepExec({ HOME: OWNER_HOME })(argv, stdin);
      },
      launch: () => ctx.storage.kv.get<ContainerLaunch>(LAUNCH_KEY)?.containerSetup,
      secrets: () => secretValuesOf(ctx.storage.kv.get<ContainerLaunch>(LAUNCH_KEY)),
      hold,
      used,
      report: (report) =>
        ctx.waitUntil(
          environmentStub(this.env.ENVIRONMENT)
            .noteContainerSetup(report)
            .then(
              () => undefined,
              () => undefined,
            ),
        ),
      storage: ctx.storage.kv,
      workspace: () => this.#workspaceId() ?? null,
      now: () => Date.now(),
      log: (event) => console.log(JSON.stringify(event)),
    });
    // ADR-0047 §10: with no Global mise config text, the dotfiles' mise file again once the Container setup has run, in
    // case it wrote or changed it.
    this.#globalMiseAfterSetup = new GlobalMise({
      exec: stepExec({}),
      launch: () => ctx.storage.kv.get<ContainerLaunch>(LAUNCH_KEY)?.globalMise,
      hold,
      used,
      report: (report) =>
        ctx.waitUntil(
          environmentStub(this.env.ENVIRONMENT)
            .noteGlobalMise(report)
            .then(
              () => undefined,
              () => undefined,
            ),
        ),
      storage: ctx.storage.kv,
      workspace: () => this.#workspaceId() ?? null,
      now: () => Date.now(),
      log: (event) => console.log(JSON.stringify(event)),
      afterSetup: { setupText: () => ctx.storage.kv.get<ContainerLaunch>(LAUNCH_KEY)?.containerSetup?.text },
    });
    this.#steps = new ContainerSteps([
      sequenced({ step: this.#globalMise, doing: "installing the Global mise config" }),
      sequenced({
        step: this.#containerSetup,
        doing: "running the Container setup",
        refusal: (state) => this.#containerSetup.refusal(state),
      }),
      sequenced({
        step: this.#globalMiseAfterSetup,
        doing: "checking the dotfiles' mise config the Container setup wrote",
      }),
    ]);
    // SPI-1364: `GIT_READS_KEPT` (SPI-1387).
    this.#reads = readCache(
      ctx.storage.sql,
      () => GIT_READS_KEPT,
      () => this.now(),
    );
    this.#fileIndex = new FileIndex({
      find: (path, limit) => fileOps(this.#workspace).find(path, undefined, limit),
      revision: () => this.#reads.revision("repo"),
    });
    this.#skillSet = skillSetStore({
      kv: ctx.storage.kv,
      transactionSync: <T>(closure: () => T): T => ctx.storage.transactionSync(closure),
    });
    this.#compactor = new VfsCompactor({
      sql: ctx.storage.sql,
      kv: ctx.storage.kv,
      transactionSync: <T>(closure: () => T): T => ctx.storage.transactionSync(closure),
      waitUntil: (promise) => ctx.waitUntil(promise),
      workspaceId: () => this.#workspaceId() ?? null,
      eligible: () => !this.#isDestroyed() && !this.#isBuilder() && !this.#isAuthRunner(),
      containerRunning: () => this.containerRunning(),
      commandsRunning: () => this.#running,
      lastCaptureRev: () => ctx.storage.kv.get<LastCapture>(LAST_CAPTURE_KEY)?.rev,
      persistScopeRevisions: () => {
        this.#reads.revision("repo", { persist: true });
        this.#reads.revision("git-dir", { persist: true });
      },
      sweepTempFiles: () => this.#sweepTempFiles(),
      log: (event) => console.log(JSON.stringify(event)),
    });
    const skillSet = this.#skillSet;
    this.#workspace = new ComputerWorkspace({
      storage: ctx.storage,
      // Track every sync (including `SessionDO` post-exec `pullOnceImpl`) and fs mutation so VFS compaction
      // never races in-flight pulls, pushes, or streamed writes regardless of command duration.
      observer: {
        span: (name, _attrs, run) => {
          if (name.startsWith("workspace.sync.")) return this.#compactor.trackSync(() => run(NOOP_SPAN));
          if (TRACKED_FS_SPANS.has(name)) return this.#compactor.trackFsWrite(() => run(NOOP_SPAN));
          return run(NOOP_SPAN);
        },
      },
      // The Environment skill set appears read-only, one directory per agent (#362): a write under the mount fails with
      // EROFS, and a set of another hash replaces the copy (`takeEnvironmentSkills`).
      mounts: { [SKILLS_MOUNT_ROOT]: skillSetMount(skillSet) },
      // The Variables under every command computer runs, on either backend (SPI-1152, `variables.ts`).
      backends: [
        this.#withVariables(new WorkerShellBackend({ loader: env.LOADER, workspace: ref, ctx })),
        this.#withVariables(
          new ContainerStepsBackend(
            new StoppedExecsBackend(
              new BaseWaitBackend(this.#container, () => this.#waitForBase()),
              this.#stoppedExecs,
            ),
            (runtime) => this.#steps.ensure(runtime),
          ),
        ),
      ],
    });
    // The model's file tools reach Container-only paths through the Container, as a script.
    this.#host = new WorkspaceEnvHost(
      this.#workspace,
      {
        patterns: async () => withHarnessKept(await this.#containerPatterns()),
        running: () => this.containerRunning(),
        run: async (script, scriptEnv) => {
          // Each Container file tools' script bounds its own output (`ContainerAccess.run`).
          const result = await this.exec({ script, env: { ...scriptEnv }, cwd: WORKSPACE_ROOT, wholeOutput: true });
          return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
        },
      },
      {
        // SPI-1364: read when `prepare` runs (the first file operation after a wake); `TEMP_FILES_HOURS` (SPI-1387).
        staleTempMs: () => TEMP_FILES_HOURS * 3_600_000,
      },
    );
    const { BASH_ENV: _bashEnv, ...terminalEnv } = COMMAND_ENV;
    this.#terminalSync = new TerminalSync({
      now: () => Date.now(),
      running: () => this.containerRunning(),
      pull: async () => {
        await this.#scanBeforePull();
        return this.#syncEntries("pull");
      },
      push: () => this.#syncEntries("push"),
      revision: () => currentRevision(ctx.storage.sql),
      active: () => this.#terminals.size > 0 || this.#agentHost.size > 0 || this.#processes.size > 0,
    });
    this.#terminals = new TerminalHost({
      now: () => Date.now(),
      epoch: this.#epoch,
      running: () => this.containerRunning(),
      startContainer: () => this.#startContainerFor("terminal"),
      spawn: async (argv, options) => {
        const container = this.ctx.container;
        if (container === undefined) throw new Error("no Container binding");
        this.#workspaceTouchedOnContainer = true;
        return container.exec([...argv], {
          pty: { cols: options.cols, rows: options.rows },
          stdin: "pipe",
          env: this.#envWithVariables(options.env),
        });
      },
      kill: (markers) => this.#killMarkers(markers),
      push: async (push) => {
        const id = this.#workspaceId();
        if (id === undefined) return { unknown: push.frames.map((frame) => frame.key) };
        return environmentStub(this.env.ENVIRONMENT).terminalOutput({ workspace: id, ...push });
      },
      baseEnv: terminalEnv,
      // ADR-0047 §9: as the running Container started (its launch), so a change applies at its next start.
      readBashrc: () => ctx.storage.kv.get<ContainerLaunch>(LAUNCH_KEY)?.terminalsReadBashrc !== false,
      filesMayHaveChanged: (why) => this.#terminalSync.changed(why),
      remember: (markers) => ctx.storage.kv.put(TERMINAL_MARKERS_KEY, [...markers]),
      remembered: () => ctx.storage.kv.get<ReadonlyArray<string>>(TERMINAL_MARKERS_KEY) ?? [],
      beforeSpawn: () => this.#beforeTerminalSpawn(),
      projectRootView: PROJECT_ROOT_VIEW,
      // SPI-1364: `FIRST_PROMPT_SECONDS` (SPI-1387).
      firstPromptMs: () => FIRST_PROMPT_SECONDS * 1000,
    });
    // The agent's Terminals (SPI-1057): the same host, never heartbeaten (they end with the Container or a stop), their
    // output rendered by `AgentTerminals` instead of pushed to t3's terminal adapter. Neither counts them (SPI-1397).
    this.#agentHost = new TerminalHost({
      now: () => Date.now(),
      epoch: this.#epoch,
      running: () => this.containerRunning(),
      startContainer: () => this.#startContainerFor("terminal"),
      spawn: async (argv, options) => {
        const container = this.ctx.container;
        if (container === undefined) throw new Error("no Container binding");
        this.#workspaceTouchedOnContainer = true;
        return container.exec([...argv], {
          pty: { cols: options.cols, rows: options.rows },
          stdin: "pipe",
          env: this.#envWithVariables(options.env),
        });
      },
      kill: (markers) => this.#killMarkers(markers),
      push: (push) => Promise.resolve({ unknown: this.#agentTerminals.frames(push.frames) }),
      baseEnv: terminalEnv,
      filesMayHaveChanged: (why) => this.#terminalSync.changed(why),
      remember: (markers) => ctx.storage.kv.put(AGENT_TERMINAL_MARKERS_KEY, [...markers]),
      remembered: () => ctx.storage.kv.get<ReadonlyArray<string>>(AGENT_TERMINAL_MARKERS_KEY) ?? [],
      beforeSpawn: () => this.#beforeTerminalSpawn(),
      projectRootView: PROJECT_ROOT_VIEW,
      holdFirstInput: false,
    });
    // SPI-1397: their scrollback in this object's SQLite. They ended with the last instance, so their rows go.
    const agentScrollback = scrollbackStore<ForgottenExit>(ctx.storage.sql);
    agentScrollback.clear();
    this.#agentTerminals = new AgentTerminals({
      host: this.#agentHost,
      now: () => Date.now(),
      nextId: (owner, kind) => {
        const ids = ctx.storage.kv.get<Record<string, number>>(AGENT_TERMINAL_IDS_KEY) ?? {};
        const key = `${kind}:${owner}`;
        const next = (ids[key] ?? 0) + 1;
        ctx.storage.kv.put(AGENT_TERMINAL_IDS_KEY, { ...ids, [key]: next });
        return next;
      },
      // A command, not an interactive shell: mise through `BASH_ENV`, as the agent's `bash` has it.
      env: COMMAND_ENV.BASH_ENV === undefined ? {} : { BASH_ENV: COMMAND_ENV.BASH_ENV },
      repo: REPO_ROOT,
      store: agentScrollback,
    });
    this.#boot = (ctx.storage.kv.get<number>(BOOT_COUNT_KEY) ?? 0) + 1;
    ctx.storage.kv.put(BOOT_COUNT_KEY, this.#boot);
    this.#processes = new ProcessHost({
      now: () => Date.now(),
      epoch: this.#boot,
      running: () => this.containerRunning(),
      startContainer: () => this.#startContainerFor("process"),
      spawn: async (argv, env) => {
        const container = this.ctx.container;
        if (container === undefined) throw new Error("no Container binding");
        this.#workspaceTouchedOnContainer = true;
        return container.exec([...argv], {
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
          env: this.#envWithVariables(env),
        });
      },
      kill: async (markers) => {
        await this.#killMarkers(markers);
      },
      baseEnv: terminalEnv,
      remember: (markers) => ctx.storage.kv.put(PROCESS_MARKERS_KEY, [...markers]),
      remembered: () => ctx.storage.kv.get<ReadonlyArray<ProcessMarker>>(PROCESS_MARKERS_KEY) ?? [],
      filesMayHaveChanged: (why) => this.#terminalSync.changed(why),
      allowProbe: env.T3FLARE_FAULTS === "1",
      // SPI-1387: derived from the Container size the last start kept.
      maxProcesses: () => cliProcessesPerWorkspace(this.#keptSettings()),
      beforeStart: async () => {
        const runtime = this.containerRunning() ? await this.#ensureSyncedForSpawn() : undefined;
        const [, , sandbox] = await Promise.all([
          this.#ensureSteps(),
          this.#ensureSkillsLocked(runtime),
          this.#sandboxWorks(),
        ]);
        return { sandbox };
      },
      materializeAuth: async (key, files) => {
        const container = this.ctx.container;
        if (container === undefined || !container.running) throw new Error("the Container is not running");
        const payload = new TextEncoder().encode(JSON.stringify({ root: `${CLI_HOMES}/.auth-${key}`, files }));
        const outcome = await runBoundedExit(async () => {
          const proc = await container.exec([...materializeAuthArgv()], {
            stdin: "pipe",
            stdout: "pipe",
            stderr: "pipe",
          });
          const writeStdin = (async () => {
            const writer = proc.stdin?.getWriter();
            if (writer === undefined) return;
            try {
              await writer.write(payload);
              await writer.close();
            } catch {
              // Process exited early or was killed on timeout before consuming stdin.
            } finally {
              writer.releaseLock();
            }
          })();
          return {
            exitCode: Promise.all([writeStdin, proc.exitCode]).then(([, code]) => code),
            kill: (signal) => proc.kill(signal),
          };
        }, CLI_HOME_OP_TIMEOUT_MS);
        if (outcome.ended === "timedOut") {
          console.warn(
            JSON.stringify({
              t3flare: "cli-auth-materialize",
              workspace: this.#workspaceId() ?? null,
              timedOut: true,
              timeoutMs: CLI_HOME_OP_TIMEOUT_MS,
            }),
          );
          throw new Error(`auth file materialization timed out after ${CLI_HOME_OP_TIMEOUT_MS} ms`);
        }
        if (outcome.ended === "failed") throw outcome.error;
        if (outcome.exitCode !== 0) throw new Error(`auth file materialization exited ${String(outcome.exitCode)}`);
      },
      cleanupHome: async (key) => {
        const container = this.ctx.container;
        if (container === undefined || !container.running) return;
        const outcome = await runBoundedExit(
          () => container.exec([...cleanupHomeArgv(key)], { stdout: "ignore", stderr: "ignore" }),
          CLI_HOME_OP_TIMEOUT_MS,
        );
        if (outcome.ended === "timedOut") {
          console.warn(
            JSON.stringify({
              t3flare: "cli-home-cleanup",
              workspace: this.#workspaceId() ?? null,
              timedOut: true,
              timeoutMs: CLI_HOME_OP_TIMEOUT_MS,
            }),
          );
        }
      },
    });
    this.#expireTimer = new ExpireTimer({
      intervalMs: TERMINAL_EXPIRE_EVERY_MS,
      active: () => this.#terminals.size > 0 || this.#processes.size > 0,
      tick: async () => {
        await Promise.all([
          this.#terminals.size > 0 ? this.#terminals.expire().catch(() => undefined) : undefined,
          this.#processes.size > 0 ? this.#processes.expire().catch(() => undefined) : undefined,
        ]);
      },
    });
  }

  /**
   * The credentials the sync guard looks for: the git tokens handed out lately and the Model endpoints' credentials the
   * model relay used (SPI-1167).
   */
  #patterns(): ReadonlyArray<CredentialPattern> {
    return [...this.#tokenPatterns, ...this.#endpointKeys.values()];
  }

  async #rememberToken(token: string): Promise<void> {
    this.#tokenPatterns.push(await patternOf("github-token", token));
    if (this.#tokenPatterns.length > 20) this.#tokenPatterns.splice(0, this.#tokenPatterns.length - 20);
  }

  /** Runs the scanner in the running Container, straight through the platform's exec (no computer sync around it). */
  async #scan(
    input: Omit<LeakScanInput, "patterns">,
    extra: ReadonlyArray<CredentialPattern> = [],
  ): Promise<LeakScanAnswer | undefined> {
    const container = this.ctx.container;
    if (container === undefined || !container.running) return undefined;
    const patterns = [...this.#patterns(), ...extra];
    if (patterns.length === 0 && (input.blockedFilenames?.length ?? 0) === 0) return undefined;
    const process = await container.exec([...leakScanArgv({ ...input, patterns })], { stdout: "pipe", stderr: "pipe" });
    const output = await process.output();
    const text = new TextDecoder().decode(output.stdout);
    try {
      // SAFETY: the last line of `leakscan`'s output is its `LeakScanAnswer`; anything else is the "scan failed" below.
      return JSON.parse(text.trim().split("\n").at(-1) ?? "") as LeakScanAnswer;
    } catch {
      console.warn(
        JSON.stringify({
          t3flare: "leakscan-failed",
          workspace: this.#workspaceId() ?? null,
          stderr: new TextDecoder().decode(output.stderr),
        }),
      );
      return undefined;
    }
  }

  /**
   * The sync guard (review F3; ADR-0051, SPI-1461): while a CLI process lives, the files changed since the last scan
   * are scanned in the Container before computer pulls them. A file with a credential or a blocked CLI auth filename is
   * moved out of the synced tree, every CLI process is killed, and the key is flagged for rotation.
   */
  async #scanBeforePull(): Promise<void> {
    // While a CLI process lives, and once more after the last one ended (what it wrote last).
    if (this.#processes.size === 0 && !this.#cliSinceScan) return;
    this.#cliSinceScan = this.#processes.size > 0;
    const started = Date.now();
    const answer = await this.#scan({
      roots: ["/workspace"],
      since: this.#lastScan === 0 ? 0 : this.#lastScan - 2000,
      quarantine: QUARANTINE,
      skip: SCAN_SKIP,
      blockedFilenames: CLI_AUTH_BLOCKED_FILENAMES,
    }).catch(() => undefined);
    if (answer === undefined) return;
    this.#lastScan = started;
    // A file whose read failed part way: its hits so far are in `hits`; the rest of it went unscanned.
    if (answer.errors !== undefined)
      console.warn(JSON.stringify({ t3flare: "leakscan-read-errors", errors: answer.errors }));
    if (answer.hits.length > 0) await this.#onLeak(answer.hits);
  }

  /** The scanner as a script suffix, its answer left in a unique file on the Container's disk (`#readScanResult`). */
  #scanSuffix(): { readonly script: string; readonly started: number; readonly resultPath: string } | undefined {
    const patterns = this.#patterns();
    if (patterns.length === 0 && CLI_AUTH_BLOCKED_FILENAMES.length === 0) return undefined;
    const started = Date.now();
    const resultPath = `/var/lib/t3flare/last-scan-${crypto.randomUUID()}.json`;
    const argv = leakScanArgv({
      patterns,
      roots: ["/workspace"],
      since: this.#lastScan === 0 ? 0 : this.#lastScan - 2000,
      quarantine: QUARANTINE,
      skip: SCAN_SKIP,
      blockedFilenames: CLI_AUTH_BLOCKED_FILENAMES,
    });
    return {
      started,
      resultPath,
      script: `mkdir -p /var/lib/t3flare && ${argv[0]} -e "$(printf %s '${encodeBase64Utf8(argv[2]!)}' | base64 -d)" "$(printf %s '${encodeBase64Utf8(argv[3]!)}' | base64 -d)" > ${resultPath} 2>/dev/null`,
    };
  }

  async #readScanResult(
    scan: { readonly started: number; readonly resultPath: string },
    readOutput?: (path: string) => Promise<ArrayBuffer | Uint8Array | undefined>,
  ): Promise<void> {
    let raw: ArrayBuffer | Uint8Array | undefined;
    if (readOutput !== undefined) {
      raw = await readOutput(scan.resultPath).catch(() => undefined);
    } else {
      const container = this.ctx.container;
      if (container === undefined || !container.running) return;
      const process = await container
        .exec(["sh", "-c", 'cat "$1" 2>/dev/null; rm -f "$1"', "_", scan.resultPath], {
          stdout: "pipe",
          stderr: "ignore",
        })
        .catch(() => undefined);
      if (process === undefined) return;
      raw = (await process.output()).stdout;
    }
    if (raw === undefined) return;
    try {
      // SAFETY: `resultPath` is the `leakscan` command's answer, which writes a `LeakScanAnswer`; one without a
      // `hits` array is the same "no answer" as unparsable output.
      const answer = JSON.parse(new TextDecoder().decode(raw)) as Partial<LeakScanAnswer> | null;
      if (!Array.isArray(answer?.hits)) return;
      this.#lastScan = Math.max(this.#lastScan, scan.started);
      if (answer.errors !== undefined)
        console.warn(JSON.stringify({ t3flare: "leakscan-read-errors", errors: answer.errors }));
      if (answer.hits.length > 0) await this.#onLeak(answer.hits);
    } catch {
      // No answer: the command's scan did not run; leave `#lastScan` unadvanced.
    }
  }

  async #onLeak(hits: LeakScanAnswer["hits"]): Promise<void> {
    console.error(
      JSON.stringify({
        t3flare: "credential-in-workspace",
        workspace: this.#workspaceId() ?? null,
        hits: hits.map((hit) => ({ name: hit.name, path: hit.path, quarantined: hit.quarantined ?? null })),
      }),
    );
    // Every process is signalled at once, before the flag is written, and the flag does not wait for them: a kill that
    // hangs neither holds back the others nor the flag, and a flag that failed its write leaves none running.
    const signalled = Promise.allSettled([...this.#processes.keys()].map((key) => this.#processes.signal(key)));
    try {
      this.ctx.storage.kv.put(LEAK_FLAG_KEY, leakFlag(hits, Date.now()));
    } finally {
      await signalled;
    }
  }

  /**
   * The leak check (plan §4.7, acceptance): the Workspace's own files searched for each credential's value (the DO side),
   * and the Container's files, process environments and command lines scanned by hash (nothing sent in). Names and paths
   * only, never a value. `credentials`: more to look for, by name (the Model endpoints' keys, SPI-1167: the admin route
   * gives them from the Environment); used for this check only, never kept.
   */
  async leakCheck(
    input: {
      readonly credentials?: ReadonlyArray<{ readonly name: string; readonly value: string }>;
      /** Credentials given as their hashes only (a sign-in's tokens, SPI-1171): scanned for in the Container. */
      readonly patterns?: ReadonlyArray<CredentialPattern>;
    } = {},
  ): Promise<{
    readonly do: ReadonlyArray<{ readonly name: string; readonly path: string }>;
    readonly container: LeakScanAnswer | null;
    readonly flagged: unknown;
    /** Credentials left out of the Container's scan (too short to hash-scan), or of every search, by name only. */
    readonly notScanned: ReadonlyArray<{ readonly name: string; readonly where: "container" | "everywhere" }>;
    /** Credentials looked for in the Container only, not in the DO's files (a sign-in's tokens, given as hashes). */
    readonly containerOnly: ReadonlyArray<string>;
  }> {
    this.#alive();
    await this.#ready();
    const values: Array<readonly [string, string]> = [];
    const {
      values: endpointValues,
      patterns: extra,
      skipped,
      containerOnly,
    } = await leakTargets(input.credentials ?? [], input.patterns ?? []);
    values.push(...endpointValues);
    const found: Array<{ name: string; path: string }> = [];
    for (const [credential, value] of values) {
      // computer's own grep over the DO's files, every match a page at a time: only the paths are kept (the matched text
      // would hold the value).
      for (const path of await grepPaths(this.#workspace.fs, value, WORKSPACE_ROOT))
        found.push({ name: credential, path });
    }
    const container =
      (await this.#scan(
        {
          roots: ["/workspace", "/root", "/tmp", "/var/lib/t3flare", "/var/lib/computerd"],
          since: 0,
          procs: true,
          skip: [],
        },
        extra,
      ).catch(() => undefined)) ?? null;
    return {
      do: found,
      container,
      flagged: this.ctx.storage.kv.get(LEAK_FLAG_KEY) ?? null,
      notScanned: skipped,
      containerOnly,
    };
  }

  /** bubblewrap in the running Container (Codex's Linux sandbox needs user namespaces): once per Container start. */
  #sandboxWorks(): Promise<boolean> {
    if (this.#sandbox !== undefined) return this.#sandbox;
    let promise: Promise<boolean> | undefined;
    promise = (async () => {
      const container = this.ctx.container;
      if (container === undefined || !container.running) return false;
      const outcome = await runBoundedExit(
        () =>
          container.exec(["bwrap", "--unshare-all", "--ro-bind", "/", "/", "true"], {
            stdout: "ignore",
            stderr: "ignore",
          }),
        SANDBOX_PROBE_TIMEOUT_MS,
      );
      if (outcome.ended === "timedOut") {
        if (this.#sandbox === promise) this.#sandbox = undefined;
        console.log(
          JSON.stringify({
            t3flare: "sandbox-probe",
            workspace: this.#workspaceId() ?? null,
            works: false,
            timedOut: true,
            timeoutMs: SANDBOX_PROBE_TIMEOUT_MS,
          }),
        );
        return false;
      }
      if (outcome.ended === "failed") return false;
      const works = outcome.exitCode === 0;
      console.log(JSON.stringify({ t3flare: "sandbox-probe", workspace: this.#workspaceId() ?? null, works }));
      return works;
    })();
    this.#sandbox = promise;
    return promise;
  }

  /** The running Container's runtime id (`spawnRuntime`): computer's stored one, else the last connect's. */
  #currentRuntime(): Promise<string | undefined> {
    return spawnRuntime(() => this.ctx.storage.get(COMPUTER_RUNTIME_KEY), this.#runtime);
  }

  /**
   * Aligns `fetchCursor` immediately after a cold-boot push into a fresh in-memory `computerd` so the first pull
   * never re-streams/gzips the just-pushed workspace or overwrites newer DO writes with the stale cold-boot copy.
   * Falls back to a real pull whenever the connection is not a clean fresh launch or anything may have written
   * under `/workspace` (`ContainerSetup`, a terminal/CLI spawn, `exec`, or `rpc.shell`). `GlobalMise` runs in `/`
   * and never touches `/workspace`, so overlapping `GlobalMise` preserves the fast path.
   */
  async #alignFetchCursorAfterColdPush(): Promise<void> {
    if (fetchedThrough(this.ctx.storage.sql, CONTAINER_BACKEND) > 0) return;
    if (!this.#workspaceTouchedOnContainer) {
      const remoteRev = await this.#container.cleanFreshRemoteRev();
      if (!this.#workspaceTouchedOnContainer && remoteRev !== undefined && remoteRev > 0) {
        advanceFetchCursor(
          this.ctx.storage.sql,
          (closure) => this.ctx.storage.transactionSync(closure),
          CONTAINER_BACKEND,
          remoteRev,
        );
        return;
      }
    }
    await this.#syncEntries("pull");
  }

  /** Pushes pending DO files, aligns `fetchCursor` on cold boot, and records the synced Container runtime. */
  async #pushAndAlignForSpawn(): Promise<string | undefined> {
    await this.#syncEntries("push");
    await this.#alignFetchCursorAfterColdPush();
    const runtime = await this.#currentRuntime();
    if (runtime !== undefined) this.#syncedRuntime = runtime;
    return runtime;
  }

  /** Ensures `/workspace/.t3flare/skills` is bind-mounted read-only and submodule dirs exist once per Container runtime. */
  async #ensureSkillsLocked(runtime?: string, patterns?: ReadonlyArray<string>): Promise<void> {
    const container = this.ctx.container;
    if (container === undefined || !container.running) return;
    const key = runtime ?? (await this.#currentRuntime());
    if (key !== undefined && this.#skillsLockedRuntime === key) return;
    const lockScript = containerScript(patterns ?? (await this.#containerPatterns()), ":");
    const outcome = await runBoundedExit(
      () => container.exec(["sh", "-c", lockScript], { stdout: "ignore", stderr: "ignore" }),
      SKILLS_LOCK_TIMEOUT_MS,
    );
    if (outcome.ended === "timedOut") {
      console.warn(
        JSON.stringify({
          t3flare: "skills-lock",
          workspace: this.#workspaceId() ?? null,
          timedOut: true,
          timeoutMs: SKILLS_LOCK_TIMEOUT_MS,
        }),
      );
      throw new Error(`the Container's skills lock timed out after ${SKILLS_LOCK_TIMEOUT_MS} ms`);
    }
    if (outcome.ended === "failed") {
      if (outcome.phase === "start") throw outcome.error;
      return;
    }
    if (outcome.exitCode === 0 && key !== undefined) this.#skillsLockedRuntime = key;
  }

  /**
   * Guarantees a running Container has completed its initial push (and any pending DO writes) before spawning a
   * Terminal or CLI process. Never swallows errors: a failed push refuses a CLI spawn rather than launching onto an
   * empty or half-pushed `/workspace`.
   */
  async #ensureSyncedForSpawn(): Promise<string | undefined> {
    await this.#ready();
    const runtime = await this.#currentRuntime();
    const sql = this.ctx.storage.sql;
    const needsPush =
      runtime === undefined ||
      this.#syncedRuntime !== runtime ||
      pushedThrough(sql, CONTAINER_BACKEND) < currentRevision(sql);
    if (!needsPush) return runtime;
    this.#running++;
    this.#activeContainerConnects++;
    try {
      return await this.#pushAndAlignForSpawn();
    } finally {
      this.#activeContainerConnects--;
      this.#running--;
    }
  }

  /**
   * Pre-spawn gate for user and agent Terminals: ensures initial sync completes before `ContainerSetup` runs
   * (refusing spawn via `InitialSyncRefused` if initial sync fails), logs incremental push failures on an already-
   * synced Container, and always completes steps and the skills read-only lock before spawning.
   */
  async #beforeTerminalSpawn(): Promise<void> {
    let runtime: string | undefined;
    if (this.containerRunning()) {
      const beforeRuntime = await this.#currentRuntime();
      const initialPending = beforeRuntime === undefined || this.#syncedRuntime !== beforeRuntime;
      try {
        runtime = await this.#ensureSyncedForSpawn();
      } catch (error) {
        if (initialPending) {
          throw new InitialSyncRefused(
            `the Workspace's files could not be synced to the Container: ${describeFailure(error)}`,
          );
        }
        console.warn(JSON.stringify({ t3flare: "terminal-push-before-spawn-failed", error: String(error) }));
        runtime = beforeRuntime;
      }
    }
    await Promise.all([this.#ensureSteps(), this.#ensureSkillsLocked(runtime)]);
  }

  /**
   * Starts the Container for a terminal or a CLI process without the dummy `exec("true")` round-trip:
   * connects & pushes files once, aligns `fetchCursor` past the pushed revs, then runs steps, skills lock, and
   * (for CLI processes) the bwrap sandbox probe in parallel.
   */
  async #startContainerFor(what: "terminal" | "process"): Promise<void> {
    this.#alive();
    await this.#restartForSubmodules().catch(() => undefined);
    this.#running++;
    this.#activeContainerConnects++;
    try {
      await this.#ready();
      const patterns = await this.#containerPatterns();
      const runtime = await this.#pushAndAlignForSpawn();
      const tasks: Array<Promise<unknown>> = [this.#ensureSteps(), this.#ensureSkillsLocked(runtime, patterns)];
      if (what === "process") tasks.push(this.#sandboxWorks());
      await Promise.all(tasks);
    } catch (error) {
      // The budget's own reason, whole, out of computer's connect-retry wrapping (`startRefusal`).
      const reason = startRefusal(error);
      throw new Error(reason === undefined ? String(error) : `the Container cannot start: ${reason}`);
    } finally {
      this.#activeContainerConnects--;
      this.#running--;
      this.#lastCommandAt = this.now();
      const now = await this.#noteUse();
      await this.#scheduleAlarm(now);
    }
  }

  /**
   * The ignore patterns the Container needs (`containerOnly.ts`): the static ones, and the submodules the repo's
   * `.gitmodules` names, or, while a worktree is being made, its project's (`SUBMODULE_HINT_KEY`).
   */
  async #containerPatterns(): Promise<ReadonlyArray<string>> {
    let gitmodules = "";
    try {
      await this.#ready();
      gitmodules = await this.#workspace.fs.readFile(`${REPO_ROOT}/.gitmodules`, "utf8");
    } catch {
      // No `.gitmodules`: no submodules.
    }
    const hint = this.ctx.storage.kv.get<ReadonlyArray<string>>(SUBMODULE_HINT_KEY) ?? [];
    return containerPatterns(CONTAINER_IGNORE, [...new Set([...hint, ...submodulePaths(gitmodules)])]);
  }

  /**
   * Before a command that may write (an action, the agent's, a terminal's start): a running Container started without
   * the patterns the repo's submodules need (a clone or a checkout that brought a `.gitmodules`) is stopped, so a
   * `git submodule update` never pulls a submodule into the DO's files; the command starts it again with them. Passive
   * reads go on in the running Container.
   */
  async #restartForSubmodules(): Promise<void> {
    // Never under a running command or an open terminal: the restart waits for the next quiet command.
    if (!this.containerRunning() || this.#running > 0 || this.#terminals.size > 0 || this.#agentHost.size > 0) return;
    const needed = await this.#containerPatterns();
    if (needed.every((pattern) => this.#container.patterns.includes(pattern))) return;
    console.log(
      JSON.stringify({
        t3flare: "container-restart-for-submodules",
        workspace: this.#workspaceId() ?? null,
        patterns: needed,
      }),
    );
    await this.stopContainer();
  }

  /** One sync with the Container backend to completion (review F9: never the default backend). */
  async #syncEntries(direction: "pull" | "push"): Promise<number> {
    return this.#compactor.trackSync(async () => {
      let entries = 0;
      for await (const progress of direction === "pull"
        ? this.#workspace.pull(CONTAINER_BACKEND)
        : this.#workspace.push(CONTAINER_BACKEND)) {
        entries += progress.entries;
      }
      return entries;
    });
  }

  /**
   * Part 2's kill script on terminal markers, run straight on the Container (never starting it), and its answer;
   * undefined when the Container is not running or the script gave none.
   */
  async #killMarkers(markers: ReadonlyArray<string>): Promise<KillAnswer | undefined> {
    // No answer: the script failed. Only an agent's stop (`TerminalHost.kill`) reads the answer; it reports that.
    return killTerminalMarkers(this.ctx.container, markers, this.#abortGraceMs(), (event) => {
      console.log(JSON.stringify(event));
    });
  }

  /** One of `ComputerExecutionEnv`'s file operations (the Session's tools), answered as plain data. */
  async fileOperation(request: EnvRequest): Promise<EnvResponse<HostOperation>> {
    this.#alive();
    await this.#ready();
    return this.#compactor.trackFsWrite(async () => {
      this.#hostReady ??= this.#host.prepare(WORKSPACE_ROOT, Date.now());
      await this.#hostReady;
      return this.#host.handle(request);
    });
  }

  /**
   * computer's `ready()`, after the pre-#362 Environment skills mount's VFS entries are swept and what the Workspace
   * had at the mount before it existed is moved aside (computer clears a mount's root when it first indexes it;
   * SPI-1148).
   */
  async #ready(): Promise<void> {
    await this.#sweepLegacySkillsMount();
    this.#priorChecked ??= keepPriorSkills({
      fs: this.#workspace.fs,
      mount: SKILLS_MOUNT_ROOT,
      indexed: () => this.#mountIndexed(),
      warn: (message) => console.warn(JSON.stringify({ t3flare: "skills-prior-moved", message })),
    }).then(
      () => undefined,
      (cause: unknown) => {
        // Checked again by the next call: nothing is indexed over files that could not be moved.
        this.#priorChecked = undefined;
        throw cause;
      },
    );
    await this.#priorChecked;
    await this.#compactor.trackFsWrite(() => this.#workspace.ready());
    // Once a wake, before any command can read one; the alarm sweeps again while the Container runs.
    this.#secretsSwept ??= this.#sweepSecretFiles();
    await this.#secretsSwept;
  }

  /**
   * Sweeps what the pre-#362 mount left (SPI-1148's `/workspace/.agents/skills`, a root no Workspace defines since
   * #362): its `_vfs_mounts` row and the files under it, so the flat mount's skills stop being synced to Containers
   * and read up-walk — the leak #362 closes. Nothing real sits there: a Workspace's repo is at `/workspace/repo`, and
   * what the Workspace itself had there was moved aside long before (keepPriorSkills). Persists `"pending"` before
   * deleting `_vfs_mounts` and only marks `"done"` after `fs.rm` succeeds, so a failed `fs.rm` (e.g. transient EROFS
   * on a warm isolate) or an isolate crash still retries `fs.rm` on the next call.
   */
  async #sweepLegacySkillsMount(): Promise<void> {
    this.#legacySkillsSwept ??= sweepLegacySkillsMount({
      state: () => this.ctx.storage.kv.get<LegacySkillsSweepState>(LEGACY_SKILLS_SWEPT_KEY),
      setState: (state) => this.ctx.storage.kv.put(LEGACY_SKILLS_SWEPT_KEY, state),
      mounted: () => {
        try {
          return (
            this.ctx.storage.sql.exec("SELECT 1 FROM _vfs_mounts WHERE root = ?", LEGACY_SKILLS_MOUNT).toArray()
              .length > 0
          );
        } catch {
          // A computer with no such table predates mounts entirely: nothing to sweep.
          return false;
        }
      },
      deleteMount: () => {
        this.ctx.storage.sql.exec("DELETE FROM _vfs_mounts WHERE root = ?", LEGACY_SKILLS_MOUNT);
      },
      removeFiles: () =>
        this.#compactor.trackFsWrite(() =>
          this.#workspace.fs.rm(LEGACY_SKILLS_MOUNT, { recursive: true, force: true }),
        ),
      warn: () =>
        console.warn(JSON.stringify({ t3flare: "skills-legacy-mount-swept", workspace: this.#workspaceId() ?? null })),
    }).then(
      () => undefined,
      (cause: unknown) => {
        // Swept again by the next call: a removal this isolate refused, not one never to retry.
        this.#legacySkillsSwept = undefined;
        throw cause;
      },
    );
    await this.#legacySkillsSwept;
  }

  /** Whether computer has indexed the skills' mount (its own table); a table it cannot read counts as indexed. */
  #mountIndexed(): boolean {
    try {
      return (
        this.ctx.storage.sql.exec("SELECT 1 FROM _vfs_mounts WHERE root = ?", SKILLS_MOUNT_ROOT).toArray().length > 0
      );
    } catch {
      return true;
    }
  }

  /**
   * The Skills of a thread in `cwd` (inside the Workspace), found in its own files (SPI-1147): never the Container. The
   * Environment skill set this Workspace holds comes first and beats a Repo skill of the same name (SPI-1148): the
   * model's listing. `repoOnly` leaves it out: the Environment merges its own rows, current at once, for the composer and
   * expansion (plan §4.4). With `agent`, a CLI agent's: its own roots, and no Environment skills (SPI-1151; those reach a
   * CLI with SPI-1153).
   */
  async skills(cwd: string, agent?: CliAgent, options?: { readonly repoOnly?: boolean }): Promise<SkillDiscovery> {
    this.#alive();
    await this.#ready();
    cliAgentArgument(agent);
    const environment = agent === undefined && options?.repoOnly !== true ? this.#skillSet.listing() : [];
    // How far it reads: the settings the last Container start kept (SPI-1365), the defaults before one.
    return workspaceSkills(this.#host.readEnv(cwd), REPO_ROOT, environment, this.#keptSettings(), agent);
  }

  /**
   * Takes the Environment skill set when `hash` (the Environment's, carried by a turn) differs from the one held, and
   * serves it read-only at `SKILLS_MOUNT_ROOT`, one directory per agent (#362; SPI-1148, ADR-0033, plan §4.1-§4.2). A
   * set this Workspace refused is not read again until the hash moves. A set that is no set, or cannot be mounted, is
   * refused, reported to the Environment, and the Workspace keeps the one it held (else the empty set). Then, outside
   * `blockConcurrencyWhile` (inside it, the command's own calls to this object would wait for it), a running
   * Container's copy is waited for; a stopped one is never started. Never throws for the set's sake.
   */
  async takeEnvironmentSkills(hash: string): Promise<TakeAnswer> {
    this.#alive();
    await this.#ready();
    const workspace = this.#workspaceId() ?? this.ctx.id.toString();
    const environment = environmentStub(this.env.ENVIRONMENT);
    const warn = (line: string) => console.warn(line);
    return takeSkillSet(
      {
        workspace,
        store: this.#skillSet,
        read: () => environment.environmentSkillSet({ workspace }),
        mount: (set) =>
          this.#compactor.trackFsWrite(() =>
            this.ctx.blockConcurrencyWhile(() =>
              mountWithFallback(this.#skillSet, () => this.#workspace.remount(), set, warn),
            ),
          ),
        report: (refused, message) => environment.skillSetRefused({ workspace, hash: refused, message }),
        awaitContainer: async (expectation) => {
          const answer = await awaitContainerCopy(
            {
              running: () => this.containerRunning(),
              exec: (command) => this.exec(command),
              warn,
              waitMs: SKILLS_WAIT_SECONDS * 1000,
            },
            expectation,
          );
          if (typeof answer === "object" && answer.lockFailed !== undefined)
            await this.#logLockFailure(answer.lockFailed);
          return answer;
        },
        warn,
      },
      hash,
    );
  }

  /** The Container lock's failure, logged once per launch (plan §4.3, A5). */
  async #logLockFailure(reason: string): Promise<void> {
    const launch = (await this.ctx.storage.get<number>(STARTED_AT_KEY)) ?? 0;
    if (this.#lockFailureLogged === launch) return;
    this.#lockFailureLogged = launch;
    console.warn(JSON.stringify({ t3flare: "skills-lock-failed", workspace: this.#workspaceId() ?? null, reason }));
  }

  /** The Prompt templates of a thread in `cwd`: its `.pi/prompts` (SPI-1147); with `agent`, that CLI's repo commands (SPI-1151). */
  async prompts(cwd: string, agent?: CliAgent): Promise<ReadonlyArray<PromptTemplate>> {
    this.#alive();
    await this.#ready();
    cliAgentArgument(agent);
    return workspacePrompts(this.#host.readEnv(cwd), agent);
  }

  /** No nested instruction files (the Session reads AGENTS.md itself). */
  instructions(_directory: string): Promise<ReadonlyArray<never>> {
    return Promise.resolve([]);
  }

  /** The platform's Container API with the budget's lease taken before every start (step 2a cost guardrails). */
  #budgeted(api: IWorkspaceContainerAPI): FastContainerHost {
    // `budget`: the Environment settings' Container budget, carried by a fresh start only; adopting a running Container
    // renews the lease it holds, so a kept launch's budget never overwrites a newer one (ADR-0032).
    const lease = async (budget: number | undefined) => {
      let answer = await this.#budget().acquire(this.ctx.id.toString(), budget);
      if (!answer.ok && (await this.#reclaimFrom(answer.running, answer.max ?? answer.running.length)))
        answer = await this.#budget().acquire(this.ctx.id.toString(), budget);
      if (!answer.ok) throw new Error(`t3flare: the Container cannot start: ${answer.reason}`);
      const now = this.now();
      this.#leaseUntil = answer.until;
      this.#leaseRenewedAt = now;
      const startedAt = await this.ctx.storage.get<number>(STARTED_AT_KEY);
      await this.ctx.storage.put({
        [LEASED_KEY]: true,
        [LAST_USE_KEY]: now,
        ...(startedAt === undefined ? { [STARTED_AT_KEY]: now } : {}),
      });
      this.#lastUse = now;
      this.#lastUsePersistedAt = now;
      await this.#scheduleAlarm(now);
    };
    // Each start, lease and all, goes through the gate: refused once the Workspace is closed, waited out by the close.
    // Every start that may make a Container (SPI-1333) starts from its Base snapshot when it has one, and returns a
    // non-blocking `snapshotWatch` so `FastContainerBackend` races `monitor()` against direct WebSocket polling instead
    // of sleeping 1 s before probing.
    const gatedFast =
      (op: (spec: ContainerLaunchSpec) => Promise<ContainerRuntimeInfo>) =>
      (spec: ContainerLaunchSpec): Promise<FastStartResult> =>
        this.#gate.start(async () => {
          const fresh = !this.containerRunning();
          // SPI-1448: no Owner preview input made on an earlier Container holds the new one.
          if (fresh) this.#ownerPreviewInput.containerStarted();
          const launch = await this.#launch();
          const budget = fresh ? launch.budget : undefined;
          // When Container budget is off (0, the default) and no `T3FLARE_MAX_CONTAINERS` override is active,
          // `ContainerBudget.acquire` always succeeds (`budget.ts`), so overlap the lease & storage writes with
          // Container VM boot while still tracking the deferred lease inside `this.#gate` (so `closeContainer()`
          // and `destroy()` always wait for it) and destroying the Container if the deferred lease ever rejects.
          const maxOverrideNum = Number(this.env.T3FLARE_MAX_CONTAINERS);
          const hasBudgetOverride = Number.isInteger(maxOverrideNum) && maxOverrideNum > 0;
          const deferLease = fresh && budget === 0 && !hasBudgetOverride;
          let postStart: Promise<void> | undefined;
          if (deferLease) {
            postStart = this.#gate.start(async () => {
              try {
                await lease(budget);
              } catch (error) {
                await this.ctx.container?.destroy().catch(() => undefined);
                throw error;
              }
            });
            postStart.catch(() => undefined);
          } else {
            await lease(budget);
          }
          // The wait is the kept copy's, as every start's is (`#takeSettings`): a start learns a new wait only by keeping it.
          const kept = this.#keptSettings();
          const from = fresh
            ? launch.from
            : launchFrom(await this.#planBase(kept, SETTINGS_READ_MS, { mayAsk: false }));
          const snapshotId = baseIdOf(from);
          // Test stages only: a bogus id in the real one's place (`faultBaseSnapshot`).
          const platformId = snapshotId === undefined ? undefined : (this.#takeBaseFault() ?? snapshotId);
          const info = await op(startSpec(spec, launch.instance, platformId));

          let snapshotWatch: SnapshotWatch | undefined;
          if (snapshotId !== undefined && info.outcome !== "adopted") {
            snapshotWatch = {
              snapshotId,
              monitor: () => this.ctx.container?.monitor() ?? Promise.resolve(),
              destroy: async () => await this.ctx.container?.destroy(),
              refused: (id, message, late) => this.#baseRefused(id, message, late),
              restored: (id) => {
                // A Container started from the Base snapshot (SPI-1359): the platform's 30 days for it start again.
                this.ctx.waitUntil(this.#reportToBuilder({ kind: "restored", id }));
                if (!fresh && from !== undefined) {
                  this.#recordFrom(from);
                  console.log(
                    JSON.stringify({
                      t3flare: "container-base-replanned",
                      workspace: this.#workspaceId() ?? null,
                      outcome: info.outcome,
                      from,
                    }),
                  );
                }
              },
              startFromImage: () => this.#gate.start(() => op(startSpec(spec, launch.instance, undefined))),
            };
          } else if (!fresh && info.outcome !== "adopted" && from !== undefined) {
            this.#recordFrom(from);
            console.log(
              JSON.stringify({
                t3flare: "container-base-replanned",
                workspace: this.#workspaceId() ?? null,
                outcome: info.outcome,
                from,
              }),
            );
          }
          return {
            info,
            ...(postStart === undefined ? {} : { postStart }),
            ...(snapshotWatch === undefined ? {} : { snapshotWatch }),
          };
        });
    const startFast = gatedFast((spec) => api.start(spec));
    const restartFast = gatedFast((spec) => api.restart(spec));
    return {
      start: async (spec) => {
        const res = await startFast(spec);
        await res.postStart;
        return res.info;
      },
      restart: async (spec) => {
        const res = await restartFast(spec);
        await res.postStart;
        return res.info;
      },
      startFast,
      restartFast,
      interceptOutboundHttp: (host, workspace) => api.interceptOutboundHttp(host, workspace),
      interceptAllOutboundHttp: (workspace, token) => api.interceptAllOutboundHttp(workspace, token),
      fetchPort: (port, input, init) => api.fetchPort(port, input, init),
      port: (port) => api.port(port),
      setInactivityTimeout: (ms) => api.setInactivityTimeout(ms),
      status: () => api.status(),
      exitInfo: () => api.exitInfo(),
    };
  }

  /**
   * The budget is full: asks idle holders to stop by ADR-0032 §7's reclaim rule (`reclaim.ts`); answers whether enough
   * did for this start to fit.
   */
  async #reclaimFrom(holders: ReadonlyArray<string>, max: number): Promise<boolean> {
    // A holder is a Workspace DO's id (`#budgeted`).
    const stub = (holder: string) => this.env.WORKSPACES.get(this.env.WORKSPACES.idFromString(holder));
    const failed = (holder: string) => (error: unknown) => {
      console.warn(JSON.stringify({ t3flare: "container-reclaim-failed", from: holder, error: String(error) }));
      return false;
    };
    const { released, enough } = await reclaimFor({
      self: this.ctx.id.toString(),
      running: holders,
      max,
      idle: (holder) => stub(holder).reclaimable().catch(failed(holder)),
      release: (holder) =>
        stub(holder)
          .releaseIfIdle()
          .then((answer) => answer.released)
          .catch(failed(holder)),
    });
    for (const holder of released)
      console.log(JSON.stringify({ t3flare: "container-reclaimed", from: holder, for: this.#workspaceId() ?? null }));
    return enough;
  }

  #budget() {
    return this.env.CONTAINER_BUDGET.get(this.env.CONTAINER_BUDGET.idFromName(BUDGET_NAME));
  }

  /** Maximum age for reusing settings/Base pick handed off from `#waitForBase()` to `#launch()` in one connect (guards against stale settings). */
  static readonly #PREPARED_START_MAX_AGE_MS = 5_000;
  /** Single-use handoff of fresh settings + Base pick from `#waitForBase()` to `#launch()`, avoiding duplicate RPCs. */
  #preparedStart:
    | {
        readonly taken: TakenEnvironment & { readonly readMs: number };
        readonly pick: BasePick;
        readonly at: number;
      }
    | undefined;
  /** Reference counts of in-flight active vs passive Container connects so concurrent execs never corrupt `GlobalMise` pre-start. */
  #activeContainerConnects = 0;
  #passiveContainerConnects = 0;

  /**
   * What this start launches with (ADR-0032). A running Container keeps what it started with: computer's start adopts it
   * only with the same `instance`, and relaunches it otherwise, so a settings change never resizes or restarts it. A
   * stopped one takes the Environment's settings now, waiting at most the settings read wait, else the copy kept.
   */
  async #launch(): Promise<ContainerLaunch> {
    const kv = this.ctx.storage.kv;
    const running = kv.get<ContainerLaunch>(LAUNCH_KEY);
    // Before the first recorded launch, a running Container started with the default (today's custom size).
    if (this.containerRunning())
      return running ?? launchOf({ settings: resolveEnvironment(EMPTY_ENVIRONMENT), source: "default" });
    const prepared = this.#preparedStart;
    this.#preparedStart = undefined;
    const freshPrepared =
      prepared !== undefined && Date.now() - prepared.at < WorkspaceDO.#PREPARED_START_MAX_AGE_MS
        ? prepared
        : undefined;
    const taken = freshPrepared?.taken ?? (await this.#takeSettings());
    // What it starts from (SPI-1333): a wait was done before computer's connect (`#waitForBase`), so one left here starts
    // from the image; a key with no Base snapshot is reported to the Builder, which decides whether to build.
    const [pick, stepped] = await Promise.all([
      freshPrepared !== undefined ? Promise.resolve(freshPrepared.pick) : this.#planBase(taken.settings, taken.readMs),
      withContainerSteps(launchOf(taken), taken),
    ]);
    if (pick.kind === "image" && pick.missing === true) this.ctx.waitUntil(this.#reportToBuilder({ kind: "missing" }));
    const launch: ContainerLaunch = { ...stepped, from: launchFrom(pick) };
    kv.put(LAUNCH_KEY, launch);
    this.#cachedIdleMs = launch.idleMs;
    console.log(
      JSON.stringify({
        t3flare: "container-launch",
        workspace: this.#workspaceId() ?? null,
        source: taken.source,
        revision: launch.revision,
        size: launch.size,
        idleMs: launch.idleMs,
        budget: launch.budget,
        from: launch.from,
        globalMise:
          launch.globalMise === undefined ? null : { bytes: launch.globalMise.bytes, sha256: launch.globalMise.sha256 },
        containerSetup:
          launch.containerSetup === undefined
            ? null
            : { bytes: launch.containerSetup.bytes, sha256: launch.containerSetup.sha256 },
      }),
    );
    return launch;
  }

  /**
   * The Environment settings for a start: the Environment's, waited for at most the settings read wait, else the copy
   * kept; and that wait, which bounds the start's reads of the Builder too. The wait is the kept copy's (SPI-1314), so a
   * change applies from the start after the one that took it.
   */
  async #takeSettings(): Promise<TakenEnvironment & { readonly readMs: number }> {
    const kv = this.ctx.storage.kv;
    const readMs = SETTINGS_READ_MS;
    const taken = await takeEnvironment({
      read: () => environmentStub(this.env.ENVIRONMENT).environmentSettings(),
      kept: () => kv.get<ResolvedEnvironment>(ENVIRONMENT_KEY),
      keep: (settings) => kv.put(ENVIRONMENT_KEY, settings),
      waitMs: readMs,
    });
    return { ...taken, readMs };
  }

  /** How long a kill's TERM is given before KILL (SPI-1364), in ms: the one stop grace (`STOP_GRACE_SECONDS`, SPI-1387). */
  #abortGraceMs(): number {
    return STOP_GRACE_SECONDS * 1000;
  }

  /**
   * The command time limit (`commandMinutes`, SPI-1364): the deadline of a Container command that carries none of its
   * own, as the running Container's start took it; the off deadline when it is off (0, the default, SPI-1386).
   */
  #commandLimit(): TimedBy {
    return commandLimit(this.#keptSettings().commandMinutes);
  }

  /** The settings the running Container took (kept by its start), read against this Worker's schema; else the defaults. */
  #keptSettings(): ResolvedEnvironment {
    const kept = this.ctx.storage.kv.get<ResolvedEnvironment>(ENVIRONMENT_KEY);
    return resolveEnvironment(kept === undefined ? EMPTY_ENVIRONMENT : { revision: kept.revision, settings: kept });
  }

  /** The Builder (`BUILDERS.base`): a start reads its record and reports to it (SPI-1333). */
  #builderStub() {
    return this.env.WORKSPACES.get(this.env.WORKSPACES.idFromName(BUILDERS.base));
  }

  /** A start's report to the Builder; a failure is logged (the next start reports again). */
  async #reportToBuilder(
    input:
      | { readonly kind: "missing" }
      | { readonly kind: "refused"; readonly id: string }
      | { readonly kind: "restored"; readonly id: string },
  ): Promise<void> {
    try {
      await this.#builderStub().builderReport(input);
    } catch (error) {
      console.warn(
        JSON.stringify({
          t3flare: "builder-report-failed",
          workspace: this.#workspaceId() ?? null,
          kind: input.kind,
          error: String(error),
        }),
      );
    }
  }

  /** What a fresh start with `settings` starts from (`planBase`): the Builder's record against this Workspace image. */
  #planBase(
    settings: BaseSettings,
    boundMs: number,
    options: {
      readonly mayAsk?: boolean;
      readonly prefetchedRecord?: Promise<BaseBuildRecord>;
    } = {},
  ) {
    const stub = this.#builderStub();
    let prefetched = options.prefetchedRecord;
    return planBase(
      {
        builder: {
          record: () => {
            if (prefetched !== undefined) {
              const p = prefetched;
              prefetched = undefined;
              return p;
            }
            return stub.builderRecord();
          },
          missing: () => stub.builderReport({ kind: "missing" }),
        },
        imageDigest: workspaceImage(this.ctx.container),
        boundMs,
      },
      settings,
      options,
    );
  }

  /** The wait before computer's connect, shared by the connects that meet it; and whether one waits now (`containerStartingNote`). */
  #baseWait: Promise<void> | undefined;
  #waitingForBase = false;

  /**
   * Before computer's connect to a stopped Container (`BaseWaitBackend`): while a Base build runs and the settings say to
   * wait for it, waits at most its time limits (ADR-0047 §6). Outside the gated start: computer's connect deadline starts
   * before its start, and a close of the Workspace never waits on this. The gated start then picks again.
   */
  #waitForBase(): Promise<void> {
    if (this.containerRunning() || this.#isBuilder() || this.#isAuthRunner()) return Promise.resolve();
    this.#baseWait ??= (async () => {
      // When kept settings already configure a Base snapshot, overlap `builderRecord()` with `environmentSettings()`
      // so both DO RPCs finish in one round-trip instead of two serial hops before `container.start()`.
      const kept = this.#keptSettings();
      let prefetchedRecord: Promise<BaseBuildRecord> | undefined;
      if (
        (kept.imageSetup !== "" || kept.globalMiseConfig !== "" || (kept.cliOverrides?.length ?? 0) > 0) &&
        workspaceImage(this.ctx.container) !== undefined
      ) {
        prefetchedRecord = this.#builderStub().builderRecord();
        prefetchedRecord.catch(() => undefined);
      }
      const takenAt = Date.now();
      const taken = await this.#takeSettings();
      const { settings, readMs } = taken;
      const started = Date.now();
      let waited = false;
      // The Builder is asked (or told) once a wait; its later polls read the record only.
      let mayAsk = true;
      try {
        const pick = await waitForBase({
          plan: async () => {
            const prefetched = prefetchedRecord;
            prefetchedRecord = undefined;
            const next = await this.#planBase(settings, readMs, {
              mayAsk,
              ...(prefetched === undefined ? {} : { prefetchedRecord: prefetched }),
            });
            mayAsk = false;
            this.#waitingForBase = next.kind === "wait";
            waited ||= this.#waitingForBase;
            return next;
          },
          now: () => Date.now(),
          sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
          limitMs: waitLimitMs(settings),
          pollMs: BASE_WAIT_POLL_MS,
        });
        if (!waited) this.#preparedStart = { taken, pick, at: takenAt };
        if (waited)
          console.log(
            JSON.stringify({
              t3flare: "container-base-wait",
              workspace: this.#workspaceId() ?? null,
              ms: Date.now() - started,
              outcome: pick.kind,
              why: pick.why,
            }),
          );
      } finally {
        this.#waitingForBase = false;
      }
    })().finally(() => {
      this.#baseWait = undefined;
    });
    return this.#baseWait;
  }

  /** The running Container's launch, recorded as started from `from`. */
  #recordFrom(from: LaunchFrom): void {
    const launch = this.ctx.storage.kv.get<ContainerLaunch>(LAUNCH_KEY);
    if (launch !== undefined) {
      this.ctx.storage.kv.put(LAUNCH_KEY, { ...launch, from });
      this.#cachedIdleMs = launch.idleMs;
    }
  }

  /**
   * The platform refused the Base snapshot `id` (missing or expired; SPI-1333): the Builder marks it gone and builds
   * again. Within the watch the start went again from the image; after it, the Container was destroyed and the next
   * command starts one from the image.
   */
  #baseRefused(id: string, message: string, late: boolean): void {
    this.#recordFrom({ image: { why: `the platform refused the Base snapshot: ${message}` } });
    console.warn(
      JSON.stringify({
        t3flare: "container-base-refused",
        workspace: this.#workspaceId() ?? null,
        snapshot: id,
        late,
        message,
      }),
    );
    this.ctx.waitUntil(this.#reportToBuilder({ kind: "refused", id }));
  }

  /**
   * The Variables the last Container start took (SPI-1152): every command in the Workspace starts with them, on the
   * Container and on the Worker Shell, until the next start. Read against this Worker's rules, as the settings are.
   */
  #variables(): Readonly<Record<string, string>> {
    return fitVariableEnv(this.ctx.storage.kv.get<ContainerLaunch>(LAUNCH_KEY)?.variables);
  }

  /** `backend` with the Variables under every command it is sent (`VariablesBackend`). */
  #withVariables(backend: WorkspaceBackend): WorkspaceBackend {
    return new VariablesBackend(backend, () => this.#variables());
  }

  /** A spawn's environment with the Variables under it (`commandEnv`): Terminals and CLI processes. */
  #envWithVariables(env: Readonly<Record<string, string>> | undefined): Record<string, string> {
    return commandEnv(this.#variables(), env);
  }

  /** The clock for container idle and alarm timing; a field, not a method, so it is not part of the RPC surface. Tests swap it. */
  protected readonly now: () => number = () => Date.now();
  /** Most recent container activity timestamp in memory; avoids reading `LAST_USE_KEY` back after `#noteUse()`. */
  #lastUse: number | undefined;
  /** Timestamp of the last persisted `LAST_USE_KEY` write (`0` until persisted on this isolate). */
  #lastUsePersistedAt = 0;
  /** Cached scheduled alarm timestamp (`undefined` before first `getAlarm()`, `null` when no alarm is set). */
  #cachedAlarmAt: number | null | undefined;
  /** Memoized `idleMs` from `LAUNCH_KEY`, invalidated whenever `LAUNCH_KEY` is written or storage is wiped. */
  #cachedIdleMs: number | undefined;
  /** Lease expiry timestamp (`until`) returned by `ContainerBudget`, cleared on stop/release/eviction. */
  #leaseUntil: number | undefined;
  /** Local clock timestamp when `#leaseUntil` was acquired or renewed, cleared on stop/release/eviction. */
  #leaseRenewedAt: number | undefined;
  /** Test seam for container use/alarm scheduling and scan guard; a field, not a method, so it is not part of the RPC surface. */
  protected readonly containerActivity = {
    noteUse: () => this.#noteUse(),
    scheduleAlarm: (knownLastUse?: number) => this.#scheduleAlarm(knownLastUse),
    scanSuffix: () => this.#scanSuffix(),
    readScanResult: (
      scan: { readonly started: number; readonly resultPath: string },
      readOutput?: (path: string) => Promise<ArrayBuffer | Uint8Array | undefined>,
    ) => this.#readScanResult(scan, readOutput),
    lastScan: () => this.#lastScan,
  };

  /** The idle time the running Container started with (ADR-0032). */
  #idleMs(): number {
    if (this.#cachedIdleMs === undefined) {
      this.#cachedIdleMs =
        this.ctx.storage.kv.get<ContainerLaunch>(LAUNCH_KEY)?.idleMs ??
        launchOf({ settings: resolveEnvironment(EMPTY_ENVIRONMENT), source: "default" }).idleMs;
    }
    return this.#cachedIdleMs;
  }

  async #readLastUse(): Promise<number | undefined> {
    if (this.#lastUse !== undefined) return this.#lastUse;
    const stored = await this.ctx.storage.get<number>(LAST_USE_KEY);
    if (stored !== undefined) this.#lastUse = stored;
    return stored;
  }

  async #setAlarm(at: number): Promise<void> {
    await this.ctx.storage.setAlarm(at);
    this.#cachedAlarmAt = at;
  }

  async #deleteAlarm(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    this.#cachedAlarmAt = null;
  }

  async #scheduleAlarm(knownLastUse?: number): Promise<void> {
    const now = this.now();
    const lastUse = knownLastUse ?? (await this.#readLastUse()) ?? now;
    let at = Math.min(lastUse + this.#idleMs(), now + RENEW_EVERY_MS);
    // Open terminals: their heartbeats are checked and their hold measured at least every 30 s.
    if (this.#terminals.size > 0 || this.#agentHost.size > 0 || this.#processes.size > 0 || this.#previewHolds > 0)
      at = Math.min(at, now + 30_000);
    const current = this.#cachedAlarmAt !== undefined ? this.#cachedAlarmAt : await this.ctx.storage.getAlarm();
    this.#cachedAlarmAt = current;
    if (current === null || current > at) await this.#setAlarm(Math.max(at, now + 1000));
  }

  async #noteUse(): Promise<number> {
    const now = this.now();
    this.#lastUse = now;
    if (this.#lastUsePersistedAt === 0 || now - this.#lastUsePersistedAt >= LAST_USE_PERSIST_INTERVAL_MS) {
      const previous = this.#lastUsePersistedAt;
      this.#lastUsePersistedAt = now;
      try {
        await this.ctx.storage.put(LAST_USE_KEY, now);
      } catch (error) {
        this.#lastUsePersistedAt = previous;
        throw error;
      }
    }
    return now;
  }

  containerRunning(): boolean {
    return this.ctx.container?.running === true;
  }

  /** Runs `input.script` and waits for it. The Container backend starts the Container if it is stopped. */
  async exec(input: ExecInput): Promise<ExecResult> {
    this.#alive();
    const started = Date.now();
    const backend = input.backend === "worker-shell" ? WORKER_SHELL_BACKEND : CONTAINER_BACKEND;
    if (backend === CONTAINER_BACKEND && input.passive !== true)
      await this.#restartForSubmodules().catch(() => undefined);
    this.#running++;
    let commandStarted = false;
    try {
      await this.#ready();
      // The patterns this command's Container starts with, or started with (`containerOnly.ts`).
      // While a CLI process lives, the command's own pull (computer syncs when it ends) is guarded too (review F3): the
      // command runs in a subshell, then the scanner, before computer reads the files.
      const guard =
        backend === CONTAINER_BACKEND && input.passive !== true && this.#processes.size > 0
          ? this.#scanSuffix()
          : undefined;
      const body =
        guard === undefined
          ? input.script
          : `(\n${input.script}\n)\n__t3flare_rc=$?\n${guard.script}\nexit $__t3flare_rc`;
      // SPI-1148: every Container command starts with the Environment skills' lock (ADR-0033).
      const script = backend === CONTAINER_BACKEND ? containerScript(await this.#containerPatterns(), body) : body;
      if (input.onlyIfRunning === true && !this.containerRunning())
        return { exitCode: -1, status: "not-running", stdout: "", stderr: "", ms: Date.now() - started };
      commandStarted = true;
      const timed: TimedBy =
        input.timeoutMs === undefined ? this.#commandLimit() : { timeoutMs: input.timeoutMs, limit: input.limit };
      const trackContainerConnect = backend === CONTAINER_BACKEND;
      const isPassive = input.passive === true;
      if (trackContainerConnect) {
        this.#workspaceTouchedOnContainer = true;
        if (isPassive) this.#passiveContainerConnects++;
        else this.#activeContainerConnects++;
      }
      // Timed from the spawn, as computerd times its deadline: not the Container's start or the files' push before it.
      const { handle, ranMs } = await spawnTimed(
        () =>
          this.#workspace.runtime.exec(script, {
            backend,
            cwd: input.cwd ?? WORKSPACE_ROOT,
            encoding: "utf8",
            // A passive read is marked so the Container's backend sends it without waiting for the lay-down (ADR-0032's
            // Global mise config refinement).
            env:
              backend === CONTAINER_BACKEND
                ? commandEnvOf(COMMAND_ENV, input.env, input.passive === true)
                : { ...input.env },
            ...(input.stdin === undefined ? {} : { stdin: input.stdin }),
            timeoutMs: timed.timeoutMs,
            ...(execOutput(input.wholeOutput === true) === false ? { output: false } : {}),
          }),
        () => Date.now(),
      ).finally(() => {
        if (trackContainerConnect) {
          if (isPassive) this.#passiveContainerConnects--;
          else this.#activeContainerConnects--;
        }
      });
      if (input.runId !== undefined) this.#runCancels.started(input.runId, handle);
      let ran: Awaited<ReturnType<typeof handle.result>>;
      try {
        ran = await handle.result();
      } catch (error) {
        if (guard !== undefined) await this.#readScanResult(guard).catch(() => undefined);
        throw error;
      }
      // SPI-1430: a command computer ended at its deadline names the limit behind it.
      const result = limitNoted({ ...ran, ms: ranMs() }, timed.timeoutMs, timed.limit);
      // The sync guard's scan ran after the command whatever its answer: its result is read first, so a leak it found is
      // flagged whatever the answer does next.
      if (guard !== undefined) await this.#readScanResult(guard);
      return {
        exitCode: result.exitCode,
        status: result.status,
        stdout: result.stdout,
        stderr: result.stderr,
        ms: Date.now() - started,
      };
    } finally {
      this.#running--;
      if (commandStarted && backend === CONTAINER_BACKEND && input.passive !== true) {
        this.#lastCommandAt = this.now();
        const now = await this.#noteUse();
        await this.#scheduleAlarm(now);
      }
    }
  }

  /**
   * Kills the processes of the Session's commands `execIds` (step 2a part 2; apps/sandbox-image/src/kill.ts): those whose
   * environment carries one of the ids, by process group where the whole group is theirs. Nothing to do, and the
   * Container never started, when it is not running, even when it stops during the kill (`containerKill.ts`): a stopped
   * Container has no processes.
   */
  async killExecs(
    execIds: ReadonlyArray<string>,
  ): Promise<{ readonly running: boolean; readonly signalled: number; readonly survivors: number }> {
    // A command not sent yet (its Container still starting) is never sent now.
    this.#stoppedExecs.stopped(execIds);
    const result = await killInRunningContainer(this.ctx.container, execIds, this.#abortGraceMs());
    if (result === undefined) return { running: false, signalled: 0, survivors: 0 };
    const answer = killAnswer(result.stdout);
    if (answer === undefined)
      throw new Error(`t3flare: the kill script failed (exit ${result.exitCode}): ${result.stderr}`);
    return { running: true, signalled: answer.signalled, survivors: answer.survivors };
  }

  /** Reads a text file from the Workspace's own files (never the Container). Paths inside the Workspace. */
  async readText(path: string): Promise<string | null> {
    this.#alive();
    await this.#ready();
    try {
      return await this.#workspace.fs.readFile(path, "utf8");
    } catch {
      return null;
    }
  }

  /**
   * Sweeps stale `${HARNESS_ROOT}/tmp` files (older than `TEMP_FILES_HOURS`) and reader links without creating
   * directories, so idle or already-compacted Workspaces never bump `vfs_meta.rev`.
   */
  async #sweepTempFiles(): Promise<void> {
    if (this.#isDestroyed() || this.#isBuilder() || this.#isAuthRunner()) return;
    await this.#host.sweepStale(Date.now());
  }

  /** Runs VFS compaction now (called by Sweep on tombstoned Workspaces, reclaiming dead blobs and tombstones). */
  async compact(options?: { readonly force?: boolean }): Promise<VfsCompactResult> {
    this.#alive();
    if (this.#isBuilder() || this.#isAuthRunner()) {
      throw new Error("t3flare: compact is only for Workspaces");
    }
    await this.#ready();
    return this.#compactor.compactNow(options);
  }

  /** Writes a text file into the Workspace's own files, as the agent's file tools do. */
  async writeText(path: string, text: string): Promise<void> {
    this.#alive();
    await this.#ready();
    await this.#compactor.trackFsWrite(async () => {
      await this.#workspace.fs.mkdir(path.slice(0, path.lastIndexOf("/")) || "/", { recursive: true });
      await this.#workspace.fs.writeFile(path, text);
    });
  }

  /** Patch 0011: t3's secret file `name`, where the Container's commands read it (`secretFiles.ts`). */
  async placeSecretFile(input: { readonly name: string; readonly text?: string }): Promise<SecretFileAnswer> {
    this.#alive();
    await this.#ready();
    return placeSecretFile(this.#secretFileDeps(), input);
  }

  #secretFileDeps(): SecretFileDeps {
    const fs = this.#workspace.fs;
    return {
      now: () => Date.now(),
      list: async (dir) => {
        const entries = await fs.readdir(dir).catch(() => []);
        return Promise.all(
          entries.map(async (entry) => ({ name: entry.name, mtimeMs: (await fs.stat(`${dir}/${entry.name}`)).mtime })),
        );
      },
      exists: (path) =>
        fs.stat(path).then(
          () => true,
          () => false,
        ),
      write: async (path, text) => {
        const dir = path.slice(0, path.lastIndexOf("/"));
        await fs.mkdir(dir, { recursive: true });
        await fs.chmod(dir, 0o700);
        await fs.writeFile(path, text);
        await fs.chmod(path, 0o600);
      },
      remove: (path) => fs.rm(path, { force: true }),
      push: async () => {
        if (this.containerRunning()) await this.#syncEntries("push");
      },
    };
  }

  /**
   * Patch 0011's secret files past their day, removed, and gone from a running Container too (a CLI agent's own
   * commands start no push); a failure is logged and tried again at the next sweep.
   */
  async #sweepSecretFiles(): Promise<void> {
    const deps = this.#secretFileDeps();
    await sweepSecretFiles(deps)
      .then((removed) => (removed > 0 ? deps.push() : undefined))
      .catch((error: unknown) =>
        console.warn(JSON.stringify({ t3flare: "secret-files-sweep-failed", reason: String(error) })),
      );
  }

  // -------------------------------------------------------------------------------------------------------------------
  // The Environment's file operations (its own files, never the Container) and git (step 2a plan, section 2)

  async fs(op: FsOp): Promise<FsAnswer<unknown>> {
    this.#alive();
    await this.#ready();
    if (op.op !== "write" && op.op !== "mkdir" && op.op !== "remove" && op.op !== "rename") {
      this.#compactor.maybeCompactIdle();
    }
    const ops = fileOps(this.#workspace);
    switch (op.op) {
      case "stat":
        return ops.stat(op.path, op.follow ?? true);
      case "read":
        return ops.read(op.path, op.range);
      case "write":
        return this.#compactor.trackFsWrite(() => ops.write(op.path, op.data, op.options));
      case "readdir":
        return ops.readdir(op.path);
      case "mkdir":
        return ops.mkdir(op.path, op.recursive ?? false);
      case "remove":
        return this.#compactor.trackFsWrite(() => ops.remove(op.path, op.options ?? {}));
      case "rename":
        return this.#compactor.trackFsWrite(() => ops.rename(op.path, op.to));
      case "realPath":
        return ops.realPath(op.path);
      case "find":
        return ops.find(op.path, op.pattern, op.limit);
      case "index":
        return this.#fileIndex.read(op.path, op.maxBytes);
      case "grep":
        return ops.grep(op.pattern, op.path, op.options ?? {});
    }
  }

  /**
   * Real git in the Container (ADR-0009 item 3). A passive read (`startContainer: false`, t3's own status polls) is
   * answered from the read cache while the repo is unchanged, and does not count as use: a client watching an idle
   * Workspace never keeps its Container up. A passive read the cache cannot answer runs in the Container only if it is
   * running; while it is stopped the read gets its last real answer patched with the write journal (`#stale`), and the
   * Container stays stopped (the parent's ruling on M2's deviation 2; ADR-0009 refinement).
   */
  async git(run: GitRun): Promise<GitAnswer> {
    if (this.#isDestroyed())
      return { ran: false, reason: "container_refused", detail: "t3flare: this Workspace was deleted" };
    if (run.runId === undefined) return this.#git(run);
    // SPI-1382: the Workspace learns of an Environment restart from the newer epoch a later call carries, and ends the
    // runs sent before it.
    if (run.environmentEpoch !== undefined) this.#runCancels.dropBefore(run.environmentEpoch);
    // SPI-1364: t3 can end this run (`cancelRun`), from now until it answers.
    if (this.#runCancels.begin(run.runId, run.environmentEpoch))
      return { ran: false, reason: "container_refused", detail: "t3flare: t3 gave up on this command before it ran" };
    try {
      return await this.#git(run);
    } finally {
      this.#runCancels.end(run.runId);
    }
  }

  async #git(run: GitRun): Promise<GitAnswer> {
    const passive = !run.startContainer;
    if (passive) this.#compactor.maybeCompactIdle();
    // Step 2b (root's ruling, ADR-0009 refinement): the allow-listed `.git` reads are keyed without env and own
    // `--git-dir`, so the answers primed while the Container was up match t3's later reads.
    const allowed = passive ? allowedRead(run.argv, REPO_ROOT) : undefined;
    const key = passive
      ? await readKey(allowed === undefined ? run : { argv: withoutOwnGitDir(run.argv, REPO_ROOT), cwd: run.cwd })
      : null;
    const rev = passive ? this.#reads.revision(run.readScope ?? "repo") : -1;
    let startedBy: string | undefined;
    if (key !== null) {
      // SPI-1375: a kept answer serves this read only if it holds the head t3's cap asks for (`keptFor`).
      // Single lookup avoids reading and parsing `t3flare_git_reads` twice (or three times in `#stale`).
      const stored = this.#reads.lookup(key, rev);
      const hit = stored?.hit ? keptFor(stored.answer, run.maxOutputBytes) : undefined;
      if (hit !== undefined) {
        this.#reads.touch(key);
        return { ran: true, ...gitAnswerOf(hit), ms: 0, cached: true };
      }
      const decision = passiveDecision({
        cachedNow: false,
        running: this.containerRunning(),
        hasLastAnswer: stored !== undefined && keptFor(stored.answer, run.maxOutputBytes) !== undefined,
        allowed: allowed !== undefined,
        emulated: allowed?.name === "remotes",
      });
      if (decision === "stale") return this.#stale(run, key, stored ?? null);
      if (decision === "run-starting-container") {
        startedBy = allowed!.name;
        console.log(
          JSON.stringify({ t3flare: "first-read-starts-container", read: allowed!.name, caller: allowed!.caller }),
        );
      }
    }
    try {
      // SPI-1375: whole, and cut in the Container to its head just past t3's cap: never computer's silent tail.
      const result = await this.exec({
        ...gitExecOf(run),
        cwd: run.cwd,
        env: { ...this.#identityEnv(), ...run.env },
        ...(run.stdin === undefined ? {} : { stdin: run.stdin }),
        // SPI-1364: a run t3 can cancel takes no `commandMinutes` cut (`gitDeadline`); one that does names it
        // (SPI-1430).
        ...gitDeadline(run, this.#commandLimit()),
        passive,
        ...(run.runId === undefined ? {} : { runId: run.runId }),
      });
      const outcome = gitOutcome(result, run.maxOutputBytes);
      if (!outcome.ok) return { ran: false, reason: "container_refused", detail: outcome.detail };
      // Kept at the revision from before it ran: a change while it ran makes the next read run again.
      if (key !== null && keepsAnswer(result.status)) {
        // A cache write that fails never fails the read: the command ran, and its answer goes back uncached.
        try {
          this.#reads.put(key, rev, outcome.answer);
        } catch (error) {
          console.log(
            JSON.stringify({
              t3flare: "git-read-not-cached",
              workspace: this.#workspaceId() ?? null,
              detail: describeFailure(error),
            }),
          );
        }
      }
      // The Container is up: answer the allow-listed reads now (after an action, or a start a read caused).
      if (!passive || startedBy !== undefined) this.ctx.waitUntil(this.#prime().catch(() => undefined));
      return {
        ran: true,
        ...gitAnswerOf(outcome.answer),
        ms: result.ms,
        ...(startedBy === undefined ? {} : { startedContainer: startedBy }),
      };
    } catch (error) {
      return { ran: false, reason: "container_refused", detail: describeFailure(error) };
    }
  }

  /**
   * Ends run `runId` (`git`'s `runId`), TERM then KILL after 1 s, when t3 gave up on it (SPI-1364); whether it was
   * running. One whose cancel comes first is ended as it starts.
   */
  async cancelRun(runId: string): Promise<boolean> {
    return this.#runCancels.cancel(runId);
  }

  #primedRev = -2;

  /**
   * Answers the allow-listed `.git` reads while the Container runs (root's ruling on step 2b M2): for the repo's branches
   * and remote-tracking refs, once per change of `.git`. Never starts the Container.
   */
  async #prime(): Promise<void> {
    if (!this.containerRunning()) return;
    const before = this.#reads.revision("git-dir");
    if (before === this.#primedRev || before === this.#primingRev) return;
    // Marked primed only once it was (SPI-1364): a prime that failed (an answer too long to give, say) runs again.
    this.#primingRev = before;
    try {
      await this.#primeAt(before);
      this.#primedRev = before;
    } finally {
      this.#primingRev = undefined;
    }
  }

  /** The revision a prime is running for, so a second waits for the next change instead of running beside it. */
  #primingRev: number | undefined;

  /** Primes at `rev`, the `.git` revision read before the prime's commands ran, as `#git` keeps a read's answer. */
  async #primeAt(rev: number): Promise<void> {
    const answers = await primeReads(
      (input) => this.exec({ ...input, cwd: REPO_ROOT, passive: true, wholeOutput: true }),
      () => this.containerRunning(),
      primeReadsFor(GIT_READS_KEPT),
    );
    await keepPrimed((key, at, answer) => this.#reads.put(key, at, answer), answers, rev);
    console.log(JSON.stringify({ t3flare: "git-reads-primed", reads: answers.length }));
  }

  /**
   * A passive read with no earlier answer while the Container is stopped, answered from the repo's own files when its
   * shape is simple enough (step 2b: t3's worktree launch lists the project's remotes before anything starts it).
   */
  async #emulatedRead(run: GitRun): Promise<GitAnswer | undefined> {
    const args = run.argv.filter((arg, at, all) => !(arg === "--git-dir" || all[at - 1] === "--git-dir"));
    if (args.join(" ") === VCS_DETECT && run.cwd === REPO_ROOT) {
      // t3's VCS driver detection (`GitVcsDriver`'s repository probe, the first read of a project's thread launch):
      // what git answers at the root of a repo with its own `.git`, which is every Workspace's.
      if (!("ok" in (await fileOps(this.#workspace).stat(`${REPO_ROOT}/.git`, false)))) return undefined;
      return {
        ran: true,
        exitCode: 0,
        stdout: `true\n${REPO_ROOT}\n.git\n`,
        stderr: "",
        ms: 0,
        cached: true,
        stale: "patched",
      };
    }
    if (
      args[0] !== "remote" ||
      (args.length > 1 && !(args.length === 2 && (args[1] === "-v" || args[1] === "--verbose")))
    )
      return undefined;
    const repo = await this.#repo();
    const remotes = await git.listRemotes({ fs: repo.fs, dir: repo.dir });
    const stdout =
      args.length === 1
        ? remotes.map((remote) => `${remote.remote}\n`).join("")
        : remotes
            .map((remote) => `${remote.remote}\t${remote.url} (fetch)\n${remote.remote}\t${remote.url} (push)\n`)
            .join("");
    return { ran: true, exitCode: 0, stdout, stderr: "", ms: 0, cached: true, stale: "patched" };
  }

  /**
   * Stale answers made since the files last changed, by read key and t3's cap (`gitOutputCut`, SPI-1375): a client
   * polling status patches once per change.
   */
  readonly #staleMemo = new Map<string, { readonly global: number; readonly answer: GitAnswer }>();

  /**
   * A passive read while the Container is stopped: its last real answer (or its sibling status shape's), patched with
   * the paths written since where the DO can afford it (`staleRead`).
   */
  async #stale(
    run: GitRun,
    key: string,
    prefetched?: { readonly rev: number; readonly answer: CachedAnswer } | null,
  ): Promise<GitAnswer> {
    const global = currentRevision(this.ctx.storage.sql);
    const memoKey = `${key} ${gitOutputCut(run.maxOutputBytes)}`;
    const memo = this.#staleMemo.get(memoKey);
    if (memo !== undefined && memo.global === global) return memo.answer;
    const started = Date.now();
    // SPI-1375: a last answer the Container cut is only a head, which a patch would change in length and not in truth;
    // it is answered as it is, its cut flagged, so the router gives t3 its head past t3's cap.
    const own = prefetched === undefined ? this.#reads.last(key) : (prefetched ?? undefined);
    const ownAnswer = own === undefined ? undefined : keptFor(own.answer, run.maxOutputBytes);
    let outcome: StaleOutcome;
    if (ownAnswer !== undefined && gitAnswerOf(ownAnswer).cut !== undefined)
      outcome = { found: true, answer: ownAnswer, stale: "last-answer" };
    else
      try {
        outcome = await staleRead(run, {
          // SPI-1375: only a whole last answer is patched (`keptWhole`).
          last: async (argv) => {
            const last = argv === run.argv ? own : this.#reads.last(await readKey({ ...run, argv }));
            const answer = last === undefined ? undefined : keptWhole(last.answer, run.maxOutputBytes);
            return answer === undefined ? undefined : { rev: last!.rev, answer };
          },
          journalSince: (rev) => this.#journalSince(rev, global),
          withinGuard: async () => this.#withinGuard(await this.#repo()),
          facts: async (base) => repoFacts(await this.#repo(), base),
        });
      } catch (error) {
        console.warn(
          JSON.stringify({
            t3flare: "stale-read-patch-failed",
            argv: run.argv,
            error: String(error),
          }),
        );
        outcome = ownAnswer === undefined ? { found: false } : { found: true, answer: ownAnswer, stale: "last-answer" };
      }
    if (!outcome.found) {
      const emulated = await this.#emulatedRead(run).catch(() => undefined);
      if (emulated !== undefined) return emulated;
      return {
        ran: false,
        reason: "container_stopped",
        detail: "needs the Workspace's Container, which is stopped, and has no earlier answer",
      };
    }
    if (outcome.why !== undefined)
      console.log(JSON.stringify({ t3flare: "stale-read-last-answer", argv: run.argv, why: outcome.why }));
    const answer: GitAnswer = {
      ran: true,
      ...gitAnswerOf(outcome.answer),
      ms: outcome.stale === "patched" ? Date.now() - started : 0,
      cached: true,
      stale: outcome.stale,
    };
    this.#staleMemo.set(memoKey, { global, answer });
    if (this.#staleMemo.size > 200) this.#staleMemo.delete(this.#staleMemo.keys().next().value!);
    return answer;
  }

  /** The repo's paths (relative, outside `.git`) written after revision `after` (computer's change log). */
  #journalSince(after: number, through: number): ReadonlyArray<string> {
    const prefix = `${REPO_ROOT}/`;
    return changedBetween(this.ctx.storage.sql, after, through)
      .map((changed) => changed.path)
      .filter(
        (path) => path.startsWith(prefix) && path !== `${REPO_ROOT}/.git` && !path.startsWith(`${REPO_ROOT}/.git/`),
      )
      .map((path) => path.slice(prefix.length));
  }

  #gitFs: GitFs | undefined;

  /**
   * `repoFileSizes(sql, REPO_ROOT)` cached by `revision("repo")` in memory and KV so repeated checkpoint/stale-read
   * checks and cold wakes never re-walk the entire repo VFS tree when nothing under `/workspace/repo` changed.
   */
  #repoFileSizes(): RepoFileSizes {
    const rev = this.#reads.revision("repo");
    if (rev >= 0) {
      if (this.#repoSizesCache !== undefined && this.#repoSizesCache.rev === rev) return this.#repoSizesCache.sizes;
      const saved = this.ctx.storage.kv.get<{ readonly rev: number; readonly sizes: RepoFileSizes }>(REPO_SIZES_KEY);
      if (saved !== undefined && saved.rev === rev) {
        this.#repoSizesCache = saved;
        return saved.sizes;
      }
    }
    const sizes = repoFileSizes(this.ctx.storage.sql, REPO_ROOT);
    if (rev >= 0) {
      const entry = { rev, sizes };
      this.#repoSizesCache = entry;
      this.ctx.storage.kv.put(REPO_SIZES_KEY, entry);
    }
    return sizes;
  }

  /** `withinGuard(repo)` cached in memory per repo revision so consecutive checkpoint/stale calls skip repeated checks. */
  async #withinGuard(repo: Repo): Promise<boolean> {
    const rev = this.#reads.revision("repo");
    if (rev >= 0 && this.#withinGuardCache !== undefined && this.#withinGuardCache.rev === rev) {
      return this.#withinGuardCache.within;
    }
    const within = await withinGuard(repo);
    if (rev >= 0) this.#withinGuardCache = { rev, within };
    return within;
  }

  /** The repo, for isomorphic-git (a fresh parse cache per operation). */
  async #repo(): Promise<Repo> {
    await this.#ready();
    this.#gitFs ??= isomorphicFs(this.#workspace);
    return {
      fs: this.#gitFs,
      dir: REPO_ROOT,
      cache: {},
      fileSizes: () => this.#repoFileSizes(),
    };
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Checkpoints (t3's `VcsCheckpointOps`, ADR-0009 items 1–2)

  /**
   * One of t3's checkpoint operations. Captures, diffs, ref checks and deletes run here with isomorphic-git and never
   * start the Container; a diff runs on the Container's git while it is running anyway (git's own text). A capture first
   * pulls the running Container's writes, which a CLI agent made there (SPI-1100). A capture of a repo above the guard
   * makes the new ref an alias of the previous capture when nothing was written since, and runs the Container's git
   * otherwise. A restore, and the authored paths of a range where HEAD moved, run the Container's git.
   */
  async checkpoint(op: CheckpointOp, options?: { readonly timeoutMs?: number }): Promise<CheckpointAnswer> {
    this.#alive();
    // The Container's git for this op may run this long (`checkpointMinutes`, carried by the Environment DO).
    const timed = checkpointLimit(options?.timeoutMs);
    try {
      const repo = await this.#repo();
      switch (op.op) {
        case "has":
          return {
            ok: true,
            value: (await resolverFor(repo, await this.#withinGuard(repo))(op.ref)) !== null,
            by: "do",
          };
        case "delete":
          for (const ref of op.refs) await deleteRef(repo, ref);
          return { ok: true, value: null, by: "do" };
        case "capture":
          return await this.#capture(repo, op.ref, timed);
        case "diff":
          return await this.#diff(repo, op, timed);
        case "authored":
          return await this.#authored(repo, op.from, op.to, timed);
        case "restore":
          return await this.#restore(repo, op.ref, op.fallbackToHead, timed);
      }
    } catch (error) {
      console.warn(JSON.stringify({ t3flare: "checkpoint-failed", op: op.op, error: String(error) }));
      return { ok: false, error: describeFailure(error) };
    }
  }

  /** SPI-1100: the Container's writes (a CLI agent's, a terminal's) are pulled first (`checkpointCapture.ts`). */
  #capture(repo: Repo, ref: string, timed: TimedBy): Promise<CheckpointAnswer> {
    return captureTurn(
      {
        // Never starts the Container (`pullNow` skips a stopped one); serialised with the terminals' pulls.
        pull: () => this.#terminalSync.pullNow(),
        repo: () => Promise.resolve(repo),
        revision: () => currentRevision(this.ctx.storage.sql),
        journalSince: (after, through) => this.#journalSince(after, through),
        last: () => this.ctx.storage.kv.get<LastCapture>(LAST_CAPTURE_KEY),
        remember: (last) => this.ctx.storage.kv.put(LAST_CAPTURE_KEY, last),
        inContainer: async (at) => {
          const result = await this.exec({
            script: captureScript(at),
            cwd: REPO_ROOT,
            env: this.#identityEnv(),
            ...timed,
          });
          return result.exitCode === 0 ? { ok: true } : { ok: false, error: `git capture failed: ${result.stderr}` };
        },
        nowSeconds: () => Math.floor(Date.now() / 1000),
      },
      ref,
    );
  }

  async #diff(repo: Repo, op: Extract<CheckpointOp, { op: "diff" }>, timed: TimedBy): Promise<CheckpointAnswer> {
    if (op.filePaths?.length === 0) return { ok: true, value: "", by: "do" };
    // Above the guard the DO reads no object (SPI-1050 review): the Container's git answers, started if need be.
    const within = await this.#withinGuard(repo);
    const resolve = resolverFor(repo, within);
    let from = await resolve(op.from);
    if (from === null && op.fallbackFromToHead) from = await resolve("HEAD");
    const to = await resolve(op.to);
    if (from === null || to === null) return { ok: false, error: "Checkpoint ref is unavailable for diff operation." };
    if (this.containerRunning() || !within) {
      const argv = [
        "-c",
        "diff.relative=false",
        "-c",
        "diff.suppressBlankEmpty=false",
        "diff",
        ...(op.format === "numstat" ? ["--numstat", "-z"] : ["--patch"]),
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--submodule=short",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        ...(op.ignoreWhitespace ? ["--ignore-all-space"] : []),
        `${from}^{commit}`,
        `${to}^{commit}`,
        ...(op.filePaths === undefined ? [] : ["--", ...op.filePaths.map((path) => `:(top,literal)${path}`)]),
      ];
      // Above the guard the Container may be starting cold, its files pushed first: as long as a capture may take.
      // SPI-1364: t3 asks for at most `maxOutputBytes` (one more than it shows, to see a cut): the Container cuts it so,
      // and the answer comes back whole. With no size asked, it runs as before: computer's default tail of 64 KiB.
      const result = await this.exec({
        script: diffScript(argv, op.maxOutputBytes),
        cwd: REPO_ROOT,
        passive: true,
        ...(within ? {} : timed),
        wholeOutput: op.maxOutputBytes !== undefined,
      });
      if (result.exitCode === 0) return { ok: true, value: result.stdout, by: "container" };
      if (!within) return { ok: false, error: `git diff failed: ${result.stderr}` };
    }
    const value = await diffCommits(repo, from, to, {
      format: op.format,
      filePaths: op.filePaths,
      maxOutputBytes: op.maxOutputBytes,
    });
    return { ok: true, value, by: "do" };
  }

  async #authored(repo: Repo, fromRef: string, toRef: string, timed: TimedBy): Promise<CheckpointAnswer> {
    const within = await this.#withinGuard(repo);
    const resolve = resolverFor(repo, within);
    const from = await resolve(fromRef);
    const to = await resolve(toRef);
    if (from === null || to === null) return { ok: false, error: "Checkpoint ref is unavailable." };
    let startHead: string | undefined;
    let endHead: string | undefined;
    if (within) {
      [startHead] = await parentsOf(repo, from);
      [endHead] = await parentsOf(repo, to);
    } else {
      // Above the guard the parents come from the Container's git: one line of parents per commit, in order.
      const parents = await this.exec({
        script: `exec git log --no-walk=unsorted --format=%P ${shellWord(from)} ${shellWord(to)}`,
        cwd: REPO_ROOT,
        passive: true,
        ...timed,
      });
      if (parents.exitCode !== 0) return { ok: false, error: parents.stderr };
      const lines = parents.stdout.split("\n");
      startHead = lines[0]?.split(" ")[0] || undefined;
      endHead = lines[1]?.split(" ")[0] || undefined;
    }
    if (startHead === undefined || endHead === undefined || startHead === endHead)
      return { ok: true, value: null, by: within ? "do" : "container" };
    // HEAD moved between the checkpoints (a commit, in the Container): its git lists the paths, as t3's driver does.
    const result = await this.exec({
      script: authoredScript(from, to, startHead, endHead),
      cwd: REPO_ROOT,
      ...timed,
    });
    if (result.exitCode !== 0) return { ok: false, error: result.stderr };
    return {
      ok: true,
      value: [...new Set(result.stdout.split("\0").filter((path) => path.length > 0))],
      by: "container",
    };
  }

  async #restore(repo: Repo, ref: string, fallbackToHead: boolean, timed: TimedBy): Promise<CheckpointAnswer> {
    const resolve = resolverFor(repo, await this.#withinGuard(repo));
    let commit = await resolve(ref);
    if (commit === null && fallbackToHead) commit = await resolve("HEAD");
    if (commit === null) return { ok: true, value: false, by: "do" };
    const result = await this.exec({ script: restoreScript(commit), cwd: REPO_ROOT, ...timed });
    if (result.exitCode !== 0) return { ok: false, error: result.stderr };
    return { ok: true, value: true, by: "container" };
  }

  /** The agent's commit identity, for repos t3 made itself (`git init`, New project) that have none in their config. */
  #identityEnv(): Record<string, string> {
    const name = this.env.T3FLARE_GIT_NAME ?? "t3flare";
    const email = this.env.T3FLARE_GIT_EMAIL ?? "t3flare@users.noreply.github.com";
    return { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email };
  }

  /** Clones `input.url` into the Workspace's repo, in the Container, and sets the repo's identity and credentials. */
  async clone(input: CloneInput): Promise<GitAnswer> {
    this.#revive();
    this.#rememberId(input.id);
    const name = this.env.T3FLARE_GIT_NAME ?? "t3flare";
    const email = this.env.T3FLARE_GIT_EMAIL ?? "t3flare@users.noreply.github.com";
    const helper = CREDENTIAL_HELPER;
    const script = [
      "set -eu",
      `mkdir -p ${HARNESS_ROOT}/tmp`,
      `if [ -e ${REPO_ROOT}/.git ]; then echo "already cloned" >&2; exit 3; fi`,
      `rm -rf ${REPO_ROOT}`,
      `git -c credential.helper= -c ${shellWord(`credential.helper=${helper}`)} clone --progress -- ${shellWord(input.url)} ${REPO_ROOT}`,
      `cd ${REPO_ROOT}`,
      `git config credential.helper ${shellWord(helper)}`,
      `git config user.name ${shellWord(name)}`,
      `git config user.email ${shellWord(email)}`,
      `git rev-parse --abbrev-ref HEAD`,
    ].join("\n");
    try {
      const result = await this.exec({
        script,
        cwd: "/workspace",
        ...cloneLimit(input.timeoutMs),
      });
      // In the background: a repo's many refs make a long prime, which the clone's answer does not wait for.
      if (result.exitCode === 0) this.ctx.waitUntil(this.#prime().catch(() => undefined));
      const limitHit = mountLimitHit(result.exitCode, result.stderr);
      return {
        ran: true,
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        ms: result.ms,
        ...(limitHit ? { mountLimit: MOUNT_LIMIT } : {}),
      };
    } catch (error) {
      return { ran: false, reason: "container_refused", detail: describeFailure(error) };
    }
  }

  /**
   * Makes the Workspace's empty repo folder (t3's new project folder, before a clone or `git init`). Provisioning, like
   * `clone`: it makes a purged Workspace again (SPI-1436). Only the Environment calls it, once it has registered `id`
   * itself; every other RPC on a purged Workspace is still refused (review F4).
   */
  async makeEmpty(input: { readonly id: string }): Promise<FsAnswer<null>> {
    this.#revive();
    this.#rememberId(input.id);
    await this.#ready();
    return fileOps(this.#workspace).mkdir(REPO_ROOT, true);
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Worktree Workspaces (step 2b, plan section 3.2): a full clone of the project's remote, seeded with the commits only
  // the project has by a git bundle, read straight from the project's object.

  /** Step 1, in the worktree's object: a fresh clone without checkout (or `git init` with no remote); answers its tips. */
  async worktreeClone(input: {
    readonly id: string;
    readonly url: string | null;
    readonly parent?: string;
    /** The clone time limit (`cloneMinutes`), carried by the Environment DO. */
    readonly timeoutMs?: number;
  }): Promise<{ readonly ok: boolean; readonly tips: ReadonlyArray<string>; readonly error?: string }> {
    this.#revive();
    this.#rememberId(input.id);
    // A Container left by an earlier attempt starts again: its submodules' directories are mounts that the clone's
    // `rm -rf` of the repo cannot remove.
    if (this.containerRunning()) await this.stopContainer().catch(() => undefined);
    // The project's submodules, so the Container this clone starts keeps them local from the first command (t3 runs
    // `git submodule update` right after the checkout).
    const projectModules =
      input.parent === undefined
        ? null
        : await this.#peer(input.parent)
            .readText(`${REPO_ROOT}/.gitmodules`)
            .catch(() => null);
    this.ctx.storage.kv.put(SUBMODULE_HINT_KEY, projectModules === null ? [] : submodulePaths(projectModules));
    const script = worktreeCloneScript({
      repo: REPO_ROOT,
      url: input.url,
      helper: CREDENTIAL_HELPER,
      name: this.env.T3FLARE_GIT_NAME ?? "t3flare",
      email: this.env.T3FLARE_GIT_EMAIL ?? "t3flare@users.noreply.github.com",
    });
    try {
      const result = await this.exec({ script, cwd: "/workspace", ...cloneLimit(input.timeoutMs) });
      if (result.exitCode !== 0) return { ok: false, tips: [], error: withMountLimitMessage(result.stderr) };
      return { ok: true, tips: parseTips(result.stdout) };
    } catch (error) {
      return { ok: false, tips: [], error: describeFailure(error) };
    }
  }

  /**
   * Step 2, in the project's object: `ref`'s commit, and a bundle of what the new clone lacks: `ref` without the
   * clone's actual tips that this repo has (review F7: not `--not --remotes`, which trusts stale remote-tracking refs).
   * No bundle when the clone already has the commit. Also `ref`'s `branch.<ref>.*` config.
   */
  async worktreeBundle(input: {
    readonly ref: string;
    readonly tips: ReadonlyArray<string>;
    readonly name: string;
    readonly extraRefs?: ReadonlyArray<string>;
    /** The checkpoint time limit (`checkpointMinutes`), carried by the Environment DO. */
    readonly timeoutMs?: number;
  }): Promise<{
    readonly ok: boolean;
    readonly commit?: string;
    readonly bundle?: string | null;
    readonly config?: ReadonlyArray<string>;
    readonly error?: string;
  }> {
    this.#alive();
    const bundle = `${HARNESS_ROOT}/tmp/wt-${input.name.replace(/[^A-Za-z0-9-]/g, "")}.bundle`;
    const script = worktreeBundleScript({
      ref: input.ref,
      tips: input.tips,
      bundle,
      ...(input.extraRefs === undefined ? {} : { extraRefs: input.extraRefs }),
    });
    try {
      const result = await this.exec({ script, cwd: REPO_ROOT, ...checkpointLimit(input.timeoutMs) });
      if (result.exitCode !== 0) return { ok: false, error: withMountLimitMessage(result.stderr) };
      const answer = parseBundleAnswer(result.stdout);
      if (answer.commit === null) return { ok: false, error: `no commit for ${input.ref}` };
      return { ok: true, commit: answer.commit, bundle: answer.bundled ? bundle : null, config: answer.config };
    } catch (error) {
      return { ok: false, error: describeFailure(error) };
    }
  }

  /** A slice of one of this object's own files (another Workspace DO copies a bundle with it). */
  async readChunk(path: string, offset: number, length: number): Promise<FileChunk> {
    this.#alive();
    await this.#ready();
    const answer = await fileOps(this.#workspace).read(path, { offset, length });
    if (!("ok" in answer)) return { error: answer.message };
    return { bytes: answer.ok, done: answer.ok.byteLength < length };
  }

  /** Another Workspace DO of this namespace, by its Workspace id. */
  #peer(id: string): DurableObjectStub<WorkspaceDO> {
    return this.env.WORKSPACES.get(this.env.WORKSPACES.idFromName(id));
  }

  /**
   * Copies a file of Workspace `from`'s own files into this one's, object to object in 4 MiB chunks streamed into one
   * write, so the file is never held whole in memory nor re-read per chunk; the error, if any.
   */
  async #copyFrom(from: string, path: string, to: string): Promise<string | undefined> {
    return this.#compactor.trackFsWrite(async () => {
      const ops = fileOps(this.#workspace);
      await ops.remove(to, { force: true });
      // A sanity bound (ADR-0048), not the constraint: each chunk is one DO RPC answer, which holds at most 32 MiB, and
      // 4 MiB stays well under it while keeping a copy to a few round trips.
      const CHUNK = 4 * 1024 * 1024;
      return ops.copyIn(to, CHUNK, (offset, length) => this.#peer(from).readChunk(path, offset, length));
    });
  }

  /**
   * Step 3, in the worktree's object: copy the project's bundle (object to object, never through the Environment), fetch
   * it, check `ref` out at `commit`, copy `branch.<ref>.*`, and check HEAD.
   */
  async worktreeFinish(input: {
    readonly parent: string;
    readonly bundle: string | null;
    readonly ref: string;
    readonly commit: string;
    readonly config: ReadonlyArray<string>;
    readonly detach?: boolean;
    readonly noCheckout?: boolean;
    readonly carryBranches?: ReadonlyArray<{ readonly branch: string; readonly commit: string }>;
    /** The clone time limit (`cloneMinutes`), carried by the Environment DO. */
    readonly timeoutMs?: number;
  }): Promise<{ readonly ok: boolean; readonly head?: string; readonly error?: string }> {
    await this.#ready();
    let local: string | null = null;
    if (input.bundle !== null) {
      local = `${HARNESS_ROOT}/tmp/seed.bundle`;
      const copied = await this.#copyFrom(input.parent, input.bundle, local);
      if (copied !== undefined) return { ok: false, error: `the project's bundle could not be copied: ${copied}` };
    }
    const script = worktreeFinishScript({
      bundle: local,
      ref: input.ref,
      commit: input.commit,
      config: input.config,
      ...(input.detach === undefined ? {} : { detach: input.detach }),
      ...(input.noCheckout === undefined ? {} : { noCheckout: input.noCheckout }),
      ...(input.carryBranches === undefined ? {} : { carryBranches: input.carryBranches }),
    });
    try {
      const result = await this.exec({ script, cwd: REPO_ROOT, ...cloneLimit(input.timeoutMs, "worktree checkout") });
      const head = result.stdout.trim().split("\n").at(-1) ?? "";
      if (result.exitCode !== 0) return { ok: false, error: withMountLimitMessage(result.stderr) };
      if (head !== input.commit) return { ok: false, error: `HEAD is ${head}, not ${input.commit}` };
      // In the background, as after a clone.
      this.ctx.waitUntil(this.#prime().catch(() => undefined));
      // Remove the seed bundle from the parent project's VFS now that the worktree has fetched it.
      if (input.bundle !== null) {
        this.ctx.waitUntil(
          this.#peer(input.parent)
            .fs({ op: "remove", path: input.bundle, options: { force: true } })
            .catch(() => undefined),
        );
      }
      // The checkout's own `.gitmodules` now says which paths are submodules (keep the hint when `--no-checkout`
      // deferred writing `.gitmodules` until the caller's checkout runs).
      if (input.noCheckout !== true) this.ctx.storage.kv.delete(SUBMODULE_HINT_KEY);
      return { ok: true, head };
    } catch (error) {
      return { ok: false, error: describeFailure(error) };
    }
  }

  /**
   * The project-root view's files (step 2b, plan section 4.2): this project's untracked files, gitignored ones included,
   * from its own files (never the Container; the Container-only paths are not here at all), every one (SPI-1364: no count
   * or size cap; they are files this object already holds). Tracked files are not in it: a worktree has them at its own
   * commit.
   */
  async projectRootFiles(): Promise<{
    readonly files: ReadonlyArray<{ readonly path: string; readonly size: number }>;
  }> {
    this.#alive();
    const repo = await this.#repo();
    const tracked = new Set(
      await git.listFiles({ fs: repo.fs, dir: repo.dir, cache: repo.cache }).catch(() => [] as Array<string>),
    );
    const found = await fileOps(this.#workspace).find(REPO_ROOT, undefined);
    if (!("ok" in found)) return { files: [] };
    const files: Array<{ path: string; size: number }> = [];
    for (const entry of found.ok) {
      if (entry.kind !== "file") continue;
      const path = entry.path.startsWith(`${REPO_ROOT}/`) ? entry.path.slice(REPO_ROOT.length + 1) : entry.path;
      if (path === ".git" || path.startsWith(".git/") || tracked.has(path)) continue;
      const stat = await fileOps(this.#workspace).stat(`${REPO_ROOT}/${path}`, false);
      files.push({ path, size: "ok" in stat ? stat.ok.size : 0 });
    }
    return { files };
  }

  /** Copies the project's untracked files into this worktree's project-root view (step 2b), object to object. */
  async seedProjectRoot(input: { readonly parent: string }): Promise<{
    readonly files: number;
    readonly bytes: number;
    readonly names: ReadonlyArray<string>;
  }> {
    this.#alive();
    await this.#ready();
    const ops = fileOps(this.#workspace);
    const listed = await this.#peer(input.parent).projectRootFiles();
    await ops.remove(PROJECT_ROOT_VIEW, { recursive: true, force: true });
    await ops.mkdir(PROJECT_ROOT_VIEW, true);
    let bytes = 0;
    for (const file of listed.files) {
      if (
        (await this.#copyFrom(input.parent, `${REPO_ROOT}/${file.path}`, `${PROJECT_ROOT_VIEW}/${file.path}`)) ===
        undefined
      )
        bytes += file.size;
    }
    return {
      files: listed.files.length,
      bytes,
      names: listed.files.map((file) => file.path),
    };
  }

  /** HEAD and its branch from this object's own files (isomorphic-git), never starting the Container (`worktree list`). */
  async worktreeHead(): Promise<{ readonly head: string | null; readonly branch: string | null }> {
    try {
      const repo = await this.#repo();
      // Refs only: reading the commit could load a whole pack (SPI-1050 review).
      const head = await resolveRefOnly(repo, "HEAD");
      const branch = (await git.currentBranch({ fs: repo.fs, dir: repo.dir, fullname: true })) ?? null;
      return { head, branch: typeof branch === "string" ? branch : null };
    } catch {
      return { head: null, branch: null };
    }
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Deletion (step 2b, plan section 5; review F4 and F8)

  /** Whether `destroy()` ran and no provisioning has run since. */
  #isDestroyed(): boolean {
    return this.ctx.storage.kv.get<number>(DESTROYED_KEY) !== undefined;
  }

  /** Refuses an RPC on a purged Workspace (a Session reaching it by name, a stale caller), before computer touches storage. */
  #alive(): void {
    if (this.#isDestroyed()) throw new Error("t3flare: this Workspace was deleted");
  }

  /** Provisioning makes the Workspace again (a worktree at a reused path, review F5). */
  #revive(): void {
    if (this.#restarting) throw new Error(RESTARTED_AFTER_DESTROY);
    this.ctx.storage.kv.delete(DESTROYED_KEY);
    this.#repoSizesCache = undefined;
    this.#withinGuardCache = undefined;
    this.#reads.reset();
    this.#staleMemo.clear();
    this.#primedRev = -2;
    this.#compactor.reset();
    this.#gate.reopen();
  }

  /**
   * A tombstoned worktree (its files kept): refuses every later Container start, waits out a start under way, then
   * stops the Container and releases its lease. Throws when the Container is still running after all, so the caller
   * can record a Container that still holds the budget instead of reporting it stopped.
   */
  async closeContainer(): Promise<{ readonly stopped: true }> {
    this.#preparedStart = undefined;
    // The last writes come in while a start may still adopt the Container: once closed, a pull that needs one is refused.
    await this.#terminalSync.pullNow().catch(() => undefined);
    if (!(await this.#gate.close()))
      console.warn(
        JSON.stringify({ t3flare: "container-close-start-pending", workspace: this.#workspaceId() ?? null }),
      );
    try {
      await this.stopContainer();
    } catch (error) {
      if (this.containerRunning()) throw error;
      // The platform's stop failed after the Container was gone: the lease goes all the same.
      await this.#release();
    }
    console.log(JSON.stringify({ t3flare: "container-closed", workspace: this.#workspaceId() ?? null }));
    return { stopped: true };
  }

  /** A tombstone restored (`git worktree add` at its path, the admin restore): its Container may start again. */
  async reopenContainer(): Promise<void> {
    this.#preparedStart = undefined;
    this.#gate.reopen();
  }

  /**
   * Purges the Workspace: its terminals and Container, the budget's lease, the alarm, then all of its storage
   * (computer's file system, the read cache, the change log), leaving only the marker that refuses later RPCs, and
   * restarts the object so no in-memory computer state outlives the storage.
   */
  async destroy(): Promise<{ readonly destroyed: true }> {
    // A start under way would take a lease after the release below; the storage wipe clears the mark again.
    await this.#gate.close();
    this.#terminals.containerStopped();
    this.#agentHost.containerStopped();
    this.#agentTerminals.containerStopped();
    this.#processes.containerStopped();
    this.#expireTimer.clear();
    await this.#terminals.settled().catch(() => undefined);
    if (this.ctx.container?.running === true) await this.ctx.container.destroy().catch(() => undefined);
    await this.#budget()
      .release(this.ctx.id.toString())
      .catch(() => undefined);
    await this.#deleteAlarm();
    this.#restarting = true;
    await this.ctx.storage.deleteAll();
    this.#lastUse = undefined;
    this.#lastUsePersistedAt = 0;
    this.#cachedIdleMs = undefined;
    this.#reads.reset();
    this.#staleMemo.clear();
    this.#primedRev = -2;
    this.#leaseUntil = undefined;
    this.#leaseRenewedAt = undefined;
    this.ctx.storage.kv.put(DESTROYED_KEY, Date.now());
    await this.ctx.storage.sync();
    console.log(
      JSON.stringify({ t3flare: "workspace-destroyed", workspace: this.ctx.id.name ?? this.ctx.id.toString() }),
    );
    setTimeout(() => this.ctx.abort(RESTARTED_AFTER_DESTROY), 0);
    return { destroyed: true };
  }

  /** The project's ref tips (its Container), for what a removed worktree must carry home. */
  async refTips(input?: {
    /** The checkpoint time limit (`checkpointMinutes`), carried by the Environment DO. */
    readonly timeoutMs?: number;
  }): Promise<{ readonly ok: boolean; readonly tips: ReadonlyArray<string>; readonly error?: string }> {
    this.#alive();
    const result = await this.exec({
      script: "git for-each-ref --format='%(objectname)' | sort -u",
      cwd: REPO_ROOT,
      ...checkpointLimit(input?.timeoutMs),
    });
    if (result.exitCode !== 0) return { ok: false, tips: [], error: result.stderr };
    return { ok: true, tips: parseTips(`TIPS\n${result.stdout}`) };
  }

  /** In a worktree being removed: whether it is dirty, and a bundle of the refs its project cannot reach (F8). */
  async carryOut(input: {
    readonly projectTips: ReadonlyArray<string>;
    /** The checkpoint time limit (`checkpointMinutes`), carried by the Environment DO. */
    readonly timeoutMs?: number;
  }): Promise<{
    readonly ok: boolean;
    readonly dirty: boolean;
    readonly carried: ReadonlyArray<{ readonly ref: string; readonly sha: string }>;
    readonly bundle: string | null;
    readonly error?: string;
  }> {
    this.#alive();
    const bundle = `${HARNESS_ROOT}/tmp/carry.bundle`;
    const result = await this.exec({
      script: carryOutScript({ projectTips: input.projectTips, bundle }),
      cwd: REPO_ROOT,
      ...checkpointLimit(input.timeoutMs),
    });
    if (result.exitCode !== 0) return { ok: false, dirty: true, carried: [], bundle: null, error: result.stderr };
    const answer = parseCarryOut(result.stdout);
    return { ok: true, dirty: answer.dirty, carried: answer.carried, bundle: answer.bundled ? bundle : null };
  }

  /** In the project: fetch a removed worktree's carried refs from its bundle (object to object) and give each a home. */
  async carryIn(input: {
    readonly worktree: string;
    readonly bundle: string;
    readonly dir: string;
    readonly carried: ReadonlyArray<{ readonly ref: string; readonly sha: string }>;
    /** The checkpoint time limit (`checkpointMinutes`), carried by the Environment DO. */
    readonly timeoutMs?: number;
  }): Promise<{ readonly ok: boolean; readonly lines: ReadonlyArray<string>; readonly error?: string }> {
    this.#alive();
    await this.#ready();
    const local = `${HARNESS_ROOT}/tmp/carry-in.bundle`;
    const copied = await this.#copyFrom(input.worktree, input.bundle, local);
    if (copied !== undefined)
      return { ok: false, lines: [], error: `the worktree's bundle could not be copied: ${copied}` };
    const result = await this.exec({
      script: carryInScript({ bundle: local, dir: input.dir, carried: input.carried }),
      cwd: REPO_ROOT,
      ...checkpointLimit(input.timeoutMs),
    });
    const lines = result.stdout.split("\n").filter((line) => /^(CREATED|FASTFORWARD|KEPT) /.test(line));
    if (result.exitCode !== 0) return { ok: false, lines, error: result.stderr };
    // Remove the carry bundle from the source worktree (relevant if the worktree is tombstoned rather than purged).
    this.ctx.waitUntil(
      this.#peer(input.worktree)
        .fs({ op: "remove", path: input.bundle, options: { force: true } })
        .catch(() => undefined),
    );
    return { ok: true, lines };
  }

  async info(): Promise<ProvisionInfo> {
    if (this.#isDestroyed())
      return {
        provisioned: false,
        repo: false,
        containerRunning: this.containerRunning(),
        revision: 0,
        gitRevision: 0,
        cachedReads: 0,
        id: null,
        destroyed: true,
      };
    await this.#ready();
    this.#compactor.maybeCompactIdle();
    const ops = fileOps(this.#workspace);
    const repo = "ok" in (await ops.stat(REPO_ROOT));
    const git = "ok" in (await ops.stat(`${REPO_ROOT}/.git`));
    return {
      provisioned: repo,
      repo: git,
      containerRunning: this.containerRunning(),
      revision: this.#reads.revision(),
      gitRevision: this.#reads.revision("git-dir"),
      cachedReads: this.#reads.stats().rows,
      id: this.#workspaceId() ?? null,
    };
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Terminals (step 2b, ADR-0021): the Environment's PTY adapter calls these; output goes back by push.

  #terminalsChanged(): void {
    if (this.#terminals.size > 0) {
      this.#terminalSync.startPushing();
      this.#expireTimer.ensure();
    }
  }

  async terminalOpen(input: TerminalOpenInput): Promise<TerminalAnswer> {
    this.#alive();
    this.#rememberId(input.t3Path.startsWith("/w/") ? input.t3Path.slice(3) : undefined);
    const answer = await this.#terminals.open(input);
    // An open is use, like a command (the Container's idle stop), but not input: it does not hold the Container (F1).
    const now = await this.#noteUse();
    this.#terminalsChanged();
    await this.#scheduleAlarm(now);
    return answer;
  }

  terminalInput(key: string, data: string): Promise<TerminalAnswer> {
    return this.#terminals.input(key, data);
  }

  terminalResize(key: string, cols: number, rows: number): TerminalAnswer {
    return this.#terminals.resize(key, cols, rows);
  }

  terminalClose(key: string): Promise<TerminalAnswer> {
    return this.#terminals.close(key);
  }

  terminalHeartbeat(keys: ReadonlyArray<string>): TerminalAnswer {
    return this.#terminals.heartbeat(keys);
  }

  /** Diagnosis: the open terminals, the sync's counts, the last input, the output batches pushed. */
  terminalState(): {
    readonly epoch: string;
    readonly keys: ReadonlyArray<string>;
    readonly lastInput: number;
    readonly pushes: number;
    readonly sync: Readonly<Record<string, number>>;
  } {
    this.#compactor.maybeCompactIdle();
    return {
      epoch: this.#epoch,
      keys: this.#terminals.keys(),
      lastInput: this.#terminals.lastInput,
      pushes: this.#terminals.pushes,
      sync: { ...this.#terminalSync.stats },
    };
  }

  /**
   * The agent's Terminals and Background jobs (SPI-1057): a Session's `terminal_*` tools and `bash`'s background jobs
   * call this. A start is use (the Container's idle stop); typing is input, which holds it as t3's terminals' does.
   */
  async agentTerminal<R extends AgentTerminalRequest>(request: R): Promise<AgentTerminalResult<R["op"]>> {
    this.#alive();
    const answer = await this.#agentTerminals.handle(request);
    if (request.op === "start") {
      const now = await this.#noteUse();
      this.#terminalSync.startPushing();
      await this.#scheduleAlarm(now);
    }
    return answer;
  }

  // -------------------------------------------------------------------------------------------------------------------
  // CLI processes (step 4a, the process channel): the Environment's spawner calls these; output goes back by push.

  #processesChanged(): void {
    if (this.#processes.size > 0) {
      this.#terminalSync.startPushing();
      this.#expireTimer.ensure();
    }
  }

  async processStart(input: ProcessStartInput): Promise<ProcessStartAnswer> {
    if (this.#isAuthRunner()) {
      return {
        ok: false,
        epoch: this.#boot,
        reason: "t3flare: the Auth runner runs CLI sign-in operations via authRunnerStart",
      };
    }
    this.#alive();
    this.#cliSinceScan = true;
    this.#rememberId(input.t3Path.startsWith("/w/") ? input.t3Path.slice(3) : undefined);
    this.#runCancels.dropBefore(input.environmentEpoch);
    const answer = await this.#processes.start(input);
    const now = await this.#noteUse();
    this.#processesChanged();
    await this.#scheduleAlarm(now);
    return answer;
  }

  processInput(key: string, seq: number, data: Uint8Array | null): Promise<ProcessInputAnswer> {
    return this.#processes.input(key, seq, data);
  }

  processTurn(key: string, active: boolean): ProcessAnswer {
    // SPI-1172: a turn's start forgets the process's last relay answer, so a failed turn never reads an earlier turn's.
    this.#relayFailures.turn(key, active);
    return this.#processes.turn(key, active);
  }

  /**
   * SPI-1172: the model relay's report of a process's last answer (`WorkspaceProxy`): its failure classified by the
   * endpoint's API and auth, or null for a success. In memory only: a Workspace DO that restarted has none, and the CLI's
   * own failure stands.
   */
  modelRelayOutcome(input: { readonly handleId: string; readonly failure: EndpointFailureRecord | null }): void {
    this.#relayFailures.report(input.handleId, input.failure);
  }

  /** SPI-1172: the process's last model relay answer this turn, for the Environment's CLI wrapper when the turn fails. */
  processModelFailure(key: string): EndpointFailureRecord | null {
    return this.#relayFailures.last(key);
  }

  processSignal(key: string): Promise<ProcessAnswer> {
    return this.#processes.signal(key);
  }

  processHeartbeat(keys: ReadonlyArray<string>): ProcessAnswer {
    return this.#processes.heartbeat(keys);
  }

  /** The Environment's long poll of this Workspace's CLI output (and their heartbeat). */
  processRead(input: ProcessReadInput): Promise<ProcessReadAnswer> {
    return this.#processes.read(input);
  }

  /** Diagnosis: the live CLI processes and this object's boot counter. */
  processState(): {
    readonly epoch: number;
    readonly processes: ReturnType<ProcessHost["state"]>;
    readonly pushes: number;
  } {
    return { epoch: this.#boot, processes: this.#processes.state(), pushes: this.#processes.pushes };
  }

  /** Why the running Container may not give its lease up now, or undefined when it may (ADR-0032 §7's reclaim). */
  async #notReclaimable(): Promise<string | undefined> {
    // A Builder holding a lease (`builderInBudget`) gives it back when its build ends, never to a reclaim.
    if (this.#isBuilder()) return "the Builder";
    if (this.#isAuthRunner()) return "the Auth runner";
    if (!this.containerRunning() || this.#stopping) return "not running";
    if (reclaimBusy(this.#holdSources(), this.#terminalHold())) return "in use";
    const lastUse = (await this.#readLastUse()) ?? 0;
    // Re-check synchronous state in case `#readLastUse()` yielded to storage.
    if (!this.containerRunning() || this.#stopping) return "not running";
    if (reclaimBusy(this.#holdSources(), this.#terminalHold())) return "in use";
    // SPI-1364: some protection is needed, else two Workspaces under a full budget stop each other between commands.
    const protectionSeconds = RECLAIM_PROTECTION_SECONDS;
    if (this.#processes.size === 0 && this.now() - (this.#lastUse ?? lastUse) < protectionSeconds * 1000)
      return `used in the last ${protectionSeconds} s`;
    return undefined;
  }

  /** Why a reclaim would leave the running Container alone now, or null when it would stop it; stops nothing (stage checks). */
  async reclaimReason(): Promise<string | null> {
    return (await this.#notReclaimable()) ?? null;
  }

  /** Whether `releaseIfIdle` would stop the Container now; stops nothing (a reclaim counts idle holders first). */
  async reclaimable(): Promise<boolean> {
    return (await this.#notReclaimable()) === undefined;
  }

  /**
   * The budget is full and another Workspace asks for a Container (ADR-0032 §7's reclaim): if nothing here works (no
   * command, no terminal holding, no CLI process in a turn or recently used), the CLI processes end and the Container
   * stops.
   */
  async releaseIfIdle(): Promise<{ readonly released: boolean; readonly reason: string }> {
    const why = await this.#notReclaimable();
    if (why !== undefined) return { released: false, reason: why };
    const usage = await this.#usage();
    // Re-verify invariants after `#usage()` (which can yield up to 10 s) before ending terminals or stopping.
    const whyAfter = await this.#notReclaimable();
    if (whyAfter !== undefined) return { released: false, reason: whyAfter };
    const reclaimable = this.#processes.reclaimable();
    const applied = this.#endTerminalsPastHolds();
    console.log(
      JSON.stringify({
        t3flare: "container-released-for-budget",
        workspace: this.#workspaceId() ?? null,
        processes: reclaimable.length,
        ...applied,
        ...usage,
      }),
    );
    await this.stopContainer();
    return { released: true, reason: "idle" };
  }

  /**
   * G11 (review M5): whether someone works in the Workspace now: a command runs, or a terminal, an agent's Terminal, a
   * preview tab (the Owner's, SPI-1448) or a CLI process had input (or a CLI is in a turn) within the cap of a
   * foreground terminal (ADR-0021; the busy hold, `terminalBusyHoldMinutes`, SPI-1317). A Container preview's requests
   * and carried sockets keep the Container only while this holds (`someoneWorks`).
   */
  #someoneWorks(): boolean {
    return someoneWorks({
      now: Date.now(),
      cap: this.#terminalHold().terminalBusyHoldMs,
      running: this.#running,
      lastInputs: [
        this.#terminals.lastInput,
        this.#agentHost.lastInput,
        this.#processes.lastInput,
        this.#lastCommandAt,
        this.#ownerPreviewInput.lastInput,
      ],
      processesHold: (cap) => this.#processes.holdsContainer(cap),
    });
  }

  /** SPI-1448: the Owner's input in a preview tab, as the Environment notes it (`previewInput.ts`); never starts one. */
  noteOwnerPreviewInput(): boolean {
    if (this.#isDestroyed()) return false;
    return this.#ownerPreviewInput.note();
  }

  #previewHold(): boolean {
    return this.#previewHolds > 0 && this.#someoneWorks();
  }

  /**
   * G11 (ADR-0031): a request a preview browser's page made to `http://<port>.t3flare.internal/`, from the Environment
   * Worker's `ContainerPreviews` entrypoint for this Workspace (`containerPreview.ts`). Never starts the Container.
   */
  containerPreview(request: Request, port: number): Promise<Response> {
    if (this.#isDestroyed())
      return Promise.resolve(new Response("t3flare: this Workspace was deleted", { status: 410 }));
    return this.#preview.serve(request, port);
  }

  /**
   * G11's port discovery: the Container's listeners (`@t3flare/sandbox-image/ports`), or `running: false` when it is
   * stopped. Never starts the Container and is not use: a client watching the list does not keep it up (review L9).
   */
  async listeners(): Promise<{ readonly running: boolean; readonly scan: PortScan | null }> {
    if (this.#isDestroyed()) return { running: false, scan: null };
    const scan = await scanRunningContainer(this.ctx.container);
    return { running: scan !== undefined, scan: scan ?? null };
  }

  /**
   * The Settings page's Files column (ADR-0044 §1): this object's own storage and whether its Container runs. Never
   * starts the Container and is not use; a destroyed Workspace answers zeros. A running Container's disk is not counted.
   */
  async usage(): Promise<{
    readonly bytes: number;
    readonly containerRunning: boolean;
    readonly startedFrom?: "base" | "image";
  }> {
    if (this.#isDestroyed()) return { bytes: 0, containerRunning: false };
    this.#compactor.maybeCompactIdle();
    if (!this.containerRunning()) return { bytes: this.ctx.storage.sql.databaseSize, containerRunning: false };
    // What the running Container started from (SPI-1333): the Base snapshot or the Workspace image.
    const from = this.ctx.storage.kv.get<ContainerLaunch>(LAUNCH_KEY)?.from;
    return {
      bytes: this.ctx.storage.sql.databaseSize,
      containerRunning: true,
      startedFrom: baseIdOf(from) === undefined ? "image" : "base",
    };
  }

  /** G11: stops process group `pgid` (TERM, then KILL after `STOP_GRACE_SECONDS`); false when it was gone or nothing runs. */
  async stopProcessGroup(pgid: number, members: ReadonlyArray<number>): Promise<boolean> {
    if (this.#isDestroyed()) return false;
    const graceMs = STOP_GRACE_SECONDS * 1000;
    return stopGroupInRunningContainer(this.ctx.container, pgid, members, graceMs);
  }

  /** G11 (review M4): a configured `localhost` preview URL's web probe, on this Container only while it runs; not use. */
  async probePort(port: number, path: string): Promise<PortProbe | null> {
    if (this.#isDestroyed()) return null;
    return (await probeRunningPort(this.ctx.container, port, path, PORT_PROBE_MS)) ?? null;
  }

  /** What holds the running Container from the idle stop and a reclaim (`containerHolds.ts`). */
  #holdSources(): HoldSources {
    return {
      running: this.#running,
      terminals: this.#terminals,
      agentHost: this.#agentHost,
      ownerPreviewInput: this.#ownerPreviewInput,
      processes: this.#processes,
      previewHold: () => this.#previewHold(),
    };
  }

  /**
   * An idle stop or a reclaim, once decided: t3's and the agent's open Terminals end first, each naming the hold it was
   * past, as `#terminalHold` applies it (SPI-1431, `endTerminalsPastHolds`). The holds go to the stop's log.
   */
  #endTerminalsPastHolds(): AppliedHolds {
    return endTerminalsPastHolds(
      { terminals: this.#terminals, agentHost: this.#agentHost, agentTerminals: this.#agentTerminals },
      this.#terminalHold(),
    );
  }

  /** The Terminals' holds the running Container started with (SPI-1317); the defaults before one started. */
  #terminalHolds(): TerminalHold {
    return terminalHoldsOf(this.ctx.storage.kv.get<ContainerLaunch>(LAUNCH_KEY));
  }

  /** The busy and prompt holds (SPI-1317): the stage's overrides win, else the launch's. */
  #terminalHold(): TerminalHold {
    return terminalHoldOf(this.#terminalHolds(), {
      busyHoldMs: this.env.T3FLARE_TERMINAL_IDLE_MS,
      promptHoldMs: this.env.T3FLARE_TERMINAL_PROMPT_IDLE_MS,
    });
  }

  #shownLaunch(): ReturnType<typeof shownLaunch> | null {
    const launch = this.ctx.storage.kv.get<ContainerLaunch>(LAUNCH_KEY);
    return launch === undefined ? null : shownLaunch(launch);
  }

  /**
   * Before a Terminal's or a CLI process's spawn: the running Container's steps have ended (`readyForSpawn`), joined
   * while they run and run again after an exec failure; a refusal refuses the spawn. No command and no connect: the
   * runtime is computer's stored one (`spawnRuntime`), falling back to the last connect's when the key is cleared.
   */
  async #ensureSteps(): Promise<void> {
    await readyForSpawn({
      running: () => this.containerRunning(),
      runtime: () => this.#currentRuntime(),
      ensure: (runtime) => this.#steps.ensure(runtime),
      refuses: () => this.#containerSetup.refuses(),
      log: (event) => console.log(JSON.stringify({ ...event, workspace: this.#workspaceId() ?? null })),
    });
  }

  /** What a command cut off before it started waited for (computer-env's message): a once-per-Container step. */
  containerStartingNote(): string | undefined {
    return this.#waitingForBase ? "waiting for the Base build to run the Image setup" : this.#steps.doing();
  }

  /** Whether the Container runs, and the budget's view. */
  async containerState(): Promise<{
    readonly running: boolean;
    readonly leased: boolean;
    readonly lastUse: number | null;
    readonly startedAt: number | null;
    readonly launch: ReturnType<typeof shownLaunch> | null;
    /** The current Container's Global mise lay-down (its answer, never the text). */
    readonly globalMise: GlobalMiseState | null;
    /** The current Container's setup (its exit, never its output: that goes to the Environment DO's Status). */
    readonly containerSetup: ContainerSetupState | null;
    readonly globalMiseAfterSetup: GlobalMiseState | null;
  }> {
    const stored = await this.ctx.storage.get([LEASED_KEY, LAST_USE_KEY, STARTED_AT_KEY]);
    const storedLastUse = stored.get(LAST_USE_KEY);
    const storedStartedAt = stored.get(STARTED_AT_KEY);
    return {
      running: this.containerRunning(),
      leased: stored.get(LEASED_KEY) === true,
      lastUse: this.#lastUse ?? (typeof storedLastUse === "number" ? storedLastUse : null),
      startedAt: typeof storedStartedAt === "number" ? storedStartedAt : null,
      launch: this.#shownLaunch(),
      globalMise: this.#globalMise.state() ?? null,
      containerSetup: this.#containerSetup.state() ?? null,
      globalMiseAfterSetup: this.#globalMiseAfterSetup.state() ?? null,
    };
  }

  /** Stops the Container now and releases its lease. */
  async stopContainer(): Promise<void> {
    this.#stopping = true;
    try {
      this.#preparedStart = undefined;
      if (this.ctx.container?.running === true) {
        // CLI processes end first (they flush their session files), then the writes not yet pulled come into the DO.
        const stopped = await this.#processes.stopAll().catch(() => 0);
        const pulled = await this.#terminalSync.pullNow().catch(() => -1);
        if (pulled === -1)
          console.warn(
            JSON.stringify({
              t3flare: "container-stop-pull-failed",
              workspace: this.#workspaceId() ?? null,
              stopped,
            }),
          );
        if (stopped > 0)
          console.log(
            JSON.stringify({
              t3flare: "container-stop-cli",
              workspace: this.#workspaceId() ?? null,
              processes: stopped,
              pulled,
            }),
          );
        await this.ctx.container.destroy();
      }
      this.#terminals.containerStopped();
      this.#agentHost.containerStopped();
      this.#agentTerminals.containerStopped();
      this.#processes.containerStopped();
      this.#ownerPreviewInput.containerStopped();
      this.#expireTimer.clear();
      this.#sandbox = undefined;
      this.#syncedRuntime = undefined;
      this.#skillsLockedRuntime = undefined;
      this.#workspaceTouchedOnContainer = false;
      this.#leaseUntil = undefined;
      this.#leaseRenewedAt = undefined;
      await this.#release();
      await this.#compactor.onContainerStopped();
    } finally {
      this.#stopping = false;
    }
  }

  async #release(): Promise<void> {
    this.#leaseUntil = undefined;
    this.#leaseRenewedAt = undefined;
    await this.#budget().release(this.ctx.id.toString());
    await this.ctx.storage.delete([LEASED_KEY, STARTED_AT_KEY]);
  }

  #shouldRenewLease(now: number): boolean {
    if (this.#leaseUntil === undefined || this.#leaseRenewedAt === undefined) return true;
    const leaseWindow = this.#leaseUntil - this.#leaseRenewedAt;
    const renewMargin = Math.min(RENEW_EVERY_MS, Math.max(1_000, Math.floor(leaseWindow / 2)));
    return now >= this.#leaseUntil - renewMargin;
  }

  /** The stopping Container's memory peak and CPU time from its cgroup, and how long it ran (cost audit F2). */
  async #usage(): Promise<{
    readonly memoryPeakBytes: number | null;
    readonly cpuUsageUsec: number | null;
    readonly ranMs: number | null;
  }> {
    const startedAt = await this.ctx.storage.get<number>(STARTED_AT_KEY);
    const read = await this.exec({ script: USAGE_SCRIPT, passive: true, onlyIfRunning: true, timeoutMs: 10_000 }).catch(
      () => undefined,
    );
    const number = (pattern: RegExp) => {
      const match = read === undefined ? null : pattern.exec(read.stdout);
      return match === null ? null : Number(match[1]);
    };
    return {
      memoryPeakBytes: number(/^peak (\d+)$/m),
      cpuUsageUsec: number(/^usage_usec (\d+)$/m),
      ranMs: startedAt === undefined ? null : Date.now() - startedAt,
    };
  }

  /** Idle stop and the budget lease's renewal: the object's one alarm. */
  override async alarm(): Promise<void> {
    this.#cachedAlarmAt = null;
    if (this.#isBuilder()) return this.#baseBuild().alarm();
    if (this.#isAuthRunner()) return this.#authRunner().alarm();
    if (this.#isDestroyed()) return;
    if (!this.containerRunning()) {
      if ((await this.ctx.storage.get<boolean>(LEASED_KEY)) === true) await this.#release();
      return;
    }
    // A closed Workspace's Container running anyway (a path that bypassed the gate): stopped, not renewed.
    if (this.#gate.closed()) {
      console.warn(JSON.stringify({ t3flare: "container-closed-running", workspace: this.#workspaceId() ?? null }));
      // A failed stop tries again in 30 s rather than leave the Container running unwatched (not every second, as the
      // idle schedule would for a Workspace past its idle time).
      await this.stopContainer().catch(async () => await this.#setAlarm(this.now() + 30_000));
      return;
    }
    await this.#terminals.expire().catch(() => undefined);
    await this.#processes.expire().catch(() => undefined);
    await this.#processes.killOrphans().catch(() => undefined);
    // SPI-1382: a git run whose Environment restarted is ended, else it holds the Container until its week's backstop.
    const environment = environmentStub(this.env.ENVIRONMENT);
    await dropOrphanedRuns(this.#runCancels, () => environment.environmentEpoch());
    await this.#sweepSecretFiles();
    const storedLastUse = await this.#readLastUse();
    const lastUse = storedLastUse ?? 0;
    const held = idleStopHeld(this.#holdSources(), this.#terminalHold());
    if (!this.#stopping && this.#running === 0 && !held && this.now() - lastUse >= this.#idleMs()) {
      const usage = await this.#usage();
      if (this.#isDestroyed() || this.#stopping) return;
      if (!this.containerRunning()) {
        if ((await this.ctx.storage.get<boolean>(LEASED_KEY)) === true) await this.#release();
        return;
      }
      // Re-verify idle invariants after `#usage()` (which can yield up to 10 s) before ending terminals or stopping.
      const currentLastUse = this.#lastUse ?? lastUse;
      const stillHeld = idleStopHeld(this.#holdSources(), this.#terminalHold());
      if (this.#running === 0 && !stillHeld && this.now() - currentLastUse >= this.#idleMs()) {
        const applied = this.#endTerminalsPastHolds();
        console.log(
          JSON.stringify({
            t3flare: "container-idle-stop",
            workspace: this.ctx.id.toString(),
            ...applied,
            ...usage,
          }),
        );
        await this.stopContainer();
        return;
      }
    }
    this.#compactor.maybeCompactOnline();
    // A step whose exec failed, or that never ran (only passive reads connected), runs here, not awaited, whoever
    // calls next (ADR-0032's Global mise config refinement, ADR-0047 §7).
    if (this.#steps.catchUp(this.#runtime))
      console.log(JSON.stringify({ t3flare: "container-steps-catch-up", workspace: this.#workspaceId() ?? null }));
    const now = this.now();
    if (this.#shouldRenewLease(now)) {
      const renewed = await this.#budget().renew(this.ctx.id.toString());
      if (renewed.ok) {
        this.#leaseUntil = renewed.until;
        this.#leaseRenewedAt = now;
      } else {
        this.#leaseUntil = undefined;
        this.#leaseRenewedAt = undefined;
        console.warn(JSON.stringify({ t3flare: "container-lease-lost", reason: renewed.reason }));
      }
    }
    await this.#scheduleAlarm(this.#lastUse ?? storedLastUse ?? now);
  }

  /** computer's Workspace RPC (`getWorkspace()`, the Worker Shell's proxy): the caller disposes the stub. */
  async __getWorkspaceStub(): Promise<WorkspaceStub> {
    this.#alive();
    await this.#ready();
    this.#compactor.noteStubIssued();
    return this.#workspace.stub();
  }

  /**
   * The Container's egress and computerd's callbacks reach the backend through the object's fetch; the credential
   * helper's token request (`CREDENTIAL_PATH`) is answered here.
   */
  override async fetch(request: Request): Promise<Response> {
    // The Builder's and Auth runner's Containers have no computer.internal routes: nothing of a Workspace answers here.
    if (this.#isBuilder()) return new Response("t3flare: the Builder serves no requests", { status: 404 });
    if (this.#isAuthRunner()) return new Response("t3flare: the Auth runner serves no requests", { status: 404 });
    if (this.#isDestroyed()) return new Response("t3flare: this Workspace was deleted", { status: 410 });
    if (new URL(request.url).pathname === CREDENTIAL_PATH) return this.#credential(new URL(request.url));
    return this.#container.handleFetch(request);
  }

  /** This Workspace's id: the object's name, or the one the Environment told it (`clone`, `ensureCredentialHelper`). */
  #workspaceId(): string | undefined {
    return this.ctx.id.name ?? this.ctx.storage.kv.get<string>(WORKSPACE_ID_KEY);
  }

  #rememberId(id: string | undefined): void {
    if (id !== undefined && id !== "") this.ctx.storage.kv.put(WORKSPACE_ID_KEY, id);
  }

  /**
   * The model relay's check (SPI-1167), from `WorkspaceProxy`: the model handle names a live CLI process of this
   * Workspace configured for the endpoint (`authorizeModelRelay`), and the Environment gives the
   * endpoint's target with its credential. The credential is remembered by hash for the sync guard, never kept or
   * logged; `WorkspaceProxy` sends the request and logs it. Never logs the handle.
   */
  async modelRelay(input: ModelRelayAsk): Promise<ModelRelayGrant> {
    return authorizeModelRelay(input, {
      workspace: this.#workspaceId() ?? null,
      destroyed: this.#isDestroyed(),
      caller: (handle) => this.#processes.modelCaller(handle),
      target: (endpointId) => environmentStub(this.env.ENVIRONMENT).modelRelayTarget({ endpointId }),
      remember: (endpointId, key) => this.#endpointKeys.remember(endpointId, key),
    });
  }

  /**
   * OpenCode Console direct refresh bridge (ADR-0051), from `WorkspaceProxy`: validates the per-process Console
   * Handle (`opencodeConsoleCaller`, rejecting model-relay handles and exited processes) and requests a deduped
   * forced refresh from the Environment DO's single-flight OpenCode broker.
   */
  async opencodeConsoleRefresh(input: { readonly handle: string }): Promise<OpenCodeConsoleRefreshAnswer> {
    return authorizeOpenCodeConsoleRefresh(input, {
      destroyed: this.#isDestroyed(),
      caller: (handle) => this.#processes.opencodeConsoleCaller(handle),
      directAccess: ({ instanceId }) =>
        environmentStub(this.env.ENVIRONMENT).opencodeDirectAccess({ instanceId, force: true }),
    });
  }

  /**
   * The credential helper's request (ADR-0013): the Workspace's one-repo token (`contents: write`; `workflows` only for
   * an opted-in Workspace), only for the current helper (`v=2`) asking about `https://github.com` (an older helper in a
   * repo's `.git/config` asks without them, and gets nothing). Owner, 2026-11-12, back to stock: no push gateway.
   */
  async #credential(url: URL): Promise<Response> {
    const id = this.#workspaceId();
    if (id === undefined) return new Response("", { status: 404 });
    const params = url.searchParams;
    if (
      params.get("v") !== CREDENTIAL_HELPER_VERSION ||
      params.get("protocol") !== "https" ||
      params.get("host") !== "github.com"
    ) {
      console.warn(
        JSON.stringify({
          t3flare: "git-credential-refused",
          workspace: id,
          why: "not the current helper, or not https://github.com",
        }),
      );
      return new Response("", { status: 403, headers: { "cache-control": "no-store" } });
    }
    try {
      if (this.#token === undefined || this.#token.expiresAt - Date.now() < TOKEN_RENEW_MS) {
        const minted = await environmentStub(this.env.ENVIRONMENT).workspaceToken(id);
        this.#token =
          minted.token === null
            ? undefined
            : { token: minted.token, expiresAt: minted.expiresAt ?? Date.now() + 30 * 60_000 };
        if (minted.token !== null) await this.#rememberToken(minted.token);
      }
      const token = this.#token?.token ?? null;
      console.log(JSON.stringify({ t3flare: "git-credential", workspace: id, granted: token !== null }));
      return new Response(token ?? "", {
        status: token === null ? 404 : 200,
        headers: { "cache-control": "no-store" },
      });
    } catch (error) {
      console.warn(JSON.stringify({ t3flare: "git-credential-failed", workspace: id, error: String(error) }));
      return new Response("", { status: 503 });
    }
  }

  /**
   * Test stages only (SPI-1333's acceptance): the next start from a Base snapshot, fresh or picked again for a new
   * Container while one runs, hands the platform `snapshotId` in its place (a bogus one is refused as an expired one is), once, and reports the refusal for the real one, so the
   * Builder marks it gone and builds again. Null clears it.
   */
  faultBaseSnapshot(input: { readonly snapshotId: string | null }): { readonly armed: string | null } {
    if (this.env.T3FLARE_FAULTS !== "1") throw new Error("t3flare: faults answer on test stages only");
    if (input.snapshotId === null) this.ctx.storage.kv.delete(BASE_FAULT_KEY);
    else this.ctx.storage.kv.put(BASE_FAULT_KEY, String(input.snapshotId));
    return { armed: input.snapshotId === null ? null : String(input.snapshotId) };
  }

  /** The armed fault's snapshot id, taken once by the next start from a Base snapshot, fresh or not (test stages only). */
  #takeBaseFault(): string | undefined {
    if (this.env.T3FLARE_FAULTS !== "1") return undefined;
    const id = this.ctx.storage.kv.get<string>(BASE_FAULT_KEY);
    if (id !== undefined) this.ctx.storage.kv.delete(BASE_FAULT_KEY);
    return id;
  }

  /** Test stages only (step 4a M1's restart case): this object's abort, as an eviction does. */
  probeProcess(op: { readonly op: "abort" }): { readonly aborting: boolean; readonly epoch: number } {
    if (this.env.T3FLARE_FAULTS !== "1") throw new Error("t3flare: probes answer on test stages only");
    if (op.op !== "abort") throw new Error("t3flare: the only probe is abort");
    setTimeout(() => this.ctx.abort("t3flare: probe abort"), 0);
    return { aborting: true, epoch: this.#boot };
  }

  // ── The Builder (SPI-1332, ADR-0047) ──────────────────────────────────────────────────────────────────────────

  #base: BaseBuild | undefined;

  /** Which Builder this object is (`BUILDERS`): a reserved-name instance of this class, never a Workspace; else undefined. */
  #builderKind(): BuilderKind | undefined {
    return builderKindOf(this.ctx.id.name, this.ctx.storage.kv.get<unknown>(BUILDER_MARK_KEY));
  }

  #isBuilder(): boolean {
    return this.#builderKind() !== undefined;
  }

  /**
   * A Builder's RPCs are this object's only when it is that Builder; a Workspace, and the other Builder, refuse them.
   * Marks this object as that Builder (`BUILDER_MARK_KEY`), so its alarm drives the build when `ctx.id.name` is not given.
   */
  #becomeBuilder(kind: BuilderKind = "base"): BaseBuild {
    const name = this.ctx.id.name;
    if (name !== undefined && name !== BUILDERS[kind])
      throw new Error(
        kind === "base"
          ? "t3flare: only the Builder runs a Base build"
          : "t3flare: only the test Builder runs a Test base build",
      );
    if (this.ctx.storage.kv.get<string>(WORKSPACE_ID_KEY) !== undefined)
      throw new Error("t3flare: a Workspace is never the Builder");
    if (this.#isAuthRunner()) throw new Error("t3flare: the Auth runner is never the Builder");
    const marked = builderKindOf(undefined, this.ctx.storage.kv.get<unknown>(BUILDER_MARK_KEY));
    if (marked !== undefined && marked !== kind) throw new Error("t3flare: this object is the other Builder");
    if (marked === undefined) this.ctx.storage.kv.put(BUILDER_MARK_KEY, builderMark(kind));
    return this.#baseBuild();
  }

  #baseBuild(): BaseBuild {
    // The test Builder (SPI-1334) runs the same machine with `test` on, and reports to the test's own record.
    const test = this.#builderKind() === "test";
    this.#base ??= new BaseBuild(
      {
        container: platformContainer(this.ctx),
        storage: this.ctx.storage.kv,
        image: () => workspaceImage(this.ctx.container),
        inputs: async () => {
          const image = workspaceImage(this.ctx.container);
          if (image === undefined) throw new Error("t3flare: no Workspace image here");
          // The read a Container start takes: secret Variables opened (ADR-0046 §2).
          // Read against this Worker's schema, as `takeEnvironment` reads a start's.
          const answer = await environmentStub(this.env.ENVIRONMENT).environmentSettings({ reader: "builder" });
          return { settings: resolveEnvironment({ revision: answer.revision, settings: answer }), image };
        },
        setAlarm: async (at) => await this.#setAlarm(Math.max(at, this.now())),
        waitUntil: (promise) => this.ctx.waitUntil(promise),
        report: (record) => {
          const environment = environmentStub(this.env.ENVIRONMENT);
          this.ctx.waitUntil(
            (test ? environment.noteTestBaseBuild(record) : environment.noteBaseBuild(record)).then(
              () => undefined,
              () => undefined,
            ),
          );
        },
        lease: {
          acquire: async (budget) => await this.#budget().acquire(this.ctx.id.toString(), budget),
          release: async () => await this.#budget().release(this.ctx.id.toString()),
        },
        now: () => Date.now(),
        random: (bytes) => crypto.getRandomValues(new Uint8Array(bytes)),
        log: (event) => console.log(JSON.stringify(event)),
      },
      { commandEnv: COMMAND_ENV },
      { test },
    );
    return this.#base;
  }

  /**
   * The Base snapshot's record (ADR-0047 §4), what a Workspace's start and the Settings page read; or, on the test Builder,
   * the last Test base build's (SPI-1334), which the Environment DO reads again when a report of its end went missing.
   */
  async builderRecord(): Promise<BaseBuildRecord> {
    return this.#becomeBuilder(this.#builderKind() ?? "base").record();
  }

  /**
   * A trigger (ADR-0047 §5): the settings a Base build reads changed, or the Environment booted. The Builder reads the
   * settings itself, as a Container start does, and builds their key when it has no Base snapshot.
   */
  async builderPoke(input: { readonly reason: string }): Promise<BaseBuildRecord> {
    return this.#becomeBuilder().poke(reasonOf(input));
  }

  /** The Owner's Rebuild, or an agent's (`rebuild_base`): builds the current key again; a build under way goes on. */
  async builderRebuild(input: { readonly reason: string }): Promise<BaseBuildRecord> {
    return this.#becomeBuilder().poke(reasonOf(input), { force: true });
  }

  /**
   * A Test base build (SPI-1334, ADR-0047 §8), on the test Builder (`BUILDERS.test`): runs `imageSetup`, proposed and not
   * saved, with the saved rest of the settings; a test under way is canceled. Its snapshot is never the Base snapshot.
   */
  async builderTest(input: { readonly imageSetup: string; readonly reason: string }): Promise<BaseBuildRecord> {
    return this.#becomeBuilder("test").test(proposedSetup(input.imageSetup), reasonOf(input));
  }

  /**
   * Stages a candidate in-place CLI update in the Builder without mutating committed `good`/`current` (ADR-0054 #385).
   */
  async builderStageCliUpdate(input: {
    readonly updateId: string;
    readonly override: BuilderCliOverride;
    readonly reason: string;
  }): Promise<StagedCliBuildStatus> {
    return this.#becomeBuilder().stageCliUpdate({
      updateId: String(input.updateId),
      override: input.override,
      reason: reasonOf(input),
    });
  }

  /** Status of a staged in-place CLI update in the Builder (ADR-0054 #385). */
  async builderStagedCliStatus(input: { readonly updateId: string }): Promise<StagedCliBuildStatus> {
    return this.#becomeBuilder().stagedCliStatus(String(input.updateId));
  }

  /** Promotes a proved staged CLI update snapshot into `good`/`current` after `EnvironmentDO` commits (ADR-0054 #385). */
  async builderCommitCliUpdate(input: { readonly updateId: string }): Promise<BaseBuildRecord> {
    return this.#becomeBuilder().commitCliUpdate(String(input.updateId));
  }

  /**
   * A Workspace's start (SPI-1333): it found no Base snapshot for its key (`missing`), the platform refused the one it
   * started from (`refused`, gone: built again), or a Container started from it (`restored`, SPI-1359: good 29 days from
   * now).
   */
  async builderReport(
    input:
      | { readonly kind: "missing" }
      | { readonly kind: "refused"; readonly id: string }
      | { readonly kind: "restored"; readonly id: string },
  ): Promise<BaseBuildRecord> {
    const builder = this.#becomeBuilder();
    if (input.kind === "restored") return builder.restored(String(input.id));
    return input.kind === "refused"
      ? builder.refused(String(input.id), "a start from the Base snapshot failed")
      : builder.missing("a start found no Base snapshot for its settings");
  }

  // ── The Auth runner (ADR-0051 §3, SPI-1461) ───────────────────────────────────────────────────────────────────

  #auth: AuthRunner | undefined;

  /** Whether this object is the Auth runner (`AUTH_RUNNER`): a reserved-name instance of this class, never a Workspace. */
  #isAuthRunner(): boolean {
    return isAuthRunnerOf(this.ctx.id.name, this.ctx.storage.kv.get<unknown>(AUTH_RUNNER_MARK_KEY));
  }

  /**
   * The Auth runner's RPCs belong to `AUTH_RUNNER` alone; a Workspace or Builder refuses them. Marks this object so
   * its 6-minute cleanup alarm knows it even when `ctx.id.name` is absent after a DO reset.
   */
  #becomeAuthRunner(): AuthRunner {
    const name = this.ctx.id.name;
    if (name !== undefined && name !== AUTH_RUNNER) {
      throw new Error("t3flare: only the Auth runner runs CLI sign-in operations");
    }
    if (this.ctx.storage.kv.get<string>(WORKSPACE_ID_KEY) !== undefined) {
      throw new Error("t3flare: a Workspace is never the Auth runner");
    }
    if (this.#isBuilder()) {
      throw new Error("t3flare: a Builder is never the Auth runner");
    }
    if (this.ctx.storage.kv.get<unknown>(AUTH_RUNNER_MARK_KEY) !== true) {
      this.ctx.storage.kv.put(AUTH_RUNNER_MARK_KEY, true);
    }
    return this.#authRunner();
  }

  #authRunner(): AuthRunner {
    this.#auth ??= new AuthRunner({
      container: platformAuthRunnerContainer(this.ctx),
      storage: this.ctx.storage.kv,
      image: () => workspaceImage(this.ctx.container),
      builder: {
        record: () => this.#builderStub().builderRecord(),
        refused: (id) => this.#reportToBuilder({ kind: "refused", id }),
        restored: (id) => this.#reportToBuilder({ kind: "restored", id }),
      },
      waitUntil: (promise) => this.ctx.waitUntil(promise),
      setAlarm: async (at) => await this.#setAlarm(Math.max(at, this.now())),
      deleteAlarm: async () => await this.#deleteAlarm(),
      epoch: this.#boot,
      now: () => Date.now(),
      log: (event) => console.log(JSON.stringify(event)),
    });
    return this.#auth;
  }

  /** Starts a one-shot interactive CLI auth/sign-out/refresh process in the Auth runner Container. */
  async authRunnerStart(input: AuthRunnerStartInput): Promise<AuthRunnerStartAnswer> {
    return this.#becomeAuthRunner().start(input);
  }

  /** Delivers ordered stdin bytes (or EOF when `data` is null) to the active Auth runner process. */
  async authRunnerInput(key: string, seq: number, data: Uint8Array | null): Promise<ProcessInputAnswer> {
    return this.#becomeAuthRunner().input(key, seq, data);
  }

  /** Long-polls stdout/stderr/exit frames of the active Auth runner process over the Process channel protocol. */
  async authRunnerRead(input: ProcessReadInput): Promise<ProcessReadAnswer> {
    return this.#becomeAuthRunner().read(input);
  }

  /** Signals (TERM then KILL) the active Auth runner process. */
  async authRunnerSignal(key: string): Promise<ProcessAnswer> {
    return this.#becomeAuthRunner().signal(key);
  }

  /**
   * Authenticated loopback callback-forwarding RPC: validates `http://127.0.0.1:<port>/…` (`port >= 1024`, no
   * credentials or fragment) and sends a proxy-free local `GET` inside the running Auth runner Container.
   */
  async authRunnerForwardCallback(input: AuthRunnerCallbackInput): Promise<AuthRunnerCallbackAnswer> {
    return this.#becomeAuthRunner().forwardCallback(input);
  }

  /** Reads captured opaque auth files once the Auth runner process exits, clearing them from memory on delivery. */
  authRunnerResult(key: string): AuthRunnerResultAnswer {
    return this.#becomeAuthRunner().result(key);
  }

  /** Stops the active Auth runner process, destroys its Container in `finally`, and wipes in-memory captured files. */
  async authRunnerStop(key?: string): Promise<void> {
    return this.#becomeAuthRunner().stop(key);
  }

  /** Points the repo's git credentials at `CREDENTIAL_HELPER` (repos cloned before it existed). */
  async ensureCredentialHelper(id?: string): Promise<ExecResult> {
    this.#alive();
    this.#rememberId(id);
    return this.exec({
      script: `git config credential.helper ${shellWord(CREDENTIAL_HELPER)} && git config --get credential.helper`,
      cwd: REPO_ROOT,
    });
  }
}
