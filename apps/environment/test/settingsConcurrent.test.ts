// #366: non-blocking concurrent elicitations, separate skills revision counter, key-scoped silent rebase (including
// Environment variable merging), overlapping pending-change detection + cancel_change + atomic replacePending,
// out-of-band moved-key conflict resolution (stay open, applyOver, dismiss, batch approve-all), secret redaction in
// before-snapshots & conflict diffs, SQLite ALTER TABLE migration, and single-change atomic CAS preservation.
import { EMPTY_HARNESS, fitStoredVariables } from "@t3flare/harness-registry";
import { afterEach, describe, expect, it } from "vitest";

import { csrfToken } from "../src/harness/csrf.ts";
import { handleHarness } from "../src/harness/panel.ts";
import { CHANGES_API_PATH } from "../src/harness/paths.ts";
import { CHANGES_TABLE, newChangeId, settingsChanges } from "../src/settings/changes.ts";
import { answerOpenChange } from "../src/settings/openChanges.ts";
import { answerDepsOf, changesApiOf } from "../src/settings/server.ts";
import { nodeSqlStorage } from "./nodeSqlStorage.ts";
import { bodyOf, endpointOf, modern } from "./settingsEndpointFixture.ts";
import { HOST, NOW, settingsFixture, type SettingsFixture, structured, textOf } from "./settingsFixture.ts";
import { skillMd } from "./skillRepo.fixture.ts";

let fixture: SettingsFixture | undefined;
afterEach(() => {
  fixture?.dispose();
  fixture = undefined;
});

/** Uncapped harness (the production default since SPI-1386) so one thread can hold multiple concurrent open changes. */
const world = (options: Parameters<typeof settingsFixture>[0] = {}) => {
  fixture = settingsFixture({ harness: EMPTY_HARNESS, ...options });
  return fixture;
};

const panelHeaders = async (f: SettingsFixture) => ({
  "content-type": "application/json",
  origin: `https://${HOST}`,
  "sec-fetch-site": "same-origin",
  "x-t3flare-csrf": await csrfToken(f.store.csrfKey(), "owner-sub", f.now()),
});

const panelPost = async (f: SettingsFixture, path: string, body: unknown) =>
  handleHarness(
    new Request(`https://${HOST}${path}`, {
      method: "POST",
      headers: await panelHeaders(f),
      body: JSON.stringify(body),
    }),
    f.panel(),
  );

const panelGet = (f: SettingsFixture, path: string) => handleHarness(new Request(`https://${HOST}${path}`), f.panel());

describe("#366: separate skills revision counter", () => {
  it("keeps skills and environment revisions independent across MCP tools and panel APIs", async () => {
    const f = world();
    const agent = f.durable("thread-skills-rev");

    // Both start at revision 0.
    expect(structured(await f.call(agent, "list_skills"))).toMatchObject({ revision: 0, skills: [] });
    expect(f.store.loadEnvironment().revision).toBe(0);

    // Changing Environment settings bumps environment revision (0 -> 1) without moving skills revision.
    const envRes = await panelPost(f, "/_t3flare/settings/api/environment", { settings: { containerBudget: 5 } });
    expect(envRes.status).toBe(200);
    expect(f.store.loadEnvironment().revision).toBe(1);
    expect(f.skills.store.revision()).toBe(0);
    expect(structured(await f.call(agent, "list_skills"))).toMatchObject({ revision: 0 });

    // Installing a skill uses skills revision 0 (not environment revision 1) and bumps ONLY skills revision.
    const commit = f.github.push("o/r", { "skills/alpha/SKILL.md": skillMd("alpha", "Alpha skill.") });
    const paused = await f.call(agent, "change_skills", {
      expectedRevision: 0,
      op: "install",
      source: "o/r",
      commit,
      folders: ["skills/alpha"],
    });
    const reqId = structured(paused)?.requestId as string;
    expect(reqId).toMatch(/^chg_/);

    const applied = await f.resume(agent, reqId, { action: "accept" });
    expect(structured(applied)).toMatchObject({ status: "applied", revision: 1 });
    expect(f.skills.store.revision()).toBe(1);
    expect(f.store.loadEnvironment().revision).toBe(1);

    // GET /api/skills returns the skills revision, and a panel write checks/bumps only skills revision.
    const overview = (await (await panelGet(f, "/_t3flare/settings/api/skills")).json()) as { revision: number };
    expect(overview.revision).toBe(1);
    const stale = await panelPost(f, "/_t3flare/settings/api/skills/enable", {
      expectedRevision: 0,
      name: "alpha",
      enabled: false,
    });
    expect(stale.status).toBe(409);
    const toggled = await panelPost(f, "/_t3flare/settings/api/skills/enable", {
      expectedRevision: 1,
      name: "alpha",
      enabled: false,
    });
    expect(toggled.status).toBe(200);
    expect(f.skills.store.revision()).toBe(2);
    expect(f.store.loadEnvironment().revision).toBe(1);
  });
});

