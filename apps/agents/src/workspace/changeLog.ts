// t3flare reads `changedBetween` for the write journal of the stale git reads (`./staleReads.ts`) and of the turn's
// checkpoint capture (`./checkpointCapture.ts`).
// What computer's sync has sent the Container, read from its change log in the Workspace DO's SQLite (dofs, inside
// `@cloudflare/computer`). Every write to the Workspace's files takes the next revision (`vfs_meta.rev`) and stamps it
// on the node it changed (`vfs_nodes.rev`; a new directory gets its own); a removal leaves a tombstone with its path
// (`vfs_changes`); and a push to a backend moves that backend's cursor (`_vfs_push_cursor`, `_vfs_watermark.pushRev`)
// to the revision it sent through. So the paths a push sent are those of the nodes and tombstones whose revision lies
// between the cursor before it and the cursor after.
//
// The model's file tools reach the files directly (`WorkspaceEnvHost` over `Workspace.fs`), not through the Workspace
// stub, so computer reports no `workspace.fs.*` span for them: this log is the one record of every change, whoever made
// it. These are dofs' private tables, as of `@cloudflare/computer` 0.11.2 (unchanged since 0.8.0): re-check them when
// upgrading it. Queries are read-only except `advanceFetchCursor`, which monotonically aligns `_vfs_watermark.fetchRev`
// and `_vfs_fetch_cursor` after a clean cold-boot push; a table that cannot be accessed throws to its caller.

/** A path a push sent: still there (a file or directory, or a symlink), or gone (removed, or renamed away). */
export type ChangedPath = {
  readonly path: string;
  readonly state: "present" | "symlink" | "gone";
};

/** A range of revisions, `(after, through]`. */
export type RevisionRange = readonly [after: number, through: number];

/** The SQL the Workspace DO's storage answers (`ctx.storage.sql`). */
export type ChangeLogSql = Pick<SqlStorage, "exec">;

/** The root's inode in dofs: every path is walked up to it. */
const ROOT_INODE = 1;

/** The revision the Workspace's files are at: the last one a write took. */
export const currentRevision = (sql: ChangeLogSql): number => {
  const [row] = sql.exec<{ v: number }>("SELECT v FROM vfs_meta WHERE k = 'rev'").toArray();

  return row?.v ?? 0;
};

/**
 * The revision `backend` has been sent everything through: its push cursor (the later of the cursor row and the
 * watermark, as dofs reads it), less one while a push is part way through a revision.
 */
export const pushedThrough = (sql: ChangeLogSql, backend: string): number => {
  const [cursor] = sql
    .exec<{ rev: number; path: string | null }>(
      "SELECT rev, path FROM _vfs_push_cursor WHERE k = 'push' AND backend = ?",
      backend,
    )
    .toArray();

  const [watermark] = sql
    .exec<{ v: number }>("SELECT v FROM _vfs_watermark WHERE k = 'pushRev' AND backend = ?", backend)
    .toArray();

  const mark = watermark?.v ?? 0;

  if (cursor === undefined || mark > cursor.rev) return mark;

  return cursor.path === null ? cursor.rev : cursor.rev - 1;
};

/** The remote revision `backend` has already pulled through (`_vfs_watermark.fetchRev`, 0 before the first pull). */
export const fetchedThrough = (sql: ChangeLogSql, backend: string): number => {
  const [watermark] = sql
    .exec<{ v: number }>("SELECT v FROM _vfs_watermark WHERE k = 'fetchRev' AND backend = ?", backend)
    .toArray();
  return watermark?.v ?? 0;
};

/**
 * Advances `backend`'s pull cursor (`_vfs_watermark.fetchRev` + `_vfs_fetch_cursor`) monotonically to `{ rev, path: null }`.
 *
 * Used strictly after a cold-boot push into a freshly launched in-memory `computerd` before any shell command or CLI
 * process has run, where every remote revision `1..rev` was minted by our own push. Keeping `fetchRev` at 0 would
 * cause the first pull to probe `fetchChangePack` over the entire pushed tree and risk overwriting newer DO-side writes
 * with the stale cold-boot copy.
 */
export const advanceFetchCursor = (
  sql: ChangeLogSql,
  transactionSync: <T>(closure: () => T) => T,
  backend: string,
  rev: number,
): boolean => {
  if (!Number.isSafeInteger(rev) || rev <= 0) return false;
  return transactionSync(() => {
    const current = fetchedThrough(sql, backend);
    if (rev <= current) return false;
    sql.exec(
      "INSERT INTO _vfs_watermark (k, backend, v) VALUES ('fetchRev', ?, ?) ON CONFLICT(k, backend) DO UPDATE SET v = excluded.v",
      backend,
      rev,
    );
    sql.exec(
      "INSERT INTO _vfs_fetch_cursor (k, backend, path) VALUES ('fetch', ?, NULL) ON CONFLICT(k, backend) DO UPDATE SET path = excluded.path",
      backend,
    );
    return true;
  });
};

