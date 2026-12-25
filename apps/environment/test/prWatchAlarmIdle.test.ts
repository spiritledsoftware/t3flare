// T3F-12: PR-watch-only alarm wakes use a 15 s idle hold (down from 60 s) and skip #pokeBuilder, while
// reverting immediately to the full configured idleAfterSeconds on any real HTTP/WS/RPC activity.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    readonly ctx: unknown;
    readonly env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

vi.mock("../src/runtime.ts", () => ({
  boot: vi.fn(async () => ({
    fetch: async () => new Response("ok"),
    run: async () => [],
    context: undefined,
    dispose: async () => {},
    bootstrapSeeded: false,
    commandReady: async () => {},
  })),
}));

import { EnvironmentDO } from "../src/environmentDO.ts";
import { ENVIRONMENT_KEY } from "../src/harness/store.ts";
import * as Idle from "../src/host/idle.ts";
import { nodeSqlStorage, nodeTransaction } from "./nodeSqlStorage.ts";

const createT3Tables = (sql: ReturnType<typeof nodeSqlStorage>) => {
  sql.db.exec(`
    CREATE TABLE orchestration_v2_projection_runs (id TEXT PRIMARY KEY, status TEXT NOT NULL);
    CREATE TABLE orchestration_v2_projection_provider_sessions (id TEXT PRIMARY KEY, status TEXT NOT NULL);
    CREATE TABLE orchestration_v2_effect_outbox (id TEXT PRIMARY KEY, status TEXT NOT NULL, available_at TEXT NOT NULL);
    CREATE TABLE orchestration_v2_projection_subagents (id TEXT PRIMARY KEY, origin TEXT NOT NULL, child_thread_id TEXT, payload_json TEXT NOT NULL);
    CREATE TABLE peer_environment_links (environment_id TEXT PRIMARY KEY, last_error TEXT);
    CREATE TABLE scheduled_tasks (id TEXT PRIMARY KEY, enabled INTEGER NOT NULL, next_run_at TEXT);
    CREATE TABLE orchestration_v2_projection_threads (id TEXT PRIMARY KEY, archived_at TEXT, deleted_at TEXT, payload_json TEXT NOT NULL);
  `);
};

const makeHarness = (options: { readonly idleAfterSeconds?: number } = {}) => {
  const sql = nodeSqlStorage();
  createT3Tables(sql);
  const asyncStore = new Map<string, unknown>();
  const kvStore = new Map<string, unknown>();
  kvStore.set(ENVIRONMENT_KEY, {
    revision: 1,
    settings: { idleAfterSeconds: options.idleAfterSeconds ?? 60 },
  });
  // Push sweep far into the future so alarm() tests focus on t3 due work.
  kvStore.set("t3flare:next-sweep", Date.now() + 24 * 60 * 60_000);
  let alarmAt: number | null = null;
  const pendingWaitUntils: Array<Promise<unknown>> = [];
  const builderPoke = vi.fn(async ({ reason }: { readonly reason: string }) => ({
    state: "idle",
    reason,
    at: Date.now(),
  }));

  const kv = {
    get: <T>(key: string): T | undefined => {
      const v = kvStore.get(key);
      return v === undefined ? undefined : (structuredClone(v) as T);
    },
    put: <T>(key: string, value: T) => {
      kvStore.set(key, structuredClone(value));
    },
    delete: (key: string) => kvStore.delete(key),
    list: () => new Map(kvStore),
  };

  const ctx = {
    id: { toString: () => "env-test-id" },
    storage: {
      sql,
      kv,
      transactionSync: nodeTransaction(sql),
      get: async <T>(key: string): Promise<T | undefined> => {
        const v = asyncStore.get(key);
        return v === undefined ? undefined : (structuredClone(v) as T);
      },
      put: async <T>(key: string, value: T) => {
        asyncStore.set(key, structuredClone(value));
      },
      delete: async (key: string) => asyncStore.delete(key),
      getAlarm: async () => alarmAt,
      setAlarm: async (at: number | Date) => {
        alarmAt = typeof at === "number" ? at : at.getTime();
      },
      deleteAlarm: async () => {
        alarmAt = null;
      },
      sync: async () => {},
    },
    waitUntil: (promise: Promise<unknown>) => {
      pendingWaitUntils.push(promise);
    },
    abort: vi.fn(),
    getWebSockets: () => [],
    setWebSocketAutoResponse: () => {},
    exports: {},
  };

  const env = {
    T3FLARE_CREDENTIALS_KEY: "k".repeat(44),
    WORKSPACES: {
      idFromName: (name: string) => name,
      get: () => ({ builderPoke }),
    },
  };

  const environment = new EnvironmentDO(ctx as never, env as never);
  return {
    environment,
    sql,
    kvStore,
    builderPoke,
    flushWaitUntils: async () => {
      await Promise.allSettled(pendingWaitUntils.splice(0));
    },
  };
};

const insertWatchedPr = (sql: ReturnType<typeof nodeSqlStorage>, threadId = "thread-1") => {
  sql.db
    .prepare(`INSERT INTO orchestration_v2_projection_threads (id, deleted_at, payload_json) VALUES (?, NULL, ?)`)
    .run(
      threadId,
      JSON.stringify({ pullRequests: [{ url: "https://github.com/o/r/pull/1", watch: { active: true } }] }),
    );
};

