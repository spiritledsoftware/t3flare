// The `t3-mcp` extension security & idempotency core (step 3): catalog denylist, keyed replay with same
// clientRequestId, refusal under reissued credential (review C9), and non-replay of cut-off unkeyed writes.
import { type AssistantMessage, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { RuntimeMode } from "@t3flare/session-protocol";
import { describe, expect, it } from "vitest";

import { ApprovalStore } from "../src/extensions/permissions.ts";
import {
  type CatalogTool,
  catalogOf,
  type McpCallAnswer,
  t3McpExtension,
  t3ToolName,
} from "../src/extensions/t3-mcp.ts";
import { memoryKv, restartingHarness, textOf, until } from "./harness.fixture.ts";

const schema = (properties: Record<string, unknown>) => ({ type: "object", properties });

const LISTED: ReadonlyArray<CatalogTool> = [
  {
    name: "t3_thread_read",
    inputSchema: schema({ threadId: { type: "string" } }),
    annotations: { readOnlyHint: true },
  },
  {
    name: "delegate_task",
    inputSchema: schema({ task: { type: "string" }, clientRequestId: { type: "string" } }),
    annotations: { readOnlyHint: false },
  },
  {
    name: "t3_thread_update",
    inputSchema: schema({ threadId: { type: "string" }, action: { type: "string" } }),
    annotations: { readOnlyHint: false },
  },
];

const call = (tool: string, args: Record<string, unknown>, id = "call-1"): AssistantMessage =>
  fauxAssistantMessage([fauxToolCall(t3ToolName(tool), args as never, { id })], { stopReason: "toolUse" });

const setup = (
  options: {
    mode?: RuntimeMode;
    answer?: (tool: string, args: Readonly<Record<string, unknown>>, nth: number) => Promise<McpCallAnswer>;
  } = {},
) => {
  const store = new ApprovalStore(memoryKv(), () => {});
  const calls: Array<{ tool: string; args: Readonly<Record<string, unknown>> }> = [];
  let credential: string | undefined = "provider-session-1";
  const extension = () =>
    t3McpExtension(catalogOf(LISTED), {
      store,
      mode: () => options.mode ?? "full-access",
      interaction: () => "default",
      turn: () => "turn-1",
      credential: () => credential,
      instructions: () => "",
      call: (tool, args) => {
        calls.push({ tool, args });
        return (
          options.answer?.(tool, args, calls.length) ??
          Promise.resolve({ kind: "result", text: `{"ok":"${tool}"}`, isError: false })
        );
      },
    });
  return { calls, extension, reissue: () => void (credential = "provider-session-2") };
};

describe("t3-mcp denylist and restart idempotency", () => {
  it("excludes denied tools from the catalog while exposing allowed tools", () => {
    const catalog = catalogOf([...LISTED, { name: "t3_attachment_prepare_upload" }, { name: "t3_worktree_handoff" }]);
    expect(catalog.left).toEqual(["t3_attachment_prepare_upload", "t3_worktree_handoff"]);
    expect(catalog.tools.map((tool) => tool.name)).toEqual(["delegate_task", "t3_thread_read", "t3_thread_update"]);
  });

  it("replays a cut-off keyed call with the same clientRequestId, but refuses it under a reissued credential (C9)", async () => {
    const replay = setup({
      answer: (_tool, _args, nth) =>
        nth === 1 ? new Promise(() => {}) : Promise.resolve({ kind: "result", text: "{}", isError: false }),
    });
    const h1 = await restartingHarness(
      [replay.extension()],
      [call("delegate_task", { task: "x" }), fauxAssistantMessage("ok")],
    );
    await until(() => replay.calls.length === 1, "first call");
    await h1.restart();
    await until(() => replay.calls.length === 2, "rerun");
    expect(replay.calls[1]!.args.clientRequestId).toBe(replay.calls[0]!.args.clientRequestId);

    const reissued = setup({ answer: () => new Promise(() => {}) });
    const h2 = await restartingHarness(
      [reissued.extension()],
      [call("delegate_task", { task: "x" }), fauxAssistantMessage("ok")],
    );
    await until(() => reissued.calls.length === 1, "first call");
    reissued.reissue();
    await h2.restart();
    await until(async () => (await h2.lastToolResult()) !== undefined, "refusal");
    expect(textOf(await h2.lastToolResult())).toContain("cut off by a restart");
    expect(reissued.calls).toHaveLength(1);
  });

  it("never replays an unkeyed state-changing call cut off by a restart", async () => {
    const host = setup({ answer: () => new Promise(() => {}) });
    const harness = await restartingHarness(
      [host.extension()],
      [call("t3_thread_update", { threadId: "a", action: "rename" }), fauxAssistantMessage("ok")],
    );
    await until(() => host.calls.length === 1, "first call");
    await harness.restart();
    await until(async () => (await harness.lastToolResult()) !== undefined, "result");
    expect(textOf(await harness.lastToolResult())).toContain("cut off by a restart");
    expect(host.calls).toHaveLength(1);
  });
});
