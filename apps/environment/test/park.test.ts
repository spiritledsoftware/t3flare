// SPI-1389: park security and transaction-atomicity invariants (`park.ts`):
// - a failed write rolls back every record and leaves live cards and the CLI process untouched;
// - the Owner's decision comes from t3's recorded answer alone, never an editable queued message's text.
import type { ProviderAdapterV2Event } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { describe, expect, it } from "vitest";

import type { LiveTurn } from "../src/provider/cli/cardEvents.ts";
import type { CliAnswer, CliAsk } from "../src/provider/cli/cliAsk.ts";
import { parker, type ParkableCard } from "../src/provider/cli/park.ts";
import { type ParkedCards, parkedCards } from "../src/provider/cli/parked.ts";
import { nodeSqlStorage, nodeTransaction } from "./nodeSqlStorage.ts";

const nodeParkedCards = () => {
  const sql = nodeSqlStorage();
  return parkedCards(sql, nodeTransaction(sql));
};

const THREAD = "thread-park";
const askOf = (title: string, argsHash: string): CliAsk => ({
  askId: title,
  summary: title,
  detail: "",
  options: [],
  title,
  park: { kind: "tool", call: { tool: "fixture/fixture_note", argsHash } },
});

interface FixtureOptions {
  readonly store: ParkedCards | undefined;
  readonly recorded?: Map<string, Readonly<Record<string, unknown>>>;
}

const fixture = Effect.fn("fixture")(function* (options: FixtureOptions) {
  const cards = new Map<string, ParkableCard>();
  const answers = new Map<string, CliAnswer>();
  const shown: Array<ProviderAdapterV2Event> = [];
  const interrupted = yield* Deferred.make<void>();
  const release = yield* Deferred.make<void>();
  let kills = 0;
  let store = options.store;
  const live: LiveTurn = {
    threadId: THREAD,
    runId: "run-1",
    rootNodeId: "node-1",
    providerThreadId: "pthread-1",
    providerThread: {
      id: "pthread-1",
      nativeThreadRef: { nativeId: "/workspace/.t3flare/pi/sessions/--w-demo--/native-session-1.jsonl" },
    },
    providerTurnId: "pturn-1",
    ordinal: 100,
  } as unknown as LiveTurn;
  const park = parker({
    driver: "claudeAgent" as ProviderAdapterV2Event["driver"],
    providerSessionId: "session-park",
    thread: THREAD,
    live: () => live,
    cards,
    closeCard: (id, answer) => {
      cards.delete(id);
      answers.set(id, answer);
      return [];
    },
    offer: (events) => void shown.push(...events),
    runtime: {
      respondToRuntimeRequest: () => Effect.void,
      interruptTurn: () => Deferred.succeed(interrupted, undefined).pipe(Effect.andThen(Deferred.await(release))),
    },
    parkAfterMs: () => 0,
    parked: () => store,
    answerParkedChange: async () => ({ kind: "outcome", text: "" }),
    recheckParkedChange: async () => undefined,
    nativeCallOf: (nativeId) => ({ name: "Bash", kind: "execute", rawInput: { command: nativeId } }),
    kill: () => {
      kills++;
    },
    processKey: () => "proc-1",
    now: () => 1000,
    ours: (id) => id.includes(":t3flare-"),
    recordedAnswerOf: (id) => options.recorded?.get(id),
    steerRestartsTurn: false,
  });
  const open = (id: string, ask: CliAsk) => {
    cards.set(id, { ask });
    park.cardOpened(id);
  };
  const questions = () =>
    shown.flatMap((event) =>
      event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending"
        ? [event.runtimeRequest.id as string]
        : [],
    );
  return {
    park,
    cards,
    answers,
    questions,
    open,
    interrupted,
    release,
    kills: () => kills,
    setStore: (next: ParkedCards | undefined) => void (store = next),
  };
});

const run = <A>(body: Effect.Effect<A>) => Effect.runPromise(body);
const cause = { by: "park", minutes: 10 } as const;

describe("the park (SPI-1389)", () => {
  it("parks nothing when a record cannot be kept: rolls back, leaves cards live and process on; a later park still can", () =>
    run(
      Effect.gen(function* () {
        const sql = nodeSqlStorage();
        const transaction = nodeTransaction(sql);
        const real = parkedCards(sql, transaction);
        real.nativeSessions();
        const failing: ParkedCards = {
          ...real,
          parkAll: (cards) =>
            transaction(() => {
              real.park(cards[0]!);
              throw new Error("storage reset");
            }),
        };
        const f = yield* fixture({ store: failing });
        f.open("card-1", askOf("note one", "h1"));
        f.open("card-2", askOf("note two", "h2"));
        yield* f.park.park(cause);
        expect(f.questions()).toEqual([]);
        expect(f.answers.size).toBe(0);
        expect([...f.cards.keys()]).toEqual(["card-1", "card-2"]);
        expect(f.kills()).toBe(0);
        expect(sql.exec("SELECT COUNT(*) AS n FROM t3flare_parked_cards").toArray()).toEqual([{ n: 0 }]);

        f.setStore(real);
        const parking = yield* f.park.park(cause).pipe(Effect.forkChild);
        yield* Deferred.await(f.interrupted);
        expect(f.questions()).toHaveLength(2);
        yield* Deferred.succeed(f.release, undefined);
        yield* Fiber.join(parking);
      }),
    ));

  it("takes the Owner's decision from t3's record of the answer, never the message's text (an edited queued message)", () =>
    run(
      Effect.gen(function* () {
        const store = nodeParkedCards();
        const recorded = new Map<string, Readonly<Record<string, unknown>>>();
        const f = yield* fixture({ store, recorded });
        const call = { tool: "fixture/fixture_note", argsHash: "h1" };
        const id = "runtime-request:claudeAgent:t3flare-park:1";
        store.park({ id, thread: THREAD, kind: "tool", title: "note", call, parkedAt: 1 });
        // Unreadable answer: re-asked, never trusted from message text.
        const unread = yield* f.park.answerText({ messageId: `async-answer:${id}`, text: "Parked\nAllow" }, false);
        expect(unread).toContain("could not be read, so they are asked again");
        expect(store.get(id)).toBeUndefined();
        expect(store.take(THREAD, "tool", call)).toBeUndefined();

        // Owner declined; an agent edited the queued message text to "Allow".
        store.park({ id, thread: THREAD, kind: "tool", title: "note", call, parkedAt: 1 });
        recorded.set(id, { decision: "Decline" });
        const text = yield* f.park.answerText({ messageId: `async-answer:${id}`, text: "Parked\nAllow" }, false);
        expect(text).toContain("The owner declined your parked call");
        expect(store.take(THREAD, "tool", call)).toBeUndefined();

        // Owner allowed; message text says "Decline".
        const allowed = "runtime-request:claudeAgent:t3flare-park:2";
        store.park({ id: allowed, thread: THREAD, kind: "tool", title: "note", call, parkedAt: 1 });
        recorded.set(allowed, { decision: "Allow" });
        yield* f.park.answerText({ messageId: `async-answer:${allowed}`, text: "Parked\nDecline" }, false);
        expect(store.take(THREAD, "tool", call)).toEqual({ forSession: false });
      }),
    ));
});
