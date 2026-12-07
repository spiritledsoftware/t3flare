// The MCP Worker's guarded fetch for t3's MCP gateway, OAuth client, and icon lookups (ADR-0028).
// Kept separate from `gateway.ts` (`cloudflare:workers`) so unit tests exercise it in Node.
// @effect-diagnostics asyncFunction:off missingPipeableSignature:off

/**
 * Guarded fetch for t3's MCP gateway, OAuth client, and icon lookups: HTTPS only, no credentials in the URL, and
 * `redirect: "manual"` always enforced so tokens never follow redirects across origins.
 */
export const guardedGatewayFetch =
  (base: typeof fetch = fetch) =>
  async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (url.protocol !== "https:") {
      throw new Error(`MCP gateway requests go only to https URLs (not ${url.protocol})`);
    }
    if (url.username !== "" || url.password !== "") {
      throw new Error("MCP gateway URLs carry no credentials");
    }
    // Never follow redirects in the Worker: callers (`McpGatewayHttp`, `McpClientOAuth`, `McpServerIcons`) decide
    // whether a redirect is refused or checked against same-origin policy.
    return base(request, { redirect: "manual" });
  };
