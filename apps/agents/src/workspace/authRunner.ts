// @effect-diagnostics globalTimers:off globalConsole:off
// The Auth runner (ADR-0051 §3, SPI-1461): a dedicated reserved-name `WorkspaceDO` instance (`AUTH_RUNNER`) that
// boots a short-lived Container from the Workspace image with no Workspace files (works with zero Projects/Workspaces),
// runs one interactive CLI auth/sign-out/model-refresh process streaming stdin/stdout/stderr over the Process channel,
// forwards validated loopback OAuth callbacks inside that same Container, captures specified opaque auth files on exit,
// and destroys its Container in `finally` and on its 6-minute DO alarm.
import {
  AUTH_RUNNER,
  AUTH_RUNNER_ALARM_MS,
  AUTH_TIMEOUT_MS,
  type BaseBuildRecord,
  type ContainerInstance,
  DEFAULT_CALLBACK_TIMEOUT_MS,
  EMPTY_ENVIRONMENT,
  MAX_CALLBACK_TIMEOUT_MS,
  MAX_CLI_SIGN_IN_BYTES,
  MIN_AUTH_TIMEOUT_MS,
  MIN_CALLBACK_TIMEOUT_MS,
  normalizeCliSignInPath,
  normalizeCliSignInRoot,
  resolveEnvironment,
  SETTINGS_READ_MS,
  validateCliSignInBundle,
  validateLoopbackCallbackUrl,
} from "@t3flare/harness-registry";
import { COMMAND_ENV } from "@t3flare/sandbox-image/env";
import { killArgv } from "@t3flare/sandbox-image/kill";
import { cliHomeOf, isProcessMarker, PROCESS_SHELL } from "@t3flare/sandbox-image/process";
import type {
  AuthRunnerCallbackAnswer,
  AuthRunnerCallbackInput,
  AuthRunnerCaptureSpec,
  AuthRunnerResultAnswer,
  AuthRunnerStartAnswer,
  AuthRunnerStartInput,
  ProcessAnswer,
  ProcessFrame,
  ProcessInputAnswer,
  ProcessReadAnswer,
  ProcessReadInput,
} from "@t3flare/workspace-client";

import { readWithin } from "../readWithin.ts";
import {
  authRunnerProcessCommand,
  callbackForwardArgv,
  captureAuthArgv,
  materializeAuthArgv,
} from "./authRunnerScripts.ts";
import { isSnapshotRefusal } from "./baseStart.ts";
import { launchOf } from "./containerLaunch.ts";
import {
  BACKPRESSURE_BYTES,
  BATCH_BYTES,
  BATCH_MS,
  type CliProcess,
  ECHO_WINDOW_MS,
  READ_BYTES,
} from "./processHost.ts";

/** Whether an object is the Auth runner: by its reserved name, else by its stored mark (`AUTH_RUNNER_MARK_KEY`). */
export const isAuthRunnerOf = (name: string | undefined, mark: unknown): boolean =>
  name === AUTH_RUNNER || mark === true;

/** Active Auth runner run persisted in DO KV so the 6-minute alarm cleans up even after a DO reset. */
const ACTIVE_KEY = "t3flare:auth-runner:active";

/** How long `start` waits for the freshly started Container to answer its first exec (ms). */
const START_READY_TIMEOUT_MS = 60_000;
/** Poll interval while waiting for the Container to answer its first exec (ms). */
const START_READY_POLL_MS = 250;
/** Timeout for each readiness probe exec while waiting for a newly started Auth runner Container (ms). */
const START_PROBE_TIMEOUT_MS = 5_000;
/** Maximum time to wait for stdout/stderr readers to drain after process exit (guards broken pipes, ms). */
const STREAM_DRAIN_TIMEOUT_MS = 5_000;
/** TERM-before-KILL grace period passed to `killArgv` when signalling an Auth runner process (ms). */
const KILL_GRACE_MS = 2_000;
/** Timeout for the kill-script exec inside the Auth runner Container (guards unresponsive Containers, ms). */
const KILL_EXEC_TIMEOUT_MS = 10_000;
/** How long `materialize` or `capture` execs may take inside the Container (ms). */
const FILE_OP_TIMEOUT_MS = 30_000;
/** Retry delay when an alarm's Container destroy fails (ms). */
const DESTROY_RETRY_MS = 30_000;
/** Extra margin over callback HTTP timeout for the Node process exec wrapper inside the Container (ms). */
const CALLBACK_EXEC_MARGIN_MS = 5_000;

interface ActiveRecord {
  readonly key: string;
  readonly startedAt: number;
  readonly alarmAt: number;
}

