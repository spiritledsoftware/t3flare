/**
 * Sampling security boundaries: unoffered and standalone-stream sampling requests are refused `-1` without invoking
 * `onInput`, internal `x-t3flare-call` headers are stripped, and Modern calls never declare `sampling`.
 */
// @effect-diagnostics asyncFunction:off preferEffectArray:off
import * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";
import { AGENT, run, TARGET, testDeps } from "./core.fixture.ts";
import { type FakeServer, fetchTo, legacyStatefulServer, modernServer, SAMPLE_TOOL } from "./fakes.fixture.ts";
import { connect, type McpDeps } from "./index.ts";
import type { McpCallContext, McpInputAnswer, McpInputRequest } from "./types.ts";

const SAMPLING: McpCallContext = { ...AGENT, answers: { sampling: true, inputWaitMs: 720_000 } };
const DECLARES = { sampling: { tools: {} } };
const REPLY: McpInputAnswer = {
  kind: "sampled",
  result: {
    role: "assistant",
    content: { type: "text", text: "Hi there" },
    model: "claude-haiku",
    stopReason: "endTurn",
  },
};

const sampling = (
  server: FakeServer,
  answer: (request: McpInputRequest) => Effect.Effect<McpInputAnswer>,
): McpDeps => ({
  ...testDeps(fetchTo(server)),
  capabilities: () => DECLARES,
  onInput: answer,
});

const call = (deps: McpDeps, ctx: McpCallContext, args: { readonly [key: string]: Schema.Json } = {}) =>
  run(
    Effect.gen(function* () {
      const connection = yield* connect(TARGET, deps);
      return yield* connection.callTool({ tool: SAMPLE_TOOL, arguments: args }, ctx).pipe(Effect.result);
    }),
  );

describe("Sampling security boundaries", () => {
  it("refuses unoffered and standalone-stream sampling requests with -1 without calling onInput, and strips x-t3flare-call", async () => {
    const unoffered = { moreTools: [SAMPLE_TOOL], sampled: [] };
    let asked = 0;
    const server1 = legacyStatefulServer(unoffered);
    await call(
      sampling(server1, () => {
        asked += 1;
        return Effect.succeed(REPLY);
      }),
      { ...AGENT, answers: { elicitation: true, inputWaitMs: 600_000 } },
    );
    expect(asked).toBe(0);
    expect(unoffered.sampled).toEqual([{ error: expect.stringContaining("did not offer"), code: -1 }]);
    expect(server1.received.every((received) => !received.headers.has("x-t3flare-call"))).toBe(true);

    const standalone = { moreTools: [SAMPLE_TOOL], sampled: [] };
    await call(
      sampling(legacyStatefulServer(standalone), () => {
        asked += 1;
        return Effect.succeed(REPLY);
      }),
      SAMPLING,
      { standalone: true },
    );
    expect(asked).toBe(0);
    expect(standalone.sampled).toEqual([{ error: expect.stringContaining("no conversation to sample in"), code: -1 }]);
  });

  it("never declares sampling on Modern calls regardless of connection-level capabilities", async () => {
    const server = modernServer({ moreTools: [SAMPLE_TOOL], sampled: [] });
    await call(
      {
        ...testDeps(fetchTo(server)),
        capabilities: (ctx) => (ctx === undefined ? DECLARES : {}),
        onInput: () => Effect.succeed(REPLY),
      },
      SAMPLING,
    );
    const sent = server.received.flatMap((received) =>
      received.rpc === undefined || received.rpc.method === "server/discover" ? [] : [JSON.stringify(received.rpc)],
    );
    expect(sent.some((rpc) => rpc.includes("clientCapabilities"))).toBe(true);
    expect(sent.every((rpc) => !rpc.includes('"sampling"'))).toBe(true);
  });
});
