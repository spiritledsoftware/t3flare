// The Settings page's Environment skills API (SPI-1148, plan §5; #362 the agent scope), under
// `/_t3flare/settings/api/skills`: the list, a view, and the owner's changes (preview, install, check, update, remove,
// enable, agents). `panel.ts` routes here after its guards (Access, JSON, Origin, `Sec-Fetch-Site`, CSRF), so these
// answer only well-formed requests. A GitHub failure is a 502 whose text is the failure's whole message; a request
// that runs out of time keeps nothing.
import {
  checkSkills,
  fetchSkills,
  type KeptForCheck,
  type Preview,
  previewSkills,
  type RepoReader,
  type SkillRepo,
} from "./fetch.ts";
import { MAX_SET_BYTES } from "./checks.ts";
import { parseSkillSource } from "./source.ts";
import type { ReadAccess } from "./contents.ts";
import type { AuditActor } from "../harness/store.ts";
import type { ChangeAnswer, EnvironmentSkillRow, SkillStore } from "./store.ts";
import { type SkillAgentScope, normalizeSkillAgentScope, skillAgentScopeProblem } from "@t3flare/skills";

/** The preview's word on files other than `SKILL.md` (plan A8). */
export const OTHER_FILES_NOTE = "Other files are checked when the skill is installed.";

export interface SkillsApiDeps {
  readonly store: SkillStore;
  /**
   * A reader of `repo` with the Environment's credential (`readAccessFor`). No budget for the whole request (SPI-1365):
   * each read has its own bound (`OUTSIDE_REQUEST_SECONDS`) and the reads are counted (`MAX_BLOB_READS`,
   * `MAX_SKILL_CANDIDATES`), and an awaited read does not hold the Environment DO from t3's work.
   */
  readonly reader: (repo: SkillRepo) => Promise<{ readonly reader: RepoReader; readonly how: ReadAccess["how"] }>;
  /** No installed repo is known: reads would be unauthenticated (shown on the page without minting, plan A9). */
  readonly unauthenticated: () => boolean;
  /** Who asked, as the audit log keeps it: a caller name, or every actor field (plan D15). */
  readonly caller: string | AuditActor;
  readonly now: () => number;
  /**
   * The Environment skills' revision the change was made against (plan D15, #366): a write refuses a moved one with 409
   * and never retries. An install of several skills expects it of the first, then each next one the revision the last left.
   */
  readonly expectedRevision?: number;
}

export type SkillsAnswer =
  | { readonly status: number; readonly json: unknown }
  | { readonly status: number; readonly text: string };

const ok = (json: unknown): SkillsAnswer => ({ status: 200, json });
const refuse = (status: number, text: string): SkillsAnswer => ({ status, text });

const short = (commit: string) => commit.slice(0, 7);

/** A store answer refused for a moved revision, as a 409 with the store's words. */
const movedAnswer = (answer: ChangeAnswer): SkillsAnswer | undefined =>
  !answer.ok && answer.moved !== undefined ? refuse(409, answer.error) : undefined;

/** A kept skill's GitHub URL for one of its files at its commit. */
export const fileUrl = (row: Pick<EnvironmentSkillRow, "repo" | "path" | "commit">, file: string): string =>
  `https://github.com/${row.repo}/blob/${row.commit}/${[...row.path.split("/").filter(Boolean), ...file.split("/")].map(encodeURIComponent).join("/")}`;

/** The kept skills and their totals against the set's limits, disabled ones apart (E3). */
export const skillsOverview = (deps: Pick<SkillsApiDeps, "store" | "unauthenticated">) => {
  const skills = deps.store.list();
  const enabled = skills.filter((skill) => skill.enabled);
  const bytes = skills.reduce((sum, skill) => sum + skill.bytes, 0);
  const disabledBytes = skills.filter((skill) => !skill.enabled).reduce((sum, skill) => sum + skill.bytes, 0);
  return {
    revision: deps.store.revision(),
    skills,
    totals: {
      count: skills.length,
      enabled: enabled.length,
      disabled: skills.length - enabled.length,
      bytes,
      disabledBytes,
      maxBytes: MAX_SET_BYTES,
    },
    hash: deps.store.hash(),
    unauthenticated: deps.unauthenticated(),
    refusals: deps.store.refusals(),
  };
};