/** Platform Container operations the Auth runner uses (real `ctx.container` in prod; fakeable in unit tests). */
export interface AuthRunnerContainer {
  running(): boolean;
  start(options: {
    readonly from: { readonly image: string } | { readonly snapshot: string };
    readonly entrypoint: ReadonlyArray<string>;
    readonly instance: ContainerInstance;
  }): void;
  exec(
    argv: ReadonlyArray<string>,
    options: { readonly stdin?: string; readonly env?: Readonly<Record<string, string>>; readonly timeoutMs: number },
  ): Promise<{ readonly exitCode: number | null; readonly stdout: string; readonly stderr: string }>;
  spawn(argv: ReadonlyArray<string>, env: Readonly<Record<string, string>>): Promise<CliProcess>;
  /** Settles when the running Container stops; rejects immediately when a start from a snapshot is refused. */
  monitor(): Promise<void>;
  destroy(): Promise<void>;
}

const utf8 = new TextEncoder();

/** Adapts `ctx.container` directly (no computer Workspace, no `/workspace` files) for the Auth runner. */
export const platformAuthRunnerContainer = (ctx: DurableObjectState): AuthRunnerContainer => {
  const container = (): Container => {
    if (ctx.container === undefined) throw new Error("t3flare: this Durable Object has no Container");
    return ctx.container;
  };
  return {
    running: () => ctx.container?.running === true,
    start: ({ from, entrypoint, instance }) => {
      const base = {
        enableInternet: true,
        entrypoint: [...entrypoint],
        // Never omitted: an omitted `instance` starts `lite`, whose disk is too small for the Workspace image.
        instance: instance as Exclude<ContainerInstance, "lite">,
      };
      if ("image" in from) container().start({ ...base, image: from.image });
      else container().start({ ...base, containerSnapshot: { id: from.snapshot } });
    },
    exec: async (argv, { stdin, env, timeoutMs }) => {
      const proc = await container().exec([...argv], {
        stdout: "pipe",
        stderr: "pipe",
        ...(stdin === undefined ? {} : { stdin: "pipe" as const }),
        ...(env === undefined ? {} : { env: { ...env } }),
      });
      if (stdin !== undefined) {
        const writer = proc.stdin?.getWriter();
        await writer?.write(utf8.encode(stdin));
        await writer?.close();
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const [output, exitCode] = await Promise.race([
          Promise.all([proc.output(), proc.exitCode.catch(() => null)]),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(`the Auth runner exec ran past its timeoutMs (${timeoutMs} ms)`)),
              timeoutMs,
            );
          }),
        ]);
        return {
          exitCode,
          stdout: new TextDecoder().decode(output.stdout),
          stderr: new TextDecoder().decode(output.stderr),
        };
      } catch (error) {
        proc.kill(9);
        throw error;
      } finally {
        clearTimeout(timer);
      }
    },
    spawn: async (argv, env) =>
      container().exec([...argv], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        env: { ...env },
      }),
    monitor: () => container().monitor(),
    destroy: () => container().destroy(),
  };
};

/** Optional Builder link so Auth runner boots from a valid Base snapshot without blocking on builds (ADR-0054 #385). */
export interface AuthRunnerBuilder {
  readonly record: () => Promise<BaseBuildRecord>;
  readonly refused: (id: string) => Promise<unknown>;
  readonly restored: (id: string) => Promise<unknown>;
  /** Bound for reading `record()` (ms; defaults to `SETTINGS_READ_MS`). */
  readonly boundMs?: number;
}

export interface AuthRunnerDeps {
  readonly container: AuthRunnerContainer;
  readonly storage: {
    get<T>(key: string): T | undefined;
    put<T>(key: string, value: T): void;
    delete(key: string): unknown;
  };
  readonly image: () => string | undefined;
  readonly builder?: AuthRunnerBuilder;
  readonly waitUntil?: (promise: Promise<unknown>) => void;
  readonly setAlarm: (at: number) => Promise<void>;
  readonly deleteAlarm?: () => Promise<void>;
  readonly epoch: number;
  readonly now: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly log?: (event: Readonly<Record<string, unknown>>) => void;
}

type SessionPhase = "running" | "finishing" | "closed";

interface AuthSession {
  readonly key: string;
  readonly capture: NormalizedCapture | undefined;
  process: CliProcess | undefined;
  writer: WritableStreamDefaultWriter<Uint8Array> | undefined;
  outSeq: number;
  nextInSeq: number;
  /**
   * Lifecycle phase:
   * - `running`: CLI process is live in the Container;
   * - `finishing`: process exited, awaiting capture + Container destroy before recording result and emitting `exit`;
   * - `closed`: teardown complete (or aborted by `stop`/`alarm`), result recorded (unless aborted) and `exit` enqueued.
   */
  phase: SessionPhase;
  /** Set by `stop()` or `alarm()` so an in-flight `#finishSession` never repopulates `#results` or double-emits `exit`. */
  aborted: boolean;
  timedOut: boolean;
  timeoutTimer: ReturnType<typeof setTimeout> | undefined;
}

