// The Environment skills store (#362's storage): the `agents` column's migration and its NULL meaning `"all"`, the
// normalization a write applies, and the set's hash over the per-agent mounted view — so a scope change moves the hash,
// and only the agents a skill is scoped to see it. Plain Node SQLite, as the adapter's own tests.
import { describe, expect, it } from "vitest";

import { EMPTY_SKILL_SET_HASH, type SkillAgentScope, skillSetHash, SKILL_AGENTS } from "@t3flare/skills";

import { harnessStore } from "../src/harness/store.ts";
import type { FetchedSkill } from "../src/skills/fetch.ts";
import { skillStore } from "../src/skills/store.ts";
import { nodeSqlStorage } from "./nodeSqlStorage.ts";

const md = (name: string) => `---\nname: ${name}\ndescription: What ${name} does.\n---\nSteps.\n`;

/** A stand-in digest: the store only ever compares it, and the expected hashes below use the real `sha256Hex`. */
const fakeSha = (text: string): string => {
  let hash = 5381;
  for (let at = 0; at < text.length; at += 1) hash = ((hash * 33) ^ text.charCodeAt(at)) >>> 0;
  return hash.toString(16).padStart(8, "0").repeat(8);
};

/** A fetched Skill as `fetchSkills` answers one: one `SKILL.md`, its blob SHA, size and SHA-256. */
const fetched = (name: string): FetchedSkill => {
  const text = md(name);
  return {
    name,
    description: `What ${name} does.`,
    path: `tools/${name}`,
    disableModelInvocation: false,
    digest: `${name}-digest`,
    bytes: text.length,
    files: { "SKILL.md": { text, blob: `${name}-blob`, size: text.length, sha256: fakeSha(text) } },
  };
};

/** The store over fresh SQLite, after `before` has had its say (the pre-#362 schema, in the migration's test). */
const make = (before?: (sql: ReturnType<typeof nodeSqlStorage>) => void) => {
  const sql = nodeSqlStorage();
  before?.(sql);
  const kv = new Map<string, unknown>();
  const api = {
    get: <T>(key: string) => kv.get(key) as T | undefined,
    put: <T>(key: string, value: T) => void kv.set(key, value),
  };
  return skillStore({ sql, transactionSync: (closure) => closure(), harness: harnessStore(api), kv: api });
};

const install = (store: ReturnType<typeof make>, skill: FetchedSkill, agents: SkillAgentScope) =>
  store.apply(
    {
      kind: "install",
      skill,
      source: { repo: "owner/repo", path: skill.path, ref: null, commit: "c".repeat(40) },
      agents,
    },
    "test",
    1_000,
  );

