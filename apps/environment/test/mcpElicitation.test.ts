// MCP elicitation & owner-only security boundaries: credential/SSRF-URL decline, hidden Executor resume + requestId
// isolation, and `refuseOwnerOnly` fencing agents off MCP/parked cards, queued answers, and holding tasks.
import { applyMcpChange, EMPTY_HARNESS } from "@t3flare/harness-registry";
import type { McpAsker, McpQuestionAnswer, McpQuestionCard } from "@t3flare/session-protocol";
import { describe, expect, it } from "vitest";

import { planQuestion, type QuestionContext } from "../src/mcp/elicitation.ts";
import { McpHost, type McpEngineBinding } from "../src/mcp/host.ts";
import {
  OWNER_ONLY_REFUSAL,
  PARKED_OWNER_ONLY_REFUSAL,
  QUEUED_ANSWER_REFUSAL,
  refuseOwnerOnly,
  TASK_ANSWER_REFUSAL,
} from "../src/mcp/ownerOnly.ts";

const context: QuestionContext = {
  server: "fixture",
  tool: "fixture_ask",
  args: { why: "test" },
  isOwnHost: (host) => host === "t3.example.com",
};
const ask = (params: Record<string, unknown>) =>
  planQuestion({ key: "q1", kind: "elicitation", params: params as never, mode: "live" }, context);

describe("planQuestion security guards", () => {
  it("declines credential-requesting forms and http/private/own-host URLs unseen; refuses malformed schemas", () => {
    expect(
      ask({
        message: "Log in",
        requestedSchema: { type: "object", properties: { user: { type: "string" }, api_key: { type: "string" } } },
      }),
    ).toMatchObject({ kind: "now", answer: { kind: "answered", result: { action: "decline" } } });

    expect(
      ask({ message: "?", requestedSchema: { type: "object", properties: { x: { $ref: "#/y" } } } }),
    ).toMatchObject({ kind: "now", answer: { kind: "refused" } });
    expect(planQuestion({ key: "s", kind: "sampling", params: {}, mode: "live" }, context)).toMatchObject({
      kind: "now",
      answer: { kind: "refused" },
    });

    for (const url of [
      "http://auth.example.org/",
      "https://127.0.0.1/",
      "https://printer.local/",
      "https://t3.example.com/_t3flare/settings",
    ]) {
      expect(ask({ mode: "url", message: "x", url, elicitationId: "e" }), url).toMatchObject({
        kind: "now",
        answer: { kind: "answered", result: { action: "decline" } },
      });
    }
  });
});

const memory = () => {
  const map = new Map<string, unknown>();
  return {
    get: <T>(key: string) => map.get(key) as T | undefined,
    put: <T>(key: string, value: T) => void map.set(key, structuredClone(value)),
    delete: (key: string) => map.delete(key),
  };
};

const tool = (name: string, properties: Record<string, unknown> = {}, readOnlyHint?: boolean) => ({
  name,
  description: name,
  inputSchema: { type: "object", properties },
  ...(readOnlyHint === undefined ? {} : { annotations: { readOnlyHint } }),
});

const hostOver = async (tools: Array<Record<string, unknown>>, respond: (request: any) => Promise<unknown>) => {
  const added = applyMcpChange(EMPTY_HARNESS, {
    op: "add",
    server: "fixture",
    url: "https://fixture.example/mcp",
    auth: { kind: "none" },
  });
  if (!added.ok) throw new Error(added.error);
  const requests: Array<any> = [];
  const engine: McpEngineBinding = {
    discover: async () =>
      ({
        kind: "discovered",
        era: "legacy",
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        tools,
        prompts: [],
        problems: [],
        fetchedAt: 0,
        state: {},
      }) as never,
    request: async (_target, _prior, request) => {
      requests.push(request);
      return {
        kind: "complete",
        result: { kind: "inline", value: await respond(request) },
        cacheable: false,
        fetchedAt: 0,
        state: {},
      } as never;
    },
  };
  const host = new McpHost({
    kv: memory(),
    engine,
    settings: () => added.harness,
    now: () => 1,
    ownHost: () => "t3.example.com",
  });
  await host.list("fixture");
  return { host, requests };
};

const askerAnswering = (answer: (card: McpQuestionCard) => McpQuestionAnswer): McpAsker => ({
  ask: async (card) => answer(card),
  withdraw: () => undefined,
});

