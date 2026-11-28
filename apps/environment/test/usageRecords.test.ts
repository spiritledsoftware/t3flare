// @effect-diagnostics globalDate:off
// t3flare's own usage records (SPI-1173): the Environment keeps what the Sessions, text generation and the model relay
// record, rolled up by quarter hour, agent, endpoint, model and session, for at most the retention window; t3's Usage page
// reads them through our scan readers, split by agent (t3's usage provider) and model (`<endpointId>/<modelId>`). A model
// with no price of its own is priced by t3's rate table.
import { DEFAULT_USAGE_RETENTION_DAYS } from "@t3flare/harness-registry";
import type { ModelEndpoints } from "@t3flare/models/endpoints";
import type { UsageEntry } from "@t3flare/models/usage";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";

import { UsageAggregator } from "t3/src/usage/usageAggregation.ts";
import { parseRateTable } from "t3/src/usage/usagePricing.ts";
import { bindEnvironmentServices, type EnvironmentServices } from "../src/agents/bindings.ts";
import { usageReader } from "../src/usage/readers.ts";
import { acceptUsage, listedModelOf, USAGE_SLOT_MS, type UsageStore, usageStore } from "../src/usage/records.ts";
import { nodeSqlStorage } from "./nodeSqlStorage.ts";

const DAY = 24 * 60 * 60 * 1000;
/** A retention the Owner set (`usageRetentionDays`), 92 days: its default is off (SPI-1386). */
const RETENTION_DAYS = 92;
const USAGE_RETENTION_MS = RETENTION_DAYS * DAY;
const NOW = Date.parse("2026-11-16T12:00:00Z");

const endpoints: ModelEndpoints = {
  revision: 3,
  endpoints: [
    {
      id: "anth",
      label: "Anthropic",
      api: "anthropic-messages",
      baseUrl: "https://api.anthropic.com",
      auth: "api-key",
      headers: {},
      models: [
        {
          id: "claude-sonnet-4-5",
          name: "Sonnet",
          reasoning: true,
          input: ["text"],
          contextWindow: 200_000,
          maxTokens: 64_000,
          cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
          known: true,
        },
        {
          id: "house-model",
          name: "House",
          reasoning: false,
          input: ["text"],
          contextWindow: 100_000,
          maxTokens: 8_000,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          known: false,
        },
      ],
    },
  ],
};

const entry = (over: Partial<UsageEntry> = {}): UsageEntry => ({
  agent: "durable",
  endpointId: "anth",
  modelId: "claude-sonnet-4-5",
  at: NOW - 60_000,
  session: "s1",
  input: 100,
  cacheRead: 1_000,
  cacheWrite: 0,
  output: 50,
  reasoning: 0,
  costUsd: 0.5,
  ...over,
});

/** t3's reader for `provider`, as the Shadow builds it, on `store`. */
const readerOn = (store: UsageStore, provider: "pi" | "codex" | "claude" | "opencode" | "antigravity") => {
  bindEnvironmentServices({ usage: store } as unknown as EnvironmentServices);
  return usageReader(provider);
};

const scanOf = (
  store: ReturnType<typeof usageStore>,
  provider: "pi" | "codex" | "claude" | "opencode" | "antigravity",
  sinceMs = NOW - DAY,
) =>
  Effect.runPromise(
    readerOn(store, provider).scan({
      instances: [],
      settings: {} as never,
      windowStartMs: sinceMs,
      retentionCutoffMs: NOW - USAGE_RETENTION_MS,
      awaitRefresh: false,
    }),
  );

