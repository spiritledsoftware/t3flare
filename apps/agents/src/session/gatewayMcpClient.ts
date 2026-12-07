// Durable Session client for stock t3code MCP gateway servers (`/mcp/up/<name>` and headerless public HTTPS servers)
// reached through `EnvironmentDO.mcp` over Workers RPC (ADR-0028). Reuses the same lightweight Streamable HTTP
// JSON-RPC protocol as `t3McpClient.ts` so the MCP SDK never enters the agents Worker.
// @effect-diagnostics globalConsole:off globalDate:off
import { classOf, toolNamesOf } from "@t3flare/harness-registry/mcp";
import type {
  McpRpcAnswer,
  McpRpcRequest,
  McpRpcTarget,
  T3McpCredential,
  T3McpGatewayServer,
} from "@t3flare/session-protocol";

import type { McpCallAnswer, McpView } from "../extensions/mcp.ts";
import { MCP_PROTOCOL_VERSION, messageOf } from "./t3McpClient.ts";

/**
 * Guards `tools/list` pagination against an upstream MCP server that cycles or never clears `nextCursor` (ADR-0049:
 * named generous constant for t3flare's own machinery; surfaces itself in the server's instructions if hit).
 */
export const MAX_LIST_PAGES = 100;

interface GatewayToolDef {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: Readonly<Record<string, unknown>>;
  readonly annotations?: { readonly readOnlyHint?: boolean };
}

interface GatewayListResult {
  readonly tools?: ReadonlyArray<GatewayToolDef>;
  readonly nextCursor?: string;
}

interface GatewayInitResult {
  readonly instructions?: string;
}

const sha256Hex = async (text: string): Promise<string> => {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
};

const targetOf = (server: T3McpGatewayServer): McpRpcTarget =>
  server.kind === "gateway" ? { kind: "gateway", server: server.name } : { kind: "public", url: server.url };

const errorMessageOf = (body: string): string | undefined => {
  try {
    const parsed = JSON.parse(body) as { readonly message?: unknown; readonly error?: { readonly message?: unknown } };
    if (typeof parsed.message === "string" && parsed.message.trim() !== "") return parsed.message.trim();
    if (typeof parsed.error?.message === "string" && parsed.error.message.trim() !== "") {
      return parsed.error.message.trim();
    }
    return undefined;
  } catch {
    return undefined;
  }
};

export const gatewayServersVersion = async (servers: ReadonlyArray<McpView["servers"][number]>): Promise<string> =>
  sha256Hex(
    JSON.stringify(
      servers.map((server) => ({
        name: server.name,
        state: server.state,
        instructions: server.instructions,
        tools: server.tools.map((tool) => [tool.name, tool.hash, tool.class]),
      })),
    ),
  );

export class GatewayMcpClient {
  readonly #post: (input: McpRpcRequest) => Promise<McpRpcAnswer>;
  readonly #credential: () => T3McpCredential | undefined;
  /** MCP session state by `(serverName, scopeKey)` in memory only. */
  readonly #sessions = new Map<string, { readonly sessionId?: string; readonly instructions?: string }>();
  #id = 1;

  constructor(post: (input: McpRpcRequest) => Promise<McpRpcAnswer>, credential: () => T3McpCredential | undefined) {
    this.#post = post;
    this.#credential = credential;
  }