/** `GET …/skills/view?name=`: `SKILL.md` as text, the other files as path, size and GitHub URL at the commit. */
export const viewSkill = (deps: Pick<SkillsApiDeps, "store">, name: string): SkillsAnswer => {
  const row = deps.store.get(name);
  if (row === undefined) return refuse(404, `No Environment skill is named ${name}.`);
  return ok({
    skill: row,
    skillMd: deps.store.content(name, "SKILL.md") ?? "",
    files: deps.store.files(name).map((file) => ({ path: file.path, size: file.size, url: fileUrl(row, file.path) })),
  });
};

const stringField = (body: Record<string, unknown>, key: string): string | undefined =>
  typeof body[key] === "string" ? body[key] : undefined;

/**
 * The `agents` field of a write (#362): `"all"` when absent, or the scope the store keeps. A subset is normalized
 * (deduplicated, `SKILL_AGENTS`' order); an unknown ID or an empty array is the request's own mistake.
 */
const scopeFromBody = (
  body: Record<string, unknown>,
): { readonly ok: true; readonly agents: SkillAgentScope } | { readonly ok: false; readonly error: string } => {
  if (body.agents === undefined) return { ok: true, agents: "all" };
  const problem = skillAgentScopeProblem(body.agents);
  return problem === undefined
    ? { ok: true, agents: normalizeSkillAgentScope(body.agents as SkillAgentScope) }
    : { ok: false, error: `agents ${problem}` };
};

/** `POST …/skills/preview` `{ source }`: the candidates at the resolved commit, each with what it would replace. */
const preview = async (deps: SkillsApiDeps, body: Record<string, unknown>): Promise<SkillsAnswer> => {
  const parsed = parseSkillSource(stringField(body, "source") ?? "");
  if (!parsed.ok) return refuse(400, parsed.message);
  const { source } = parsed;
  const { reader, how } = await deps.reader({ owner: source.owner, name: source.name });
  const found = await previewSkills(reader, source);
  if (found.status === "failed") return refuse(502, found.message);
  return ok({
    ...found,
    how,
    note: OTHER_FILES_NOTE,
    skills: found.skills.map((skill) => {
      const kept = deps.store.get(skill.name);
      const same =
        kept !== undefined &&
        kept.repo === source.repo &&
        kept.path === skill.path &&
        kept.ref === source.ref &&
        kept.digest === skill.digest;
      return {
        ...skill,
        ...(kept === undefined
          ? {}
          : same
            ? { unchanged: true }
            : { replaces: { repo: kept.repo, path: kept.path, ref: kept.ref, commit: short(kept.commit) } }),
      };
    }),
  });
};

/**
 * Why a fetch differs from what the owner was shown (plan D8), or undefined. `digests`, when sent (an Open change's
 * apply: the Settings server keeps each skill's digest from its preview), names each folder's digest; a fetched skill
 * whose folder has another digest refuses the whole change. The panel sends none: its own preview is its confirmation.
 */
const digestProblem = (
  digests: unknown,
  skills: ReadonlyArray<{ readonly name: string; readonly path: string; readonly digest: string }>,
): string | undefined => {
  if (digests === undefined) return undefined;
  if (digests === null || typeof digests !== "object" || Array.isArray(digests))
    return "digests is an object of folders and digests";
  const shown = digests as Readonly<Record<string, unknown>>;
  const differs = skills.filter((skill) => shown[skill.path] !== skill.digest).map((skill) => skill.name);
  return differs.length === 0
    ? undefined
    : `Not installed: ${differs.join(", ")} at this commit differ from what the owner was shown; nothing was kept.`;
};

/**
 * The Skills of `source` at `commit`, each with its `SKILL.md` text and file paths (the Change page, plan D8 and D10),
 * or why not. `folders` keeps only the skills in those folders.
 */
