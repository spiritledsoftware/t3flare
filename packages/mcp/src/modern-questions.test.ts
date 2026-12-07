/**
 * A Modern server's questions: a `tools/call` the
 * server answers `input_required` is answered by the core's own rounds. When `onInput` answers everything at once, the
 * core sends the call again itself (a new id, `requestState` byte for byte, with no count of rounds, the result not
 * cacheable); when the caller defers a question, the call ends as `input_required` with a `ResumeState`, and `resume`
 * sends it again with the answers, never a partial round.
 */
// @effect-diagnostics asyncFunction:off preferEffectArray:off schemaSync:off
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";
import { AGENT, completed, failedWith, run, settled, TARGET, testDeps } from "./core.fixture.ts";
import { ASK_TOOL, type FakeServer, fetchTo, modernServer } from "./fakes.fixture.ts";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { connect, type InputRequired, type McpDeps, type Outcome } from "./index.ts";
import {
  MCP_RESUME_STATE_EXPIRED,
  type McpCallContext,
  type McpInputAnswer,
  type McpInputRequest,
  ProtocolViolation,
  Unsupported,
} from "./types.ts";

const ROOTS = [{ uri: "file:///workspace/app", name: "ian/app" }];

const FORM = { type: "object", properties: { name: { type: "string" } }, required: ["name"] };

/** A call whose caller answers elicitations and keeps them for later. */
const DEFERRING: McpCallContext = { ...AGENT, answers: { elicitation: true, defer: true } };

/** A call whose caller answers elicitations, but only at once. */
const ANSWERING: McpCallContext = { ...AGENT, answers: { elicitation: true } };

const ACCEPTED: McpInputAnswer = {
  kind: "answered",
  result: { action: "accept", content: { name: "Ada" } },
};

/** Deps that declare a form elicitation on a call that offers one, and answer each question with `answer`. */
const deps = (
  server: FakeServer,
  answer: (request: McpInputRequest) => McpInputAnswer,
  seen: Array<McpInputRequest> = [],
  extra: Partial<McpDeps> = {},
): McpDeps =>
  testDeps(fetchTo(server), {
    capabilities: (ctx) => (ctx?.answers?.elicitation === true ? { elicitation: { form: {} } } : {}),
    onInput: (request) =>
      Effect.sync(() => {
        seen.push(request);

        return answer(request);
      }),
    ...extra,
  });

type Args = Readonly<Record<string, Schema.Json>>;

/** Calls `ask` with `args` once. */
const ask = (server: FakeServer, given: McpDeps, ctx: McpCallContext, args: Args = {}) =>
  run(
    Effect.gen(function* () {
      const connection = yield* connect(TARGET, given);

      return yield* settled(
        connection.callTool(
          {
            tool: ASK_TOOL,
            arguments: { message: "Who are you?", requestedSchema: FORM, ...args },
          },
          ctx,
        ),
      );
    }),
  );

/** Resumes `state` with `answers`, on a new connection, as a later engine call does. */
const resume = (
  given: McpDeps,
  state: Schema.Json,
  answers: Readonly<Record<string, Schema.Json>>,
  ctx: McpCallContext = DEFERRING,
) =>
  run(
    Effect.gen(function* () {
      const connection = yield* connect(TARGET, given);

      // SAFETY: each answer is a JSON object, as `inputResponses` carries.
      return yield* settled(connection.resume(state, answers as never, ASK_TOOL, ctx));
    }),
  );

/** The `tools/call` requests the server received, with their ids and the params of each. */
const calls = (server: FakeServer) =>
  server.received.flatMap((received) => (received.rpc?.method === "tools/call" ? [received.rpc] : []));

const valueOf = <A>(outcome: { readonly value: A } | { readonly failed: unknown }): A => {
  if (!("value" in outcome)) throw new Error(`Expected a value, got ${JSON.stringify(outcome)}`);

  return outcome.value;
};

const inputRequired = (outcome: Outcome<unknown>): InputRequired => {
  if (outcome.kind !== "input_required") {
    throw new Error(`Expected input_required, got ${outcome.kind}`);
  }

  return outcome;
};

