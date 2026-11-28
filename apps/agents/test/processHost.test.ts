// The Workspace DO's CLI processes (step 4a, the process channel) at their seam, `ProcessHost`, over a fake non-PTY
// exec: what the Environment's spawner sees pushed, what reaches the process's stdin, and what the kill script gets.
// Review F6 (ordered input that never skips, bytes, never-dropped output), F7 (the hold) and plan §2.6 (epochs).
// @effect-diagnostics globalTimers:off nodeBuiltinImport:off
import type { ProcessFrame, ProcessStartInput } from "@t3flare/workspace-client";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

import {
  BACKSTOP_MS,
  bytes,
  CLI_IDLE_HOLD_MS,
  type CliProcess,
  HEARTBEAT_LAPSE_MS,
  ProcessHost,
  type ProcessHostDeps,
  type ProcessMarker,
  STARTUP_GRACE_MS,
  textOf,
} from "../src/workspace/processHost.ts";
import { CLI_RECLAIM_SECONDS, CLI_SESSION_RELEASE_MS, T3_MAX_IDLE_PIN_MS } from "@t3flare/harness-registry";

/** The reclaim delay (`CLI_RECLAIM_SECONDS`). */
const RECLAIM_DEFAULT_MS = CLI_RECLAIM_SECONDS * 1000;

const decoder = new TextDecoder();
const tick = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));

