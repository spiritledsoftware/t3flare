// Auth runner security & race invariants (ADR-0051 §3, SPI-1461): validated loopback callback without query leaks,
// single-read credential wipe + unconditional Container destruction, and stop()/capture race isolation across sessions.
// @effect-diagnostics globalTimers:off
import { AUTH_RUNNER_ALARM_MS, AUTH_TIMEOUT_MS, type BaseBuildRecord } from "@t3flare/harness-registry";
import { describe, expect, it } from "vitest";

import { AuthRunner, type AuthRunnerBuilder, type AuthRunnerContainer } from "../src/workspace/authRunner.ts";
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

const makeHarness = (
  options: {
    captureGate?: Promise<void>;
    builderRecord?: () => Promise<BaseBuildRecord>;
    refuseSnapshotOnMonitor?: string;
  } = {},
) => {
  const alarms: Array<number | null> = [];
  const kv = new Map<string, unknown>();
  const logs: Array<Readonly<Record<string, unknown>>> = [];
  const execCalls: Array<{ argv: ReadonlyArray<string>; env: Readonly<Record<string, string>> | undefined }> = [];
  const starts: Array<{ readonly image: string } | { readonly snapshot: string }> = [];
  const restoredIds: Array<string> = [];
  const refusedIds: Array<string> = [];
  const procs: Array<ReturnType<typeof fakeProcess>> = [];
  let running = false;
  let destroys = 0;
  let lastStartWasSnapshot = false;

  const container: AuthRunnerContainer = {
    running: () => running,
    start: ({ from }) => {
      starts.push(from);
      lastStartWasSnapshot = "snapshot" in from;
      running = true;
    },
    exec: async (argv, opts) => {
      execCalls.push({ argv, env: opts.env });
      if (argv[0] === "/usr/bin/true") {
        if (lastStartWasSnapshot && options.refuseSnapshotOnMonitor !== undefined) {
          // Simulate container never answering ready while monitor() rejects with snapshot refusal.
          return await new Promise(() => {});
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      }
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
    monitor: () => {
      if (lastStartWasSnapshot && options.refuseSnapshotOnMonitor !== undefined) {
        return Promise.reject(new Error(options.refuseSnapshotOnMonitor));
      }
      return new Promise(() => {});
    },
    destroy: async () => {
      destroys++;
      running = false;
    },
  };

  const builder: AuthRunnerBuilder | undefined =
    options.builderRecord === undefined
      ? undefined
      : {
          record: options.builderRecord,
          restored: async (id) => void restoredIds.push(id),
          refused: async (id) => void refusedIds.push(id),
        };

  const runner = new AuthRunner({
    container,
    storage: {
      get: <T>(key: string) => kv.get(key) as T | undefined,
      put: <T>(key: string, value: T) => void kv.set(key, structuredClone(value)),
      delete: (key: string) => kv.delete(key),
    },
    image: () => "registry/workspace@sha256:abc",
    ...(builder === undefined ? {} : { builder }),
    setAlarm: async (at) => void alarms.push(at),
    deleteAlarm: async () => void alarms.push(null),
    epoch: 1,
    now: () => 1_000_000,
    sleep: () => Promise.resolve(),
    log: (event) => void logs.push(event),
  });

  return {
    runner,
    kv,
    alarms,
    logs,
    execCalls,
    starts,
    restoredIds,
    refusedIds,
    procs,
    running: () => running,
    destroys: () => destroys,
  };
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

  it("boots from a valid Base snapshot and reports restored(id), falls back immediately on fast snapshot refusal, and never blocks on builds or reset-to-floor", async () => {
    const goodSnapshot = {
      id: "snap-base-1",
      size: 12_345,
      key: "k".repeat(64),
      imageDigest: "registry/workspace@sha256:abc",
      builtAt: 900_000,
      tookMs: 5_000,
    };

    // 1. Valid Base snapshot on current imageDigest -> boots from snapshot & refreshes 30-day TTL via restored(id).
    const hReady = makeHarness({
      builderRecord: async () => ({
        key: goodSnapshot.key,
        imageDigest: goodSnapshot.imageDigest,
        state: "ready",
        good: goodSnapshot,
        at: 1_000_000,
      }),
    });
    expect(
      (await hReady.runner.start({ key: "proc-auth-snap", environmentEpoch: 1, argv: ["/bin/true"], env: {} })).ok,
    ).toBe(true);
    expect(hReady.starts).toEqual([{ snapshot: "snap-base-1" }]);
    expect(hReady.restoredIds).toEqual(["snap-base-1"]);
    expect(hReady.refusedIds).toEqual([]);
    hReady.procs[0]!.exit(0);
    await tick();
    expect(hReady.destroys()).toBe(1);

    // 2. Fast snapshot refusal in monitor() -> destroys refused Container, reports refused(id), falls back immediately to image.
    const hRefused = makeHarness({
      builderRecord: async () => ({
        key: goodSnapshot.key,
        imageDigest: goodSnapshot.imageDigest,
        state: "ready",
        good: goodSnapshot,
        at: 1_000_000,
      }),
      refuseSnapshotOnMonitor: 'Snapshot "snap-base-1" was not found.',
    });
    expect(
      (await hRefused.runner.start({ key: "proc-auth-refuse", environmentEpoch: 1, argv: ["/bin/true"], env: {} })).ok,
    ).toBe(true);
    expect(hRefused.starts).toEqual([{ snapshot: "snap-base-1" }, { image: "registry/workspace@sha256:abc" }]);
    expect(hRefused.refusedIds).toEqual(["snap-base-1"]);
    expect(hRefused.restoredIds).toEqual([]);
    hRefused.procs[0]!.exit(0);
    await tick();
    // 1 destroy for refused snapshot + 1 destroy in finally after exit.
    expect(hRefused.destroys()).toBe(2);

    // 3. In-flight build with no good snapshot on current imageDigest -> boots from image immediately without blocking.
    const hBuilding = makeHarness({
      builderRecord: async () => ({
        key: goodSnapshot.key,
        imageDigest: goodSnapshot.imageDigest,
        state: "building",
        phase: "running",
        good: { ...goodSnapshot, imageDigest: "registry/workspace@sha256:old-image" },
        at: 1_000_000,
      }),
    });
    expect(
      (await hBuilding.runner.start({ key: "proc-auth-build", environmentEpoch: 1, argv: ["/bin/true"], env: {} })).ok,
    ).toBe(true);
    expect(hBuilding.starts).toEqual([{ image: "registry/workspace@sha256:abc" }]);
    expect(hBuilding.restoredIds).toEqual([]);

    // 4. Overrides reset to floor (`nothingToBuild: true`) -> boots from image even if an old `good` snapshot remains.
    const hNothing = makeHarness({
      builderRecord: async () => ({
        key: goodSnapshot.key,
        imageDigest: goodSnapshot.imageDigest,
        state: "none",
        nothingToBuild: true,
        good: goodSnapshot,
        at: 1_000_000,
      }),
    });
    expect(
      (await hNothing.runner.start({ key: "proc-auth-floor", environmentEpoch: 1, argv: ["/bin/true"], env: {} })).ok,
    ).toBe(true);
    expect(hNothing.starts).toEqual([{ image: "registry/workspace@sha256:abc" }]);
  });
});