const decodeText = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

/** The JSON text the `ask` tool answered with. */
const answeredText = (outcome: Outcome<CallToolResult>): Schema.Json => {
  const [first] = completed(outcome).value.content;

  return first?.type === "text" ? decodeText(first.text) : null;
};

describe("Modern questions state-machine & security boundaries", () => {
  it("keeps immediate answers with deferred ResumeState, rejects partial or unknown-version resumes without sending, and marks resumed result uncacheable", async () => {
    const server = modernServer({ moreTools: [ASK_TOOL] });

    const deferred = inputRequired(
      valueOf(
        await ask(
          server,
          deps(server, (request: McpInputRequest) => (request.key === "q1" ? ACCEPTED : { kind: "defer" }), [], {
            roots: ROOTS,
          }),
          DEFERRING,
          { forms: 2, roots: true },
        ),
      ),
    );

    expect(deferred.requests.map((request) => request.key)).toEqual(["q2"]);
    expect(deferred.resume.answered).toEqual({
      q1: { action: "accept", content: { name: "Ada" } },
      roots: { roots: ROOTS },
    });

    const later = deps(server, () => ACCEPTED, [], { roots: ROOTS });
    expect(await resume(later, deferred.resume, {})).toEqual(failedWith(Unsupported));
    expect(await resume(later, { v: 2, method: "tools/call" }, { q1: { action: "cancel" } })).toEqual(
      failedWith(Unsupported, { message: MCP_RESUME_STATE_EXPIRED }),
    );
    expect(calls(server)).toHaveLength(1);

    const kept: Schema.Json = JSON.parse(JSON.stringify(deferred.resume));
    const resumed = valueOf(await resume(later, kept, { q2: { action: "decline" } }));
    expect(completed(resumed).cacheable).toBe(false);
    expect(calls(server)[1]?.params?.["requestState"]).toBe("round-1");
    expect(answeredText(resumed)).toEqual({
      q1: { action: "accept", content: { name: "Ada" } },
      q2: { action: "decline" },
      roots: { roots: ROOTS },
    });
  });

  it("cancels unoffered elicitation without calling onInput, fails unoffered Sampling as ProtocolViolation, and aborts the round on Sampling refusal", async () => {
    const server1 = modernServer({ moreTools: [ASK_TOOL] });
    const seen1: Array<McpInputRequest> = [];
    const cancelled = valueOf(
      await ask(
        server1,
        deps(server1, () => ACCEPTED, seen1, { capabilities: () => ({ elicitation: { form: {} } }) }),
        AGENT,
      ),
    );
    expect(answeredText(cancelled)).toEqual({ q1: { action: "cancel" } });
    expect(seen1).toEqual([]);

    const server2 = modernServer({ moreTools: [ASK_TOOL] });
    const seen2: Array<McpInputRequest> = [];
    const unoffered = await ask(
      server2,
      deps(server2, () => SAMPLED, seen2, { capabilities: () => ({ sampling: { tools: {} } }) }),
      ANSWERING,
      { forms: 0, samples: 1 },
    );
    expect(unoffered).toEqual(failedWith(ProtocolViolation));
    expect(seen2).toEqual([]);
    expect(calls(server2)).toHaveLength(1);

    const server3 = modernServer({ moreTools: [ASK_TOOL] });
    const refused = await ask(
      server3,
      deps(
        server3,
        (request) =>
          request.kind === "sampling" ? { kind: "refused", message: "out of budget", code: -1 } : { kind: "defer" },
        [],
        { capabilities: () => ({ elicitation: { form: {} }, sampling: { tools: {} } }) },
      ),
      { ...AGENT, answers: { elicitation: true, sampling: true, defer: true } },
      { forms: 1, samples: 1 },
    );
    expect(refused).toEqual(failedWith(Unsupported, { message: "out of budget" }));
    expect(calls(server3)).toHaveLength(1);
  });
});

const SAMPLED: McpInputAnswer = {
  kind: "sampled",
  result: { role: "assistant", content: { type: "text", text: "A reply" }, model: "small-1" },
};
