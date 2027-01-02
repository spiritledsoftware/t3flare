// The Environment's half of the process channel (step 4a) wire protocol: ordered gap-free stdin retry,
// gap refusal, ordered output with duplicate dropping and batch ack, epoch mismatch, and ByteQueue backpressure.
// @effect-diagnostics globalTimers:off
import type { ProcessAnswer, ProcessFrame, ProcessInputAnswer, ProcessStartInput } from "@t3flare/workspace-client";
import { describe, expect, it } from "vitest";

import { ByteQueue, ProcessChannel, type ProcessRemote } from "../src/agents/processChannel.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

const fakeWorkspace = (
  options: {
    loseAnswers?: number;
    inputAnswer?: ProcessInputAnswer["accepted"];
  } = {},
) => {
  const inputs: Array<{ key: string; seq: number; data: string | null }> = [];
  let lose = options.loseAnswers ?? 0;
  const epoch = 5;
  const reads: Array<{ keys: ReadonlyArray<string>; ack: number }> = [];
  const scripted: Array<Error | { batch: number; frames: ReadonlyArray<ProcessFrame>; epoch?: number }> = [];
  const answer = (unknown: ReadonlyArray<string> = []): ProcessAnswer => ({ epoch, unknown });
  const remote: ProcessRemote = {
    processStart: async (_input: ProcessStartInput) => ({ ok: true, epoch }),
    processInput: async (key, seq, data) => {
      inputs.push({ key, seq, data: data === null ? null : decoder.decode(data) });
      if (lose > 0) {
        lose--;
        throw new Error("network connection lost");
      }
      return { ...answer(), accepted: options.inputAnswer ?? "written" };
    },
    processTurn: async () => answer(),
    processSignal: async () => answer(),
    processHeartbeat: async (keys) => answer(keys.filter((key) => key === "gone")),
    processRead: async (input) => {
      reads.push(input);
      const next = scripted.shift();
      if (next instanceof Error) throw next;
      if (next !== undefined) return { ...answer(), ...next };
      await tick(5);
      return { ...answer(), batch: 0, frames: [] };
    },
  };
  return {
    remote,
    inputs,
    reads,
    script: (...answers: typeof scripted) => void scripted.push(...answers),
  };
};

const channel = (workspace: ReturnType<typeof fakeWorkspace>) => {
  let n = 0;
  return new ProcessChannel({
    environmentEpoch: 12,
    place: (cwd) =>
      cwd.startsWith("/w/demo") ? { workspace: "demo", t3Path: "/w/demo", remote: workspace.remote } : undefined,
    newKey: () => `proc-${++n}`,
  });
};

const start = {
  cli: "codex" as const,
  cwd: "/w/demo",
  argv: ["/opt/t3flare/bin/codex", "app-server"],
  env: {},
  thread: "t1",
};
const readAll = async (queue: ByteQueue) => {
  let text = "";
  for await (const chunk of queue) text += decoder.decode(chunk, { stream: true });
  return text;
};

describe("ProcessChannel wire protocol", () => {
  it("sends stdin in order without gaps, retrying a lost answer with the same seq", async () => {
    const ws = fakeWorkspace({ loseAnswers: 1 });
    const process = await channel(ws).start(start);
    void process.write(encoder.encode("one\n"));
    void process.write(encoder.encode("two\n"));
    await process.closeStdin();
    expect(ws.inputs.map((input) => [input.seq, input.data])).toEqual([
      [0, "one\n"],
      [0, "one\n"],
      [1, "two\n"],
      [2, null],
    ]);
  });

  it("ends the process when the Workspace refuses a write (gap), never skipping it", async () => {
    const ws = fakeWorkspace({ inputAnswer: "gap" });
    const process = await channel(ws).start(start);
    await process.write(encoder.encode("x"));
    expect(await process.exit).toBe(129);
    await process.write(encoder.encode("y"));
    expect(ws.inputs).toHaveLength(1);
  });

  it("reads frames in order, drops duplicates, acknowledges each batch, and ends with the exit code", async () => {
    const ws = fakeWorkspace();
    const frame = (seq: number, text: string) => ({
      key: "proc-1",
      seq,
      stream: "stdout" as const,
      data: encoder.encode(text),
    });
    ws.script(
      { batch: 1, frames: [frame(0, "a"), frame(1, "b")] },
      { batch: 2, frames: [frame(1, "b"), frame(2, "c"), { key: "proc-1", seq: 3, stream: "exit", code: 3 }] },
    );
    const process = await channel(ws).start(start);
    expect(await readAll(process.stdout)).toBe("abc");
    expect(await process.exit).toBe(3);
    expect(ws.reads.slice(0, 2)).toEqual([
      { keys: ["proc-1"], ack: 0, waitMs: 20_000 },
      { keys: ["proc-1"], ack: 1, waitMs: 20_000 },
    ]);
  });

  it("ends a process whose Workspace answers with another epoch", async () => {
    const ws = fakeWorkspace();
    ws.script({ batch: 0, frames: [], epoch: 6 });
    const process = await channel(ws).start(start);
    expect(await process.exit).toBe(129);
  });

  it("delivers a blocked offer's chunk to a taker that arrives while the producer resumes", async () => {
    const queue = new ByteQueue(4, "wait");
    await queue.offer(encoder.encode("aaaa"));
    let offered = false;
    const pending = queue.offer(encoder.encode("bbbb")).then(() => {
      offered = true;
    });
    const first = queue.take();
    const second = queue.take();
    const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error("deadlock")), 1000));
    expect(await Promise.race([first, timeout])).toEqual(encoder.encode("aaaa"));
    expect(await Promise.race([second, timeout])).toEqual(encoder.encode("bbbb"));
    await Promise.race([pending, timeout]);
    expect(offered).toBe(true);
  });

  it("forgets a process's thread entry so a reused key cannot see the old thread", async () => {
    const ws = fakeWorkspace();
    const processes = channel(ws);
    const first = await processes.start({ ...start, key: "same-key", thread: "thread-old" });
    expect(processes.ownerOf("same-key")).toEqual({ workspace: "demo", thread: "thread-old" });
    first.finish(0);
    await processes.start({ cli: start.cli, cwd: start.cwd, argv: start.argv, env: start.env, key: "same-key" });
    expect(processes.ownerOf("same-key")).toEqual({ workspace: "demo", thread: undefined });
  });

  it("holds the Workspace's push while stdout is full, and never lets stderr stall it", async () => {
    const queue = new ByteQueue(10, "wait");
    await queue.offer(encoder.encode("12345678"));
    let offered = false;
    const pending = queue.offer(encoder.encode("abcdef")).then(() => (offered = true));
    await tick();
    expect(offered).toBe(false);
    await queue.take();
    await pending;
    expect(offered).toBe(true);
    const errors = new ByteQueue(10, "drop-oldest");
    await errors.offer(encoder.encode("12345678"));
    await errors.offer(encoder.encode("abcdef"));
    expect(errors.dropped).toBe(8);
  });
});
