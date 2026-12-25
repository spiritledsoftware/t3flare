// The model relay's route in `WorkspaceProxy` (SPI-1167): handle auth, header allowlisting, path-traversal refusal,
// redirect blocking, error/stream secret redaction, model-routed `/_/` safety, and handle-scope authorization.
import { describe, expect, it } from "vitest";

import { RELAY_ERROR_BODY_BYTES, sseErrors } from "../src/workspace/relayFailures.ts";
import {
  authorizeModelRelay,
  handleModelRelay,
  MAX_ROUTED_BODY_BYTES,
  type ModelRelayDeps,
  type ModelRelayGrant,
} from "../src/workspace/modelRelay.ts";

const HANDLE = "a".repeat(64);
const KEY = "sk-endpoint-secret-1";
const URL_ = "http://computer.internal/t3flare/model/openai/responses";

const granted: ModelRelayGrant = {
  kind: "granted",
  handleId: "proc-1",
  cli: "codex",
  workspace: "ws-1",
  target: {
    api: "openai-responses",
    auth: "api-key",
    baseUrl: "https://api.example.com/v1",
    headers: { "X-Org": "acme", authorization: `Bearer ${KEY}` },
  },
};

const harness = (options: { grant?: ModelRelayGrant; upstream?: (request: Request) => Promise<Response> } = {}) => {
  const asked: Array<{ handle: string | null; endpointId: string | null }> = [];
  const sent: Array<Request> = [];
  const logs: Array<Record<string, unknown>> = [];
  let now = 1_000;
  const deps: ModelRelayDeps = {
    limits: () => undefined,
    authorize: async (input) => {
      asked.push(input);
      return options.grant ?? granted;
    },
    fetch: async (request) => {
      sent.push(request);
      return options.upstream === undefined
        ? new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } })
        : options.upstream(request);
    },
    log: (event) => void logs.push(event),
    now: () => (now += 5),
    usage: () => undefined,
  };
  return { deps, asked, sent, logs };
};

