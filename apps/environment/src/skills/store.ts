// @effect-diagnostics globalConsole:off
// The Environment skills the Environment DO keeps (SPI-1148, ADR-0033): one row per Skill (its Skill source, commit,
// digest, switch and agent scope, #362), one row per file (its text, GitHub's blob SHA, its size and SHA-256), the hash
// of the enabled set's mounted view (projected per agent), and its own durable revision counter in
// `t3flare_env_skill_meta` (#366), independent of the Environment settings' revision. Every change bumps only the skills
// revision and is audited with `entity: "skills"`, never with file content.
//
// A change is one synchronous block (`transactionSync`): the skills revision is checked unmoved, the limits are checked
// against the rows as they are, then the rows, the set's hash, the skills revision and the audit entry are written.
// The set's hash is made before it, from the files' SHA-256s (no content read), against the revision read then; a moved
// revision makes it again. So two installs cannot interleave.
import * as NodeCrypto from "node:crypto";
import type { SqlStorage } from "@cloudflare/workers-types/index.ts";
import {
  agentsOfScope,
  EMPTY_SKILL_SET_HASH,
  normalizeSkillAgentScope,
  type SkillAgentScope,
  type SkillSet,
  skillAgentScopeProblem,
  skillSetHash,
} from "@t3flare/skills";

import type { AuditActor, AuditEntry, HarnessStore } from "../harness/store.ts";
import { setProblem } from "./checks.ts";
import type { FetchedSkill } from "./fetch.ts";

/** A kept Environment skill: its Skill source and how it was taken. */
export interface EnvironmentSkillRow {
  readonly name: string;
  readonly description: string;
  /** Which agents see the skill (#362): `"all"`, or a non-empty subset of `SKILL_AGENTS`. */
  readonly agents: SkillAgentScope;
  /** `owner/name`. */
  readonly repo: string;
  /** Its folder in the repo (`""` at the root). */
  readonly path: string;
  /** The ref named at install (a branch, tag or commit), or null for the default branch. */
  readonly ref: string | null;
  /** The commit it is pinned to. */
  readonly commit: string;
  /** The folder hash: SHA-256 over the kept files' paths and blob SHAs. */
  readonly digest: string;
  readonly enabled: boolean;
  readonly disableModelInvocation: boolean;
  readonly savedAt: number;
  readonly bytes: number;
  readonly files: number;
}

/** One kept file, without its text. */
export interface EnvironmentSkillFile {
  readonly path: string;
  readonly blob: string;
  readonly size: number;
  readonly sha256: string;
}

/** Where a Skill was installed from: its repo, folder, the ref named and the commit it resolved to. */
export interface SkillSource {
  readonly repo: string;
  readonly path: string;
  readonly ref: string | null;
  readonly commit: string;
}

export type BatchSkillItem =
  | { readonly kind: "remove"; readonly name: string }
  | { readonly kind: "enable"; readonly name: string; readonly enabled: boolean }
  | { readonly kind: "scope"; readonly name: string; readonly agents: SkillAgentScope };

export type SkillChange =
  | {
      readonly kind: "install";
      readonly skill: FetchedSkill;
      readonly source: SkillSource;
      readonly agents: SkillAgentScope;
    }
  | { readonly kind: "remove"; readonly name: string }
  | { readonly kind: "enable"; readonly name: string; readonly enabled: boolean }
  | { readonly kind: "scope"; readonly name: string; readonly agents: SkillAgentScope }
  | { readonly kind: "batch"; readonly changes: ReadonlyArray<BatchSkillItem> };

export type ChangeAnswer =
  | {
      readonly ok: true;
      readonly action:
        | "skill-install"
        | "skill-update"
        | "skill-remove"
        | "skill-enable"
        | "skill-disable"
        | "skill-scope"
        | "unchanged";
      readonly revision: number;
      readonly hash: string;
    }
  /** `moved`: the change named the revision it expected and the Environment skills are at `revision` (plan D15, #366). */
  | { readonly ok: false; readonly error: string; readonly moved?: { readonly revision: number } };