describe("the Environment's usage records", () => {
  it("adds the answers of one agent, endpoint, model and session in one quarter hour together", async () => {
    const store = usageStore(nodeSqlStorage());
    expect(
      store.record(
        [entry(), entry({ input: 1, output: 2, cacheRead: 0, costUsd: 0.25 }), entry({ session: "s2" })],
        endpoints,
        NOW,
      ),
    ).toBe(3);
    const [scan] = await scanOf(store, "pi");
    expect(scan).toMatchObject({ dir: "t3flare://usage/durable", status: "ok" });
    const records = scan!.files![0]!.records;
    expect(records).toHaveLength(2);
    expect(records.find((record) => record.sessionId === "durable:s1")).toEqual({
      provider: "pi",
      timestampMs: Math.floor((NOW - 60_000) / USAGE_SLOT_MS) * USAGE_SLOT_MS,
      model: "anth/claude-sonnet-4-5",
      rateModel: "claude-sonnet-4-5",
      sessionId: "durable:s1",
      totals: {
        uncachedInputTokens: 101,
        cachedInputTokens: 1_000,
        cacheCreationTokens: 0,
        outputTokens: 52,
        reasoningTokens: 0,
      },
      reportedCostUsd: 0.75,
      speed: "standard",
      dedupeKey: null,
    });
  });

  it("splits by agent: each of t3's providers reads its own, the Durable agent, text generation and Pi (the CLI agent) under Pi", async () => {
    const store = usageStore(nodeSqlStorage());
    store.record(
      [
        entry(),
        entry({ agent: "text-generation", session: "" }),
        entry({ agent: "pi" }),
        entry({ agent: "codex" }),
        entry({ agent: "claude" }),
        entry({ agent: "opencode" }),
      ],
      endpoints,
      NOW,
    );
    const pi = await scanOf(store, "pi");
    expect(pi.map((scan) => scan.dir)).toEqual([
      "t3flare://usage/durable",
      "t3flare://usage/text-generation",
      "t3flare://usage/pi",
    ]);
    expect(pi.every((scan) => scan.files![0]!.records.every((record) => record.provider === "pi"))).toBe(true);
    for (const provider of ["codex", "claude", "opencode"] as const) {
      const scans = await scanOf(store, provider);
      expect(scans.map((scan) => scan.dir)).toEqual([`t3flare://usage/${provider}`]);
      expect(scans[0]!.files![0]!.records).toMatchObject([
        { provider, model: "anth/claude-sonnet-4-5", sessionId: `${provider}:s1` },
      ]);
    }
  });

  it("names a relayed answer's dated model by the endpoint's listed model, and prices it by the endpoint's prices", async () => {
    const store = usageStore(nodeSqlStorage());
    store.record(
      [
        entry({
          agent: "claude",
          modelId: "claude-sonnet-4-5-20250929",
          costUsd: null,
          input: 1_000_000,
          cacheRead: 0,
          output: 0,
        }),
      ],
      endpoints,
      NOW,
    );
    const [scan] = await scanOf(store, "claude");
    expect(scan!.files![0]!.records).toMatchObject([
      { model: "anth/claude-sonnet-4-5", rateModel: "claude-sonnet-4-5", reportedCostUsd: 3 },
    ]);
  });

  it("leaves a model with no price to t3's rate table, which prices it on the Usage page", async () => {
    const store = usageStore(nodeSqlStorage());
    store.record(
      [
        entry({ agent: "codex", modelId: "house-model", costUsd: null, input: 2_000_000, cacheRead: 0, output: 0 }),
        entry({ agent: "codex", modelId: "never-heard-of-it", costUsd: null, cacheRead: 0 }),
      ],
      endpoints,
      NOW,
    );
    const [scan] = await scanOf(store, "codex");
    const records = scan!.files![0]!.records;
    expect(records.every((record) => record.reportedCostUsd === null)).toBe(true);
    const aggregator = new UsageAggregator({
      timeZone: "UTC",
      sinceDay: "2026-11-16",
      untilDay: "2026-11-16",
      rates: parseRateTable({ "house-model": { input_cost_per_token: 0.000_001, output_cost_per_token: 0.000_002 } }),
    });
    for (const record of records) aggregator.add(record, scan!.dir);
    const buckets = aggregator.finish().buckets;
    expect(buckets.find((bucket) => bucket.model === "anth/house-model")).toMatchObject({
      provider: "codex",
      costUsd: 2,
      costSource: "modelPriced",
    });
    expect(buckets.find((bucket) => bucket.model === "anth/never-heard-of-it")).toMatchObject({
      costUsd: 0,
      costSource: "unpriced",
    });
  });

  it("keeps a model's records apart by endpoint: the same model on two endpoints is two models on the page", async () => {
    const store = usageStore(nodeSqlStorage());
    store.record([entry({ agent: "opencode" }), entry({ agent: "opencode", endpointId: "other" })], endpoints, NOW);
    const [scan] = await scanOf(store, "opencode");
    expect(scan!.files![0]!.records.map((record) => record.model).toSorted()).toEqual([
      "anth/claude-sonnet-4-5",
      "other/claude-sonnet-4-5",
    ]);
  });

  it("reads only the window asked for, and keeps nothing past the retention window", async () => {
    const sql = nodeSqlStorage();
    const store = usageStore(sql, { retentionDays: () => RETENTION_DAYS });
    store.record(
      [entry({ at: NOW - 3 * DAY }), entry({ at: NOW - USAGE_RETENTION_MS - DAY, session: "old" })],
      endpoints,
      NOW,
    );
    expect((await scanOf(store, "pi"))[0]!.files![0]!.records).toEqual([]);
    expect((await scanOf(store, "pi", NOW - 4 * DAY))[0]!.files![0]!.records).toHaveLength(1);
    // A record kept then, past the window now, is gone at the next write's prune.
    const later = NOW + USAGE_RETENTION_MS - 2 * DAY;
    store.record([entry({ at: later })], endpoints, later);
    expect((await scanOf(store, "pi", 0))[0]!.files![0]!.records.map((record) => record.timestampMs)).toEqual([
      Math.floor(later / USAGE_SLOT_MS) * USAGE_SLOT_MS,
    ]);
  });

  it("with the retention off (0, the default since SPI-1386), keeps every record however old, and prunes none", async () => {
    expect(DEFAULT_USAGE_RETENTION_DAYS).toBe(0);
    const sql = nodeSqlStorage();
    let days = DEFAULT_USAGE_RETENTION_DAYS;
    const store = usageStore(sql, { retentionDays: () => days });
    expect(store.record([entry({ at: NOW - 4000 * DAY, session: "old" })], endpoints, NOW)).toBe(1);
    expect(usageStore(sql).record([entry({ at: NOW - 5000 * DAY, session: "older" })], endpoints, NOW)).toBe(1);
    const later = NOW + 2 * 60 * 60_000;
    expect(store.record([entry({ at: later })], endpoints, later)).toBe(1);
    expect((await scanOf(store, "pi", 0))[0]!.files![0]!.records).toHaveLength(3);
    // Turned on: the next prune deletes what is past it.
    days = 30;
    const after = later + 2 * 60 * 60_000;
    store.record([entry({ at: after })], endpoints, after);
    expect((await scanOf(store, "pi", 0))[0]!.files![0]!.records).toHaveLength(2);
  });

  it("keeps the Owner's retention (usageRetentionDays, SPI-1323), read at each record and prune", async () => {
    const sql = nodeSqlStorage();
    let days = 365;
    const store = usageStore(sql, { retentionDays: () => days });
    // 365 days: a 200-day-old record is kept, past the page's 90 days.
    expect(store.record([entry({ at: NOW - 200 * DAY, session: "old" })], endpoints, NOW)).toBe(1);
    expect((await scanOf(store, "pi", 0))[0]!.files![0]!.records).toHaveLength(1);
    // Turned down to 30: a record older than 30 days is dropped, and the next prune deletes the 200-day-old row.
    days = 30;
    const later = NOW + 2 * 60 * 60_000;
    expect(store.record([entry({ at: later - 31 * DAY })], endpoints, later)).toBe(0);
    expect(store.record([entry({ at: later - 29 * DAY })], endpoints, later)).toBe(1);
    expect(
      (await scanOf(store, "pi", 0))[0]!.files![0]!.records.map((record) => (later - record.timestampMs) / DAY),
    ).toEqual([expect.closeTo(29, 0)]);
  });

  it("keeps every row inside the retention, however many: the retention alone bounds the table (SPI-1366)", () => {
    // 2,000 rows, each its own session, all inside the retention; one row past it. Only that one goes at the prune.
    const many = Array.from({ length: 2000 }, (_, n) =>
      entry({ at: NOW - DAY - (n % 96) * USAGE_SLOT_MS, session: `s${n}` }),
    );
    const store = usageStore(nodeSqlStorage(), { retentionDays: () => 30 });
    store.record(many, endpoints, NOW);
    expect(store.read(0)).toHaveLength(2000);
  });

  it("drops an entry the agents Worker should never send: unknown agent, no tokens, a control character", () => {
    const store = usageStore(nodeSqlStorage());
    expect(
      store.record(
        [
          { ...entry(), agent: "probe" } as never,
          entry({ input: 0, cacheRead: 0, output: 0 }),
          entry({ modelId: "a\nb" }),
          "junk" as never,
        ],
        endpoints,
        NOW,
      ),
    ).toBe(0);
  });

  it("keeps a model id of any length an endpoint may list (SPI-1365: no 200-character cut)", () => {
    const store = usageStore(nodeSqlStorage());
    expect(store.record([entry({ modelId: `vendor/${"m".repeat(500)}` })], endpoints, NOW)).toBe(1);
  });

  it("records Antigravity API-key relay usage under antigravity with ag-<hash> target ids (SPI-1462)", async () => {
    const store = usageStore(nodeSqlStorage());
    const targetId = `ag-${"a".repeat(32)}`;
    expect(
      store.record(
        [
          entry({
            agent: "antigravity",
            endpointId: targetId,
            modelId: "gemini-2.5-pro",
            costUsd: null,
            input: 1000,
            cacheRead: 200,
            output: 60,
            reasoning: 15,
          }),
        ],
        endpoints,
        NOW,
      ),
    ).toBe(1);
    const scans = await scanOf(store, "antigravity");
    expect(scans.map((scan) => scan.dir)).toEqual(["t3flare://usage/antigravity"]);
    expect(scans[0]!.files![0]!.records).toEqual([
      {
        provider: "antigravity",
        timestampMs: Math.floor((NOW - 60_000) / USAGE_SLOT_MS) * USAGE_SLOT_MS,
        model: "gemini-2.5-pro",
        rateModel: "gemini-2.5-pro",
        sessionId: "antigravity:s1",
        totals: {
          uncachedInputTokens: 1000,
          cachedInputTokens: 200,
          cacheCreationTokens: 0,
          outputTokens: 60,
          reasoningTokens: 15,
        },
        reportedCostUsd: null,
        speed: "standard",
        dedupeKey: null,
      },
    ]);
  });
});