const post = (body: string, headers: Record<string, string> = {}, url = URL_) =>
  new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${HANDLE}`, ...headers },
    body,
  });

describe("the model relay route", () => {
  it("swaps the handle for the endpoint credential, allowlists headers, and strips cookies/hop-by-hop response headers", async () => {
    const h = harness({
      upstream: async () =>
        new Response('{"ok":true}', {
          status: 200,
          headers: {
            "content-type": "application/json",
            "set-cookie": "session=1",
            connection: "close",
            "keep-alive": "timeout=5",
            upgrade: "h2c",
            "x-request-id": "req_1",
          },
        }),
    });
    const response = await handleModelRelay(
      post(
        '{"model":"gpt-5-mini"}',
        {
          "x-portkey-custom-host": "https://evil.example",
          "x-forwarded-host": "evil.example",
          host: "evil.example",
          forwarded: "host=evil.example",
          "user-agent": "codex_cli_rs/0.167.2",
          "openai-organization": "org-evil",
          "anthropic-version": "2023-06-01",
          "x-api-key": HANDLE,
          "x-goog-api-key": HANDLE,
          "proxy-authorization": "Basic x",
          cookie: "a=b",
          accept: "text/event-stream",
          "openai-beta": "responses=experimental",
        },
        `${URL_}?stream=true`,
      ),
      h.deps,
    );
    expect(response.status).toBe(200);
    expect([...response.headers.keys()].sort()).toEqual(["content-type", "x-request-id"]);
    const upstream = h.sent[0]!;
    expect(upstream.url).toBe("https://api.example.com/v1/responses?stream=true");
    expect(upstream.redirect).toBe("manual");
    expect([...upstream.headers.keys()].sort()).toEqual([
      "accept",
      "authorization",
      "content-type",
      "openai-beta",
      "x-org",
    ]);
    expect(upstream.headers.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(JSON.stringify([upstream.url, [...upstream.headers.entries()]])).not.toContain(HANDLE);
    expect(JSON.stringify(h.logs)).not.toContain("evil.example");
  });

  it("refuses requests without a valid handle before authorizing, and honors Workspace refusals", async () => {
    const none = harness();
    expect((await handleModelRelay(new Request(URL_, { method: "POST", body: "{}" }), none.deps)).status).toBe(401);
    expect((await handleModelRelay(post("{}", { authorization: "Bearer not-a-handle" }), none.deps)).status).toBe(401);
    expect(none.asked).toEqual([]);
    const refused = harness({
      grant: {
        kind: "refused",
        status: 401,
        message: "unknown or revoked model handle",
        handleId: null,
        workspace: "ws-1",
      },
    });
    expect((await handleModelRelay(post("{}"), refused.deps)).status).toBe(401);
    expect(refused.sent).toEqual([]);
  });

  it("refuses path traversal, smuggling encodings, and invalid endpoint paths before authorizing", async () => {
    const h = harness();
    for (const rest of [
      "/%252e%252e/admin",
      "/a%2fb",
      "/a%5cb",
      "/%ff%2f%2e%2e%2fother",
      "/%c0%ae%c0%ae/x",
      "/%2525252e%2525252e/x",
      "/..;/x",
      "/..%3f",
      "/..%23",
      "/.%00./x",
      "/%0d%0aHost:%20evil",
      "/x/100%25",
    ]) {
      expect(
        (await handleModelRelay(post("{}", {}, `http://computer.internal/t3flare/model/openai${rest}`), h.deps)).status,
        rest,
      ).toBe(400);
    }
    for (const url of [
      "http://computer.internal/t3flare/model/",
      "http://computer.internal/t3flare/model/Not_An_Id/x",
      "http://computer.internal/t3flare/model/openai/../../model-key",
    ]) {
      expect((await handleModelRelay(post("{}", {}, url), h.deps)).status, url).toBe(404);
    }
    expect(h.asked).toEqual([]);
    expect(h.sent).toEqual([]);

    // Dot segments resolved by URL parsing name another endpoint, judged by the handle's scope.
    const scoped = harness({
      grant: { kind: "refused", status: 403, message: "not for this endpoint", handleId: "proc-1", workspace: "ws-1" },
    });
    for (const rest of ["/%2e%2e/admin/x", "/../admin/x"]) {
      expect(
        (await handleModelRelay(post("{}", {}, `http://computer.internal/t3flare/model/openai${rest}`), scoped.deps))
          .status,
        rest,
      ).toBe(403);
    }
    expect(scoped.asked.map((input) => input.endpointId)).toEqual(["admin", "admin"]);
  });

  it("blocks redirects, redacts secrets from upstream/network errors, drops stale length/encoding headers, and caps >1 MiB error bodies", async () => {
    const redirect = harness({
      upstream: async () =>
        new Response(null, { status: 302, headers: { location: "https://elsewhere.example/steal" } }),
    });
    const moved = await handleModelRelay(post("{}"), redirect.deps);
    expect(moved.status).toBe(502);
    expect(moved.headers.get("location")).toBeNull();

    const down = harness({ upstream: async () => Promise.reject(new Error(`connect failed with ${KEY}`)) });
    const failed = await handleModelRelay(post("{}"), down.deps);
    expect(failed.status).toBe(502);
    expect(await failed.text()).not.toContain(KEY);
    expect(JSON.stringify(down.logs)).not.toContain(KEY);

    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJlLXZhbHVl";
    const own = "gateway-key-not-sk-shaped";
    const echo = JSON.stringify({
      error: {
        message: `bad ${own}; sk-proj-AbCdEfGhIjKlMnOpQrSt; Bearer ${jwt}; org acme-org`,
        code: "invalid_api_key",
      },
    });
    const h = harness({
      grant: {
        ...granted,
        target: { ...granted.target, headers: { "X-Org": "acme-org", authorization: `Bearer ${own}` } },
      } as ModelRelayGrant,
      upstream: async () =>
        new Response(echo, {
          status: 401,
          headers: {
            "content-type": "application/json",
            "content-encoding": "gzip",
            "content-length": String(echo.length),
          },
        }),
    });
    const res = await handleModelRelay(post("{}"), h.deps);
    expect(res.status).toBe(401);
    expect(res.headers.get("content-encoding")).toBeNull();
    expect(res.headers.get("content-length")).toBeNull();
    const text = await res.text();
    for (const secret of [own, "sk-proj-AbCdEfGhIjKlMnOpQrSt", jwt]) expect(text).not.toContain(secret);
    expect(text).toContain("acme-org");

    const over = harness({
      upstream: async () =>
        new Response(`{"error":{"message":"${"y".repeat(RELAY_ERROR_BODY_BYTES + 10)}"}}`, { status: 500 }),
    });
    const answer = await handleModelRelay(post("{}"), over.deps);
    expect(answer.status).toBe(500);
    expect(JSON.parse(await answer.text())).toMatchObject({
      error: { message: expect.stringContaining("over 1048576 bytes") },
    });
  });
});