/** A Workspace that refused or could not mount a set (plan §4.5). */
export interface SkillSetRefusal {
  readonly workspace: string;
  readonly hash: string;
  readonly message: string;
  readonly at: number;
}

const REFUSALS_KEY = "t3flare:environment:skill-refusals";
const REFUSALS_KEPT = 50;
const HASH_VERSION_KEY = "hash_version";
/** Hash format version (#362): `"2"` hashes the per-agent projected view (`<agent>/<name>/<path>`). */
const HASH_VERSION = "2";

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS t3flare_env_skills (
    name TEXT PRIMARY KEY, description TEXT NOT NULL, repo TEXT NOT NULL, path TEXT NOT NULL, ref TEXT, commit_sha TEXT NOT NULL,
    digest TEXT NOT NULL, enabled INTEGER NOT NULL, disable_model_invocation INTEGER NOT NULL, saved_at INTEGER NOT NULL,
    bytes INTEGER NOT NULL, files INTEGER NOT NULL, agents TEXT)`,
  `CREATE TABLE IF NOT EXISTS t3flare_env_skill_files (
    name TEXT NOT NULL, path TEXT NOT NULL, blob TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL, content TEXT NOT NULL,
    PRIMARY KEY (name, path))`,
  `CREATE TABLE IF NOT EXISTS t3flare_env_skill_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
];

/** A scope as the `agents` column holds it (#362): `null` is `"all"`; a subset is its sorted, deduplicated JSON. */
const scopeToDb = (scope: SkillAgentScope): string | null =>
  scope === "all" ? null : JSON.stringify(normalizeSkillAgentScope(scope));

/**
 * Whether two scopes are the same one (#362): `"all"`, or the same IDs in order — a stored scope is normalized, so the
 * JSON is canonical and two arrays naming the same agents compare equal whatever made them.
 */
const sameScope = (before: SkillAgentScope, after: SkillAgentScope): boolean =>
  before === after || JSON.stringify(before) === JSON.stringify(after);

/**
 * The scope a row's `agents` column holds (#362): `null` (or a row from before the column existed) is `"all"`; a subset
 * is read back as it was written, sorted. A value that is not a scope (a corrupted row, not one a write made) is
 * `"all"`, the column's own absent meaning.
 */
const scopeOf = (raw: unknown): SkillAgentScope => {
  if (typeof raw !== "string") return "all";
  try {
    const parsed: unknown = JSON.parse(raw);
    return skillAgentScopeProblem(parsed) === undefined ? normalizeSkillAgentScope(parsed as SkillAgentScope) : "all";
  } catch {
    return "all";
  }
};

/** A SQL value as text (every text column holds text; a number is printed). */
const str = (value: unknown): string =>
  typeof value === "string" ? value : typeof value === "number" ? String(value) : "";

/** What an audit entry says of a Skill: its source, its switch and its agent scope, never its files. */
const auditView = (row: EnvironmentSkillRow | undefined) =>
  row === undefined
    ? null
    : {
        repo: row.repo,
        path: row.path,
        ref: row.ref,
        commit: row.commit,
        digest: row.digest,
        enabled: row.enabled,
        agents: row.agents,
      };

export interface SkillStoreOptions {
  readonly sql: SqlStorage;
  readonly transactionSync: <T>(closure: () => T) => T;
  /** The Environment settings' revision and the audit log (ADR-0032). */
  readonly harness: HarnessStore;
  readonly kv: { get<T>(key: string): T | undefined; put<T>(key: string, value: T): void };
}

export type SkillStore = ReturnType<typeof skillStore>;

type BatchSkillState =
  | { readonly removed: true }
  | { readonly removed: false; readonly enabled: boolean; readonly agents: SkillAgentScope };

/**
 * Applies a batch's items sequentially against accumulated per-skill state, ignoring follow-ups on skills removed
 * earlier in the same batch. Shared by `digestsAfter` and `write` so DB rows and persisted set hashes cannot diverge.
 */