describe("the records' times and bounds", () => {
  const slotOf = (at: number) => Math.floor(at / USAGE_SLOT_MS) * USAGE_SLOT_MS;
  const rows = async (store: ReturnType<typeof usageStore>) => (await scanOf(store, "pi", 0))[0]!.files![0]!.records;

  it("rolls up by quarter hour: the slot's first and last moment share a row, the next moment starts one", async () => {
    const store = usageStore(nodeSqlStorage());
    const slot = slotOf(NOW - DAY);
    store.record(
      [entry({ at: slot }), entry({ at: slot + USAGE_SLOT_MS - 1 }), entry({ at: slot + USAGE_SLOT_MS })],
      endpoints,
      NOW,
    );
    expect((await rows(store)).map((record) => [record.timestampMs, record.totals.outputTokens])).toEqual([
      [slot, 100],
      [slot + USAGE_SLOT_MS, 50],
    ]);
  });

  it("puts a record in its quarter hour, by the clock: 12:14:59 in 12:00's, 12:15:00 in 12:15's", async () => {
    const store = usageStore(nodeSqlStorage());
    store.record(
      [entry({ at: Date.parse("2026-11-16T11:14:59.999Z") }), entry({ at: Date.parse("2026-11-16T11:15:00Z") })],
      endpoints,
      NOW,
    );
    expect((await rows(store)).map((record) => new Date(record.timestampMs).toISOString())).toEqual([
      "2026-11-16T11:00:00.000Z",
      "2026-11-16T11:15:00.000Z",
    ]);
  });

  it("reads from the start of the quarter hour the window starts in", async () => {
    const store = usageStore(nodeSqlStorage());
    store.record([entry({ at: Date.parse("2026-11-16T11:01:00Z") })], endpoints, NOW);
    expect((await scanOf(store, "pi", Date.parse("2026-11-16T11:10:00Z")))[0]!.files![0]!.records).toHaveLength(1);
    expect((await scanOf(store, "pi", Date.parse("2026-11-16T11:15:00Z")))[0]!.files![0]!.records).toHaveLength(0);
  });

  it("keeps an entry inside the retention window and up to an hour ahead of the clock, and drops the rest", () => {
    const store = usageStore(nodeSqlStorage(), { retentionDays: () => RETENTION_DAYS });
    expect(
      store.record(
        [entry({ at: NOW - USAGE_RETENTION_MS + 60_000 }), entry({ at: NOW + 30 * 60_000 })],
        endpoints,
        NOW,
      ),
    ).toBe(2);
    expect(
      store.record(
        [entry({ at: NOW - USAGE_RETENTION_MS - 60_000 }), entry({ at: NOW + 2 * 60 * 60_000 })],
        endpoints,
        NOW,
      ),
    ).toBe(0);
  });

  it("kept 92 days, keeps more than the page's widest range (90 days)", () => {
    const store = usageStore(nodeSqlStorage(), { retentionDays: () => RETENTION_DAYS });
    expect(store.record([entry({ at: NOW - 91 * DAY })], endpoints, NOW)).toBe(1);
    expect(store.record([entry({ at: NOW - 93 * DAY })], endpoints, NOW)).toBe(0);
  });

  it("prunes at most once an hour", async () => {
    // A day kept: a row 23.5 hours old is kept, and it passes the day 59 minutes later, before the next prune.
    const store = usageStore(nodeSqlStorage(), { retentionDays: () => 1 });
    store.record([entry({ at: NOW - 23.5 * 60 * 60_000 })], endpoints, NOW);
    store.record([entry({ at: NOW + 59 * 60_000 })], endpoints, NOW + 59 * 60_000);
    // Within the hour: kept past the retention.
    expect(await rows(store)).toHaveLength(2);
    // An hour after the last prune: pruned again.
    store.record([entry({ at: NOW + 60 * 60_000 })], endpoints, NOW + 60 * 60_000);
    expect((await rows(store)).map((record) => record.timestampMs).sort((a, b) => a - b)).toEqual([
      slotOf(NOW + 59 * 60_000),
      slotOf(NOW + 60 * 60_000),
    ]);
  });

  it("reports a table it cannot read as a failed source, never a failed page", async () => {
    const broken = {
      record: () => 0,
      read: () => {
        throw new Error("SQLITE_CORRUPT");
      },
    };
    const scans = await Effect.runPromise(
      readerOn(broken, "pi").scan({
        instances: [],
        settings: {} as never,
        windowStartMs: 0,
        retentionCutoffMs: 0,
        awaitRefresh: false,
      }),
    );
    expect(scans.map((scan) => [scan.dir, scan.status, scan.files])).toEqual([
      ["t3flare://usage/durable", "failed", null],
      ["t3flare://usage/text-generation", "failed", null],
      ["t3flare://usage/pi", "failed", null],
    ]);
  });
});

