// @effect-diagnostics effectFnOpportunity:off -- tests write tasks inline.
// pi-durable's Harness is Promise-based, so these tests are too.
import type { JsonValue } from "@earendil-works/chord";
import { defineExtension, type Task } from "@earendil-works/pi-durable";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { callDurable, type HarnessError } from "./Harness.ts";
import { context, openFauxHarness } from "./harness.fixture.ts";
import { effectTask } from "./task.ts";

class Greeted extends Context.Service<Greeted, string>()("@t3flare/effect-durable/task.test/Greeted") {}

const start = async <I extends JsonValue, S extends { phase: string }, R>(task: Task<I, S, R, object>, input: I) => {
  const { harness, root } = await openFauxHarness([defineExtension({ name: "greeting", tasks: [task] })], []);
  const id = await root.commit((tx) => tx.createTask(task, input, { ownership: { kind: "conversation" } }), context);
  harness.resume();
  return { harness, id };
};

describe("effectTask durability & cancellation", () => {
  it("interrupts the running phase's fiber when the task is aborted", async () => {
    const started = Promise.withResolvers<void>();
    const interrupted = Promise.withResolvers<void>();

    const waiting = effectTask<null, { phase: "wait" }, null, never, never>({
      name: "test.waiting",
      version: 1,
      initial: () => ({ phase: "wait" }),
      phases: {
        wait: () =>
          Effect.sync(() => started.resolve()).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Effect.sync(() => interrupted.resolve())),
          ),
      },
    });

    const { harness, id } = await start(Effect.runSync(waiting), null);
    await started.promise;
    await harness.abortTask(id, context);
    await interrupted.promise;
    expect((await harness.waitForTask(id, context)).state.outcome).toEqual({ status: "aborted" });
  });

  it("settles a rejected commit as faulted, not failed, though callDurable fails with HarnessError", async () => {
    const rejecting = effectTask<null, { phase: "greet" }, null, HarnessError>({
      name: "test.rejecting",
      version: 1,
      initial: () => ({ phase: "greet" }),
      phases: {
        greet: (_task, runtime) =>
          callDurable("commit", (chord) =>
            runtime.commit(() => {
              throw new Error("Commit callback threw");
            }, chord),
          ),
      },
    });

    const { harness, id } = await start(Effect.runSync(rejecting), null);
    expect((await harness.waitForTask(id, context)).state.outcome).toMatchObject({
      status: "faulted",
      error: { message: expect.stringContaining("Commit callback threw") },
    });
  });

  it("runs a custom abort Effect with its services and settles as it commits", async () => {
    const started = Promise.withResolvers<void>();

    const cleaning = effectTask<null, { phase: "wait" }, null, HarnessError, Greeted>({
      name: "test.cleaning",
      version: 1,
      initial: () => ({ phase: "wait" }),
      phases: {
        wait: () => Effect.sync(() => started.resolve()).pipe(Effect.andThen(Effect.never)),
      },
      abort: (_task, runtime) =>
        Effect.gen(function* () {
          const greeted = yield* Greeted;
          yield* callDurable("commit", (chord) =>
            runtime.commit(
              () => ({ status: "terminal", outcome: { status: "aborted", reason: `${greeted} left` } }),
              chord,
            ),
          );
        }),
    }).pipe(Effect.provideService(Greeted, "Ada"));

    const { harness, id } = await start(Effect.runSync(cleaning), null);
    await started.promise;
    await harness.abortTask(id, context);
    expect((await harness.waitForTask(id, context)).state.outcome).toEqual({ status: "aborted", reason: "Ada left" });
  });
});
