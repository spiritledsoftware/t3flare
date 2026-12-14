// ProcessHost security & protocol invariants: binary/probe gating, ordered stdin integrity, handle scoping &
// non-spoofability, and ephemeral authFiles path validation & cleanup.
// @effect-diagnostics globalTimers:off
import type { ProcessStartInput } from "@t3flare/workspace-client";
import { describe, expect, it } from "vitest";

import {
  bytes,
  type CliProcess,
  ProcessHost,
  type ProcessHostDeps,
  type ProcessMarker,
} from "../src/workspace/processHost.ts";

const decoder = new TextDecoder();
const tick = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));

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
    stdout: new ReadableStream<Uint8Array>({ start: (controller) => void (out = controller) }),
    stderr: new ReadableStream<Uint8Array>({ start: (controller) => void (err = controller) }),
    exitCode: new Promise<number>((resolve) => (exit = resolve)),
  };
  return {
    process,
    written,
    stdinClosed: () => stdinClosed,
    exit: (code: number) => {
      out.close();
      err.close();
      exit(code);
    },
  };
};

const harness = (
  options: {
    allowProbe?: boolean;
    failSpawn?: boolean;
    running?: () => boolean;
    startContainer?: () => Promise<void>;
    beforeStart?: ProcessHostDeps["beforeStart"];
    maxProcesses?: () => number;
    materializeAuth?: ProcessHostDeps["materializeAuth"];
    cleanupHome?: ProcessHostDeps["cleanupHome"];
  } = {},
) => {
  const procs: Array<ReturnType<typeof fakeProcess>> = [];
  const spawned: Array<{ argv: ReadonlyArray<string>; env: Record<string, string> }> = [];
  const killed: Array<ReadonlyArray<string>> = [];
  let remembered: ReadonlyArray<ProcessMarker> = [];
  const host = new ProcessHost({
    now: () => 1_000_000,
    epoch: 7,
    running: options.running ?? (() => true),
    startContainer: options.startContainer ?? (async () => undefined),
    ...(options.beforeStart === undefined ? {} : { beforeStart: options.beforeStart }),
    ...(options.maxProcesses === undefined ? {} : { maxProcesses: options.maxProcesses }),
    spawn: async (argv, env) => {
      if (options.failSpawn === true) throw new Error("spawn failed");
      const proc = fakeProcess();
      procs.push(proc);
      spawned.push({ argv, env });
      return proc.process;
    },
    kill: async (markers) => void killed.push(markers),
    baseEnv: { PATH: "/usr/bin" },
    remember: (markers) => void (remembered = markers),
    remembered: () => remembered,
    filesMayHaveChanged: () => undefined,
    allowProbe: options.allowProbe ?? true,
    ...(options.materializeAuth === undefined ? {} : { materializeAuth: options.materializeAuth }),
    ...(options.cleanupHome === undefined ? {} : { cleanupHome: options.cleanupHome }),
  });
  return { host, procs, spawned, killed, remembered: () => remembered };
};

const start = (key: string, extra: Partial<ProcessStartInput> = {}): ProcessStartInput => ({
  key,
  environmentEpoch: 3,
  cli: "codex",
  t3Path: "/w/demo",
  cwd: "/w/demo",
  argv: ["/opt/t3flare/bin/codex", "app-server"],
  env: {},
  thread: "thread-1",
  ...extra,
});