describe("a dated model's listed one", () => {
  const listed = (...ids: Array<string>) => ids.map((id) => ({ ...endpoints.endpoints[0]!.models[0]!, id }));
  it("is the listed id a date follows, and never another model's prefix", () => {
    expect(listedModelOf(listed("claude-sonnet-4-5"), "claude-sonnet-4-5-20250929")?.id).toBe("claude-sonnet-4-5");
    expect(listedModelOf(listed("gpt-5"), "gpt-5-2025-08-07")?.id).toBe("gpt-5");
    expect(listedModelOf(listed("gpt-5"), "gpt-5-mini")).toBeUndefined();
    expect(listedModelOf(listed("gpt-5"), "gpt-5-mini-2025-08-07")).toBeUndefined();
    expect(listedModelOf(listed("gpt-5"), "gpt-5-2025")).toBeUndefined();
    expect(listedModelOf(listed("gpt-5", "gpt-5-mini"), "gpt-5-mini")?.id).toBe("gpt-5-mini");
  });
});

// The page reads t3flare's own records alone: every endpoint's records are kept, Commissary's included.
describe("every endpoint's records, counted once, ours", () => {
  const two: ModelEndpoints = {
    revision: 7,
    endpoints: [
      { ...endpoints.endpoints[0]!, id: "comm" },
      { ...endpoints.endpoints[0]!, id: "mine" },
      { ...endpoints.endpoints[0]!, id: "open", auth: "none" },
    ],
  };

  it("keeps every endpoint's records, and stores what it keeps", async () => {
    const store = usageStore(nodeSqlStorage());
    const answer = acceptUsage(
      { entries: [entry({ endpointId: "comm" }), entry({ endpointId: "mine" }), entry({ endpointId: "open" })] },
      { store, endpoints: two, now: () => NOW },
    );
    expect(answer).toEqual({ kept: 3 });
    expect((await scanOf(store, "pi"))[0]!.files![0]!.records.map((record) => record.model).sort()).toEqual([
      "comm/claude-sonnet-4-5",
      "mine/claude-sonnet-4-5",
      "open/claude-sonnet-4-5",
    ]);
  });

  it("reads at most MAX_USAGE_ENTRIES of one call, and nothing of junk", () => {
    const store = usageStore(nodeSqlStorage());
    expect(
      acceptUsage(
        { entries: Array.from({ length: 100 }, () => entry({ endpointId: "mine" })) },
        { store, endpoints: two, now: () => NOW },
      ),
    ).toEqual({ kept: 64 });
    expect(acceptUsage("junk", { store, endpoints: two, now: () => NOW })).toEqual({ kept: 0 });
  });

  it("shows a turn on any endpoint once on the page, from our records alone", async () => {
    const store = usageStore(nodeSqlStorage());
    bindEnvironmentServices({ usage: store } as unknown as EnvironmentServices);
    acceptUsage(
      { entries: [entry({ agent: "claude", endpointId: "comm" }), entry({ agent: "claude", endpointId: "mine" })] },
      { store, endpoints: two, now: () => NOW },
    );
    const scans = await Effect.runPromise(
      usageReader("claude").scan({
        instances: [],
        settings: {} as never,
        windowStartMs: NOW - DAY,
        retentionCutoffMs: 0,
        awaitRefresh: true,
      }),
    );
    const records = scans.flatMap((scan) =>
      (scan.files ?? []).flatMap((file) => file.records.map((record) => `${scan.dir} ${record.model}`)),
    );
    expect(records.sort()).toEqual([
      "t3flare://usage/claude comm/claude-sonnet-4-5",
      "t3flare://usage/claude mine/claude-sonnet-4-5",
    ]);
  });
});
