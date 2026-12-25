// @effect-diagnostics globalDate:off
// t3's passive git reads, answered without the Container while the repo has not changed (step 2a plan, section 2,
// revised in M2): every passive read the Container answers is kept with the repo's revision in computer's change log
// (`vfs_changes`) at the time it ran; the same argv, cwd, env and stdin at the same revision gets the same bytes back.
// Anything that changes the repo (an edit through the Workspace's files, a sync from the Container) moves the revision:
// the next read runs for real if the Container is running, and otherwise gets the last answer (`last`, any revision)
// patched with the write journal (`./staleReads.ts`, M3), never starting the Container.
import { REPO_ROOT } from "@t3flare/workspace-client";

import type { GitAnswerStreams } from "./gitOutput.ts";

/** A kept answer (`gitOutput.ts`); `put` keeps one given without a `cut` as whole. */
export type CachedAnswer = GitAnswerStreams;

export type RevisionScope = "git-dir" | "repo";

/** REPO_ROOT's two segments, as computer's VFS keeps them (`vfs_dirents` under the root inode, 1). */
const [ROOT_NAME, REPO_NAME] = REPO_ROOT.split("/").filter(Boolean) as [string, string];

const SCHEMAS = [
  `CREATE TABLE IF NOT EXISTS t3flare_git_reads (
  key TEXT PRIMARY KEY,
  rev INTEGER NOT NULL,
  answer TEXT NOT NULL,
  used_at INTEGER NOT NULL
)`,
  `CREATE INDEX IF NOT EXISTS t3flare_git_reads_by_used_at ON t3flare_git_reads (used_at)`,
  `CREATE TABLE IF NOT EXISTS t3flare_rev_state (
  scope TEXT PRIMARY KEY,
  global_rev INTEGER NOT NULL,
  scope_rev INTEGER NOT NULL,
  root_inode INTEGER
)`,
];

/**
 * Sanity bound (ADR-0048) guarding SQLite row reads during descending-`rev` scans of `vfs_nodes` and `vfs_changes`:
 * if more than this many newer rows sit outside the target scope (e.g., a bulk write in `/workspace/repo` before
 * `revision("git-dir")`, or a first-ever cold lookup), fall back to the scope's subtree / prefix query.
 */
const SCAN_CAP = 512;

/**
 * Advance the persisted `t3flare_rev_state.global_rev` at least every this many global writes outside the scope,
 * guarding cold-wake scan work after writes outside `/workspace/repo` (e.g., periodic `.t3flare` snapshots).
 */
const PERSIST_REV_STRIDE = 16;

/**
 * Sanity bound (ADR-0048) on directory-climb depth in `isInSubtree`, guarding stack/SQLite work on pathological
 * nesting (`visited` already breaks cycles). Exceeding it triggers a fallback to `fullSubtreeMaxNodeRev` so deep
 * paths are never silently missed.
 */
const MAX_DIR_DEPTH = 256;

/**
 * The largest answer kept, in UTF-8 bytes of its JSON. A named constraint: a Durable Object SQLite row holds 8 MiB
 * (8,388,608 bytes: Cloudflare's "Maximum string, BLOB or table row size", past which an insert throws `SQLITE_TOOBIG`);
 * 1 KiB is left for the row's key, revision and time.
 * A larger answer (a big `git log` or `git status`) is answered, just not cached.
 */
export const MAX_ANSWER_BYTES = 8 * 1024 * 1024 - 1024;

/** Minimum interval between `t3flare_git_reads.used_at` SQLite writes for the same key on passive cache hits. */
export const TOUCH_THROTTLE_MS = 5 * 60_000;

/** Maximum number of hot git read answers held in isolate memory. */
export const HOT_MAX_ENTRIES = 64;

/** Maximum combined `stdout.length + stderr.length` of a single entry kept in the in-memory hot cache (128 KiB). */
export const HOT_MAX_ENTRY_CHARS = 131_072;

/** Maximum combined `stdout.length + stderr.length` across all entries in the in-memory hot cache (2 MiB). */
export const HOT_MAX_TOTAL_CHARS = 2 * 1024 * 1024;

/**
 * The UTF-8 bytes `text` takes inside `JSON.stringify`'s output, counted without making it (SPI-1375): a quote or
 * backslash, and `\b \f \n \r \t`, take 2; another control character, or a lone surrogate, 6 (`\u00XX`); a surrogate
 * pair 4; any other unit its UTF-8 length. So an answer of control characters, up to 6 times its length in JSON, is
 * measured, never serialized only to be dropped. Stops counting once past `limit`.
 */