describe("ProcessHost security & protocol invariants", () => {
  it("refuses the probe program unless allowed and refuses non-absolute binaries", async () => {
    const refused = harness({ allowProbe: false });
    expect(await refused.host.start(start("proc-a", { cli: "probe", argv: ["/opt/t3flare/bin/probe"] }))).toMatchObject(
      {
        ok: false,
        reason: "the probe program runs on test stages only",
      },
    );
    expect(await refused.host.start(start("proc-a", { argv: ["codex", "app-server"] }))).toMatchObject({
      ok: false,
      reason: "t3flare: a process's binary must be an absolute path",
    });
    expect(refused.spawned).toHaveLength(0);
  });

  it("enforces ordered stdin: duplicates are ignored, sequence gaps kill the process, null closes stdin", async () => {
    const h = harness();
    await h.host.start(start("proc-a"));
    expect((await h.host.input("proc-a", 0, bytes("one\n"))).accepted).toBe("written");
    expect((await h.host.input("proc-a", 0, bytes("one\n"))).accepted).toBe("duplicate");
    expect((await h.host.input("proc-a", 1, null)).accepted).toBe("written");
    expect(h.procs[0]!.written).toEqual(["one\n"]);
    expect(h.procs[0]!.stdinClosed()).toBe(true);

    await h.host.start(start("proc-b"));
    expect((await h.host.input("proc-b", 3, bytes("x"))).accepted).toBe("gap");
    expect(h.killed).toContainEqual(["proc-b"]);
  });

  it("isolates model handles, prevents env spoofing, and revokes handles on exit", async () => {
    const h = harness();
    await h.host.start(start("proc-a", { modelRelay: ["openai"] }));
    const modelHandle = h.spawned[0]!.env.T3FLARE_MODEL_HANDLE!;
    expect(modelHandle).toMatch(/^[0-9a-f]{64}$/);
    expect(h.spawned[0]!.argv.join(" ")).not.toContain(modelHandle);
    expect(h.host.modelCaller(modelHandle)).toEqual({
      key: "proc-a",
      cli: "codex",
      thread: "thread-1",
      endpoints: new Set(["openai"]),
    });
    expect(h.host.modelCaller("c".repeat(64))).toBeNull();

    // Profile env cannot spoof T3FLARE_MODEL_HANDLE.
    await h.host.start(start("proc-spoof", { env: { T3FLARE_MODEL_HANDLE: "f".repeat(64) } }));
    expect(h.spawned[1]!.env.T3FLARE_MODEL_HANDLE).toBeUndefined();
    expect(h.host.modelCaller("f".repeat(64))).toBeNull();

    h.procs[0]!.exit(0);
    await tick();
    expect(h.host.modelCaller(modelHandle)).toBeNull();
  });

  it("validates marker/authFiles traversal before staging, keeps secrets out of argv/markers, and cleans up on crash or spawn failure", async () => {
    const staged: Array<{ key: string; files: Readonly<Record<string, string>> }> = [];
    const cleaned: Array<string> = [];
    const h = harness({
      materializeAuth: async (key, files) => void staged.push({ key, files }),
      cleanupHome: async (key) => void cleaned.push(key),
    });

    expect(
      await h.host.start(start("proc-../evil", { authFiles: { ".gemini/oauth_creds.json": btoa("secret") } })),
    ).toMatchObject({ ok: false, reason: expect.stringMatching(/marker/) });
    expect(await h.host.start(start("proc-bad", { authFiles: { "../escape.json": btoa("secret") } }))).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/\.\./),
    });
    expect(staged).toHaveLength(0);

    const secretB64 = btoa('{"access_token":"opaque-secret-token"}');
    expect(await h.host.start(start("proc-auth", { authFiles: { "./.gemini//oauth_creds.json": secretB64 } }))).toEqual(
      { ok: true, epoch: 7 },
    );
    expect(staged).toEqual([{ key: "proc-auth", files: { ".gemini/oauth_creds.json": secretB64 } }]);
    expect(h.spawned[0]!.argv.join(" ")).not.toContain(secretB64);
    expect(JSON.stringify(h.remembered())).not.toContain(secretB64);

    h.procs[0]!.exit(139);
    await tick();
    expect(cleaned).toEqual(["proc-auth"]);

    const failing = harness({
      failSpawn: true,
      materializeAuth: async () => undefined,
      cleanupHome: async (key) => void cleaned.push(key),
    });
    expect(
      await failing.host.start(start("proc-fail", { authFiles: { ".credentials.json": btoa("x") } })),
    ).toMatchObject({ ok: false });
    expect(cleaned).toEqual(["proc-auth", "proc-fail"]);
  });

  it("refuses spawn and releases its slot when pre-spawn sync fails on an already-running Container, then succeeds once sync recovers", async () => {
    let containerRunning = false;
    let pushReady = false;
    const h = harness({
      running: () => containerRunning,
      maxProcesses: () => 1,
      startContainer: async () => {
        // Simulate a cold start that launched the Container VM before its push failed.
        containerRunning = true;
        throw new Error("push failed after 1 reconnect retry");
      },
      beforeStart: async () => {
        if (!pushReady) throw new Error("pre-spawn push failed: container not synced");
        return { sandbox: true };
      },
    });

    // Attempt 1: cold start throws after leaving Container running -> refused, 0 spawned.
    expect(await h.host.start(start("proc-cold"))).toMatchObject({
      ok: false,
      reason: "push failed after 1 reconnect retry",
    });
    expect(h.spawned).toHaveLength(0);

    // Attempt 2: Container is now running (skips startContainer), beforeStart push still fails -> refused, 0 spawned.
    expect(await h.host.start(start("proc-retry"))).toMatchObject({
      ok: false,
      reason: "pre-spawn push failed: container not synced",
    });
    expect(h.spawned).toHaveLength(0);

    // Attempt 3: once pre-spawn push succeeds, slot was not leaked and process spawns cleanly.
    pushReady = true;
    expect(await h.host.start(start("proc-ok"))).toEqual({ ok: true, epoch: 7, sandbox: true });
    expect(h.spawned).toHaveLength(1);
  });
});
