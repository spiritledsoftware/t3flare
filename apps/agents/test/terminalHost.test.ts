// Terminal OSC marker parser and TerminalHost pre-spawn refusal invariants.
import { MARK_BUSY, MARK_PROMPT, scanMarkers } from "@t3flare/sandbox-image/terminal";
import { describe, expect, it, vi } from "vitest";

import { InitialSyncRefused, TerminalHost } from "../src/workspace/terminalHost.ts";

describe("scanMarkers", () => {
  it("strips markers across chunk boundaries while passing other ANSI/OSC sequences through", () => {
    expect(scanMarkers("", `ls${MARK_BUSY}a b\r\n${MARK_PROMPT}$ `)).toEqual({
      text: "lsa b\r\n$ ",
      busy: false,
      prompts: 1,
      carry: "",
    });
    const first = scanMarkers("", `out${MARK_PROMPT.slice(0, 4)}`);
    expect(first).toMatchObject({ text: "out", prompts: 0, carry: MARK_PROMPT.slice(0, 4) });
    expect(scanMarkers(first.carry, `${MARK_PROMPT.slice(4)}$ `)).toEqual({
      text: "$ ",
      busy: false,
      prompts: 1,
      carry: "",
    });
    const other = "\x1b[1;34mblue\x1b[0m \x1b]0;title\x07 \x1b]6973;x\x07";
    expect(scanMarkers("", other).text).toBe(other);
  });
});

describe("TerminalHost.open pre-spawn sync gating", () => {
  it("refuses opening a shell when beforeSpawn throws InitialSyncRefused on a running Container, but spawns after a non-refusal error", async () => {
    const frames: Array<{ readonly data?: string; readonly exit?: { readonly code: number } }> = [];
    const spawn = vi.fn(async () => ({
      stdin: new WritableStream(),
      stdout: new ReadableStream({ start: (c) => c.close() }),
      exitCode: Promise.resolve(0),
      resize: () => undefined,
    }));
    let beforeError: Error | undefined = new InitialSyncRefused("initial push failed");
    const host = new TerminalHost({
      now: () => 1_000,
      epoch: "e1",
      running: () => true,
      startContainer: async () => undefined,
      spawn,
      kill: async () => undefined,
      push: async (batch) => {
        frames.push(...batch.frames);
        return { unknown: [] };
      },
      baseEnv: {},
      filesMayHaveChanged: () => undefined,
      remember: () => undefined,
      remembered: () => [],
      beforeSpawn: async () => {
        if (beforeError !== undefined) throw beforeError;
      },
      projectRootView: "/workspace/.t3flare/project-root",
    });

    await host.open({ key: "term-1", t3Path: "/w/demo", cwd: "/w/demo", cols: 80, rows: 24, env: {} });
    await new Promise((resolve) => setTimeout(resolve, 60));
    await host.settled();
    expect(spawn).not.toHaveBeenCalled();
    expect(frames.some((frame) => frame.exit?.code === 1)).toBe(true);

    // Non-refusal error (e.g. incremental push failure on an already-synced Container) still allows shell spawn.
    beforeError = new Error("incremental push transient error");
    await host.open({ key: "term-2", t3Path: "/w/demo", cwd: "/w/demo", cols: 80, rows: 24, env: {} });
    expect(spawn).toHaveBeenCalledTimes(1);
  });
});
