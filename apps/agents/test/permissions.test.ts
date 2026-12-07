// Permissions security core: durable approval across restarts, no replay of cut-off unsafe tools, plan-mode
// write refusal & bash gate (even after acceptForSession), and per-tool acceptForSession isolation.
// @effect-diagnostics globalTimers:off
import { type AssistantMessage, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import type { InteractionMode, RuntimeMode } from "@t3flare/session-protocol";
import { describe, expect, it } from "vitest";

import { ApprovalStore, permissions, PLAN_MODE_REFUSAL } from "../src/extensions/permissions.ts";
import { context, instanceKv, memoryKv, restartingHarness, textOf, until } from "./harness.fixture.ts";

const fakeTools = (events: Array<string>, hold?: Promise<void>) =>
  defineExtension({
    name: "coding-tools",
    tools: [
      defineTool({
        name: "bash",
        description: "run",
        parameters: obj({ command: str() }),
        async execute(args) {
          events.push(`bash:${args.command}`);
          if (hold !== undefined) await hold;
          return { output: [{ type: "text" as const, text: `ran ${args.command}` }] };
        },
      }),
      defineTool({
        name: "write",
        description: "write",
        parameters: obj({ path: str(), content: str() }),
        async execute(args) {
          events.push(`write:${args.path}`);
          return { output: [{ type: "text" as const, text: `wrote ${args.path}` }] };
        },
      }),
    ],
  });

const callWrite = (path: string): AssistantMessage =>
  fauxAssistantMessage([fauxToolCall("write", { path, content: "x" }, { id: "call-write" })], {
    stopReason: "toolUse",
  });
const callBash = (command: string): AssistantMessage =>
  fauxAssistantMessage([fauxToolCall("bash", { command }, { id: "call-bash" })], { stopReason: "toolUse" });

const setup = (mode: RuntimeMode, interaction: InteractionMode = "default") => {
  const open = instanceKv(memoryKv());
  let store = new ApprovalStore(open(), () => {});
  return {
    store: () => store,
    reopenStore: () => void (store = new ApprovalStore(open(), () => {})),
    extension: permissions({
      get store() {
        return store;
      },
      mode: () => mode,
      interaction: () => interaction,
      turn: () => "turn-1",
      workspaceId: () => "fixture",
    }),
  };
};

describe("permissions security core", () => {
  it("preserves a pending approval across restarts and runs the tool once on accept", async () => {
    const events: Array<string> = [];
    const host = setup("approval-required");
    const harness = await restartingHarness(
      [fakeTools(events), host.extension],
      [callBash("bash test.sh"), fauxAssistantMessage("done")],
    );
    await until(() => host.store().pending().length === 1, "request");
    const requestId = host.store().pending()[0]!.requestId;
    for (let restart = 0; restart < 2; restart++) {
      host.reopenStore();
      await harness.restart();
      await until(() => host.store().pending().length === 1, "request after restart");
      expect(host.store().pending()[0]!.requestId).toBe(requestId);
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    expect(events).toEqual([]);
    expect(host.store().answer(requestId, "accept")).toBe(true);
    await until(async () => (await harness.lastToolResult()) !== undefined, "tool result");
    expect(events).toEqual(["bash:bash test.sh"]);
  });

  it("never replays an unsafe tool cut off by a restart after execution started", async () => {
    const events: Array<string> = [];
    const host = setup("full-access");
    const harness = await restartingHarness(
      [fakeTools(events, new Promise(() => {})), host.extension],
      [callBash("make deploy"), fauxAssistantMessage("ok")],
    );
    await until(() => events.length === 1, "first run");
    await harness.restart();
    await until(async () => (await harness.lastToolResult()) !== undefined, "tool result");
    expect(textOf(await harness.lastToolResult())).toContain("cut off by a restart");
    expect(events).toEqual(["bash:make deploy"]);
  });

  it("in plan mode refuses writes without asking and still gates bash even in full-access after acceptForSession", async () => {
    const writeEvents: Array<string> = [];
    const writeHost = setup("full-access", "plan");
    const h1 = await restartingHarness(
      [fakeTools(writeEvents), writeHost.extension],
      [callWrite("/workspace/repo/a.txt"), fauxAssistantMessage("ok")],
    );
    await until(async () => (await h1.lastToolResult()) !== undefined, "write refusal");
    expect(textOf(await h1.lastToolResult())).toBe(PLAN_MODE_REFUSAL);
    expect(writeEvents).toEqual([]);

    const bashEvents: Array<string> = [];
    const bashHost = setup("full-access", "plan");
    void bashHost.store().ask(
      {
        requestId: "earlier",
        turn: "turn-1",
        callId: "c",
        tool: "bash",
        kind: "command",
        summary: "ls",
        createdAt: 0,
      },
      async () => {},
      context,
    );
    bashHost.store().answer("earlier", "acceptForSession");
    const h2 = await restartingHarness(
      [fakeTools(bashEvents), bashHost.extension],
      [callBash("git status"), fauxAssistantMessage("ok")],
    );
    await until(() => bashHost.store().pending().length === 1, "bash request");
    expect(bashEvents).toEqual([]);
    bashHost.store().answer(bashHost.store().pending()[0]!.requestId, "decline");
    await until(async () => (await h2.lastToolResult()) !== undefined, "decline result");
    expect(bashEvents).toEqual([]);
  });

  it("scopes acceptForSession to one MCP tool by name and never across bash or other tools", () => {
    const store = new ApprovalStore(memoryKv(), () => {});
    const ask = (requestId: string, tool: string, kind: "command" | "mcp-tool") =>
      void store.ask(
        { requestId, turn: "t", callId: "c", tool, kind, summary: tool, createdAt: 0 },
        async () => {},
        context,
      );
    ask("1", "mcp__t3-code__delegate_task", "mcp-tool");
    store.answer("1", "acceptForSession");
    expect(store.acceptedFor({ tool: "mcp__t3-code__delegate_task", kind: "mcp-tool" })).toBe(true);
    expect(store.acceptedFor({ tool: "mcp__t3-code__t3_thread_send", kind: "mcp-tool" })).toBe(false);
    expect(store.acceptedFor({ tool: "bash", kind: "command" })).toBe(false);
    ask("2", "bash", "command");
    store.answer("2", "acceptForSession");
    expect(store.acceptedFor({ tool: "bash", kind: "command" })).toBe(true);
    expect(store.acceptedFor({ tool: "mcp__t3-code__t3_thread_send", kind: "mcp-tool" })).toBe(false);
  });
});
