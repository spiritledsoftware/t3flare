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

/** Initial and follow-up page sizes for descending-rev index scans of `vfs_nodes` and `vfs_changes`. */
const FIRST_SCAN_PAGE = 4;
const SCAN_PAGE = 64;

/**
 * Maximum descending-rev rows scanned on a first-ever cold start (when `t3flare_rev_state` has no baseline yet)
 * before falling back once to the full subtree / prefix query and persisting the watermark.
 */
const COLD_SCAN_CAP = 512;

/**
 * Advance the persisted `t3flare_rev_state.global_rev` at least every this many global writes outside the scope,
 * so a cold DO wake after writes outside `/workspace/repo` (e.g. `.t3flare` snapshots) scans at most this many rows.
 */
const PERSIST_REV_STRIDE = 16;

/** Safety bound on directory depth while climbing `vfs_dirents_by_child` to test scope membership. */
const MAX_DIR_DEPTH = 256;

/**
 * The largest answer kept, in UTF-8 bytes of its JSON. A named constraint: a Durable Object SQLite row holds 8 MiB
 * (8,388,608 bytes: Cloudflare's "Maximum string, BLOB or table row size", past which an insert throws `SQLITE_TOOBIG`);
 * 1 KiB is left for the row's key, revision and time.
 * A larger answer (a big `git log` or `git status`) is answered, just not cached.
 */
export const MAX_ANSWER_BYTES = 8 * 1024 * 1024 - 1024;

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

interface ScopeMemo {
  readonly global: number;
  readonly rev: number;
  readonly rootInode: number | null;
  readonly persistedGlobal: number;
  readonly persistedRev: number;
  readonly persistedRootInode: number | null;
}

