// Deleting Workspaces data-loss safety invariants: reading t3's projection tables on real SQLite
// (failing closed on schema drift), Grace / purgingSince / reuse-after-mark / minimum-age protection,
// and sweep planning across ready, tombstoned, deleting, provisioning, and failed rows.
// @effect-diagnostics globalDate:off
import { EMPTY_ENVIRONMENT, resolveEnvironment } from "@t3flare/harness-registry";
import { afterEach, describe, expect, it } from "vitest";

import { bindEnvironmentServices, type EnvironmentServices } from "../src/agents/bindings.ts";
import { planSweep, purgeDue, referencesFrom, sweep, sweepSettingsOf } from "../src/agents/deletion.ts";
import { planPurge, purgeNow } from "../src/agents/workspaceActions.ts";
import { workspacesView } from "../src/agents/workspaceView.ts";
import type { WorkspaceRecord } from "../src/agents/workspaces.ts";
import { record as workspaceRecord, t3Tables, viewDeps } from "./fixtures/workspaces.ts";
import { nodeSqlStorage } from "./nodeSqlStorage.ts";

describe("Workspace references from real SQLite projection tables", () => {
  it("tracks projects (archived/subdirs), live worktree threads, open runs, and latest release dates without capping holders", () => {
    const sql = t3Tables();
    sql.exec(
      "INSERT INTO projection_projects VALUES ('p1', 'Mono', '/w/mono/packages/app', '2026-01-01', NULL, '2026-01-01')",
    );
    sql.exec(
      "INSERT INTO projection_projects VALUES ('p2', 'Gone', '/w/gone', '2026-01-01', '2026-01-05T00:00:00Z', NULL)",
    );
    sql.exec(
      `INSERT INTO orchestration_v2_projection_threads VALUES ('t1', 'p1', 'T1', NULL, NULL, '{"worktreePath":"/w/.wt/app/feat-1"}')`,
    );
    sql.exec(
      `INSERT INTO orchestration_v2_projection_threads VALUES ('t2', 'p1', 'T2', '2026-01-09T00:00:00Z', NULL, '{"worktreePath":"/w/.wt/app/feat-2"}')`,
    );
    sql.exec(
      `INSERT INTO orchestration_v2_projection_threads VALUES ('t3', 'p2', 'T3', NULL, NULL, '{"worktreePath":null}')`,
    );
    sql.exec("INSERT INTO orchestration_v2_projection_runs VALUES ('t3', 'running')");
    sql.exec(
      `INSERT INTO orchestration_v2_projection_threads VALUES ('t4', 'p2', 'T4', '2026-01-09T00:00:00Z', NULL, '{"worktreePath":null}')`,
    );
    sql.exec(
      `INSERT INTO orchestration_v2_projection_threads VALUES ('t5', 'p1', 'T5', 'not a date', NULL, '{"worktreePath":"/w/.wt/app/bad"}')`,
    );

    const refs = referencesFrom(sql);
    expect(refs.byWorkspace.get("mono")).toEqual(["project p1 (archived)", "thread t1"]);
    expect(refs.byWorkspace.get(".wt/app/feat-1")).toEqual(["thread t1"]);
    expect(refs.byWorkspace.has(".wt/app/feat-2")).toBe(false);
    expect(refs.deletedThreads.get(".wt/app/feat-2")).toEqual([{ threadId: "t2", deletedAt: "2026-01-09T00:00:00Z" }]);
    expect(refs.byWorkspace.get("gone")).toEqual(["thread t3", "open run in thread t3"]);
    expect(refs.released.get(".wt/app/feat-2")).toBe(Date.parse("2026-01-09T00:00:00Z"));
    expect(refs.released.get("gone")).toBe(Date.parse("2026-01-09T00:00:00Z"));
    expect(refs.released.has(".wt/app/bad")).toBe(false);
  });

  it("releases settled threads from workspaces while preserving Sessions and keeping live projects, unsettled/archived threads, and open runs held", () => {
    const sql = t3Tables();
    sql.exec("INSERT INTO projection_projects VALUES ('p1', 'App', '/w/app', '2026-01-01', NULL, NULL)");
    // Settled worktree thread (completed weeks ago): unreferenced, not deleted, records settledAt in released.
    sql.exec(
      `INSERT INTO orchestration_v2_projection_threads VALUES ('t-settled', 'p1', 'Settled', NULL, NULL, '{"worktreePath":"/w/.wt/app/old","settledOverride":"settled","settledAt":"2026-01-02T00:00:00Z","updatedAt":"2026-01-02T00:00:00Z"}')`,
    );
    // Shared worktree: one settled thread + one unsettled (archived) thread -> stays held by the unsettled thread.
    sql.exec(
      `INSERT INTO orchestration_v2_projection_threads VALUES ('t-shared-settled', 'p1', 'Shared settled', NULL, NULL, '{"worktreePath":"/w/.wt/app/shared","settledOverride":"settled","settledAt":"2026-01-03T00:00:00Z"}')`,
    );
    sql.exec(
      `INSERT INTO orchestration_v2_projection_threads VALUES ('t-shared-live', 'p1', 'Shared live', NULL, '2026-01-04T00:00:00Z', '{"worktreePath":"/w/.wt/app/shared","settledOverride":null,"settledAt":null}')`,
    );
    // Explicit active override wins even if a stale settledAt were present.
    sql.exec(
      `INSERT INTO orchestration_v2_projection_threads VALUES ('t-active', 'p1', 'Active', NULL, NULL, '{"worktreePath":"/w/.wt/app/active","settledOverride":"active","settledAt":"2026-01-03T00:00:00Z"}')`,
    );
    // Settled thread with an open run still holds its worktree.
    sql.exec(
      `INSERT INTO orchestration_v2_projection_threads VALUES ('t-running', 'p1', 'Running', NULL, NULL, '{"worktreePath":"/w/.wt/app/running","settledOverride":"settled","settledAt":"2026-01-03T00:00:00Z"}')`,
    );
    sql.exec("INSERT INTO orchestration_v2_projection_runs VALUES ('t-running', 'running')");

    const refs = referencesFrom(sql);
    // Live project still holds its project workspace; settled threads do not clutter it.
    expect(refs.byWorkspace.get("app")).toEqual([
      "project p1",
      "thread t-shared-live (archived)",
      "thread t-active",
      "open run in thread t-running",
    ]);
    // Purely settled worktree is unreferenced, its Session is NOT marked deleted, and settledAt seeds `released`.
    expect(refs.byWorkspace.has(".wt/app/old")).toBe(false);
    expect(refs.deletedThreads.has(".wt/app/old")).toBe(false);
    expect(refs.released.get(".wt/app/old")).toBe(Date.parse("2026-01-02T00:00:00Z"));
    expect(refs.threadIds.has("t-settled")).toBe(true);
    // Shared, active-override, and open-run worktrees stay referenced.
    expect(refs.byWorkspace.get(".wt/app/shared")).toEqual(["thread t-shared-live (archived)"]);
    expect(refs.byWorkspace.get(".wt/app/active")).toEqual(["thread t-active"]);
    expect(refs.byWorkspace.get(".wt/app/running")).toEqual(["open run in thread t-running"]);
  });

  it("fails closed when a t3 table is missing or renamed so sweep never treats everything as unreferenced", () => {
    const sql = nodeSqlStorage();
    sql.exec(
      "CREATE TABLE projection_projects (project_id TEXT, workspace_root TEXT, deleted_at TEXT, archived_at TEXT)",
    );
    expect(() => referencesFrom(sql)).toThrow();
  });
});

