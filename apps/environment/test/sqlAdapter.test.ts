// The DO SQLite adapter's rewrites, checked for equal results against Node's SQLite (which has none of DO
// SQLite's limits, so the original and the rewritten statement can both run).
import { describe, expect, it } from "vitest";

import {
  MAX_BOUND_PARAMETERS,
  adaptedExec,
  inlineParameters,
  materializeCtes,
  rewriteCompoundSelects,
  rewriteLongAccentGlobs,
  splitLongCharClassGlobs,
  splitWith,
  sqlLiteral,
} from "../src/platform/sqlAdapter.ts";
import { nodeSqlStorage } from "./nodeSqlStorage.ts";
import {
  FOD_NON_NFD_ACCENTED_GLOB,
  PELICAN_LONG_GLOB,
  RESUME_ACCENTED_GLOB,
  SHORT_GLOB,
  THREAD_SEARCH_SCAN_QUERY,
  THREAD_SEARCH_SEED_SQL,
  UNACCENTED_MESSAGE_SQL,
} from "./threadSearchGlobFixture.ts";

const rows = (sql: ReturnType<typeof nodeSqlStorage>, query: string, ...params: Array<unknown>) =>
  Array.from(sql.exec(query, ...params).raw());

const seeded = () => {
  const sql = nodeSqlStorage();
  sql.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, kind TEXT, label TEXT)");
  for (let id = 1; id <= 40; id++)
    sql.exec("INSERT INTO items (id, kind, label) VALUES (?, ?, ?)", id, `k${id % 7}`, `it's ${id}`);
  return sql;
};

describe("sqlLiteral and inlineParameters", () => {
  it("escapes strings, numbers, booleans, nulls and blobs", () => {
    expect(sqlLiteral("it's")).toBe("'it''s'");
    expect(sqlLiteral(3)).toBe("3");
    expect(sqlLiteral(10n)).toBe("10");
    expect(sqlLiteral(true)).toBe("1");
    expect(sqlLiteral(null)).toBe("NULL");
    expect(sqlLiteral(new Uint8Array([0, 255]))).toBe("X'00ff'");
    expect(() => sqlLiteral(Number.NaN)).toThrow();
  });

  it("replaces placeholders but not question marks in strings or comments", () => {
    expect(inlineParameters("SELECT '?', ? -- why?\n, ? /* ? */", [1, "a'b"])).toBe(
      "SELECT '?', 1 -- why?\n, 'a''b' /* ? */",
    );
    expect(() => inlineParameters("SELECT ?, ?", [1])).toThrow("More placeholders");
    expect(() => inlineParameters("SELECT ?", [1, 2])).toThrow("More parameters");
  });

  it("returns the same rows inlined as bound, above the parameter limit", () => {
    const sql = seeded();
    const ids = Array.from({ length: MAX_BOUND_PARAMETERS + 20 }, (_, i) => i + 1);
    const query = `SELECT id, label FROM items WHERE id IN (${ids.map(() => "?").join(", ")}) ORDER BY id`;
    expect(rows(sql, inlineParameters(query, ids))).toEqual(rows(sql, query, ...ids));
    expect(Array.from(adaptedExec(sql, query, ids).raw())).toHaveLength(40);
  });
});

describe("rewriteCompoundSelects", () => {
  const union = (n: number, op = "UNION ALL") =>
    Array.from({ length: n }, (_, i) => `SELECT id, label FROM items WHERE kind = 'k${i % 7}'`).join(` ${op} `);

  it("leaves compounds of up to five terms alone", () => {
    expect(rewriteCompoundSelects(union(5))).toBe(union(5));
  });

  it.each([6, 25])("regroups %i terms into subqueries of at most five, with equal results", (n) => {
    const sql = seeded();
    const query = `${union(n)} ORDER BY id LIMIT 30`;
    const rewritten = rewriteCompoundSelects(query);
    expect(rewritten).not.toBe(query);
    for (const level of rewritten.split(/\(|\)/)) {
      expect((level.match(/\bUNION\b/g) ?? []).length).toBeLessThanOrEqual(4);
    }
    expect(rows(sql, rewritten)).toEqual(rows(sql, query));
  });

  it("keeps a leading WITH and mixes of UNION and UNION ALL", () => {
    const sql = seeded();
    const query = `WITH small AS (SELECT * FROM items WHERE id < 20) ${Array.from({ length: 9 }, (_, i) => `SELECT id FROM small WHERE id % 9 = ${i}`).join(" UNION ")} ORDER BY id`;
    expect(rows(sql, rewriteCompoundSelects(query))).toEqual(rows(sql, query));
  });

  it("rewrites a long compound nested inside a subquery", () => {
    const sql = seeded();
    const query = `SELECT COUNT(*) AS n FROM (${union(11)})`;
    expect(rows(sql, rewriteCompoundSelects(query))).toEqual(rows(sql, query));
  });
});

