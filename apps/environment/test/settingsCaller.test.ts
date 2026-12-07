// T-caller (plan §5, D3), M3 (SPI-1198): the Settings server's caller is derived by the Environment and fails closed.
// A Durable thread's modes come from the adapter's record, written at `open` and `submitTurn` and cleared at
// unregister; a write from a mode-less thread is refused while its reads run. Where the thread came from is not read:
// Linked work writes as the owner's own thread does (ADR-0035's SPI-1356 refinement).
import { describe, expect, it } from "vitest";

import { harnessStore } from "../src/harness/store.ts";
import { McpHost } from "../src/mcp/host.ts";
import { DURABLE_AGENT, durableModes, forgetDurableModes, noteDurableModes } from "../src/provider/threadCaller.ts";
import { settingsChanges } from "../src/settings/changes.ts";
import type { OwnCaller } from "../src/settings/caller.ts";
import { NO_MODES_REFUSAL, settingsCall } from "../src/settings/server.ts";
import { nodeSqlStorage } from "./nodeSqlStorage.ts";

describe("Settings server caller mode isolation and fail-closed writes", () => {
  it("tracks modes per session so an older session's unregister cannot clear a newer session's modes", () => {
    const session = {};
    noteDurableModes("thread-m", { runtimeMode: "approval-required", interactionMode: "default" }, session);
    const newer = {};
    noteDurableModes("thread-m", { runtimeMode: "auto-accept-edits", interactionMode: "default" }, newer);
    forgetDurableModes("thread-m", session);
    expect(durableModes("thread-m")?.runtimeMode).toBe("auto-accept-edits");
    forgetDurableModes("thread-m", newer);
    expect(durableModes("thread-m")).toBeUndefined();
  });

  it("refuses writes from a mode-less Durable thread while allowing reads, and permits writes once modes are noted", async () => {
    const map = new Map<string, unknown>();
    const kv = {
      get: <T>(key: string) => map.get(key) as T | undefined,
      put: <T>(key: string, value: T) => void map.set(key, structuredClone(value)),
      delete: (key: string) => map.delete(key),
    };
    const store = harnessStore(kv);
    const host: McpHost = new McpHost({
      kv,
      engine: undefined,
      settings: () => store.load(),
      settingsServer: (input) =>
        settingsCall(
          {
            ops: { store, mcp: host, now: () => 0 },
            modes: (caller) => (caller.thread === undefined ? undefined : durableModes(caller.thread)),
            changes: settingsChanges(nodeSqlStorage(), { now: () => 0 }),
            origin: () => undefined,
          },
          input,
        ),
    });
    const call = (tool: string, args: Record<string, unknown>) =>
      host.call({
        server: "settings",
        tool,
        args,
        caller: { door: "own", thread: "own", agent: DURABLE_AGENT } as OwnCaller,
      });
    expect(await call("get_settings", { entity: "environment" })).toMatchObject({ kind: "result", isError: false });
    const refused = await call("change_environment", { expectedRevision: 0, settings: { containerIdleMinutes: 1 } });
    expect(refused.kind === "result" ? refused.text : refused.message).toBe(NO_MODES_REFUSAL);
    const owner = {};
    noteDurableModes("own", { runtimeMode: "full-access", interactionMode: "default" }, owner);
    try {
      expect(
        await call("change_environment", { expectedRevision: 0, settings: { containerIdleMinutes: 1 } }),
      ).toMatchObject({
        kind: "result",
        isError: false,
      });
    } finally {
      forgetDurableModes("own", owner);
    }
    expect(store.loadEnvironment().revision).toBe(1);
  });
});
