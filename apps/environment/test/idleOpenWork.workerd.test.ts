// @effect-diagnostics globalDate:off
// Verifies T3F-13 against real DO SQLite: openWork()'s partial indexes + EXISTS rewrites cut row reads
// from full-table scans (~15,000+ rows/check) to <10 rows/check while preserving UnreadableTables fail-safe.
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type { SqlStorage } from "@cloudflare/workers-types/index.ts";
import { describe, expect, it } from "vitest";

import * as Idle from "../src/host/idle.ts";

const NOW = new Date("2026-12-25T12:00:00.000Z");
const SETTLED_ROWS = 5_000;

/** Creates the t3 tables and upstream indexes that `openWork()` touches (matching t3code migrations 055/070/137). */
const createT3Tables = (sql: SqlStorage) => {
  sql.exec(`
    CREATE TABLE orchestration_v2_projection_runs (
      run_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      provider TEXT NOT NULL,
      provider_thread_id TEXT,
      status TEXT NOT NULL,
      requested_at TEXT NOT NULL,
      completed_at TEXT,
      payload_json TEXT NOT NULL
    )
  `);
  sql.exec(
    "CREATE UNIQUE INDEX orchestration_v2_projection_runs_thread_ordinal_idx ON orchestration_v2_projection_runs(thread_id, ordinal)",
  );
  sql.exec(
    "CREATE INDEX orchestration_v2_projection_runs_thread_status_idx ON orchestration_v2_projection_runs(thread_id, status)",
  );
  sql.exec(`
    CREATE TABLE orchestration_v2_projection_provider_sessions (
      provider_session_id TEXT PRIMARY KEY,
      thread_id TEXT,
      provider TEXT NOT NULL,
      status TEXT NOT NULL,
      model TEXT,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    )
  `);
  sql.exec(
    "CREATE INDEX orchestration_v2_projection_provider_sessions_provider_status_idx ON orchestration_v2_projection_provider_sessions(provider, status)",
  );
  sql.exec(`
    CREATE TABLE orchestration_v2_effect_outbox (
      effect_id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      available_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `);
  sql.exec(
    "CREATE INDEX orchestration_v2_effect_outbox_claim_idx ON orchestration_v2_effect_outbox(status, available_at, created_at, effect_id)",
  );
  sql.exec(`
    CREATE TABLE orchestration_v2_projection_subagents (
      subagent_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      parent_node_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      provider_thread_id TEXT,
      child_thread_id TEXT,
      origin TEXT NOT NULL,
      status TEXT NOT NULL,
      started_at TEXT,
      completed_at TEXT,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    )
  `);
  sql.exec(
    "CREATE INDEX orchestration_v2_projection_subagents_thread_idx ON orchestration_v2_projection_subagents(thread_id, started_at, subagent_id)",
  );
  sql.exec(
    "CREATE INDEX orchestration_v2_projection_subagents_child_thread_idx ON orchestration_v2_projection_subagents(child_thread_id)",
  );
  sql.exec(`
    CREATE TABLE peer_environment_links (
      environment_id TEXT PRIMARY KEY,
      last_reached_at TEXT,
      last_error TEXT
    )
  `);
  sql.exec("CREATE TABLE scheduled_tasks (task_id TEXT PRIMARY KEY, enabled INTEGER, next_run_at TEXT)");
  sql.exec(
    "CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, payload_json TEXT, deleted_at TEXT)",
  );
};

