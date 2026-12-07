// MCP relay security invariants: thread-mode enforcement (approval-required, plan refusal, unknown-mode fail-closed),
// single-use exact-argsHash parked allowances, scripts-only/unknown tool refusal, and `ui://` resource URI filtering.
import type { McpRelayInput } from "@t3flare/harness-registry";
import { describe, expect, it } from "vitest";

import type { McpView } from "../src/mcp/host.ts";
import { relayMessage, type RelayDeps } from "../src/mcp/relay.ts";
import { argsHashOf } from "../src/mcp/canonical.ts";
import { parkedCards } from "../src/provider/cli/parked.ts";
import { nodeSqlStorage, nodeTransaction } from "./nodeSqlStorage.ts";

const nodeParkedCards = () => {
  const sql = nodeSqlStorage();
  return parkedCards(sql, nodeTransaction(sql));
};

const tool = (
  upstream: string,
  cls: "read" | "write",
  exposure: "direct" | "deferred" | "codemode" | "hidden" = "deferred",
) => ({
  name: `mcp__commissary__${upstream}`,
  upstream,
  description: upstream,
  inputSchema: { type: "object", properties: {} },
  hash: `h-${upstream}`,
  class: cls,
  hinted: cls,
  exposure,
});

const VIEW: McpView = {
  version: "v",
  servers: [
    {
      name: "commissary",
      kind: "direct",
      state: "available",
      listedAt: 1,
      exposure: "deferred",
      tools: [tool("fixture_echo", "read"), tool("fixture_note", "write"), tool("fixture_script", "write", "codemode")],
    },
  ],
};

const harness = (
  options: {
    modes?: Record<string, { runtimeMode?: string; interactionMode?: string }>;
    answer?: { approved: boolean; forSession?: boolean; reason?: string };
    allowance?: RelayDeps["allowance"];
  } = {},
) => {
  const asks: Array<{ thread: string; argsHash?: string }> = [];
  const calls: Array<{ tool: string }> = [];
  const accepted = new Map<string, Set<string>>();
  const modes = options.modes ?? { "thread-1": { runtimeMode: "approval-required", interactionMode: "default" } };
  const deps: RelayDeps = {
    view: async () => VIEW,
    call: async (input) => {
      calls.push({ tool: input.tool });
      return { kind: "result", isError: false, text: `ran ${input.tool}` };
    },
    state: (thread) => {
      const entry = modes[thread];
      return entry === undefined
        ? undefined
        : { runtimeMode: entry.runtimeMode, interactionMode: entry.interactionMode };
    },
    ask: async (input) => {
      asks.push({ thread: input.thread, argsHash: input.call.argsHash });
      return options.answer ?? { approved: true };
    },
    ...(options.allowance === undefined ? {} : { allowance: options.allowance }),
    accepted: {
      has: (thread, key) => accepted.get(thread)?.has(key) === true,
      add: (thread, key) => void accepted.set(thread, new Set([...(accepted.get(thread) ?? []), key])),
    },
    log: () => undefined,
  };
  return { asks, calls, deps };
};

const input = (message: unknown, extra: Partial<McpRelayInput> = {}): McpRelayInput => ({
  workspace: "ws-1",
  thread: "thread-1",
  cli: "codex",
  server: "commissary",
  message,
  askId: "ask-1",
  ...extra,
});

const call = (name: string, args: Record<string, unknown> = { text: "hi" }) => ({
  jsonrpc: "2.0",
  id: 7,
  method: "tools/call",
  params: { name, arguments: args },
});

const resultOf = (answer: Awaited<ReturnType<typeof relayMessage>>) => {
  if (answer.kind !== "response") throw new Error(`not a response: ${answer.kind}`);
  return (answer.body as { result?: { isError?: boolean } }).result!;
};

describe("MCP relay security", () => {
  it("declines writes without running in approval-required, refuses writes in plan even at full-access, and fails closed on unknown threads", async () => {
    const declined = harness({ answer: { approved: false, reason: "decline" } });
    expect(resultOf(await relayMessage(input(call("fixture_note")), declined.deps)).isError).toBe(true);
    expect(declined.calls).toEqual([]);

    const plan = harness({ modes: { "thread-1": { runtimeMode: "full-access", interactionMode: "plan" } } });
    expect(resultOf(await relayMessage(input(call("fixture_note")), plan.deps)).isError).toBe(true);
    expect(plan.calls).toEqual([]);

    const unknown = harness({ modes: {} });
    await relayMessage(input(call("fixture_note")), unknown.deps);
    expect(unknown.asks).toHaveLength(1);

    const hidden = harness({ modes: { "thread-1": { runtimeMode: "full-access" } } });
    expect(resultOf(await relayMessage(input(call("fixture_script")), hidden.deps)).isError).toBe(true);
    expect(resultOf(await relayMessage(input(call("nope")), hidden.deps)).isError).toBe(true);
    expect(hidden.calls).toEqual([]);
  });

  it("enforces single-use exact-argsHash parked allowances", async () => {
    const store = nodeParkedCards();
    store.park({
      id: "park-1",
      thread: "thread-1",
      kind: "tool",
      call: { tool: "commissary/fixture_note", argsHash: await argsHashOf({ text: "hi" }) },
      title: "Allow commissary: fixture_note?",
      parkedAt: 1,
    });
    store.answer("park-1", "accept");
    const h = harness({
      answer: { approved: false, reason: "decline" },
      allowance: (thread, c) => store.take(thread, "tool", c),
    });

    expect(resultOf(await relayMessage(input(call("fixture_note", { text: "bye" })), h.deps)).isError).toBe(true);
    expect(resultOf(await relayMessage(input(call("fixture_note", { text: "hi" })), h.deps)).isError).toBe(false);
    expect(h.calls).toEqual([{ tool: "fixture_note" }]);
    // Single-use: repeating the exact call asks again.
    expect(resultOf(await relayMessage(input(call("fixture_note", { text: "hi" })), h.deps)).isError).toBe(true);
  });

  it("refuses non-ui:// resources before reaching the host", async () => {
    const reads: Array<string> = [];
    const deps: RelayDeps = {
      ...harness().deps,
      readAppResource: async ({ uri }) => {
        reads.push(uri);
        return { kind: "result", value: { contents: [{ uri, text: "<p>t</p>" }] } };
      },
    };
    expect(
      await relayMessage(
        input({ jsonrpc: "2.0", id: 4, method: "resources/read", params: { uri: "file:///etc/passwd" } }),
        deps,
      ),
    ).toMatchObject({ body: { error: { code: -32602 } } });
    expect(reads).toEqual([]);
  });
});
