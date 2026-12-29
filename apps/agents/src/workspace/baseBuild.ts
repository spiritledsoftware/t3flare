// The Base build (SPI-1332, ADR-0047 §1–§5): one run of the Image setup in the Builder, ending in a Base snapshot or a
// failure the Settings page shows. The Builder is one reserved-name instance of the Workspace DO's class
// (`BUILDERS.base`), which drives this machine over the platform's raw `ctx.container` (no computer Workspace).
//
// The machine is alarm-driven and kept in storage, so a deploy that resets the object loses no build:
//
//   starting → running → snapshotting → proving → ready
//          ↘          ↘              ↘          ↘ failed
//
// - starting: a lease when the Builder counts against the Container budget (retried on the alarm while refused); a
//   Container from the Workspace image with its entrypoint replaced (`sleep infinity`, so computerd never writes a store
//   into it), internet on; once an exec answers, the files are written and the run starts detached.
// - running: the alarm polls the run's exit file. The Image setup's time limit counts from the Container's start (a wait
//   for the budget, or for a canceled build's snapshot, is not in it), and covers the start and the run.
// - snapshotting: `snapshotContainer()` runs in the background (`waitUntil`) and records its result. Past the snapshot's
//   time limit the build is reported failed, but the Container is kept until the result comes, and a late result whose
//   key is still current goes on to the proof: a snapshot given up on early is lost (the platform keeps going).
// - proving: the Container is started again from the candidate with the image's own entrypoint; computerd running and a
//   command succeeding accept it (ADR-0047 §2). A refused start shows in `monitor()` within a second.
//
// A change of key while a build runs cancels it (its Container destroyed, or, mid-snapshot, once the snapshot ends) and
// builds the new key; while a late snapshot of the current key is still being taken, no trigger starts another build.
// The scheduled rebuild fires before the snapshot expires, and one that fails is retried on a backoff. Every step is
// bounded by its time limit, a step that keeps throwing included. Unit tests drive it over a fake container
// (apps/agents/test/baseBuild.test.ts).
//
// A Test base build (SPI-1334, ADR-0047 §8) is the same machine with `test` on, in the second Builder (`BUILDERS.test`,
// its own object, storage and Container, so a test never touches a real build): it runs a proposed Image setup, kept
// in its storage, with the saved rest of the settings. Its proved snapshot is its result alone, never the Base snapshot;
// it has no schedule, no backoff and no pokes, and a new test cancels one under way.
import {
  BASE_BUILD_TEXT_CHARACTERS,
  type BaseBuildFailure,
  type BaseBuildPhase,
  type BaseBuildRecord,
  type BaseSnapshot,
  type BuilderCliOverride,
  builderCliOverride,
  builderCliOverrides,
  builderInstance,
  cliOverridesSignature,
  compareSemverVersions,
  type ContainerInstance,
  BASE_RETRY_MINUTES,
  MAX_REBUILD_DAYS,
  type ResolvedEnvironment,
  SETUP_OUTPUT_KIB,
  STAGED_CLI_UPDATE_OUTPUT_BYTES,
  STAGED_CLI_UPDATE_TEXT_CHARACTERS,
  type StagedCliBuildStatus,
  type StagedCliUpdateRecord,
  timeLimitHit,
  variableEnv,
} from "@t3flare/harness-registry";

import { SECRET_MARGIN_BYTES } from "@t3flare/sandbox-image/containerSetup";
import { OWNER_HOME } from "@t3flare/sandbox-image/env";
import { globalMiseArgs } from "@t3flare/sandbox-image/globalMise";

import { baseKeys, hex, sha256Hex, unhex } from "./baseKey.ts";
import { isSnapshotRefusal, waitLimitMs } from "./baseStart.ts";
import { blankSecrets } from "./containerSetup.ts";
import {
  BUILDER_FILES,
  cliInstallScript,
  EXIT_SCRIPT,
  INCREMENTAL_RUN_SCRIPT,
  LAUNCH_SCRIPT,
  LAYDOWN_SCRIPT,
  proofScript,
  RUN_SCRIPT,
  STAGE_SCRIPT,
  TAIL_SCRIPT,
  WRITE_SCRIPT,
} from "./builderScripts.ts";

/** The platform's Container, as much of it as a build uses (the Builder adapts `ctx.container`; tests fake it). */
export interface BuilderContainer {
  running(): boolean;
  /** Starts from the image (`entrypoint` replaced) or from a snapshot (the image's own entrypoint). Throws when refused. */
  start(options: {
    readonly from: { readonly image: string } | { readonly snapshot: string };
    readonly entrypoint?: ReadonlyArray<string>;
    readonly instance: ContainerInstance;
  }): void;
  /** Runs `argv`; answers its exit code and stdout. Throws when the exec cannot run or `timeoutMs` passes. */
  exec(
    argv: ReadonlyArray<string>,
    options: { readonly stdin?: string; readonly env?: Readonly<Record<string, string>>; readonly timeoutMs: number },
  ): Promise<{ readonly exitCode: number | null; readonly stdout: string }>;
  snapshot(name: string): Promise<{ readonly id: string; readonly size: number }>;
  /** Settles when the running Container stops; rejects at once when a start from a snapshot is refused. */
  monitor(): Promise<void>;
  destroy(): Promise<void>;
}

/** What a build reads from the Environment and the Worker. */
export interface BuilderInputs {
  /** The Environment settings as a Container start gets them: secret Variables opened. */
  readonly settings: ResolvedEnvironment;
  /** `ctx.container.images.WorkspaceContainer`. */
  readonly image: string;
}

export interface BaseBuildDeps {
  readonly container: BuilderContainer;
  readonly storage: {
    get<T>(key: string): T | undefined;
    put<T>(key: string, value: T): void;
    delete(key: string): void;
  };
  readonly inputs: () => Promise<BuilderInputs>;
  /** `ctx.container.images.WorkspaceContainer` alone, without the settings' read: the image watch's (SPI-1333). */
  readonly image: () => string | undefined;
  readonly setAlarm: (at: number) => Promise<void>;
  readonly waitUntil: (promise: Promise<unknown>) => void;
  /** Every change of the record (the Environment DO's report sink, for Status). */
  readonly report: (record: BaseBuildRecord) => void;
  /** The Container budget's lease, taken when `builderInBudget` is on. */
  readonly lease: {
    acquire(budget: number): Promise<{ readonly ok: boolean; readonly reason?: string }>;
    release(): Promise<void>;
  };
  readonly now: () => number;
  readonly random: (bytes: number) => Uint8Array;
  readonly log?: (event: Readonly<Record<string, unknown>>) => void;
}

/** What the run's environment holds over the Variables: `COMMAND_ENV` (then `HOME=/root`, ADR-0047's preamble). */
export interface RunEnv {
  readonly commandEnv: Readonly<Record<string, string>>;
}

/** A build under way or the last one that ended, as kept. */
export interface Build {
  readonly id: string;
  readonly key: string;
  readonly image: string;
  readonly reason: string;
  /** Started by the schedule: a failure is retried on a backoff. */
  readonly scheduled?: boolean;
  /** Started by a forced Rebuild (`force: true`): preserved if preempted by a staged CLI update. */
  readonly forced?: boolean;
  readonly phase: BaseBuildPhase | "ready" | "failed" | "canceled";
  readonly startedAt: number;
  readonly phaseAt: number;
  readonly instance: ContainerInstance;
  /** The Image setup's time limit (`imageSetupMinutes`), counted from the Container's first start. */
  readonly setupMs: number;
  /** The Container's start and the Image setup end by then; set at the Container's first start. */
  readonly setupDeadline?: number;
  /** The snapshot's time limit, and the proof's (`snapshotMinutes`). */
  readonly snapshotMs: number;
  /** How much of the output a failure keeps (`SETUP_OUTPUT_KIB`). */
  readonly outputBytes: number;
  readonly inBudget: boolean;
  readonly budget: number;
  readonly leased?: boolean;
  readonly leaseAt?: number;
  readonly waitingForBudget?: boolean;
  /** The Container from the image was started, and when. */
  readonly started?: boolean;
  readonly containerAt?: number;
  /** Which object instance attached the `monitor()` refusal watcher during an incremental `#starting`. */
  readonly startingEpoch?: string;
  /** The Container from the candidate was started (`proving`), by which object instance (its `monitor()` handler's). */
  readonly provingStarted?: boolean;
  readonly provingEpoch?: string;
  /** Non-CLI environment fingerprint (`baseKeys().envKey`), copied onto `BaseSnapshot.envKey` on proof. */
  readonly envKey?: string;
  /** `"incremental"` layers `deltaOverrides` onto `incrementalFromSnapshotId`; `"full"` builds from the Workspace image. */
  readonly mode?: "full" | "incremental";
  /** Parent Base snapshot id for an incremental build (`containerSnapshot: { id }`). */
  readonly incrementalFromSnapshotId?: string;
  /** Added/advanced CLI overrides installed during an incremental build. */
  readonly deltaOverrides?: ReadonlyArray<BuilderCliOverride>;
  /** True once an incremental attempt failed and fell back to a clean full rebuild (prevents retry loops). */
  readonly incrementalFallback?: boolean;
  /** The last error a step threw: a failure past the time limit names it. */
  readonly lastError?: string;
  /**
   * The opened secret Variables' values, blanked in the output a failure keeps; never reported. Cleared once the build is
   * over, kept while it awaits a late snapshot (it may still go on to its proof, and fail there).
   */
  readonly secrets: ReadonlyArray<string>;
  readonly secretsCleared?: boolean;
  readonly snapshot?: { readonly id: string; readonly size: number };
  readonly failure?: BaseBuildFailure;
  /** A snapshot is still being taken after the build failed or was canceled: the Container waits for it. */
  readonly awaitingSnapshot?: boolean;
  readonly endedAt?: number;
  /** Active CLI overrides installed in this build (used during `#proving` to verify binaries & versions). */
  readonly cliOverrides?: ReadonlyArray<BuilderCliOverride>;
  /** Set when this build is a staged CLI update (ADR-0054 #385): never mutates `good` or `current` until committed. */
  readonly stagedUpdateId?: string;
  readonly stagedOverride?: BuilderCliOverride;
  readonly stagedRevision?: number;
  readonly stagedCliOverridesKey?: string;
  readonly stagedRebuildEveryDays?: number;
  readonly stagedExpiryMarginMs?: number;
  readonly stagedRetryMs?: number;
  /** When `commitCliUpdate` (or crash-recovery `#poke` adoption) promoted this staged build into `good`/`current`. */
  readonly stagedCommittedAt?: number;
}

/** The settings the Builder last read, by their key. */
interface Current {
  readonly key: string;
  /** Non-CLI environment fingerprint (`baseKeys().envKey`, ADR-0054 #387). */
  readonly envKey?: string;
  /** The settings' revision (SPI-1333): a Workspace's start compares its own with it. Absent in one kept before. */
  readonly revision?: number;
  /** The Workspace image read with them (SPI-1333): a start on another one asks the Builder to read it again. */
  readonly image?: string;
  /** Canonical signature of active CLI overrides read with them (ADR-0054 #385). */
  readonly cliOverridesKey?: string;
  readonly nothingToBuild: boolean;
  readonly rebuildEveryDays: number;
  /** The scheduled rebuild's margin before expiry (`expiryMarginMs`). Absent in one kept before SPI-1359: a day. */
  readonly expiryMarginMs?: number;
  /**
   * A failing key's first retry (`BASE_RETRY_MINUTES`; a setting from SPI-1359 to SPI-1387). Absent in one kept before
   * SPI-1359: `BASE_RETRY_MINUTES`.
   */
  readonly retryMs?: number;
  readonly at: number;
}