const seedSettledHistory = (sql: SqlStorage, count: number) => {
  sql.exec(
    `WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < ?)
     INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
     SELECT 'run-' || n, 'thread-' || (n % 50), n, 'claude',
       CASE n % 5
         WHEN 0 THEN 'completed'
         WHEN 1 THEN 'interrupted'
         WHEN 2 THEN 'failed'
         WHEN 3 THEN 'cancelled'
         ELSE 'rolled_back'
       END,
       '2026-12-01T00:00:00.000Z', '{}'
     FROM c`,
    count,
  );
  sql.exec(
    `WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < ?)
     INSERT INTO orchestration_v2_projection_provider_sessions (provider_session_id, thread_id, provider, status, updated_at, payload_json)
     SELECT 'ps-' || n, 'thread-' || (n % 50), 'claude',
       CASE n % 3 WHEN 0 THEN 'ready' WHEN 1 THEN 'stopped' ELSE 'error' END,
       '2026-12-01T00:00:00.000Z', '{}'
     FROM c`,
    count,
  );
  sql.exec(
    `WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < ?)
     INSERT INTO orchestration_v2_effect_outbox (effect_id, status, available_at, created_at)
     SELECT 'eff-' || n,
       CASE WHEN n % 2 = 0 THEN 'completed' ELSE 'failed' END,
       '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z'
     FROM c`,
    count,
  );
  sql.exec(
    `WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < ?)
     INSERT INTO orchestration_v2_projection_subagents (subagent_id, thread_id, parent_node_id, provider, child_thread_id, origin, status, updated_at, payload_json)
     SELECT 'sub-' || n, 'thread-' || (n % 50), 'node-' || n, 'claude',
       CASE WHEN n % 10 = 0 THEN 'child-' || n ELSE NULL END,
       CASE WHEN n % 10 = 0 THEN 'app_owned' ELSE 'provider_native' END,
       'completed', '2026-12-01T00:00:00.000Z', '{}'
     FROM c`,
    count,
  );
};

interface RecordedStatement {
  readonly query: string;
  readonly params: Array<unknown>;
  readonly rowsRead: number;
}

/** Wraps a real DO `SqlStorage` to record every executed statement and its exact DO SQLite `rowsRead`. */
const instrumentSql = (sql: SqlStorage) => {
  const log: Array<RecordedStatement> = [];
  const wrapped = {
    get databaseSize() {
      return sql.databaseSize;
    },
    exec: (query: string, ...params: Array<unknown>) => {
      const cursor = sql.exec(query, ...params);
      let recorded = false;
      const record = () => {
        if (recorded) return;
        recorded = true;
        log.push({ query, params, rowsRead: cursor.rowsRead });
      };
      return {
        get columnNames() {
          return cursor.columnNames;
        },
        get rowsRead() {
          return cursor.rowsRead;
        },
        get rowsWritten() {
          return cursor.rowsWritten;
        },
        toArray: () => {
          const out = cursor.toArray();
          record();
          return out;
        },
        one: () => {
          const out = cursor.one();
          record();
          return out;
        },
        raw: () => cursor.raw(),
        next: () => cursor.next(),
        [Symbol.iterator]: () => cursor[Symbol.iterator](),
      };
    },
  } as unknown as SqlStorage;
  return {
    sql: wrapped,
    log,
    reset: () => {
      log.length = 0;
    },
    totalRowsRead: () => log.reduce((sum, entry) => sum + entry.rowsRead, 0),
  };
};

const explain = (sql: SqlStorage, query: string, params: Array<unknown>): Array<string> =>
  sql
    .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, ...params)
    .toArray()
    .map((row) => row.detail);

/** The pre-T3F-13 COUNT(*)/full-scan baseline queries against the unindexed projection tables. */
const measureBaselineRowsRead = (sql: SqlStorage, now: Date) => {
  const queries: Array<readonly [string, Array<unknown>]> = [
    [
      "SELECT COUNT(*) AS n FROM orchestration_v2_projection_runs WHERE status NOT IN ('completed', 'interrupted', 'failed', 'cancelled', 'rolled_back')",
      [],
    ],
    [
      "SELECT COUNT(*) AS n FROM orchestration_v2_projection_provider_sessions WHERE status NOT IN ('ready', 'stopped', 'error')",
      [],
    ],
    [
      "SELECT COUNT(*) AS n FROM orchestration_v2_effect_outbox WHERE status IN ('pending', 'running') AND available_at <= ?",
      [now.toISOString()],
    ],
    [
      `SELECT
         SUM(CASE WHEN l.environment_id IS NOT NULL AND l.last_error IS NULL THEN 1 ELSE 0 END) AS answering,
         SUM(CASE WHEN l.environment_id IS NULL OR l.last_error IS NOT NULL THEN 1 ELSE 0 END) AS unanswered
       FROM orchestration_v2_projection_subagents s
       LEFT JOIN peer_environment_links l ON l.environment_id = json_extract(s.payload_json, '$.remoteChild.environmentId')
       WHERE s.origin = 'app_owned'
         AND s.child_thread_id IS NULL
         AND json_type(s.payload_json, '$.remoteChild') = 'object'
         AND (
           json_type(s.payload_json, '$.result') = 'null'
           OR (
             json_extract(s.payload_json, '$.status') IN ('cancelled', 'interrupted')
             AND json_type(s.payload_json, '$.remoteChild.stoppedThere') IS NOT 'true'
           )
           OR json_type(s.payload_json, '$.remoteChild.stoppedThere') = 'false'
         )`,
      [],
    ],
  ];
  let rowsRead = 0;
  const plans: Array<Array<string>> = [];
  for (const [query, params] of queries) {
    plans.push(explain(sql, query, params));
    const cursor = sql.exec(query, ...params);
    cursor.toArray();
    rowsRead += cursor.rowsRead;
  }
  return { rowsRead, plans };
};