const foldBatchChanges = (
  initial: ReadonlyMap<string, Pick<EnvironmentSkillRow, "enabled" | "agents">>,
  changes: ReadonlyArray<BatchSkillItem>,
): Map<string, BatchSkillState> => {
  const state = new Map<string, BatchSkillState>();
  for (const [name, row] of initial) state.set(name, { removed: false, enabled: row.enabled, agents: row.agents });
  for (const item of changes) {
    const current = state.get(item.name);
    if (current === undefined || current.removed) continue;
    if (item.kind === "remove") {
      state.set(item.name, { removed: true });
    } else if (item.kind === "enable") {
      state.set(item.name, { ...current, enabled: item.enabled });
    } else {
      state.set(item.name, { ...current, agents: item.agents });
    }
  }
  return state;
};

/**
 * The hash of the enabled rows as they are, over the per-agent mounted view (#362): synchronous SHA-256 over the exact
 * `<path>\0<sha256>\n` format `skillSetHash` produces, so migration runs atomically inside `transactionSync` before
 * any reader can observe a pre-#362 flat hash.
 */
const projectedHashSync = (sql: SqlStorage): string => {
  const digests: Record<string, string> = {};
  for (const row of sql
    .exec(
      "SELECT f.name AS name, f.path AS path, f.sha256 AS sha256, s.agents AS scope FROM t3flare_env_skill_files f JOIN t3flare_env_skills s ON s.name = f.name WHERE s.enabled = 1",
    )
    .toArray()) {
    for (const agent of agentsOfScope(scopeOf(row.scope)))
      digests[`${agent}/${str(row.name)}/${str(row.path)}`] = str(row.sha256);
  }
  const paths = Object.keys(digests).sort();
  const lines: Array<string> = [];
  for (const path of paths) lines.push(`${path}\0${digests[path]!}\n`);
  return NodeCrypto.createHash("sha256").update(lines.join(""), "utf8").digest("hex");
};