export const previewAtCommit = async (
  deps: Pick<SkillsApiDeps, "reader" | "now">,
  input: { readonly source: string; readonly commit: string; readonly folders?: ReadonlyArray<string> },
): Promise<{ readonly ok: true; readonly preview: Preview } | { readonly ok: false; readonly error: string }> => {
  const parsed = parseSkillSource(input.source);
  if (!parsed.ok) return { ok: false, error: parsed.message };
  if (!/^[0-9a-f]{40}$/.test(input.commit)) return { ok: false, error: "commit is a 40-hex commit" };
  const source = { ...parsed.source, ref: input.commit };
  const { reader } = await deps.reader({ owner: source.owner, name: source.name });
  const found = await previewSkills(reader, source, { detail: true });
  if (found.status === "failed") return { ok: false, error: found.message };
  const skills =
    input.folders === undefined ? found.skills : found.skills.filter((skill) => input.folders!.includes(skill.path));
  return { ok: true, preview: { ...found, ref: parsed.source.ref, commit: input.commit, skills } };
};

/** `POST …/skills/install` `{ source, commit, folders }`: the folders the owner picked, fetched again at the previewed commit. */
const install = async (deps: SkillsApiDeps, body: Record<string, unknown>): Promise<SkillsAnswer> => {
  const parsed = parseSkillSource(stringField(body, "source") ?? "");
  if (!parsed.ok) return refuse(400, parsed.message);
  const commit = stringField(body, "commit") ?? "";
  if (!/^[0-9a-f]{40}$/.test(commit)) return refuse(400, "commit is the 40-hex commit the preview answered");
  const folders = Array.isArray(body.folders)
    ? body.folders.filter((folder): folder is string => typeof folder === "string")
    : [];
  if (folders.length === 0) return refuse(400, "folders names at least one skill's folder from the preview");
  // #362: the scope every installed skill takes; `"all"` when the request names none.
  const scope = scopeFromBody(body);
  if (!scope.ok) return refuse(400, scope.error);
  const { source } = parsed;
  const { reader } = await deps.reader({ owner: source.owner, name: source.name });
  const fetched = await fetchSkills(reader, { repo: { owner: source.owner, name: source.name }, commit, folders });
  // Too many files is the request's own limit, not GitHub's failure.
  if (fetched.status === "failed") return refuse(fetched.kind === "too_many" ? 422 : 502, fetched.message);
  const changed = digestProblem(body.digests, fetched.skills);
  if (changed !== undefined) return refuse(422, changed);
  const results: Array<{
    readonly name: string;
    readonly path: string;
    readonly action?: string;
    readonly error?: string;
  }> = [];
  let expected = deps.expectedRevision;
  for (const skill of fetched.skills) {
    const answer = await deps.store.apply(
      {
        kind: "install",
        skill,
        source: { repo: source.repo, path: skill.path, ref: source.ref, commit },
        agents: scope.agents,
      },
      deps.caller,
      deps.now(),
      expected,
    );
    // Moved before anything was kept: the whole install is refused, as any other write is.
    if (results.length === 0) {
      const moved = movedAnswer(answer);
      if (moved !== undefined) return moved;
    }
    if (answer.ok && expected !== undefined) expected = answer.revision;
    results.push(
      answer.ok
        ? { name: skill.name, path: skill.path, action: answer.action }
        : { name: skill.name, path: skill.path, error: answer.error },
    );
  }
  for (const refused of fetched.refused)
    results.push({ name: refused.path.split("/").at(-1) || source.name, path: refused.path, error: refused.message });
  return ok({ commit, results, hash: deps.store.hash(), revision: deps.store.revision() });
};

/** The kept skills' files' blob SHAs, as an update check compares them. */
const keptForCheck = (deps: SkillsApiDeps, row: EnvironmentSkillRow): KeptForCheck => ({
  name: row.name,
  path: row.path,
  digest: row.digest,
  files: Object.fromEntries(deps.store.files(row.name).map((file) => [file.path, file.blob])),
});