const row = (overrides: Partial<WorkspaceRecord>): WorkspaceRecord => ({
  id: "x",
  host: null,
  owner: null,
  name: null,
  cloneUrl: null,
  createdAt: 0,
  state: "ready",
  workflows: false,
  kind: "worktree",
  parent: "p",
  branch: "b",
  unreferencedSince: null,
  deletedAt: null,
  purgeAfter: null,
  lastError: null,
  sessionsPurged: 0,
  ...overrides,
});

const DAY = 24 * 60 * 60_000;

describe("Sweep plan & Grace data-loss protection", () => {
  const now = 100 * DAY;
  const grace = 7 * DAY;
  const provisioningMs = 80 * 60_000;
  const on = { purging: true, graceMs: grace, purgingSince: 0, provisioningMs };
  const plan = (record: WorkspaceRecord, referenced = false, sweep: Parameters<typeof planSweep>[3] = on) =>
    planSweep([record], referenced ? new Map([[record.id, ["thread t1"]]]) : new Map(), now, sweep, new Map())[0]!;

  it("marks unreferenced rows, waits out Grace, clears marks on re-reference, and never purges undated or referenced tombstones", () => {
    expect(plan(row({}))).toMatchObject({ action: "mark-unreferenced", due: now + grace });
    expect(plan(row({ unreferencedSince: now - grace + 1 }))).toMatchObject({ action: "skip", due: now + 1 });
    expect(plan(row({ unreferencedSince: now - grace }))).toMatchObject({ action: "purge" });
    expect(plan(row({ unreferencedSince: now - 30 * DAY }), true)).toMatchObject({ action: "clear-unreferenced" });

    expect(plan(row({ state: "deleting" }))).toMatchObject({ action: "purge" });
    expect(plan(row({ state: "tombstoned", deletedAt: now - grace, purgeAfter: 1 }))).toMatchObject({
      action: "purge",
    });
    expect(plan(row({ state: "tombstoned", deletedAt: now - grace, purgeAfter: 1 }), true)).toMatchObject({
      action: "skip",
    });
    expect(plan(row({ state: "tombstoned", deletedAt: now - 30 * DAY, purgeAfter: null }))).toMatchObject({
      action: "skip",
    });
    expect(purgeDue({ kind: "session", deletedAt: "not a date" }, { graceMs: grace, purgingSince: null })).toBeNull();
  });

  it("protects against stale marks when a thread reuses and deletes a Workspace before the next Sweep", () => {
    const t0 = now - grace;
    const deleted = t0 + 0.9 * grace;
    const marked = row({ id: "wt", unreferencedSince: t0 });
    expect(planSweep([marked], new Map(), now, on, new Map([["wt", deleted]]))[0]).toMatchObject({
      action: "skip",
      due: deleted + grace,
    });
    expect(planSweep([marked], new Map(), deleted + grace, on, new Map([["wt", deleted]]))[0]).toMatchObject({
      action: "purge",
    });
  });

  it("enforces purging-off safety, full Grace after enabling purging, provisioning limits, and 1-day minimum ready age", () => {
    const off = { ...on, purging: false, purgingSince: null };
    expect(plan(row({ unreferencedSince: now - 30 * DAY }), false, off)).toMatchObject({ action: "skip" });
    expect(plan(row({ state: "tombstoned", deletedAt: now - 30 * DAY, purgeAfter: 1 }), false, off)).toMatchObject({
      action: "skip",
    });
    expect(plan(row({ state: "deleting" }), false, off)).toMatchObject({ action: "purge" });

    // Turning purging on grants a full Grace even to old marks/tombstones, while still driving deleting/stale provisioning.
    const justEnabled = { ...on, graceMs: DAY, purgingSince: now };
    expect(plan(row({ unreferencedSince: now - 30 * DAY }), false, justEnabled)).toMatchObject({
      action: "skip",
      due: now + DAY,
    });
    expect(
      plan(row({ state: "tombstoned", deletedAt: now - 30 * DAY, purgeAfter: 1 }), false, justEnabled),
    ).toMatchObject({ action: "skip", due: now + DAY });
    expect(plan(row({ state: "provisioning", createdAt: now - provisioningMs + 1 }), false, justEnabled)).toMatchObject(
      { action: "skip" },
    );
    expect(plan(row({ state: "provisioning", createdAt: now - 2 * provisioningMs }), false, justEnabled)).toMatchObject(
      {
        action: "purge",
      },
    );

    // Ready Workspace younger than 1 day is never purged even at shortest Grace.
    const shortest = sweepSettingsOf({ ...resolveEnvironment(EMPTY_ENVIRONMENT), graceDays: 1 }, undefined);
    expect(
      plan(row({ createdAt: now - DAY + 1, unreferencedSince: now - DAY + 1 }), false, {
        ...shortest,
        purgingSince: 0,
      }),
    ).toMatchObject({ action: "skip" });
    expect(
      plan(row({ createdAt: now - DAY, unreferencedSince: now - DAY }), false, { ...shortest, purgingSince: 0 }),
    ).toMatchObject({ action: "purge" });
  });

  it("exposes settled worktrees as purgeable with observation-time Grace, stale-mark protection (including backdated auto-settle), and zero Session loss", async () => {
    const sql = t3Tables();
    const settledOldIso = new Date(now - 30 * DAY).toISOString();
    const resettledIso = new Date(now - DAY).toISOString();
    sql.exec("INSERT INTO projection_projects VALUES ('p1', 'App', '/w/app', '2026-01-01T00:00:00Z', NULL, NULL)");
    sql.exec(
      `INSERT INTO orchestration_v2_projection_threads VALUES ('t-old', 'p1', 'Old task', NULL, NULL, '{"worktreePath":"/w/.wt/app/old","settledOverride":"settled","settledAt":"${settledOldIso}","updatedAt":"${settledOldIso}"}')`,
    );
    // Auto-settlement can backdate settledAt to earlier activity while setting updatedAt to settlement time.
    sql.exec(
      `INSERT INTO orchestration_v2_projection_threads VALUES ('t-resettled', 'p1', 'Reopened task', NULL, NULL, '{"worktreePath":"/w/.wt/app/resettled","settledOverride":"settled","settledAt":"${settledOldIso}","updatedAt":"${resettledIso}"}')`,
    );
    sql.exec(
      `INSERT INTO orchestration_v2_projection_threads VALUES ('t-term', 'p1', 'Terminal task', NULL, NULL, '{"worktreePath":"/w/.wt/app/term","settledOverride":"settled","settledAt":"${settledOldIso}","updatedAt":"${settledOldIso}"}')`,
    );

    const rows = [
      workspaceRecord({ id: "app", kind: "project", parent: null }),
      // Settled 30d ago, never marked yet: must receive a full Grace from observation, never instant purge.
      workspaceRecord({ id: ".wt/app/old", kind: "worktree", parent: "app", branch: "old", unreferencedSince: null }),
      // Previously marked 8d ago, then reopened and re-settled 1d ago before Sweep cleared the stale mark.
      workspaceRecord({
        id: ".wt/app/resettled",
        kind: "worktree",
        parent: "app",
        branch: "resettled",
        unreferencedSince: now - 8 * DAY,
      }),
      // Settled thread, but still has an open Terminal.
      workspaceRecord({ id: ".wt/app/term", kind: "worktree", parent: "app", branch: "term", unreferencedSince: null }),
    ];
    const deps = viewDeps(rows, { sql, terminals: { ".wt/app/term": 1 } });
    const view = await workspacesView(deps, now);
    const project = view.rows[0]!;
    expect(project.status).toBe("in use");
    expect(project.can.purge).toBe(false);

    const oldWt = project.worktrees.find((wt) => wt.id === ".wt/app/old")!;
    expect(oldWt).toMatchObject({
      status: "unreferenced",
      references: [],
      sessions: 0,
      purgeDue: null,
      planned: { action: "mark-unreferenced", why: "nothing references it" },
      can: { purge: true },
    });

    const resettledWt = project.worktrees.find((wt) => wt.id === ".wt/app/resettled")!;
    expect(resettledWt).toMatchObject({
      status: "unreferenced",
      purgeDue: Date.parse(resettledIso) + grace,
      planned: { action: "skip" },
      can: { purge: true },
    });

    const termWt = project.worktrees.find((wt) => wt.id === ".wt/app/term")!;
    expect(termWt).toMatchObject({
      status: "in use",
      references: ["1 open terminals"],
      can: { purge: false },
    });

    // Manual purge succeeds on settled worktree alone (preserving the settled thread's Session) and refuses open terminal.
    const planned = await planPurge(deps, ".wt/app/old", now);
    expect(planned).toMatchObject({ ok: true, plan: { id: ".wt/app/old", sessions: 0, status: "unreferenced" } });
    const purgedCalls: Array<{ id: string; deletedThreads: ReadonlyArray<{ readonly threadId: string }> }> = [];
    const purged = await purgeNow(
      {
        ...deps,
        purge: async (id, deletedThreads) => {
          purgedCalls.push({ id, deletedThreads });
          return { id, sessionsDestroyed: [], sessions: 0, destroyed: true };
        },
        restore: async () => undefined,
        stop: async () => undefined,
        audit: () => undefined,
        now: () => now,
      },
      ".wt/app/old",
      { force: false, actor: { caller: "owner" } },
    );
    expect(purged).toMatchObject({ ok: true, ids: [".wt/app/old"], sessions: 0 });
    expect(purgedCalls).toEqual([{ id: ".wt/app/old", deletedThreads: [] }]);
    expect(await planPurge(deps, ".wt/app/term", now)).toMatchObject({ ok: false, status: 409 });
  });
});