const jsonBytes = (text: string, limit: number): number => {
  let bytes = 0;
  for (let at = 0; at < text.length && bytes <= limit; at++) {
    const unit = text.charCodeAt(at);
    if (unit === 0x22 || unit === 0x5c || unit === 8 || unit === 9 || unit === 10 || unit === 12 || unit === 13)
      bytes += 2;
    else if (unit < 0x20) bytes += 6;
    else if (unit < 0x80) bytes += 1;
    else if (unit < 0x800) bytes += 2;
    else if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(at + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        at++;
      } else bytes += 6;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) bytes += 6;
    else bytes += 3;
  }
  return bytes;
};

/** The UTF-8 bytes of `answer`'s row (its JSON, as `put` writes it), counted without making it; past `limit`, more. */
const rowBytes = (answer: CachedAnswer & { readonly cut: number | null }, limit: number): number => {
  const frame = JSON.stringify({ ...answer, stdout: "", stderr: "" }).length;
  const stdout = jsonBytes(answer.stdout, limit - frame);
  return frame + stdout + jsonBytes(answer.stderr, limit - frame - stdout);
};

export const readKey = async (input: {
  readonly argv: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly stdin?: string | undefined;
}): Promise<string> => {
  const env = Object.entries(input.env ?? {}).toSorted(([left], [right]) => left.localeCompare(right));
  const text = JSON.stringify([input.argv, input.cwd, env, input.stdin ?? null]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
};

/**
 * Whether a read's answer is kept, by computer's exec status: one that ran to its end, whatever git's exit, never one
 * that was killed (`cancelled`: computer's name for an exit of 129, 130, 137 or 143, which a timeout's or a cancel's kill
 * gives; SPI-1364). A git that exits 129 by itself (a usage error) is not kept either, and only runs again.
 */
export const keepsAnswer = (status: string): boolean => status === "completed" || status === "failed";

interface ScopeWatermark {
  readonly global: number;
  readonly rev: number;
  readonly rootInode: number | null;
}

interface ScopeMemo {
  readonly current: ScopeWatermark;
  readonly persisted: ScopeWatermark | undefined;
}

const sameWatermark = (left: ScopeWatermark, right: ScopeWatermark): boolean =>
  left.global === right.global && left.rev === right.rev && left.rootInode === right.rootInode;

/**
 * Whether `startInode` is `scopeInode` or has `scopeInode` as an ancestor in `vfs_dirents`.
 * Returns `"overflow"` if directory depth reaches `MAX_DIR_DEPTH` so callers fall back to `fullSubtreeMaxNodeRev`.
 */
const isInSubtree = (
  sql: SqlStorage,
  startInode: number,
  scopeInode: number,
  cache: Map<number, boolean>,
): boolean | "overflow" => {
  const cached = cache.get(startInode);
  if (cached !== undefined) return cached;
  if (startInode === scopeInode) {
    cache.set(startInode, true);
    return true;
  }
  if (startInode === 1) {
    cache.set(startInode, false);
    return false;
  }
  const visited = new Set<number>([startInode]);
  const stack: Array<{ readonly inode: number; readonly depth: number }> = [{ inode: startInode, depth: 0 }];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.depth >= MAX_DIR_DEPTH) return "overflow";
    const parents = sql
      .exec<{ parent_inode: number }>("SELECT parent_inode FROM vfs_dirents WHERE child_inode = ?", current.inode)
      .toArray();
    for (const { parent_inode: parent } of parents) {
      if (parent === scopeInode || cache.get(parent) === true) {
        cache.set(startInode, true);
        return true;
      }
      if (parent === 1 || cache.get(parent) === false || visited.has(parent)) continue;
      visited.add(parent);
      stack.push({ inode: parent, depth: current.depth + 1 });
    }
  }
  for (const node of visited) cache.set(node, false);
  return false;
};

/** Full subtree fallback when >`SCAN_CAP` newer non-scope nodes exist or directory depth exceeds `MAX_DIR_DEPTH`. */
const fullSubtreeMaxNodeRev = (sql: SqlStorage, scopeInode: number): number =>
  sql
    .exec<{ rev: number | null }>(
      `WITH RECURSIVE sub(inode) AS (
         SELECT ?
         UNION
         SELECT d.child_inode FROM sub JOIN vfs_dirents d ON d.parent_inode = sub.inode
       )
       SELECT MAX(n.rev) AS rev FROM sub JOIN vfs_nodes n ON n.inode = sub.inode`,
      scopeInode,
    )
    .toArray()[0]?.rev ?? 0;