/** `POST …/skills/check` `{ names? }`: grouped by repo and ref, one commit and one tree per group, no file read. */
const check = async (deps: SkillsApiDeps, body: Record<string, unknown>): Promise<SkillsAnswer> => {
  const names = Array.isArray(body.names)
    ? new Set(body.names.filter((name): name is string => typeof name === "string"))
    : undefined;
  const rows = deps.store.list().filter((row) => names === undefined || names.has(row.name));
  const groups = new Map<string, Array<EnvironmentSkillRow>>();
  for (const row of rows) {
    const key = JSON.stringify([row.repo, row.ref]);
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  const results: Array<Record<string, unknown>> = [];
  const hows = new Set<ReadAccess["how"]>();
  const keys = [...groups.keys()];
  for (const key of keys) {
    const group = groups.get(key)!;
    const [owner = "", name = ""] = group[0]!.repo.split("/");
    const { reader, how } = await deps.reader({ owner, name });
    hows.add(how);
    const checked = await checkSkills(reader, {
      repo: { owner, name },
      ref: group[0]!.ref,
      kept: group.map((row) => keptForCheck(deps, row)),
    });
    if (checked.status === "failed") {
      for (const row of group) results.push({ name: row.name, status: "failed", message: checked.message });
      continue;
    }
    for (const result of checked.results) {
      const row = group.find((each) => each.name === result.name)!;
      results.push({
        ...result,
        from: short(row.commit),
        ...(result.status === "update" ? { commit: checked.commit, to: short(checked.commit) } : {}),
      });
    }
  }
  // Said as the preview says it (plan §3.2): reads from GitHub's shared unauthenticated limit, when any were.
  const how = hows.has("unauthenticated")
    ? "unauthenticated"
    : hows.has("installation")
      ? "installation"
      : hows.size === 0
        ? undefined
        : "repo";
  return ok({
    results,
    ...(how === undefined ? {} : { how }),
  });
};

/** `POST …/skills/update` `{ name, commit, agents? }`: the kept skill's folder at that commit, under the same name. */
const update = async (deps: SkillsApiDeps, body: Record<string, unknown>): Promise<SkillsAnswer> => {
  const name = stringField(body, "name") ?? "";
  const commit = stringField(body, "commit") ?? "";
  const row = deps.store.get(name);
  if (row === undefined) return refuse(404, `No Environment skill is named ${name}.`);
  if (!/^[0-9a-f]{40}$/.test(commit)) return refuse(400, "commit is the 40-hex commit the check answered");
  // #362: the scope the updated skill keeps, or the one the request moves it to.
  const scope = body.agents === undefined ? { ok: true as const, agents: row.agents } : scopeFromBody(body);
  if (!scope.ok) return refuse(400, scope.error);
  const [owner = "", repoName = ""] = row.repo.split("/");
  const { reader } = await deps.reader({ owner, name: repoName });
  const fetched = await fetchSkills(reader, { repo: { owner, name: repoName }, commit, folders: [row.path] });
  if (fetched.status === "failed") return refuse(502, fetched.message);
  const [skill] = fetched.skills;
  if (skill === undefined)
    return refuse(
      422,
      `${name} was not updated, and is kept at ${short(row.commit)}: ${fetched.refused.map((refused) => refused.message).join("; ")}`,
    );
  if (skill.name !== name)
    return refuse(
      422,
      `${name} was not updated: at ${short(commit)} its SKILL.md names it ${skill.name}. Install it under that name; removing ${name} is your choice.`,
    );
  const changed = digestProblem(body.digests, [skill]);
  if (changed !== undefined) return refuse(422, changed);
  const before = new Map(deps.store.files(name).map((file) => [file.path, file.blob]));
  const after = new Map(Object.entries(skill.files).map(([path, file]) => [path, file.blob]));
  const answer = await deps.store.apply(
    { kind: "install", skill, source: { repo: row.repo, path: row.path, ref: row.ref, commit }, agents: scope.agents },
    deps.caller,
    deps.now(),
    deps.expectedRevision,
  );
  if (!answer.ok) return movedAnswer(answer) ?? refuse(422, answer.error);
  return ok({
    name,
    action: answer.action,
    from: row.commit,
    to: commit,
    added: [...after.keys()].filter((path) => !before.has(path)).sort(),
    changed: [...after]
      .filter(([path, blob]) => before.has(path) && before.get(path) !== blob)
      .map(([path]) => path)
      .sort(),
    removed: [...before.keys()].filter((path) => !after.has(path)).sort(),
    revision: answer.revision,
    hash: answer.hash,
  });
};

/** Resolves single `name` or batch `names` from a skill write body (mutually exclusive). */
const targetNamesFromBody = (
  body: Record<string, unknown>,
):
  | { readonly ok: true; readonly batch: boolean; readonly names: ReadonlyArray<string> }
  | { readonly ok: false; readonly error: string } => {
  if (body.name !== undefined && body.names !== undefined)
    return { ok: false, error: "provide either name or names, not both" };
  if (body.names !== undefined) {
    if (!Array.isArray(body.names) || body.names.length === 0)
      return { ok: false, error: "names must be a non-empty array of Environment skill names" };
    const seen = new Set<string>();
    const names: Array<string> = [];
    for (const entry of body.names) {
      if (typeof entry !== "string" || entry.trim() === "")
        return { ok: false, error: "names must contain non-empty skill names" };
      if (!seen.has(entry)) {
        seen.add(entry);
        names.push(entry);
      }
    }
    return { ok: true, batch: true, names };
  }
  return { ok: true, batch: false, names: [stringField(body, "name") ?? ""] };
};

/** `POST …/skills/remove` `{ name | names }` and `…/skills/enable` `{ name | names, enabled }`. */
const removeOrEnable = async (
  deps: SkillsApiDeps,
  body: Record<string, unknown>,
  op: "remove" | "enable",
): Promise<SkillsAnswer> => {
  const target = targetNamesFromBody(body);
  if (!target.ok) return refuse(400, target.error);
  if (op === "enable" && typeof body.enabled !== "boolean") return refuse(400, "the body is { name | names, enabled }");
  const enabled = body.enabled === true;
  const answer = await deps.store.apply(
    target.batch
      ? {
          kind: "batch",
          changes: target.names.map((name) =>
            op === "remove" ? ({ kind: "remove", name } as const) : ({ kind: "enable", name, enabled } as const),
          ),
        }
      : op === "remove"
        ? { kind: "remove", name: target.names[0]! }
        : { kind: "enable", name: target.names[0]!, enabled },
    deps.caller,
    deps.now(),
    deps.expectedRevision,
  );
  return answer.ok ? ok(answer) : (movedAnswer(answer) ?? refuse(404, `${answer.error}.`));
};

/** `POST …/skills/agents` `{ name | names, agents }` (#362): installed skill(s)' agent scope. */
const changeAgents = async (deps: SkillsApiDeps, body: Record<string, unknown>): Promise<SkillsAnswer> => {
  const target = targetNamesFromBody(body);
  if (!target.ok) return refuse(400, target.error);
  if (body.agents === undefined) return refuse(400, "the body is { name | names, agents }");
  const scope = scopeFromBody(body);
  if (!scope.ok) return refuse(400, scope.error);
  const answer = await deps.store.apply(
    target.batch
      ? {
          kind: "batch",
          changes: target.names.map((name) => ({ kind: "scope", name, agents: scope.agents }) as const),
        }
      : { kind: "scope", name: target.names[0]!, agents: scope.agents },
    deps.caller,
    deps.now(),
    deps.expectedRevision,
  );
  return answer.ok ? ok(answer) : (movedAnswer(answer) ?? refuse(404, `${answer.error}.`));
};

/** The write routes, by their path after `/api/skills`. */
export const SKILLS_WRITE_ROUTES = [
  "/preview",
  "/install",
  "/check",
  "/update",
  "/remove",
  "/enable",
  "/agents",
] as const;

/** A write route's answer to `body` (already through the panel's guards). */
export const skillsChange = (
  deps: SkillsApiDeps,
  route: (typeof SKILLS_WRITE_ROUTES)[number],
  body: Record<string, unknown>,
): Promise<SkillsAnswer> => {
  switch (route) {
    case "/preview":
      return preview(deps, body);
    case "/install":
      return install(deps, body);
    case "/check":
      return check(deps, body);
    case "/update":
      return update(deps, body);
    case "/remove":
      return removeOrEnable(deps, body, "remove");
    case "/enable":
      return removeOrEnable(deps, body, "enable");
    case "/agents":
      return changeAgents(deps, body);
  }
};
