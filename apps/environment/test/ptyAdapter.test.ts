// t3's PTY seam env allowlist (step 2b, ADR-0021, review F0): drops credentials before opening a Container terminal.
import { describe, expect, it } from "vitest";

import { filterTerminalEnv, TerminalProcesses, type TerminalPlace } from "../src/terminal/ptyAdapter.ts";

describe("the terminal env", () => {
  it("keeps terminal, locale and t3's keys, and drops anything named like a credential", () => {
    const { env, droppedCredentials } = filterTerminalEnv({
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
      NO_COLOR: "1",
      T3CODE_PROJECT_ROOT: "/w/demo",
      T3CODE_WORKTREE_PATH: "/w/.wt/demo/x",
      PATH: "/usr/bin",
      HOME: "/t3/home",
      MODEL_PROXY_API_KEY: "sk-secret",
      GITHUB_TOKEN: "ghs_x",
      T3CODE_AUTH_TOKEN: "x",
      fish_features: "no-query-term",
    });
    expect(env).toEqual({
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
      NO_COLOR: "1",
      T3CODE_PROJECT_ROOT: "/w/demo",
      T3CODE_WORKTREE_PATH: "/w/.wt/demo/x",
    });
    expect(droppedCredentials).toEqual(["MODEL_PROXY_API_KEY", "GITHUB_TOKEN", "T3CODE_AUTH_TOKEN"]);
  });

  it("ignores a stale-epoch push's busy flag and data", async () => {
    const answer = { epoch: "epoch-1", unknown: [] };
    const place: TerminalPlace = {
      workspace: "ws",
      t3Path: "/w/ws",
      remote: {
        terminalOpen: async () => answer,
        terminalInput: async () => answer,
        terminalResize: async () => answer,
        terminalClose: async () => answer,
        terminalHeartbeat: async () => answer,
      },
    };
    const processes = new TerminalProcesses({ place: () => place, newKey: () => "term-key" });
    try {
      const process = processes.spawn({ shell: "bash", cwd: "/w/ws", cols: 80, rows: 24, env: {} });
      if (!("key" in process)) throw new Error("expected a terminal process");
      await Promise.resolve();
      await Promise.resolve();
      expect(process.epoch).toBe("epoch-1");
      const data: Array<string> = [];
      process.onData((chunk) => data.push(chunk));
      const stale = processes.deliver({
        workspace: "ws",
        epoch: "epoch-0",
        frames: [{ key: process.key, seq: 0, busy: true, data: "stale" }],
      });
      expect(stale.unknown).toContain(process.key);
      expect(process.busy).toBe(false);
      expect(data).toEqual([]);
      processes.deliver({
        workspace: "ws",
        epoch: "epoch-1",
        frames: [{ key: process.key, seq: 0, busy: true, data: "fresh" }],
      });
      expect(process.busy).toBe(true);
      expect(data).toEqual(["fresh"]);
    } finally {
      processes.dispose();
    }
  });
});