describe("splitWith and materializeCtes", () => {
  it("splits a WITH statement into its CTEs and main statement", () => {
    const split = splitWith("WITH a AS NOT MATERIALIZED (SELECT 1 AS x), b AS (SELECT x FROM a) SELECT * FROM b");
    expect(split?.ctes.map((c) => c.name)).toEqual(["a", "b"]);
    expect(split?.main).toBe("SELECT * FROM b");
    expect(splitWith("WITH RECURSIVE r(n) AS (SELECT 1) SELECT * FROM r")).toBeNull();
    expect(splitWith("SELECT 1")).toBeNull();
  });

  it("returns the rows of the original statement, with CTEs read through json_each", () => {
    const sql = seeded();
    const query = `WITH
      chosen AS NOT MATERIALIZED (SELECT id, kind, label FROM items WHERE id <= 25),
      counted AS (SELECT kind, COUNT(*) AS n FROM chosen GROUP BY kind)
      SELECT c.id, c.label, counted.n FROM chosen c JOIN counted ON counted.kind = c.kind
      WHERE c.id IN (SELECT id FROM chosen WHERE id % 2 = 1)
      ORDER BY c.id`;
    const fallback = materializeCtes(sql, query);
    expect(fallback).not.toBeNull();
    expect(fallback!.columnNames).toEqual(["id", "label", "n"]);
    expect(Array.from(fallback!.raw())).toEqual(rows(sql, query));
    expect(fallback!.toArray()[0]).toEqual({ id: 1, label: "it's 1", n: 4 });
  });

  it("declines CTEs with column lists", () => {
    expect(materializeCtes(seeded(), "WITH a(x) AS (SELECT 1) SELECT * FROM a")).toBeNull();
  });

  it("substitutes CTE references only outside string literals and comments", () => {
    const sql = seeded();
    const query = `WITH chosen AS (SELECT id, kind, 'FROM chosen' AS literal FROM items WHERE id <= 3)
      SELECT c.id, c.literal, 'JOIN chosen' AS other, (SELECT COUNT(*) FROM chosen) AS n, /* FROM chosen */ 'ok' AS note
      FROM chosen c -- JOIN chosen
      ORDER BY c.id`;
    const fallback = materializeCtes(sql, query);
    expect(fallback).not.toBeNull();
    expect(Array.from(fallback!.raw())).toEqual(rows(sql, query));
  });
});