describe("#366: disjoint pending changes silently rebase without 409 moved", () => {
  it("approves two disjoint Environment changes sequentially and merges disjoint Variables without clobbering secrets", async () => {
    const f = world();
    const agent = f.durable("thread-disjoint");

    // Seed an initial secret variable before opening concurrent changes.
    expect(
      (
        await panelPost(f, "/_t3flare/settings/api/environment", {
          settings: { variables: [{ name: "KEEP_SECRET", value: "sk-initial-1", secret: true }] },
        })
      ).status,
    ).toBe(200);
    expect(f.store.loadEnvironment().revision).toBe(1);

    // Open three disjoint pending changes all against revision 1: budget, size, and two separate variables.
    const cBudget = structured(
      await f.call(agent, "change_environment", { expectedRevision: 1, settings: { containerBudget: 5 } }),
    ).requestId as string;
    const cSize = structured(
      await f.call(agent, "change_environment", { expectedRevision: 1, settings: { containerSize: "standard-4" } }),
    ).requestId as string;
    const cVarFoo = structured(
      await f.call(agent, "change_environment", {
        expectedRevision: 1,
        settings: {
          variables: [
            { name: "KEEP_SECRET", value: "", secret: true, valueRedacted: true },
            { name: "FOO", value: "one", secret: false },
          ],
        },
      }),
    ).requestId as string;
    const cVarBar = structured(
      await f.call(agent, "change_environment", {
        expectedRevision: 1,
        settings: {
          variables: [
            { name: "KEEP_SECRET", value: "", secret: true, valueRedacted: true },
            { name: "BAR", value: "two", secret: false },
          ],
        },
      }),
    ).requestId as string;

    // Rotate KEEP_SECRET out-of-band before approving FOO and BAR: neither touched KEEP_SECRET, so both rebase cleanly
    // while preserving the rotated secret!
    expect(
      (
        await panelPost(f, "/_t3flare/settings/api/environment", {
          settings: { variables: [{ name: "KEEP_SECRET", value: "sk-rotated-2", secret: true }] },
        })
      ).status,
    ).toBe(200);
    const rotatedFingerprint = fitStoredVariables(f.store.loadEnvironment().settings.variables)[0]?.sealed?.fingerprint;
    expect(rotatedFingerprint).toBeTruthy();

    // Approve all four disjoint changes via the batch endpoint: all four rebase & apply cleanly.
    const batch = await panelPost(f, `${CHANGES_API_PATH}/approve-all`, {});
    expect(batch.status).toBe(200);
    const batchBody = (await batch.json()) as {
      applied: ReadonlyArray<string>;
      conflicts: ReadonlyArray<unknown>;
      failed: ReadonlyArray<unknown>;
    };
    expect([...batchBody.applied].toSorted()).toEqual([cBudget, cSize, cVarFoo, cVarBar].toSorted());
    expect(batchBody.conflicts).toEqual([]);
    expect(batchBody.failed).toEqual([]);

    const env = f.store.loadEnvironment();
    expect(env.settings.containerBudget).toBe(5);
    expect(env.settings.containerSize).toBe("standard-4");
    const vars = new Map(fitStoredVariables(env.settings.variables).map((v) => [v.name, v]));
    expect(vars.get("FOO")?.value).toBe("one");
    expect(vars.get("BAR")?.value).toBe("two");
    expect(vars.get("KEEP_SECRET")?.sealed?.fingerprint).toBe(rotatedFingerprint);

    // Rebased audit entries record `rebased: true`.
    expect(f.store.auditLog(10).some((entry) => entry.change === cSize && entry.rebased === true)).toBe(true);
  });

  it("rebases disjoint Harness changes and disjoint Skills installs cleanly", async () => {
    const f = world();
    const agent = f.durable("thread-harness-skills");

    // Disjoint Harness changes: one extension setting and one tool exposure.
    const cExt = structured(
      await f.call(agent, "change_extension", {
        expectedRevision: 0,
        extension: "advisor",
        settings: { correctiveTurns: 4 },
      }),
    ).requestId as string;
    const cTool = structured(
      await f.call(agent, "change_tools", {
        expectedRevision: 0,
        tools: { web_search: "direct" },
      }),
    ).requestId as string;
    expect(structured(await f.resume(agent, cExt, { action: "accept" }))).toMatchObject({
      status: "applied",
      revision: 1,
    });
    expect(structured(await f.resume(agent, cTool, { action: "accept" }))).toMatchObject({
      status: "applied",
      revision: 2,
      rebased: true,
    });

    // Disjoint Skills installs: alpha and beta opened at skills revision 0.
    const commit = f.github.push("o/r", {
      "skills/alpha/SKILL.md": skillMd("alpha", "Alpha."),
      "skills/beta/SKILL.md": skillMd("beta", "Beta."),
    });
    const cAlpha = structured(
      await f.call(agent, "change_skills", {
        expectedRevision: 0,
        op: "install",
        source: "o/r",
        commit,
        folders: ["skills/alpha"],
      }),
    ).requestId as string;
    const cBeta = structured(
      await f.call(agent, "change_skills", {
        expectedRevision: 0,
        op: "install",
        source: "o/r",
        commit,
        folders: ["skills/beta"],
      }),
    ).requestId as string;

    expect(structured(await f.resume(agent, cAlpha, { action: "accept" }))).toMatchObject({
      status: "applied",
      revision: 1,
    });
    expect(structured(await f.resume(agent, cBeta, { action: "accept" }))).toMatchObject({
      status: "applied",
      revision: 2,
      rebased: true,
    });
    expect(f.skills.store.list().map((s) => s.name)).toEqual(["alpha", "beta"]);
  });
});

