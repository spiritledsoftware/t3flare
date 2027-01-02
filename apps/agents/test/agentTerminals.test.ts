// AgentTerminals.#start must not leak an entry, its xterm, or its scrollback rows when the host refuses to open it.
import { describe, expect, it } from "vitest";

import type { Scrollback, ScrollbackStore } from "../src/workspace/agentScrollback.ts";
import { AgentTerminals, type AgentTerminalsDeps } from "../src/workspace/agentTerminals.ts";

const fakeScrollback = (drops: Array<string>) => {
  const scrollback: Scrollback = {
    end: 0,
    first: 0,
    append: () => undefined,
    read: () => [],
    readBack: () => ({ from: 0, lines: [], blank: 0 }),
    keepScreen: () => undefined,
    screen: () => "",
    drop: () => void drops.push("drop"),
  };
  return scrollback;
};

describe("AgentTerminals start failure cleanup", () => {
  it("removes the entry and drops its scrollback when host.open rejects", async () => {
    const drops: Array<string> = [];
    const store = {
      open: () => fakeScrollback(drops),
      forgotten: { add: () => undefined, has: () => false, takeUnseen: () => [] },
      clear: () => undefined,
    } satisfies ScrollbackStore<never>;
    const deps: AgentTerminalsDeps = {
      host: {
        open: async () => {
          throw new Error("host refused");
        },
        input: async () => undefined,
        closeAnswered: async () => undefined,
        kill: async () => undefined,
      },
      now: () => 1_000,
      nextId: () => 1,
      env: {},
      repo: "/workspace/repo",
      store,
    };
    const terminals = new AgentTerminals(deps);
    const started = await terminals.handle({
      op: "start",
      owner: "owner-1",
      kind: "terminal",
      command: "bash",
      cwd: "/workspace/repo",
      cols: 80,
      rows: 24,
      notify: false,
    });
    expect(started.ok).toBe(false);
    expect(drops).toHaveLength(1);
    expect(await terminals.handle({ op: "list", owner: "owner-1" })).toEqual({ ok: true, value: { entries: [] } });
  });
});