export const skillStore = (options: SkillStoreOptions) => {
  const { sql, harness } = options;
  for (const statement of SCHEMA) sql.exec(statement);
  // A table made before #362 has no `agents` column: added in place, its NULL meaning "all" as a fresh table's does.
  const columns = new Set(
    sql
      .exec("PRAGMA table_info(t3flare_env_skills)")
      .toArray()
      .map((row) => str(row.name)),
  );
  if (!columns.has("agents")) sql.exec("ALTER TABLE t3flare_env_skills ADD COLUMN agents TEXT");
  // Pre-#362 stores hold a flat hash (and no `hash_version` meta key). Compute and persist the projected hash and
  // `hash_version = "2"` synchronously inside one transaction so no caller ever observes a stale flat hash and an
  // interrupted isolate retries durably on the next wake.
  const [versionRow] = sql.exec("SELECT value FROM t3flare_env_skill_meta WHERE key = ?", HASH_VERSION_KEY).toArray();
  if (versionRow === undefined || str(versionRow.value) !== HASH_VERSION) {
    options.transactionSync(() => {
      const [current] = sql.exec("SELECT value FROM t3flare_env_skill_meta WHERE key = ?", HASH_VERSION_KEY).toArray();
      if (current !== undefined && str(current.value) === HASH_VERSION) return;
      const next = projectedHashSync(sql);
      sql.exec(
        "INSERT INTO t3flare_env_skill_meta (key, value) VALUES ('hash', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        next,
      );
      sql.exec(
        "INSERT INTO t3flare_env_skill_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        HASH_VERSION_KEY,
        HASH_VERSION,
      );
    });
  }

  const rowOf = (row: Record<string, unknown>): EnvironmentSkillRow => ({
    name: str(row.name),
    description: str(row.description),
    repo: str(row.repo),
    path: str(row.path),
    ref: row.ref === null ? null : str(row.ref),
    commit: str(row.commit_sha),
    digest: str(row.digest),
    enabled: Number(row.enabled) === 1,
    disableModelInvocation: Number(row.disable_model_invocation) === 1,
    savedAt: Number(row.saved_at),
    bytes: Number(row.bytes),
    files: Number(row.files),
    agents: scopeOf(row.agents),
  });

  const list = (): ReadonlyArray<EnvironmentSkillRow> =>
    sql.exec("SELECT * FROM t3flare_env_skills ORDER BY name").toArray().map(rowOf);
  const get = (name: string): EnvironmentSkillRow | undefined => {
    const [row] = sql.exec("SELECT * FROM t3flare_env_skills WHERE name = ?", name).toArray();
    return row === undefined ? undefined : rowOf(row);
  };
  const filesOf = (name: string): ReadonlyArray<EnvironmentSkillFile> =>
    sql
      .exec("SELECT path, blob, size, sha256 FROM t3flare_env_skill_files WHERE name = ? ORDER BY path", name)
      .toArray()
      .map((row) => ({ path: str(row.path), blob: str(row.blob), size: Number(row.size), sha256: str(row.sha256) }));
  const content = (name: string, path: string): string | undefined => {
    const [row] = sql
      .exec("SELECT content FROM t3flare_env_skill_files WHERE name = ? AND path = ?", name, path)
      .toArray();
    return row === undefined ? undefined : str(row.content);
  };
  const hash = (): string => {
    const [row] = sql.exec("SELECT value FROM t3flare_env_skill_meta WHERE key = 'hash'").toArray();
    return row === undefined ? EMPTY_SKILL_SET_HASH : str(row.value);
  };
  /** The Environment skills' own durable revision counter (#366), independent of Environment settings; starts at 0. */
  const revision = (): number => {
    const [row] = sql.exec("SELECT value FROM t3flare_env_skill_meta WHERE key = 'revision'").toArray();
    if (row === undefined) return 0;
    const parsed = Number(str(row.value));
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
  };

  /**
   * The enabled, in-scope skills' files' SHA-256s by their path under the mount (#362: `<agent>/<name>/<path>`, one
   * entry per agent the skill is scoped to, so the set's hash moves the moment a scope does), with `change` applied:
   * what the set's hash is made of.
   */
  const digestsAfter = (change: SkillChange): Record<string, string> => {
    const rows = list();
    const enabled = new Map(rows.map((row) => [row.name, row.enabled]));
    const scopes = new Map(rows.map((row) => [row.name, row.agents]));
    if (change.kind === "install") {
      enabled.set(change.skill.name, enabled.get(change.skill.name) ?? true);
      scopes.set(change.skill.name, change.agents);
    }
    if (change.kind === "remove") {
      enabled.delete(change.name);
      scopes.delete(change.name);
    }
    if (change.kind === "enable") enabled.set(change.name, change.enabled);
    if (change.kind === "scope") scopes.set(change.name, change.agents);
    if (change.kind === "batch") {
      const folded = foldBatchChanges(
        new Map(rows.map((row) => [row.name, { enabled: row.enabled, agents: row.agents }])),
        change.changes,
      );
      for (const [name, final] of folded) {
        if (final.removed) {
          enabled.delete(name);
          scopes.delete(name);
        } else {
          enabled.set(name, final.enabled);
          scopes.set(name, final.agents);
        }
      }
    }
    const digests: Record<string, string> = {};
    for (const row of sql.exec("SELECT name, path, sha256 FROM t3flare_env_skill_files").toArray()) {
      const name = str(row.name);
      if (change.kind === "install" && name === change.skill.name) continue;
      if (enabled.get(name) === true)
        for (const agent of agentsOfScope(scopes.get(name) ?? "all"))
          digests[`${agent}/${name}/${str(row.path)}`] = str(row.sha256);
    }
    if (change.kind === "install" && enabled.get(change.skill.name) === true) {
      for (const [path, file] of Object.entries(change.skill.files))
        for (const agent of agentsOfScope(change.agents))
          digests[`${agent}/${change.skill.name}/${path}`] = file.sha256;
    }
    return digests;
  };

  /** Writes `change` with the set's hash `next`, bumping the revision and auditing; inside `transactionSync`. */
  const write = (change: SkillChange, next: string, actor: AuditActor, at: number): ChangeAnswer => {
    if (change.kind === "batch") {
      if (change.changes.length === 0) return { ok: false, error: "at least one skill change is required" };
      const beforeMap = new Map<string, EnvironmentSkillRow>();
      const missing: Array<string> = [];
      for (const item of change.changes) {
        if (beforeMap.has(item.name)) continue;
        const row = get(item.name);
        if (row === undefined) {
          if (!missing.includes(item.name)) missing.push(item.name);
        } else {
          beforeMap.set(item.name, row);
        }
      }
      if (missing.length > 0) {
        return {
          ok: false,
          error:
            missing.length === 1
              ? `no Environment skill is named ${missing[0]}`
              : `no Environment skills are named ${missing.join(", ")}`,
        };
      }
      const folded = foldBatchChanges(beforeMap, change.changes);
      const changed: Array<{
        readonly name: string;
        readonly before: EnvironmentSkillRow;
        readonly after: BatchSkillState;
      }> = [];
      for (const [name, before] of beforeMap) {
        const after = folded.get(name)!;
        if (after.removed || after.enabled !== before.enabled || !sameScope(before.agents, after.agents)) {
          changed.push({ name, before, after });
        }
      }
      if (changed.length === 0) return { ok: true, action: "unchanged", revision: revision(), hash: hash() };
      for (const { name, before, after } of changed) {
        if (after.removed) {
          sql.exec("DELETE FROM t3flare_env_skill_files WHERE name = ?", name);
          sql.exec("DELETE FROM t3flare_env_skills WHERE name = ?", name);
        } else {
          if (after.enabled !== before.enabled)
            sql.exec("UPDATE t3flare_env_skills SET enabled = ? WHERE name = ?", after.enabled ? 1 : 0, name);
          if (!sameScope(before.agents, after.agents))
            sql.exec("UPDATE t3flare_env_skills SET agents = ? WHERE name = ?", scopeToDb(after.agents), name);
        }
      }
      const first = changed[0]!;
      const action: Extract<ChangeAnswer, { ok: true }>["action"] = first.after.removed
        ? "skill-remove"
        : first.after.enabled !== first.before.enabled
          ? first.after.enabled
            ? "skill-enable"
            : "skill-disable"
          : "skill-scope";
      sql.exec(
        "INSERT INTO t3flare_env_skill_meta (key, value) VALUES ('hash', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        next,
      );
      sql.exec(
        "INSERT INTO t3flare_env_skill_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        HASH_VERSION_KEY,
        HASH_VERSION,
      );
      const nextRevision = revision() + 1;
      sql.exec(
        "INSERT INTO t3flare_env_skill_meta (key, value) VALUES ('revision', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        String(nextRevision),
      );
      const entry: AuditEntry =
        changed.length === 1
          ? {
              ...actor,
              entity: "skills",
              at,
              action,
              target: first.name,
              before: auditView(first.before),
              after: auditView(get(first.name)),
            }
          : {
              ...actor,
              entity: "skills",
              at,
              action,
              target: changed.map((item) => item.name).join(", "),
              before: Object.fromEntries(changed.map((item) => [item.name, auditView(item.before)])),
              after: Object.fromEntries(changed.map((item) => [item.name, auditView(get(item.name))])),
            };
      harness.audit(entry);
      return { ok: true, action, revision: nextRevision, hash: next };
    }
    const before = change.kind === "install" ? get(change.skill.name) : get(change.name);
    let action: Extract<ChangeAnswer, { ok: true }>["action"];
    if (change.kind === "install") {
      const { skill, source } = change;
      if (
        before !== undefined &&
        before.digest === skill.digest &&
        before.repo === source.repo &&
        before.path === source.path &&
        before.ref === source.ref &&
        sameScope(before.agents, change.agents)
      ) {
        return { ok: true, action: "unchanged", revision: revision(), hash: hash() };
      }
      const problem = setProblem(
        list().map((row) => ({ name: row.name, bytes: row.bytes })),
        [{ name: skill.name, bytes: skill.bytes }],
      );
      if (problem !== undefined) return { ok: false, error: `${skill.name} was not kept: ${problem}` };
      sql.exec("DELETE FROM t3flare_env_skill_files WHERE name = ?", skill.name);
      sql.exec(
        `INSERT INTO t3flare_env_skills (name, description, repo, path, ref, commit_sha, digest, enabled, disable_model_invocation, saved_at, bytes, files, agents)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET description = excluded.description, repo = excluded.repo, path = excluded.path, ref = excluded.ref,
           commit_sha = excluded.commit_sha, digest = excluded.digest, disable_model_invocation = excluded.disable_model_invocation,
           saved_at = excluded.saved_at, bytes = excluded.bytes, files = excluded.files, agents = excluded.agents`,
        skill.name,
        skill.description,
        source.repo,
        source.path,
        source.ref,
        source.commit,
        skill.digest,
        1,
        skill.disableModelInvocation ? 1 : 0,
        at,
        skill.bytes,
        Object.keys(skill.files).length,
        scopeToDb(change.agents),
      );
      for (const [path, file] of Object.entries(skill.files)) {
        sql.exec(
          "INSERT INTO t3flare_env_skill_files (name, path, blob, size, sha256, content) VALUES (?, ?, ?, ?, ?, ?)",
          skill.name,
          path,
          file.blob,
          file.size,
          file.sha256,
          file.text,
        );
      }
      action = before === undefined ? "skill-install" : "skill-update";
    } else if (change.kind === "remove") {
      if (before === undefined) return { ok: false, error: `no Environment skill is named ${change.name}` };
      sql.exec("DELETE FROM t3flare_env_skill_files WHERE name = ?", change.name);
      sql.exec("DELETE FROM t3flare_env_skills WHERE name = ?", change.name);
      action = "skill-remove";
    } else {
      if (before === undefined) return { ok: false, error: `no Environment skill is named ${change.name}` };
      if (change.kind === "enable") {
        if (before.enabled === change.enabled)
          return { ok: true, action: "unchanged", revision: revision(), hash: hash() };
        sql.exec("UPDATE t3flare_env_skills SET enabled = ? WHERE name = ?", change.enabled ? 1 : 0, change.name);
        action = change.enabled ? "skill-enable" : "skill-disable";
      } else {
        // #362: an installed skill's agent scope, which the set's hash covers, so every Workspace remounts at once.
        if (sameScope(before.agents, change.agents))
          return { ok: true, action: "unchanged", revision: revision(), hash: hash() };
        sql.exec("UPDATE t3flare_env_skills SET agents = ? WHERE name = ?", scopeToDb(change.agents), change.name);
        action = "skill-scope";
      }
    }
    sql.exec(
      "INSERT INTO t3flare_env_skill_meta (key, value) VALUES ('hash', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      next,
    );
    sql.exec(
      "INSERT INTO t3flare_env_skill_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      HASH_VERSION_KEY,
      HASH_VERSION,
    );
    const nextRevision = revision() + 1;
    sql.exec(
      "INSERT INTO t3flare_env_skill_meta (key, value) VALUES ('revision', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      String(nextRevision),
    );
    const name = change.kind === "install" ? change.skill.name : change.name;
    const entry: AuditEntry = {
      ...actor,
      entity: "skills",
      at,
      action,
      target: name,
      before: auditView(before),
      after: auditView(get(name)),
    };
    harness.audit(entry);
    return { ok: true, action, revision: nextRevision, hash: next };
  };

  return {
    list,
    get,
    files: filesOf,
    content,
    /** The enabled set's hash: what a turn carries (plan §4.2). */
    hash,
    /** The Environment skills' own durable revision counter (#366), separate from Environment settings. */
    revision,
    /** The enabled set with every file's text, keyed `<name>/<path>`, and each skill's scope (#362): what a Workspace takes. */
    set: (): SkillSet => {
      const files: Record<string, string> = {};
      const agents: Record<string, SkillAgentScope> = {};
      for (const row of sql
        .exec(
          "SELECT f.name AS name, f.path AS path, f.content AS content, s.agents AS scope FROM t3flare_env_skill_files f JOIN t3flare_env_skills s ON s.name = f.name WHERE s.enabled = 1",
        )
        .toArray()) {
        const name = str(row.name);
        files[`${name}/${str(row.path)}`] = str(row.content);
        // `"all"` is the wire contract's default, left out so a set of only `"all"` skills reads as an older Environment's.
        const scope = scopeOf(row.scope);
        if (scope !== "all") agents[name] = scope;
      }
      return { hash: hash(), files, ...(Object.keys(agents).length === 0 ? {} : { agents }) };
    },
    /**
     * Applies `change` as one synchronous block (see the header). A change that names a scope is validated here —
     * unknown IDs and an empty subset are refused, a subset is normalized (deduplicated, `SKILL_AGENTS`' order) — so
     * every caller, not only the HTTP API, writes a scope the store keeps and `sameScope` compares canonically.
     * Without `expectedRevision` it tries again (three tries in all) when the revision moved while the set's hash was
     * made; with it (plan D15) it never retries, and a revision other than the one expected refuses the change as
     * `moved`.
     */
    apply: async (
      change: SkillChange,
      caller: string | AuditActor,
      at: number,
      expectedRevision?: number,
    ): Promise<ChangeAnswer> => {
      const actor: AuditActor = typeof caller === "string" ? { caller } : caller;
      if (change.kind === "install" || change.kind === "scope") {
        const problem = skillAgentScopeProblem(change.agents);
        if (problem !== undefined)
          return {
            ok: false,
            error: `the agents of ${change.kind === "install" ? change.skill.name : change.name} ${problem}`,
          };
      }
      if (change.kind === "batch") {
        if (change.changes.length === 0) return { ok: false, error: "at least one skill change is required" };
        for (const item of change.changes) {
          if (item.kind === "scope") {
            const problem = skillAgentScopeProblem(item.agents);
            if (problem !== undefined) return { ok: false, error: `the agents of ${item.name} ${problem}` };
          }
        }
      }
      const scoped: SkillChange =
        change.kind === "install" || change.kind === "scope"
          ? { ...change, agents: normalizeSkillAgentScope(change.agents) }
          : change.kind === "batch"
            ? {
                kind: "batch",
                changes: change.changes.map((item) =>
                  item.kind === "scope" ? { ...item, agents: normalizeSkillAgentScope(item.agents) } : item,
                ),
              }
            : change;
      if (expectedRevision !== undefined) {
        const moved = (current: number): ChangeAnswer => ({
          ok: false,
          error: `the Environment skills are at revision ${current}, not ${expectedRevision}; read them again`,
          moved: { revision: current },
        });
        const now = revision();
        if (now !== expectedRevision) return moved(now);
        const next = await skillSetHash({}, digestsAfter(scoped));
        return options.transactionSync(() => {
          const current = revision();
          return current === expectedRevision ? write(scoped, next, actor, at) : moved(current);
        });
      }
      for (let attempt = 0; attempt < 3; attempt++) {
        const current = revision();
        const next = await skillSetHash({}, digestsAfter(scoped));
        const answer = options.transactionSync(() =>
          revision() === current ? write(scoped, next, actor, at) : undefined,
        );
        if (answer !== undefined) return answer;
      }
      return { ok: false, error: "the Environment skills kept changing while this change was made; try again" };
    },
    /** A Workspace that refused or could not mount the set `hash` (plan §4.5): kept until it takes one. */
    noteRefusal: (refusal: SkillSetRefusal): void => {
      const kept = (options.kv.get<Array<SkillSetRefusal>>(REFUSALS_KEY) ?? []).filter(
        (entry) => entry.workspace !== refusal.workspace,
      );
      options.kv.put(REFUSALS_KEY, [...kept, refusal].slice(-REFUSALS_KEPT));
      console.log(
        JSON.stringify({
          t3flare: "skill-set-refused",
          workspace: refusal.workspace,
          hash: refusal.hash.slice(0, 12),
          message: refusal.message,
        }),
      );
    },
    /** A Workspace read the set: its refusal, if any, is dropped (it reports again if it refuses this one). */
    noteTaken: (workspace: string): void => {
      const kept = options.kv.get<Array<SkillSetRefusal>>(REFUSALS_KEY) ?? [];
      if (kept.some((entry) => entry.workspace === workspace))
        options.kv.put(
          REFUSALS_KEY,
          kept.filter((entry) => entry.workspace !== workspace),
        );
    },
    refusals: (): ReadonlyArray<SkillSetRefusal> => options.kv.get<Array<SkillSetRefusal>>(REFUSALS_KEY) ?? [],
  };
};