describe("#366: overlapping pending changes, cancel_change, and atomic replacePending", () => {
  it("returns structured overlap conflict error, enforces cancel_change authorization, and atomically handles replacePending", async () => {
    // Use CAPPED_LIMITS (openPerThread: 1) to also prove replacePending succeeds at the per-thread cap!
    fixture = settingsFixture();
    const f = fixture;
    const agentA = f.durable("thread-a");
    const agentB = f.durable("thread-b");

    const firstId = structured(
      await f.call(agentA, "change_environment", { expectedRevision: 0, settings: { containerBudget: 4 } }),
    ).requestId as string;

    // Overlapping write without replacePending returns structured conflict error with id, summary, overlappingKeys.
    const conflict = await f.call(agentA, "change_environment", {
      expectedRevision: 0,
      settings: { containerBudget: 6 },
    });
    expect(conflict).toMatchObject({ kind: "result", isError: true });
    expect(structured(conflict)).toMatchObject({
      status: "conflict",
      reason: "overlap",
      touchedKeys: ["env:containerBudget"],
      conflicts: [
        {
          id: firstId,
          tool: "change_environment",
          overlappingKeys: ["env:containerBudget"],
        },
      ],
    });
    expect(textOf(conflict)).toContain("cancel_change");
    expect(textOf(conflict)).toContain("replacePending");

    // Another thread cannot cancel or replace thread-a's open change (cross-thread isolation).
    const hijackCancel = await f.call(agentB, "cancel_change", { requestId: firstId });
    expect(hijackCancel).toMatchObject({ kind: "result", isError: true });
    expect(structured(hijackCancel)).toMatchObject({ status: "refused" });
    expect(f.deps.changes.get(firstId)?.state).toBe("open");

    const hijackReplace = await f.call(agentB, "change_environment", {
      expectedRevision: 0,
      settings: { containerBudget: 7 },
      replacePending: [firstId],
    });
    expect(structured(hijackReplace)).toMatchObject({ status: "refused" });
    expect(f.deps.changes.get(firstId)?.state).toBe("open");

    // Atomic validation invariant: an INVALID new write with replacePending withdraws NOTHING.
    const invalidReplace = await f.call(agentA, "change_environment", {
      expectedRevision: 0,
      settings: { containerBudget: -99 },
      replacePending: [firstId],
    });
    expect(structured(invalidReplace)).toMatchObject({ status: "refused" });
    expect(f.deps.changes.get(firstId)?.state).toBe("open");

    // Valid replacePending withdraws firstId and opens the replacement atomically (even with openPerThread: 1).
    const replaced = await f.call(agentA, "change_environment", {
      expectedRevision: 0,
      settings: { containerBudget: 6 },
      replacePending: [firstId],
    });
    const secondId = structured(replaced)?.requestId as string;
    expect(secondId).toMatch(/^chg_/);
    expect(secondId).not.toBe(firstId);
    expect(f.deps.changes.get(firstId)?.state).toBe("withdrawn");
    expect(f.deps.changes.get(secondId)?.state).toBe("open");

    // Free narrowing write overlapping an open pending change conflicts unless replacePending is given.
    const freeOverlap = await f.call(agentA, "change_environment", {
      expectedRevision: 0,
      settings: { containerBudget: 2 },
    });
    expect(structured(freeOverlap)).toMatchObject({ status: "conflict", reason: "overlap" });
    expect(f.deps.changes.get(secondId)?.state).toBe("open");

    // Owner cancels their own pending change via cancel_change (accepting changeId alias too) over MCP endpoint.
    const endpoint = endpointOf(f);
    const cancelled = await bodyOf(
      await endpoint(modern("tools/call", { name: "cancel_change", arguments: { changeId: secondId } }), {
        kind: "agent",
        thread: "thread-a",
        agent: "piDurable",
      }),
    );
    expect(cancelled.result).toMatchObject({
      isError: false,
      structuredContent: { status: "withdrawn", changeId: secondId, requestId: secondId },
    });
    expect(f.deps.changes.get(secondId)?.state).toBe("withdrawn");
  });
});

