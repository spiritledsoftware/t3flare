// Repo skills' discovery (SPI-1147 §1):
// what a Skill is, how its `SKILL.md` is read, and the walk from a thread's cwd up to the repo root through each
// directory's `.pi/skills`, `.agents/skills` and `.claude/skills`. It reads files only, through `SkillFiles`, so the
// Workspace DO runs it next to its storage and never starts the Container (ADR-0009).
//
// An Environment skill beats a Repo skill of the same name (SPI-1001's shared decisions), and what is
// not taken is reported in `skipped` with its reason, so a skill that does not show can be explained.
import { parse } from "yaml";

import type { SkillRoot } from "./cliRoots.ts";

/** A Skill: a directory with a `SKILL.md` whose frontmatter names and describes it. */
export interface Skill {
  readonly name: string;
  readonly description: string;
  /** The absolute path of its `SKILL.md`, inside the Workspace (`/workspace/repo/…`). */
  readonly filePath: string;
  /** `disable-model-invocation: true`: for the owner to name, so the agent's listing leaves it out. */
  readonly disableModelInvocation: boolean;
}

/** A `SKILL.md` that is not taken, and why. */
export interface SkippedSkill {
  readonly path: string;
  readonly reason: string;
}

/**
 * What discovery found: the Skills in precedence order, those skipped, how many Repo skills the cap left out, and the
 * cap (`repoSkills`, `SkillLimits.repoSkills`) when it left any out, so the listing can name it.
 */
export interface SkillDiscovery {
  readonly skills: ReadonlyArray<Skill>;
  readonly skipped: ReadonlyArray<SkippedSkill>;
  readonly omitted: number;
  readonly repoSkills?: number;
}

export interface ListedEntry {
  /** The path relative to the listed directory. */
  readonly path: string;
  readonly kind: "file" | "directory" | "symlink";
}

/**
 * One directory's listing: its entries, and whether the listing stopped before the end (`truncated`), at `maxEntries`
 * or at the listing's own size or time bound.
 */
export interface DirectoryListing {
  readonly entries: ReadonlyArray<ListedEntry>;
  readonly truncated: boolean;
}

/** What discovery reads: the Workspace's own files. */
export interface SkillFiles {
  /** The files, directories and links below `directory` (recursive, links not followed), at most `maxEntries`; none when absent. */
  readonly list: (directory: string, maxEntries: number) => Promise<DirectoryListing>;
  /** A file's text, or undefined when it cannot be read. */
  readonly read: (path: string) => Promise<string | undefined>;
}

/** Where each directory's skills are, in precedence order: the Durable agent's (a CLI agent's are `CLI_ROOTS`'). */
export const SKILL_ROOTS = [".pi/skills", ".agents/skills", ".claude/skills"] as const;

/** The longest description kept, the Agent Skills limit: a repo's skills are not trusted to size the prompt. */
export const MAX_DESCRIPTION_LENGTH = 1024;

/**
 * The most entries t3flare lists in one skills directory, a link in it to a folder elsewhere, or a Prompt templates
 * directory (SPI-1365, SPI-1387): each listing is held whole in the Workspace DO's isolate, a few hundred KB at this
 * count. A value only t3flare's machinery uses.
 */
export const DIRECTORY_LISTING_ENTRIES = 5000;

/**
 * How far discovery reads (SPI-1365: the Environment setting `repoSkillsListed`; SPI-1387: the listing constant
 * `DIRECTORY_LISTING_ENTRIES`): the most Repo skills kept, nearest first, each listed in the
 * agent's prompt; the most entries listed in one skills directory; and the most read from a directory a skills link
 * points to, which may lead anywhere.
 */
export interface SkillLimits {
  readonly repoSkills: number;
  readonly rootEntries: number;
  readonly linkedEntries: number;
}

/** The limits where none are given: `repoSkillsListed`'s default and `DIRECTORY_LISTING_ENTRIES`. */
export const DEFAULT_SKILL_LIMITS: SkillLimits = {
  repoSkills: 100,
  rootEntries: DIRECTORY_LISTING_ENTRIES,
  linkedEntries: DIRECTORY_LISTING_ENTRIES,
};

/**
 * The size and time a directory's listing may take (pi-durable's `listFiles` defaults, which computer-env keeps and
 * t3flare passes no other): a listing stops at the first of them or `maxEntries`.
 */
export const LISTING_BOUNDS = "4 MiB of names or 10 s";

/**
 * Why a directory's listing left skills or templates out (SPI-1387, ADR-0049 §4), when it stopped before the end:
 * `listed` of its entries, `maxEntries` being t3flare's fixed limit, else its size or time bound. Undefined for a
 * listing that ran to its end, however many entries it had.
 */
export const listingStopped = (listing: DirectoryListing, maxEntries: number): string | undefined =>
  !listing.truncated
    ? undefined
    : listing.entries.length >= maxEntries
      ? `its listing stopped at ${maxEntries.toLocaleString("en-US")} entries, t3flare's fixed limit; any past them are not found`
      : `its listing stopped at ${listing.entries.length.toLocaleString("en-US")} entries, at its bound of ${LISTING_BOUNDS}; any past them are not found`;