interface NormalizedCapture {
  readonly root?: string;
  readonly files?: ReadonlyArray<string>;
}

interface CapturedOutcome {
  readonly exitCode: number;
  readonly files: Readonly<Record<string, string>>;
  readonly captureError?: string;
}

const DEFAULT_INSTANCE = launchOf({ settings: resolveEnvironment(EMPTY_ENVIRONMENT), source: "default" }).instance;
const { BASH_ENV: _bashEnv, ...AUTH_BASE_ENV } = COMMAND_ENV;

const normalizeCapture = (capture: AuthRunnerCaptureSpec | undefined): NormalizedCapture | undefined => {
  if (capture === undefined) return undefined;
  const root = capture.root === undefined ? undefined : normalizeCliSignInRoot(capture.root);
  const files = capture.files === undefined ? undefined : capture.files.map((file) => normalizeCliSignInPath(file));
  if (root === undefined && (files === undefined || files.length === 0)) return undefined;
  return {
    ...(root === undefined ? {} : { root }),
    ...(files === undefined ? {} : { files }),
  };
};

export class AuthRunner {
  readonly #deps: AuthRunnerDeps;
  #session: AuthSession | undefined;
  #startingKey: string | undefined;
  /** Captured opaque auth files in memory only (never DO storage), keyed by session key until read once. */
  readonly #results = new Map<string, CapturedOutcome>();
  #pending: Array<ProcessFrame> = [];
  #pendingBytes = 0;
  #sent: { readonly batch: number; readonly frames: ReadonlyArray<ProcessFrame> } | undefined;
  #batch = 0;
  #readers: Array<() => void> = [];
  #drained: Array<() => void> = [];
  #lastInput = 0;

  constructor(deps: AuthRunnerDeps) {
    this.#deps = deps;
  }