describe("splitLongCharClassGlobs and rewriteLongAccentGlobs", () => {
  it("splits >50-byte literal character-class GLOBs (unaccentedMessageSearchText) into <=50-byte OR chunks with equal results", () => {
    const query = `SELECT id, ${UNACCENTED_MESSAGE_SQL} AS text FROM messages ORDER BY id`;
    const rewritten = splitLongCharClassGlobs(query);
    expect(rewritten).not.toBe(query);
    for (const match of rewritten.matchAll(/GLOB '([^']*)'/g)) {
      expect(Buffer.byteLength(match[1]!, "utf8")).toBeLessThanOrEqual(50);
    }
    const sql = nodeSqlStorage();
    for (const stmt of THREAD_SEARCH_SEED_SQL) sql.exec(stmt);
    expect(rows(sql, rewritten)).toEqual(rows(sql, query));
    // Decomposed `re\u0301sume\u0301` (row 5, chunk 1) and `re\u0331sume` (row 8, chunk 2) both strip to `resume`.
    expect(rows(sql, rewritten)[4]).toEqual([5, "resume"]);
    expect(rows(sql, rewritten)[7]).toEqual([8, "resume"]);

    // Compound/operator/commented LHS expressions are left untouched rather than mis-split.
    const longClass = `*[${"à".repeat(30)}]*`;
    for (const unsafe of [
      `SELECT 1 WHERE a || b GLOB '${longClass}'`,
      `SELECT 1 WHERE x COLLATE NOCASE GLOB '${longClass}'`,
      `SELECT 1 WHERE col /* c */ GLOB '${longClass}'`,
      `SELECT 1 WHERE a=b GLOB '${longClass}'`,
      `SELECT 1 WHERE col NOT GLOB '${longClass}'`,
    ]) {
      expect(splitLongCharClassGlobs(unsafe), unsafe).toBe(unsafe);
    }
  });

  it("guards accentInsensitive GLOBs over 50 bytes, folds accented query tokens for ASCII filtering, and leaves unrelated SQL alone", () => {
    expect(rewriteLongAccentGlobs("SELECT * FROM items WHERE label GLOB '*foo*'")).toEqual({
      query: "SELECT * FROM items WHERE label GLOB '*foo*'",
      params: [],
    });
    const notGlob = "SELECT 1 WHERE message.text NOT GLOB json_extract(substring.value, '$.accentInsensitive')";
    expect(rewriteLongAccentGlobs(notGlob)).toEqual({ query: notGlob, params: [] });
    const inCommentOrString =
      "SELECT 'message.text GLOB json_extract(substring.value, ''$.accentInsensitive'')' -- message.text GLOB json_extract(substring.value, '$.accentInsensitive')";
    expect(rewriteLongAccentGlobs(inCommentOrString)).toEqual({ query: inCommentOrString, params: [] });

    const sql = nodeSqlStorage();
    for (const stmt of THREAD_SEARCH_SEED_SQL) sql.exec(stmt);

    // Short GLOB (<= 50 bytes): identical to original SQL.
    expect(Array.from(adaptedExec(sql, THREAD_SEARCH_SCAN_QUERY, [SHORT_GLOB]).raw())).toEqual(
      rows(sql, THREAD_SEARCH_SCAN_QUERY, SHORT_GLOB),
    );
    // ASCII query: keeps ASCII hit (1) and accented candidates (2, 3), rejects ASCII misses (4, 5, 6, 7, 8).
    expect(Array.from(adaptedExec(sql, THREAD_SEARCH_SCAN_QUERY, [PELICAN_LONG_GLOB]).raw())).toEqual([[1], [2], [3]]);
    // Accented query (`résumé`): keeps accented candidates (2, 3) plus unaccented (4) and chunk-1/chunk-2 combining-mark (5, 8) hits,
    // while still filtering non-matching ASCII rows (1, 6, 7) in SQL so LIMIT 2000 is not flooded.
    expect(Array.from(adaptedExec(sql, THREAD_SEARCH_SCAN_QUERY, [RESUME_ACCENTED_GLOB]).raw())).toEqual([
      [2],
      [3],
      [4],
      [5],
      [8],
    ]);
    // Non-NFD accented query (`fød`): folds `ø` → `o` from the pattern so ASCII `fod` (7) passes and `hello` (6) is rejected.
    expect(Array.from(adaptedExec(sql, THREAD_SEARCH_SCAN_QUERY, [FOD_NON_NFD_ACCENTED_GLOB]).raw())).toEqual([
      [2],
      [3],
      [7],
    ]);
    // Over 100 bound parameters: inlining uses the folded `bound` params, not the raw `params`.
    const extraIds = Array.from({ length: MAX_BOUND_PARAMETERS + 5 }, (_, i) => i + 1);
    const overHundredQuery = THREAD_SEARCH_SCAN_QUERY.replace(
      "WHERE NOT EXISTS",
      `WHERE messages.id IN (${extraIds.map(() => "?").join(", ")}) AND NOT EXISTS`,
    );
    expect(Array.from(adaptedExec(sql, overHundredQuery, [...extraIds, RESUME_ACCENTED_GLOB]).raw())).toEqual([
      [2],
      [3],
      [4],
      [5],
      [8],
    ]);
  });
});