const fakeProcess = (options: { failWrites?: boolean } = {}) => {
  const written: Array<string> = [];
  let stdinClosed = false;
  let out!: ReadableStreamDefaultController<Uint8Array>;
  let err!: ReadableStreamDefaultController<Uint8Array>;
  let exit!: (code: number) => void;
  const process: CliProcess = {
    stdin: new WritableStream<Uint8Array>({
      write: (chunk) => {
        if (options.failWrites === true) throw new Error("broken pipe");
        written.push(decoder.decode(chunk));
      },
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
    out: (text: string) => out.enqueue(bytes(text)),
    outBytes: (data: Uint8Array) => out.enqueue(data),
    err: (text: string) => err.enqueue(bytes(text)),
    exit: (code: number) => {
      out.close();
      err.close();
      exit(code);
    },
  };
};

const harness = (
  options: {
    running?: boolean;
    refuse?: string;
    failWrites?: boolean;
    allowProbe?: boolean;
    beforeStart?: ProcessHostDeps["beforeStart"];
    /** The process count (`ProcessHostDeps.maxProcesses`), read at each start. */
    maxProcesses?: () => number;
  } = {},
) => {
  let now = 1_000_000;
  let running = options.running ?? true;
  let ack = 0;
  const procs: Array<ReturnType<typeof fakeProcess>> = [];
  const spawned: Array<{ argv: ReadonlyArray<string>; env: Record<string, string> }> = [];
  const frames: Array<ProcessFrame> = [];
  const killed: Array<ReadonlyArray<string>> = [];
  let remembered: ReadonlyArray<ProcessMarker> = [];
  const deps: ProcessHostDeps = {
    now: () => now,
    epoch: 7,
    running: () => running,
    startContainer: async () => {
      if (options.refuse !== undefined) throw new Error(options.refuse);
      running = true;
    },
    spawn: async (argv, env) => {
      const proc = fakeProcess(options.failWrites === true ? { failWrites: true } : {});
      procs.push(proc);
      spawned.push({ argv, env });
      return proc.process;
    },
    kill: async (markers) => void killed.push(markers),
    baseEnv: { PATH: "/usr/bin", MISE_YES: "1" },
    remember: (markers) => void (remembered = markers),
    remembered: () => remembered,
    filesMayHaveChanged: () => undefined,
    allowProbe: options.allowProbe ?? true,
    ...(options.beforeStart === undefined ? {} : { beforeStart: options.beforeStart }),
    ...(options.maxProcesses === undefined ? {} : { maxProcesses: options.maxProcesses }),
  };
  const host = new ProcessHost(deps);
  /** The Environment's reads until nothing is left, each acknowledged. */
  const drain = async (keys: ReadonlyArray<string> = []) => {
    for (let i = 0; i < 20; i++) {
      const answer = await host.read({ keys, ack, waitMs: 0 });
      if (answer.batch === 0) return;
      ack = answer.batch;
      frames.push(...answer.frames);
    }
  };
  return {
    host,
    drain,
    procs,
    spawned,
    frames,
    killed,
    advance: (ms: number) => void (now += ms),
    setRemembered: (markers: ReadonlyArray<ProcessMarker>) => void (remembered = markers),
    remembered: () => remembered,
    stop: () => void (running = false),
  };
};

const start = (key: string, extra: Partial<ProcessStartInput> = {}): ProcessStartInput => ({
  key,
  environmentEpoch: 3,
  cli: "codex",
  t3Path: "/w/demo",
  cwd: "/w/demo",
  argv: ["/opt/t3flare/bin/codex", "app-server"],
  env: { CODEX_HOME: "/var/lib/t3flare/cli/x/codex" },
  thread: "thread-1",
  ...extra,
});

describe("ProcessHost", () => {
  it("starts the Container through the budget, then the CLI under the launcher with its marker", async () => {
    const h = harness({ running: false });
    const answer = await h.host.start(start("proc-a"));
    expect(answer).toEqual({ ok: true, epoch: 7 });
    // The shell and setsid by absolute path: a project's mise shim of either name would get the model handle (SPI-1209).
    expect(h.spawned[0]!.argv.slice(0, 2)).toEqual(["/usr/bin/bash", "-c"]);
    expect(h.spawned[0]!.argv[2]).toContain(
      "exec -a setsid /usr/bin/setsid --wait '/opt/t3flare/bin/codex' 'app-server'",
    );
    expect(h.spawned[0]!.env).toMatchObject({
      T3FLARE_EXEC: "proc-a",
      CODEX_HOME: "/var/lib/t3flare/cli/x/codex",
      PATH: "/usr/bin",
    });
    expect(h.remembered()).toEqual([{ key: "proc-a", environmentEpoch: 3, thread: "thread-1" }]);
  });

  it("fails the start with the budget's reason", async () => {
    const h = harness({ running: false, refuse: "the Container cannot start: 3 Containers are running" });
    expect(await h.host.start(start("proc-a"))).toEqual({
      ok: false,
      epoch: 7,
      reason: "the Container cannot start: 3 Containers are running",
    });
    expect(h.spawned).toHaveLength(0);
  });

  it("counts every CLI's process once against the Workspace's count, Claude Code's and OpenCode's too (SPI-1364)", async () => {
    const h = harness({ maxProcesses: () => 4 });
    for (const [key, cli] of [
      ["a", "claude"],
      ["b", "opencode"],
      ["c", "claude"],
      ["d", "codex"],
    ] as const)
      expect((await h.host.start(start(`proc-${key}`, { cli }))).ok).toBe(true);
    expect((await h.host.start(start("proc-e", { cli: "codex" }))).ok).toBe(false);
    expect(h.spawned).toHaveLength(4);
  });

  it("refuses past the Workspace's count, naming the limit, its value and where to change the size (SPI-1318, SPI-1387)", async () => {
    const h = harness({ maxProcesses: () => 1 });
    await h.host.start(start("proc-a"));
    const answer = await h.host.start(start("proc-b"));
    expect(answer).toEqual({
      ok: false,
      epoch: 7,
      reason:
        "this Workspace already runs 1 of the 1 CLI agents' processes its Container size has memory for (one per 440 MiB past 1 GiB); let one finish first, or choose a larger Container size",
    });
    expect(h.spawned).toHaveLength(1);
  });

  it("runs as many as a larger Container size's count allows, past cpu-1's 4 (SPI-1387)", async () => {
    const h = harness({ maxProcesses: () => 6 });
    for (const key of ["a", "b", "c", "d", "e", "f"]) expect((await h.host.start(start(`proc-${key}`))).ok).toBe(true);
    expect((await h.host.start(start("proc-g"))).ok).toBe(false);
    expect(h.spawned).toHaveLength(6);
  });

  it("takes the default size's count, 16 on standard-3 (SPI-1386), when the Workspace gives none", async () => {
    const h = harness();
    for (let at = 0; at < 16; at++) expect((await h.host.start(start(`proc-${at}`))).ok).toBe(true);
    expect((await h.host.start(start("proc-16"))).ok).toBe(false);
  });

  it("holds a slot for a start in flight: two concurrent starts at one below the count cannot both pass (SPI-1318)", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const h = harness({
      maxProcesses: () => 1,
      beforeStart: async () => {
        await gate;
      },
    });
    const first = h.host.start(start("proc-a"));
    const second = h.host.start(start("proc-b"));
    release();
    const answers = await Promise.all([first, second]);
    expect(answers.map((answer) => answer.ok)).toEqual([true, false]);
    expect(h.spawned).toHaveLength(1);
  });

  it("gives the held slot back when a start fails", async () => {
    let fail = true;
    const h = harness({
      maxProcesses: () => 1,
      beforeStart: async () => {
        if (fail) throw new Error("the sandbox probe failed");
      },
    });
    expect((await h.host.start(start("proc-a"))).ok).toBe(false);
    fail = false;
    expect((await h.host.start(start("proc-b"))).ok).toBe(true);
  });

  it("ends no running process when the count falls below what runs; new starts are refused until fewer run (SPI-1318)", async () => {
    let max = 4;
    const h = harness({ maxProcesses: () => max });
    for (const key of ["a", "b", "c"]) await h.host.start(start(`proc-${key}`));
    max = 1;
    const lowered = await h.host.start(start("proc-d"));
    expect(lowered.ok).toBe(false);
    expect(h.killed).toEqual([]);
    expect(h.host.size).toBe(3);
    expect(h.remembered().map((marker) => marker.key)).toEqual(["proc-a", "proc-b", "proc-c"]);
    // Two exit: one runs, still not fewer than the lowered count of 1.
    h.procs[0]!.exit(0);
    h.procs[1]!.exit(0);
    await tick();
    expect((await h.host.start(start("proc-e"))).ok).toBe(false);
    h.procs[2]!.exit(0);
    await tick();
    expect((await h.host.start(start("proc-f"))).ok).toBe(true);
  });

  it("kills the processes of another Environment epoch, and an earlier instance's orphans, before starting", async () => {
    const h = harness();
    h.setRemembered([
      { key: "proc-old", environmentEpoch: 2, thread: "thread-1" },
      { key: "proc-orphan", environmentEpoch: 3 },
    ]);
    await h.host.start(start("proc-new"));
    expect(h.killed[0]).toEqual(["proc-old", "proc-orphan"]);
    expect(h.spawned).toHaveLength(1);
    expect(h.remembered().map((marker) => marker.key)).toEqual(["proc-new"]);
  });

  it("pushes stdout and stderr as bytes in one ordered sequence, and the exit after every byte", async () => {
    const h = harness();
    await h.host.start(start("proc-a"));
    const proc = h.procs[0]!;
    proc.out('{"id":1,');
    proc.err("warn\n");
    proc.outBytes(new Uint8Array([0x22, 0xe2, 0x82]));
    proc.outBytes(new Uint8Array([0xac, 0x22, 0x7d, 0x0a]));
    proc.exit(0);
    await tick(150);
    await h.drain();
    expect(h.frames.map((frame) => frame.seq)).toEqual(h.frames.map((_, index) => index));
    expect(textOf(h.frames, "proc-a", "stdout")).toBe('{"id":1,"€"}\n');
    expect(textOf(h.frames, "proc-a", "stderr")).toBe("warn\n");
    expect(h.frames.at(-1)).toMatchObject({ key: "proc-a", stream: "exit", code: 0 });
    expect(
      h.frames.filter((frame) => frame.data !== undefined).every((frame) => frame.data instanceof Uint8Array),
    ).toBe(true);
  });

  it("writes input in seq order: a duplicate is acknowledged, a gap kills, null closes stdin", async () => {
    const h = harness();
    await h.host.start(start("proc-a"));
    expect((await h.host.input("proc-a", 0, bytes("one\n"))).accepted).toBe("written");
    expect((await h.host.input("proc-a", 0, bytes("one\n"))).accepted).toBe("duplicate");
    expect((await h.host.input("proc-a", 1, bytes("two\n"))).accepted).toBe("written");
    expect((await h.host.input("proc-a", 2, null)).accepted).toBe("written");
    expect(h.procs[0]!.written).toEqual(["one\n", "two\n"]);
    expect(h.procs[0]!.stdinClosed()).toBe(true);
    await h.host.start(start("proc-b"));
    expect((await h.host.input("proc-b", 3, bytes("x"))).accepted).toBe("gap");
    expect(h.killed).toContainEqual(["proc-b"]);
  });

  it("kills a process whose write failed, rather than skipping the bytes", async () => {
    const h = harness({ failWrites: true });
    await h.host.start(start("proc-a"));
    expect((await h.host.input("proc-a", 0, bytes("x"))).accepted).toBe("failed");
    expect(h.killed).toContainEqual(["proc-a"]);
  });

  it("sends a batch again when its read's answer was lost (the next read does not acknowledge it)", async () => {
    const h = harness();
    await h.host.start(start("proc-a"));
    h.procs[0]!.out("hello\n");
    await tick(20);
    const first = await h.host.read({ keys: ["proc-a"], ack: 0, waitMs: 0 });
    expect(textOf(first.frames, "proc-a", "stdout")).toBe("hello\n");
    const again = await h.host.read({ keys: ["proc-a"], ack: 0, waitMs: 0 });
    expect(again).toMatchObject({ batch: first.batch, frames: first.frames });
    const next = await h.host.read({ keys: ["proc-a"], ack: first.batch, waitMs: 0 });
    expect(next).toMatchObject({ batch: 0, frames: [] });
  });

  it("waits for output in a read, and answers the keys it does not hold", async () => {
    const h = harness();
    await h.host.start(start("proc-a"));
    const reading = h.host.read({ keys: ["proc-a", "proc-gone"], ack: 0, waitMs: 5_000 });
    await tick(30);
    h.procs[0]!.out("late\n");
    const answer = await reading;
    expect(answer.unknown).toEqual(["proc-gone"]);
    expect(textOf(answer.frames, "proc-a", "stdout")).toBe("late\n");
  });

  it("kills a process whose heartbeats lapsed, and answers the keys it does not hold", async () => {
    const h = harness();
    await h.host.start(start("proc-a"));
    expect(h.host.heartbeat(["proc-a", "proc-gone"])).toEqual({ epoch: 7, unknown: ["proc-gone"] });
    h.advance(HEARTBEAT_LAPSE_MS - 1);
    expect(await h.host.expire()).toBe(0);
    h.advance(1);
    expect(await h.host.expire()).toBe(1);
    expect(h.killed).toContainEqual(["proc-a"]);
  });

  it("leaves a silent process t3 keeps pinned for background work, and kills it past both cleanups (SPI-1364)", async () => {
    // t3's release, its longest pin for background work, one more release to notice the pin ran out, then the lapse.
    expect(BACKSTOP_MS).toBe(2 * CLI_SESSION_RELEASE_MS + T3_MAX_IDLE_PIN_MS + HEARTBEAT_LAPSE_MS);
    const h = harness();
    await h.host.start(start("proc-a"));
    for (let elapsed = 0; elapsed < BACKSTOP_MS - 1; elapsed += 30_000) {
      h.advance(Math.min(30_000, BACKSTOP_MS - 1 - elapsed));
      h.host.heartbeat(["proc-a"]);
    }
    expect(await h.host.expire()).toBe(0);
    h.advance(1);
    h.host.heartbeat(["proc-a"]);
    expect(await h.host.expire()).toBe(1);
    expect(h.killed).toContainEqual(["proc-a"]);
  });

  it("kills an earlier instance's process when the Environment heartbeats a key this instance does not hold", async () => {
    const h = harness();
    h.setRemembered([{ key: "proc-orphan", environmentEpoch: 3, thread: "t" }]);
    h.host.heartbeat(["proc-orphan"]);
    await tick(20);
    expect(h.killed).toEqual([["proc-orphan"]]);
    expect(h.remembered()).toEqual([]);
  });

  it("holds the Container during a turn and for the idle hold after it, then lets it go (review F7)", async () => {
    const h = harness();
    await h.host.start(start("proc-a"));
    h.host.turn("proc-a", true);
    h.advance(CLI_IDLE_HOLD_MS * 3);
    expect(h.host.holdsContainer()).toBe(true);
    expect(h.host.reclaimable()).toEqual([]);
    h.host.turn("proc-a", false);
    h.advance(RECLAIM_DEFAULT_MS);
    expect(h.host.reclaimable()).toEqual(["proc-a"]);
    h.advance(CLI_IDLE_HOLD_MS - RECLAIM_DEFAULT_MS - 1);
    expect(h.host.holdsContainer()).toBe(true);
    h.advance(1);
    expect(h.host.holdsContainer()).toBe(false);
  });

  it("lets the Container go as soon as a parked turn's process is killed, not after the idle hold (SPI-1389)", async () => {
    const h = harness();
    await h.host.start(start("proc-a"));
    await h.host.start(start("proc-b"));
    h.host.turn("proc-a", true);
    // The other process's last turn ended long ago: it holds nothing.
    h.host.turn("proc-b", true);
    h.host.turn("proc-b", false);
    h.advance(CLI_IDLE_HOLD_MS);
    expect(h.host.holdsContainer()).toBe(true);
    // The park: the wrapper kills the process mid-turn (its turn's end may never reach the Workspace).
    await h.host.signal("proc-a");
    expect(h.killed).toContainEqual(["proc-a"]);
    expect(h.host.holdsContainer()).toBe(true);
    h.procs[0]!.exit(143);
    await tick(20);
    expect(h.host.holdsContainer()).toBe(false);
  });

  it("gives a process no turn has ended a 30 s startup grace from its start (SPI-1318)", async () => {
    const h = harness();
    await h.host.start(start("proc-a"));
    expect(h.host.reclaimable()).toEqual([]);
    h.advance(STARTUP_GRACE_MS - 1);
    expect(h.host.reclaimable()).toEqual([]);
    h.advance(1);
    expect(h.host.reclaimable()).toEqual(["proc-a"]);
  });

  it("waits CLI_RECLAIM_SECONDS (30) after a turn, under the CLI idle hold (SPI-1387)", () => {
    expect(CLI_RECLAIM_SECONDS).toBe(30);
    expect(CLI_RECLAIM_SECONDS * 1000).toBeLessThan(CLI_IDLE_HOLD_MS);
  });

  it("holds the Container a minute past t3's session release, which Patch 0003 sets (SPI-1359)", () => {
    expect(CLI_IDLE_HOLD_MS).toBe(CLI_SESSION_RELEASE_MS + 60_000);
    // The release is t3flare's own choice, made in Patch 0003: the patch and the constant name the same minutes.
    const patch = readFileSync(
      path.join(import.meta.dirname, "../../../patches/0003-provider-session-idle-10-minutes.patch"),
      "utf8",
    );
    expect(patch).toContain(`+  idleTimeoutMs: ${CLI_SESSION_RELEASE_MS / 60_000} * 60_000,`);
  });

  it("names t3's longest idle pin, which the backstop waits out (SPI-1364)", () => {
    const manager = readFileSync(
      path.join(import.meta.dirname, "../../../t3code/apps/server/src/orchestration-v2/ProviderSessionManager.ts"),
      "utf8",
    );
    expect(manager).toContain(`const DEFAULT_MAX_IDLE_PIN_MS = ${T3_MAX_IDLE_PIN_MS / 3_600_000} * 60 * 60 * 1000;`);
  });

  it("ends every process by marker before a stop and waits for their exits", async () => {
    const h = harness();
    await h.host.start(start("proc-a"));
    await h.host.start(start("proc-b"));
    const stopping = h.host.stopAll(2000);
    await tick(20);
    expect(h.killed).toEqual([["proc-a"], ["proc-b"]]);
    for (const proc of h.procs) proc.exit(143);
    expect(await stopping).toBe(2);
    expect(h.host.size).toBe(0);
  });

  it("ends every process with exit 129 when the Container stops", async () => {
    const h = harness();
    await h.host.start(start("proc-a"));
    h.stop();
    h.host.containerStopped();
    await h.drain();
    expect(h.frames.at(-1)).toMatchObject({ key: "proc-a", stream: "exit", code: 129 });
    expect(h.host.size).toBe(0);
  });

  it("refuses the probe program unless the stage allows it", async () => {
    const probe = start("proc-a", { cli: "probe", argv: ["/opt/t3flare/bin/probe"] });
    const refused = harness({ allowProbe: false });
    expect(await refused.host.start(probe)).toEqual({
      ok: false,
      epoch: 7,
      reason: "the probe program runs on test stages only",
    });
    expect(refused.spawned).toHaveLength(0);
    const allowed = harness({ allowProbe: true });
    expect((await allowed.host.start(probe)).ok).toBe(true);
  });

  it("refuses a binary that is not absolute", async () => {
    const h = harness();
    const answer = await h.host.start(start("proc-a", { argv: ["codex", "app-server"] }));
    expect(answer).toMatchObject({ ok: false, reason: "t3flare: a process's binary must be an absolute path" });
    expect(h.spawned).toHaveLength(0);
  });
});

describe("tool handles (ADR-0028)", () => {
  const HANDLE = "c".repeat(64);
  it("resolve to their live process's thread, and are revoked when it exits", async () => {
    const h = harness();
    await h.host.start(start("proc-a", { toolHandle: HANDLE }));
    expect(h.host.toolCaller(HANDLE)).toEqual({ key: "proc-a", cli: "codex", thread: "thread-1" });
    expect(h.host.toolCaller("d".repeat(64))).toBeNull();
    expect(h.host.toolCaller(null)).toBeNull();
    h.procs[0]!.exit(0);
    await tick();
    expect(h.host.toolCaller(HANDLE)).toBeNull();
  });

  it("ignore a malformed handle", async () => {
    const h = harness();
    await h.host.start(start("proc-a", { toolHandle: "short" }));
    expect(h.host.toolCaller("short")).toBeNull();
  });
});

describe("model handles (SPI-1167)", () => {
  const handleIn = (h: ReturnType<typeof harness>, index = 0) => h.spawned[index]!.env.T3FLARE_MODEL_HANDLE;

  it("are issued to a process that asks, in its environment only, and resolve to it until it exits", async () => {
    const h = harness();
    await h.host.start(start("proc-a", { modelRelay: ["openai"] }));
    const handle = handleIn(h);
    expect(handle).toMatch(/^[0-9a-f]{64}$/);
    expect(h.spawned[0]!.argv.join(" ")).not.toContain(handle!);
    expect(h.host.modelCaller(handle!)).toEqual({
      key: "proc-a",
      cli: "codex",
      thread: "thread-1",
      endpoints: new Set(["openai"]),
    });
    h.procs[0]!.exit(0);
    await tick();
    expect(h.host.modelCaller(handle!)).toBeNull();
  });

  it("are one per process, never a tool handle, and none for a process that names no endpoint", async () => {
    const h = harness();
    const TOOL = "c".repeat(64);
    await h.host.start(start("proc-a", { modelRelay: ["openai"], toolHandle: TOOL }));
    await h.host.start(start("proc-b", { modelRelay: ["openai"] }));
    await h.host.start(start("proc-c"));
    await h.host.start(start("proc-d", { modelRelay: [] }));
    expect(handleIn(h, 0)).not.toBe(handleIn(h, 1));
    expect(h.host.modelCaller(handleIn(h, 1)!)).toMatchObject({ key: "proc-b" });
    expect(h.spawned[2]!.env.T3FLARE_MODEL_HANDLE).toBeUndefined();
    expect(h.spawned[3]!.env.T3FLARE_MODEL_HANDLE).toBeUndefined();
    expect(h.host.modelCaller(TOOL)).toBeNull();
    expect(h.host.toolCaller(handleIn(h, 0)!)).toBeNull();
    expect(h.host.modelCaller(null)).toBeNull();
    expect(h.host.modelCaller("e".repeat(64))).toBeNull();
  });

  it("cannot be set by the profile's environment", async () => {
    const h = harness();
    await h.host.start(start("proc-a", { env: { T3FLARE_MODEL_HANDLE: "f".repeat(64) } }));
    expect(h.spawned[0]!.env.T3FLARE_MODEL_HANDLE).toBeUndefined();
    expect(h.host.modelCaller("f".repeat(64))).toBeNull();
  });
});

describe("ephemeral CLI sign-in auth files (ADR-0051, SPI-1461)", () => {
  it("stages opaque authFiles in memory via materializeAuth, keeps them out of argv/markers, and cleans up on exit or crash", async () => {
    const staged: Array<{ key: string; files: Readonly<Record<string, string>> }> = [];
    const cleaned: Array<string> = [];
    let remembered: ReadonlyArray<ProcessMarker> = [];
    const procs: Array<ReturnType<typeof fakeProcess>> = [];
    const spawned: Array<{ argv: ReadonlyArray<string>; env: Record<string, string> }> = [];

    const host = new ProcessHost({
      now: () => 1_000_000,
      epoch: 1,
      running: () => true,
      startContainer: async () => undefined,
      spawn: async (argv, env) => {
        const proc = fakeProcess();
        procs.push(proc);
        spawned.push({ argv, env });
        return proc.process;
      },
      kill: async () => undefined,
      baseEnv: { PATH: "/usr/bin" },
      remember: (markers) => void (remembered = markers),
      remembered: () => remembered,
      filesMayHaveChanged: () => undefined,
      allowProbe: true,
      materializeAuth: async (key, files) => void staged.push({ key, files }),
      cleanupHome: async (key) => void cleaned.push(key),
    });

    // Reject malformed marker key BEFORE materializeAuth or startContainer runs
    const badKey = await host.start(
      start("proc-../evil", { authFiles: { ".gemini/oauth_creds.json": btoa("secret") } }),
    );
    expect(badKey).toMatchObject({ ok: false, reason: expect.stringMatching(/marker/) });
    expect(staged).toHaveLength(0);
    expect(spawned).toHaveLength(0);

    // Reject path traversal before even touching materializeAuth or spawn
    const bad = await host.start(start("proc-bad", { authFiles: { "../escape.json": btoa("secret") } }));
    expect(bad).toMatchObject({ ok: false, reason: expect.stringMatching(/\.\./) });
    expect(staged).toHaveLength(0);
    expect(spawned).toHaveLength(0);

    // Valid opaque auth bundle stages via materializeAuth (never in argv or remembered markers)
    const secretB64 = btoa('{"access_token":"opaque-secret-token"}');
    const ok = await host.start(start("proc-auth", { authFiles: { "./.gemini//oauth_creds.json": secretB64 } }));
    expect(ok).toEqual({ ok: true, epoch: 1 });
    expect(staged).toEqual([{ key: "proc-auth", files: { ".gemini/oauth_creds.json": secretB64 } }]);
    expect(spawned[0]!.argv.join(" ")).not.toContain(secretB64);
    expect(JSON.stringify(remembered)).not.toContain(secretB64);

    // Process exits with non-zero crash code -> cleanupHome runs right after kill
    procs[0]!.exit(139);
    await tick();
    expect(cleaned).toEqual(["proc-auth"]);
  });

  it("cleans up staged auth files if spawn fails", async () => {
    const cleaned: Array<string> = [];
    const host = new ProcessHost({
      now: () => 1_000_000,
      epoch: 1,
      running: () => true,
      startContainer: async () => undefined,
      spawn: async () => {
        throw new Error("exec failed");
      },
      kill: async () => undefined,
      baseEnv: { PATH: "/usr/bin" },
      remember: () => undefined,
      remembered: () => [],
      filesMayHaveChanged: () => undefined,
      allowProbe: true,
      materializeAuth: async () => undefined,
      cleanupHome: async (key) => void cleaned.push(key),
    });
    const res = await host.start(start("proc-fail", { authFiles: { ".credentials.json": btoa("x") } }));
    expect(res).toMatchObject({ ok: false });
    expect(cleaned).toEqual(["proc-fail"]);
  });

  it("cleans up ephemeral homes for stale markers killed in #killOthers even if the new start fails", async () => {
    const cleaned: Array<string> = [];
    const killed: Array<ReadonlyArray<string>> = [];
    let remembered: ReadonlyArray<ProcessMarker> = [{ key: "proc-stale", environmentEpoch: 1 }];
    const host = new ProcessHost({
      now: () => 1_000_000,
      epoch: 1,
      running: () => true,
      startContainer: async () => undefined,
      spawn: async () => {
        throw new Error("spawn failed");
      },
      kill: async (markers) => void killed.push(markers),
      baseEnv: { PATH: "/usr/bin" },
      remember: (markers) => void (remembered = markers),
      remembered: () => remembered,
      filesMayHaveChanged: () => undefined,
      allowProbe: true,
      cleanupHome: async (key) => void cleaned.push(key),
    });
    const res = await host.start(start("proc-new", { environmentEpoch: 2 }));
    expect(res).toMatchObject({ ok: false });
    expect(killed).toEqual([["proc-stale"]]);
    expect(cleaned).toEqual(["proc-stale"]);
  });
});