  #sleep(ms: number): Promise<void> {
    return this.#deps.sleep !== undefined ? this.#deps.sleep(ms) : new Promise((resolve) => setTimeout(resolve, ms));
  }

  #log(event: Readonly<Record<string, unknown>>): void {
    this.#deps.log?.({ t3flare: "auth-runner", ...event });
  }

  #hasBufferedFrames(key: string): boolean {
    return (
      this.#pending.some((frame) => frame.key === key) || this.#sent?.frames.some((frame) => frame.key === key) === true
    );
  }

  #isKnownKey(key: string): boolean {
    return (
      (this.#session !== undefined && this.#session.key === key && this.#session.phase !== "closed") ||
      this.#hasBufferedFrames(key)
    );
  }

  #answer(keys: ReadonlyArray<string>): ProcessAnswer {
    return {
      epoch: this.#deps.epoch,
      unknown: keys.filter((key) => !this.#isKnownKey(key)),
    };
  }

  async start(input: AuthRunnerStartInput): Promise<AuthRunnerStartAnswer> {
    const refuse = (reason: string): AuthRunnerStartAnswer => ({ ok: false, epoch: this.#deps.epoch, reason });
    if (!isProcessMarker(input.key)) return refuse(`t3flare: bad Auth runner process marker ${input.key}`);
    if (this.#startingKey !== undefined || (this.#session !== undefined && this.#session.phase !== "closed")) {
      return refuse("t3flare: another Auth runner operation is already in progress");
    }
    if (input.timeoutMs !== undefined) {
      if (
        typeof input.timeoutMs !== "number" ||
        !Number.isFinite(input.timeoutMs) ||
        input.timeoutMs < MIN_AUTH_TIMEOUT_MS ||
        input.timeoutMs > AUTH_TIMEOUT_MS
      ) {
        return refuse(
          `t3flare: Auth runner timeoutMs must be between MIN_AUTH_TIMEOUT_MS (${MIN_AUTH_TIMEOUT_MS} ms) and AUTH_TIMEOUT_MS (${AUTH_TIMEOUT_MS} ms), got ${String(input.timeoutMs)}`,
        );
      }
    }
    const image = this.#deps.image();
    if (image === undefined) return refuse("t3flare: no Workspace image is available for the Auth runner");

    let validatedAuth: Readonly<Record<string, string>> | undefined;
    let capture: NormalizedCapture | undefined;
    let command: string;
    try {
      if (input.authFiles !== undefined) {
        validatedAuth = validateCliSignInBundle({ files: input.authFiles }).files;
      }
      capture = normalizeCapture(input.capture);
      command = authRunnerProcessCommand({ marker: input.key, argv: input.argv });
    } catch (error) {
      return refuse(error instanceof Error ? error.message : String(error));
    }

    const timeoutMs = input.timeoutMs === undefined ? AUTH_TIMEOUT_MS : Math.floor(input.timeoutMs);

    this.#startingKey = input.key;
    const startedAt = this.#deps.now();
    const alarmAt = startedAt + AUTH_RUNNER_ALARM_MS;
    const active: ActiveRecord = { key: input.key, startedAt, alarmAt };

    try {
      // Clear stale results from any previous run so opaque bytes never linger in memory.
      this.#results.clear();
      this.#pending = [];
      this.#pendingBytes = 0;
      this.#sent = undefined;

      // Always start from a clean Container so zero state from an earlier auth run survives.
      if (this.#deps.container.running()) {
        await this.#deps.container.destroy().catch(() => undefined);
      }

      // Persist active mark and arm the 6-minute cleanup alarm BEFORE booting the Container.
      this.#deps.storage.put<ActiveRecord>(ACTIVE_KEY, active);
      await this.#deps.setAlarm(alarmAt);

      // Query Builder non-blocking for a proved Base snapshot on the current Workspace image (ADR-0054 #385).
      const snapshotId = await this.#pickBaseSnapshot(image);
      if (snapshotId !== undefined) {
        await this.#startFromSnapshotOrFallback(snapshotId, image);
      } else {
        this.#deps.container.start({
          from: { image },
          entrypoint: ["sleep", "infinity"],
          instance: DEFAULT_INSTANCE,
        });
        await this.#waitForContainerReady();
      }

      const home = cliHomeOf(input.key);
      if (validatedAuth !== undefined && Object.keys(validatedAuth).length > 0) {
        const res = await this.#deps.container.exec(materializeAuthArgv(), {
          stdin: JSON.stringify({ root: home, files: validatedAuth }),
          timeoutMs: FILE_OP_TIMEOUT_MS,
        });
        if (res.exitCode !== 0) {
          throw new Error(`failed to materialize auth files inside Auth runner (exit ${String(res.exitCode)})`);
        }
      }

      const env: Record<string, string> = {
        ...AUTH_BASE_ENV,
        HOME: home,
        ...input.env,
        T3FLARE_EXEC: input.key,
      };
      const proc = await this.#deps.container.spawn([PROCESS_SHELL, "-c", command], env);
      const session: AuthSession = {
        key: input.key,
        capture,
        process: proc,
        writer: proc.stdin?.getWriter() as WritableStreamDefaultWriter<Uint8Array> | undefined,
        outSeq: 0,
        nextInSeq: 0,
        phase: "running",
        aborted: false,
        timedOut: false,
        timeoutTimer: undefined,
      };
      this.#session = session;

      session.timeoutTimer = setTimeout(() => {
        if (session.phase !== "running") return;
        session.timedOut = true;
        const limitLabel =
          timeoutMs === AUTH_TIMEOUT_MS
            ? `AUTH_TIMEOUT_MS (${AUTH_TIMEOUT_MS} ms)`
            : `configured timeoutMs (${timeoutMs} ms, max AUTH_TIMEOUT_MS = ${AUTH_TIMEOUT_MS} ms)`;
        this.#frame(session, {
          stream: "stderr",
          data: utf8.encode(`t3flare: Auth runner operation timed out after ${limitLabel}\n`),
        });
        void this.signal(session.key).catch(() => undefined);
      }, timeoutMs);

      const reads = Promise.all([
        this.#readStream(session, proc.stdout, "stdout"),
        this.#readStream(session, proc.stderr, "stderr"),
      ]);

      void proc.exitCode
        .then(
          (code) => code,
          () => 129,
        )
        .then(async (code) => {
          await Promise.race([reads, this.#sleep(STREAM_DRAIN_TIMEOUT_MS)]);
          await this.#finishSession(session, session.timedOut ? 124 : code);
        });

      this.#log({ event: "started", key: input.key, timeoutMs });
      return { ok: true, epoch: this.#deps.epoch };
    } catch (error) {
      await this.#destroyAndClear(input.key);
      return refuse(error instanceof Error ? error.message : String(error));
    } finally {
      if (this.#startingKey === input.key) this.#startingKey = undefined;
    }
  }

  #reportBuilder(run: () => Promise<unknown>): void {
    const promise = run().then(
      () => undefined,
      () => undefined,
    );
    if (this.#deps.waitUntil !== undefined) this.#deps.waitUntil(promise);
    else void promise;
  }

  /**
   * Returns a valid proved Base snapshot id on `image` without waiting on any in-flight build; undefined when none is
   * available, when `nothingToBuild` is true (e.g. overrides reset to floor), or when the Builder does not answer.
   */
  async #pickBaseSnapshot(image: string): Promise<string | undefined> {
    const builder = this.#deps.builder;
    if (builder === undefined) return undefined;
    const boundMs = builder.boundMs ?? SETTINGS_READ_MS;
    const record = await readWithin(builder.record(), boundMs).catch(() => undefined);
    if (record === undefined || record.nothingToBuild === true) return undefined;
    const good = record.good;
    return good !== null && good.imageDigest === image ? good.id : undefined;
  }

  async #startFromSnapshotOrFallback(snapshotId: string, image: string): Promise<void> {
    const fallbackToImage = async (message: string) => {
      if (this.#deps.container.running()) {
        await this.#deps.container.destroy().catch(() => undefined);
      }
      if (this.#deps.builder !== undefined) {
        this.#reportBuilder(() => this.#deps.builder!.refused(snapshotId));
      }
      this.#log({ event: "base-snapshot-refused", snapshotId, message });
      this.#deps.container.start({
        from: { image },
        entrypoint: ["sleep", "infinity"],
        instance: DEFAULT_INSTANCE,
      });
      await this.#waitForContainerReady();
    };

    try {
      this.#deps.container.start({
        from: { snapshot: snapshotId },
        entrypoint: ["sleep", "infinity"],
        instance: DEFAULT_INSTANCE,
      });
    } catch (error) {
      if (isSnapshotRefusal(error)) {
        await fallbackToImage(error instanceof Error ? error.message : String(error));
        return;
      }
      throw error;
    }

    let waiting = true;
    let refusedMessage: string | undefined;
    let notifyRefusal!: () => void;
    const refusalPromise = new Promise<"refused">((resolve) => {
      notifyRefusal = () => resolve("refused");
    });

    void this.#deps.container.monitor().then(
      () => undefined,
      (error: unknown) => {
        if (!isSnapshotRefusal(error)) return;
        const message = error instanceof Error ? error.message : String(error);
        if (waiting) {
          refusedMessage = message;
          notifyRefusal();
        } else if (this.#deps.builder !== undefined) {
          this.#reportBuilder(() => this.#deps.builder!.refused(snapshotId));
        }
      },
    );

    let outcome: "ready" | "refused";
    try {
      outcome = await this.#waitForContainerReady(refusalPromise, () => refusedMessage !== undefined);
    } finally {
      waiting = false;
    }
    if (outcome === "refused") {
      await fallbackToImage(refusedMessage ?? "snapshot not found");
      return;
    }
    if (this.#deps.builder !== undefined) {
      this.#reportBuilder(() => this.#deps.builder!.restored(snapshotId));
    }
    this.#log({ event: "base-snapshot-restored", snapshotId });
  }

  async #waitForContainerReady(
    refusalPromise?: Promise<"refused">,
    isRefused: () => boolean = () => false,
  ): Promise<"ready" | "refused"> {
    const deadline = this.#deps.now() + START_READY_TIMEOUT_MS;
    let lastError: unknown;
    for (;;) {
      if (isRefused()) return "refused";
      try {
        const execPromise = this.#deps.container.exec(["/usr/bin/true"], { timeoutMs: START_PROBE_TIMEOUT_MS });
        const res =
          refusalPromise === undefined ? await execPromise : await Promise.race([execPromise, refusalPromise]);
        if (res === "refused") {
          void execPromise.catch(() => undefined);
          return "refused";
        }
        if (res.exitCode === 0) return "ready";
        lastError = new Error(`readiness probe exited ${String(res.exitCode)}`);
      } catch (error) {
        if (isRefused()) return "refused";
        lastError = error;
      }
      if (this.#deps.now() >= deadline) {
        throw new Error(
          `t3flare: the Auth runner Container did not become ready within START_READY_TIMEOUT_MS (${START_READY_TIMEOUT_MS} ms): ${String(lastError)}`,
        );
      }
      const slept =
        refusalPromise === undefined
          ? await this.#sleep(START_READY_POLL_MS).then(() => "slept" as const)
          : await Promise.race([this.#sleep(START_READY_POLL_MS).then(() => "slept" as const), refusalPromise]);
      if (slept === "refused") return "refused";
    }
  }

  async #readStream(session: AuthSession, stream: ReadableStream | null, name: "stdout" | "stderr"): Promise<void> {
    if (stream === null) return;
    const reader = stream.getReader();
    try {
      for (;;) {
        while (this.#pendingBytes >= BACKPRESSURE_BYTES && !session.aborted) {
          await new Promise<void>((resolve) => this.#drained.push(resolve));
        }
        if (session.aborted) break;
        const { done, value } = await reader.read();
        if (done || session.aborted) break;
        const bytes = value as Uint8Array;
        if (bytes.byteLength === 0) continue;
        this.#frame(session, { stream: name, data: bytes });
      }
    } catch {
      // Stream closes when the process or Container ends.
    }
  }

  #frame(session: AuthSession, frame: Omit<ProcessFrame, "key" | "seq">): void {
    this.#pending.push({ key: session.key, seq: session.outSeq++, ...frame });
    this.#pendingBytes += frame.data?.byteLength ?? 16;
    for (const wake of this.#readers.splice(0)) wake();
  }

  async #captureAuthFiles(session: AuthSession): Promise<{
    readonly files: Readonly<Record<string, string>>;
    readonly captureError?: string;
  }> {
    if (session.capture === undefined || !this.#deps.container.running()) {
      return { files: {} };
    }
    try {
      const payload = {
        root: cliHomeOf(session.key),
        ...(session.capture.root === undefined ? {} : { captureRoot: session.capture.root }),
        ...(session.capture.files === undefined ? {} : { captureFiles: session.capture.files }),
        maxBytes: MAX_CLI_SIGN_IN_BYTES,
      };
      const res = await this.#deps.container.exec(captureAuthArgv(), {
        stdin: JSON.stringify(payload),
        timeoutMs: FILE_OP_TIMEOUT_MS,
      });
      const lastLine = res.stdout.trim().split("\n").at(-1) ?? "";
      const parsed = JSON.parse(lastLine) as
        | { readonly ok: true; readonly files: Readonly<Record<string, string>> }
        | { readonly ok: false; readonly error: string };
      if (!parsed.ok) {
        return { files: {}, captureError: parsed.error };
      }
      const validated = validateCliSignInBundle({ files: parsed.files });
      return { files: validated.files };
    } catch (error) {
      return { files: {}, captureError: error instanceof Error ? error.message : String(error) };
    }
  }

  async #finishSession(session: AuthSession, exitCode: number): Promise<void> {
    if (session.phase !== "running") return;
    session.phase = "finishing";
    if (session.timeoutTimer !== undefined) {
      clearTimeout(session.timeoutTimer);
      session.timeoutTimer = undefined;
    }
    let captured: { readonly files: Readonly<Record<string, string>>; readonly captureError?: string } = { files: {} };
    try {
      captured = await this.#captureAuthFiles(session);
    } finally {
      // Destroy the Auth runner Container unconditionally in `finally` unless `stop()`/`alarm()` already aborted this
      // session (in which case it owns destruction and a newer session may already have launched a fresh Container).
      if (!session.aborted && this.#session === session) {
        await this.#destroyAndClear(session.key);
      }
    }
    // If `stop()` or `alarm()` aborted this session while capture/destroy was in flight, never repopulate `#results`
    // or emit a duplicate `exit` frame.
    if (session.aborted) return;
    this.#results.set(session.key, {
      exitCode,
      files: captured.files,
      ...(captured.captureError === undefined ? {} : { captureError: captured.captureError }),
    });
    session.phase = "closed";
    if (this.#session === session) this.#session = undefined;
    this.#frame(session, { stream: "exit", code: exitCode });
    this.#log({
      event: "exited",
      key: session.key,
      exitCode,
      capturedFiles: Object.keys(captured.files).length,
      captureError: captured.captureError ?? null,
    });
  }

  async #destroyAndClear(expectedKey?: string): Promise<boolean> {
    let destroyed = true;
    try {
      if (this.#deps.container.running()) {
        await this.#deps.container.destroy();
      }
    } catch (error) {
      destroyed = false;
      this.#log({ event: "destroy-failed", error: String(error) });
    }
    if (destroyed) {
      const activeKey = this.#deps.storage.get<ActiveRecord>(ACTIVE_KEY)?.key;
      const stillOwned =
        expectedKey === undefined
          ? this.#startingKey === undefined &&
            (this.#session === undefined || this.#session.phase === "closed") &&
            activeKey === undefined
          : (this.#startingKey === undefined || this.#startingKey === expectedKey) &&
            (this.#session === undefined || this.#session.key === expectedKey) &&
            (activeKey === undefined || activeKey === expectedKey);
      if (stillOwned) {
        this.#deps.storage.delete(ACTIVE_KEY);
        if (this.#deps.deleteAlarm !== undefined) {
          await this.#deps.deleteAlarm().catch(() => undefined);
        }
      }
    }
    return destroyed;
  }

  async input(key: string, seq: number, data: Uint8Array | null): Promise<ProcessInputAnswer> {
    const session = this.#session;
    if (session === undefined || session.key !== key || session.phase !== "running") {
      return { ...this.#answer([key]), accepted: "unknown" };
    }
    if (seq < session.nextInSeq) return { ...this.#answer([]), accepted: "duplicate" };
    if (seq > session.nextInSeq) {
      await this.signal(key);
      return { ...this.#answer([]), accepted: "gap" };
    }
    session.nextInSeq++;
    this.#lastInput = this.#deps.now();
    try {
      if (data === null) await session.writer?.close();
      else await session.writer?.write(data);
      return { ...this.#answer([]), accepted: "written" };
    } catch {
      await this.signal(key);
      return { ...this.#answer([]), accepted: "failed" };
    }
  }

  async read(input: ProcessReadInput): Promise<ProcessReadAnswer> {
    if (this.#sent !== undefined && input.ack !== this.#sent.batch) {
      return { ...this.#answer(input.keys), batch: this.#sent.batch, frames: this.#sent.frames };
    }
    this.#sent = undefined;
    if (this.#pending.length === 0 && input.waitMs > 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, input.waitMs);
        this.#readers.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      if (this.#pending.length > 0 && this.#pendingBytes < BATCH_BYTES) {
        await this.#sleep(this.#deps.now() - this.#lastInput < ECHO_WINDOW_MS ? BATCH_MS : BATCH_MS * 2);
      }
    }
    const frames: Array<ProcessFrame> = [];
    let bytes = 0;
    while (this.#pending.length > 0 && (frames.length === 0 || bytes < READ_BYTES)) {
      const frame = this.#pending.shift()!;
      frames.push(frame);
      bytes += frame.data?.byteLength ?? 16;
    }
    this.#pendingBytes -= bytes;
    for (const resolve of this.#drained.splice(0)) resolve();
    if (frames.length === 0) return { ...this.#answer(input.keys), batch: 0, frames };
    this.#sent = { batch: ++this.#batch, frames };
    // Compute `unknown` AFTER building `#sent` so multi-batch drains (stdout > READ_BYTES) never mark `key` unknown
    // before the caller receives and acknowledges the final `exit` batch.
    return { ...this.#answer(input.keys), batch: this.#batch, frames };
  }

  async signal(key: string): Promise<ProcessAnswer> {
    const session = this.#session;
    if (session === undefined || session.key !== key || session.phase !== "running") return this.#answer([key]);
    if (!this.#deps.container.running()) {
      await this.#finishSession(session, 129);
      return this.#answer([]);
    }
    const argv = killArgv([key], KILL_GRACE_MS);
    if (argv.length > 0) {
      await this.#deps.container.exec(argv, { timeoutMs: KILL_EXEC_TIMEOUT_MS }).catch(() => undefined);
    }
    return this.#answer([]);
  }

  /**
   * Authenticated loopback callback-forwarding RPC (ADR-0051 §3, SPI-1461): verifies `input.key` matches the live
   * Auth runner session, strictly validates `http://127.0.0.1:<port>/…` (`port >= 1024`, no credentials/fragment),
   * and executes a proxy-free local `GET` inside that same Auth runner Container without logging query parameters.
   */
  async forwardCallback(input: AuthRunnerCallbackInput): Promise<AuthRunnerCallbackAnswer> {
    const session = this.#session;
    if (
      session === undefined ||
      session.phase !== "running" ||
      session.key !== input.key ||
      !this.#deps.container.running()
    ) {
      return { ok: false, error: "t3flare: no active Auth runner session for this key" };
    }
    if (input.timeoutMs !== undefined) {
      if (
        typeof input.timeoutMs !== "number" ||
        !Number.isFinite(input.timeoutMs) ||
        input.timeoutMs < MIN_CALLBACK_TIMEOUT_MS ||
        input.timeoutMs > MAX_CALLBACK_TIMEOUT_MS
      ) {
        return {
          ok: false,
          error: `t3flare: loopback callback timeoutMs must be between MIN_CALLBACK_TIMEOUT_MS (${MIN_CALLBACK_TIMEOUT_MS} ms) and MAX_CALLBACK_TIMEOUT_MS (${MAX_CALLBACK_TIMEOUT_MS} ms), got ${String(input.timeoutMs)}`,
        };
      }
    }
    let validated: ReturnType<typeof validateLoopbackCallbackUrl>;
    try {
      validated = validateLoopbackCallbackUrl(input.url);
    } catch (error) {
      this.#log({ event: "callback-rejected", key: input.key });
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    const timeoutMs = input.timeoutMs === undefined ? DEFAULT_CALLBACK_TIMEOUT_MS : Math.floor(input.timeoutMs);
    try {
      const res = await this.#deps.container.exec(callbackForwardArgv(), {
        stdin: JSON.stringify({ url: validated.url.href, timeoutMs }),
        // Explicitly strip proxy variables so the local loopback GET never touches a proxy.
        env: {
          HTTP_PROXY: "",
          HTTPS_PROXY: "",
          ALL_PROXY: "",
          http_proxy: "",
          https_proxy: "",
          all_proxy: "",
          NO_PROXY: "127.0.0.1",
        },
        timeoutMs: timeoutMs + CALLBACK_EXEC_MARGIN_MS,
      });
      const lastLine = res.stdout.trim().split("\n").at(-1) ?? "";
      const parsed = JSON.parse(lastLine) as AuthRunnerCallbackAnswer;
      // Never log `url` or `search` (may contain OAuth `code` / `state`).
      this.#log({
        event: "callback-forwarded",
        key: input.key,
        port: validated.port,
        pathname: validated.url.pathname,
        ok: parsed.ok,
        status: parsed.status ?? null,
      });
      return parsed;
    } catch {
      this.#log({
        event: "callback-failed",
        key: input.key,
        port: validated.port,
        pathname: validated.url.pathname,
      });
      return { ok: false, error: "t3flare: loopback callback delivery failed inside the Auth runner Container" };
    }
  }

  /**
   * Reads the captured result for `key` once the process has finished capturing and destroying its Container,
   * clearing opaque captured bytes from memory on delivery.
   */
  result(key: string): AuthRunnerResultAnswer {
    if (this.#session !== undefined && this.#session.key === key && this.#session.phase !== "closed") {
      return { done: false, epoch: this.#deps.epoch };
    }
    const outcome = this.#results.get(key);
    if (outcome === undefined) return { done: true, epoch: this.#deps.epoch, unknown: true };
    this.#results.delete(key);
    return {
      done: true,
      epoch: this.#deps.epoch,
      exitCode: outcome.exitCode,
      files: outcome.files,
      ...(outcome.captureError === undefined ? {} : { captureError: outcome.captureError }),
    };
  }

  /** Stops any active (or finishing) Auth runner session, destroys its Container in `finally`, and clears memory. */
  async stop(key?: string): Promise<void> {
    const session = this.#session;
    if (key !== undefined) {
      const matchesSession = session !== undefined && session.key === key && session.phase !== "closed";
      const matchesOrphanActive =
        session === undefined &&
        this.#startingKey === undefined &&
        this.#deps.storage.get<ActiveRecord>(ACTIVE_KEY)?.key === key;
      if (!matchesSession && !matchesOrphanActive) {
        this.#results.delete(key);
        return;
      }
      try {
        if (matchesSession) {
          session.aborted = true;
          session.phase = "closed";
          if (session.timeoutTimer !== undefined) {
            clearTimeout(session.timeoutTimer);
            session.timeoutTimer = undefined;
          }
          this.#session = undefined;
          for (const resolve of this.#drained.splice(0)) resolve();
          this.#frame(session, { stream: "exit", code: 129 });
        }
        this.#results.delete(key);
      } finally {
        await this.#destroyAndClear(key);
      }
      return;
    }

    const expectedKey = session?.key ?? this.#deps.storage.get<ActiveRecord>(ACTIVE_KEY)?.key;
    try {
      if (session !== undefined && session.phase !== "closed") {
        session.aborted = true;
        session.phase = "closed";
        if (session.timeoutTimer !== undefined) {
          clearTimeout(session.timeoutTimer);
          session.timeoutTimer = undefined;
        }
        this.#session = undefined;
        for (const resolve of this.#drained.splice(0)) resolve();
        this.#frame(session, { stream: "exit", code: 129 });
      }
      this.#results.clear();
    } finally {
      await this.#destroyAndClear(expectedKey);
    }
  }

  /**
   * 6-minute DO alarm (past `AUTH_TIMEOUT_MS`): destroys any orphaned Auth runner Container even after a DO reset.
   * Re-arms in 30 s if `destroy()` fails so no Container is abandoned.
   */
  async alarm(): Promise<void> {
    const active = this.#deps.storage.get<ActiveRecord>(ACTIVE_KEY);
    if (active === undefined && !this.#deps.container.running() && this.#session === undefined) {
      return;
    }
    const expectedKey = active?.key ?? this.#session?.key;
    this.#log({
      event: "alarm-cleanup",
      key: expectedKey ?? null,
      running: this.#deps.container.running(),
    });
    if (this.#session !== undefined && this.#session.phase !== "closed") {
      const session = this.#session;
      session.aborted = true;
      session.phase = "closed";
      if (session.timeoutTimer !== undefined) {
        clearTimeout(session.timeoutTimer);
        session.timeoutTimer = undefined;
      }
      this.#session = undefined;
      for (const resolve of this.#drained.splice(0)) resolve();
      this.#frame(session, { stream: "exit", code: 124 });
    }
    this.#results.clear();
    const destroyed = await this.#destroyAndClear(expectedKey);
    if (!destroyed && this.#startingKey === undefined && this.#session === undefined) {
      await this.#deps.setAlarm(this.#deps.now() + DESTROY_RETRY_MS);
    }
  }
}