/**
 * Lazily scans a descending-`rev` index cursor (`vfs_nodes_by_rev` or `vfs_changes_by_rev`), returning the first
 * matching row's `rev`. Falls back if more than `SCAN_CAP` non-matching rows are inspected or `match` returns
 * `"fallback"`. Using cursor iteration avoids both page overshoot and $O(N^2)$ re-scanning on tied `rev`s.
 */
const scanDescRev = <Row extends { readonly rev: number }>(
  cursor: Iterable<Row>,
  match: (row: Row) => boolean | "fallback",
  fallback: () => number,
): number => {
  let checked = 0;
  for (const row of cursor) {
    const decision = match(row);
    if (decision === true) return row.rev;
    if (decision === "fallback") return fallback();
    checked++;
    if (checked >= SCAN_CAP) return fallback();
  }
  return 0;
};

/** Highest `vfs_nodes.rev > afterRev` for any inode inside `scopeInode`. */
const maxNodeRevSince = (sql: SqlStorage, scopeInode: number, afterRev: number): number => {
  const membership = new Map<number, boolean>([
    [scopeInode, true],
    [1, false],
  ]);
  return scanDescRev(
    sql.exec<{ inode: number; rev: number }>(
      "SELECT inode, rev FROM vfs_nodes WHERE rev > ? ORDER BY rev DESC",
      afterRev,
    ),
    (row) => {
      const hit = isInSubtree(sql, row.inode, scopeInode, membership);
      return hit === "overflow" ? "fallback" : hit;
    },
    () => fullSubtreeMaxNodeRev(sql, scopeInode),
  );
};

/** Highest `vfs_changes.rev > afterRev` matching `prefix` or `prefix/...`. */
const maxDeleteRevSince = (sql: SqlStorage, prefix: string, afterRev: number): number => {
  const prefixSlash = `${prefix}/`;
  return scanDescRev(
    sql.exec<{ rev: number; path: string }>(
      "SELECT rev, path FROM vfs_changes WHERE rev > ? ORDER BY rev DESC",
      afterRev,
    ),
    (row) => row.path === prefix || row.path.startsWith(prefixSlash),
    () =>
      sql
        .exec<{ rev: number | null }>(
          "SELECT MAX(rev) AS rev FROM vfs_changes WHERE rev > ? AND (path = ? OR (path >= ? AND path < ?))",
          afterRev,
          prefix,
          prefixSlash,
          `${prefix}0`,
        )
        .toArray()[0]?.rev ?? 0,
  );
};

interface HotEntry {
  readonly rev: number;
  readonly answer: CachedAnswer;
  readonly size: number;
}

const answerSize = (answer: CachedAnswer): number => answer.stdout.length + answer.stderr.length;

/**
 * `maxRows`: how many answers are kept (`GIT_READS_KEPT`, SPI-1364), read at each `put`; the least recently used past it
 * is deleted.
 */
