// T-open (plan §5; ADR-0035, plan D8): core Open change invariants — single-use race, expiry,
// D8 answerer authorization boundary, revision CAS conflicts, skill digest mismatch at apply,
// and cross-door caller isolation.
import { afterEach, describe, expect, it } from "vitest";

import { type ChangeCaller, type ChangeRecord, newChangeId, settingsChanges } from "../src/settings/changes.ts";
import { type AnswerDeps, answerOpenChange } from "../src/settings/openChanges.ts";
import { changesApiOf } from "../src/settings/server.ts";
import { nodeSqlStorage } from "./nodeSqlStorage.ts";
import { bodyOf, endpointOf, modern, structuredOf, SUB } from "./settingsEndpointFixture.ts";
import { CAPPED_LIMITS, flush, NOW, settingsFixture, type SettingsFixture } from "./settingsFixture.ts";
import { skillMd } from "./skillRepo.fixture.ts";

const OPEN_PER_OWNER = CAPPED_LIMITS.openPerOwner;
const OWN: ChangeCaller = { door: "own", key: "thread-1", principal: "agent", thread: "thread-1", agent: "piDurable" };
const OWNER: ChangeCaller = {
  door: "owner",
  key: "sub-1",
  principal: "owner",
  client: { name: "Claude Code", source: "clientInfo" },
};
const TOKEN: ChangeCaller = { door: "owner", key: "service-token", principal: "service-token" };
const WAIT_MS = 10 * 60_000;

const world = (cardWaitMs = WAIT_MS) => {
  let now = NOW;
  let revision = 4;
  const sql = nodeSqlStorage();
  const applied: Array<{ id: string; by: string; secret?: string }> = [];
  const deps = (): AnswerDeps => ({
    changes: settingsChanges(sql, {
      now: () => now,
      cardWaitMs: () => cardWaitMs,
      limits: () => CAPPED_LIMITS,
    }),
    now: () => now,
    revisionOf: () => revision,
    apply: async (record, input) => {
      applied.push({ id: record.id, by: input.by, ...(input.secret === undefined ? {} : { secret: input.secret }) });
      await flush(5);
      revision += 1;
      return { ok: true, revision };
    },
  });
  const open = (caller: ChangeCaller, extra: Partial<ChangeRecord> = {}): ChangeRecord => {
    const record: ChangeRecord = {
      id: newChangeId(),
      entity: "environment",
      expectedRevision: revision,
      tool: "change_environment",
      args: { expectedRevision: revision, settings: { containerBudget: 4 } },
      hash: extra.hash ?? "hash-a",
      tier: "asked",
      mode: caller.door === "own" ? "card" : "browser",
      caller,
      createdAt: now,
      expiresAt: now + cardWaitMs,
      state: "open",
      ...extra,
    };
    deps().changes.insert(record);
    return record;
  };
  return {
    deps,
    open,
    applied,
    advance: (ms: number) => (now += ms),
    revision: () => revision,
  };
};

describe("Open change atomicity, expiry, and revision CAS", () => {
  it("two answers at once: one applies, the other finds it closed (409)", async () => {
    const w = world();
    const record = w.open(OWN);
    const [first, second] = await Promise.all([
      answerOpenChange(w.deps(), record.id, { by: "card", answerer: { kind: "card" }, action: "approve" }),
      answerOpenChange(w.deps(), record.id, {
        by: "page",
        answerer: { kind: "owner", subject: "owner-sub" },
        action: "approve",
      }),
    ]);
    expect(first).toMatchObject({ ok: true, outcome: { state: "applied", revision: 5, by: "card" } });
    expect(second).toMatchObject({ ok: false, status: 409 });
    expect(w.applied).toEqual([{ id: record.id, by: "card" }]);
  });

  it("expires at 10 minutes, and an answer after expiry applies nothing", async () => {
    const w = world();
    const record = w.open(OWN);
    w.advance(WAIT_MS);
    expect(w.deps().changes.get(record.id)).toMatchObject({ state: "expired", closed: { at: NOW + WAIT_MS } });
    expect(
      await answerOpenChange(w.deps(), record.id, { by: "card", answerer: { kind: "card" }, action: "approve" }),
    ).toMatchObject({ ok: false, status: 409 });
    expect(w.applied).toEqual([]);
  });

  it("two changes open against one revision: the first accept applies, the second closes as moved", async () => {
    const w = world();
    const first = w.open(OWN);
    const second = w.open({ ...OWN, key: "thread-2", thread: "thread-2" });
    expect(
      await answerOpenChange(w.deps(), first.id, { by: "card", answerer: { kind: "card" }, action: "approve" }),
    ).toMatchObject({ ok: true, outcome: { state: "applied" } });
    expect(
      await answerOpenChange(w.deps(), second.id, { by: "card", answerer: { kind: "card" }, action: "approve" }),
    ).toMatchObject({ ok: true, outcome: { state: "moved" } });
    expect(w.applied.map((each) => each.id)).toEqual([first.id]);
  });
});