describe("the agents column (#362)", () => {
  it('is added to a table made before it, whose NULL reads as "all"', () => {
    const store = make((sql) => {
      // The pre-#362 schema, with a row only its own writer could have made.
      sql.exec(`CREATE TABLE t3flare_env_skills (
        name TEXT PRIMARY KEY, description TEXT NOT NULL, repo TEXT NOT NULL, path TEXT NOT NULL, ref TEXT, commit_sha TEXT NOT NULL,
        digest TEXT NOT NULL, enabled INTEGER NOT NULL, disable_model_invocation INTEGER NOT NULL, saved_at INTEGER NOT NULL,
        bytes INTEGER NOT NULL, files INTEGER NOT NULL)`);
      sql.exec(
        `INSERT INTO t3flare_env_skills VALUES ('old', 'Old.', 'owner/repo', 'tools/old', NULL, '${"c".repeat(40)}', 'd', 1, 0, 0, 10, 1)`,
      );
    });
    expect(store.get("old")?.agents).toBe("all");
    expect(store.list().map((row) => row.agents)).toEqual(["all"]);
  });

  it("synchronously upgrades a legacy flat hash on the very first read and persists hash_version", async () => {
    const oldHash = "f".repeat(64);
    const text = md("a");
    let db!: ReturnType<typeof nodeSqlStorage>;
    const store = make((sql) => {
      db = sql;
      // The pre-#362 tables, a kept skill with its file, and the flat-format hash without `hash_version`: no caller
      // may observe the flat hash, and `hash_version` must be persisted atomically with the projected hash.
      sql.exec(`CREATE TABLE t3flare_env_skills (
        name TEXT PRIMARY KEY, description TEXT NOT NULL, repo TEXT NOT NULL, path TEXT NOT NULL, ref TEXT, commit_sha TEXT NOT NULL,
        digest TEXT NOT NULL, enabled INTEGER NOT NULL, disable_model_invocation INTEGER NOT NULL, saved_at INTEGER NOT NULL,
        bytes INTEGER NOT NULL, files INTEGER NOT NULL)`);
      sql.exec(
        "CREATE TABLE t3flare_env_skill_files (name TEXT NOT NULL, path TEXT NOT NULL, blob TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL, content TEXT NOT NULL, PRIMARY KEY (name, path))",
      );
      sql.exec("CREATE TABLE t3flare_env_skill_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      sql.exec(
        `INSERT INTO t3flare_env_skills VALUES ('a', 'What a does.', 'owner/repo', 'tools/a', NULL, '${"c".repeat(40)}', 'd', 1, 0, 0, ${text.length}, 1)`,
      );
      sql.exec(
        "INSERT INTO t3flare_env_skill_files VALUES ('a', 'SKILL.md', 'blob', ?, ?, ?)",
        text.length,
        fakeSha(text),
        text,
      );
      sql.exec("INSERT INTO t3flare_env_skill_meta VALUES ('hash', ?)", oldHash);
    });
    const expected = await skillSetHash(
      {},
      Object.fromEntries(SKILL_AGENTS.map((agent) => [`${agent}/a/SKILL.md`, fakeSha(text)])),
    );
    expect(store.hash()).toBe(expected);
    expect(store.set().hash).toBe(expected);
    const [version] = db.exec("SELECT value FROM t3flare_env_skill_meta WHERE key = 'hash_version'").toArray();
    expect(version?.value).toBe("2");

    // Simulate a DB whose `agents` column already exists but `hash_version` was never persisted (e.g. interrupted
    // isolate): reopening the store still rewrites the legacy hash synchronously on first read.
    db.exec("DELETE FROM t3flare_env_skill_meta WHERE key = 'hash_version'");
    db.exec("UPDATE t3flare_env_skill_meta SET value = ? WHERE key = 'hash'", oldHash);
    const kv = new Map<string, unknown>();
    const api = {
      get: <T>(key: string) => kv.get(key) as T | undefined,
      put: <T>(key: string, value: T) => void kv.set(key, value),
    };
    const reopened = skillStore({
      sql: db,
      transactionSync: (closure) => closure(),
      harness: harnessStore(api),
      kv: api,
    });
    expect(reopened.hash()).toBe(expected);
    const [reopenedVersion] = db.exec("SELECT value FROM t3flare_env_skill_meta WHERE key = 'hash_version'").toArray();
    expect(reopenedVersion?.value).toBe("2");
  });

  it("refuses a change whose scope is not one, whatever the caller", async () => {
    const store = make();
    const a = fetched("a");
    for (const agents of [["claude", "gpt"], [], "codex", { pi: true }])
      expect(await install(store, a, agents as unknown as "all"), JSON.stringify(agents)).toMatchObject({ ok: false });
    expect(store.get("a")).toBeUndefined();
  });

  it('stores a subset normalized (deduplicated, SKILL_AGENTS\' order) and "all" as NULL, distinct from all six', async () => {
    const store = make();
    const skill = fetched("a");
    await install(store, skill, ["claude", "pi", "pi"]);
    expect(store.get("a")?.agents).toEqual(["pi", "claude"]);
    await store.apply({ kind: "scope", name: "a", agents: [...SKILL_AGENTS] }, "test", 2_000);
    // Explicitly all six stays the six, not "all": an agent added later is not in it.
    expect(store.get("a")?.agents).toEqual([...SKILL_AGENTS]);
    expect(store.get("a")?.agents).not.toBe("all");
    await store.apply({ kind: "scope", name: "a", agents: "all" }, "test", 3_000);
    expect(store.get("a")?.agents).toBe("all");
  });
});