/** Outcome of a staged CLI update kept apart from `good` and `current` until `EnvironmentDO` commits it. */
interface StagedCliResult {
  readonly updateId: string;
  readonly status: "ready" | "failed";
  readonly key: string;
  readonly snapshot?: BaseSnapshot;
  readonly failure?: BaseBuildFailure;
  readonly revision?: number;
  readonly image?: string;
  readonly cliOverridesKey?: string;
  readonly rebuildEveryDays?: number;
  readonly expiryMarginMs?: number;
  readonly retryMs?: number;
  readonly at: number;
}

/** A poke deferred while a staged CLI update runs, preserving its trigger kind (`rebuild` > `automatic` > `scheduled`). */
interface PendingPoke {
  readonly reason: string;
  readonly trigger: Trigger;
}

/**
 * The last good Base snapshot as kept: `gone` once a Workspace's start found the platform refused it; `restoredAt` when a
 * Workspace's Container last started from it (SPI-1359), which restarts the platform's 30 days.
 */
type KeptSnapshot = BaseSnapshot & { readonly gone?: true; readonly restoredAt?: number };

/** The image watch (SPI-1333): until when, and the image last read. */
interface ImageWatch {
  readonly until: number;
  readonly image?: string;
}

/** A snapshot call this instance made, and how it ended. */
interface SnapshotCall {
  readonly build: string;
  /** The object instance that made it: one from before a reset will never record its result. */
  readonly epoch: string;
  readonly result?:
    | { readonly ok: true; readonly id: string; readonly size: number }
    | { readonly ok: false; readonly error: string };
}

export const BUILDER_KEYS = {
  hmac: "t3flare:builder:hmac",
  current: "t3flare:builder:current",
  build: "t3flare:builder:build",
  good: "t3flare:builder:good",
  snapshot: "t3flare:builder:snapshot",
  refused: "t3flare:builder:refused",
  /** Builds of one key that failed in a row (`{ key, count }`): the retry's backoff. */
  failures: "t3flare:builder:failures",
  /** The proposed Image setup a Test base build runs (SPI-1334), in place of the saved one, and its SHA-256 (hex). */
  proposal: "t3flare:builder:proposal",
  proposalDigest: "t3flare:builder:proposal-digest",
  /** The image watch (`{ until, image }`, SPI-1333): the Workspace image is read on the alarm until then. */
  watch: "t3flare:builder:image-watch",
  /** Active or last staged CLI update build, kept completely separate from committed `BUILDER_KEYS.build` (#385). */
  stagedBuild: "t3flare:builder:staged-cli-build",
  /** Outcome of the latest staged CLI update, held outside `good`/`current` until `commitCliUpdate` (#385). */
  stagedResult: "t3flare:builder:staged-cli-result",
  /** Deferred `{ reason, trigger }` poke recorded while a staged CLI update runs; replayed once the staged run ends. */
  pendingPoke: "t3flare:builder:pending-poke",
} as const;

export const DAY_MS = 24 * 60 * 60_000;

/**
 * A Base snapshot this long past its creation or its last restore, whichever is later, counts as gone (ADR-0047 §3,
 * SPI-1359): the platform's TTL is 30 days from either, so a day short of it.
 */
export const GOOD_FOR_MS = MAX_REBUILD_DAYS * DAY_MS;

/**
 * How long before the snapshot counts as gone the scheduled rebuild fires at the latest (SPI-1359): room for one build
 * the settings allow (`waitLimitMs`: the Image setup's limit and twice the snapshot's) and, should it fail at its full
 * limit, the first retry's wait (`retryDelay`) and the retry's own build, so both end before the snapshot counts as gone.
 * At the defaults, 40 minutes, an hour and 40 minutes.
 *
 * Clamped so the expiry never makes a rebuild due sooner than one build after the snapshot was made: past that, a
 * build's own length would leave the next one due at once, back-to-back billed builds. Settings that long expire the
 * snapshot before a failed rebuild's retry ends, which `rebuildEveryDays`' description states.
 */
export const expiryMarginMs = (
  settings: Pick<ResolvedEnvironment, "imageSetupMinutes" | "snapshotMinutes">,
): number => {
  const build = waitLimitMs(settings);
  return Math.min(2 * build + retryDelay(1, BASE_RETRY_MINUTES * 60_000), GOOD_FOR_MS - build);
};

/** How long the scheduled rebuild waits to read the settings again when the Environment did not answer. Fixed: a retry. */
export const READ_RETRY_MS = 60_000;

/**
 * How often the alarm polls a build. Fixed: a poll is one exec on the Builder's own Container, and nothing an Owner
 * would tune; the time limits are the Owner's.
 */
export const POLL_MS = { starting: 2_000, running: 5_000, snapshotting: 5_000, proving: 2_000 } as const;
/**
 * How long after a trigger the Builder keeps reading the Workspace image on its alarm (SPI-1333), so a deploy's new image
 * is built when it reaches this object, not at some Workspace's start. Fixed by a constraint: a Container application's
 * rollout of a new image to its instances took about 4 minutes on a Stage (SPI-1333's acceptance); this is twice that
 * and more, a bound on a cheap read, not a policy.
 */
export const IMAGE_WATCH_MS = 10 * 60_000;
/** How often the watch reads the image. Fixed: a read of `ctx.container.images`, nothing an Owner would tune. */
export const IMAGE_WATCH_POLL_MS = 30_000;

/**
 * How long a refused lease waits before it asks again. Fixed: a poll of the budget DO, not a limit; the Owner decides
 * whether the Builder waits at all (`builderInBudget`).
 */
export const BUDGET_RETRY_MS = 30_000;
/** A lease is renewed this often while the build holds it (under the budget DO's 10-minute lease). */
const LEASE_RENEW_MS = 5 * 60_000;
/** A probe exec's own bound: a command that answers at once (`true`, `cat`), not the Image setup. */
const PROBE_MS = 30_000;

/** How much of a failed build's output is kept: `SETUP_OUTPUT_KIB`, shared with the Container setup (SPI-1330, SPI-1387). */
const OUTPUT_BYTES = SETUP_OUTPUT_KIB * 1024;

/**
 * The wait before the retry after `failures` failures in a row: the first retry (`BASE_RETRY_MINUTES`), doubling, at most a
 * day, or the first retry itself when it is longer.
 */
export const retryDelay = (failures: number, firstMs: number): number =>
  Math.min(Math.max(DAY_MS, firstMs), firstMs * 2 ** Math.min(Math.max(1, failures) - 1, 5));

/** A kept record's first retry: its own, or `BASE_RETRY_MINUTES` for one kept before SPI-1359. */
const retryMsOf = (current: Current | undefined): number => current?.retryMs ?? BASE_RETRY_MINUTES * 60_000;

/** A trigger's kind: a Rebuild (the Owner's or `rebuild_base`) runs at once; the rest wait out a failing key's backoff. */
type Trigger = "rebuild" | "automatic" | "scheduled";

const ENDED: ReadonlyArray<Build["phase"]> = ["ready", "failed", "canceled"];
export const isRunning = (build: Build | undefined): build is Build & { readonly phase: BaseBuildPhase } =>
  build !== undefined && !ENDED.includes(build.phase);

/** A build's proved snapshot as a record carries it: the Base snapshot's, or a test's result. */
const goodOf = (build: Build, snapshot: NonNullable<Build["snapshot"]>, builtAt: number): BaseSnapshot => ({
  id: snapshot.id,
  size: snapshot.size,
  key: build.key,
  imageDigest: build.image,
  ...(build.envKey === undefined ? {} : { envKey: build.envKey }),
  ...(build.cliOverrides !== undefined && build.cliOverrides.length > 0 ? { cliOverrides: build.cliOverrides } : {}),
  builtAt,
  tookMs: builtAt - build.startedAt,
});

/** Mode decision for a Base build (ADR-0054 #387): incremental CLI-only delta over `lastGood`, or clean Full rebuild. */
export type IncrementalBasePlan =
  | { readonly mode: "full"; readonly why: string }
  | {
      readonly mode: "incremental";
      readonly fromSnapshotId: string;
      readonly deltaOverrides: ReadonlyArray<BuilderCliOverride>;
    };

const sameOverride = (a: BuilderCliOverride, b: BuilderCliOverride): boolean => {
  if (a.kind !== b.kind || a.cli !== b.cli || a.version !== b.version) return false;
  if (a.kind === "binary" && b.kind === "binary") {
    return a.url === b.url && a.algorithm === b.algorithm && a.digest === b.digest && a.build === b.build;
  }
  if (a.kind === "npm" && b.kind === "npm" && a.cli === "claude" && b.cli === "claude") {
    return a.packageVersion === b.packageVersion && a.sdkVersion === b.sdkVersion;
  }
  return true;
};

/**
 * Decides fail-closed whether a Base build may run incrementally on top of `lastGood` (ADR-0054 #387) or must run a
 * clean Full rebuild from the Workspace image.
 */
export const planIncrementalBase = (input: {
  readonly lastGood: BaseSnapshot | null;
  readonly image: string;
  readonly envKey: string;
  readonly targetOverrides: ReadonlyArray<BuilderCliOverride>;
  readonly forced?: boolean | undefined;
  readonly scheduled?: boolean | undefined;
  readonly test?: boolean | undefined;
  readonly incrementalFallback?: boolean | undefined;
}): IncrementalBasePlan => {
  if (input.test === true) return { mode: "full", why: "Test base build always builds from the Workspace image" };
  if (input.forced === true) return { mode: "full", why: "explicit Rebuild always builds from the Workspace image" };
  if (input.scheduled === true)
    return { mode: "full", why: "scheduled rebuild always builds from the Workspace image" };
  if (input.incrementalFallback === true)
    return { mode: "full", why: "falling back to full rebuild after incremental failure" };
  const { lastGood } = input;
  if (lastGood === null) return { mode: "full", why: "no valid last good Base snapshot" };
  if (lastGood.imageDigest !== input.image)
    return { mode: "full", why: "last good Base snapshot was built on another Workspace image" };
  if (!lastGood.envKey || !input.envKey || lastGood.envKey !== input.envKey)
    return { mode: "full", why: "non-CLI environment fingerprint changed or missing on last good Base snapshot" };
  const rawPrev = lastGood.cliOverrides ?? [];
  if (rawPrev.some((entry) => builderCliOverride(entry) === undefined))
    return { mode: "full", why: "last good Base snapshot carries invalid CLI override metadata" };
  if (input.targetOverrides.some((entry) => builderCliOverride(entry) === undefined))
    return { mode: "full", why: "target CLI overrides contain an invalid entry" };
  const prevMap = new Map(builderCliOverrides(rawPrev).map((entry) => [entry.cli, entry] as const));
  const nextMap = new Map(builderCliOverrides(input.targetOverrides).map((entry) => [entry.cli, entry] as const));
  const delta: Array<BuilderCliOverride> = [];
  for (const [cli, prev] of prevMap) {
    const next = nextMap.get(cli);
    if (next === undefined) {
      return { mode: "full", why: `${cli} CLI override was removed (reset to Workspace image floor)` };
    }
    if (sameOverride(prev, next)) continue;
    if (prev.kind !== next.kind) return { mode: "full", why: `${cli} CLI override kind changed` };
    if (prev.kind === "binary" && next.kind === "binary") {
      const cmp = compareSemverVersions(next.version, prev.version);
      if (cmp < 0) return { mode: "full", why: `${cli} CLI override downgraded` };
      if (cmp === 0) {
        if (prev.cli === "antigravity" && prev.build !== undefined && next.build !== undefined) {
          if (BigInt(next.build) <= BigInt(prev.build))
            return { mode: "full", why: "antigravity CLI override build did not advance" };
        } else {
          return { mode: "full", why: `${cli} CLI override changed without advancing version` };
        }
      }
      delta.push(next);
    } else if (prev.kind === "npm" && next.kind === "npm" && prev.cli === "pi" && next.cli === "pi") {
      const cmp = compareSemverVersions(next.version, prev.version);
      if (cmp <= 0) return { mode: "full", why: "pi CLI override downgraded or unchanged" };
      delta.push(next);
    } else if (prev.kind === "npm" && next.kind === "npm" && prev.cli === "claude" && next.cli === "claude") {
      const cmpVer = compareSemverVersions(next.version, prev.version);
      const cmpPkg = compareSemverVersions(next.packageVersion, prev.packageVersion);
      const cmpSdk = compareSemverVersions(next.sdkVersion, prev.sdkVersion);
      if (cmpVer < 0 || cmpPkg < 0 || cmpSdk < 0) return { mode: "full", why: "claude CLI override downgraded" };
      if (cmpVer === 0 && cmpPkg === 0 && cmpSdk === 0) return { mode: "full", why: "claude CLI override unchanged" };
      delta.push(next);
    } else {
      return { mode: "full", why: `${cli} CLI override shape mismatch` };
    }
  }
  for (const [cli, next] of nextMap) {
    if (!prevMap.has(cli)) delta.push(next);
  }
  if (delta.length === 0) return { mode: "full", why: "no CLI override was added or advanced" };
  return { mode: "incremental", fromSnapshotId: lastGood.id, deltaOverrides: builderCliOverrides(delta) };
};