  #sessionKey(server: T3McpGatewayServer, authorization: string): string {
    return `${server.name}\0${server.kind === "public" ? server.url : authorization}`;
  }

  async #initialize(
    server: T3McpGatewayServer,
    target: McpRpcTarget,
    authorization: string,
  ): Promise<{ readonly answer: McpRpcAnswer; readonly instructions?: string }> {
    const answer = await this.#post({
      target,
      authorization,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 0,
        method: "initialize",
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "t3flare-session", version: "1" },
        },
      }),
    });
    const parsed = messageOf(answer) as { readonly result?: GatewayInitResult } | undefined;
    const instructions =
      typeof parsed?.result?.instructions === "string" && parsed.result.instructions.trim() !== ""
        ? parsed.result.instructions.trim()
        : undefined;
    if (answer.status === 200) {
      const key = this.#sessionKey(server, authorization);
      this.#sessions.set(key, {
        ...(answer.sessionId === undefined ? {} : { sessionId: answer.sessionId }),
        ...(instructions === undefined ? {} : { instructions }),
      });
      if (answer.sessionId !== undefined) {
        await this.#post({
          target,
          authorization,
          sessionId: answer.sessionId,
          protocolVersion: MCP_PROTOCOL_VERSION,
          body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        }).catch(() => undefined);
      }
    }
    return { answer, ...(instructions === undefined ? {} : { instructions }) };
  }

  async #request(
    server: T3McpGatewayServer,
    method: string,
    params: unknown,
  ): Promise<{ readonly answer: McpRpcAnswer; readonly instructions?: string } | undefined> {
    const target = targetOf(server);
    const credential = this.#credential();
    if (server.kind === "gateway" && credential === undefined) return undefined;
    const authorization = credential?.authorization ?? "";
    const key = this.#sessionKey(server, authorization);

    const send = async (): Promise<{ readonly answer: McpRpcAnswer; readonly instructions?: string }> => {
      let state = this.#sessions.get(key);
      if (state === undefined) {
        const init = await this.#initialize(server, target, authorization);
        if (init.answer.status !== 200) return init;
        state = this.#sessions.get(key);
      }
      const answer = await this.#post({
        target,
        authorization,
        protocolVersion: MCP_PROTOCOL_VERSION,
        ...(state?.sessionId === undefined ? {} : { sessionId: state.sessionId }),
        body: JSON.stringify({ jsonrpc: "2.0", id: this.#id++, method, params }),
      });
      return { answer, ...(state?.instructions === undefined ? {} : { instructions: state.instructions }) };
    };

    let result = await send();
    if (result.answer.status === 404) {
      this.#sessions.delete(key);
      result = await send();
    }
    return result;
  }

  /** Lists tools for one gateway/public server as an `McpView` server entry, or undefined when listing failed. */
  async listServer(server: T3McpGatewayServer): Promise<McpView["servers"][number] | undefined> {
    const rawTools: Array<GatewayToolDef> = [];
    let cursor: string | undefined;
    let instructions: string | undefined;
    let truncatedByPageLimit = false;
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const response = await this.#request(server, "tools/list", cursor === undefined ? {} : { cursor });
      if (response === undefined || response.answer.status !== 200) return undefined;
      if (instructions === undefined) instructions = response.instructions;
      const parsed = messageOf(response.answer) as
        | { readonly result?: GatewayListResult; readonly error?: { readonly message: string } }
        | undefined;
      if (parsed?.error !== undefined || !Array.isArray(parsed?.result?.tools)) return undefined;
      rawTools.push(...parsed.result.tools);
      const next = parsed.result.nextCursor;
      if (typeof next !== "string" || next === "") break;
      if (page === MAX_LIST_PAGES - 1) {
        truncatedByPageLimit = true;
        break;
      }
      cursor = next;
    }
    if (truncatedByPageLimit) {
      const limitNote = `Tool listing stopped after t3flare's fixed MAX_LIST_PAGES limit (${MAX_LIST_PAGES} pages); later pages were omitted.`;
      instructions = instructions === undefined ? limitNote : `${instructions}\n\n${limitNote}`;
    }

    const { names } = toolNamesOf(
      server.name,
      rawTools.map((tool) => tool.name),
    );
    const tools: Array<McpView["servers"][number]["tools"][number]> = [];
    for (const tool of rawTools) {
      const qualified = names[tool.name];
      if (qualified === undefined) continue;
      const description = tool.description ?? "";
      const inputSchema = tool.inputSchema ?? { type: "object", properties: {} };
      const toolClass = classOf(tool, undefined);
      const hash = await sha256Hex(JSON.stringify({ name: tool.name, description, inputSchema }));
      tools.push({
        name: qualified,
        upstream: tool.name,
        description,
        inputSchema,
        hash,
        class: toolClass,
        hinted: toolClass,
        exposure: "deferred",
      });
    }
    return {
      name: server.name,
      kind: "gateway",
      state: "available",
      listedAt: Date.now(),
      exposure: "deferred",
      tools,
      ...(instructions === undefined ? {} : { instructions }),
    };
  }

  async callTool(
    server: T3McpGatewayServer,
    tool: string,
    args: Readonly<Record<string, unknown>>,
  ): Promise<McpCallAnswer> {
    const response = await this.#request(server, "tools/call", { name: tool, arguments: args }).catch(
      (error: unknown) => {
        console.warn(
          JSON.stringify({ t3flare: "gateway-mcp-call-failed", server: server.name, tool, error: String(error) }),
        );
        return undefined;
      },
    );
    if (response === undefined) {
      return {
        kind: "unavailable",
        message: `MCP server "${server.name}" is unavailable right now.`,
        mayHaveRun: false,
      };
    }
    const { answer } = response;
    if (answer.status === 401) {
      return {
        kind: "unavailable",
        message: `Sign in to ${server.name} in Settings → Tools, then try again.`,
        mayHaveRun: false,
      };
    }
    if (answer.status === 404) {
      return {
        kind: "unavailable",
        message: `MCP server "${server.name}" is not routed for this thread; start a new turn to refresh it.`,
        mayHaveRun: false,
      };
    }
    if (answer.status !== 200) {
      const detail = errorMessageOf(answer.body);
      return {
        kind: "result",
        text: detail === undefined ? `${server.name} answered HTTP ${answer.status}.` : `${server.name}: ${detail}`,
        isError: true,
      };
    }
    const message = messageOf(answer);
    if (message?.error !== undefined) return { kind: "result", text: message.error.message, isError: true };
    const content = message?.result?.content ?? [];
    const textParts = content.flatMap((part) => (typeof part.text === "string" ? [part.text] : []));
    const text =
      textParts.length > 0
        ? textParts.join("")
        : message?.result?.structuredContent !== undefined
          ? JSON.stringify(message.result.structuredContent)
          : "";
    return { kind: "result", text, isError: message?.result?.isError === true };
  }
}