describe("D8's answerer authorization boundary", () => {
  const owner = (subject: string) => ({ kind: "owner" as const, subject });

  it("enforces caller identity, service-token isolation, and mode across card, page, client, and agent", async () => {
    const w = world();
    const browser = w.open(OWNER);
    // Card cannot answer a browser change; wrong sub and service token cannot answer an owner's change.
    expect(
      await answerOpenChange(w.deps(), browser.id, { by: "card", answerer: { kind: "card" }, action: "approve" }),
    ).toMatchObject({ ok: false, status: 403 });
    expect(
      await answerOpenChange(w.deps(), browser.id, { by: "page", answerer: owner("sub-2"), action: "approve" }),
    ).toMatchObject({ ok: false, status: 403 });
    expect(
      await answerOpenChange(w.deps(), browser.id, {
        by: "page",
        answerer: { kind: "service-token" },
        action: "approve",
      }),
    ).toMatchObject({ ok: false, status: 403 });
    expect(
      await answerOpenChange(w.deps(), browser.id, { by: "page", answerer: owner("sub-1"), action: "approve" }),
    ).toMatchObject({ ok: true });

    // Service-token change is answered by service token only; own-agent change is never answered by service token.
    const token = w.open(TOKEN, { expectedRevision: w.revision() });
    expect(
      await answerOpenChange(w.deps(), token.id, { by: "page", answerer: owner("sub-1"), action: "approve" }),
    ).toMatchObject({ ok: false, status: 403 });
    const own = w.open(OWN, { expectedRevision: w.revision() });
    expect(
      await answerOpenChange(w.deps(), own.id, { by: "page", answerer: { kind: "service-token" }, action: "approve" }),
    ).toMatchObject({ ok: false, status: 403 });

    // Native mode requires client + matching sub; model mode requires agent + matching sub.
    const native = w.open(OWNER, { mode: "native", expectedRevision: w.revision() });
    expect(
      await answerOpenChange(w.deps(), native.id, { by: "agent", answerer: owner("sub-1"), action: "approve" }),
    ).toMatchObject({ ok: false, status: 403 });
    expect(
      await answerOpenChange(w.deps(), native.id, { by: "client", answerer: owner("sub-2"), action: "approve" }),
    ).toMatchObject({ ok: false, status: 403 });
    expect(
      await answerOpenChange(w.deps(), native.id, { by: "client", answerer: owner("sub-1"), action: "approve" }),
    ).toMatchObject({ ok: true, outcome: { by: "client" } });
  });

  it("needsPage metadata never blocks inline approval with 403, while page secret approval still requires and does not persist the secret", async () => {
    const w = world();
    // Inline approval works in model, native, and card modes regardless of needsPage metadata (secret, skills, oversize).
    const secretModel = w.open(OWNER, { mode: "model", needsPage: "secret", expectedRevision: w.revision() });
    expect(
      await answerOpenChange(w.deps(), secretModel.id, { by: "agent", answerer: owner("sub-1"), action: "approve" }),
    ).toMatchObject({ ok: true, outcome: { state: "applied", by: "agent" } });

    const skillsNative = w.open(OWNER, { mode: "native", needsPage: "skills", expectedRevision: w.revision() });
    expect(
      await answerOpenChange(w.deps(), skillsNative.id, { by: "client", answerer: owner("sub-1"), action: "approve" }),
    ).toMatchObject({ ok: true, outcome: { state: "applied", by: "client" } });

    const oversizeCard = w.open(OWN, { mode: "card", needsPage: "oversize", expectedRevision: w.revision() });
    expect(
      await answerOpenChange(w.deps(), oversizeCard.id, { by: "card", answerer: { kind: "card" }, action: "approve" }),
    ).toMatchObject({ ok: true, outcome: { state: "applied", by: "card" } });

    // On the Change page itself, a secret-input change still validates a non-empty value and never persists it.
    const pageSecret = w.open(OWN, { needsPage: "secret", expectedRevision: w.revision() });
    expect(
      await answerOpenChange(w.deps(), pageSecret.id, { by: "page", answerer: owner("o"), action: "approve" }),
    ).toMatchObject({ ok: false, status: 400 });
    expect(
      await answerOpenChange(w.deps(), pageSecret.id, {
        by: "page",
        answerer: owner("o"),
        action: "approve",
        secret: "v4lue",
      }),
    ).toMatchObject({ ok: true });
    expect(w.applied.at(-1)).toEqual({ id: pageSecret.id, by: "page", secret: "v4lue" });
    expect(JSON.stringify(w.deps().changes.get(pageSecret.id))).not.toContain("v4lue");
  });
});

