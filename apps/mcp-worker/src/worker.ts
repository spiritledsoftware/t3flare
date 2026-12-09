// The MCP Worker, `t3flare-mcp-<stage>` (ADR-0028): runs every outbound HTTP request for stock t3's MCP gateway
// (`/mcp/up/*`), `McpClientOAuth`, and `McpServerIcons` in a bindings-free isolate with `global_fetch_strictly_public`
// (`compatibility.ts`), so server-supplied URLs reach only the public Internet through every front door.
export { McpGatewayFetch } from "./gateway.ts";

/** Reached over RPC only. */
export default {
  fetch: () => new Response("Not found", { status: 404 }),
};
