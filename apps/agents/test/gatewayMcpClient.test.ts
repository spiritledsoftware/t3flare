// Durable Session MCP gateway client tests (ADR-0028).
// @effect-diagnostics asyncFunction:off
import type { McpRpcAnswer, McpRpcRequest, T3McpCredential, T3McpGatewayServer } from "@t3flare/session-protocol";
import { describe, expect, it } from "vitest";

import { mcpNamespaces } from "../src/extensions/mcp.ts";
import { GatewayMcpClient, gatewayServersVersion } from "../src/session/gatewayMcpClient.ts";

describe("GatewayMcpClient", () => {
  it("lists paginated tools, classifies readOnlyHint, and calls tools through gateway target with 404 re-init", async () => {
    const requests: Array<{
      target: McpRpcRequest["target"];
      authorization: string;
      sessionId?: string;
      method: string;
    }> = [];
    let nextSession = 1;
    let activeSession = "";
    let failOnceWith404 = true;

    const client = new GatewayMcpClient(
      async (input): Promise<McpRpcAnswer> => {
        const parsed = JSON.parse(input.body) as {
          id?: number;
          method: string;
          params?: { cursor?: string; name?: string };
        };
        requests.push({
          target: input.target,
          authorization: input.authorization,
          ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
          method: parsed.method,
        });
        if (parsed.method === "initialize") {
          activeSession = `gw-sess-${nextSession++}`;
          return {
            status: 200,
            contentType: "application/json",
            sessionId: activeSession,
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: parsed.id,
              result: { instructions: "Use Linear tools for issues." },
            }),
          };
        }
        if (parsed.method === "notifications/initialized") {
          return { status: 202, contentType: "application/json", body: "" };
        }
        if (parsed.method === "tools/list") {
          if (parsed.params?.cursor === undefined) {
            return {
              status: 200,
              contentType: "text/event-stream",
              sessionId: activeSession,
              body: `event: message\ndata: ${JSON.stringify({
                jsonrpc: "2.0",
                id: parsed.id,
                result: {
                  tools: [
                    {
                      name: "list-issues",
                      description: "List issues",
                      inputSchema: { type: "object" },
                      annotations: { readOnlyHint: true },
                    },
                  ],
                  nextCursor: "page-2",
                },
              })}\n\n`,
            };
          }
          return {
            status: 200,
            contentType: "application/json",
            sessionId: activeSession,
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: parsed.id,
              result: {
                tools: [{ name: "create_issue", description: "Create issue", inputSchema: { type: "object" } }],
                // Repeat cursor to prove cycle guard terminates without looping or needing an invented page limit.
                nextCursor: "page-2",
              },
            }),
          };
        }
        if (parsed.method === "tools/call") {
          if (failOnceWith404) {
            failOnceWith404 = false;
            return { status: 404, contentType: "application/json", body: "" };
          }
          return {
            status: 200,
            contentType: "application/json",
            sessionId: activeSession,
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: parsed.id,
              result: { content: [{ type: "text", text: `ran ${parsed.params?.name}` }] },
            }),
          };
        }
        return { status: 400, contentType: "application/json", body: "" };
      },
      (): T3McpCredential => ({
        authorization: "Bearer t3-sess-token",
        providerSessionId: "sess-1",
        instructions: "",
      }),
    );

    const server: T3McpGatewayServer = { name: "linear", kind: "gateway" };
    const listed = await client.listServer(server);
    expect(listed).toBeDefined();
    expect(listed?.kind).toBe("gateway");
    expect(listed?.state).toBe("available");
    expect(listed?.instructions).toBe("Use Linear tools for issues.");
    expect(listed?.tools.map((tool) => [tool.name, tool.upstream, tool.class, tool.exposure])).toEqual([
      ["mcp__linear__list_issues", "list-issues", "read", "deferred"],
      ["mcp__linear__create_issue", "create_issue", "write", "deferred"],
    ]);
    expect(mcpNamespaces({ version: "v1", servers: [listed!] })).toEqual([
      { name: "linear", description: "MCP server linear", prefix: "mcp__linear__" },
    ]);

    const version1 = await gatewayServersVersion([listed!]);
    expect(version1).toMatch(/^[a-f0-9]{64}$/);

    const called = await client.callTool(server, "list-issues", { team: "ENG" });
    expect(called).toEqual({ kind: "result", text: "ran list-issues", isError: false });
    expect(requests.filter((entry) => entry.method === "initialize")).toHaveLength(2);
    expect(requests.every((entry) => entry.target?.kind === "gateway" && entry.target.server === "linear")).toBe(true);
    expect(requests.every((entry) => entry.authorization === "Bearer t3-sess-token")).toBe(true);

    // A third-party gateway server named `settings` stays `kind: "gateway"`, never `kind: "settings"`.
    const thirdPartySettings = await client.listServer({ name: "settings", kind: "gateway" });
    expect(thirdPartySettings?.kind).toBe("gateway");
    // Only an explicit `kind: "settings"` server is marked `kind: "settings"` (and still routes through `/mcp/up/settings`).
    const builtInSettings = await client.listServer({ name: "settings", kind: "settings" });
    expect(builtInSettings?.kind).toBe("settings");
    expect(await gatewayServersVersion([thirdPartySettings!])).not.toBe(
      await gatewayServersVersion([builtInSettings!]),
    );
  });

  it("reports sign-in required on 401 and routes public HTTPS servers without requiring a T3 credential", async () => {
    let seenTarget: McpRpcRequest["target"];
    const client = new GatewayMcpClient(
      async (input): Promise<McpRpcAnswer> => {
        seenTarget = input.target;
        if (input.target?.kind === "gateway") {
          return { status: 401, contentType: "application/json", body: '{"error":"mcp_sign_in_required"}' };
        }
        const parsed = JSON.parse(input.body) as { id?: number; method: string };
        if (parsed.method === "initialize") {
          return {
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: {} }),
          };
        }
        return {
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: parsed.id,
            result: { structuredContent: { docs: 42 } },
          }),
        };
      },
      () => undefined,
    );

    const publicServer: T3McpGatewayServer = { name: "docs", kind: "public", url: "https://docs.example/mcp" };
    const publicAnswer = await client.callTool(publicServer, "search", { q: "mcp" });
    expect(publicAnswer).toEqual({ kind: "result", text: '{"docs":42}', isError: false });
    expect(seenTarget).toEqual({ kind: "public", url: "https://docs.example/mcp" });

    const authedClient = new GatewayMcpClient(
      async () => ({ status: 401, contentType: "application/json", body: '{"error":"mcp_sign_in_required"}' }),
      () => ({ authorization: "Bearer tok", providerSessionId: "s1", instructions: "" }),
    );
    const signIn = await authedClient.callTool({ name: "linear", kind: "gateway" }, "list-issues", {});
    expect(signIn).toEqual({
      kind: "unavailable",
      message: "Sign in to linear in Settings → Tools, then try again.",
      mayHaveRun: false,
    });

    // Surfaces 502 error messages (such as MCP_RESULT_KIB limit hits) verbatim instead of a generic status code.
    const limitClient = new GatewayMcpClient(
      async (input) => {
        const parsed = JSON.parse(input.body) as { id?: number; method: string };
        if (parsed.method === "initialize") {
          return {
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: {} }),
          };
        }
        return {
          status: 502,
          contentType: "application/json",
          body: JSON.stringify({
            error: "mcp_result_too_large",
            message: "The MCP server's response exceeded t3flare's fixed 1024 KiB limit (MCP_RESULT_KIB).",
          }),
        };
      },
      () => ({ authorization: "Bearer tok", providerSessionId: "s1", instructions: "" }),
    );
    const tooLarge = await limitClient.callTool({ name: "linear", kind: "gateway" }, "big-dump", {});
    expect(tooLarge).toEqual({
      kind: "result",
      text: "linear: The MCP server's response exceeded t3flare's fixed 1024 KiB limit (MCP_RESULT_KIB).",
      isError: true,
    });
  });
});
