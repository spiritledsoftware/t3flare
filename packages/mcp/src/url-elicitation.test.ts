/**
 * Legacy URL-mode elicitation & -32042 state-machine/security boundaries: ignoring spoofed standalone-stream
 * completions, exact resend after -32042, declining without resend, and cross-op ResendState/ResumeState rejection.
 */
// @effect-diagnostics asyncFunction:off preferEffectArray:off
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { describe, expect, it } from "vitest";
import { AGENT, completed, run, TARGET, testDeps } from "./core.fixture.ts";
import { type FakeServer, fetchTo, GATED_TOOL, legacyStatefulServer, VISIT_TOOL } from "./fakes.fixture.ts";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { connect, type McpConnection, type McpDeps } from "./index.ts";
import { type McpCallContext, type McpError, type McpInputAnswer, type McpInputRequest, ServerError } from "./types.ts";

const ASKING: McpCallContext = { ...AGENT, answers: { elicitation: true, inputWaitMs: 600_000 } };
const DEFERRING: McpCallContext = { ...ASKING, answers: { ...ASKING.answers, defer: true } };
const KEEPING: McpCallContext = { ...DEFERRING, answers: { ...DEFERRING.answers, pages: true } };
const ASKS = { elicitation: { form: {}, url: {} } };
const ACCEPT: McpInputAnswer = { kind: "answered", result: { action: "accept" } };
const DEFER: McpInputAnswer = { kind: "defer" };
const PAGE = { url: "https://example.com/authorize", message: "Authorize the app" };

const asking = (
  server: FakeServer,
  answer: (request: McpInputRequest) => Effect.Effect<McpInputAnswer>,
  more: Partial<McpDeps> = {},
): McpDeps => ({
  ...testDeps(fetchTo(server)),
  capabilities: () => ASKS,
  onInput: answer,
  ...more,
});

const gated = <A>(
  server: FakeServer,
  answer: (request: McpInputRequest) => Effect.Effect<McpInputAnswer>,
  use: (connection: McpConnection) => Effect.Effect<A, McpError>,
  deps: Partial<McpDeps> = {},
) =>
  run(
    Effect.gen(function* () {
      const connection = yield* connect(TARGET, asking(server, answer, deps));
      return yield* use(connection).pipe(Effect.result);
    }),
  );

const failureOf = <A>(result: Result.Result<A, McpError>) => (Result.isFailure(result) ? result.failure : undefined);
const textsOf = (value: CallToolResult) => value.content.map((block) => (block.type === "text" ? block.text : ""));

describe("URL elicitation & -32042 boundaries", () => {
  it("ignores a spoofed completion on the server's standalone stream", async () => {
    const server = legacyStatefulServer({ moreTools: [VISIT_TOOL] });
    const ended: Array<string> = [];
    const finished: Array<string> = [];

    await run(
      Effect.gen(function* () {
        const connection = yield* connect(
          { ...TARGET, timeoutMs: 5000 },
          asking(server, () => Effect.succeed(ACCEPT), {
            onInputEnded: (key) => ended.push(key),
            onInputComplete: (key) => finished.push(key),
          }),
        );
        return yield* connection
          .callTool(
            { tool: VISIT_TOOL, arguments: { ...PAGE, completeAfterMs: 20, completeOnStandalone: true, holdMs: 400 } },
            { ...ASKING, answers: { elicitation: true, inputWaitMs: 250 } },
          )
          .pipe(Effect.result);
      }),
    );

    expect(finished).toEqual([]);
    expect(ended).toHaveLength(1);
  });

  it("handles -32042 pages_required -> exact resend, fails without resend on decline or missing capability", async () => {
    const gate = { times: 1, calls: 0, pages: 2 };
    const server = legacyStatefulServer({ moreTools: [GATED_TOOL], gate });
    const kept = await gated(
      server,
      () => Effect.succeed(DEFER),
      (c) => c.callTool({ tool: GATED_TOOL, arguments: { n: 1 } }, KEEPING),
    );
    const state = Result.isSuccess(kept) && kept.success.kind === "pages_required" ? kept.success : undefined;
    expect(state?.requests.map((r) => r.key)).toEqual(["page-1", "page-2"]);

    const again = await gated(
      server,
      () => Effect.succeed(DEFER),
      (c) =>
        c.resend(
          state?.resend ?? null,
          { "page-1": { action: "accept" }, "page-2": { action: "accept" } },
          GATED_TOOL,
          KEEPING,
        ),
    );
    expect(Result.isSuccess(again) ? textsOf(completed(again.success).value) : []).toEqual(["opened"]);
    const sent = server.received.filter((received) => received.rpc?.method === "tools/call");
    expect(sent).toHaveLength(2);
    expect(sent[1]?.rpc?.params).toEqual(sent[0]?.rpc?.params);

    const declinedGate = { times: 1, calls: 0, pages: 2 };
    const declinedServer = legacyStatefulServer({ moreTools: [GATED_TOOL], gate: declinedGate });
    const declined = await gated(
      declinedServer,
      () => Effect.succeed(DEFER),
      (c) =>
        Effect.gen(function* () {
          const first = yield* c.callTool({ tool: GATED_TOOL }, KEEPING);
          return yield* c.resend(
            first.kind === "pages_required" ? (first.resend ?? null) : null,
            { "page-1": { action: "accept" }, "page-2": { action: "decline" } },
            GATED_TOOL,
            KEEPING,
          );
        }),
    );
    expect(failureOf(declined)).toEqual(ServerError.make({ message: "Authorization needed", code: -32042 }));
    expect(declinedGate.calls).toBe(1);

    let asked = 0;
    const withoutPages = await gated(
      legacyStatefulServer({ moreTools: [GATED_TOOL], gate: { times: 1, calls: 0 } }),
      () => {
        asked += 1;
        return Effect.succeed(DEFER);
      },
      (c) => c.callTool({ tool: GATED_TOOL }, DEFERRING),
    );
    expect(failureOf(withoutPages)).toEqual(ServerError.make({ message: "Authorization needed", code: -32042 }));
    expect(asked).toBe(0);
  });

  it("rejects ResendState in resume() and ResumeState in resend() without sending", async () => {
    const server = legacyStatefulServer({ moreTools: [GATED_TOOL], gate: { times: 1, calls: 0 } });
    const outcome = await gated(
      server,
      () => Effect.succeed(DEFER),
      (c) =>
        Effect.gen(function* () {
          const first = yield* c.callTool({ tool: GATED_TOOL }, KEEPING);
          const answers = { "page-1": { action: "accept" as const } };
          return {
            resumed: yield* Effect.result(
              c.resume(first.kind === "pages_required" ? (first.resend ?? null) : null, answers, GATED_TOOL, KEEPING),
            ),
            resent: yield* Effect.result(
              c.resend(
                {
                  v: 1,
                  method: "tools/call",
                  name: "gated",
                  arguments: {},
                  answered: {},
                  deferred: ["page-1"],
                  round: 1,
                },
                answers,
                GATED_TOOL,
                KEEPING,
              ),
            ),
          };
        }),
    );
    expect(Result.isSuccess(outcome) && failureOf(outcome.success.resumed)?._tag).toBe("Unsupported");
    expect(Result.isSuccess(outcome) && failureOf(outcome.success.resent)?._tag).toBe("Unsupported");
    expect(server.received.filter((r) => r.rpc?.method === "tools/call")).toHaveLength(1);
  });
});