describe("Idle.openWork partial indexes and EXISTS queries (DO SQLite)", () => {
  it("cuts DO SQLite rows read by >99.9% on 5,000 settled rows/table with covering/partial index plans for 0-open and 1-open states", async () => {
    await runInDurableObject(env.TEST_OBJECTS.getByName("idle-open-work-perf"), async (_instance, state) => {
      const rawSql = state.storage.sql as unknown as SqlStorage;
      expect(state.storage.sql).toBe(state.storage.sql);
      state.storage.transactionSync(() => {
        createT3Tables(rawSql);
        seedSettledHistory(rawSql, SETTLED_ROWS);
      });

      const insertOpenWork = () => {
        state.storage.transactionSync(() => {
          rawSql.exec(
            `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
             VALUES ('open-run-1', 't-open', 1, 'claude', 'running', '2026-12-25T11:59:00.000Z', '{}'),
                    ('open-run-2', 't-open', 2, 'claude', 'future_nightly_status', '2026-12-25T11:59:30.000Z', '{}')`,
          );
          rawSql.exec(
            `INSERT INTO orchestration_v2_projection_provider_sessions (provider_session_id, thread_id, provider, status, updated_at, payload_json)
             VALUES ('open-ps-1', 't-open', 'claude', 'running', '2026-12-25T11:59:00.000Z', '{}'),
                    ('open-ps-2', 't-open', 'claude', 'future_session_status', '2026-12-25T11:59:30.000Z', '{}')`,
          );
          rawSql.exec(
            `INSERT INTO orchestration_v2_effect_outbox (effect_id, status, available_at, created_at)
             VALUES ('open-eff-1', 'pending', '2026-12-25T11:59:00.000Z', '2026-12-25T11:59:00.000Z'),
                    ('open-eff-2', 'running', '2026-12-25T11:59:30.000Z', '2026-12-25T11:59:30.000Z')`,
          );
          rawSql.exec(
            `INSERT INTO peer_environment_links (environment_id, last_reached_at, last_error)
             VALUES ('peer-ok', '2026-12-25T11:59:00.000Z', NULL),
                    ('peer-down', '2026-12-25T11:50:00.000Z', 'unreachable')`,
          );
          rawSql.exec(
            `INSERT INTO orchestration_v2_projection_subagents (subagent_id, thread_id, parent_node_id, provider, child_thread_id, origin, status, updated_at, payload_json)
             VALUES ('remote-1', 't-open', 'node-r1', 'claude', NULL, 'app_owned', 'running', '2026-12-25T11:59:00.000Z',
                     '{"status":"running","result":null,"remoteChild":{"environmentId":"peer-ok"}}'),
                    ('remote-2', 't-open', 'node-r2', 'claude', NULL, 'app_owned', 'running', '2026-12-25T11:59:00.000Z',
                     '{"status":"running","result":null,"remoteChild":{"environmentId":"peer-down"}}')`,
          );
        });
      };

      // Baseline BEFORE partial indexes: 0-open state full-scans runs & provider_sessions and scans all
      // provider_native subagents with child_thread_id IS NULL (~24,500 rows read).
      const baselineZero = measureBaselineRowsRead(rawSql, NOW);
      expect(baselineZero.rowsRead).toBeGreaterThanOrEqual(14_000);
      expect(baselineZero.plans[0]!.join(" ")).toContain("SCAN orchestration_v2_projection_runs");
      expect(baselineZero.plans[1]!.join(" ")).toContain("SCAN orchestration_v2_projection_provider_sessions");
      expect(baselineZero.plans[3]!.join(" ")).toContain("orchestration_v2_projection_subagents_child_thread_idx");

      // Baseline BEFORE partial indexes with open work present: still scans all settled rows.
      insertOpenWork();
      const baselineOpen = measureBaselineRowsRead(rawSql, NOW);
      expect(baselineOpen.rowsRead).toBeGreaterThanOrEqual(14_000);
      state.storage.transactionSync(() => {
        rawSql.exec("DELETE FROM orchestration_v2_projection_runs WHERE run_id LIKE 'open-%'");
        rawSql.exec(
          "DELETE FROM orchestration_v2_projection_provider_sessions WHERE provider_session_id LIKE 'open-%'",
        );
        rawSql.exec("DELETE FROM orchestration_v2_effect_outbox WHERE effect_id LIKE 'open-%'");
        rawSql.exec("DELETE FROM orchestration_v2_projection_subagents WHERE subagent_id LIKE 'remote-%'");
        rawSql.exec("DELETE FROM peer_environment_links");
      });

      // First Idle.openWork() call creates the 3 partial indexes idempotently.
      const spy = instrumentSql(rawSql);
      expect(Idle.openWork(spy.sql, NOW)).toEqual({
        openRuns: 0,
        openProviderSessions: 0,
        claimableEffects: 0,
        remoteTasksAnswering: 0,
        remoteTasksUnanswered: 0,
      });

      // Steady-state AFTER (0-open): 0 DDL statements, 0 full table scans, <10 rows read (>99.9% cut).
      spy.reset();
      expect(Idle.openWork(spy.sql, NOW)).toEqual({
        openRuns: 0,
        openProviderSessions: 0,
        claimableEffects: 0,
        remoteTasksAnswering: 0,
        remoteTasksUnanswered: 0,
      });
      const afterZeroRows = spy.totalRowsRead();
      expect(afterZeroRows).toBeLessThan(10);
      expect(afterZeroRows / baselineZero.rowsRead).toBeLessThan(0.001);
      expect(spy.log.filter((s) => /CREATE INDEX/i.test(s.query))).toHaveLength(0);

      // Verify EXPLAIN QUERY PLAN for every SELECT emitted by openWork().
      const afterPlans = spy.log
        .filter((s) => !/LIMIT 0/i.test(s.query))
        .map((s) => explain(rawSql, s.query, s.params).join(" | "));
      expect(afterPlans).toHaveLength(4);
      expect(afterPlans[0]).toContain("USING COVERING INDEX t3flare_idle_open_runs_idx");
      expect(afterPlans[1]).toContain("USING COVERING INDEX t3flare_idle_open_provider_sessions_idx");
      expect(afterPlans[2]).toContain("USING COVERING INDEX orchestration_v2_effect_outbox_claim_idx");
      expect(afterPlans[3]).toContain("USING INDEX t3flare_idle_open_remote_subagents_idx");
      for (const plan of afterPlans) {
        expect(plan).not.toMatch(/SCAN (orchestration_v2_|s\b)(?!.*USING (COVERING )?INDEX)/);
      }

      // Steady-state AFTER (open work present): EXISTS returns 0|1, openRemoteTasks distinguishes answering vs unanswered, <10 rows read.
      insertOpenWork();
      spy.reset();
      expect(Idle.openWork(spy.sql, NOW)).toEqual({
        openRuns: 1,
        openProviderSessions: 1,
        claimableEffects: 1,
        remoteTasksAnswering: 1,
        remoteTasksUnanswered: 1,
      });
      const afterOpenRows = spy.totalRowsRead();
      expect(afterOpenRows).toBeLessThan(10);
      expect(afterOpenRows / baselineOpen.rowsRead).toBeLessThan(0.001);
      expect(Idle.openRemoteTaskCount(spy.sql)).toBe(2);
    });
  });

  it("preserves UnreadableTables fail-safe on missing or renamed tables and columns and retries after recovery", async () => {
    await runInDurableObject(env.TEST_OBJECTS.getByName("idle-unreadable"), async (_instance, state) => {
      const sql = state.storage.sql as unknown as SqlStorage;

      // 1. Missing tables: throws UnreadableTables and idleVerdict refuses to reset.
      expect(() => Idle.openWork(sql, NOW)).toThrow(Idle.UnreadableTables);
      Object.assign(Idle.activity, {
        sockets: 0,
        rpcSockets: 0,
        inFlight: 0,
        adminInFlight: 0,
        idleSince: NOW.getTime() - 120_000,
      });
      const missingVerdict = Idle.idleVerdict(sql, NOW);
      expect(missingVerdict.reset).toBe(false);
      if (!missingVerdict.reset) {
        expect(missingVerdict.why).toBe("t3's tables are unreadable");
        expect(missingVerdict.unreadable).toContain("orchestration_v2_projection_runs");
      }

      // 2. Renamed column on runs: throws UnreadableTables, never swallowed or cached as ready.
      sql.exec("CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, run_status TEXT NOT NULL)");
      expect(() => Idle.openWork(sql, NOW)).toThrow(Idle.UnreadableTables);

      // 3. Fix runs, break provider_sessions column -> throws UnreadableTables naming provider_sessions.
      sql.exec("DROP TABLE orchestration_v2_projection_runs");
      sql.exec("CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, status TEXT NOT NULL)");
      sql.exec(
        "CREATE TABLE orchestration_v2_projection_provider_sessions (provider_session_id TEXT PRIMARY KEY, state TEXT NOT NULL)",
      );
      expect(() => Idle.openWork(sql, NOW)).toThrow(/orchestration_v2_projection_provider_sessions/);

      // 4. Fix provider_sessions + outbox + peer links, break subagents column -> throws UnreadableTables naming subagents.
      sql.exec("DROP TABLE orchestration_v2_projection_provider_sessions");
      sql.exec(
        "CREATE TABLE orchestration_v2_projection_provider_sessions (provider_session_id TEXT PRIMARY KEY, status TEXT NOT NULL)",
      );
      sql.exec(
        "CREATE TABLE orchestration_v2_effect_outbox (effect_id TEXT PRIMARY KEY, status TEXT, available_at TEXT)",
      );
      sql.exec("CREATE TABLE peer_environment_links (environment_id TEXT PRIMARY KEY, last_error TEXT)");
      sql.exec(
        "CREATE TABLE orchestration_v2_projection_subagents (subagent_id TEXT PRIMARY KEY, origin TEXT, payload_json TEXT)",
      );
      expect(() => Idle.openWork(sql, NOW)).toThrow(/orchestration_v2_projection_subagents/);

      // 5. Missing peer_environment_links must also throw UnreadableTables even when subagents is healthy.
      sql.exec("DROP TABLE orchestration_v2_projection_subagents");
      sql.exec(
        "CREATE TABLE orchestration_v2_projection_subagents (subagent_id TEXT PRIMARY KEY, origin TEXT, child_thread_id TEXT, payload_json TEXT)",
      );
      sql.exec("DROP TABLE peer_environment_links");
      expect(() => Idle.openWork(sql, NOW)).toThrow(/peer_environment_links/);

      // 6. After recovery, openWork succeeds and creates all 3 partial indexes.
      sql.exec("CREATE TABLE peer_environment_links (environment_id TEXT PRIMARY KEY, last_error TEXT)");
      expect(Idle.openWork(sql, NOW)).toEqual({
        openRuns: 0,
        openProviderSessions: 0,
        claimableEffects: 0,
        remoteTasksAnswering: 0,
        remoteTasksUnanswered: 0,
      });
      const indexNames = sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 't3flare_idle_%' ORDER BY name",
        )
        .toArray()
        .map((r) => r.name);
      expect(indexNames).toEqual([
        "t3flare_idle_open_provider_sessions_idx",
        "t3flare_idle_open_remote_subagents_idx",
        "t3flare_idle_open_runs_idx",
      ]);
    });
  });
});
