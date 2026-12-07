// Auth runner security & race invariants (ADR-0051 §3, SPI-1461): validated loopback callback without query leaks,
// single-read credential wipe + unconditional Container destruction, and stop()/capture race isolation across sessions.
// @effect-diagnostics globalTimers:off
import { AUTH_RUNNER_ALARM_MS, AUTH_TIMEOUT_MS } from "@t3flare/harness-registry";
import { describe, expect, it } from "vitest";

import { AuthRunner, type AuthRunnerContainer } from "../src/workspace/authRunner.ts";
import { type CliProcess } from "../src/workspace/processHost.ts";

const tick = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

const fakeProcess = () => {
  let out!: ReadableStreamDefaultController<Uint8Array>;
  let err!: ReadableStreamDefaultController<Uint8Array>;
  let exit!: (code: number) => void;
  const process: CliProcess = {
    stdin: new WritableStream<Uint8Array>(),
    stdout: new ReadableStream<Uint8Array>({ start: (c) => void (out = c) }),
    stderr: new ReadableStream<Uint8Array>({ start: (c) => void (err = c) }),
    exitCode: new Promise<number>((resolve) => (exit = resolve)),
  };
  return {
    process,
    exit: (code: number) => {
      out.close();
      err.close();
      exit(code);
    },
  };
};

const makeHarness = (options: { captureGate?: Promise<void> } = {}) => {
  const alarms: Array<number | null> = [];
  const kv = new Map<string, unknown>();
  const logs: Array<Readonly<Record<string, unknown>>> = [];
  const execCalls: Array<{ argv: ReadonlyArray<string>; env: Readonly<Record<string, string>> | undefined }> = [];
  const procs: Array<ReturnType<typeof fakeProcess>> = [];
  let running = false;
  let destroys = 0;

  const container: AuthRunnerContainer = {
    running: () => running,
    start: () => void (running = true),
    exec: async (argv, opts) => {
      execCalls.push({ argv, env: opts.env });
      if (argv[0] === "/usr/bin/true") return { exitCode: 0, stdout: "", stderr: "" };
      const script = argv[2] ?? "";
      if (script.includes("captureRoot")) {
        if (options.captureGate !== undefined) await options.captureGate;
        return {
          exitCode: 0,
          stdout:
            JSON.stringify({ ok: true, files: { ".gemini/oauth_creds.json": btoa('{"token":"opaque"}') } }) + "\n",
          stderr: "",
        };
      }
      if (script.includes("loopback callback"))
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, status: 200 }) + "\n", stderr: "" };
      return { exitCode: 0, stdout: JSON.stringify({ ok: true }) + "\n", stderr: "" };
    },
    spawn: async () => {
      const p = fakeProcess();
      procs.push(p);
      return p.process;
    },
    destroy: async () => {
      destroys++;
      running = false;
    },
  };

  const runner = new AuthRunner({
    container,
    storage: {
      get: <T>(key: string) => kv.get(key) as T | undefined,
      put: <T>(key: string, value: T) => void kv.set(key, structuredClone(value)),
      delete: (key: string) => kv.delete(key),
    },
    image: () => "registry/workspace@sha256:abc",
    setAlarm: async (at) => void alarms.push(at),
    deleteAlarm: async () => void alarms.push(null),
    epoch: 1,
    now: () => 1_000_000,
    sleep: () => Promise.resolve(),
    log: (event) => void logs.push(event),
  });

  return { runner, kv, alarms, logs, execCalls, procs, running: () => running, destroys: () => destroys };
};

describe("AuthRunner", () => {
  it("validates loopback callbacks without logging query secrets, wipes captured credentials on read, and destroys Container in finally", async () => {
    const h = makeHarness();
    expect(
      await h.runner.start({
        key: "proc-auth-1",
        environmentEpoch: 3,
        argv: ["/opt/t3flare/bin/agy", "acp", "--login"],
        env: {},
        capture: { root: ".gemini" },
      }),
    ).toEqual({ ok: true, epoch: 1 });
    expect(h.alarms[0]).toBe(1_000_000 + AUTH_RUNNER_ALARM_MS);
    expect(AUTH_RUNNER_ALARM_MS).toBeGreaterThan(AUTH_TIMEOUT_MS);

    expect(
      await h.runner.forwardCallback({ key: "proc-other", url: "http://127.0.0.1:45678/cb?code=SUPER_SECRET_1" }),
    ).toMatchObject({ ok: false });
    expect(
      await h.runner.forwardCallback({ key: "proc-auth-1", url: "http://localhost:45678/cb?code=SUPER_SECRET_2" }),
    ).toMatchObject({ ok: false });
    expect(
      await h.runner.forwardCallback({
        key: "proc-auth-1",
        url: "http://127.0.0.1:45678/oauth2callback?code=SUPER_SECRET_3&state=xyz",
      }),
    ).toEqual({ ok: true, status: 200 });
    expect(JSON.stringify(h.logs)).not.toContain("SUPER_SECRET");
    const cbExec = h.execCalls.find((c) => (c.argv[2] ?? "").includes("loopback callback"));
    expect(cbExec?.env?.HTTP_PROXY).toBe("");
    expect(cbExec?.env?.NO_PROXY).toBe("127.0.0.1");

    h.procs[0]!.exit(0);
    await tick();
    expect(h.running()).toBe(false);
    expect(h.destroys()).toBe(1);
    expect(h.kv.size).toBe(0);

    // Captured files returned once, then wiped from memory.
    expect(h.runner.result("proc-auth-1")).toEqual({
      done: true,
      epoch: 1,
      exitCode: 0,
      files: { ".gemini/oauth_creds.json": btoa('{"token":"opaque"}') },
    });
    expect(h.runner.result("proc-auth-1")).toEqual({ done: true, epoch: 1, unknown: true });
  });

  it("does not destroy a new session's Container or repopulate results when an aborted session's capture settles late", async () => {
    let releaseCapture!: () => void;
    const h = makeHarness({ captureGate: new Promise<void>((resolve) => (releaseCapture = resolve)) });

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

    await h.runner.stop("proc-auth-s1");
    expect(h.running()).toBe(false);
    expect(h.destroys()).toBe(1);

    // Session 2 starts before session 1's capture settles.
    expect(
      (await h.runner.start({ key: "proc-auth-s2", environmentEpoch: 1, argv: ["/bin/sleep", "60"], env: {} })).ok,
    ).toBe(true);

    // Session 1's stale capture resolves: must not touch session 2 or repopulate s1 results.
    releaseCapture();
    await tick();
    expect(h.running()).toBe(true);
    expect(h.destroys()).toBe(1);
    expect(h.kv.size).toBe(1);
    expect(h.runner.result("proc-auth-s1")).toEqual({ done: true, epoch: 1, unknown: true });
    expect(h.runner.result("proc-auth-s2")).toEqual({ done: false, epoch: 1 });
  });
});