/**
 * t3's mention token, copied from `SKILL_MENTION_PATTERN` in `t3code/packages/shared/src/composerInlineTokens.ts` (used
 * by `inlineSkills.ts`'s `matchInlineSkills`): a currency sign after whitespace, start, script punctuation or emphasis
 * markers, then a name with an alphanumeric first character and a letter, not money-like (`5k`, `40mn`, `50-100k`),
 * followed by a trailing boundary. Copied, not imported, so the agents Worker loads no t3 code;
 * `apps/environment/test/skillExpansion.test.ts` pins it to t3's `SKILL_MENTION_PATTERN`.
 */
const SCRIPT_PUNCTUATION = /(?=[　-〿＀-￯،؛؟۔])[\p{P}\p{S}]/u;
const SKILL_TRAILING_PUNCTUATION = `*~.,;:!?…)]}"'’”»`;
const SKILL_TRAILING_END = String.raw`\s|$|${SCRIPT_PUNCTUATION.source}`;
const SKILL_TRAILING_BOUNDARY = String.raw`(?=${SKILL_TRAILING_END}|[${SKILL_TRAILING_PUNCTUATION.replaceAll("]", "\\]")}]+(?=${SKILL_TRAILING_END}))`;
const AMOUNT = String.raw`[0-9][0-9_]*(?:[kK]|[mMbBtT]n?|[eE][0-9]+)?`;
const SKILL_MENTION_SOURCE = String.raw`((?:^|\s|${SCRIPT_PUNCTUATION.source})[*~]*)\p{Sc}(?!${AMOUNT}(?:-${AMOUNT})?(?![a-zA-Z0-9_-]|:[a-zA-Z0-9_-]))(?=[a-zA-Z0-9:_-]*[a-zA-Z])([a-zA-Z0-9][a-zA-Z0-9_-]*(?::[a-zA-Z0-9_-]+)*)`;
export const SKILL_TOKEN_REGEX = new RegExp(`${SKILL_MENTION_SOURCE}${SKILL_TRAILING_BOUNDARY}`, "gu");

/** Whether `$name` is a mention t3 recognises (`SKILL_TOKEN_REGEX`), within the Agent Skills' 64 characters. */
export const isMentionable = (name: string): boolean =>
  name.length <= 64 && [...`$${name}`.matchAll(SKILL_TOKEN_REGEX)].some((match) => match[2] === name);

export const join = (directory: string, path: string): string =>
  directory === "/" ? `/${path}` : `${directory}/${path}`;

/** `path` without its trailing `/`s, `/` for the root: a loop, where a regex would take quadratic time over a run of them. */
export const withoutTrailingSlashes = (path: string): string => {
  let end = path.length;
  while (end > 0 && path[end - 1] === "/") end--;
  return path.slice(0, end) || "/";
};

/** `text`'s YAML frontmatter, as pi's `parseFrontmatter` finds it, or undefined. */
const frontmatterOf = (text: string): string | undefined => {
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  if (!normalized.startsWith("---")) return undefined;
  const end = normalized.indexOf("\n---", 3);
  return end === -1 ? undefined : normalized.slice(4, end);
};

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** `text`'s frontmatter as YAML fields, or why it has none: what a `SKILL.md` declares (also SPI-1148's install). */
export const frontmatterFields = (
  text: string,
):
  | { readonly ok: true; readonly fields: Readonly<Record<string, unknown>> }
  | { readonly ok: false; readonly reason: string } => {
  const source = frontmatterOf(text);
  if (source === undefined) return { ok: false, reason: "no frontmatter" };
  let fields: unknown;
  try {
    fields = parse(source);
  } catch {
    return { ok: false, reason: "the frontmatter is not YAML" };
  }
  return isRecord(fields) ? { ok: true, fields } : { ok: false, reason: "the frontmatter is not YAML" };
};

/**
 * The Skill a `SKILL.md` at `filePath` declares, or why it is not one. A skill without a `name` takes its directory's;
 * `allowed-tools` and every other field are ignored (a Skill grants no permission).
 */
export const parseSkill = (filePath: string, text: string): Skill | { readonly reason: string } => {
  const read = frontmatterFields(text);
  if (!read.ok) return { reason: read.reason };
  const { fields } = read;
  const description = fields.description;
  if (typeof description !== "string" || description.trim() === "") return { reason: "no description" };
  const declared = fields.name;
  const name = typeof declared === "string" && declared !== "" ? declared : (filePath.split("/").at(-2) ?? "");
  if (!isMentionable(name)) return { reason: `"${name}" is not a name t3 can mention` };
  return {
    name,
    description: description.slice(0, MAX_DESCRIPTION_LENGTH),
    filePath,
    disableModelInvocation: fields["disable-model-invocation"] === true,
  };
};

/** The directories whose skill roots count for `cwd`: it and those above it up to `root`, nearest first. */
export const directoriesUp = (cwd: string, root: string): ReadonlyArray<string> => {
  const directory = withoutTrailingSlashes(cwd);
  if (directory !== root && !directory.startsWith(`${root}/`)) return [root];
  const below = directory.slice(root.length).split("/").filter(Boolean);
  return [...below.map((_, depth) => `${root}/${below.slice(0, below.length - depth).join("/")}`), root];
};

