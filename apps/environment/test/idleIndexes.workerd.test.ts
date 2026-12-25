// Idle query index alignment on real DO SQLite: watchedPullRequests() and nextDue() must hit t3's existing partial
// indexes (Migrations 124 and 140) instead of scanning every thread row, while preserving edge-case and fail-safe semantics.
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type { SqlStorage as WorkersSqlStorage } from "@cloudflare/workers-types/index.ts";
import { describe, expect, it } from "vitest";

import { UnreadableTables, nextDue, watchedPullRequests } from "../src/host/idle.ts";

declare global {
  namespace Cloudflare {
    interface Env {
      readonly TEST_OBJECTS: DurableObjectNamespace;
    }
  }
}

interface RecordedQuery {
  readonly query: string;
  readonly rowsRead: number;
  readonly plan: Array<string>;
}

const createThreadsSchema = (sql: SqlStorage) => {
  sql.exec(`
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      default_provider TEXT NOT NULL,
      runtime_mode TEXT NOT NULL,
      interaction_mode TEXT NOT NULL,
      active_provider_thread_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      archived_at TEXT,
      deleted_at TEXT,
      payload_json TEXT NOT NULL
    )
  `);
  // Migration 124: PullRequestThreadIndex
  sql.exec(`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_pull_requests_idx
    ON orchestration_v2_projection_threads(updated_at, thread_id, archived_at)
    WHERE deleted_at IS NULL
      AND (CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.pullRequests[0]') END) IS NOT NULL
  `);
  // Migration 140: LimitRecoveryWakeIndex
  sql.exec(`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_limit_recovery_wake_idx
    ON orchestration_v2_projection_threads(
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.limitRecovery.resetAt') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.snoozedUntil') END
    )
    WHERE deleted_at IS NULL
      AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.limitRecovery.autoResume') END = 1
  `);
  sql.exec("CREATE TABLE orchestration_v2_effect_outbox (effect_id TEXT, status TEXT, available_at TEXT)");
  sql.exec("CREATE TABLE scheduled_tasks (task_id TEXT, enabled INTEGER, next_run_at TEXT)");
};

const insertThread = (
  sql: SqlStorage,
  id: string,
  payloadJson: string,
  options: { readonly archivedAt?: string | null; readonly deletedAt?: string | null } = {},
) => {
  sql.exec(
    `INSERT INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json)
     VALUES (?, 'proj-1', 'Thread', 'codex', 'auto', 'default', NULL, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', ?, ?, ?)`,
    id,
    options.archivedAt ?? null,
    options.deletedAt ?? null,
    payloadJson,
  );
};

const instrument = (sql: SqlStorage): { readonly sql: WorkersSqlStorage; readonly recorded: Array<RecordedQuery> } => {
  const recorded: Array<RecordedQuery> = [];
  const wrapped = new Proxy(sql, {
    get: (target, key) =>
      key === "exec"
        ? (query: string, ...bindings: Array<unknown>) => {
            const plan = target
              .exec(`EXPLAIN QUERY PLAN ${query}`, ...bindings)
              .toArray()
              .map((row) => String(row.detail));
            const cursor = target.exec(query, ...bindings);
            return new Proxy(cursor, {
              get: (inner, name) =>
                name === "toArray"
                  ? () => {
                      const rows = inner.toArray();
                      recorded.push({ query, rowsRead: inner.rowsRead, plan });
                      return rows;
                    }
                  : Reflect.get(inner, name, inner),
            });
          }
        : Reflect.get(target, key, target),
  });
  return { sql: wrapped as unknown as WorkersSqlStorage, recorded };
};

