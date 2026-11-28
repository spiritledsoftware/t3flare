// Unit tests for the Auth runner (ADR-0051 §3, SPI-1461): reserved-name identification, zero-Workspace execution,
// Process channel stdio streaming, validated loopback callback forwarding without query leaks, opaque file capture
// on exit, unconditional Container destruction in `finally`, and 6-minute DO alarm cleanup after DO reset.
// @effect-diagnostics globalTimers:off
import {
  AUTH_RUNNER,
  AUTH_RUNNER_ALARM_MS,
  AUTH_TIMEOUT_MS,
  MAX_CALLBACK_TIMEOUT_MS,
  MIN_AUTH_TIMEOUT_MS,
  MIN_CALLBACK_TIMEOUT_MS,
} from "@t3flare/harness-registry";
import type { ProcessFrame } from "@t3flare/workspace-client";
import { describe, expect, it } from "vitest";

import { AuthRunner, type AuthRunnerContainer, isAuthRunnerOf } from "../src/workspace/authRunner.ts";
import { bytes, type CliProcess, READ_BYTES, textOf } from "../src/workspace/processHost.ts";

const decoder = new TextDecoder();
const tick = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

const fakeProcess = () => {
  const written: Array<string> = [];
  let stdinClosed = false;
  let out!: ReadableStreamDefaultController<Uint8Array>;
  let err!: ReadableStreamDefaultController<Uint8Array>;
  let exit!: (code: number) => void;
  const process: CliProcess = {
    stdin: new WritableStream<Uint8Array>({
      write: (chunk) => void written.push(decoder.decode(chunk)),
      close: () => void (stdinClosed = true),
    }),
    stdout: new ReadableStream<Uint8Array>({ start: (c) => void (out = c) }),
    stderr: new ReadableStream<Uint8Array>({ start: (c) => void (err = c) }),
    exitCode: new Promise<number>((resolve) => (exit = resolve)),
  };
  return {
    process,
    written,
    stdinClosed: () => stdinClosed,
    out: (text: string) => out.enqueue(bytes(text)),
    err: (text: string) => err.enqueue(bytes(text)),
    exit: (code: number) => {
      out.close();
      err.close();
      exit(code);
    },
  };
};