describe("T3F-12: PR-watch-only alarm wake idle hold and Builder poke suppression", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-25T12:00:00.000Z"));
  });

  afterEach(async () => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  const advanceClock = (ms: number) => {
    vi.setSystemTime(Date.now() + ms);
  };

  it("caps PR-watch-only alarm wakes to 15 s idle hold and skips #pokeBuilder", async () => {
    const { environment, sql, kvStore, builderPoke, flushWaitUntils } = makeHarness({ idleAfterSeconds: 60 });
    insertWatchedPr(sql);
    kvStore.set(Idle.PR_WATCH_WAKE_KEY, Date.now());

    await environment.alarm();
    await flushWaitUntils();

    expect(environment.lastBoot?.trigger).toBe("alarm-pr-watch");
    expect(builderPoke).toHaveBeenCalledTimes(0);

    // Still held at 14.999 s so PullRequestWatchReactor.start()'s async sweep is never cut short.
    advanceClock(Idle.PR_WATCH_ALARM_IDLE_AFTER_MS - 1);
    const beforeCap = await environment.checkIdle();
    expect(beforeCap.reset).toBe(false);
    expect("why" in beforeCap ? beforeCap.why : undefined).toBe("not idle long enough");

    // Transitions to idle reset at 15 s (down from 60 s, -75% active hold).
    advanceClock(1);
    const atCap = await environment.checkIdle();
    expect(atCap.reset).toBe(true);

    await environment.stopRuntime();
  });

  it("reverts to full configured idleAfterSeconds when real HTTP/WS activity arrives during the 15 s window", async () => {
    for (const [label, triggerActivity] of [
      ["activityTouched", () => Idle.activityTouched()],
      [
        "requestStarted/Ended",
        () => {
          Idle.requestStarted();
          Idle.requestEnded();
        },
      ],
      [
        "rpcSocketOpened",
        () => {
          Idle.rpcSocketOpened();
          Idle.rpcSocketClosed();
        },
      ],
    ] as const) {
      const { environment, sql, kvStore, flushWaitUntils } = makeHarness({ idleAfterSeconds: 60 });
      insertWatchedPr(sql);
      kvStore.set(Idle.PR_WATCH_WAKE_KEY, Date.now());

      await environment.alarm();
      await flushWaitUntils();
      expect(environment.lastBoot?.trigger, label).toBe("alarm-pr-watch");

      // Real activity arrives 5 s into the PR-watch wake.
      advanceClock(5_000);
      triggerActivity();

      // At 15 s after the activity (and even 59.999 s), the DO stays awake for the full 60 s configured hold.
      advanceClock(Idle.PR_WATCH_ALARM_IDLE_AFTER_MS);
      expect((await environment.checkIdle()).reset, `${label} at 15 s`).toBe(false);

      advanceClock(60_000 - Idle.PR_WATCH_ALARM_IDLE_AFTER_MS - 1);
      expect((await environment.checkIdle()).reset, `${label} at 59.999 s`).toBe(false);

      advanceClock(1);
      expect((await environment.checkIdle()).reset, `${label} at 60 s`).toBe(true);

      await environment.stopRuntime();
    }
  });

  it("keeps full 60 s idle hold on non-PR-watch alarm wakes while still skipping #pokeBuilder", async () => {
    const { environment, sql, kvStore, builderPoke, flushWaitUntils } = makeHarness({ idleAfterSeconds: 60 });
    insertWatchedPr(sql);
    kvStore.set(Idle.PR_WATCH_WAKE_KEY, Date.now());
    // Outbox effect is also due now -> not PR-watch-only.
    sql.db
      .prepare(`INSERT INTO orchestration_v2_effect_outbox (id, status, available_at) VALUES (?, 'pending', ?)`)
      .run("eff-1", new Date(Date.now()).toISOString());

    await environment.alarm();
    await flushWaitUntils();

    expect(environment.lastBoot?.trigger).toBe("alarm");
    expect(builderPoke).toHaveBeenCalledTimes(0);

    // Clear the outbox effect so openWork is empty, then confirm the 60 s hold applies (not 15 s).
    sql.db.prepare(`DELETE FROM orchestration_v2_effect_outbox`).run();
    advanceClock(Idle.PR_WATCH_ALARM_IDLE_AFTER_MS);
    expect((await environment.checkIdle()).reset).toBe(false);

    advanceClock(60_000 - Idle.PR_WATCH_ALARM_IDLE_AFTER_MS - 1);
    expect((await environment.checkIdle()).reset).toBe(false);

    advanceClock(1);
    expect((await environment.checkIdle()).reset).toBe(true);

    await environment.stopRuntime();
  });

  it("treats future non-PR-watch sources as not due and still classifies the wake as alarm-pr-watch", async () => {
    const { environment, sql, kvStore, builderPoke, flushWaitUntils } = makeHarness({ idleAfterSeconds: 60 });
    insertWatchedPr(sql);
    kvStore.set(Idle.PR_WATCH_WAKE_KEY, Date.now());
    // Scheduled task is 1 hour in the future, so pullRequestWatch is the sole due source.
    sql.db
      .prepare(`INSERT INTO scheduled_tasks (id, enabled, next_run_at) VALUES (?, 1, ?)`)
      .run("task-future", new Date(Date.now() + 60 * 60_000).toISOString());

    await environment.alarm();
    await flushWaitUntils();

    expect(environment.lastBoot?.trigger).toBe("alarm-pr-watch");
    expect(builderPoke).toHaveBeenCalledTimes(0);

    await environment.stopRuntime();
  });

  it("still calls #pokeBuilder normally on non-alarm boots (request, ws-wake, mcp)", async () => {
    for (const trigger of ["request", "ws-wake", "mcp"] as const) {
      const { environment, builderPoke, flushWaitUntils } = makeHarness({ idleAfterSeconds: 60 });

      await environment.boot(trigger);
      await flushWaitUntils();

      expect(environment.lastBoot?.trigger).toBe(trigger);
      expect(builderPoke).toHaveBeenCalledTimes(1);
      expect(builderPoke).toHaveBeenCalledWith({ reason: "the Environment booted" });

      await environment.stopRuntime();
    }
  });
});