/** The `SKILL.md` paths below a skills directory: not in a dot directory or `node_modules`, nor inside another skill. */
const skillFiles = (paths: ReadonlyArray<string>): ReadonlyArray<string> => {
  const candidates = paths.filter(
    (path) =>
      (path === "SKILL.md" || path.endsWith("/SKILL.md")) &&
      !path.split("/").some((segment) => segment.startsWith(".") || segment === "node_modules"),
  );
  const roots = candidates.map((path) => path.slice(0, -"SKILL.md".length));
  // A directory with a `SKILL.md` is a skill, and pi does not look below one.
  return candidates
    .filter((path) => !roots.some((root) => root !== "" && path !== `${root}SKILL.md` && path.startsWith(root)))
    .sort();
};

/**
 * The paths below a skills directory that may be a `SKILL.md`, following its links to directories one level, as pi does;
 * and each directory whose listing stopped before its end (`listingStopped`).
 */
const candidatePaths = async (
  files: SkillFiles,
  root: string,
  limits: SkillLimits,
): Promise<{ readonly paths: ReadonlyArray<string>; readonly stopped: ReadonlyArray<SkippedSkill> }> => {
  const listing = await files.list(root, limits.rootEntries);
  const { entries } = listing;
  const stopped: Array<SkippedSkill> = [];
  const noteStopped = (path: string, listed: DirectoryListing, maxEntries: number) => {
    const reason = listingStopped(listed, maxEntries);
    if (reason !== undefined) stopped.push({ path, reason });
  };
  noteStopped(root, listing, limits.rootEntries);
  const links = entries.filter(
    (entry) => entry.kind === "symlink" && !entry.path.split("/").some((part) => part.startsWith(".")),
  );
  const linked = await Promise.all(
    links.map(async (link) => {
      const listed = await files.list(join(root, link.path), limits.linkedEntries);
      noteStopped(join(root, link.path), listed, limits.linkedEntries);
      return listed.entries.map((entry) => ({ ...entry, path: `${link.path}/${entry.path}` }));
    }),
  );
  const paths = [...entries, ...linked.flat()].filter((entry) => entry.kind !== "directory").map((entry) => entry.path);
  return { paths, stopped };
};

/**
 * The Skills a thread in `cwd` can use. `environment` (the Environment skill set; empty until SPI-1148) comes first and
 * beats a Repo skill of the same name. Repo skills follow, nearest directory first and, in each, `SKILL_ROOTS` in order;
 * the first name found wins. At most `limits.repoSkills` Repo skills are read; `omitted` counts the `SKILL.md` files
 * past it, unread. `roots` replaces `SKILL_ROOTS` (a CLI agent's, SPI-1151), a root marked `cwdOnly` counting at the
 * cwd alone.
 */
export const discoverSkills = async (
  files: SkillFiles,
  options: {
    readonly cwd: string;
    readonly root: string;
    readonly environment?: ReadonlyArray<Skill>;
    readonly roots?: ReadonlyArray<SkillRoot> | undefined;
    readonly limits?: SkillLimits | undefined;
  },
): Promise<SkillDiscovery> => {
  const limits = options.limits ?? DEFAULT_SKILL_LIMITS;
  const environment = options.environment ?? [];
  const taken = new Map<string, string>(environment.map((skill) => [skill.name, skill.filePath]));
  const skillRoots = options.roots ?? SKILL_ROOTS.map((directory) => ({ directory, cwdOnly: false }));
  const roots = directoriesUp(options.cwd, options.root).flatMap((directory, depth) =>
    skillRoots.filter((root) => depth === 0 || !root.cwdOnly).map((root) => join(directory, root.directory)),
  );
  // Listed at once; read in order, since precedence decides which of two same-named skills is kept.
  const candidates = await Promise.all(
    roots.map(async (root) => ({ root, ...(await candidatePaths(files, root, limits)) })),
  );
  const listed = candidates.map(({ root, paths }) => skillFiles(paths).map((path) => join(root, path)));
  const skills: Array<Skill> = [...environment];
  // A listing that reached its entries is reported first, so a skill past it can be explained (SPI-1387).
  const skipped: Array<SkippedSkill> = candidates.flatMap(({ stopped }) => stopped);
  let repo = 0;
  let omitted = 0;
  for (const path of listed.flat()) {
    if (repo >= limits.repoSkills) {
      omitted++;
      continue;
    }
    const text = await files.read(path);
    const parsed = text === undefined ? { reason: "cannot be read" } : parseSkill(path, text);
    if ("reason" in parsed) {
      skipped.push({ path, reason: parsed.reason });
      continue;
    }
    const winner = taken.get(parsed.name);
    if (winner !== undefined) {
      skipped.push({ path, reason: `"${parsed.name}" is shadowed by ${winner}` });
      continue;
    }
    taken.set(parsed.name, path);
    skills.push(parsed);
    repo++;
  }
  return { skills, skipped, omitted, ...(omitted > 0 ? { repoSkills: limits.repoSkills } : {}) };
};