/** Whether `startInode` is `scopeInode` or has `scopeInode` as an ancestor in `vfs_dirents`. */
const isInSubtree = (sql: SqlStorage, startInode: number, scopeInode: number, cache: Map<number, boolean>): boolean => {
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
    if (current.depth >= MAX_DIR_DEPTH) continue;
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

/** Full subtree fallback for a cold first-ever revision lookup when >COLD_SCAN_CAP newer non-scope nodes exist. */
const fullSubtreeMaxNodeRev = (sql: SqlStorage, scopeInode: number): number =>
  sql
    .exec<{ rev: number | null }>(
      `WITH RECURSIVE sub(inode) AS (
         SELECT ?
         UNION ALL
         SELECT d.child_inode FROM sub JOIN vfs_dirents d ON d.parent_inode = sub.inode
       )
       SELECT MAX(n.rev) AS rev FROM sub JOIN vfs_nodes n ON n.inode = sub.inode`,
      scopeInode,
    )
    .toArray()[0]?.rev ?? 0;

/**
 * Highest `vfs_nodes.rev > afterRev` for any inode inside `scopeInode`, scanning `vfs_nodes_by_rev` in descending
 * `rev` order and stopping at the first in-scope match.
 */
const maxNodeRevSince = (sql: SqlStorage, scopeInode: number, afterRev: number, coldCap: number | null): number => {
  const membership = new Map<number, boolean>([
    [scopeInode, true],
    [1, false],
  ]);
  let checked = 0;
  let cursorRev: number | null = null;
  let cursorInode: number | null = null;
  for (;;) {
    const pageLimit = cursorRev === null ? FIRST_SCAN_PAGE : SCAN_PAGE;
    const rows: Array<{ inode: number; rev: number }> =
      cursorRev === null
        ? sql
            .exec<{ inode: number; rev: number }>(
              "SELECT inode, rev FROM vfs_nodes WHERE rev > ? ORDER BY rev DESC, inode DESC LIMIT ?",
              afterRev,
              pageLimit,
            )
            .toArray()
        : sql
            .exec<{ inode: number; rev: number }>(
              "SELECT inode, rev FROM vfs_nodes WHERE rev > ? AND (rev, inode) < (?, ?) ORDER BY rev DESC, inode DESC LIMIT ?",
              afterRev,
              cursorRev,
              cursorInode,
              pageLimit,
            )
            .toArray();
    if (rows.length === 0) return 0;
    for (const row of rows) {
      if (isInSubtree(sql, row.inode, scopeInode, membership)) return row.rev;
      checked++;
      if (coldCap !== null && checked >= coldCap) {
        return fullSubtreeMaxNodeRev(sql, scopeInode);
      }
    }
    if (rows.length < pageLimit) return 0;
    const last = rows.at(-1)!;
    cursorRev = last.rev;
    cursorInode = last.inode;
  }
};

/**
 * Highest `vfs_changes.rev > afterRev` matching `prefix` or `prefix/...`, scanning `vfs_changes_by_rev` in
 * descending `rev` order and stopping at the first match.
 */
const maxDeleteRevSince = (sql: SqlStorage, prefix: string, afterRev: number, coldCap: number | null): number => {
  const prefixSlash = `${prefix}/`;
  let checked = 0;
  let cursorRev: number | null = null;
  let cursorId: number | null = null;
  for (;;) {
    const pageLimit = cursorRev === null ? FIRST_SCAN_PAGE : SCAN_PAGE;
    const rows: Array<{ id: number; rev: number; path: string }> =
      cursorRev === null
        ? sql
            .exec<{ id: number; rev: number; path: string }>(
              "SELECT id, rev, path FROM vfs_changes WHERE rev > ? ORDER BY rev DESC, id DESC LIMIT ?",
              afterRev,
              pageLimit,
            )
            .toArray()
        : sql
            .exec<{ id: number; rev: number; path: string }>(
              "SELECT id, rev, path FROM vfs_changes WHERE rev > ? AND (rev, id) < (?, ?) ORDER BY rev DESC, id DESC LIMIT ?",
              afterRev,
              cursorRev,
              cursorId,
              pageLimit,
            )
            .toArray();
    if (rows.length === 0) return 0;
    for (const row of rows) {
      if (row.path === prefix || row.path.startsWith(prefixSlash)) return row.rev;
      checked++;
      if (coldCap !== null && checked >= coldCap) {
        return (
          sql
            .exec<{ rev: number | null }>(
              "SELECT MAX(rev) AS rev FROM vfs_changes WHERE rev > ? AND (path = ? OR (path >= ? AND path < ?))",
              afterRev,
              prefix,
              prefixSlash,
              `${prefix}0`,
            )
            .toArray()[0]?.rev ?? 0
        );
      }
    }
    if (rows.length < pageLimit) return 0;
    const last = rows.at(-1)!;
    cursorRev = last.rev;
    cursorId = last.id;
  }
};

/**
 * `maxRows`: how many answers are kept (`GIT_READS_KEPT`, SPI-1364), read at each `put`; the least recently used past it
 * is deleted.
 */
export const readCache = (sql: SqlStorage, maxRows: () => number) => {
  let ready = false;
  let rowCount: number | undefined;
  const memo = new Map<RevisionScope, ScopeMemo>();
  const ensure = () => {
    if (ready) return;
    for (const schema of SCHEMAS) sql.exec(schema);
    ready = true;
  };
  const persistScope = (scope: RevisionScope, global: number, rev: number, rootInode: number | null) => {
    sql.exec(
      `INSERT INTO t3flare_rev_state (scope, global_rev, scope_rev, root_inode)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(scope) DO UPDATE SET
         global_rev = excluded.global_rev,
         scope_rev = excluded.scope_rev,
         root_inode = excluded.root_inode`,
      scope,
      global,
      rev,
      rootInode,
    );
  };
  return {
    /**
     * The repo's revision (or its `.git`'s, for `git-dir`): the newest revision of any file, folder or deletion under
     * it in computer's VFS (`vfs_nodes.rev`, and `vfs_changes` for deletions).
     *
     * Recomputed incrementally from `t3flare_rev_state` / in-memory memo by scanning `vfs_nodes_by_rev` and
     * `vfs_changes_by_rev` in descending `rev` order only past the last observed global revision, so writes outside
     * `/workspace/repo` (such as periodic `.t3flare` snapshots) and cold DO wakes never re-walk the entire repo tree.
     */
    revision(scope: RevisionScope = "repo", options?: { readonly persist?: boolean }): number {
      try {
        const global = sql.exec<{ v: number }>("SELECT v FROM vfs_meta WHERE k = 'rev'").toArray()[0]?.v ?? 0;
        const known = memo.get(scope);
        if (known !== undefined && known.global === global) {
          if (options?.persist === true && known.persistedGlobal !== global) {
            ensure();
            persistScope(scope, global, known.rev, known.rootInode);
            memo.set(scope, {
              ...known,
              persistedGlobal: global,
              persistedRev: known.rev,
              persistedRootInode: known.rootInode,
            });
          }
          return known.rev;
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

        let prev: { readonly global: number; readonly rev: number; readonly rootInode: number | null } | undefined =
          known;
        let persistedGlobal: number | undefined = known?.persistedGlobal;
        let persistedRev: number | undefined = known?.persistedRev;
        let persistedRootInode: number | null | undefined = known?.persistedRootInode;
        if (prev === undefined) {
          const saved = sql
            .exec<{ global_rev: number; scope_rev: number; root_inode: number | null }>(
              "SELECT global_rev, scope_rev, root_inode FROM t3flare_rev_state WHERE scope = ?",
              scope,
            )
            .toArray()[0];
          if (saved !== undefined) {
            prev = { global: saved.global_rev, rev: saved.scope_rev, rootInode: saved.root_inode };
            persistedGlobal = saved.global_rev;
            persistedRev = saved.scope_rev;
            persistedRootInode = saved.root_inode;
          }
        }

        if (prev !== undefined && prev.global === global && prev.rootInode === rootInode) {
          memo.set(scope, {
            global,
            rev: prev.rev,
            rootInode,
            persistedGlobal: persistedGlobal ?? global,
            persistedRev: persistedRev ?? prev.rev,
            persistedRootInode: persistedRootInode ?? rootInode,
          });
          return prev.rev;
        }

        const incremental = prev !== undefined && prev.global <= global && prev.rootInode === rootInode;
        const baseGlobal = incremental && prev !== undefined ? prev.global : 0;
        // Revisions in dofs are monotonic; preserving the prior scope rev floor ensures pruning `vfs_changes`
        // cannot move a scope's revision backwards if its directory is recreated.
        const baseRev = prev !== undefined && prev.global <= global ? prev.rev : 0;
        const coldCap = incremental ? null : COLD_SCAN_CAP;

        const nodeRev = inode === undefined ? 0 : maxNodeRevSince(sql, inode, baseGlobal, coldCap);
        const delLower = Math.max(baseGlobal, nodeRev);
        const delRev = delLower >= global ? 0 : maxDeleteRevSince(sql, prefix, delLower, coldCap);
        const rev = Math.max(baseRev, nodeRev, delRev);

        const shouldPersist =
          options?.persist === true ||
          persistedGlobal === undefined ||
          rev !== persistedRev ||
          rootInode !== persistedRootInode ||
          global - persistedGlobal >= PERSIST_REV_STRIDE;

        if (shouldPersist) {
          persistScope(scope, global, rev, rootInode);
          persistedGlobal = global;
          persistedRev = rev;
          persistedRootInode = rootInode;
        }

        memo.set(scope, {
          global,
          rev,
          rootInode,
          persistedGlobal: persistedGlobal ?? 0,
          persistedRev: persistedRev ?? 0,
          persistedRootInode: persistedRootInode ?? null,
        });
        return rev;
      } catch {
        return -1;
      }
    },
    /** Single-read lookup returning the stored entry (if any) and whether it matches `rev`. */
    lookup(
      key: string,
      rev: number,
    ): { readonly rev: number; readonly answer: CachedAnswer; readonly hit: boolean } | undefined {
      ensure();
      const row = sql
        .exec<{ rev: number; answer: string }>("SELECT rev, answer FROM t3flare_git_reads WHERE key = ?", key)
        .toArray()[0];
      if (row === undefined) return undefined;
      return {
        rev: row.rev,
        answer: JSON.parse(row.answer) as CachedAnswer,
        hit: rev >= 0 && row.rev === rev,
      };
    },
    /** Updates `used_at` on a cache hit so LRU eviction keeps hot entries. */
    touch(key: string): void {
      ensure();
      sql.exec("UPDATE t3flare_git_reads SET used_at = ? WHERE key = ?", Date.now(), key);
    },
    get(key: string, rev: number): CachedAnswer | undefined {
      ensure();
      if (rev < 0) return undefined;
      const row = sql
        .exec<{ rev: number; answer: string }>("SELECT rev, answer FROM t3flare_git_reads WHERE key = ?", key)
        .toArray()[0];
      if (row === undefined || row.rev !== rev) return undefined;
      sql.exec("UPDATE t3flare_git_reads SET used_at = ? WHERE key = ?", Date.now(), key);
      return JSON.parse(row.answer) as CachedAnswer;
    },
    /** The last real answer for `key` at any revision, and the revision it was made at (the stale reads' base). */
    last(key: string): { readonly rev: number; readonly answer: CachedAnswer } | undefined {
      ensure();
      const row = sql
        .exec<{ rev: number; answer: string }>("SELECT rev, answer FROM t3flare_git_reads WHERE key = ?", key)
        .toArray()[0];
      return row === undefined ? undefined : { rev: row.rev, answer: JSON.parse(row.answer) as CachedAnswer };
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
      if (rowCount === undefined) {
        rowCount = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM t3flare_git_reads").one().n;
      }
      const existed = sql.exec("SELECT 1 FROM t3flare_git_reads WHERE key = ?", key).toArray().length > 0;
      const json = JSON.stringify(row);
      sql.exec(
        "INSERT INTO t3flare_git_reads (key, rev, answer, used_at) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET rev = excluded.rev, answer = excluded.answer, used_at = excluded.used_at",
        key,
        rev,
        json,
        Date.now(),
      );
      if (!existed) rowCount++;
      const limit = Math.max(0, maxRows());
      if (rowCount > limit) {
        const excess = rowCount - limit;
        sql.exec(
          "DELETE FROM t3flare_git_reads WHERE key IN (SELECT key FROM t3flare_git_reads ORDER BY used_at ASC LIMIT ?)",
          excess,
        );
        rowCount = limit;
      }
    },
    stats(): { readonly rows: number } {
      ensure();
      const n = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM t3flare_git_reads").one().n;
      rowCount = n;
      return { rows: n };
    },
  };
};
