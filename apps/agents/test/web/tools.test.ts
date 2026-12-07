// Security & storage-bound invariants for web_fetch and web_search: SSRF DNS/redirect blocking, 5 MiB body cap,
// Session DO row size bound on JSON escapes, and API key redaction in web_search error output.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { MAX_TOOL_OUTPUT_KIB } from "@t3flare/harness-registry";
import { SESSION_ROW_BYTES, SESSION_ROW_ENVELOPE_BYTES } from "@t3flare/session-protocol";
import { describe, expect, it } from "vitest";

import { webFetchTool } from "../../src/extensions/web/fetch.ts";
import type { WebRequest, WebTransport } from "../../src/extensions/web/net.ts";
import { webSearchTool } from "../../src/extensions/web/search.ts";

const PUBLIC = "93.184.215.14";

const network = (pages: (request: WebRequest) => Response, dns: Record<string, string> = {}) => {
  const sent: Array<WebRequest> = [];
  const transport: WebTransport = (request) => {
    const url = new URL(request.url);
    if (url.hostname === "cloudflare-dns.com") {
      const name = url.searchParams.get("name") ?? "";
      const type = url.searchParams.get("type");
      const address = dns[name] ?? PUBLIC;
      const v6 = address.includes(":");
      const answer = (type === "AAAA") === v6 ? [{ type: v6 ? 28 : 1, data: address }] : [];
      return Promise.resolve(Response.json({ Status: 0, Answer: answer }));
    }
    sent.push(request);
    return Promise.resolve(pages(request));
  };
  return { transport, sent };
};

const run = async (tool: ToolRegistration, args: Record<string, unknown>) => {
  try {
    return { ok: true as const, result: await tool.execute(args as never, {} as never, BACKGROUND_CONTEXT) };
  } catch (error) {
    return { ok: false as const, error: (error as Error).message };
  }
};

const textOf = (outcome: Awaited<ReturnType<typeof run>>) =>
  outcome.ok
    ? (outcome.result.output ?? []).map((block) => ("text" in block ? block.text : "")).join("")
    : outcome.error;

describe("web_fetch security & bounds", () => {
  it("blocks loopback, private DNS resolution, and redirects to cloud metadata", async () => {
    const { transport, sent } = network(
      (request) =>
        request.url.startsWith("https://public.example")
          ? new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest" } })
          : new Response("no"),
      { "inside.example": "10.0.0.5" },
    );
    const tool = webFetchTool(transport);
    expect(textOf(await run(tool, { url: "http://127.0.0.1/" }))).toMatch(/blocked: loopback/);
    expect(textOf(await run(tool, { url: "https://inside.example/" }))).toMatch(
      /blocked: host resolves to a private address/,
    );
    expect(textOf(await run(tool, { url: "https://public.example/" }))).toMatch(
      /redirect blocked: cloud metadata address/,
    );
    expect(sent.map((request) => request.url)).toEqual(["https://public.example/"]);
  });

  it("enforces the 5 MiB body limit and keeps all-escape pages within one DO SQLite Session row", async () => {
    const big = network(
      () => new Response("x".repeat(5 * 1024 * 1024 + 1), { headers: { "content-type": "text/html" } }),
    );
    expect(textOf(await run(webFetchTool(big.transport), { url: "https://example.com/" }))).toMatch(/5 MiB/);

    const output = { maxBytes: MAX_TOOL_OUTPUT_KIB * 1024, maxLines: 100_000 };
    const { transport } = network(
      () => new Response("\u0001".repeat(4 * 1024 * 1024), { headers: { "content-type": "text/plain" } }),
    );
    const outcome = await run(webFetchTool(transport, output), { url: "https://example.com/" });
    if (!outcome.ok) throw new Error(outcome.error);
    const bytes = new TextEncoder().encode(
      JSON.stringify({
        output: outcome.result.output,
        details: outcome.result.details,
        structuredOutput: outcome.result.structuredOutput,
      }),
    ).length;
    expect(bytes).toBeLessThan(SESSION_ROW_BYTES - SESSION_ROW_ENVELOPE_BYTES);
  });
});

describe("web_search security", () => {
  it("redacts the endpoint API key from upstream error messages", async () => {
    const endpoint = {
      resolve: async () => ({
        baseUrl: "https://llm.example/",
        headers: {},
        apiKey: "sk-secret-key",
        slug: "comm/claude-haiku-5-5",
        modelId: "claude-haiku-5-5",
      }),
    };
    const refused = network(() =>
      Response.json(
        { type: "error", error: { type: "permission_error", message: "key sk-secret-key has no models" } },
        { status: 403 },
      ),
    );
    expect(textOf(await run(webSearchTool(refused.transport, endpoint), { query: "q" }))).toBe(
      "Unable to search the web for q: HTTP 403 Forbidden: key [REDACTED] has no models",
    );
  });
});
