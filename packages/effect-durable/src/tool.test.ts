// @effect-diagnostics effectFnOpportunity:off -- tests write tasks inline.
// pi-durable's Harness is Promise-based, so these tests are too.
import { defineExtension, type Harness, ToolTask } from "@earendil-works/pi-durable";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";
import {
  answer,
  callTool,
  context,
  openFauxHarness,
  openRestartingHarness,
  resultText,
  until,
} from "./harness.fixture.ts";
import { callDurable } from "./Harness.ts";
import { ChordContext } from "./chord.ts";
import { defineEffectTool, reachedWait } from "./tool.ts";

describe("defineEffectTool abort & cancellation", () => {
  it("interrupts the call's fiber when its conversation is aborted", async () => {
    const started = Promise.withResolvers<void>();
    const interrupted = Promise.withResolvers<void>();

    const waitForever = defineEffectTool({
      name: "wait_forever",
      description: "Never finish",
      parameters: Schema.Struct({}),
      execute: () =>
        Effect.sync(() => started.resolve()).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Effect.sync(() => interrupted.resolve())),
        ),
    });

    const { root, lastToolResult } = await openFauxHarness(
      [defineExtension({ name: "waiting", tools: [Effect.runSync(waitForever)] })],
      [callTool("wait_forever", {}), answer("unreachable")],
    );

    await root.submit({ type: "input", content: "wait" }, context);
    await started.promise;
    await root.abort(context);
    await interrupted.promise;
    expect(await lastToolResult()).toMatchObject({ isError: true });
  });

  it("settles a call that fails while being aborted as aborted", async () => {
    const started = Promise.withResolvers<void>();

    const stubborn = defineEffectTool({
      name: "stubborn",
      description: "Fail once aborted",
      parameters: Schema.Struct({}),
      execute: () =>
        Effect.uninterruptible(
          Effect.gen(function* () {
            const { abortSignal } = yield* ChordContext;
            started.resolve();
            yield* Effect.callback<void>((resume) => {
              abortSignal?.addEventListener("abort", () => resume(Effect.void), { once: true });
            });
            return yield* Effect.fail({ message: "gave up" });
          }),
        ),
    });

    const { root, lastToolResult } = await openFauxHarness(
      [defineExtension({ name: "stubborn", tools: [Effect.runSync(stubborn)] })],
      [callTool("stubborn", {}), answer("unreachable")],
    );

    await root.submit({ type: "input", content: "go" }, context);
    await started.promise;
    await root.abort(context);

    const result = await lastToolResult();
    expect(result).toMatchObject({ isError: true });
    expect(resultText(result)).toContain("Tool stubborn was aborted");
    expect(resultText(result)).not.toContain("gave up");
  });
});

/**
 * A call (`caller`) that makes one nested call (`waiter`) and waits for it in memory, as a `codemode` call does. `seen`
 * records each attempt of either; `callerHangs` says whether the caller's attempt hangs before it makes its call, and
 * `waiterMarks` whether the waiter's marks its wait (`reachedWait`) before it waits for good.
 */
const nesting = (behaviour: {
  readonly callerHangs: (attempt: number) => boolean;
  readonly waiterMarks: (attempt: number) => boolean;
}) => {
  const seen: string[] = [];
  let callers = 0;
  let waiters = 0;

  const waiter = defineEffectTool({
    name: "waiter",
    description: "Wait for the owner",
    parameters: Schema.Struct({}),
    replay: "safe",
    execute: (_args, api) =>
      Effect.gen(function* () {
        waiters += 1;

        const attempt = waiters;

        if (behaviour.waiterMarks(attempt)) yield* reachedWait(api);
        seen.push(`waiter ${attempt}`);

        return yield* Effect.never;
      }),
  });

  const caller = defineEffectTool({
    name: "caller",
    description: "Call the waiter",
    parameters: Schema.Struct({}),
    replay: "safe",
    execute: (_args, api) =>
      Effect.gen(function* () {
        callers += 1;

        const attempt = callers;

        seen.push(`caller ${attempt}`);

        if (behaviour.callerHangs(attempt)) return yield* Effect.never;

        yield* callDurable("executeTool", (callContext) => api.executeTool("waiter", {}, callContext, { key: "c1" }));

        return {};
      }),
  });

  const extension = defineExtension({
    name: "nesting",
    tools: [Effect.runSync(caller), Effect.runSync(waiter)],
  });

  /** Wait until `attempt` was seen. */
  const reached = (attempt: string) =>
    until(
      () => seen.includes(attempt),
      () => Arr.join(seen, ", "),
    );

  return { extension, reached };
};

/** What a tool call's task input says of the call: who made it, the model (`model`) or another call (`nested`). */
const isCallInput = Schema.is(Schema.Struct({ kind: Schema.String }));

/** Each live tool call: the caller's (`model`) and the waiter's (`nested`), its restart count and its state. */
const toolCalls = async (harness: Harness) =>
  Arr.flatMap((await harness.inspect(context)).tasks, ({ record, state }) =>
    record.kind === ToolTask.definition.name
      ? [
          {
            call: isCallInput(record.input) ? record.input.kind : undefined,
            restarts: record.restarts,
            state,
          },
        ]
      : [],
  );

describe("reachedWait across restarts", () => {
  it("starts the restart count over for the call and for the call that waits on it, past the restart limit", async () => {
    const { extension, reached } = nesting({ callerHangs: () => false, waiterMarks: () => true });

    const { harness, restart } = await openRestartingHarness([extension], [callTool("caller", {}), answer("done")], {
      restartLimit: 3,
    });

    await reached("waiter 1");

    for (let attempt = 2; attempt <= 5; attempt += 1) {
      await restart();
      await reached(`waiter ${attempt}`);
    }

    expect(await toolCalls(harness())).toEqual([
      { call: "model", restarts: undefined, state: { kind: "running" } },
      { call: "nested", restarts: undefined, state: { kind: "running" } },
    ]);
  });

  it("ends a caller cut off at the restart limit, though the call it waits for marks its wait", async () => {
    // The caller is cut off twice before it makes its call, and once more after: at the third restart it has reached
    // the limit, and the waiter's mark, which starts the count over only for calls below the limit, does not save it.
    const { extension, reached } = nesting({
      callerHangs: (attempt) => attempt <= 2,
      waiterMarks: (attempt) => attempt > 1,
    });

    const { harness, restart, lastToolResult } = await openRestartingHarness(
      [extension],
      [callTool("caller", {}), answer("done")],
      { restartLimit: 3 },
    );

    await reached("caller 1");
    await restart();
    await reached("caller 2");
    await restart();
    await reached("waiter 1");
    await restart();

    // pi-durable ends the caller with an error result, aborting the waiter, and the Run goes on to its answer.
    await harness().waitForIdle(context);

    expect(await toolCalls(harness())).toEqual([]);
    expect(resultText(await lastToolResult())).toContain("Tool caller was interrupted 3 times");
  });
});
