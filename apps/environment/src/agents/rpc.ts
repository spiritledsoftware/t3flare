// The environment Worker's view of the agents Worker's Durable Objects (ADR-0014): their RPC methods, typed here so
// this Worker never imports the agents Worker's code (which is typed against the Workers globals, not Node's).
import type {
  BaseBuildRecord,
  BuilderCliOverride,
  ContainerInstance,
  StagedCliBuildStatus,
} from "@t3flare/harness-registry";
import type { EndpointTextAnswer, EndpointTextRequest } from "@t3flare/models/endpoints";
import type { PortScan } from "@t3flare/sandbox-image/ports";
import type { CliAgent, PromptTemplate, SkillDiscovery } from "@t3flare/skills";
import type {
  AbortInput,
  AnswerInput,
  EndpointFailureRecord,
  ForkAnswer,
  ForkInput,
  OpenAnswer,
  OpenInput,
  RollbackAnswer,
  RollbackInput,
  SessionState,
  SnapshotInput,
  SteerInput,
  SubmitTurnInput,
} from "@t3flare/session-protocol";
import type {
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

/** One file operation of the Workspace DO's (`fs`); paths inside the Workspace. */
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
  | { readonly op: "find"; readonly path: string; readonly pattern?: string; readonly limit?: number }
  /** SPI-1364: every entry under `path`, cut to fit `maxBytes` of a DO RPC answer (`fitFoundEntries`), the cut stated. */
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

export interface ExecInput {
  readonly script: string;
  readonly backend?: "container" | "worker-shell";
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly stdin?: string;
  readonly timeoutMs?: number;
  /**
   * SPI-1364: the output whole, none of it saved in the Workspace's files, for a script that bounds its own; else
   * computer's default, which keeps only the last 2,000 lines or 64 KiB of each stream, without a word.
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

export interface WorkspaceRpc {
  fs(op: FsOp): Promise<FsAnswer<unknown>>;
  git(run: GitRun): Promise<GitAnswer>;
  /** SPI-1364: ends the git run `runId` t3 gave up on; whether it was running. */
  cancelRun(runId: string): Promise<boolean>;
  /** SPI-1324: `timeoutMs`, the checkpoint time limit (`checkpointMinutes`) in ms; absent, the Workspace DO's default. */
  checkpoint(op: CheckpointOp, options?: { readonly timeoutMs?: number }): Promise<CheckpointAnswer>;
  ensureCredentialHelper(id?: string): Promise<ExecResult>;
  killExecs(
    execIds: ReadonlyArray<string>,
  ): Promise<{ readonly running: boolean; readonly signalled: number; readonly survivors: number }>;
  /** G11: the Container's listeners; never starts it, not use. */
  listeners(): Promise<{ readonly running: boolean; readonly scan: PortScan | null }>;
  /**
   * SPI-1448: the Owner worked in one of the Workspace's preview tabs: Workspace input, which holds the running
   * Container on its own, as Terminal input does (`preview/previewInput.ts`). Never starts it: true when noted on the
   * running Container, false, noting nothing, when none runs.
   */
  noteOwnerPreviewInput(): Promise<boolean>;
  /** The Settings page's Files column (ADR-0044 §1): the DO's storage size and whether its Container runs; never starts it. */
  usage(): Promise<{
    readonly bytes: number;
    readonly containerRunning: boolean;
    readonly startedFrom?: "base" | "image";
  }>;
  /** G11: stops one process group in the Container (TERM, then KILL); false when gone or not running. */
  stopProcessGroup(pgid: number, members: ReadonlyArray<number>): Promise<boolean>;
  /** G11: a configured `localhost` preview URL's web probe on the Container's port; never starts it, not use. */
  probePort(
    port: number,
    path: string,
  ): Promise<{ readonly status: number; readonly contentType: string | null; readonly location: string | null } | null>;
  clone(input: CloneInput): Promise<GitAnswer>;
  /** SPI-1436: makes the empty repo folder of a Workspace the Environment registered; provisioning, so a purged one is made again. */
  makeEmpty(input: { readonly id: string }): Promise<FsAnswer<null>>;
  info(): Promise<ProvisionInfo>;
  exec(input: ExecInput): Promise<ExecResult>;
  /** The Container's state, with when it started and what it started with (ADR-0032), null while it never has. */
  containerState(): Promise<{
    readonly running: boolean;
    readonly leased: boolean;
    readonly lastUse: number | null;
    readonly startedAt: number | null;
    readonly launch: {
      readonly size: string;
      readonly instance: ContainerInstance;
      readonly idleMs: number;
      readonly budget?: number;
      readonly revision: number;
      /** What it started from (SPI-1333): the Base snapshot's id and key, or the Workspace image and why. */
      readonly from?:
        | { readonly base: { readonly snapshotId: string; readonly key: string } }
        | { readonly image: { readonly why: string } };
    } | null;
  }>;
  stopContainer(): Promise<void>;
  /** The Builder's (SPI-1332): the Base snapshot's record, a trigger, the Owner's or an agent's Rebuild. */
  builderRecord(): Promise<BaseBuildRecord>;
  builderPoke(input: { readonly reason: string }): Promise<BaseBuildRecord>;
  builderRebuild(input: { readonly reason: string }): Promise<BaseBuildRecord>;
  /** Staged in-place CLI update RPCs on `BUILDERS.base` (ADR-0054 #385). */
  builderStageCliUpdate(input: {
    readonly updateId: string;
    readonly override: BuilderCliOverride;
    readonly reason: string;
  }): Promise<StagedCliBuildStatus>;
  builderStagedCliStatus(input: { readonly updateId: string }): Promise<StagedCliBuildStatus>;
  builderCommitCliUpdate(input: { readonly updateId: string }): Promise<BaseBuildRecord>;
  /** The test Builder's (SPI-1334): a Test base build of a proposed Image setup. */
  builderTest(input: { readonly imageSetup: string; readonly reason: string }): Promise<BaseBuildRecord>;
  /** The Auth runner's (ADR-0051 §3, SPI-1461): one-shot interactive CLI sign-in, sign-out, or model refresh. */
  authRunnerStart(input: AuthRunnerStartInput): Promise<AuthRunnerStartAnswer>;
  authRunnerInput(key: string, seq: number, data: Uint8Array | null): Promise<ProcessInputAnswer>;
  authRunnerRead(input: ProcessReadInput): Promise<ProcessReadAnswer>;
  authRunnerSignal(key: string): Promise<ProcessAnswer>;
  authRunnerForwardCallback(input: AuthRunnerCallbackInput): Promise<AuthRunnerCallbackAnswer>;
  authRunnerResult(key: string): Promise<AuthRunnerResultAnswer>;
  authRunnerStop(key?: string): Promise<void>;
  /** A tombstone: no later start, a start under way waited out, then stopped and released; throws if it still runs. */
  closeContainer(): Promise<{ readonly stopped: true }>;
  /** A tombstone restored: its Container may start again. */
  reopenContainer(): Promise<void>;
  readText(path: string): Promise<string | null>;
  /**
   * SPI-1147: the Repo skills and Prompt templates of a thread in `cwd`, from the Workspace's own files; SPI-1151: with
   * `agent`, a CLI agent's Repo skills and commands, at its own roots; SPI-1148: `repoOnly` leaves out the Environment
   * skill set the Workspace holds (the Environment merges its own rows).
   */
  skills(cwd: string, agent?: CliAgent, options?: { readonly repoOnly?: boolean }): Promise<SkillDiscovery>;
  prompts(cwd: string, agent?: CliAgent): Promise<ReadonlyArray<PromptTemplate>>;
  /** SPI-1148: takes the Environment skill set from the Environment DO when `hash` differs from the one held. */
  takeEnvironmentSkills(
    hash: string,
  ): Promise<{ readonly taken: boolean; readonly hash: string; readonly error?: string; readonly container?: unknown }>;
  writeText(path: string, text: string): Promise<void>;
  /**
   * Patch 0011: t3's secret file `name`, where the Container's commands read it (`secretFiles.ts`): its path when there,
   * else written from `text`; `missing` when it is not there and no `text` was given.
   */
  placeSecretFile(input: {
    readonly name: string;
    readonly text?: string;
  }): Promise<{ readonly path: string } | { readonly missing: true } | { readonly refused: string }>;
  worktreeClone(input: {
    readonly id: string;
    readonly url: string | null;
    readonly parent?: string;
    /** SPI-1324: the clone time limit (`cloneMinutes`) in ms; absent, the Workspace DO's default. */
    readonly timeoutMs?: number;
  }): Promise<{ readonly ok: boolean; readonly tips: ReadonlyArray<string>; readonly error?: string }>;
  worktreeBundle(input: {
    readonly ref: string;
    readonly tips: ReadonlyArray<string>;
    readonly name: string;
    readonly extraRefs?: ReadonlyArray<string>;
    /** SPI-1324: the checkpoint time limit (`checkpointMinutes`) in ms; absent, the Workspace DO's default. */
    readonly timeoutMs?: number;
  }): Promise<{
    readonly ok: boolean;
    readonly commit?: string;
    readonly bundle?: string | null;
    readonly config?: ReadonlyArray<string>;
    readonly error?: string;
  }>;
  worktreeFinish(input: {
    readonly parent: string;
    readonly bundle: string | null;
    readonly ref: string;
    readonly commit: string;
    readonly config: ReadonlyArray<string>;
    readonly detach?: boolean;
    readonly noCheckout?: boolean;
    readonly carryBranches?: ReadonlyArray<{ readonly branch: string; readonly commit: string }>;
    /** SPI-1324: the clone time limit (`cloneMinutes`) in ms; absent, the Workspace DO's default. */
    readonly timeoutMs?: number;
  }): Promise<{ readonly ok: boolean; readonly head?: string; readonly error?: string }>;
  destroy(): Promise<{ readonly destroyed: true }>;
  /** Reclaims unreferenced `dofs` SQLite blobs, manifests, and obsolete tombstones on stopped/tombstoned Workspaces. */
  compact?(options?: { readonly force?: boolean }): Promise<unknown>;
  /** SPI-1324: `timeoutMs`, the checkpoint time limit (`checkpointMinutes`) in ms; absent, the Workspace DO's default. */
  refTips(input?: {
    readonly timeoutMs?: number;
  }): Promise<{ readonly ok: boolean; readonly tips: ReadonlyArray<string>; readonly error?: string }>;
  carryOut(input: {
    readonly projectTips: ReadonlyArray<string>;
    /** SPI-1324: the checkpoint time limit (`checkpointMinutes`) in ms; absent, the Workspace DO's default. */
    readonly timeoutMs?: number;
  }): Promise<{
    readonly ok: boolean;
    readonly dirty: boolean;
    readonly carried: ReadonlyArray<{ readonly ref: string; readonly sha: string }>;
    readonly bundle: string | null;
    readonly error?: string;
  }>;
  carryIn(input: {
    readonly worktree: string;
    readonly bundle: string;
    readonly dir: string;
    readonly carried: ReadonlyArray<{ readonly ref: string; readonly sha: string }>;
    /** SPI-1324: the checkpoint time limit (`checkpointMinutes`) in ms; absent, the Workspace DO's default. */
    readonly timeoutMs?: number;
  }): Promise<{ readonly ok: boolean; readonly lines: ReadonlyArray<string>; readonly error?: string }>;
  seedProjectRoot(input: { readonly parent: string }): Promise<{
    readonly files: number;
    readonly bytes: number;
    readonly capped: boolean;
    readonly names: ReadonlyArray<string>;
  }>;
  worktreeHead(): Promise<{ readonly head: string | null; readonly branch: string | null }>;
  terminalOpen(input: TerminalOpenInput): Promise<TerminalAnswer>;
  terminalInput(key: string, data: string): Promise<TerminalAnswer>;
  terminalResize(key: string, cols: number, rows: number): Promise<TerminalAnswer>;
  terminalClose(key: string): Promise<TerminalAnswer>;
  terminalHeartbeat(keys: ReadonlyArray<string>): Promise<TerminalAnswer>;
  /** Step 4a: the process channel (agents/src/workspace/processHost.ts). */
  processStart(input: ProcessStartInput): Promise<ProcessStartAnswer>;
  processInput(key: string, seq: number, data: Uint8Array | null): Promise<ProcessInputAnswer>;
  processTurn(key: string, active: boolean): Promise<ProcessAnswer>;
  processSignal(key: string): Promise<ProcessAnswer>;
  processHeartbeat(keys: ReadonlyArray<string>): Promise<ProcessAnswer>;
  processRead(input: ProcessReadInput): Promise<ProcessReadAnswer>;
  /** SPI-1172: the process's last model relay answer this turn, classified (null: a success, or none). */
  processModelFailure(key: string): Promise<EndpointFailureRecord | null>;
  processState(): Promise<{
    readonly epoch: number;
    readonly processes: ReadonlyArray<unknown>;
    readonly pushes: number;
  }>;
  releaseIfIdle(): Promise<{ readonly released: boolean; readonly reason: string }>;
  /** Step 4a (plan §4.7): credentials in the DO's files (by value) and the Container (by hash); names and paths only. */
  leakCheck(input?: {
    readonly credentials?: ReadonlyArray<{ readonly name: string; readonly value: string }>;
    /** Credentials as their hashes only (a sign-in's tokens, SPI-1171): scanned for in the Container. */
    readonly patterns?: ReadonlyArray<{
      readonly name: string;
      readonly prefix: string;
      readonly length: number;
      readonly sha256: string;
    }>;
  }): Promise<{
    readonly do: ReadonlyArray<{ readonly name: string; readonly path: string }>;
    readonly container: unknown;
    readonly flagged: unknown;
    readonly notScanned?: ReadonlyArray<{ readonly name: string; readonly where: string }>;
  }>;
  /** Step 4a M0 P1, test stages only. */
  probeProcess(op: unknown): Promise<unknown>;
  /** SPI-1333, test stages only: the next fresh start uses `snapshotId` as its Base snapshot (null clears it). */
  faultBaseSnapshot(input: { readonly snapshotId: string | null }): Promise<{ readonly armed: string | null }>;
  /** Why a reclaim would leave the running Container alone now, or null (SPI-1150's stage check). */
  reclaimReason(): Promise<string | null>;
  terminalState(): Promise<{
    readonly epoch: string;
    readonly keys: ReadonlyArray<string>;
    readonly lastInput: number;
    readonly pushes: number;
    readonly sync: Readonly<Record<string, number>>;
  }>;
}

export interface SessionRpc {
  ping(echo: string): Promise<{ readonly session: string; readonly echo: string; readonly environment: unknown }>;
  open(input: OpenInput): Promise<OpenAnswer>;
  submitTurn(input: SubmitTurnInput): Promise<{ readonly submissionId: string }>;
  steer(input: SteerInput): Promise<{ readonly submissionId: string }>;
  abort(input: AbortInput): Promise<{ readonly aborted: boolean }>;
  /**
   * SPI-1164: a sign-in endpoint was signed out: the Session drops any token it holds for it, and stops its live turns
   * when they run on it (its own storage says which endpoint they run on).
   */
  endpointSignedOut(input: {
    readonly endpointId: string;
  }): Promise<{ readonly dropped: boolean; readonly stopped: boolean }>;
  answer(input: AnswerInput): Promise<{ readonly applied: boolean }>;
  snapshot(input?: SnapshotInput): Promise<SessionState>;
  /** G6 (SPI-987): the conversation back to before the first dropped turn. */
  rollback(input: RollbackInput): Promise<RollbackAnswer>;
  /** G6 (SPI-997): a new thread's Session seeded from the source Session's conversation. */
  fork(input: ForkInput): Promise<ForkAnswer>;
  dropTurns(): Promise<{ readonly dropped: number }>;
  diagnostics(): Promise<Readonly<Record<string, number>>>;
  proxyFault(input: {
    readonly fixture: string;
    readonly resetAt: number;
  }): Promise<{ readonly armed: { readonly fixture: string; readonly resetAt: number } }>;
  restart(): Promise<{ readonly restarting: true }>;
  destroy(): Promise<{ readonly destroyed: true }>;
  /** SPI-996: the owner's likely next message after an answered turn (t3's prompt suggestions); "" when none. */
  suggestPrompt(input: { readonly providerTurnId: string }): Promise<{ readonly text: string }>;
  /** Step 3: the T3 tools the Session offers and those its catalog left out (names only). */
  t3Tools(): Promise<{
    readonly tools: ReadonlyArray<string>;
    readonly left: ReadonlyArray<string>;
    readonly hash: string | null;
    readonly credential: boolean;
  }>;
}

export type LeaseAnswer =
  | { readonly ok: true; readonly until: number; readonly running: ReadonlyArray<string> }
  /** `max`: the budget the request was judged by (ADR-0032). */
  | { readonly ok: false; readonly reason: string; readonly running: ReadonlyArray<string>; readonly max?: number };

export interface BudgetRpc {
  /** `budget`: the Environment settings' Container budget, carried by a fresh start (ADR-0032). */
  acquire(holder: string, budget?: number): Promise<LeaseAnswer>;
  release(holder: string): Promise<void>;
  state(): Promise<{
    readonly max: number;
    readonly leases: ReadonlyArray<{ readonly holder: string; readonly until: number }>;
  }>;
}

/** A Durable Object namespace, as much of it as this Worker uses. */
export interface Namespace<T> {
  idFromName(name: string): unknown;
  idFromString?(id: string): unknown;
  get(id: unknown): T;
}

/** SPI-1163: the agents Worker's `EndpointTextGeneration` entrypoint, one pi-ai request on a Model endpoint's model. */
export interface EndpointTextGenerationRpc {
  generate(request: EndpointTextRequest): Promise<EndpointTextAnswer>;
}

export interface AgentsBindings {
  readonly SESSIONS?: Namespace<SessionRpc>;
  readonly WORKSPACES?: Namespace<WorkspaceRpc>;
  readonly CONTAINER_BUDGET?: Namespace<BudgetRpc>;
  readonly TEXT_GENERATION?: EndpointTextGenerationRpc;
}

export const byName = <T>(namespace: Namespace<T> | undefined, name: string, what: string): T => {
  if (namespace === undefined) throw new Error(`t3flare: the environment Worker has no ${what} binding`);
  return namespace.get(namespace.idFromName(name));
};
