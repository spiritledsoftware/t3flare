// @effect-diagnostics globalTimers:off globalDate:off cryptoRandomUUID:off
// Environment-side client for the Auth runner Container (ADR-0051 §3, SPI-1461): runs an interactive one-shot CLI
// process on the reserved `AUTH_RUNNER` `WorkspaceDO` instance (works with zero Projects/Workspaces), streams
// stdin/stdout/stderr via the Process channel framing protocol, forwards validated loopback OAuth callbacks, captures
// opaque auth files on exit, and guarantees Container cleanup via `stop()`.
import {
  AUTH_RUNNER,
  AUTH_RUNNER_READ_MAX_FAILURES,
  AUTH_RUNNER_READ_RETRY_BASE_MS,
  AUTH_RUNNER_READ_RETRY_MAX_MS,
} from "@t3flare/harness-registry";
import type {
  AuthRunnerCallbackAnswer,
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

import { ByteQueue, INPUT_PIECE_BYTES, ProcessRefused, QUEUE_BYTES, READ_WAIT_MS } from "./processChannel.ts";
import { byName, type Namespace, type WorkspaceRpc } from "./rpc.ts";

/** Subset of `WorkspaceRpc` used by the Auth runner client. */
export type AuthRunnerRemote = Pick<
  WorkspaceRpc,
  | "authRunnerStart"
  | "authRunnerInput"
  | "authRunnerRead"
  | "authRunnerSignal"
  | "authRunnerForwardCallback"
  | "authRunnerResult"
  | "authRunnerStop"
>;

export interface AuthRunnerClientOptions {
  readonly remote: () => AuthRunnerRemote;
  readonly environmentEpoch: number;
  readonly newKey?: () => string;
  readonly readWaitMs?: number;
}

export interface AuthRunnerRunInput {
  readonly argv: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
  readonly authFiles?: Readonly<Record<string, string>>;
  readonly capture?: AuthRunnerCaptureSpec;
  readonly timeoutMs?: number;
  readonly key?: string;
}

export interface AuthRunnerRunResult {
  readonly exitCode: number;
  readonly files: Readonly<Record<string, string>>;
  readonly captureError?: string;
}

export interface AuthRunnerHandle {
  readonly key: string;
  readonly stdout: ByteQueue;
  readonly stderr: ByteQueue;
  readonly exit: Promise<number>;
  write(chunk: Uint8Array): Promise<void>;
  closeStdin(): Promise<void>;
  forwardCallback(url: string, timeoutMs?: number): Promise<AuthRunnerCallbackAnswer>;
  signal(): Promise<void>;
  /** Waits for process exit and returns captured opaque auth files; cleans up the Container in `finally`. */
  complete(): Promise<AuthRunnerRunResult>;
  /** Signals and destroys the Auth runner Container immediately. */
  stop(): Promise<void>;
}

/** Creates an `AuthRunnerRemote` getter targeting the reserved `AUTH_RUNNER` `WorkspaceDO` instance. */
export const authRunnerRemoteOf =
  (workspaces: Namespace<WorkspaceRpc> | undefined): (() => AuthRunnerRemote) =>
  () =>
    byName(workspaces, AUTH_RUNNER, "WORKSPACES");

export const startAuthRunnerSession = async (
  options: AuthRunnerClientOptions,
  input: AuthRunnerRunInput,
): Promise<AuthRunnerHandle> => {
  const key = input.key ?? (options.newKey ?? (() => `proc-${crypto.randomUUID()}`))();
  const readWaitMs = options.readWaitMs ?? READ_WAIT_MS;
  const stdout = new ByteQueue(QUEUE_BYTES, "wait");
  const stderr = new ByteQueue(QUEUE_BYTES, "drop-oldest");
  let resolveExit!: (code: number) => void;
  const exit = new Promise<number>((resolve) => (resolveExit = resolve));

  const startPayload: AuthRunnerStartInput = {
    key,
    environmentEpoch: options.environmentEpoch,
    argv: input.argv,
    env: input.env,
    ...(input.authFiles === undefined ? {} : { authFiles: input.authFiles }),
    ...(input.capture === undefined ? {} : { capture: input.capture }),
    ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
  };

  let answer: AuthRunnerStartAnswer;
  try {
    answer = await options.remote().authRunnerStart(startPayload);
  } catch (error) {
    stdout.end();
    stderr.end();
    throw new ProcessRefused(`the Auth runner did not start the process: ${String(error)}`);
  }
  if (!answer.ok) {
    stdout.end();
    stderr.end();
    throw new ProcessRefused(answer.reason);
  }
  const epoch = answer.epoch;
  let exitCode: number | undefined;
  let nextFrame = 0;
  let nextInput = 0;
  let writes: Promise<void> = Promise.resolve();

  const finish = (code: number): void => {
    if (exitCode !== undefined) return;
    exitCode = code;
    stdout.end();
    stderr.end();
    resolveExit(code);
  };

  const checkAnswer = (reply: ProcessAnswer): void => {
    if (exitCode !== undefined) return;
    if (reply.epoch !== epoch || reply.unknown.includes(key)) {
      finish(129);
    }
  };

  const deliverFrame = async (frame: ProcessFrame): Promise<void> => {
    if (frame.key !== key || exitCode !== undefined || frame.seq < nextFrame) return;
    nextFrame = frame.seq + 1;
    if (frame.stream === "stdout" && frame.data !== undefined) await stdout.offer(frame.data);
    else if (frame.stream === "stderr" && frame.data !== undefined) await stderr.offer(frame.data);
    else if (frame.stream === "exit") finish(frame.code ?? 129);
  };

  const readLoop = async (): Promise<void> => {
    let ack = 0;
    let consecutiveFailures = 0;
    while (exitCode === undefined) {
      let readAnswer: ProcessReadAnswer;
      try {
        const req: ProcessReadInput = { keys: [key], ack, waitMs: readWaitMs };
        readAnswer = await options.remote().authRunnerRead(req);
        consecutiveFailures = 0;
      } catch {
        consecutiveFailures++;
        if (consecutiveFailures >= AUTH_RUNNER_READ_MAX_FAILURES) {
          finish(129);
          return;
        }
        await new Promise((resolve) =>
          setTimeout(
            resolve,
            Math.min(AUTH_RUNNER_READ_RETRY_MAX_MS, AUTH_RUNNER_READ_RETRY_BASE_MS * consecutiveFailures),
          ),
        );
        continue;
      }
      if (readAnswer.batch !== 0) ack = readAnswer.batch;
      for (const frame of readAnswer.frames) await deliverFrame(frame);
      if (exitCode === undefined) checkAnswer(readAnswer);
    }
  };
  void readLoop();

  const sendInput = async (data: Uint8Array | null): Promise<void> => {
    if (exitCode !== undefined) return;
    const seq = nextInput++;
    try {
      const reply: ProcessInputAnswer = await options.remote().authRunnerInput(key, seq, data);
      if (reply.accepted !== "written" && reply.accepted !== "duplicate") {
        finish(129);
      }
    } catch {
      finish(129);
    }
  };

  const stop = async (): Promise<void> => {
    try {
      await options.remote().authRunnerStop(key);
    } finally {
      finish(129);
    }
  };

  return {
    key,
    stdout,
    stderr,
    exit,
    write(chunk) {
      const pieces: Array<Uint8Array> = [];
      for (let at = 0; at < chunk.byteLength; at += INPUT_PIECE_BYTES) {
        pieces.push(chunk.subarray(at, Math.min(chunk.byteLength, at + INPUT_PIECE_BYTES)));
      }
      for (const piece of pieces) writes = writes.then(() => sendInput(piece));
      return writes;
    },
    closeStdin() {
      writes = writes.then(() => sendInput(null));
      return writes;
    },
    async forwardCallback(url, timeoutMs) {
      return options.remote().authRunnerForwardCallback({
        key,
        url,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      });
    },
    async signal() {
      if (exitCode !== undefined) return;
      await options
        .remote()
        .authRunnerSignal(key)
        .catch(() => undefined);
    },
    async complete() {
      try {
        const code = await exit;
        const result: AuthRunnerResultAnswer = await options.remote().authRunnerResult(key);
        if (!result.done || "unknown" in result) {
          return { exitCode: code, files: {} };
        }
        return {
          exitCode: result.exitCode,
          files: result.files,
          ...(result.captureError === undefined ? {} : { captureError: result.captureError }),
        };
      } finally {
        await options
          .remote()
          .authRunnerStop(key)
          .catch(() => undefined);
      }
    },
    stop,
  };
};