describe("skill digest pinning and cross-door caller isolation", () => {
  let fixture: SettingsFixture | undefined;
  afterEach(() => fixture?.dispose());

  it("refuses a skill install whose digest changed between ask and apply, keeping nothing", async () => {
    fixture = settingsFixture();
    const run = fixture;
    const commit = run.github.push("o/r", { "skills/a/SKILL.md": skillMd("a", "Do <b>a</b>."), "skills/a/x.md": "x" });
    const paused = await run.call(run.durable(), "change_skills", {
      expectedRevision: 0,
      op: "install",
      source: "o/r",
      commit,
      folders: ["skills/a"],
    });
    expect(paused).toMatchObject({ kind: "result", isError: false, structured: { status: "paused" } });
    const [record] = run.deps.changes.open();
    const item = record!.shown!.items[0]!;
    if (item.kind !== "skills") throw new Error("not a skills item");
    const tampered: ChangeRecord = {
      ...record!,
      shown: { ...record!.shown!, items: [{ ...item, skills: [{ ...item.skills[0]!, digest: "0".repeat(64) }] }] },
    };
    expect(run.deps.changes.replace(record!.id, ["open"], tampered)).toBe(true);
    const answered = await changesApiOf(run.deps).answer(record!.id, {
      answerer: { kind: "owner", subject: "owner-sub" },
      action: "approve",
    });
    expect(answered).toMatchObject({ ok: true, outcome: { state: "failed" } });
    if (answered.ok) expect(answered.outcome.error).toContain("differ from what the owner was shown");
    expect(run.skills.store.list()).toEqual([]);
    expect(run.deps.changes.get(record!.id)?.state).toBe("failed");
  });

  it("a thread whose id equals the owner's sub is another caller: its change is not the Owner client's to see, resume or count", async () => {
    fixture = settingsFixture();
    const run = fixture;
    const endpoint = endpointOf(run);
    await run.call(run.durable(SUB), "change_environment", { expectedRevision: 0, settings: { containerBudget: 4 } });
    const [own] = run.deps.changes.open();
    expect(own!.caller).toMatchObject({ door: "own", key: SUB });
    expect(
      (await structuredOf(await endpoint(modern("tools/call", { name: "get_status", arguments: {} }))))?.openChanges,
    ).toEqual([]);
    const resumed = await bodyOf(
      await endpoint(
        modern(
          "tools/call",
          { name: "resume", arguments: { requestId: own!.id, response: { action: "accept" } } },
          { query: "?elicitation_mode=model", id: 3 },
        ),
      ),
    );
    expect(resumed.result).toMatchObject({ isError: true, structuredContent: { status: "refused" } });
    await endpoint(
      modern("tools/call", {
        name: "change_environment",
        arguments: { expectedRevision: 0, settings: { containerBudget: 5 } },
      }),
    );
    await endpoint(
      modern("tools/call", {
        name: "change_environment",
        arguments: { expectedRevision: 0, settings: { containerSize: "standard-4" } },
      }),
    );
    expect(run.deps.changes.open().filter((record) => record.caller.door === "owner")).toHaveLength(OPEN_PER_OWNER);
    expect(run.deps.changes.get(own!.id)?.state).toBe("open");
  });
});