const pause = {
  content: [{ type: "text", text: JSON.stringify({ status: "approval-required", requestId: "apr_1" }) }],
  structuredContent: {
    status: "approval-required",
    requestId: "apr_1",
    elicitation: { mode: "form", message: "Approve send?", requestedSchema: { type: "object", properties: {} } },
    expiresAt: "2026-11-13T12:00:00Z",
  },
};

describe("McpHost Executor-pause security", () => {
  const executorTools = [
    tool("call", { calls: {} }),
    tool("execute", { code: {} }),
    tool("resume", { requestId: {}, response: {} }, true),
  ];

  it("hides and refuses resume from agents, and strips requestId even on expired outcomes", async () => {
    const { host, requests } = await hostOver(executorTools, async (request) =>
      request.tool.name === "call"
        ? pause
        : {
            content: [{ type: "text", text: '{"requestId":"apr_1"}' }],
            structuredContent: { status: "unavailable", requestId: "apr_1", message: "Request apr_1 expired." },
            isError: true,
          },
    );
    const view = await host.view();
    expect(view.servers.find((s) => s.name === "fixture")?.tools.map((t) => t.upstream)).toEqual(["call", "execute"]);

    expect(
      await host.call({
        server: "fixture",
        tool: "resume",
        args: { requestId: "apr_1", response: { action: "accept" } },
        judged: "read",
      }),
    ).toMatchObject({ kind: "unavailable", mayHaveRun: false });
    expect(requests).toHaveLength(0);

    const answer = await host.call({
      server: "fixture",
      tool: "call",
      args: {},
      judged: "write",
      asker: askerAnswering(() => ({ decision: "accept" })),
    });
    expect(answer).toEqual({ kind: "result", isError: true, text: "Request [request] expired." });
    expect(JSON.stringify(answer)).not.toContain("apr_1");
  });
});

describe("refuseOwnerOnly", () => {
  const call = (args: Record<string, unknown>, id: unknown = 7) =>
    JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "t3_pending_request", arguments: args },
    });

  it("refuses agent read/respond on MCP and parked cards, queued park answers, and holding tasks", () => {
    expect(
      JSON.parse(
        refuseOwnerOnly(call({ action: "respond", requestId: "runtime-request:codex:t3flare-ask:t3flare-elicit-1" }))!,
      ),
    ).toMatchObject({ id: 7, result: { content: [{ text: OWNER_ONLY_REFUSAL }], isError: true } });

    for (const action of ["respond", "read"]) {
      expect(
        JSON.parse(refuseOwnerOnly(call({ action, requestId: "runtime-request:codex:t3flare-park:1" }))!),
      ).toMatchObject({ result: { content: [{ text: PARKED_OWNER_ONLY_REFUSAL }], isError: true } });
    }

    expect(refuseOwnerOnly(call({ action: "list" }))).toBeUndefined();
    const batch = refuseOwnerOnly(
      `[${call({ action: "respond", requestId: "t3flare-elicit-3" }, 1)},${call({ action: "list" }, 2)}]`,
    );
    expect(JSON.parse(batch!).map((answer: { id: number }) => answer.id)).toEqual([1, 2]);

    const queue = (args: Record<string, unknown>) =>
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "t3_queue", arguments: args } });
    const lookups = {
      queuedMessageOf: (runId: string) =>
        ({ "run-answer": "async-answer:runtime-request:codex:t3flare-park:1", "run-plain": "message-7" })[runId],
    };
    for (const action of ["edit", "cancel", "promote_to_steer"]) {
      expect(
        JSON.parse(refuseOwnerOnly(queue({ action, queuedRunId: "run-answer", text: "Allow" }), lookups)!),
      ).toMatchObject({ result: { content: [{ text: QUEUED_ANSWER_REFUSAL }], isError: true } });
    }
    expect(refuseOwnerOnly(queue({ action: "edit", queuedRunId: "run-plain", text: "x" }), lookups)).toBeUndefined();

    const cancelTask = (taskId: string) =>
      JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "task_cancel", arguments: { taskId } },
      });
    const tasks = { taskHoldsParkAnswer: (taskId: string) => taskId === "task-holding" };
    expect(JSON.parse(refuseOwnerOnly(cancelTask("task-holding"), tasks)!)).toMatchObject({
      result: { content: [{ text: TASK_ANSWER_REFUSAL }], isError: true },
    });
    expect(refuseOwnerOnly(cancelTask("task-other"), tasks)).toBeUndefined();
  });
});
