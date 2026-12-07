// Deleting Workspaces data-loss safety invariants: reading t3's projection tables on real SQLite
// (failing closed on schema drift), Grace / purgingSince / reuse-after-mark / minimum-age protection,
// and sweep planning across ready, tombstoned, deleting, provisioning, and failed rows.
// @effect-diagnostics globalDate:off
import { EMPTY_ENVIRONMENT, resolveEnvironment } from "@t3flare/harness-registry";
import { afterEach, describe, expect, it } from "vitest";

import { bindEnvironmentServices, type EnvironmentServices } from "../src/agents/bindings.ts";
import { planSweep, purgeDue, referencesFrom, sweep, sweepSettingsOf } from "../src/agents/deletion.ts";
import type { WorkspaceRecord } from "../src/agents/workspaces.ts";
import { nodeSqlStorage } from "./nodeSqlStorage.ts";

const t3Tables = () => {
  const sql = nodeSqlStorage();
  sql.exec(
    "CREATE TABLE projection_projects (project_id TEXT, workspace_root TEXT, deleted_at TEXT, archived_at TEXT)",
  );
  sql.exec(
    "CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, project_id TEXT, deleted_at TEXT, archived_at TEXT, payload_json TEXT)",
  );
  sql.exec("CREATE TABLE orchestration_v2_projection_runs (thread_id TEXT, status TEXT)");
  return sql;
};

describe("Workspace references from real SQLite projection tables", () => {
  it("tracks projects (archived/subdirs), live worktree threads, open runs, and latest release dates without capping holders", () => {
    const sql = t3Tables();
    sql.exec("INSERT INTO projection_projects VALUES ('p1', '/w/mono/packages/app', NULL, '2026-01-01')");
    sql.exec("INSERT INTO projection_projects VALUES ('p2', '/w/gone', '2026-01-05T00:00:00Z', NULL)");
    sql.exec(
      `INSERT INTO orchestration_v2_projection_threads VALUES ('t1', 'p1', NULL, NULL, '{"worktreePath":"/w/.wt/app/feat-1"}')`,
    );
    sql.exec(
      `INSERT INTO orchestration_v2_projection_threads VALUES ('t2', 'p1', '2026-01-09T00:00:00Z', NULL, '{"worktreePath":"/w/.wt/app/feat-2"}')`,
    );
    sql.exec(
      `INSERT INTO orchestration_v2_projection_threads VALUES ('t3', 'p2', NULL, NULL, '{"worktreePath":null}')`,
    );
    sql.exec("INSERT INTO orchestration_v2_projection_runs VALUES ('t3', 'running')");
    sql.exec(
      `INSERT INTO orchestration_v2_projection_threads VALUES ('t4', 'p2', '2026-01-09T00:00:00Z', NULL, '{"worktreePath":null}')`,
    );
    sql.exec(
      `INSERT INTO orchestration_v2_projection_threads VALUES ('t5', 'p1', 'not a date', NULL, '{"worktreePath":"/w/.wt/app/bad"}')`,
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
});