const NOT_BASE = "t3flare: the test Builder runs only a Test base build";

const errorText = (error: unknown): string =>
  String(error instanceof Error ? error.message : error).slice(0, BASE_BUILD_TEXT_CHARACTERS);

/** Merges a staged candidate CLI override on top of committed CLI overrides (replacing any prior override for that CLI). */
const mergeCliOverrides = (
  committed: ReadonlyArray<BuilderCliOverride> | undefined,
  staged: BuilderCliOverride,
): ReadonlyArray<BuilderCliOverride> => builderCliOverrides([...(committed ?? []), staged]);

export class BaseBuild {
  readonly #deps: BaseBuildDeps;
  readonly #runEnv: RunEnv;
  /** A Test base build's machine (SPI-1334): a proposed Image setup, its snapshot never the Base snapshot. */
  readonly #test: boolean;
  /** This object instance: a snapshot call or a `monitor()` handler of another one never answers here. */
  readonly #epoch: string;
  /** One tick at a time: the alarm and an RPC may both drive the machine. */
  #queue: Promise<unknown> = Promise.resolve();

  constructor(deps: BaseBuildDeps, runEnv: RunEnv, options: { readonly test?: boolean } = {}) {
    this.#test = options.test === true;
    // A test's log lines say so, beside a real build's.
    const log = deps.log;
    this.#deps = this.#test && log !== undefined ? { ...deps, log: (event) => log({ ...event, test: true }) } : deps;
    this.#runEnv = runEnv;
    this.#epoch = hex(deps.random(8));
  }