export const readCache = (sql: SqlStorage, maxRows: () => number, now: () => number = Date.now) => {
  let ready = false;
  let rowCount: number | undefined;
  let hotTotalSize = 0;
  const memo = new Map<RevisionScope, ScopeMemo>();
  const hotCache = new Map<string, HotEntry>();
  const lastUsedAt = new Map<string, number>();
  const ensure = () => {
    if (ready) return;
    for (const schema of SCHEMAS) sql.exec(schema);
    ready = true;
  };
  const hotDelete = (key: string): void => {
    const existing = hotCache.get(key);
    if (existing === undefined) return;
    hotCache.delete(key);
    hotTotalSize -= existing.size;
  };
  const hotSet = (key: string, rev: number, answer: CachedAnswer): void => {
    hotDelete(key);
    const size = answerSize(answer);
    if (size > HOT_MAX_ENTRY_CHARS) return;
    hotCache.set(key, { rev, answer, size });
    hotTotalSize += size;
    while (hotCache.size > HOT_MAX_ENTRIES || hotTotalSize > HOT_MAX_TOTAL_CHARS) {
      const oldest = hotCache.keys().next().value;
      if (oldest === undefined) break;
      hotDelete(oldest);
    }
  };
  const setLastUsedAt = (key: string, ts: number): void => {
    lastUsedAt.delete(key);
    lastUsedAt.set(key, ts);
    const cap = Math.max(512, maxRows());
    while (lastUsedAt.size > cap) {
      const oldest = lastUsedAt.keys().next().value;
      if (oldest === undefined) break;
      lastUsedAt.delete(oldest);
    }
  };
  const persistScope = (scope: RevisionScope, mark: ScopeWatermark) => {
    sql.exec(
      `INSERT INTO t3flare_rev_state (scope, global_rev, scope_rev, root_inode)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(scope) DO UPDATE SET
         global_rev = excluded.global_rev,
         scope_rev = excluded.scope_rev,
         root_inode = excluded.root_inode`,
      scope,
      mark.global,
      mark.rev,
      mark.rootInode,
    );
  };
  const lookup = (
    key: string,
    rev: number,
  ): { readonly rev: number; readonly answer: CachedAnswer; readonly hit: boolean } | undefined => {
    const cached = hotCache.get(key);
    if (cached !== undefined) {
      hotCache.delete(key);
      hotCache.set(key, cached);
      return {
        rev: cached.rev,
        answer: cached.answer,
        hit: rev >= 0 && cached.rev === rev,
      };
    }
    ensure();
    const row = sql
      .exec<{ rev: number; answer: string; used_at: number }>(
        "SELECT rev, answer, used_at FROM t3flare_git_reads WHERE key = ?",
        key,
      )
      .toArray()[0];
    if (row === undefined) return undefined;
    const answer = JSON.parse(row.answer) as CachedAnswer;
    setLastUsedAt(key, row.used_at);
    hotSet(key, row.rev, answer);
    return {
      rev: row.rev,
      answer,
      hit: rev >= 0 && row.rev === rev,
    };
  };
  const touch = (key: string): void => {
    const ts = now();
    const prev = lastUsedAt.get(key);
    if (prev !== undefined && ts >= prev && ts - prev < TOUCH_THROTTLE_MS) return;
    ensure();
    const cursor = sql.exec("UPDATE t3flare_git_reads SET used_at = ? WHERE key = ?", ts, key);
    if (cursor.rowsWritten !== 0) setLastUsedAt(key, ts);
  };
  return {
    /**
     * The repo's revision (or its `.git`'s, for `git-dir`): the newest revision of any file, folder or deletion under
     * it in computer's VFS (`vfs_nodes.rev`, and `vfs_changes` for deletions).
     *
     * Recomputed incrementally from `t3flare_rev_state` / in-memory memo by lazily scanning `vfs_nodes_by_rev` and
     * `vfs_changes_by_rev` in descending `rev` order only past the last observed global revision, so writes outside
     * `/workspace/repo` (such as periodic `.t3flare` snapshots) and cold DO wakes never re-walk the entire repo tree.
     */
    revision(scope: RevisionScope = "repo", options?: { readonly persist?: boolean }): number {
      try {
        const global = sql.exec<{ v: number }>("SELECT v FROM vfs_meta WHERE k = 'rev'").toArray()[0]?.v ?? 0;
        const known = memo.get(scope);
        if (known !== undefined && known.current.global === global) {
          if (
            options?.persist === true &&
            (known.persisted === undefined || !sameWatermark(known.persisted, known.current))
          ) {
            ensure();
            persistScope(scope, known.current);
            memo.set(scope, { current: known.current, persisted: known.current });
          }
          return known.current.rev;
        }
        ensure();
        const segments = scope === "git-dir" ? [ROOT_NAME, REPO_NAME, ".git"] : [ROOT_NAME, REPO_NAME];
        const prefix = `/${segments.join("/")}`;
        // The subtree's root inode: one dirent hop per segment from the VFS root (inode 1).
        let inode: number | undefined = 1;
        for (const name of segments) {
          inode = sql
            .exec<{ child_inode: number }>(
              "SELECT child_inode FROM vfs_dirents WHERE parent_inode = ? AND name = ?",
              inode,
              name,
            )
            .toArray()[0]?.child_inode;
          if (inode === undefined) break;
        }
        const rootInode = inode ?? null;

        let prev: ScopeWatermark | undefined = known?.current;
        let persisted: ScopeWatermark | undefined = known?.persisted;
        if (prev === undefined) {
          const saved = sql
            .exec<{ global_rev: number; scope_rev: number; root_inode: number | null }>(
              "SELECT global_rev, scope_rev, root_inode FROM t3flare_rev_state WHERE scope = ?",
              scope,
            )
            .toArray()[0];
          if (saved !== undefined) {
            prev = { global: saved.global_rev, rev: saved.scope_rev, rootInode: saved.root_inode };
            persisted = prev;
          }
        }

        if (prev !== undefined && prev.global === global && prev.rootInode === rootInode) {
          memo.set(scope, { current: prev, persisted: prev });
          return prev.rev;
        }

        const incremental = prev !== undefined && prev.global <= global && prev.rootInode === rootInode;
        const baseGlobal = incremental && prev !== undefined ? prev.global : 0;
        // Revisions in dofs are monotonic; preserving the prior scope rev floor ensures pruning `vfs_changes`
        // cannot move a scope's revision backwards if its directory is recreated.
        const baseRev = prev !== undefined && prev.global <= global ? prev.rev : 0;

        const nodeRev = inode === undefined ? 0 : maxNodeRevSince(sql, inode, baseGlobal);
        const delLower = Math.max(baseGlobal, nodeRev);
        const delRev = delLower >= global ? 0 : maxDeleteRevSince(sql, prefix, delLower);
        const current: ScopeWatermark = { global, rev: Math.max(baseRev, nodeRev, delRev), rootInode };

        const shouldPersist =
          options?.persist === true ||
          persisted === undefined ||
          current.rev !== persisted.rev ||
          current.rootInode !== persisted.rootInode ||
          current.global - persisted.global >= PERSIST_REV_STRIDE;

        if (shouldPersist) {
          persistScope(scope, current);
          persisted = current;
        }

        memo.set(scope, { current, persisted });
        return current.rev;
      } catch {
        return -1;
      }
    },
    /** Single-read lookup returning the stored entry (if any) and whether it matches `rev`. */
    lookup,
    /** Updates `used_at` on a cache hit so LRU eviction keeps hot entries. */
    touch,
    get(key: string, rev: number): CachedAnswer | undefined {
      if (rev < 0) return undefined;
      const found = lookup(key, rev);
      if (found === undefined || !found.hit) return undefined;
      touch(key);
      return found.answer;
    },
    /** The last real answer for `key` at any revision, and the revision it was made at (the stale reads' base). */
    last(key: string): { readonly rev: number; readonly answer: CachedAnswer } | undefined {
      const found = lookup(key, -1);
      return found === undefined ? undefined : { rev: found.rev, answer: found.answer };
    },
    /**
     * Keeps `answer` for `key` at `rev`, whole unless it says where it was cut; an answer too large for a row
     * (MAX_ANSWER_BYTES) is not kept.
     */
    put(key: string, rev: number, answer: CachedAnswer): void {
      ensure();
      if (rev < 0) return;
      // Measured before it is serialized (SPI-1375): an answer past a row is never copied into JSON only to be dropped.
      const row = { exitCode: answer.exitCode, stdout: answer.stdout, stderr: answer.stderr, cut: answer.cut ?? null };
      if (rowBytes(row, MAX_ANSWER_BYTES) > MAX_ANSWER_BYTES) return;
      const ts = now();
      const known = hotCache.has(key) || lastUsedAt.has(key);
      const json = JSON.stringify(row);
      sql.exec(
        "INSERT INTO t3flare_git_reads (key, rev, answer, used_at) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET rev = excluded.rev, answer = excluded.answer, used_at = excluded.used_at",
        key,
        rev,
        json,
        ts,
      );
      hotSet(key, rev, row);
      setLastUsedAt(key, ts);
      if (rowCount !== undefined && !known) rowCount++;
      const limit = Math.max(0, maxRows());
      if (rowCount === undefined || rowCount > limit) {
        rowCount = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM t3flare_git_reads").one().n;
        if (rowCount > limit) {
          const excess = rowCount - limit;
          const evicted = sql
            .exec<{ key: string }>(
              "DELETE FROM t3flare_git_reads WHERE key IN (SELECT key FROM t3flare_git_reads ORDER BY used_at ASC LIMIT ?) RETURNING key",
              excess,
            )
            .toArray();
          for (const { key: evictedKey } of evicted) {
            hotDelete(evictedKey);
            lastUsedAt.delete(evictedKey);
          }
          rowCount = Math.max(0, rowCount - evicted.length);
        }
      }
    },
    /** Clears all in-memory caches and watermarks so a revived/reprovisioned Workspace never serves stale reads. */
    reset(): void {
      ready = false;
      rowCount = undefined;
      hotTotalSize = 0;
      memo.clear();
      hotCache.clear();
      lastUsedAt.clear();
    },
    stats(): { readonly rows: number } {
      ensure();
      const n = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM t3flare_git_reads").one().n;
      rowCount = n;
      return { rows: n };
    },
  };
};