const makeHarness = (
  options: {
    image?: string | undefined;
    captureResponse?: string;
    captureGate?: Promise<void>;
    destroyGate?: Promise<void>;
    callbackResponse?: string;
    failDestroyOnce?: boolean;
    failStart?: boolean;
  } = {},
) => {
  let now = 1_000_000;
  let running = false;
  let destroys = 0;
  let failDestroyLeft = options.failDestroyOnce === true ? 1 : 0;
  const alarms: Array<number | null> = [];
  const kv = new Map<string, unknown>();
  const logs: Array<Readonly<Record<string, unknown>>> = [];
  const execCalls: Array<{
    argv: ReadonlyArray<string>;
    stdin: string | undefined;
    env: Readonly<Record<string, string>> | undefined;
  }> = [];
  const spawns: Array<{ argv: ReadonlyArray<string>; env: Readonly<Record<string, string>> }> = [];
  const procs: Array<ReturnType<typeof fakeProcess>> = [];

  const container: AuthRunnerContainer = {
    running: () => running,
    start: () => {
      if (options.failStart === true) throw new Error("container start refused");
      running = true;
    },
    exec: async (argv, opts) => {
      execCalls.push({ argv, stdin: opts.stdin, env: opts.env });
      if (argv[0] === "/usr/bin/true") return { exitCode: 0, stdout: "", stderr: "" };
      const script = argv[2] ?? "";
      if (script.includes("captureRoot")) {
        if (options.captureGate !== undefined) await options.captureGate;
        return {
          exitCode: 0,
          stdout:
            options.captureResponse ??
            JSON.stringify({ ok: true, files: { ".gemini/oauth_creds.json": btoa('{"token":"opaque"}') } }) + "\n",
          stderr: "",
        };
      }
      if (script.includes("loopback callback")) {
        return {
          exitCode: 0,
          stdout: (options.callbackResponse ?? JSON.stringify({ ok: true, status: 200 })) + "\n",
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: JSON.stringify({ ok: true }) + "\n", stderr: "" };
    },
    spawn: async (argv, env) => {
      const p = fakeProcess();
      procs.push(p);
      spawns.push({ argv, env });
      return p.process;
    },
    destroy: async () => {
      if (options.destroyGate !== undefined) await options.destroyGate;
      destroys++;
      if (failDestroyLeft > 0) {
        failDestroyLeft--;
        throw new Error("transient destroy error");
      }
      running = false;
    },
  };

  const makeRunner = (epoch = 1) =>
    new AuthRunner({
      container,
      storage: {
        get: <T>(key: string) => kv.get(key) as T | undefined,
        put: <T>(key: string, value: T) => void kv.set(key, structuredClone(value)),
        delete: (key: string) => kv.delete(key),
      },
      image: () => ("image" in options ? options.image : "registry/workspace@sha256:abc"),
      setAlarm: async (at) => void alarms.push(at),
      deleteAlarm: async () => void alarms.push(null),
      epoch,
      now: () => now,
      sleep: () => Promise.resolve(),
      log: (event) => void logs.push(event),
    });

  return {
    runner: makeRunner(1),
    makeRunner,
    kv,
    alarms,
    logs,
    execCalls,
    spawns,
    procs,
    running: () => running,
    destroys: () => destroys,
    advance: (ms: number) => (now += ms),
  };
};

describe("isAuthRunnerOf", () => {
  it("recognizes the Auth runner by reserved name or mark, never a Workspace", () => {
    expect(isAuthRunnerOf(AUTH_RUNNER, undefined)).toBe(true);
    expect(isAuthRunnerOf(undefined, true)).toBe(true);
    expect(isAuthRunnerOf("my-workspace", undefined)).toBe(false);
    expect(isAuthRunnerOf(undefined, "test")).toBe(false);
    expect(isAuthRunnerOf(undefined, undefined)).toBe(false);
  });
});

describe("AuthRunner", () => {
  it("runs an interactive process, streams stdio, forwards a validated loopback callback, captures files, and destroys in finally", async () => {
    const h = makeHarness();
    const started = await h.runner.start({
      key: "proc-auth-1",
      environmentEpoch: 3,
      argv: ["/opt/t3flare/bin/agy", "acp", "--login"],
      env: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" },
      authFiles: { ".gemini/seed.json": btoa('{"init":1}') },
      capture: { root: ".gemini" },
    });
    expect(started).toEqual({ ok: true, epoch: 1 });
    expect(h.running()).toBe(true);
    // 6-minute DO alarm was armed past AUTH_TIMEOUT_MS
    expect(h.alarms[0]).toBe(1_000_000 + AUTH_RUNNER_ALARM_MS);
    expect(AUTH_RUNNER_ALARM_MS).toBeGreaterThan(AUTH_TIMEOUT_MS);

    // Interactive stdin & stdout/stderr streaming
    const proc = h.procs[0]!;
    proc.out("Open https://accounts.google.com/o/oauth2/auth\n");
    proc.err("waiting for callback\n");
    const inRes = await h.runner.input("proc-auth-1", 0, bytes("code-line\n"));
    expect(inRes.accepted).toBe("written");
    expect(proc.written).toEqual(["code-line\n"]);

    // Loopback callback forwarding: rejects wrong key or bad URL, accepts valid 127.0.0.1:<port>
    expect(
      await h.runner.forwardCallback({
        key: "proc-other",
        url: "http://127.0.0.1:45678/cb?code=SUPER_SECRET_1",
      }),
    ).toMatchObject({ ok: false });
    expect(
      await h.runner.forwardCallback({
        key: "proc-auth-1",
        url: "http://localhost:45678/cb?code=SUPER_SECRET_2",
      }),
    ).toMatchObject({ ok: false });

    const cb = await h.runner.forwardCallback({
      key: "proc-auth-1",
      url: "http://127.0.0.1:45678/oauth2callback?code=SUPER_SECRET_3&state=xyz",
    });
    expect(cb).toEqual({ ok: true, status: 200 });
    // Logs must never leak query parameters
    expect(JSON.stringify(h.logs)).not.toContain("SUPER_SECRET");
    // Proxy env vars stripped on callback exec
    const cbExec = h.execCalls.find((c) => (c.argv[2] ?? "").includes("loopback callback"));
    expect(cbExec?.env?.HTTP_PROXY).toBe("");
    expect(cbExec?.env?.NO_PROXY).toBe("127.0.0.1");

    // Process exits -> captures opaque files -> destroys Container in finally -> emits exit frame
    proc.exit(0);
    await tick();

    const frames: Array<ProcessFrame> = [];
    let ack = 0;
    for (let i = 0; i < 10; i++) {
      const read = await h.runner.read({ keys: ["proc-auth-1"], ack, waitMs: 0 });
      if (read.batch === 0) break;
      ack = read.batch;
      frames.push(...read.frames);
    }
    expect(textOf(frames, "proc-auth-1", "stdout")).toContain("accounts.google.com");
    expect(textOf(frames, "proc-auth-1", "stderr")).toContain("waiting for callback");
    expect(frames.at(-1)).toMatchObject({ key: "proc-auth-1", stream: "exit", code: 0 });

    // Container was destroyed in finally and active mark cleared
    expect(h.running()).toBe(false);
    expect(h.destroys()).toBe(1);
    expect(h.kv.size).toBe(0);

    // Result returns captured files once, then wipes memory
    const result = h.runner.result("proc-auth-1");
    expect(result).toEqual({
      done: true,
      epoch: 1,
      exitCode: 0,
      files: { ".gemini/oauth_creds.json": btoa('{"token":"opaque"}') },
    });
    expect(h.runner.result("proc-auth-1")).toEqual({ done: true, epoch: 1, unknown: true });
  });

  it("destroys the Container even if capture fails", async () => {
    const h = makeHarness({
      captureResponse: JSON.stringify({ ok: false, error: "captured files exceed MAX_CLI_SIGN_IN_BYTES" }),
    });
    const started = await h.runner.start({
      key: "proc-auth-2",
      environmentEpoch: 1,
      argv: ["/bin/true"],
      env: {},
      capture: { root: ".gemini" },
    });
    expect(started.ok).toBe(true);
    h.procs[0]!.exit(0);
    await tick();

    expect(h.running()).toBe(false);
    expect(h.destroys()).toBe(1);
    const result = h.runner.result("proc-auth-2");
    expect(result).toMatchObject({
      done: true,
      exitCode: 0,
      files: {},
      captureError: expect.stringMatching(/MAX_CLI_SIGN_IN_BYTES/),
    });
  });

  it("destroys an orphaned Container when the 6-minute DO alarm fires after a DO reset", async () => {
    const h = makeHarness({ failDestroyOnce: true });
    const started = await h.runner.start({
      key: "proc-auth-orphan",
      environmentEpoch: 1,
      argv: ["/bin/sleep", "600"],
      env: {},
    });
    expect(started.ok).toBe(true);
    expect(h.running()).toBe(true);

    // Simulate a DO reset: brand-new AuthRunner instance with the same KV storage and running Container
    const afterReset = h.makeRunner(2);
    h.advance(AUTH_RUNNER_ALARM_MS);

    // First alarm hits a transient destroy failure -> re-arms in 30 s
    await afterReset.alarm();
    expect(h.running()).toBe(true);
    expect(h.alarms.at(-1)).toBe(1_000_000 + AUTH_RUNNER_ALARM_MS + 30_000);

    // Second alarm succeeds -> Container destroyed and active mark cleared
    await afterReset.alarm();
    expect(h.running()).toBe(false);
    expect(h.kv.size).toBe(0);
  });

  it("destroys Container and clears active state if start fails", async () => {
    const h = makeHarness({ failStart: true });
    const started = await h.runner.start({
      key: "proc-auth-fail",
      environmentEpoch: 1,
      argv: ["/bin/true"],
      env: {},
    });
    expect(started).toMatchObject({ ok: false, reason: expect.stringMatching(/refused/) });
    expect(h.running()).toBe(false);
    expect(h.kv.size).toBe(0);
  });

  it("keeps key known during slow capture/destroy, refuses concurrent start, and returns captured files once finished", async () => {
    let releaseCapture!: () => void;
    const captureGate = new Promise<void>((resolve) => (releaseCapture = resolve));
    const h = makeHarness({ captureGate });
    const started = await h.runner.start({
      key: "proc-auth-slow",
      environmentEpoch: 1,
      argv: ["/bin/true"],
      env: {},
      capture: { root: ".gemini" },
    });
    expect(started.ok).toBe(true);

    // Process exits -> #finishSession enters `finishing` and blocks inside #captureAuthFiles
    h.procs[0]!.exit(0);
    await tick();

    // (a) A read arriving during slow capture must NOT report key as unknown
    const midRead = await h.runner.read({ keys: ["proc-auth-slow"], ack: 0, waitMs: 0 });
    expect(midRead.unknown).toEqual([]);
    expect(midRead.frames).toEqual([]);
    expect(h.runner.result("proc-auth-slow")).toEqual({ done: false, epoch: 1 });

    // (c) A concurrent start while finishing is refused cleanly
    const racingStart = await h.runner.start({
      key: "proc-auth-next",
      environmentEpoch: 1,
      argv: ["/bin/true"],
      env: {},
    });
    expect(racingStart).toMatchObject({ ok: false, reason: expect.stringMatching(/already in progress/) });

    // Release capture -> destroy runs -> result stored -> exit frame delivered
    releaseCapture();
    await tick();

    const finalRead = await h.runner.read({ keys: ["proc-auth-slow"], ack: 0, waitMs: 0 });
    expect(finalRead.unknown).toEqual([]);
    expect(finalRead.frames.at(-1)).toMatchObject({ key: "proc-auth-slow", stream: "exit", code: 0 });
    expect(h.runner.result("proc-auth-slow")).toEqual({
      done: true,
      epoch: 1,
      exitCode: 0,
      files: { ".gemini/oauth_creds.json": btoa('{"token":"opaque"}') },
    });
  });

  it("prevents #finishSession from repopulating results or double-emitting exit when stop() races with capture", async () => {
    let releaseCapture!: () => void;
    const captureGate = new Promise<void>((resolve) => (releaseCapture = resolve));
    const h = makeHarness({ captureGate });
    await h.runner.start({
      key: "proc-auth-stop-race",
      environmentEpoch: 1,
      argv: ["/bin/true"],
      env: {},
      capture: { root: ".gemini" },
    });

    h.procs[0]!.exit(0);
    await tick();

    // stop() arrives mid-capture
    await h.runner.stop("proc-auth-stop-race");
    expect(h.running()).toBe(false);
    expect(h.runner.result("proc-auth-stop-race")).toEqual({ done: true, epoch: 1, unknown: true });

    // Capture resolves afterwards: must NOT repopulate results or emit a second exit frame
    releaseCapture();
    await tick();

    expect(h.runner.result("proc-auth-stop-race")).toEqual({ done: true, epoch: 1, unknown: true });
    const drained: Array<ProcessFrame> = [];
    let ack = 0;
    for (let i = 0; i < 5; i++) {
      const r = await h.runner.read({ keys: ["proc-auth-stop-race"], ack, waitMs: 0 });
      if (r.batch === 0) break;
      ack = r.batch;
      drained.push(...r.frames);
    }
    const exits = drained.filter((f) => f.stream === "exit");
    expect(exits).toHaveLength(1);
    expect(exits[0]!.code).toBe(129);
  });

  it("does not destroy a newly started session's Container when an earlier aborted #finishSession settles late", async () => {
    let releaseCapture!: () => void;
    const captureGate = new Promise<void>((resolve) => (releaseCapture = resolve));
    const h = makeHarness({ captureGate });

    // Session 1 starts and exits into slow capture
    expect(
      (
        await h.runner.start({
          key: "proc-auth-s1",
          environmentEpoch: 1,
          argv: ["/bin/true"],
          env: {},
          capture: { root: ".gemini" },
        })
      ).ok,
    ).toBe(true);
    h.procs[0]!.exit(0);
    await tick();

    // stop() interrupts session 1 mid-capture and destroys session 1's Container
    await h.runner.stop("proc-auth-s1");
    expect(h.running()).toBe(false);
    expect(h.destroys()).toBe(1);

    // Session 2 starts immediately before session 1's capture promise settles
    expect(
      (
        await h.runner.start({
          key: "proc-auth-s2",
          environmentEpoch: 1,
          argv: ["/bin/sleep", "60"],
          env: {},
        })
      ).ok,
    ).toBe(true);
    expect(h.running()).toBe(true);
    expect(h.kv.size).toBe(1);

    // Session 1's stale capture now settles: must NOT destroy session 2's Container or clear its active mark!
    releaseCapture();
    await tick();

    expect(h.running()).toBe(true);
    expect(h.destroys()).toBe(1);
    expect(h.kv.size).toBe(1);
    expect(h.runner.result("proc-auth-s2")).toEqual({ done: false, epoch: 1 });

    await h.runner.stop("proc-auth-s2");
    expect(h.running()).toBe(false);
    expect(h.destroys()).toBe(2);
  });

  it("stop(oldKey) does not destroy a live newKey session", async () => {
    const h = makeHarness();
    expect(
      (
        await h.runner.start({
          key: "proc-auth-new",
          environmentEpoch: 1,
          argv: ["/bin/sleep", "60"],
          env: {},
        })
      ).ok,
    ).toBe(true);
    expect(h.running()).toBe(true);
    expect(h.kv.size).toBe(1);
    const alarmsBefore = h.alarms.length;

    // A late `finally { stop(oldKey) }` for a different key must not touch the live `newKey` session.
    await h.runner.stop("proc-auth-old");
    expect(h.running()).toBe(true);
    expect(h.destroys()).toBe(0);
    expect(h.kv.size).toBe(1);
    expect(h.alarms).toHaveLength(alarmsBefore);
    expect(h.runner.result("proc-auth-new")).toEqual({ done: false, epoch: 1 });

    // Stopping the actual live key tears down the Container and clears active state.
    await h.runner.stop("proc-auth-new");
    expect(h.running()).toBe(false);
    expect(h.destroys()).toBe(1);
    expect(h.kv.size).toBe(0);
    expect(h.alarms.at(-1)).toBeNull();
  });

  it("keeps key known across multi-batch reads when stdout exceeds READ_BYTES before exit", async () => {
    const h = makeHarness();
    await h.runner.start({
      key: "proc-auth-big",
      environmentEpoch: 1,
      argv: ["/bin/true"],
      env: {},
      capture: { root: ".gemini" },
    });

    const proc = h.procs[0]!;
    // Emit > READ_BYTES (1 MiB) across chunks while draining concurrently with exit
    const halfMib = "A".repeat(600 * 1024);
    proc.out(halfMib);
    await tick(5);
    const batch1 = await h.runner.read({ keys: ["proc-auth-big"], ack: 0, waitMs: 0 });
    expect(batch1.unknown).toEqual([]);
    expect(batch1.frames.length).toBeGreaterThan(0);

    // Enqueue two 600 KiB chunks (> READ_BYTES total) and exit immediately so batch 2 splits before exit
    proc.out(halfMib);
    proc.out(halfMib);
    proc.exit(0);
    await tick();

    const batch2 = await h.runner.read({ keys: ["proc-auth-big"], ack: batch1.batch, waitMs: 0 });
    expect(batch2.unknown).toEqual([]);
    expect(batch2.frames.some((f) => f.stream === "exit")).toBe(false);
    expect(batch2.frames.reduce((sum, f) => sum + (f.data?.byteLength ?? 0), 0)).toBeGreaterThanOrEqual(READ_BYTES);

    const batch3 = await h.runner.read({ keys: ["proc-auth-big"], ack: batch2.batch, waitMs: 0 });
    expect(batch3.unknown).toEqual([]);
    expect(batch3.frames.at(-1)).toMatchObject({ key: "proc-auth-big", stream: "exit", code: 0 });
  });

  it("rejects out-of-range timeoutMs on start and forwardCallback with named bounds instead of silently clamping", async () => {
    const h = makeHarness();
    expect(
      await h.runner.start({
        key: "proc-auth-t1",
        environmentEpoch: 1,
        argv: ["/bin/true"],
        env: {},
        timeoutMs: MIN_AUTH_TIMEOUT_MS - 1,
      }),
    ).toMatchObject({ ok: false, reason: expect.stringMatching(/MIN_AUTH_TIMEOUT_MS/) });
    expect(
      await h.runner.start({
        key: "proc-auth-t2",
        environmentEpoch: 1,
        argv: ["/bin/true"],
        env: {},
        timeoutMs: AUTH_TIMEOUT_MS + 1,
      }),
    ).toMatchObject({ ok: false, reason: expect.stringMatching(/AUTH_TIMEOUT_MS/) });

    expect(
      (
        await h.runner.start({
          key: "proc-auth-t3",
          environmentEpoch: 1,
          argv: ["/bin/true"],
          env: {},
        })
      ).ok,
    ).toBe(true);

    expect(
      await h.runner.forwardCallback({
        key: "proc-auth-t3",
        url: "http://127.0.0.1:45678/cb",
        timeoutMs: MIN_CALLBACK_TIMEOUT_MS - 1,
      }),
    ).toMatchObject({ ok: false, error: expect.stringMatching(/MIN_CALLBACK_TIMEOUT_MS/) });
    expect(
      await h.runner.forwardCallback({
        key: "proc-auth-t3",
        url: "http://127.0.0.1:45678/cb",
        timeoutMs: MAX_CALLBACK_TIMEOUT_MS + 1,
      }),
    ).toMatchObject({ ok: false, error: expect.stringMatching(/MAX_CALLBACK_TIMEOUT_MS/) });
    await h.runner.stop("proc-auth-t3");
  });
});
