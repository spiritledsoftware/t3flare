// @effect-diagnostics effectFnOpportunity:off
// t3's own MCP server and MCP gateway servers for CLI agents (SPI-1039, ADR-0016, ADR-0024, ADR-0028):
// - Rewrites t3's in-isolate endpoint (`http://127.0.0.1/mcp`) to t3's public `/mcp`, and rewrites any gateway-routed
//   server (`http://127.0.0.1/mcp/up/<name>`) to `https://<host>/mcp/up/<name>`, keeping only t3's per-thread bearer.
// - Reserves `settings`, `t3`, and `t3-code` unconditionally, plus every enabled t3flare relay server, so gateway
//   entries can never shadow built-in or relayed servers in any agent (Codex, ACP, Antigravity, Pi CLI, Pi Durable).
// - Drops stdio MCP servers (refused in Cloud Environments, ADR-0024) and any un-routed HTTP server that carries
//   headers, an OAuth client secret, or a non-HTTPS / credentialed URL so third-party secrets never enter a Container
//   (ADR-0016). Headerless public/un-signed-in HTTPS servers pass through so OAuth sign-in notices still trigger.
import type { ResolvedMcpServer } from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type { McpProviderSessionTools } from "@t3tools/provider-core/server/mcpSession";
import * as Effect from "effect/Effect";
import { agentTools } from "t3/src/mcp/resolveAgentTools.ts";

import { isHttpsWithoutCredentials } from "../../t3/mcpGateway.ts";

/** Built-in MCP server names that Settings → Tools entries may never shadow, even when disabled. */
export const RESERVED_MCP_SERVER_NAMES: ReadonlySet<string> = new Set(["settings", "t3", "t3-code"]);

/**
 * Rewrites verified gateway URLs to the public host and drops any server that is reserved, shadows an enabled relay
 * server, or would leak third-party secrets / stdio commands into a Container.
 */
export const cliSafeMcpTools = (
  tools: McpProviderSessionTools,
  internalEndpoint: string,
  publicEndpoint: string,
  authorizationHeader: string,
  relayServers: ReadonlyArray<string> = [],
): McpProviderSessionTools => {
  const internalGatewayPrefix = `${internalEndpoint}/up/`;
  const publicGatewayPrefix = `${publicEndpoint}/up/`;
  const excluded = new Set([...RESERVED_MCP_SERVER_NAMES, ...relayServers]);
  const servers: Array<ResolvedMcpServer> = [];
  for (const server of tools.servers) {
    if (excluded.has(server.name)) continue;
    if (server.transport.type !== "http") continue;
    const isVerifiedGatewayRoute =
      server.transport.url === `${internalGatewayPrefix}${server.name}` &&
      server.transport.oauth === undefined &&
      server.transport.headers.length === 1 &&
      server.transport.headers[0]!.name === "Authorization" &&
      server.transport.headers[0]!.value === authorizationHeader;
    if (isVerifiedGatewayRoute) {
      servers.push({
        name: server.name,
        transport: {
          type: "http",
          url: `${publicGatewayPrefix}${server.name}`,
          headers: [{ name: "Authorization", value: authorizationHeader, sensitive: true }],
        },
      });
      continue;
    }
    if (
      !isHttpsWithoutCredentials(server.transport.url) ||
      server.transport.headers.length > 0 ||
      server.transport.oauth?.clientSecret !== undefined
    ) {
      continue;
    }
    servers.push(server);
  }
  return agentTools(servers, tools.disabledSkills);
};

/** t3's MCP sessions as a CLI adapter reads them: public `/mcp` + `/mcp/up/*` endpoints, no Container secret leaks. */
export const t3McpForCli = (
  real: McpProviderSessions.McpProviderSessions["Service"],
  publicUrl: () => string,
  relayServers: () => ReadonlyArray<string> = () => [],
): McpProviderSessions.McpProviderSessions["Service"] =>
  McpProviderSessions.McpProviderSessions.of({
    ...real,
    read: (threadId) =>
      real.read(threadId).pipe(
        Effect.map((config) => {
          if (config === undefined) return undefined;
          const endpoint = publicUrl();
          return {
            ...config,
            endpoint,
            ...(config.tools === undefined
              ? {}
              : {
                  tools: cliSafeMcpTools(
                    config.tools,
                    config.endpoint,
                    endpoint,
                    config.authorizationHeader,
                    relayServers(),
                  ),
                }),
          };
        }),
      ),
  });