describe("Idle thread queries use partial indexes on DO SQLite", () => {
  it("uses Migration 124 and 140 partial/covering indexes and reads <= 5 rows across 2,000+ threads", async () => {
    await runInDurableObject(env.TEST_OBJECTS.getByName("idle-indexes-perf"), async (_instance, state) => {
      const rawSql = state.storage.sql;
      createThreadsSchema(rawSql);

      // Seed 2,000 non-watched / archived threads + 2 watched/rate-limited threads.
      state.storage.transactionSync(() => {
        for (let i = 0; i < 1500; i++) {
          insertThread(rawSql, `plain-${i}`, JSON.stringify({ id: `plain-${i}`, pullRequests: [] }));
        }
        for (let i = 0; i < 500; i++) {
          insertThread(
            rawSql,
            `archived-${i}`,
            JSON.stringify({ id: `archived-${i}`, archivedAt: "2026-12-02T00:00:00Z", pullRequests: [] }),
            { archivedAt: "2026-12-02T00:00:00Z" },
          );
        }
        insertThread(
          rawSql,
          "watched-1",
          JSON.stringify({
            id: "watched-1",
            pullRequests: [{ url: "https://github.com/org/repo/pull/1", watch: { enabled: true } }],
          }),
        );
        insertThread(
          rawSql,
          "limited-1",
          JSON.stringify({
            id: "limited-1",
            limitRecovery: { autoResume: true, resetAt: "2026-12-25T13:00:00.000Z" },
          }),
        );
      });

      const now = new Date("2026-12-25T12:00:00.000Z");
      const prWatchWakeAt = Date.parse("2026-12-25T12:15:00.000Z");

      const prMeter = instrument(rawSql);
      expect(watchedPullRequests(prMeter.sql)).toBe(1);
      expect(prMeter.recorded).toHaveLength(1);
      const prQuery = prMeter.recorded[0]!;
      expect(prQuery.plan.join("\n")).toContain("orchestration_v2_projection_threads_pull_requests_idx");
      expect(prQuery.plan.some((line) => /^SCAN (t|orchestration_v2_projection_threads)$/.test(line))).toBe(false);
      expect(prQuery.rowsRead).toBeLessThanOrEqual(5);

      const dueMeter = instrument(rawSql);
      const due = nextDue(dueMeter.sql, now, prWatchWakeAt);
      expect(due.sources.usageLimitResets).toBe("2026-12-25T13:00:00.000Z");
      expect(due.sources.pullRequestWatch).toBe("2026-12-25T12:15:00.000Z");
      expect(due.at?.toISOString()).toBe("2026-12-25T12:15:00.000Z");

      const threadQueries = dueMeter.recorded.filter((q) => q.query.includes("orchestration_v2_projection_threads"));
      expect(threadQueries).toHaveLength(2);
      const [limitQuery, hasPrQuery] = threadQueries;
      expect(limitQuery!.plan.join("\n")).toMatch(
        /USING (?:COVERING )?INDEX orchestration_v2_projection_threads_limit_recovery_wake_idx/,
      );
      expect(limitQuery!.plan.some((line) => /^SCAN (t|orchestration_v2_projection_threads)$/.test(line))).toBe(false);
      expect(limitQuery!.rowsRead).toBeLessThanOrEqual(5);

      expect(hasPrQuery!.plan.join("\n")).toContain("orchestration_v2_projection_threads_pull_requests_idx");
      expect(hasPrQuery!.plan.some((line) => /^SCAN (t|orchestration_v2_projection_threads)$/.test(line))).toBe(false);
      expect(hasPrQuery!.rowsRead).toBeLessThanOrEqual(5);
    });
  });

  it("preserves PR watch, limit-recovery, and corrupt-JSON edge cases", async () => {
    await runInDurableObject(env.TEST_OBJECTS.getByName("idle-indexes-edges"), async (_instance, state) => {
      const rawSql = state.storage.sql;
      createThreadsSchema(rawSql);

      // PR watch edge cases
      insertThread(rawSql, "pr-empty", JSON.stringify({ pullRequests: [] }));
      insertThread(rawSql, "pr-null-entry", JSON.stringify({ pullRequests: [null] }));
      insertThread(
        rawSql,
        "pr-multi",
        JSON.stringify({ pullRequests: [{ watch: null }, { watch: { enabled: true } }] }),
      );
      insertThread(rawSql, "pr-object", JSON.stringify({ pullRequests: { "0": { watch: { enabled: true } } } }));
      insertThread(
        rawSql,
        "pr-archived",
        JSON.stringify({ archivedAt: "2026-12-01T00:00:00Z", pullRequests: [{ watch: { enabled: true } }] }),
        { archivedAt: "2026-12-01T00:00:00Z" },
      );
      insertThread(rawSql, "pr-deleted", JSON.stringify({ pullRequests: [{ watch: { enabled: true } }] }), {
        deletedAt: "2026-12-01T00:00:00Z",
      });
      insertThread(rawSql, "corrupt-json", "{not-valid-json");

      // Limit recovery edge cases: true and 1 match, "1" does not
      insertThread(
        rawSql,
        "limit-bool",
        JSON.stringify({ limitRecovery: { autoResume: true, resetAt: "2026-12-25T14:00:00.000Z" } }),
      );
      insertThread(
        rawSql,
        "limit-num",
        JSON.stringify({ limitRecovery: { autoResume: 1 }, snoozedUntil: "2026-12-25T13:30:00.000Z" }),
      );
      insertThread(
        rawSql,
        "limit-str",
        JSON.stringify({ limitRecovery: { autoResume: "1", resetAt: "2026-12-25T12:05:00.000Z" } }),
      );

      const sql = rawSql as unknown as WorkersSqlStorage;
      expect(watchedPullRequests(sql)).toBe(1);

      const now = new Date("2026-12-25T12:00:00.000Z");
      const due = nextDue(sql, now, Date.parse("2026-12-25T15:00:00.000Z"));
      expect(due.sources.usageLimitResets).toBe("2026-12-25T13:30:00.000Z");
      expect(due.sources.pullRequestWatch).toBe("2026-12-25T15:00:00.000Z");
      expect(due.at?.toISOString()).toBe("2026-12-25T13:30:00.000Z");
    });
  });

  it("throws UnreadableTables when required tables or columns are missing", async () => {
    await runInDurableObject(env.TEST_OBJECTS.getByName("idle-indexes-unreadable"), async (_instance, state) => {
      const rawSql = state.storage.sql;
      rawSql.exec("CREATE TABLE orchestration_v2_effect_outbox (effect_id TEXT, status TEXT, available_at TEXT)");
      rawSql.exec("CREATE TABLE scheduled_tasks (task_id TEXT, enabled INTEGER, next_run_at TEXT)");
      // Missing archived_at column on threads table
      rawSql.exec(
        "CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, payload_json TEXT, deleted_at TEXT)",
      );

      const sql = rawSql as unknown as WorkersSqlStorage;
      expect(() => watchedPullRequests(sql)).toThrow(UnreadableTables);
      expect(() => nextDue(sql, new Date("2026-12-25T12:00:00.000Z"))).toThrow(UnreadableTables);
    });
  });
});
