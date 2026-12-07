// Guarded fetch for t3's MCP gateway, OAuth client, and icon lookups inside the bindings-free MCP Worker (ADR-0028).
// @effect-diagnostics asyncFunction:off
import { describe, expect, it } from "vitest";

import { guardedGatewayFetch } from "../src/gatewayFetch.ts";

describe("guardedGatewayFetch", () => {
  it("allows only https URLs without credentials and forces redirect: manual", async () => {
    const seen: Array<{ url: string; method: string; auth: string | null; redirect: string | undefined }> = [];
    const fetcher = guardedGatewayFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      seen.push({
        url: request.url,
        method: request.method,
        auth: request.headers.get("authorization"),
        redirect: init?.redirect,
      });
      return new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch);

    const response = await fetcher(
      new Request("https://mcp.example/v1", {
        method: "POST",
        headers: { authorization: "Bearer secret" },
        body: "{}",
        redirect: "follow",
      }),
    );
    expect(response.status).toBe(200);
    expect(seen).toEqual([
      {
        url: "https://mcp.example/v1",
        method: "POST",
        auth: "Bearer secret",
        redirect: "manual",
      },
    ]);

    await expect(fetcher(new Request("http://127.0.0.1:8080/mcp"))).rejects.toThrow(/https/);
    await expect(fetcher(new Request("http://localhost/mcp"))).rejects.toThrow(/https/);
    await expect(fetcher(new Request("http://mcp.example/v1"))).rejects.toThrow(/https/);
    await expect(fetcher({ url: "https://user:pass@mcp.example/v1" } as Request)).rejects.toThrow(/credentials/);
    expect(seen).toHaveLength(1);
  });
});
