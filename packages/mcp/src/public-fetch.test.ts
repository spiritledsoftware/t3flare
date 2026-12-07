// @effect-diagnostics asyncFunction:off globalFetch:off newPromise:off
import { describe, expect, it, vi } from "vitest";
import { MAX_METADATA_BYTES } from "./oauth-http.ts";
import { fetchPublic } from "./public-fetch.ts";

const URL_OF = "https://t3flare.example.com/.well-known/cloudflare-access-protected-resource/mcp";

/** A `fetch` that answers `response` and records what it was sent. */
const answering = (response: () => Response) => {
  const sent: Array<{ readonly url: string; readonly init: RequestInit | undefined }> = [];

  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: input instanceof Request ? input.url : input.toString(), init });

    return response();
  });

  return { fetch, sent };
};

describe("fetchPublic", () => {
  it("sends a GET with redirect: manual and strips Authorization/Cookie headers", async () => {
    const { fetch, sent } = answering(() => Response.json({ resource: "https://t3flare.example.com/mcp" }));

    const answer = await fetchPublic(
      {
        url: URL_OF,
        headers: {
          Accept: "application/json",
          "MCP-Protocol-Version": "2025-11-25",
          Authorization: "Bearer secret",
          Cookie: "CF_Authorization=secret",
        },
      },
      fetch,
    );

    expect(sent).toHaveLength(1);
    expect(sent[0]?.init?.method).toBe("GET");
    expect(sent[0]?.init?.redirect).toBe("manual");
    expect(sent[0]?.init?.headers).toEqual({
      accept: "application/json",
      "mcp-protocol-version": "2025-11-25",
    });
    expect(answer).toMatchObject({ status: "fetched", code: 200 });
  });

  it("refuses non-https, credentials, malformed requests, bodies over 1 MiB, and hung fetches", async () => {
    const { fetch } = answering(() => new Response("{}"));
    for (const bad of [
      { href: URL_OF },
      { url: "http://t3flare.example.com/x" },
      { url: "https://a:b@t3flare.example.com/x" },
    ]) {
      expect(await fetchPublic(bad as never, fetch)).toMatchObject({ status: "refused" });
    }
    expect(fetch).not.toHaveBeenCalled();

    const oversized = answering(() => new Response("x".repeat(MAX_METADATA_BYTES + 1)));
    expect(await fetchPublic({ url: URL_OF }, oversized.fetch)).toMatchObject({ status: "refused" });

    const hung = vi.fn(
      (_: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    );
    expect(await fetchPublic({ url: URL_OF, timeoutMs: 10 }, hung)).toMatchObject({ status: "refused" });
  });
});
