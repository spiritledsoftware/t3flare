// The MCP Worker's `McpGatewayFetch` entrypoint (ADR-0028): runs every outbound HTTP request for t3's MCP gateway
// (`/mcp/up/*`), `McpClientOAuth`, and `McpServerIcons` inside the bindings-free, `global_fetch_strictly_public` MCP
// Worker rather than the privileged Environment DO isolate.
import { WorkerEntrypoint } from "cloudflare:workers";

import { guardedGatewayFetch } from "./gatewayFetch.ts";

/** Outbound HTTP entrypoint for t3's MCP gateway (`MCP_GATEWAY` binding on the Environment Worker). */
export class McpGatewayFetch extends WorkerEntrypoint {
  readonly #guarded = guardedGatewayFetch();

  override fetch(request: Request): Promise<Response> {
    return this.#guarded(request);
  }
}