describe("a scope change and the set's hash (#362)", () => {
  it("moves the hash the moment the scope does, over the per-agent mounted view", async () => {
    const store = make();
    const skill = fetched("a");
    await install(store, skill, "all");
    // The hash is the one over the projection: every agent's copy of the file's digest.
    const everyAgent = await skillSetHash(
      {},
      Object.fromEntries(SKILL_AGENTS.map((agent) => [`${agent}/a/SKILL.md`, skill.files["SKILL.md"]!.sha256])),
    );
    expect(store.hash()).toBe(everyAgent);
    await store.apply({ kind: "scope", name: "a", agents: ["pi"] }, "test", 2_000);
    const piHash = store.hash();
    expect(piHash).not.toBe(everyAgent);
    expect(piHash).toBe(await skillSetHash({}, { "pi/a/SKILL.md": skill.files["SKILL.md"]!.sha256 }));
    expect(await store.apply({ kind: "scope", name: "a", agents: ["pi"] }, "test", 3_000)).toMatchObject({
      ok: true,
      action: "unchanged",
      hash: piHash,
    });
    expect((await store.apply({ kind: "scope", name: "nope", agents: ["pi"] }, "test", 4_000)).ok).toBe(false);
  });

  it("serves a set that names each non-\"all\" skill's scope, and drops a disabled skill's files", async () => {
    const store = make();
    const a = fetched("a");
    const b = fetched("b");
    await install(store, a, ["pi", "durable"]);
    await install(store, b, "all");
    expect(store.set()).toMatchObject({
      files: { "a/SKILL.md": a.files["SKILL.md"]!.text, "b/SKILL.md": b.files["SKILL.md"]!.text },
      agents: { a: ["durable", "pi"] },
    });
    await store.apply({ kind: "enable", name: "a", enabled: false }, "test", 3_000);
    const disabled = store.set();
    expect(disabled.files).toEqual({ "b/SKILL.md": b.files["SKILL.md"]!.text });
    expect(disabled.agents).toBeUndefined();
  });

  it("re-installing the same content with another scope updates it, and with the same leaves it unchanged", async () => {
    const store = make();
    const a = fetched("a");
    await install(store, a, ["pi"]);
    expect(await install(store, a, ["claude"])).toMatchObject({ ok: true, action: "skill-update" });
    expect(store.get("a")?.agents).toEqual(["claude"]);
    expect(await install(store, a, ["claude"])).toMatchObject({ ok: true, action: "unchanged" });
    // A scope to "all" is the default an install takes.
    await install(store, a, "all");
    expect(store.get("a")?.agents).toBe("all");
  });

  it("folds repeated and contradicting batch items sequentially so DB rows, revision, and set hash stay consistent (#447)", async () => {
    const store = make();
    const a = fetched("a");
    const b = fetched("b");
    await install(store, a, "all");
    await install(store, b, "all");
    const revBefore = store.revision();
    const hashBefore = store.hash();

    // Contradicting toggle back to initial state is a net no-op: DB, revision, and hash all stay unchanged.
    expect(
      await store.apply(
        {
          kind: "batch",
          changes: [
            { kind: "enable", name: "a", enabled: false },
            { kind: "enable", name: "a", enabled: true },
          ],
        },
        "test",
        2_000,
      ),
    ).toEqual({ ok: true, action: "unchanged", revision: revBefore, hash: hashBefore });
    expect(store.get("a")?.enabled).toBe(true);
    expect(store.revision()).toBe(revBefore);
    expect(store.hash()).toBe(hashBefore);

    // Repeated scope writes plus remove-then-enable on the same skill: final DB state and persisted hash agree.
    const mixed = await store.apply(
      {
        kind: "batch",
        changes: [
          { kind: "scope", name: "a", agents: ["pi"] },
          { kind: "scope", name: "a", agents: ["claude"] },
          { kind: "remove", name: "b" },
          { kind: "enable", name: "b", enabled: true },
        ],
      },
      "test",
      3_000,
    );
    const expectedClaudeHash = await skillSetHash({}, { "claude/a/SKILL.md": a.files["SKILL.md"]!.sha256 });
    expect(mixed).toEqual({ ok: true, action: "skill-scope", revision: revBefore + 1, hash: expectedClaudeHash });
    expect(store.get("a")?.agents).toEqual(["claude"]);
    expect(store.get("b")).toBeUndefined();
    expect(store.hash()).toBe(expectedClaudeHash);

    // Scope toggled back to current plus disable on the same skill leaves only the net disable in DB and hash.
    const disabled = await store.apply(
      {
        kind: "batch",
        changes: [
          { kind: "scope", name: "a", agents: ["pi"] },
          { kind: "scope", name: "a", agents: ["claude"] },
          { kind: "enable", name: "a", enabled: false },
        ],
      },
      "test",
      4_000,
    );
    expect(disabled).toEqual({
      ok: true,
      action: "skill-disable",
      revision: revBefore + 2,
      hash: EMPTY_SKILL_SET_HASH,
    });
    expect(store.get("a")?.enabled).toBe(false);
    expect(store.get("a")?.agents).toEqual(["claude"]);
    expect(store.hash()).toBe(EMPTY_SKILL_SET_HASH);
  });
});