describe("sweep compacts remaining tombstoned Workspaces", () => {
  const NOW = 30 * DAY;
  const SWEEP_ON = {
    purging: true,
    graceMs: 3 * 60_000,
    graceDays: 7,
    overridden: true,
    provisioningMs: 80 * 60_000,
    dry: false,
  };

  // SAFETY: `undefined` is the binding's unset state, which its type does not name.
  afterEach(() => bindEnvironmentServices(undefined as unknown as EnvironmentServices));

  const bindTombstoneSweep = (rows: Array<WorkspaceRecord>, onCompact: (name: string) => Promise<unknown>) => {
    const registry = {
      list: () => rows,
      get: (id: string) => rows.find((item) => item.id === id),
      setState: (id: string, state: WorkspaceRecord["state"]) => {
        const at = rows.findIndex((item) => item.id === id);
        rows[at] = { ...rows[at]!, state };
      },
      setLastError: () => undefined,
      setUnreferencedSince: () => undefined,
      remove: (id: string) =>
        void rows.splice(
          rows.findIndex((item) => item.id === id),
          1,
        ),
    };
    const ns = (methods: (name: string) => Record<string, unknown>) => ({
      idFromName: (name: string) => name,
      get: (name: string) => methods(name),
    });
    // SAFETY: minimal stand-in for the registry and Durable Object namespaces that `sweep()` invokes.
    bindEnvironmentServices({
      workspaces: registry,
      agents: {
        SESSIONS: ns(() => ({ destroy: async () => undefined })),
        WORKSPACES: ns((name) => ({
          terminalState: async () => ({ keys: [] }),
          destroy: async () => ({ destroyed: true }),
          compact: () => onCompact(name),
        })),
      },
    } as unknown as EnvironmentServices);
  };

  it("calls compact() on kept and in-grace tombstones (skipping ready rows) when not a dry run", async () => {
    const sql = t3Tables();
    const rows: Array<WorkspaceRecord> = [
      row({ id: "app", state: "ready" }),
      row({ id: ".wt/app/kept", state: "tombstoned", purgeAfter: null }),
      row({ id: ".wt/app/in-grace", state: "tombstoned", deletedAt: NOW - 60_000, purgeAfter: NOW + 2 * 60_000 }),
    ];
    const compacted: Array<string> = [];
    bindTombstoneSweep(rows, async (name) => {
      compacted.push(name);
      return {};
    });
    await sweep(sql, { ...SWEEP_ON, dry: true }, NOW, undefined, { get: () => NOW - DAY, set: () => undefined });
    expect(compacted).toEqual([]);
    await sweep(sql, SWEEP_ON, NOW, undefined, { get: () => NOW - DAY, set: () => undefined });
    expect(compacted).toEqual([".wt/app/kept", ".wt/app/in-grace"]);
  });

  it("stops tombstone compaction cleanly on subrequest limit without failing the sweep", async () => {
    const sql = t3Tables();
    const rows: Array<WorkspaceRecord> = [
      row({ id: ".wt/app/first", state: "tombstoned", purgeAfter: null }),
      row({ id: ".wt/app/second", state: "tombstoned", purgeAfter: null }),
    ];
    const compacted: Array<string> = [];
    bindTombstoneSweep(rows, async (name) => {
      compacted.push(name);
      throw new Error("Error: Too many subrequests.");
    });
    const report = await sweep(sql, SWEEP_ON, NOW, undefined, { get: () => NOW - DAY, set: () => undefined });
    expect(report.ok).toBe(true);
    expect(compacted).toEqual([".wt/app/first"]);
  });

  it("deduplicates a deleted worktree thread stored under both worktree and project buckets", async () => {
    const sql = t3Tables();
    const deletedIso = new Date(NOW - 30 * DAY).toISOString();
    sql.exec("INSERT INTO projection_projects VALUES ('p1', 'App', '/w/app', '2026-01-01', NULL, NULL)");
    sql.exec(
      `INSERT INTO orchestration_v2_projection_threads VALUES ('t1', 'p1', 'Gone', '${deletedIso}', NULL, '{"worktreePath":"/w/.wt/app/x"}')`,
    );
    const destroyed: Array<string> = [];
    const rows: Array<WorkspaceRecord> = [];
    bindEnvironmentServices({
      workspaces: {
        list: () => rows,
        get: () => undefined,
        setUnreferencedSince: () => undefined,
        setState: () => undefined,
        remove: () => undefined,
      },
      agents: {
        SESSIONS: {
          idFromName: (name: string) => name,
          get: (name: string) => ({
            destroy: async () => {
              destroyed.push(name);
            },
          }),
        },
        WORKSPACES: {
          idFromName: (name: string) => name,
          get: () => ({ terminalState: async () => ({ keys: [] }) }),
        },
      },
    } as unknown as EnvironmentServices);

    const dry = await sweep(sql, { ...SWEEP_ON, dry: true }, NOW, undefined, {
      get: () => NOW - 30 * DAY,
      set: () => undefined,
    });
    expect(dry.sessions).toEqual(["t1"]);
    expect(destroyed).toEqual([]);

    const report = await sweep(sql, { ...SWEEP_ON, dry: false }, NOW, undefined, {
      get: () => NOW - 30 * DAY,
      set: () => undefined,
    });
    expect(report.sessions).toEqual(["t1"]);
    expect(destroyed).toEqual(["thread:t1"]);
  });
});