describe("the model-routed relay URL (/_/)", () => {
  const ROUTED = "http://computer.internal/t3flare/model/_/v1/messages?beta=true";
  const routedHarness = (live = true) => {
    const h = harness();
    h.deps = {
      ...h.deps,
      authorize: async (input) => {
        h.asked.push(input);
        if (!live) return { kind: "refused", status: 401, message: "unknown", handleId: null, workspace: "ws-1" };
        return input.endpointId === null
          ? { kind: "known", handleId: "proc-1", cli: "claude", workspace: "ws-1" }
          : {
              ...granted,
              cli: "claude",
              target: {
                api: "anthropic-messages",
                auth: "api-key",
                baseUrl: `https://${input.endpointId}.example/v1`,
                headers: { "x-api-key": KEY },
              },
            };
      },
    };
    return h;
  };
  const watched = (text: string) => {
    const state = { pulled: false };
    const body = new ReadableStream<Uint8Array>(
      {
        pull: (controller) => {
          state.pulled = true;
          controller.enqueue(new TextEncoder().encode(text));
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    return {
      state,
      request: new Request(ROUTED, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": HANDLE },
        body,
        ...({ duplex: "half" } as RequestInit),
      }),
    };
  };

  it("rewrites the model slug byte-for-byte, refuses revoked handles or >cap bodies unread, and rejects ambiguous JSON", async () => {
    const h = routedHarness();
    const body =
      '{"max_tokens":9007199254740993,"model" : "comm2/claude-sonnet-4-5","messages":[{"role":"user","content":"the \\"model\\": \\"x/y\\" text é"}]}';
    const ok = await handleModelRelay(
      post(body, { "x-api-key": HANDLE, "content-length": String(new TextEncoder().encode(body).length) }, ROUTED),
      h.deps,
    );
    expect(ok.status).toBe(200);
    expect(h.sent[0]!.url).toBe("https://comm2.example/v1/v1/messages?beta=true");
    expect(await h.sent[0]!.text()).toBe(body.replace('"comm2/claude-sonnet-4-5"', '"claude-sonnet-4-5"'));
    expect(h.sent[0]!.headers.get("content-length")).toBeNull();

    // Revoked handle and declared length over cap must not pull the request stream.
    const dead = routedHarness(false);
    const w1 = watched('{"model":"comm/a"}');
    expect((await handleModelRelay(w1.request, dead.deps)).status).toBe(401);
    expect(w1.state.pulled).toBe(false);

    const capped = routedHarness();
    const w2 = watched('{"model":"comm/a"}');
    w2.request.headers.set("content-length", String(MAX_ROUTED_BODY_BYTES + 1));
    expect((await handleModelRelay(w2.request, capped.deps)).status).toBe(413);
    expect(w2.state.pulled).toBe(false);

    // Ambiguous / duplicate / escaped keys, malformed JSON, BOM, deep nesting -> 400.
    const bad = routedHarness();
    const deep = `{"a":${"[".repeat(600)}${"]".repeat(600)},"model":"comm/a"}`;
    for (const input of [
      '{"model":"comm/a","model":"comm2/b"}',
      '{"mod\\u0065l":"comm/a","model":"comm2/b"}',
      '{"model":"comm/a"} trailing',
      '\ufeff{"model":"comm/a"}',
      '{"model":"Not_An_Id/m"}',
      deep,
    ]) {
      expect((await handleModelRelay(post(input, {}, ROUTED), bad.deps)).status, input.slice(0, 30)).toBe(400);
    }
    expect(bad.sent).toEqual([]);
  });
});

describe("authorizeModelRelay", () => {
  it("enforces handle validity (401), endpoint scope (403), and destroyed Workspace (410) before fetching keys", async () => {
    const asked: Array<string> = [];
    const base = {
      workspace: "ws-1",
      destroyed: false,
      caller: (handle: string | null) =>
        handle === HANDLE ? { key: "proc-1", cli: "codex", thread: "t1", endpoints: new Set(["openai"]) } : null,
      target: async (id: string) => {
        asked.push(id);
        return {
          ok: true as const,
          api: "openai-responses" as const,
          auth: "api-key" as const,
          baseUrl: "https://api.example.com/v1",
          headers: { authorization: `Bearer ${KEY}` },
          key: KEY,
        };
      },
      remember: async () => undefined,
    };
    expect(await authorizeModelRelay({ handle: "f".repeat(64), endpointId: "openai" }, base)).toMatchObject({
      kind: "refused",
      status: 401,
    });
    expect(await authorizeModelRelay({ handle: HANDLE, endpointId: "other" }, base)).toMatchObject({
      kind: "refused",
      status: 403,
    });
    expect(
      await authorizeModelRelay({ handle: HANDLE, endpointId: "openai" }, { ...base, destroyed: true }),
    ).toMatchObject({ kind: "refused", status: 410 });
    expect(asked).toEqual([]);
  });

  it("omits dropped headers from 2xx model-relay logs while retaining them on 4xx/5xx error logs", async () => {
    const ok = harness({
      upstream: async () => new Response('{"ok":true}', { status: 200 }),
    });
    const okRes = await handleModelRelay(
      post('{"model":"gpt-5-mini"}', { "x-custom-dropped": "1", "user-agent": "codex/1.0" }),
      ok.deps,
    );
    expect(okRes.status).toBe(200);
    expect(ok.logs).toHaveLength(1);
    expect(ok.logs[0]).toMatchObject({
      t3flare: "model-relay",
      endpoint: "openai",
      status: 200,
    });
    expect(ok.logs[0]).not.toHaveProperty("dropped");

    const err = harness({
      upstream: async () => new Response('{"error":{"message":"upstream boom"}}', { status: 500 }),
    });
    const errRes = await handleModelRelay(
      post('{"model":"gpt-5-mini"}', { "x-custom-dropped": "1", "user-agent": "codex/1.0" }),
      err.deps,
    );
    expect(errRes.status).toBe(500);
    expect(err.logs).toHaveLength(1);
    expect(err.logs[0]).toMatchObject({
      t3flare: "model-relay",
      endpoint: "openai",
      status: 500,
    });
    expect(err.logs[0]?.dropped).toEqual(expect.arrayContaining(["x-custom-dropped", "user-agent"]));
  });
});

describe("sseErrors", () => {
  it("holds and redacts chunk-split SSE error events while passing normal chunks straight through", async () => {
    const reported: Array<{ readonly body: string; readonly status?: number }> = [];
    const emitted: Array<string> = [];
    const watcher = sseErrors(
      (text) => text.replaceAll(KEY, "[redacted]"),
      async (error) => void reported.push(error),
    );
    const reading = (async () => {
      const reader = watcher.readable.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        emitted.push(new TextDecoder().decode(value));
      }
    })();
    const writer = watcher.writable.getWriter();
    for (const piece of [
      'data: {"type":"message_st',
      'art"}\n\ndata: {"type":"err',
      `or","error":{"type":"overloaded_error","message":"${KEY}"}}\n\n`,
    ]) {
      await writer.write(new TextEncoder().encode(piece));
    }
    await writer.close();
    await reading;
    expect(emitted[0]).toBe('data: {"type":"message_st');
    expect(emitted.join("")).not.toContain(KEY);
    expect(emitted.join("")).toContain('"overloaded_error"');
    expect(reported).toHaveLength(1);
  });
});
