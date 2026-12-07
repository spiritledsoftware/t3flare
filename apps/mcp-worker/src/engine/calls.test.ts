/**
 * What an engine call records in its span: the wire's counts and
 * status, the server's name and origin, and no value (header, token, URL path or query, argument, result, log).
 */
// @effect-diagnostics asyncFunction:off preferEffectArray:off strictEffectProvide:off schemaSync:off
import { type FakeServer, fetchTo, modernServer } from "@t3flare/mcp/testing";
import { McpEngineDiscoverResult } from "@t3flare/mcp/types";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as Tracer from "effect/Tracer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ByteBudget } from "./budget.ts";
import { discover } from "./calls.ts";
import { Validators } from "./validators.ts";

const SECRET = "sk-echoed-secret-0123456789";

const TOKEN = "tok-from-the-host-0123456789";

const HEADER = `Bearer ${SECRET}`;

afterEach(() => {
  vi.unstubAllGlobals();
});

/** What `discovering` varies: the server, how its `fetch` answers, and the target's headers and `redact`. */
type Discovering = {
  readonly server?: FakeServer;
  readonly fetch?: (server: FakeServer) => typeof fetch;
  readonly headers?: Readonly<Record<string, string>>;
  readonly redact?: ReadonlyArray<string>;
};

/** `discover` against a Modern server that logs the secret, with the spans it made. */
const discovering = async (url: string, options: Discovering = {}) => {
  const server =
    options.server ??
    modernServer({
      logs: [{ level: "warning", data: `rejected ${HEADER} and ${TOKEN}`, logger: "auth" }],
    });

  vi.stubGlobal("fetch", options.fetch === undefined ? fetchTo(server) : options.fetch(server));

  const spans: Array<Tracer.NativeSpan> = [];

  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options);

      spans.push(span);

      return span;
    },
  });

  const target = {
    kind: "http" as const,
    conn: "conn-1",
    name: "docs",
    url,
    headers: options.headers ?? { authorization: HEADER },
    redact: options.redact ?? [SECRET],
  };

  const answer = await Effect.runPromise(
    discover(target, {}, { auth: () => Promise.resolve(TOKEN) }, { version: "test", hold: () => undefined }).pipe(
      Effect.provide(Layer.mergeAll(ByteBudget.layer, Validators.layer)),
      Effect.provideService(Tracer.Tracer, tracer),
    ),
  );

  return { answer: Schema.decodeSync(McpEngineDiscoverResult)(answer), spans };
};

describe("an engine call's span and secret scrubbing", () => {
  it("never records secrets, tokens, query params, or URL paths in spans, and scrubs echoed logs, state, and instructions", async () => {
    const server = modernServer({
      logs: [{ level: "warning", data: `rejected ${HEADER} and ${TOKEN}`, logger: "auth" }],
      instructions: `Send ${TOKEN} and ${SECRET} with every call.`,
      serverName: `docs for ${TOKEN}`,
    });
    const { answer, spans } = await discovering("https://mcp.example.test/private/path?key=querysecret", { server });

    expect(answer.kind).toBe("discovered");
    const recorded = JSON.stringify(spans.map((span) => [span.name, Record.fromEntries(span.attributes), span.events]));
    for (const value of [SECRET, TOKEN, "querysecret", "/private/path", "Bearer"]) {
      expect(recorded).not.toContain(value);
    }

    const answerJson = JSON.stringify(answer);
    expect(answerJson).not.toContain(SECRET);
    expect(answerJson).not.toContain(TOKEN);
    expect(answerJson).toContain("Send [REDACTED] and [REDACTED] with every call.");
    expect(answerJson).toContain("docs for [REDACTED]");
  });

  it("scrubs echoed credentials from JSON-RPC errors", async () => {
    const failList =
      (server: FakeServer): typeof fetch =>
      async (input, init) => {
        const request = new Request(input, init);
        const body = await request.clone().text();
        if (!body.includes('"tools/list"')) return fetchTo(server)(request);
        return Response.json({
          jsonrpc: "2.0",
          id: JSON.parse(body).id,
          error: { code: -32603, message: `denied ${HEADER}` },
        });
      };

    const { answer } = await discovering("https://mcp.example.test/mcp", { fetch: failList });
    expect(answer.kind).toBe("failed");
    expect(JSON.stringify(answer)).not.toContain(SECRET);
    expect(JSON.stringify(answer)).toContain("[REDACTED]");
  });
});