const inRanges = (rev: number, ranges: ReadonlyArray<RevisionRange>) =>
  ranges.some(([after, through]) => rev > after && rev <= through);

/**
 * The paths whose latest change has a revision in `(after, through]` and in none of `skip`: each node's paths (a hard
 * link has several) as present, or as a symlink, and each tombstone's path that no such node has as gone.
 */
export const changedBetween = (
  sql: ChangeLogSql,
  after: number,
  through: number,
  skip: ReadonlyArray<RevisionRange> = [],
): ChangedPath[] => {
  if (through <= after) return [];

  const nodes = sql
    .exec<{ path: string; rev: number; type: string }>(
      `WITH RECURSIVE walk(target, parent, path) AS (
         SELECT d.child_inode, d.parent_inode, '/' || d.name
           FROM vfs_nodes n
           JOIN vfs_dirents d ON d.child_inode = n.inode
          WHERE n.rev > ? AND n.rev <= ?
         UNION ALL
         SELECT w.target, d.parent_inode, '/' || d.name || w.path
           FROM walk w
           JOIN vfs_dirents d ON d.child_inode = w.parent
          WHERE w.parent <> ?
       )
       SELECT w.path AS path, n.rev AS rev, n.type AS type
         FROM walk w
         JOIN vfs_nodes n ON n.inode = w.target
        WHERE w.parent = ?`,
      after,
      through,
      ROOT_INODE,
      ROOT_INODE,
    )
    .toArray();

  const changed = new Map<string, ChangedPath>();

  for (const { path, rev, type } of nodes) {
    if (!inRanges(rev, skip)) {
      changed.set(path, { path, state: type === "symlink" ? "symlink" : "present" });
    }
  }

  const tombstones = sql
    .exec<{ path: string; rev: number }>(
      "SELECT path, MAX(rev) AS rev FROM vfs_changes WHERE op = 'delete' AND rev > ? AND rev <= ? GROUP BY path",
      after,
      through,
    )
    .toArray();

  for (const { path, rev } of tombstones) {
    if (!changed.has(path) && !inRanges(rev, skip)) changed.set(path, { path, state: "gone" });
  }

  return [...changed.values()];
};

/** What the in-DO git guard reads of a repo's files (SPI-1050). */
export type RepoFileSizes = {
  /** The largest file under the repo, `.git` included (a loose object is a file there). */
  readonly largest: number;
  /** The bytes of every file under the repo outside its top-level `.git`. */
  readonly worktreeBytes: number;
};

/**
 * The sizes of the files under directory `dir` (absolute, in the Workspace's files), at any depth; zeros when `dir` is
 * missing. One recursive query over dofs' `vfs_dirents` and `vfs_nodes`; symlinks are not followed, a hard link counts
 * once per path, and `UNION` (not `UNION ALL`) ends the walk on a dirent cycle.
 */
export const repoFileSizes = (sql: ChangeLogSql, dir: string): RepoFileSizes => {
  let inode = ROOT_INODE;
  for (const name of dir.split("/").filter(Boolean)) {
    const [row] = sql
      .exec<{ child: number }>(
        "SELECT child_inode AS child FROM vfs_dirents WHERE parent_inode = ? AND name = ?",
        inode,
        name,
      )
      .toArray();
    if (row === undefined) return { largest: 0, worktreeBytes: 0 };
    inode = row.child;
  }

  const [row] = sql
    .exec<{ largest: number | null; worktree: number | null }>(
      `WITH RECURSIVE tree(inode, in_git) AS (
         SELECT child_inode, name = '.git' FROM vfs_dirents WHERE parent_inode = ?
         UNION
         SELECT d.child_inode, t.in_git FROM vfs_dirents d JOIN tree t ON d.parent_inode = t.inode
       )
       SELECT MAX(n.size) AS largest, SUM(CASE WHEN t.in_git THEN 0 ELSE n.size END) AS worktree
         FROM tree t JOIN vfs_nodes n ON n.inode = t.inode
        WHERE n.type = 'file'`,
      inode,
    )
    .toArray();

  return { largest: row?.largest ?? 0, worktreeBytes: row?.worktree ?? 0 };
};

/** What the file-change signal reads of the change log, for one backend. */
export type ChangeLog = {
  /** The revision the backend has been sent everything through. */
  readonly pushedThrough: () => number;
  /** Whether the Workspace's files have changes the backend has not been sent. */
  readonly unpushed: () => boolean;
  /** The paths changed in `(after, through]`, outside `skip`. */
  readonly changedBetween: (
    after: number,
    through: number,
    skip: ReadonlyArray<RevisionRange>,
  ) => ReadonlyArray<ChangedPath>;
};

/** The change log in `sql`, as `backend` has been sent it. */
export const changeLog = (sql: ChangeLogSql, backend: string): ChangeLog => ({
  pushedThrough: () => pushedThrough(sql, backend),
  unpushed: () => currentRevision(sql) > pushedThrough(sql, backend),
  changedBetween: (after, through, skip) => changedBetween(sql, after, through, skip),
});