describe("#366: out-of-band conflict resolution and secret redaction", () => {
  it("keeps conflicted changes open with exact moved-key diff and supports applyOver and dismiss", async () => {
    const f = world();
    const agent = f.durable("thread-oob");

    // Open two changes at revision 0: budget (will collide) and size (will stay disjoint).
    const budgetId = structured(
      await f.call(agent, "change_environment", { expectedRevision: 0, settings: { containerBudget: 4 } }),
    ).requestId as string;
    const sizeId = structured(
      await f.call(agent, "change_environment", { expectedRevision: 0, settings: { containerSize: "standard-4" } }),
    ).requestId as string;

    // Out-of-band Web UI edit moves containerBudget from 3 -> 6 (revision 1).
    expect(
      (await panelPost(f, "/_t3flare/settings/api/environment", { settings: { containerBudget: 6 } })).status,
    ).toBe(200);

    // GET /api/changes reports live out-of-band conflicts on budgetId, none on sizeId.
    const listBody = (await (await panelGet(f, CHANGES_API_PATH)).json()) as {
      changes: ReadonlyArray<{ changeId: string; conflicts?: ReadonlyArray<Record<string, unknown>> }>;
    };
    expect(listBody.changes.find((c) => c.changeId === budgetId)?.conflicts).toEqual([
      { key: "env:containerBudget", expectedBefore: 3, currentValue: 6, proposedValue: 4 },
    ]);
    expect(listBody.changes.find((c) => c.changeId === sizeId)?.conflicts).toBeUndefined();

    // POST /api/changes/<id> without applyOver returns 409 JSON diff and keeps the change OPEN.
    const conflictRes = await panelPost(f, `${CHANGES_API_PATH}/${budgetId}`, { action: "approve" });
    expect(conflictRes.status).toBe(409);
    expect(await conflictRes.json()).toMatchObject({
      status: "conflict",
      reason: "out-of-band",
      changeId: budgetId,
      entity: "environment",
      expectedRevision: 0,
      currentRevision: 1,
      conflicts: [{ key: "env:containerBudget", expectedBefore: 3, currentValue: 6, proposedValue: 4 }],
    });
    expect(f.deps.changes.get(budgetId)?.state).toBe("open");

    // MCP `resume` accept without applyOver also returns structured conflict while keeping the change open.
    const resumeConflict = await f.resume(agent, budgetId, { action: "accept" });
    expect(resumeConflict).toMatchObject({ kind: "result", isError: true });
    expect(structured(resumeConflict)).toMatchObject({
      status: "conflict",
      reason: "out-of-band",
      changeId: budgetId,
      conflicts: [{ key: "env:containerBudget", expectedBefore: 3, currentValue: 6, proposedValue: 4 }],
    });
    expect(f.deps.changes.get(budgetId)?.state).toBe("open");

    // Owner approves with applyOver: true -> applies cleanly over the out-of-band value!
    const appliedOver = await panelPost(f, `${CHANGES_API_PATH}/${budgetId}`, { action: "approve", applyOver: true });
    expect(appliedOver.status).toBe(200);
    expect(await appliedOver.json()).toMatchObject({
      status: "applied",
      revision: 2,
      rebased: true,
      appliedOver: true,
    });
    expect(f.store.loadEnvironment().settings.containerBudget).toBe(4);
    expect(f.deps.changes.get(budgetId)?.state).toBe("applied");

    // Dismiss path: open another change that collides out-of-band, then dismiss via decline without changing live state.
    const dismissId = structured(
      await f.call(agent, "change_environment", { expectedRevision: 2, settings: { containerBudget: 8 } }),
    ).requestId as string;
    expect(
      (await panelPost(f, "/_t3flare/settings/api/environment", { settings: { containerBudget: 7 } })).status,
    ).toBe(200);
    expect((await panelPost(f, `${CHANGES_API_PATH}/${dismissId}`, { action: "approve" })).status).toBe(409);
    expect(f.deps.changes.get(dismissId)?.state).toBe("open");
    const dismissed = await panelPost(f, `${CHANGES_API_PATH}/${dismissId}`, { action: "decline" });
    expect(dismissed.status).toBe(200);
    expect(await dismissed.json()).toMatchObject({ status: "declined" });
    expect(f.store.loadEnvironment().settings.containerBudget).toBe(7);
  });

  it("redacts secret Variables in beforeSnapshots and out-of-band conflict diffs", async () => {
    const f = world();
    const agent = f.durable("thread-secrets");
    const initialSecret = "sk-initial-secret-aaa";
    const agentSecret = "sk-agent-secret-bbb";
    const panelSecret = "sk-panel-secret-ccc";

    expect(
      (
        await panelPost(f, "/_t3flare/settings/api/environment", {
          settings: { variables: [{ name: "API_TOKEN", value: initialSecret, secret: true }] },
        })
      ).status,
    ).toBe(200);

    const changeId = structured(
      await f.call(agent, "change_environment", {
        expectedRevision: 1,
        settings: { variables: [{ name: "API_TOKEN", value: agentSecret, secret: true }] },
      }),
    ).requestId as string;

    // Stored SQLite row (record, touched_keys, before_snapshots) must NEVER contain plaintext secrets.
    const rawRows = f.sql
      .exec(`SELECT record, touched_keys, before_snapshots FROM ${CHANGES_TABLE} WHERE id = ?`, changeId)
      .toArray();
    const rawDump = JSON.stringify(rawRows);
    expect(rawDump).not.toContain(initialSecret);
    expect(rawDump).not.toContain(agentSecret);

    // Out-of-band rotation in panel triggers a conflict whose diff redacts both secrets and fingerprints.
    expect(
      (
        await panelPost(f, "/_t3flare/settings/api/environment", {
          settings: { variables: [{ name: "API_TOKEN", value: panelSecret, secret: true }] },
        })
      ).status,
    ).toBe(200);

    const conflictRes = await panelPost(f, `${CHANGES_API_PATH}/${changeId}`, { action: "approve" });
    expect(conflictRes.status).toBe(409);
    const conflictBody = (await conflictRes.json()) as Record<string, unknown>;
    const bodyText = JSON.stringify(conflictBody);
    expect(bodyText).not.toContain(initialSecret);
    expect(bodyText).not.toContain(agentSecret);
    expect(bodyText).not.toContain(panelSecret);
    expect(bodyText).not.toContain("fingerprint");
    expect(conflictBody).toMatchObject({
      status: "conflict",
      conflicts: [
        {
          key: "env:var:API_TOKEN",
          expectedBefore: { secret: true, redacted: true },
          currentValue: { secret: true, redacted: true },
          proposedValue: { secret: true, redacted: true },
        },
      ],
    });

    // Applying over via resume content.applyOver succeeds without leaking secrets.
    const applied = await f.resume(agent, changeId, { action: "accept", content: { applyOver: true } });
    expect(structured(applied)).toMatchObject({ status: "applied", appliedOver: true });
    expect(JSON.stringify(applied)).not.toContain(agentSecret);
  });
});