  #serial<T>(run: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(run, run);
    this.#queue = next.catch(() => undefined);
    return next;
  }

  // ── The record ────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * The last good Base snapshot, unless it is gone: refused by the platform, or 29 days past its creation or last
   * restore (`#aliveSince`).
   */
  #good(): BaseSnapshot | null {
    const good = this.#deps.storage.get<KeptSnapshot>(BUILDER_KEYS.good);
    if (good === undefined || good.gone === true || this.#deps.now() - this.#aliveSince(good) > GOOD_FOR_MS)
      return null;
    const { gone: _gone, restoredAt: _restoredAt, ...snapshot } = good;
    return snapshot;
  }

  /** When the platform's 30 days for `good` last started: its creation, or its last restore when later (SPI-1359). */
  #aliveSince(good: BaseSnapshot): number {
    const kept = this.#deps.storage.get<KeptSnapshot>(BUILDER_KEYS.good);
    const restoredAt = kept?.id === good.id ? kept.restoredAt : undefined;
    return Math.max(good.builtAt, restoredAt ?? good.builtAt);
  }

  #stagedRecord(): StagedCliUpdateRecord | undefined {
    const { storage } = this.#deps;
    const stagedBuild = storage.get<Build>(BUILDER_KEYS.stagedBuild);
    const stagedResult = storage.get<StagedCliResult>(BUILDER_KEYS.stagedResult);
    const clipText = (text: string): string => text.slice(0, STAGED_CLI_UPDATE_TEXT_CHARACTERS);
    const clipFailure = (failure: BaseBuildFailure): BaseBuildFailure => ({
      ...failure,
      message: clipText(failure.message),
      output:
        failure.output.length <= STAGED_CLI_UPDATE_OUTPUT_BYTES
          ? failure.output
          : failure.output.slice(-STAGED_CLI_UPDATE_OUTPUT_BYTES),
    });
    if (
      isRunning(stagedBuild) &&
      stagedBuild.stagedUpdateId !== undefined &&
      stagedBuild.stagedOverride !== undefined
    ) {
      return {
        updateId: stagedBuild.stagedUpdateId,
        cli: stagedBuild.stagedOverride.cli,
        version: stagedBuild.stagedOverride.version,
        state: "building",
        phase: stagedBuild.phase,
        since: stagedBuild.startedAt,
        reason: clipText(stagedBuild.reason),
        ...(stagedBuild.waitingForBudget === true ? { waitingForBudget: true } : {}),
        ...(stagedBuild.mode === undefined ? {} : { mode: stagedBuild.mode }),
        at: stagedBuild.phaseAt,
      };
    }
    if (
      stagedResult !== undefined &&
      stagedBuild?.stagedUpdateId === stagedResult.updateId &&
      stagedBuild.stagedOverride !== undefined
    ) {
      return stagedResult.status === "ready"
        ? {
            updateId: stagedResult.updateId,
            cli: stagedBuild.stagedOverride.cli,
            version: stagedBuild.stagedOverride.version,
            state: "ready",
            since: stagedBuild.startedAt,
            reason: clipText(stagedBuild.reason),
            ...(stagedResult.snapshot === undefined ? {} : { tookMs: stagedResult.snapshot.tookMs }),
            at: stagedResult.at,
          }
        : {
            updateId: stagedResult.updateId,
            cli: stagedBuild.stagedOverride.cli,
            version: stagedBuild.stagedOverride.version,
            state: "failed",
            since: stagedBuild.startedAt,
            reason: clipText(stagedBuild.reason),
            ...(stagedResult.failure === undefined ? {} : { failure: clipFailure(stagedResult.failure) }),
            at: stagedResult.at,
          };
    }
    if (stagedBuild?.stagedUpdateId !== undefined && stagedBuild.stagedOverride !== undefined) {
      if (stagedBuild.phase === "ready") {
        const endedAt = stagedBuild.endedAt ?? stagedBuild.phaseAt;
        return {
          updateId: stagedBuild.stagedUpdateId,
          cli: stagedBuild.stagedOverride.cli,
          version: stagedBuild.stagedOverride.version,
          state: stagedBuild.stagedCommittedAt !== undefined ? "committed" : "ready",
          since: stagedBuild.startedAt,
          reason: clipText(stagedBuild.reason),
          tookMs: Math.max(0, endedAt - stagedBuild.startedAt),
          at: stagedBuild.stagedCommittedAt ?? endedAt,
        };
      }
      if (stagedBuild.phase === "failed") {
        return {
          updateId: stagedBuild.stagedUpdateId,
          cli: stagedBuild.stagedOverride.cli,
          version: stagedBuild.stagedOverride.version,
          state: "failed",
          since: stagedBuild.startedAt,
          reason: clipText(stagedBuild.reason),
          ...(stagedBuild.failure === undefined ? {} : { failure: clipFailure(stagedBuild.failure) }),
          at: stagedBuild.failure?.at ?? stagedBuild.endedAt ?? stagedBuild.phaseAt,
        };
      }
    }
    return undefined;
  }

  record(): BaseBuildRecord {
    if (this.#test) return this.#testRecord();
    const { storage, now } = this.#deps;
    const current = storage.get<Current>(BUILDER_KEYS.current);
    const build = storage.get<Build>(BUILDER_KEYS.build);
    const good = this.#good();
    const stagedCliUpdate = this.#stagedRecord();
    const base = {
      key: current?.key ?? null,
      ...(current?.revision === undefined ? {} : { revision: current.revision }),
      ...(current?.image === undefined ? {} : { imageDigest: current.image }),
      ...(current?.cliOverridesKey ? { cliOverridesKey: current.cliOverridesKey } : {}),
      good,
      ...(stagedCliUpdate === undefined ? {} : { stagedCliUpdate }),
      at: now(),
    };
    // Staged CLI updates run outside committed Base state so Workspaces' `lastGood` and status stay untouched until commit.
    const committedBuild = build?.stagedUpdateId === undefined ? build : undefined;
    if (isRunning(committedBuild)) {
      return {
        ...base,
        state: "building",
        phase: committedBuild.phase,
        since: committedBuild.startedAt,
        reason: committedBuild.reason,
        ...(committedBuild.waitingForBudget === true ? { waitingForBudget: true } : {}),
      };
    }
    if (current?.nothingToBuild === true) return { ...base, state: "none", nothingToBuild: true };
    // The last build of these settings failed: shown, beside a good one still for them (a failed scheduled rebuild).
    const failed =
      committedBuild?.phase === "failed" &&
      committedBuild.key === current?.key &&
      committedBuild.failure !== undefined &&
      (good === null || committedBuild.startedAt >= good.builtAt)
        ? committedBuild.failure
        : undefined;
    if (good !== null && good.key === current?.key)
      return { ...base, state: "ready", ...(failed === undefined ? {} : { failure: failed }) };
    if (failed !== undefined) return { ...base, state: "failed", failure: failed };
    return { ...base, state: "none" };
  }

  /** The last test's result, kept until the next test: its proved snapshot is `good`, never a Base snapshot. */
  #testRecord(): BaseBuildRecord {
    const { storage, now } = this.#deps;
    const current = storage.get<Current>(BUILDER_KEYS.current);
    const build = storage.get<Build>(BUILDER_KEYS.build);
    const setup = storage.get<string>(BUILDER_KEYS.proposalDigest);
    const base = {
      test: true as const,
      key: build?.key ?? null,
      ...(setup === undefined ? {} : { setup }),
      good: null,
      at: now(),
    };
    if (current?.nothingToBuild === true) return { ...base, key: current.key, state: "none", nothingToBuild: true };
    if (isRunning(build)) {
      return {
        ...base,
        state: "building",
        phase: build.phase,
        since: build.startedAt,
        reason: build.reason,
        ...(build.waitingForBudget === true ? { waitingForBudget: true } : {}),
      };
    }
    if (build?.phase === "ready" && build.snapshot !== undefined) {
      const builtAt = build.endedAt ?? build.phaseAt;
      return { ...base, state: "ready", good: goodOf(build, build.snapshot, builtAt) };
    }
    if (build?.phase === "failed" && build.failure !== undefined)
      return { ...base, state: "failed", failure: build.failure };
    return { ...base, state: "none" };
  }

  #report(): void {
    this.#deps.report(this.record());
  }

  // ── Triggers ──────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * Reads the settings and builds their key when it has no Base snapshot (ADR-0047 §5): a settings change, an
   * Environment boot, a start that found none. A build of another key under way is canceled. A key whose last build
   * failed in the Image setup is not run again on its own (it would fail the same way), unless its Base snapshot once
   * worked and is gone (expired or refused): `force` (Rebuild) runs it.
   */
  poke(reason: string, options: { readonly force?: boolean } = {}): Promise<BaseBuildRecord> {
    if (this.#test) return Promise.reject(new Error(NOT_BASE));
    return this.#serial(async () => {
      await this.#settleLate();
      await this.#poke(reason, options.force === true ? "rebuild" : "automatic");
      await this.#tick();
      return this.record();
    });
  }

  /**
   * A Workspace's start found no Base snapshot for its settings (SPI-1333): the settings and the image are read, a build
   * begun when none is for their key, and the record answered at once; the build's first step runs on the alarm, so the
   * start is never held by it.
   */
  missing(reason: string): Promise<BaseBuildRecord> {
    if (this.#test) return Promise.reject(new Error(NOT_BASE));
    return this.#serial(async () => {
      await this.#settleLate();
      await this.#poke(reason, "automatic");
      await this.#deps.setAlarm(this.#deps.now());
      return this.record();
    });
  }

  /**
   * A Workspace's Container started from the Base snapshot `id` (SPI-1359): the platform's 30 days start again, so it
   * stays good 29 days from now. One not the kept snapshot, or one gone, is ignored.
   */
  restored(id: string): Promise<BaseBuildRecord> {
    if (this.#test) return Promise.reject(new Error(NOT_BASE));
    return this.#serial(async () => {
      const kept = this.#deps.storage.get<KeptSnapshot>(BUILDER_KEYS.good);
      if (kept?.id === id && kept.gone !== true && this.#good() !== null)
        this.#deps.storage.put<KeptSnapshot>(BUILDER_KEYS.good, { ...kept, restoredAt: this.#deps.now() });
      return this.record();
    });
  }

  /** A Workspace's start found the Base snapshot `id` refused (missing or expired): it is gone, and built again. */
  refused(id: string, reason: string): Promise<BaseBuildRecord> {
    if (this.#test) return Promise.reject(new Error(NOT_BASE));
    return this.#serial(async () => {
      const kept = this.#deps.storage.get<KeptSnapshot>(BUILDER_KEYS.good);
      if (kept?.id === id) this.#deps.storage.put<KeptSnapshot>(BUILDER_KEYS.good, { ...kept, gone: true });
      await this.#settleLate();
      await this.#poke(reason, "automatic");
      await this.#tick();
      return this.record();
    });
  }

  /**
   * A Test base build (SPI-1334): runs `imageSetup` in place of the saved one, with the saved rest of the settings read as
   * a Base build reads them. A test under way is canceled; one that ended is replaced. Never waits on a failing key's
   * backoff, nor skips a script that failed: the caller asked for this run.
   */
  test(imageSetup: string, reason: string): Promise<BaseBuildRecord> {
    if (!this.#test) return Promise.reject(new Error("t3flare: only the test Builder runs a Test base build"));
    return this.#serial(async () => {
      const { storage } = this.#deps;
      await this.#settleLate();
      const inputs = await this.#inputs(imageSetup);
      const current = await this.#currentOf(inputs);
      storage.put(BUILDER_KEYS.proposal, imageSetup);
      storage.put(BUILDER_KEYS.proposalDigest, await sha256Hex(imageSetup));
      storage.put(BUILDER_KEYS.current, current);
      const build = storage.get<Build>(BUILDER_KEYS.build);
      if (isRunning(build)) await this.#end(build, "canceled");
      if (current.nothingToBuild) {
        this.#report();
        return this.record();
      }
      this.#begin(inputs, current, reason, false);
      await this.#tick();
      return this.record();
    });
  }

  /**
   * Starts a staged Base build for a candidate CLI override (ADR-0054 #385): installs the candidate alongside any
   * already-committed CLI overrides, runs Global mise + Image setup, snapshots, and proves the candidate WITHOUT
   * mutating `good` or `current`. `EnvironmentDO` commits the override only after proof succeeds, then calls
   * `commitCliUpdate`.
   */
  stageCliUpdate(input: {
    readonly updateId: string;
    readonly override: BuilderCliOverride;
    readonly reason: string;
  }): Promise<StagedCliBuildStatus> {
    if (this.#test) return Promise.reject(new Error(NOT_BASE));
    const parsed = builderCliOverride(input.override);
    if (parsed === undefined) {
      return Promise.reject(new Error("t3flare: invalid CLI override specification for staged Base build"));
    }
    return this.#serial(async () => {
      const { storage } = this.#deps;
      await this.#settleLate();
      const stagedBuild = storage.get<Build>(BUILDER_KEYS.stagedBuild);
      if (isRunning(stagedBuild)) {
        if (stagedBuild.stagedUpdateId === input.updateId) return this.#stagedStatus(input.updateId);
        throw new Error("t3flare: another staged CLI update is already in progress in the Builder");
      }
      const existingResult = storage.get<StagedCliResult>(BUILDER_KEYS.stagedResult);
      if (existingResult?.updateId === input.updateId) return this.#stagedStatus(input.updateId);
      // Preempt any in-flight regular Base build, preserving its trigger so it resumes once the staged run finishes.
      const regularBuild = storage.get<Build>(BUILDER_KEYS.build);
      if (isRunning(regularBuild)) {
        this.#queuePendingPoke(
          regularBuild.reason,
          regularBuild.forced === true ? "rebuild" : regularBuild.scheduled === true ? "scheduled" : "automatic",
        );
        await this.#end(regularBuild, "canceled");
      }
      const inputs = await this.#inputs();
      const effectiveOverrides = mergeCliOverrides(inputs.settings.cliOverrides, parsed);
      const stagedInputs: BuilderInputs = {
        ...inputs,
        settings: { ...inputs.settings, cliOverrides: effectiveOverrides },
      };
      const stagedCurrent = await this.#currentOf(stagedInputs);
      storage.delete(BUILDER_KEYS.stagedResult);
      this.#beginStaged(inputs, effectiveOverrides, stagedCurrent, input.updateId, parsed, input.reason);
      await this.#tick();
      return this.#stagedStatus(input.updateId);
    });
  }

  /** Current status of staged CLI update `updateId` (never mutates committed `good`/`current`). */
  stagedCliStatus(updateId: string): Promise<StagedCliBuildStatus> {
    if (this.#test) return Promise.reject(new Error(NOT_BASE));
    return this.#serial(async () => {
      await this.#settleLate();
      return this.#stagedStatus(updateId);
    });
  }

  /**
   * Promotes a proved staged CLI update snapshot into `good` and `current` after `EnvironmentDO` atomically committed
   * the CLI override (ADR-0054 #385).
   */
  commitCliUpdate(updateId: string): Promise<BaseBuildRecord> {
    if (this.#test) return Promise.reject(new Error(NOT_BASE));
    return this.#serial(async () => {
      const { storage, now, setAlarm } = this.#deps;
      await this.#settleLate();
      const result = storage.get<StagedCliResult>(BUILDER_KEYS.stagedResult);
      if (result?.updateId !== updateId || result.status !== "ready" || result.snapshot === undefined) {
        throw new Error(`t3flare: staged CLI update ${updateId} is not ready to commit`);
      }
      const committedAt = now();
      storage.put<KeptSnapshot>(BUILDER_KEYS.good, result.snapshot);
      const nextCurrent: Current = {
        key: result.key,
        ...(result.revision === undefined ? {} : { revision: result.revision }),
        ...(result.image === undefined ? {} : { image: result.image }),
        ...(result.cliOverridesKey ? { cliOverridesKey: result.cliOverridesKey } : {}),
        nothingToBuild: false,
        rebuildEveryDays: result.rebuildEveryDays ?? 0,
        ...(result.expiryMarginMs === undefined ? {} : { expiryMarginMs: result.expiryMarginMs }),
        ...(result.retryMs === undefined ? {} : { retryMs: result.retryMs }),
        at: committedAt,
      };
      storage.put(BUILDER_KEYS.current, nextCurrent);
      storage.delete(BUILDER_KEYS.stagedResult);
      storage.delete(BUILDER_KEYS.failures);
      const stagedBuild = storage.get<Build>(BUILDER_KEYS.stagedBuild);
      if (stagedBuild?.stagedUpdateId === updateId) {
        storage.put(BUILDER_KEYS.stagedBuild, { ...stagedBuild, stagedCommittedAt: committedAt });
      }
      this.#report();
      const pending = this.#takePendingPoke();
      if (pending !== undefined) {
        await this.#poke(pending.reason, pending.trigger);
        if (isRunning(storage.get<Build>(BUILDER_KEYS.build))) await setAlarm(now());
      } else if (await this.#armSchedule(storage.get<Build>(BUILDER_KEYS.build))) {
        await setAlarm(now());
      }
      return this.record();
    });
  }

  #stagedStatus(updateId: string): StagedCliBuildStatus {
    const { storage } = this.#deps;
    const build = storage.get<Build>(BUILDER_KEYS.stagedBuild);
    if (isRunning(build) && build.stagedUpdateId === updateId) {
      return {
        updateId,
        state: "building",
        phase: build.phase,
        ...(build.waitingForBudget === true ? { waitingForBudget: true } : {}),
        key: build.key,
      };
    }
    const result = storage.get<StagedCliResult>(BUILDER_KEYS.stagedResult);
    if (result?.updateId === updateId) {
      return result.status === "ready"
        ? {
            updateId,
            state: "ready",
            ...(result.snapshot === undefined ? {} : { snapshot: result.snapshot }),
            key: result.key,
          }
        : {
            updateId,
            state: "failed",
            ...(result.failure === undefined ? {} : { failure: result.failure }),
            key: result.key,
          };
    }
    return { updateId, state: "unknown" };
  }

  #queuePendingPoke(reason: string, trigger: Trigger): void {
    const { storage } = this.#deps;
    const existing = storage.get<PendingPoke | string>(BUILDER_KEYS.pendingPoke);
    const prev: PendingPoke | undefined =
      typeof existing === "string" ? { reason: existing, trigger: "automatic" } : existing;
    const rank = (kind: Trigger) => (kind === "rebuild" ? 3 : kind === "automatic" ? 2 : 1);
    if (prev !== undefined && rank(prev.trigger) > rank(trigger)) return;
    storage.put<PendingPoke>(BUILDER_KEYS.pendingPoke, { reason, trigger });
  }

  #takePendingPoke(): PendingPoke | undefined {
    const { storage } = this.#deps;
    const raw = storage.get<PendingPoke | string>(BUILDER_KEYS.pendingPoke);
    if (raw === undefined) return undefined;
    storage.delete(BUILDER_KEYS.pendingPoke);
    return typeof raw === "string" ? { reason: raw, trigger: "automatic" } : raw;
  }

  /** The alarm: the next step of the build under way, or the scheduled rebuild. */
  alarm(): Promise<void> {
    return this.#serial(() => this.#tick());
  }

  /** The inputs a build reads: a test's with its proposed Image setup (`proposal`, else the one it kept) in place of the saved one. */
  async #inputs(proposal?: string): Promise<BuilderInputs> {
    const inputs = await this.#deps.inputs();
    if (!this.#test) return inputs;
    const imageSetup = proposal ?? this.#deps.storage.get<string>(BUILDER_KEYS.proposal) ?? "";
    return { ...inputs, settings: { ...inputs.settings, imageSetup } };
  }

  async #currentOf(inputs: BuilderInputs): Promise<Current> {
    const { settings, image } = inputs;
    const overrides = builderCliOverrides(settings.cliOverrides);
    const cliOverridesKey = cliOverridesSignature(overrides);
    const { key, envKey } = await baseKeys(
      {
        imageDigest: image,
        imageSetup: settings.imageSetup,
        globalMiseConfig: settings.globalMiseConfig,
        // As a Container start gets them (`variableEnv`): a name withheld from commands reaches no Image setup either.
        variables: Object.entries(variableEnv(settings.variables)).map(([name, value]) => ({
          name,
          value,
          secret: settings.variables.some((variable) => variable.name === name && variable.secret),
        })),
        ...(overrides.length === 0 ? {} : { cliOverrides: overrides }),
      },
      this.#hmacKey(),
    );
    // A test has no schedule.
    return {
      key,
      envKey,
      revision: settings.revision,
      image,
      ...(cliOverridesKey === "" ? {} : { cliOverridesKey }),
      nothingToBuild: settings.imageSetup === "" && settings.globalMiseConfig === "" && overrides.length === 0,
      rebuildEveryDays: this.#test ? 0 : settings.rebuildEveryDays,
      expiryMarginMs: expiryMarginMs(settings),
      retryMs: BASE_RETRY_MINUTES * 60_000,
      at: this.#deps.now(),
    };
  }

  #hmacKey(): Uint8Array {
    const { storage, random } = this.#deps;
    let kept = storage.get<string>(BUILDER_KEYS.hmac);
    if (kept === undefined) {
      kept = hex(random(32));
      storage.put(BUILDER_KEYS.hmac, kept);
    }
    return unhex(kept);
  }

  /** A late snapshot that has ended is proved or let go before a trigger looks at the record. */
  async #settleLate(): Promise<void> {
    for (const key of [BUILDER_KEYS.stagedBuild, BUILDER_KEYS.build] as const) {
      const build = this.#deps.storage.get<Build>(key);
      if (build?.awaitingSnapshot !== true) continue;
      try {
        await this.#lateSnapshot(build);
      } catch (error) {
        // The proof it went on to threw (a destroy the platform refused): the next alarm drives it, bounded by its limit.
        this.#deps.log?.({
          t3flare: "base-build-tick-failed",
          build: build.id,
          phase: "proving",
          error: errorText(error),
        });
        await this.#deps.setAlarm(this.#deps.now() + POLL_MS.proving);
      }
    }
  }

  /** The key's failures in a row. */
  #failures(key: string): number {
    const kept = this.#deps.storage.get<{ readonly key: string; readonly count: number }>(BUILDER_KEYS.failures);
    return kept?.key === key ? kept.count : 0;
  }

  async #poke(reason: string, trigger: Trigger): Promise<void> {
    const force = trigger !== "automatic";
    const { storage } = this.#deps;
    const runningStaged = storage.get<Build>(BUILDER_KEYS.stagedBuild);
    if (isRunning(runningStaged)) {
      // Never cancel an in-flight staged CLI update from a poke; preserve trigger kind and replay once it ends.
      this.#queuePendingPoke(reason, trigger);
      return this.#report();
    }
    const inputs = await this.#inputs();
    const current = await this.#currentOf(inputs);
    storage.put(BUILDER_KEYS.current, current);
    if (!current.nothingToBuild && inputs.image !== undefined) {
      // Every trigger watches the image a while: a deploy's new image may reach this object after its boot's poke.
      storage.put(BUILDER_KEYS.watch, { until: this.#deps.now() + IMAGE_WATCH_MS, image: inputs.image });
    } else {
      storage.delete(BUILDER_KEYS.watch);
    }
    // Crash recovery: if EnvironmentDO committed a CLI override right before calling commitCliUpdate, adopt the proved snapshot.
    const stagedResult = storage.get<StagedCliResult>(BUILDER_KEYS.stagedResult);
    if (
      !current.nothingToBuild &&
      stagedResult?.status === "ready" &&
      stagedResult.key === current.key &&
      stagedResult.snapshot !== undefined
    ) {
      storage.put<KeptSnapshot>(BUILDER_KEYS.good, stagedResult.snapshot);
      storage.delete(BUILDER_KEYS.stagedResult);
      storage.delete(BUILDER_KEYS.failures);
      const stagedBuild = storage.get<Build>(BUILDER_KEYS.stagedBuild);
      if (stagedBuild?.stagedUpdateId === stagedResult.updateId) {
        storage.put(BUILDER_KEYS.stagedBuild, { ...stagedBuild, stagedCommittedAt: this.#deps.now() });
      }
      if (!force) return this.#report();
    }
    const build = storage.get<Build>(BUILDER_KEYS.build);
    if (isRunning(build)) {
      // The same key under way goes on, unless an explicit Rebuild interrupts an incremental build (ADR-0054 #387).
      const keepRunning =
        build.key === current.key &&
        !current.nothingToBuild &&
        !(trigger === "rebuild" && build.mode === "incremental");
      if (keepRunning) return this.#report();
      await this.#end(build, "canceled");
    }
    if (current.nothingToBuild || inputs.image === undefined) return this.#report();
    const last = storage.get<Build>(BUILDER_KEYS.build);
    // A late snapshot of these settings is kept and proved only when its build failed (`#lateSnapshot` discards
    // canceled snapshots), and an explicit Rebuild never keeps a late incremental snapshot.
    if (
      last?.awaitingSnapshot === true &&
      last.phase === "failed" &&
      last.key === current.key &&
      !(trigger === "rebuild" && last.mode === "incremental")
    ) {
      return this.#report();
    }
    const good = this.#good();
    if (!force && good !== null && good.key === current.key) return this.#report();
    // The script failed for this key: not run again on its own, unless a Base snapshot of the key once worked and is gone.
    const scriptFailed =
      last?.phase === "failed" && last.key === current.key && typeof last.failure?.exitCode === "number";
    const workedOnce = storage.get<KeptSnapshot>(BUILDER_KEYS.good)?.key === current.key;
    if (!force && scriptFailed && !workedOnce) return this.#report();
    // A key that keeps failing waits out its backoff, whatever the trigger (the schedule included), but a Rebuild: a
    // change of key is a new key, never waited on.
    if (
      trigger !== "rebuild" &&
      last?.phase === "failed" &&
      last.key === current.key &&
      this.#deps.now() < (last.endedAt ?? last.startedAt) + retryDelay(this.#failures(current.key), retryMsOf(current))
    ) {
      return this.#report();
    }
    this.#begin(inputs, current, reason, trigger === "scheduled", trigger === "rebuild");
  }

  #begin(inputs: BuilderInputs, current: Current, reason: string, scheduled: boolean, forced = false): void {
    const { storage, now, random } = this.#deps;
    const { settings, image } = inputs;
    const overrides = builderCliOverrides(settings.cliOverrides);
    const plan = planIncrementalBase({
      lastGood: this.#good(),
      image,
      envKey: current.envKey ?? "",
      targetOverrides: overrides,
      forced,
      scheduled,
      test: this.#test,
    });
    const at = now();
    const build: Build = {
      id: hex(random(8)),
      key: current.key,
      ...(current.envKey === undefined ? {} : { envKey: current.envKey }),
      image,
      reason,
      ...(scheduled ? { scheduled: true } : {}),
      ...(forced ? { forced: true } : {}),
      mode: plan.mode,
      ...(plan.mode === "incremental"
        ? { incrementalFromSnapshotId: plan.fromSnapshotId, deltaOverrides: plan.deltaOverrides }
        : {}),
      phase: "starting",
      startedAt: at,
      phaseAt: at,
      instance: builderInstance(settings),
      setupMs: settings.imageSetupMinutes * 60_000,
      snapshotMs: settings.snapshotMinutes * 60_000,
      outputBytes: OUTPUT_BYTES,
      inBudget: settings.builderInBudget,
      budget: settings.containerBudget,
      secrets: settings.variables.filter((variable) => variable.secret).map((variable) => variable.value),
      ...(overrides.length === 0 ? {} : { cliOverrides: overrides }),
    };
    storage.put(BUILDER_KEYS.build, build);
    this.#deps.log?.({
      t3flare: "base-build",
      build: build.id,
      phase: "starting",
      mode: plan.mode,
      reason,
      key: current.key.slice(0, 12),
    });
    this.#report();
  }

  #beginStaged(
    inputs: BuilderInputs,
    effectiveOverrides: ReadonlyArray<BuilderCliOverride>,
    stagedCurrent: Current,
    updateId: string,
    override: BuilderCliOverride,
    reason: string,
  ): void {
    const { storage, now, random } = this.#deps;
    const { settings, image } = inputs;
    const plan = planIncrementalBase({
      lastGood: this.#good(),
      image,
      envKey: stagedCurrent.envKey ?? "",
      targetOverrides: effectiveOverrides,
      test: this.#test,
    });
    const at = now();
    const build: Build = {
      id: hex(random(8)),
      key: stagedCurrent.key,
      ...(stagedCurrent.envKey === undefined ? {} : { envKey: stagedCurrent.envKey }),
      image,
      reason,
      mode: plan.mode,
      ...(plan.mode === "incremental"
        ? { incrementalFromSnapshotId: plan.fromSnapshotId, deltaOverrides: plan.deltaOverrides }
        : {}),
      phase: "starting",
      startedAt: at,
      phaseAt: at,
      instance: builderInstance(settings),
      setupMs: settings.imageSetupMinutes * 60_000,
      snapshotMs: settings.snapshotMinutes * 60_000,
      outputBytes: OUTPUT_BYTES,
      inBudget: settings.builderInBudget,
      budget: settings.containerBudget,
      secrets: settings.variables.filter((variable) => variable.secret).map((variable) => variable.value),
      cliOverrides: effectiveOverrides,
      stagedUpdateId: updateId,
      stagedOverride: override,
      stagedRevision: settings.revision,
      ...(stagedCurrent.cliOverridesKey ? { stagedCliOverridesKey: stagedCurrent.cliOverridesKey } : {}),
      stagedRebuildEveryDays: stagedCurrent.rebuildEveryDays,
      ...(stagedCurrent.expiryMarginMs === undefined ? {} : { stagedExpiryMarginMs: stagedCurrent.expiryMarginMs }),
      ...(stagedCurrent.retryMs === undefined ? {} : { stagedRetryMs: stagedCurrent.retryMs }),
    };
    storage.put(BUILDER_KEYS.stagedBuild, build);
    this.#deps.log?.({
      t3flare: "base-build",
      build: build.id,
      phase: "starting",
      mode: plan.mode,
      reason,
      key: stagedCurrent.key.slice(0, 12),
      stagedUpdateId: updateId,
    });
    this.#report();
  }

  // ── The machine ───────────────────────────────────────────────────────────────────────────────────────────────

  async #tick(): Promise<void> {
    const { storage, now, setAlarm } = this.#deps;
    await this.#settleLate();
    const staged = storage.get<Build>(BUILDER_KEYS.stagedBuild);
    const committed = storage.get<Build>(BUILDER_KEYS.build);
    const live = isRunning(staged) ? staged : isRunning(committed) ? committed : undefined;
    if (live === undefined) {
      if (this.#imageMoved()) {
        try {
          await this.#poke("the Workspace image changed", "automatic");
        } catch (error) {
          this.#deps.log?.({
            t3flare: "base-build-watch-failed",
            error: errorText(error),
          });
          return setAlarm(now() + READ_RETRY_MS);
        }
        if (isRunning(storage.get<Build>(BUILDER_KEYS.build))) return this.#tick();
      }
      if (await this.#armSchedule(committed)) {
        try {
          await this.#poke("the scheduled rebuild", "scheduled");
        } catch (error) {
          this.#deps.log?.({
            t3flare: "base-build-schedule-failed",
            error: errorText(error),
          });
          return setAlarm(now() + READ_RETRY_MS);
        }
        if (isRunning(storage.get<Build>(BUILDER_KEYS.build))) return this.#tick();
        // It started nothing (nothing to build, a backoff): the watch's poll or the backoff's end, whichever comes first.
        const next = [this.#watching() ? now() + IMAGE_WATCH_POLL_MS : undefined, this.#backoffEnd()].filter(
          (at): at is number => at !== undefined,
        );
        if (next.length > 0) await setAlarm(Math.min(...next));
        return;
      }
      const awaiting =
        staged?.awaitingSnapshot === true ? staged : committed?.awaitingSnapshot === true ? committed : undefined;
      if (awaiting !== undefined) {
        // Its Container still runs (the snapshot is taken on it): it keeps its place under the budget.
        await this.#renewLease(awaiting);
        await setAlarm(now() + POLL_MS.snapshotting);
      } else if (this.#watching()) await setAlarm(now() + IMAGE_WATCH_POLL_MS);
      return;
    }
    try {
      switch (live.phase) {
        case "starting":
          return await this.#starting(live);
        case "running":
          return await this.#running(live);
        case "snapshotting":
          return await this.#snapshotting(live);
        case "proving":
          return await this.#proving(live);
      }
    } catch (error) {
      const message = errorText(error);
      this.#deps.log?.({
        t3flare: "base-build-tick-failed",
        build: live.id,
        phase: live.phase,
        error: message,
      });
      const key = live.stagedUpdateId !== undefined ? BUILDER_KEYS.stagedBuild : BUILDER_KEYS.build;
      const now_ = storage.get<Build>(key);
      if (!isRunning(now_) || now_.id !== live.id) return setAlarm(now() + POLL_MS.starting);
      const kept = this.#save(now_, { lastError: message });
      // A step that keeps throwing ends at its time limit, never building forever.
      const deadline = this.#deadlineOf(kept);
      if (deadline !== undefined && now() > deadline)
        return this.#fail(
          kept,
          null,
          `the ${kept.phase} step kept failing until ${this.#limitText(kept, `: ${message}`)}`,
        );
      await setAlarm(now() + POLL_MS.starting);
    }
  }

  /** When a failing key's backoff ends, if it is still ahead (`retryDelay`). */
  #backoffEnd(): number | undefined {
    const { storage, now } = this.#deps;
    const last = storage.get<Build>(BUILDER_KEYS.build);
    const current = storage.get<Current>(BUILDER_KEYS.current);
    if (last?.phase !== "failed" || last.key !== current?.key) return undefined;
    const at = (last.endedAt ?? last.startedAt) + retryDelay(this.#failures(last.key), retryMsOf(current));
    return at > now() ? at : undefined;
  }

  /** The image watch is on (SPI-1333); one past its bound, or with nothing to build or no image, is dropped. */
  #watching(): boolean {
    const { storage, now } = this.#deps;
    const watch = storage.get<ImageWatch>(BUILDER_KEYS.watch);
    if (watch === undefined) return false;
    const current = storage.get<Current>(BUILDER_KEYS.current);
    if (current?.nothingToBuild === true || watch.image === undefined || now() > watch.until) {
      storage.delete(BUILDER_KEYS.watch);
      return false;
    }
    return true;
  }

  /** While watching: the Workspace image moved since the last read (a deploy's rollout reached this object). */
  #imageMoved(): boolean {
    if (!this.#watching()) return false;
    const watch = this.#deps.storage.get<ImageWatch>(BUILDER_KEYS.watch)!;
    const image = this.#deps.image();
    if (image === undefined || image === watch.image) return false;
    this.#deps.log?.({ t3flare: "base-build-image-moved", image: image.slice(-24) });
    return true;
  }

  /**
   * The time limit `#deadlineOf` holds `build`'s phase to, named with its value, then `rest`, then where to change it
   * (ADR-0049 §4).
   */
  #limitText(build: Build, rest: string): string {
    const setup = build.phase === "starting" || build.phase === "running";
    const ms = setup ? build.setupMs : build.snapshotMs;
    return timeLimitHit(
      Math.round(ms / 60_000),
      "minute",
      { environment: setup ? "imageSetupMinutes" : "snapshotMinutes" },
      rest,
    );
  }

  /** When the step under way must have ended: the Image setup's limit, or the snapshot's (and the proof's). */
  #deadlineOf(build: Build): number | undefined {
    return build.phase === "starting" || build.phase === "running"
      ? build.setupDeadline
      : build.phaseAt + build.snapshotMs;
  }

  /**
   * The scheduled rebuild (ADR-0047 §5): whether it is due now; when not, the alarm is set for when it is. It is due
   * this many days after the last good one, and at the latest `expiryMarginMs` before that one counts as gone; a failed
   * attempt is retried on a backoff. The schedule is armed from the last good one after every build, failed ones included.
   */
  async #armSchedule(last: Build | undefined): Promise<boolean> {
    const { storage, now, setAlarm } = this.#deps;
    const current = storage.get<Current>(BUILDER_KEYS.current);
    const good = this.#good();
    if (current === undefined || current.rebuildEveryDays <= 0 || good === null || last?.awaitingSnapshot === true)
      return false;
    // The expiry's term is never sooner than one build after the last good one: `expiryMarginMs` is clamped for it.
    const due = Math.min(
      good.builtAt + current.rebuildEveryDays * DAY_MS,
      this.#aliveSince(good) + GOOD_FOR_MS - (current.expiryMarginMs ?? DAY_MS),
    );
    let at = due;
    // Tried since it fell due, and it did not end ready: again after a backoff.
    if (last !== undefined && last.stagedUpdateId === undefined && last.startedAt >= due && last.phase !== "ready")
      at = (last.endedAt ?? last.startedAt) + retryDelay(this.#failures(last.key), retryMsOf(current));
    if (now() < at) {
      await setAlarm(at);
      return false;
    }
    return true;
  }

  #save(build: Build, change: Partial<Build>): Build {
    const next = { ...build, ...change } as Build;
    const key = next.stagedUpdateId !== undefined ? BUILDER_KEYS.stagedBuild : BUILDER_KEYS.build;
    this.#deps.storage.put(key, next);
    return next;
  }

  #phase(build: Build, phase: Build["phase"], change: Partial<Build> = {}): Build {
    const next = this.#save(build, { ...change, phase, phaseAt: this.#deps.now() });
    this.#deps.log?.({
      t3flare: "base-build",
      build: build.id,
      phase,
      ...(build.stagedUpdateId === undefined ? {} : { stagedUpdateId: build.stagedUpdateId }),
    });
    this.#report();
    return next;
  }

  /** A snapshot is being taken now, by this instance (one a reset left behind will never answer). */
  #snapshotInFlight(): SnapshotCall | undefined {
    const call = this.#deps.storage.get<SnapshotCall>(BUILDER_KEYS.snapshot);
    return call !== undefined && call.result === undefined && call.epoch === this.#epoch ? call : undefined;
  }

  async #renewLease(build: Build): Promise<Build> {
    if (!build.inBudget || build.leased !== true || this.#deps.now() - (build.leaseAt ?? 0) < LEASE_RENEW_MS)
      return build;
    await this.#deps.lease.acquire(build.budget).catch(() => undefined);
    return this.#save(build, { leaseAt: this.#deps.now() });
  }

  /** Records a refused snapshot start when `monitor()` rejects during incremental `#starting` or `#proving`. */
  #watchMonitor(build: Build, phase: "starting" | "proving"): void {
    const { storage, container, now, setAlarm } = this.#deps;
    const key = build.stagedUpdateId !== undefined ? BUILDER_KEYS.stagedBuild : BUILDER_KEYS.build;
    container.monitor().catch((error: unknown) => {
      const kept = storage.get<Build>(key);
      if (kept?.id === build.id && kept.phase === phase && (phase === "proving" || kept.mode === "incremental")) {
        storage.put(BUILDER_KEYS.refused, { build: build.id, message: errorText(error) });
        void setAlarm(now()).catch(() => undefined);
      }
    });
  }

  /** Consumes a pending `BUILDER_KEYS.refused` entry recorded for `build`, or undefined when none. */
  #takeRefusal(build: Build): string | undefined {
    const refused = this.#deps.storage.get<{ readonly build: string; readonly message: string }>(BUILDER_KEYS.refused);
    if (refused?.build !== build.id) return undefined;
    this.#deps.storage.delete(BUILDER_KEYS.refused);
    return refused.message;
  }

  /** Marks `lastGood` gone when an incremental start from it was refused by the platform as missing/expired. */
  #markRefusedSnapshotGone(build: Build, message: string): void {
    if (build.incrementalFromSnapshotId === undefined || !isSnapshotRefusal(message)) return;
    const kept = this.#deps.storage.get<KeptSnapshot>(BUILDER_KEYS.good);
    if (kept?.id === build.incrementalFromSnapshotId && kept.gone !== true) {
      this.#deps.storage.put<KeptSnapshot>(BUILDER_KEYS.good, { ...kept, gone: true });
    }
  }

  /**
   * Re-checks incremental eligibility after the Builder Container boots and fresh inputs are read (closing TOCTOU
   * races if `lastGood`, `envKey`, or another CLI override changed mid-boot). Returns the refreshed `Build` when still
   * eligible, or `null` after triggering automatic fallback to a clean Full rebuild.
   */
  async #replanIncremental(
    build: Build,
    image: string,
    envKey: string,
    targetOverrides: ReadonlyArray<BuilderCliOverride>,
  ): Promise<Build | null> {
    if (build.mode !== "incremental") return build;
    const replan = planIncrementalBase({
      lastGood: this.#good(),
      image,
      envKey,
      targetOverrides,
      forced: build.forced,
      scheduled: build.scheduled,
      test: this.#test,
      incrementalFallback: build.incrementalFallback,
    });
    if (replan.mode !== "incremental" || replan.fromSnapshotId !== build.incrementalFromSnapshotId) {
      await this.#fallbackToFull(
        build,
        replan.mode === "full" ? replan.why : "lastGood changed while booting incremental Container",
      );
      return null;
    }
    return this.#save(build, { deltaOverrides: replan.deltaOverrides });
  }

  /**
   * Automatic once-only fallback from a failed incremental Base build to a clean Full rebuild from the Workspace image
   * (ADR-0054 #387): destroys the incremental Container (unless a snapshot is still in flight on it) and resets the
   * build to `mode: "full"` with `incrementalFallback: true` so it never loops infinitely.
   */
  async #fallbackToFull(build: Build, reason: string): Promise<void> {
    const { container, storage, now, random, setAlarm } = this.#deps;
    const snapshotting = this.#snapshotInFlight()?.build === build.id;
    this.#deps.log?.({
      t3flare: "base-build-incremental-fallback",
      build: build.id,
      phase: build.phase,
      reason,
      ...(build.stagedUpdateId === undefined ? {} : { stagedUpdateId: build.stagedUpdateId }),
    });
    storage.delete(BUILDER_KEYS.refused);
    if (!snapshotting) {
      storage.delete(BUILDER_KEYS.snapshot);
      if (container.running()) await container.destroy().catch(() => undefined);
    }
    const at = now();
    const {
      incrementalFromSnapshotId: _from,
      deltaOverrides: _delta,
      setupDeadline: _deadline,
      containerAt: _containerAt,
      startingEpoch: _startingEpoch,
      provingEpoch: _provingEpoch,
      snapshot: _snapshot,
      failure: _failure,
      lastError: _lastError,
      endedAt: _endedAt,
      ...base
    } = build;
    const next: Build = {
      ...base,
      id: hex(random(8)),
      mode: "full",
      incrementalFallback: true,
      phase: "starting",
      phaseAt: at,
      started: false,
      provingStarted: false,
      awaitingSnapshot: false,
    };
    const key = next.stagedUpdateId !== undefined ? BUILDER_KEYS.stagedBuild : BUILDER_KEYS.build;
    storage.put(key, next);
    this.#report();
    await setAlarm(snapshotting ? at + POLL_MS.snapshotting : at);
  }

  async #starting(build: Build): Promise<void> {
    const { container, storage, now, setAlarm } = this.#deps;
    // A canceled or timed-out build's snapshot is still being taken on this Container: renew any active lease and wait.
    if (this.#snapshotInFlight() !== undefined) {
      await this.#renewLease(build);
      return setAlarm(now() + POLL_MS.snapshotting);
    }
    // Clear any completed or reset-orphaned snapshot record from an earlier build (for example, an incremental snapshot
    // timeout that fell back to a full rebuild) now that no snapshot is in flight.
    const staleSnapshot = storage.get<SnapshotCall>(BUILDER_KEYS.snapshot);
    if (staleSnapshot !== undefined && staleSnapshot.build !== build.id) {
      storage.delete(BUILDER_KEYS.snapshot);
    }
    if (build.inBudget && build.leased !== true) {
      const lease = await this.#deps.lease
        .acquire(build.budget)
        .catch((error: unknown) => ({ ok: false, reason: String(error) }));
      if (!lease.ok) {
        if (build.waitingForBudget !== true) {
          this.#save(build, { waitingForBudget: true });
          this.#report();
        }
        return setAlarm(now() + BUDGET_RETRY_MS);
      }
      build = this.#save(build, { leased: true, leaseAt: now(), waitingForBudget: false });
      this.#report();
    }
    build = await this.#renewLease(build);
    if (build.mode === "incremental") {
      const refusedMessage = this.#takeRefusal(build);
      if (refusedMessage !== undefined) {
        this.#markRefusedSnapshotGone(build, refusedMessage);
        return this.#fallbackToFull(build, `incremental start from Base snapshot refused: ${refusedMessage}`);
      }
      if (build.started === true && build.startingEpoch !== this.#epoch) {
        if (!container.running())
          return this.#fallbackToFull(build, "incremental Container was not running after Builder reset");
        build = this.#save(build, { startingEpoch: this.#epoch });
        this.#watchMonitor(build, "starting");
      }
    }
    // A Container a reset (or the platform) lost after its start, past a probe's time to come up: started again.
    if (build.started === true && !container.running() && now() - (build.containerAt ?? 0) > PROBE_MS) {
      if (build.mode === "incremental")
        return this.#fallbackToFull(build, "incremental Container stopped before becoming ready");
      build = this.#save(build, { started: false });
    }
    if (build.started !== true) {
      // The Image setup's clock starts at the Container's first start, and is kept before the start, which may throw.
      build = this.#save(build, { setupDeadline: build.setupDeadline ?? now() + build.setupMs });
      if (now() > build.setupDeadline!) return this.#fail(build, null, this.#startLimit(build));
      // A Container left from a canceled build, or from before a reset.
      if (container.running()) await container.destroy().catch(() => undefined);
      if (build.mode === "incremental" && build.incrementalFromSnapshotId !== undefined) {
        storage.delete(BUILDER_KEYS.refused);
        try {
          container.start({
            from: { snapshot: build.incrementalFromSnapshotId },
            entrypoint: ["sleep", "infinity"],
            instance: build.instance,
          });
        } catch (error) {
          const message = errorText(error);
          this.#markRefusedSnapshotGone(build, message);
          return this.#fallbackToFull(build, `incremental start from Base snapshot threw: ${message}`);
        }
        build = this.#save(build, { started: true, containerAt: now(), startingEpoch: this.#epoch });
        this.#watchMonitor(build, "starting");
      } else {
        container.start({ from: { image: build.image }, entrypoint: ["sleep", "infinity"], instance: build.instance });
        build = this.#save(build, { started: true, containerAt: now() });
      }
    }
    if (now() > build.setupDeadline!) return this.#fail(build, null, this.#startLimit(build));
    const ready = await container.exec(["true"], { timeoutMs: PROBE_MS }).then(
      (answer) => answer.exitCode === 0,
      () => false,
    );
    if (!ready) {
      if (build.mode === "incremental") {
        const refusedMessage = this.#takeRefusal(build);
        if (refusedMessage !== undefined) {
          this.#markRefusedSnapshotGone(build, refusedMessage);
          return this.#fallbackToFull(build, `incremental start from Base snapshot refused: ${refusedMessage}`);
        }
      }
      return setAlarm(now() + POLL_MS.starting);
    }
    // The settings again, now that the Container is up: one that moved since the build began is a new key.
    const inputs = await this.#inputs();
    const freshSecrets = inputs.settings.variables
      .filter((variable) => variable.secret)
      .map((variable) => variable.value);
    let effectiveOverrides: ReadonlyArray<BuilderCliOverride>;
    if (build.stagedUpdateId !== undefined && build.stagedOverride !== undefined) {
      // If the Workspace image moved while booting the staged Container, destroy and restart on the new image instead of
      // stamping the new image's key onto a Container booted from the old image.
      if (inputs.image !== build.image) {
        if (build.mode === "incremental") {
          return this.#fallbackToFull(
            this.#save(build, { image: inputs.image, secrets: freshSecrets }),
            "Workspace image changed while booting incremental Container",
          );
        }
        if (container.running()) await container.destroy().catch(() => undefined);
        const { containerAt: _oldAt, ...rest } = build;
        this.#save(rest as Build, {
          image: inputs.image,
          started: false,
          secrets: freshSecrets,
        });
        return setAlarm(now() + POLL_MS.starting);
      }
      effectiveOverrides = mergeCliOverrides(inputs.settings.cliOverrides, build.stagedOverride);
      const stagedCurrent = await this.#currentOf({
        ...inputs,
        settings: { ...inputs.settings, cliOverrides: effectiveOverrides },
      });
      build = this.#save(build, {
        key: stagedCurrent.key,
        ...(stagedCurrent.envKey === undefined ? {} : { envKey: stagedCurrent.envKey }),
        secrets: freshSecrets,
        cliOverrides: effectiveOverrides,
        stagedRevision: inputs.settings.revision,
        ...(stagedCurrent.cliOverridesKey ? { stagedCliOverridesKey: stagedCurrent.cliOverridesKey } : {}),
        stagedRebuildEveryDays: stagedCurrent.rebuildEveryDays,
        ...(stagedCurrent.expiryMarginMs === undefined ? {} : { stagedExpiryMarginMs: stagedCurrent.expiryMarginMs }),
        ...(stagedCurrent.retryMs === undefined ? {} : { stagedRetryMs: stagedCurrent.retryMs }),
      });
      const replanned = await this.#replanIncremental(
        build,
        inputs.image,
        stagedCurrent.envKey ?? "",
        effectiveOverrides,
      );
      if (replanned === null) return;
      build = replanned;
    } else {
      const current = await this.#currentOf(inputs);
      if (current.key !== build.key) {
        this.#deps.storage.put(BUILDER_KEYS.current, current);
        await this.#end(build, "canceled");
        if (!current.nothingToBuild)
          this.#begin(inputs, current, build.reason, build.scheduled === true, build.forced === true);
        return setAlarm(now() + POLL_MS.starting);
      }
      effectiveOverrides = builderCliOverrides(inputs.settings.cliOverrides);
      build = this.#save(build, {
        ...(current.envKey === undefined ? {} : { envKey: current.envKey }),
        secrets: freshSecrets,
        ...(effectiveOverrides.length === 0 ? {} : { cliOverrides: effectiveOverrides }),
      });
      const replanned = await this.#replanIncremental(build, inputs.image, current.envKey ?? "", effectiveOverrides);
      if (replanned === null) return;
      build = replanned;
    }
    const { settings } = inputs;
    const write = async (path: string, text: string) => {
      const answer = await container.exec(["bash", "-c", WRITE_SCRIPT, "t3flare-builder", path], {
        stdin: text,
        timeoutMs: PROBE_MS,
      });
      if (answer.exitCode !== 0) throw new Error(`writing ${path} exited ${String(answer.exitCode)}`);
    };
    let launchEnv: Record<string, string>;
    let launchArgs: ReadonlyArray<string>;
    if (build.mode === "incremental") {
      const delta = build.deltaOverrides ?? [];
      if (delta.length === 0) return this.#fallbackToFull(build, "incremental build has empty CLI delta");
      await write(BUILDER_FILES.cliInstall, cliInstallScript(delta));
      await write(BUILDER_FILES.run, INCREMENTAL_RUN_SCRIPT);
      launchEnv = { ...this.#runEnv.commandEnv, HOME: OWNER_HOME };
      launchArgs = [];
    } else {
      await write(BUILDER_FILES.cliInstall, cliInstallScript(effectiveOverrides));
      await write(BUILDER_FILES.setup, settings.imageSetup);
      await write(BUILDER_FILES.mise, settings.globalMiseConfig);
      await write(BUILDER_FILES.laydown, LAYDOWN_SCRIPT);
      await write(BUILDER_FILES.run, RUN_SCRIPT);
      const mise = await sha256Hex(settings.globalMiseConfig);
      // Every Variable, then COMMAND_ENV, then HOME=/root (ADR-0047's preamble): what a Container's commands get.
      launchEnv = { ...variableEnv(settings.variables), ...this.#runEnv.commandEnv, HOME: OWNER_HOME };
      // The lay-down's install has the Container start's time limit (`globalMiseInstallMinutes`), which is not part of the
      // Base key: a changed limit builds nothing again.
      launchArgs = globalMiseArgs({
        revision: settings.revision,
        sha256: mise,
        source: "environment",
        mode: "lay-down",
        minutes: settings.globalMiseInstallMinutes,
      });
    }
    const launched = await container.exec(["bash", "-c", LAUNCH_SCRIPT, "t3flare-builder", ...launchArgs], {
      env: launchEnv,
      timeoutMs: PROBE_MS,
    });
    if (launched.exitCode !== 0) throw new Error(`the run's launch exited ${String(launched.exitCode)}`);
    this.#phase(build, "running");
    await setAlarm(now() + POLL_MS.running);
  }

  #startLimit(build: Build): string {
    return `the Builder's Container did not start within ${timeLimitHit(Math.round(build.setupMs / 60_000), "minute", { environment: "imageSetupMinutes" }, build.lastError === undefined ? "" : `: ${build.lastError}`)}`;
  }

  async #runningStage(build: Build): Promise<"cli-install" | "image-setup"> {
    if (build.mode === "incremental") return "cli-install";
    const stage = await this.#deps.container
      .exec(["bash", "-c", STAGE_SCRIPT], { timeoutMs: PROBE_MS })
      .then((res) => res.stdout.trim())
      .catch(() => "");
    return stage === "cli-install" ? "cli-install" : "image-setup";
  }

  async #running(build: Build): Promise<void> {
    const { container, now, setAlarm } = this.#deps;
    build = await this.#renewLease(build);
    const answer = await container.exec(["bash", "-c", EXIT_SCRIPT], { timeoutMs: PROBE_MS }).catch(() => undefined);
    const code = answer === undefined ? Number.NaN : Number.parseInt(answer.stdout.trim(), 10);
    if (Number.isInteger(code)) {
      if (code !== 0) {
        const stage = await this.#runningStage(build);
        const what = stage === "cli-install" ? "CLI override install" : "the Image setup";
        // A cli-install failure (download/checksum/npm/version error) would hit the same error in a full rebuild; fail fast.
        return this.#fail(
          build,
          code,
          `${what} exited ${code}`,
          {},
          { skipIncrementalFallback: stage === "cli-install" },
        );
      }
      this.#snapshot(this.#phase(build, "snapshotting"));
      return setAlarm(now() + POLL_MS.snapshotting);
    }
    if (answer === undefined && !container.running())
      return this.#fail(
        build,
        null,
        `the Builder's Container stopped while ${build.mode === "incremental" ? "CLI override install" : "the Image setup"} ran`,
      );
    if (build.setupDeadline !== undefined && now() > build.setupDeadline) {
      const stage = await this.#runningStage(build);
      const what = stage === "cli-install" ? "CLI override install" : "the Image setup";
      return this.#fail(
        build,
        null,
        `${what} ran past ${timeLimitHit(Math.round(build.setupMs / 60_000), "minute", { environment: "imageSetupMinutes" })}`,
        {},
        { skipIncrementalFallback: stage === "cli-install" },
      );
    }
    await setAlarm(now() + POLL_MS.running);
  }

  /** Takes the snapshot in the background and records how it ended; the alarm reads it (`#snapshotting`). */
  #snapshot(build: Build): void {
    const { storage, container } = this.#deps;
    const call: SnapshotCall = { build: build.id, epoch: this.#epoch };
    storage.put(BUILDER_KEYS.snapshot, call);
    const done = (result: NonNullable<SnapshotCall["result"]>) => {
      if (storage.get<SnapshotCall>(BUILDER_KEYS.snapshot)?.build === build.id)
        storage.put(BUILDER_KEYS.snapshot, { ...call, result });
      void this.#deps.setAlarm(this.#deps.now()).catch(() => undefined);
    };
    this.#deps.waitUntil(
      container.snapshot(`t3flare-${this.#test ? "test" : "base"}-${build.key.slice(0, 12)}-${build.id}`).then(
        (snapshot) => done({ ok: true, id: snapshot.id, size: snapshot.size }),
        (error: unknown) => done({ ok: false, error: errorText(error) }),
      ),
    );
  }

  async #snapshotting(build: Build): Promise<void> {
    const { storage, container, now, setAlarm } = this.#deps;
    build = await this.#renewLease(build);
    const call = storage.get<SnapshotCall>(BUILDER_KEYS.snapshot);
    if (call?.build === build.id && call.result !== undefined) {
      if (!call.result.ok) {
        storage.delete(BUILDER_KEYS.snapshot);
        return this.#fail(build, null, `the snapshot failed: ${call.result.error}`);
      }
      // Kept in the build before the call is let go, so a failure after this never loses the snapshot's id.
      await this.#prove(build, { id: call.result.id, size: call.result.size });
      storage.delete(BUILDER_KEYS.snapshot);
      return;
    }
    if (this.#snapshotInFlight() === undefined) {
      // A reset lost the call (its result will never come here): taken again while the Container still runs.
      if (!container.running())
        return this.#fail(build, null, "the Builder's Container stopped before its snapshot was taken");
      this.#snapshot(build);
      return setAlarm(now() + POLL_MS.snapshotting);
    }
    if (now() - build.phaseAt > build.snapshotMs) {
      // Reported failed, but never abandoned: the Container waits for the result, kept if its key is still current.
      return this.#fail(
        build,
        null,
        `the snapshot took longer than ${timeLimitHit(Math.round(build.snapshotMs / 60_000), "minute", { environment: "snapshotMinutes" })}`,
        {
          awaitingSnapshot: true,
        },
      );
    }
    await setAlarm(now() + POLL_MS.snapshotting);
  }

  /** A snapshot that ended after its build failed or was canceled: proved if its key is still current, else let go. */
  async #lateSnapshot(build: Build): Promise<void> {
    const { storage, container } = this.#deps;
    const call = storage.get<SnapshotCall>(BUILDER_KEYS.snapshot);
    if (call?.build === build.id && call.result === undefined && call.epoch === this.#epoch) return;
    storage.delete(BUILDER_KEYS.snapshot);
    const result = call?.build === build.id ? call.result : undefined;
    const current = storage.get<Current>(BUILDER_KEYS.current);
    const runningStaged = storage.get<Build>(BUILDER_KEYS.stagedBuild);
    const runningCommitted = storage.get<Build>(BUILDER_KEYS.build);
    const someoneElse =
      (isRunning(runningStaged) && runningStaged.id !== build.id) ||
      (isRunning(runningCommitted) && runningCommitted.id !== build.id);
    if (
      build.stagedUpdateId === undefined &&
      result?.ok === true &&
      build.phase === "failed" &&
      current?.key === build.key &&
      !someoneElse
    ) {
      this.#deps.log?.({ t3flare: "base-build-late-snapshot", build: build.id });
      // The failure goes: the build goes on to its proof.
      const { failure: _failure, ...kept } = build;
      return this.#prove(this.#save(kept as Build, { awaitingSnapshot: false }), { id: result.id, size: result.size });
    }
    this.#save(build, { awaitingSnapshot: false, secrets: [], secretsCleared: true });
    if (!someoneElse && container.running()) await container.destroy().catch(() => undefined);
    if (!someoneElse) await this.#release(build);
    if (!someoneElse && build.stagedUpdateId !== undefined) {
      const pending = this.#takePendingPoke();
      if (pending !== undefined) {
        await this.#poke(pending.reason, pending.trigger);
        if (isRunning(storage.get<Build>(BUILDER_KEYS.build))) await this.#deps.setAlarm(this.#deps.now());
      }
    }
  }

  /** The candidate is taken: the proof starts from it (`#proving`). */
  async #prove(build: Build, snapshot: { readonly id: string; readonly size: number }): Promise<void> {
    this.#deps.storage.delete(BUILDER_KEYS.refused);
    await this.#proving(this.#phase(build, "proving", { snapshot, provingStarted: false }));
  }

  async #proving(build: Build): Promise<void> {
    const { container, storage, now, setAlarm } = this.#deps;
    build = await this.#renewLease(build);
    if (build.provingStarted !== true && build.snapshot !== undefined) {
      if (container.running()) await container.destroy();
      container.start({ from: { snapshot: build.snapshot.id }, instance: build.instance });
      const proving = this.#save(build, { provingStarted: true, provingEpoch: this.#epoch, containerAt: now() });
      this.#watchMonitor(proving, "proving");
      return setAlarm(now() + POLL_MS.proving);
    }
    const refusedMessage = this.#takeRefusal(build);
    if (refusedMessage !== undefined) {
      return this.#fail(build, null, `a start from the snapshot failed: ${refusedMessage}`);
    }
    if (build.provingEpoch !== this.#epoch) {
      // A reset took the `monitor()` handler with the old instance: a start that is not running is not waited for.
      if (!container.running())
        return this.#fail(build, null, "a start from the snapshot was not running after the Builder was reset");
      this.#watchMonitor(this.#save(build, { provingEpoch: this.#epoch }), "proving");
    }
    const overrides = build.cliOverrides ?? [];
    const proved = await container.exec(["bash", "-c", proofScript(overrides)], { timeoutMs: PROBE_MS }).then(
      (answer) => answer.exitCode === 0,
      () => false,
    );
    if (proved && build.snapshot !== undefined) {
      const at = now();
      const good = goodOf(build, build.snapshot, at);
      if (build.stagedUpdateId !== undefined) {
        // Staged CLI update: hold the proved snapshot outside `good`/`current` until `EnvironmentDO` commits it.
        storage.put<StagedCliResult>(BUILDER_KEYS.stagedResult, {
          updateId: build.stagedUpdateId,
          status: "ready",
          key: build.key,
          snapshot: good,
          ...(build.stagedRevision === undefined ? {} : { revision: build.stagedRevision }),
          image: build.image,
          ...(build.stagedCliOverridesKey ? { cliOverridesKey: build.stagedCliOverridesKey } : {}),
          ...(build.stagedRebuildEveryDays === undefined ? {} : { rebuildEveryDays: build.stagedRebuildEveryDays }),
          ...(build.stagedExpiryMarginMs === undefined ? {} : { expiryMarginMs: build.stagedExpiryMarginMs }),
          ...(build.stagedRetryMs === undefined ? {} : { retryMs: build.stagedRetryMs }),
          at,
        });
      } else if (!this.#test) {
        // A test's snapshot is its result alone (kept in its build): never the Base snapshot.
        storage.put(BUILDER_KEYS.good, good);
      }
      this.#deps.log?.({ t3flare: "base-build-ready", build: build.id, size: good.size, tookMs: good.tookMs });
      return this.#end(build, "ready");
    }
    if (now() - build.phaseAt > build.snapshotMs)
      return this.#fail(
        build,
        null,
        `a start from the snapshot did not pass proof${overrides.length > 0 ? " (computerd and CLI version verification)" : " (computerd)"} within ${timeLimitHit(Math.round(build.snapshotMs / 60_000), "minute", { environment: "snapshotMinutes" })}`,
      );
    await setAlarm(now() + POLL_MS.proving);
  }

  async #fail(
    build: Build,
    exitCode: number | null,
    message: string,
    change: Partial<Build> = {},
    options: { readonly skipIncrementalFallback?: boolean } = {},
  ): Promise<void> {
    // Automatic once-only fallback for incremental-base issues (start refusal, snapshot, or proof); skip for
    // cli-install failures where retrying as a full rebuild wastes minutes hitting the same install error.
    if (
      build.mode === "incremental" &&
      build.incrementalFallback !== true &&
      options.skipIncrementalFallback !== true
    ) {
      return this.#fallbackToFull(build, `${build.phase}: ${message}`);
    }
    const { container, storage, now } = this.#deps;
    let output = "";
    // The secrets are cleared only once a build is over; a build that has none of them kept shows no output at all.
    if (container.running() && build.secretsCleared !== true) {
      // The kept bytes and the Container setup's margin, so a secret the window cuts at its head is still blanked whole:
      // the same window and blanking as a Container setup's report (`blankSecrets`).
      const tail = await container
        .exec(["bash", "-c", TAIL_SCRIPT, "t3flare-builder", String(build.outputBytes + SECRET_MARGIN_BYTES)], {
          timeoutMs: PROBE_MS,
        })
        .catch(() => undefined);
      output = blankSecrets(tail?.stdout ?? "", build.secrets, build.outputBytes);
    }
    const failure: BaseBuildFailure = {
      at: now(),
      phase: build.phase as BaseBuildPhase,
      exitCode,
      message: message.slice(0, BASE_BUILD_TEXT_CHARACTERS),
      output,
    };
    if (build.stagedUpdateId !== undefined) {
      storage.put<StagedCliResult>(BUILDER_KEYS.stagedResult, {
        updateId: build.stagedUpdateId,
        status: "failed",
        key: build.key,
        failure,
        at: failure.at,
      });
    }
    this.#deps.log?.({
      t3flare: "base-build-failed",
      build: build.id,
      phase: build.phase,
      exitCode,
      message,
      ...(build.stagedUpdateId === undefined ? {} : { stagedUpdateId: build.stagedUpdateId }),
    });
    await this.#end(this.#save(build, { ...change, failure }), "failed");
  }

  /**
   * Ends `build`: its opened secrets cleared, its Container destroyed (unless a snapshot is still being taken on it), its
   * lease released, and the schedule armed from the last good Base snapshot.
   */
  async #end(build: Build, phase: "ready" | "failed" | "canceled"): Promise<void> {
    const { container, storage, now, setAlarm } = this.#deps;
    const snapshotting =
      build.awaitingSnapshot === true ||
      (build.phase === "snapshotting" && this.#snapshotInFlight()?.build === build.id);
    const ended = this.#save(build, {
      phase,
      endedAt: now(),
      ...(snapshotting ? { awaitingSnapshot: true } : { secrets: [], secretsCleared: true }),
    });
    if (build.stagedUpdateId === undefined) {
      if (phase === "ready") storage.delete(BUILDER_KEYS.failures);
      else if (phase === "failed")
        storage.put(BUILDER_KEYS.failures, { key: build.key, count: this.#failures(build.key) + 1 });
    }
    if (!snapshotting) {
      if (container.running()) await container.destroy().catch(() => undefined);
      await this.#release(ended);
    }
    this.#deps.log?.({ t3flare: "base-build", build: build.id, phase });
    this.#report();
    if (snapshotting) await setAlarm(now() + POLL_MS.snapshotting);
    else if (build.stagedUpdateId !== undefined && phase !== "ready") {
      // If a poke or preempted build was deferred while this staged CLI update failed/canceled, replay it with its original trigger.
      const pending = this.#takePendingPoke();
      if (pending !== undefined) {
        await this.#poke(pending.reason, pending.trigger);
        if (isRunning(storage.get<Build>(BUILDER_KEYS.build))) return setAlarm(now());
      }
      if (await this.#armSchedule(storage.get<Build>(BUILDER_KEYS.build))) await setAlarm(now());
      else if (this.#watching()) await setAlarm(now() + IMAGE_WATCH_POLL_MS);
    } else if (await this.#armSchedule(storage.get<Build>(BUILDER_KEYS.build))) await setAlarm(now());
    else if (this.#watching()) await setAlarm(now() + IMAGE_WATCH_POLL_MS);
  }

  async #release(build: Build): Promise<void> {
    if (build.leased !== true) return;
    await this.#deps.lease.release().catch(() => undefined);
    this.#save(build, { leased: false });
  }
}