describe("#366: SQLite schema migration and single-change atomic CAS on rebase", () => {
  it("migrates legacy t3flare_settings_changes tables via ALTER TABLE without data loss", () => {
    const sql = nodeSqlStorage();
    // Create the pre-#366 schema without touched_keys or before_snapshots.
    sql.exec(
      `CREATE TABLE ${CHANGES_TABLE} (id TEXT PRIMARY KEY, caller_key TEXT NOT NULL, hash TEXT NOT NULL, state TEXT NOT NULL, created_at INTEGER NOT NULL, closed_at INTEGER, record TEXT NOT NULL)`,
    );
    const legacyId = newChangeId();
    const legacyRecord = {
      id: legacyId,
      entity: "environment",
      expectedRevision: 0,
      tool: "change_environment",
      args: { expectedRevision: 0, settings: { containerBudget: 4 } },
      hash: "legacy-hash",
      tier: "asked",
      mode: "model",
      caller: { door: "own", key: "t1", principal: "agent", thread: "t1" },
      createdAt: NOW,
      expiresAt: NOW + 60_000,
      state: "open",
    };
    sql.exec(
      `INSERT INTO ${CHANGES_TABLE} (id, caller_key, hash, state, created_at, closed_at, record) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      legacyId,
      "own:t1",
      "legacy-hash",
      "open",
      NOW,
      null,
      JSON.stringify(legacyRecord),
    );

    const store = settingsChanges(sql, { now: () => NOW });
    // Existing legacy row survives migration and new rows populate touched_keys & before_snapshots columns.
    expect(store.get(legacyId)?.id).toBe(legacyId);
    const cols = sql
      .exec<{ name: string }>(`PRAGMA table_info(${CHANGES_TABLE})`)
      .toArray()
      .map((row) => row.name);
    expect(cols).toContain("touched_keys");
    expect(cols).toContain("before_snapshots");

    const freshId = newChangeId();
    store.insert({
      ...legacyRecord,
      id: freshId,
      entity: "environment",
      tier: "asked",
      mode: "model",
      caller: { door: "own", key: "t1", principal: "agent", thread: "t1" },
      state: "open",
      touchedKeys: ["env:containerBudget"],
      beforeSnapshots: { "env:containerBudget": 3 },
    });
    const [row] = sql
      .exec<{ touched_keys: string; before_snapshots: string }>(
        `SELECT touched_keys, before_snapshots FROM ${CHANGES_TABLE} WHERE id = ?`,
        freshId,
      )
      .toArray();
    expect(JSON.parse(row!.touched_keys)).toEqual(["env:containerBudget"]);
    expect(JSON.parse(row!.before_snapshots)).toEqual({ "env:containerBudget": 3 });
  });

  it("preserves single-change open -> applying atomic CAS during concurrent rebased approvals", async () => {
    const f = world();
    const agent = f.durable("thread-cas");
    const changeId = structured(
      await f.call(agent, "change_environment", { expectedRevision: 0, settings: { containerBudget: 4 } }),
    ).requestId as string;

    // Bump a disjoint setting so both concurrent approvals trigger the rebase path.
    expect(
      (await panelPost(f, "/_t3flare/settings/api/environment", { settings: { containerSize: "standard-4" } })).status,
    ).toBe(200);

    const api = changesApiOf(f.deps);
    const [a, b] = await Promise.all([
      api.answer(changeId, { answerer: { kind: "owner", subject: "owner-sub" }, action: "approve" }),
      answerOpenChange(answerDepsOf(f.deps), changeId, {
        by: "agent",
        answerer: { kind: "agent", thread: "thread-cas" },
        action: "approve",
      }),
    ]);
    const succeeded = [a, b].filter((res) => res.ok);
    const rejected = [a, b].filter((res) => !res.ok);
    expect(succeeded).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).toMatchObject({ ok: false, status: 409 });
    expect(f.store.loadEnvironment().revision).toBe(2);
    expect(f.store.loadEnvironment().settings.containerBudget).toBe(4);
    expect(f.store.loadEnvironment().settings.containerSize).toBe("standard-4");
  });
});
