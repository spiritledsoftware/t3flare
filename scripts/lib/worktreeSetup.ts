// @effect-diagnostics nodeBuiltinImport:off
// Sets up or repairs a checkout's `t3code` submodule (ADR-0030's SPI-1335 refinement). Linked worktrees with an
// uninitialised `t3code` or a dangling `t3code/.git` get their own `<git-dir>/modules/t3code`, borrowing the main
// checkout's `<git-common-dir>/modules/t3code/objects` through `objects/info/alternates` (no network). It never shares
// another checkout's module dir: two checkouts on one module dir move each other's HEAD and index.
//
// Healthy checkouts are verified directly from `.git` metadata and pack `.idx` files without spawning `git`, falling
// back to `git` only when metadata is non-standard or a repair/population is needed.
//
// Plain Node, no dependencies: it runs before anything is installed.
import { spawnSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

/** The submodule this manages: t3flare has the one (ADR-0001). */
const SUBMODULE = "t3code";
const INIT_COMMAND = `git submodule update --init ${SUBMODULE}`;

export type WorktreeSetupResult =
  | { readonly kind: "healthy" }
  | { readonly kind: "populated"; readonly message: string }
  | { readonly kind: "repaired"; readonly message: string }
  | { readonly kind: "failed"; readonly message: string };

/**
 * The child environment: the caller's, without the GIT_* variables that point git at a repository, index, work tree or
 * object store (a git hook exports GIT_DIR and GIT_INDEX_FILE, and `reset` would then write the superproject's index).
 * Which config files to read and the commit identity are kept: they name no repository.
 */
const KEPT_GIT_VARIABLES = /^GIT_(CONFIG_GLOBAL|CONFIG_SYSTEM|CONFIG_NOSYSTEM|AUTHOR_\w+|COMMITTER_\w+)$/;
const childEnv = (): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_") || KEPT_GIT_VARIABLES.test(key)),
  );

const formatError = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const uniqueSuffix = (): string => `${process.pid}.${crypto.randomBytes(4).toString("hex")}`;

/** Best-effort recursive removal for rollback paths so cleanup errors never mask the primary failure. */
const safeRm = (target: string) => {
  try {
    fs.rmSync(target, { recursive: true, force: true });
  } catch {
    // Best-effort rollback cleanup.
  }
};

/** git with the caller's repository-naming GIT_* variables dropped (childEnv); adrMergeDriver.ts uses it too. */
export const git = (args: ReadonlyArray<string>) => {
  // submodule.recurse is off for every command here: with the pointer broken, a recursing command fails on it.
  const result = spawnSync("git", ["-c", "submodule.recurse=false", ...args], { encoding: "utf8", env: childEnv() });
  const stderr = (result.stderr ?? "").trim();
  const spawnErr = result.error ? formatError(result.error) : "";
  return {
    ok: result.status === 0 && !result.error,
    out: (result.stdout ?? "").trim(),
    err: stderr || spawnErr,
  };
};

const realpath = (target: string): string | undefined => {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return undefined;
  }
};

/** Resolves the deepest existing ancestor of `target` through symlinks, then re-joins any non-existent trailing segments. */
const canonicalizePath = (target: string): string => {
  const absolute = path.resolve(target);
  const direct = realpath(absolute);
  if (direct !== undefined) return direct;

  const trailing: Array<string> = [];
  let cursor = absolute;
  while (true) {
    const parent = path.dirname(cursor);
    if (parent === cursor) return absolute;
    trailing.push(path.basename(cursor));
    cursor = parent;
    const resolved = realpath(cursor);
    if (resolved !== undefined) {
      return path.join(resolved, ...trailing.reverse());
    }
  }
};

/** Relative path from `from` to `to` that survives symlinked ancestors even when either leaf does not exist yet. */
const relativePath = (from: string, to: string): string => path.relative(canonicalizePath(from), canonicalizePath(to));

/** The directory a gitfile names, resolved against the file's own directory as git does; undefined if it names none. */
export const gitfileTarget = (gitfile: string): string | undefined => {
  try {
    const match = /^gitdir: (.+)$/m.exec(fs.readFileSync(gitfile, "utf8"));
    const raw = match?.[1]?.trim();
    if (!raw) return undefined;
    return path.resolve(path.dirname(gitfile), raw);
  } catch {
    return undefined;
  }
};

/**
 * Resolves `<git-dir>` and `<git-common-dir>` directly from `<root>/.git` without spawning `git`.
 * Returns `undefined` when `<root>/.git` is missing or non-standard, so callers fall back to `git rev-parse`.
 */
export const resolveGitDirsFast = (
  root: string,
): { readonly gitDir: string; readonly commonDir: string } | undefined => {
  const dotGit = path.join(root, ".git");
  const stat = fs.lstatSync(dotGit, { throwIfNoEntry: false });
  if (stat === undefined) return undefined;

  let gitDir: string | undefined;
  if (stat.isDirectory()) {
    gitDir = path.resolve(dotGit);
  } else if (stat.isFile()) {
    gitDir = gitfileTarget(dotGit);
  }
  if (gitDir === undefined || !fs.existsSync(path.join(gitDir, "HEAD"))) return undefined;

  const commondirFile = path.join(gitDir, "commondir");
  let commonDir = gitDir;
  try {
    const commondirStat = fs.lstatSync(commondirFile, { throwIfNoEntry: false });
    if (commondirStat?.isFile()) {
      const raw = fs.readFileSync(commondirFile, "utf8").trim();
      if (raw.length === 0) return undefined;
      commonDir = path.resolve(gitDir, raw);
    }
  } catch {
    return undefined;
  }
  if (!fs.existsSync(commonDir)) return undefined;
  return { gitDir, commonDir };
};

/** Reads `submodule.<SUBMODULE>.path` directly from `.gitmodules` when plain and unambiguous; undefined otherwise. */
const readSubmodulePathFast = (root: string): string | undefined => {
  const file = path.join(root, ".gitmodules");
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  let inSection = false;
  let found: string | undefined;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#") || line.startsWith(";")) continue;
    if (line.startsWith("[")) {
      const section = /^\[submodule\s+"([^"]+)"\]$/i.exec(line);
      inSection = section?.[1] === SUBMODULE;
      continue;
    }
    if (!inSection) continue;
    const kv = /^path\s*=\s*(.+)$/.exec(line);
    if (kv === null) continue;
    const value = kv[1]!.trim();
    // Bail out to `git config` on quoted, escaped, or inline-commented values.
    if (value.length === 0 || /["\\#;]/.test(value)) return undefined;
    found = value;
  }
  return found;
};

const SHA1_HEX = /^[0-9a-f]{40}$/;
const PACK_IDX_MAGIC = Buffer.from([0xff, 0x74, 0x4f, 0x63]);
const PACK_IDX_FANOUT_OFFSET = 8;
const PACK_IDX_HASHES_OFFSET = PACK_IDX_FANOUT_OFFSET + 256 * 4;

/** Binary-searches a Git pack v2 `.idx` file for a 20-byte SHA-1 hash. Returns false on v1 or unreadable files. */
const packIdxHasSha1 = (idxFile: string, shaBytes: Buffer): boolean => {
  let fd: number | undefined;
  try {
    fd = fs.openSync(idxFile, "r");
    const header = Buffer.alloc(8);
    if (fs.readSync(fd, header, 0, 8, 0) !== 8) return false;
    if (!header.subarray(0, 4).equals(PACK_IDX_MAGIC) || header.readUInt32BE(4) !== 2) return false;

    const firstByte = shaBytes[0]!;
    const fanoutBuf = Buffer.alloc(8);
    let lo = 0;
    let hi = 0;
    if (firstByte === 0) {
      if (fs.readSync(fd, fanoutBuf, 0, 4, PACK_IDX_FANOUT_OFFSET) !== 4) return false;
      hi = fanoutBuf.readUInt32BE(0);
    } else {
      if (fs.readSync(fd, fanoutBuf, 0, 8, PACK_IDX_FANOUT_OFFSET + (firstByte - 1) * 4) !== 8) return false;
      lo = fanoutBuf.readUInt32BE(0);
      hi = fanoutBuf.readUInt32BE(4);
    }

    const entry = Buffer.alloc(20);
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (fs.readSync(fd, entry, 0, 20, PACK_IDX_HASHES_OFFSET + mid * 20) !== 20) return false;
      const cmp = entry.compare(shaBytes);
      if (cmp === 0) return true;
      if (cmp < 0) lo = mid + 1;
      else hi = mid;
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
};

/** Collects an object store directory and any recursive `objects/info/alternates` directories. */
const collectObjectDirs = (initialDir: string): Array<string> => {
  const dirs: Array<string> = [];
  const seen = new Set<string>();
  const queue = [initialDir];
  while (queue.length > 0 && dirs.length < 16) {
    const current = queue.shift()!;
    const canonical = canonicalizePath(current);
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    if (!fs.existsSync(current)) continue;
    dirs.push(current);

    const alternatesFile = path.join(current, "info", "alternates");
    if (!fs.existsSync(alternatesFile)) continue;
    try {
      for (const rawLine of fs.readFileSync(alternatesFile, "utf8").split(/\r?\n/)) {
        const line = rawLine.trim();
        if (line.length === 0 || line.startsWith("#")) continue;
        // Quoted alternate paths are rare; skip here so git fallback handles them if needed.
        if (line.startsWith('"')) continue;
        queue.push(path.resolve(current, line));
      }
    } catch {
      // Ignore unreadable alternates; caller falls back to git if object is not found.
    }
  }
  return dirs;
};

/** Resolves `HEAD` in `gitDir` to a 40-char SHA-1 without spawning git; returns undefined when ambiguous or unborn. */
const resolveHeadSha1Fast = (dir: string): string | undefined => {
  let head: string;
  try {
    head = fs.readFileSync(path.join(dir, "HEAD"), "utf8").trim();
  } catch {
    return undefined;
  }
  if (SHA1_HEX.test(head)) return head;
  if (!head.startsWith("ref: ")) return undefined;
  const refName = head.slice(5).trim();
  if (refName.length === 0) return undefined;

  const looseRef = path.join(dir, refName);
  try {
    const val = fs.readFileSync(looseRef, "utf8").trim();
    if (SHA1_HEX.test(val)) return val;
  } catch {
    // Check packed-refs next.
  }

  try {
    const packed = fs.readFileSync(path.join(dir, "packed-refs"), "utf8");
    for (const line of packed.split(/\r?\n/)) {
      if (line.length === 0 || line.startsWith("#") || line.startsWith("^")) continue;
      const space = line.indexOf(" ");
      if (space === 40 && line.slice(space + 1).trim() === refName) {
        const sha = line.slice(0, 40);
        if (SHA1_HEX.test(sha)) return sha;
      }
    }
  } catch {
    // No packed-refs.
  }
  return undefined;
};

/**
 * Fast zero-subprocess check for whether `dir`'s HEAD points to an object present in its local or alternate object
 * stores. Returns `true` only when verified; returns `undefined` to fall back to `git rev-parse HEAD^{commit}`.
 */
const hasCommitAtHeadFast = (dir: string): true | undefined => {
  const sha = resolveHeadSha1Fast(dir);
  if (sha === undefined) return undefined;

  const shaBytes = Buffer.from(sha, "hex");
  const prefix = sha.slice(0, 2);
  const suffix = sha.slice(2);
  for (const objDir of collectObjectDirs(path.join(dir, "objects"))) {
    if (fs.existsSync(path.join(objDir, prefix, suffix))) return true;
    const packDir = path.join(objDir, "pack");
    try {
      for (const entry of fs.readdirSync(packDir)) {
        if (entry.endsWith(".idx") && packIdxHasSha1(path.join(packDir, entry), shaBytes)) {
          return true;
        }
      }
    } catch {
      // No pack directory or unreadable; continue to next object dir.
    }
  }
  return undefined;
};

/** Whether `dir` is a git dir whose HEAD names a commit it has: an unborn or dangling HEAD is not a usable checkout. */
const hasCommitAtHead = (dir: string) =>
  hasCommitAtHeadFast(dir) === true ||
  git([`--git-dir=${dir}`, "rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).ok;

/** Where a checkout's submodule lives and the module dirs it may use. */
type Layout = {
  readonly root: string;
  readonly subPath: string;
  readonly workTree: string;
  readonly gitfile: string;
  /** This checkout's own module dir, `<git-dir>/modules/t3code`. */
  readonly moduleDir: string;
  /** The main checkout's module dir, `<git-common-dir>/modules/t3code`, whose objects we borrow. */
  readonly mainModuleDir: string;
  readonly isLinkedWorktree: boolean;
};

type Inspection =
  | { readonly kind: "healthy" }
  | { readonly kind: "failed"; readonly message: string }
  | { readonly kind: "uninitialised"; readonly layout: Layout; readonly pin: string }
  | { readonly kind: "uninitialised-worktree"; readonly layout: Layout; readonly pin: string }
  | { readonly kind: "broken"; readonly layout: Layout; readonly pin: string };

/** Whether `workTree` has at least one checked-out entry besides `.git`. */
const hasWorkTreeFiles = (workTree: string): boolean => {
  try {
    return fs.readdirSync(workTree).some((entry) => entry !== ".git");
  } catch {
    return false;
  }
};

const readPinnedCommit = (root: string, subPath: string): string | undefined =>
  /^160000 commit ([0-9a-f]+)\t/.exec(git(["-C", root, "ls-tree", "HEAD", "--", subPath]).out)?.[1];

const resolveSubmoduleUrl = (root: string): string | undefined => {
  const configured = git(["-C", root, "config", "--get", `submodule.${SUBMODULE}.url`]);
  if (configured.ok && configured.out.length > 0) return configured.out;
  const fromGitmodules = git(["-C", root, "config", "--file", ".gitmodules", "--get", `submodule.${SUBMODULE}.url`]);
  return fromGitmodules.ok && fromGitmodules.out.length > 0 ? fromGitmodules.out : undefined;
};

/**
 * Reads the checkout at `root` without writing. Healthy: the submodule's `.git` is a directory, or a gitfile naming this
 * checkout's own module dir, and either has a commit at HEAD. The pointer is read as a file, never through git: with it
 * broken, `git -C <submodule>` acts on the superproject.
 */
export const inspectCheckout = (root: string): Inspection => {
  const fastDirs = resolveGitDirsFast(root);
  let gitDirPath: string;
  let commonDirPath: string;
  if (fastDirs !== undefined) {
    gitDirPath = fastDirs.gitDir;
    commonDirPath = fastDirs.commonDir;
  } else {
    const gitDir = git(["-C", root, "rev-parse", "--absolute-git-dir"]);
    const commonDir = git(["-C", root, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
    if (!gitDir.ok || !commonDir.ok)
      return { kind: "failed", message: `${root} is not a git checkout: ${gitDir.err || commonDir.err}` };
    gitDirPath = gitDir.out;
    commonDirPath = commonDir.out;
  }

  const subPath =
    readSubmodulePathFast(root) ??
    (git(["-C", root, "config", "--file", ".gitmodules", "--get", `submodule.${SUBMODULE}.path`]).out || SUBMODULE);
  const workTree = path.join(root, subPath);
  const gitfile = path.join(workTree, ".git");
  const moduleDir = path.join(gitDirPath, "modules", SUBMODULE);
  const mainModuleDir = path.join(commonDirPath, "modules", SUBMODULE);
  const isLinkedWorktree = canonicalizePath(gitDirPath) !== canonicalizePath(commonDirPath);
  const layout: Layout = {
    root,
    subPath,
    workTree,
    gitfile,
    moduleDir,
    mainModuleDir,
    isLinkedWorktree,
  };

  let stat: fs.Stats | undefined;
  try {
    stat = fs.lstatSync(gitfile, { throwIfNoEntry: false });
  } catch (error) {
    return { kind: "failed", message: `could not inspect ${subPath}/.git (${formatError(error)})` };
  }

  if (stat === undefined) {
    const pin = readPinnedCommit(root, subPath);
    if (pin === undefined) return { kind: "failed", message: `${subPath} is not a submodule at HEAD of ${root}` };
    if (isLinkedWorktree && fs.existsSync(path.join(mainModuleDir, "objects"))) {
      return { kind: "uninitialised-worktree", layout, pin };
    }
    return { kind: "uninitialised", layout, pin };
  }
  if (stat.isDirectory()) {
    // An embedded repository: the checkout's own, never rewritten here.
    if (hasCommitAtHead(gitfile) && hasWorkTreeFiles(workTree)) return { kind: "healthy" };
    return {
      kind: "failed",
      message: `${subPath}/.git is a repository with no checked-out commit at HEAD; move ${subPath} aside and run: ${INIT_COMMAND}`,
    };
  }
  if (stat.isFile()) {
    const target = gitfileTarget(gitfile);
    const resolvedTarget = target === undefined ? undefined : realpath(target);
    const resolvedModuleDir = realpath(moduleDir);
    if (
      target !== undefined &&
      resolvedTarget !== undefined &&
      resolvedTarget === resolvedModuleDir &&
      hasCommitAtHead(target) &&
      hasWorkTreeFiles(workTree)
    ) {
      return { kind: "healthy" };
    }
  }

  const pin = readPinnedCommit(root, subPath);
  if (pin === undefined) return { kind: "failed", message: `${subPath} is not a submodule at HEAD of ${root}` };
  return { kind: "broken", layout, pin };
};

/** Writes `content` to `file` through a unique sibling and rename, so a reader sees old or new, never half. */
const replaceFile = (file: string, content: string) => {
  const staged = `${file}.setup.${uniqueSuffix()}`;
  try {
    fs.writeFileSync(staged, content);
    fs.renameSync(staged, file);
  } catch (error) {
    safeRm(staged);
    throw error;
  }
};

const pointAtModuleDir = (layout: Layout) =>
  replaceFile(layout.gitfile, `gitdir: ${relativePath(layout.workTree, layout.moduleDir)}\n`);

const clearWorkTree = (workTree: string) => {
  try {
    if (!fs.existsSync(workTree)) return;
    for (const entry of fs.readdirSync(workTree)) {
      safeRm(path.join(workTree, entry));
    }
  } catch {
    // Best-effort rollback cleanup.
  }
};

/** Unions shallow boundary SHAs from `sourceShallow` into `targetShallow` so borrowed shallow commits keep their grafts. */
const mergeShallowBoundaries = (sourceShallow: string, targetShallow: string) => {
  if (!fs.existsSync(sourceShallow)) return;
  const lines = new Set<string>();
  for (const file of [targetShallow, sourceShallow]) {
    if (!fs.existsSync(file)) continue;
    for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.length > 0) lines.add(trimmed);
    }
  }
  if (lines.size > 0) {
    replaceFile(targetShallow, `${[...lines].join("\n")}\n`);
  }
};

/**
 * Ensures `repoDir` has `pin`, syncing shallow boundaries when borrowing from a shallow main repo and falling back to
 * a targeted single-commit fetch from `origin` if missing.
 */
const ensurePinAvailable = (
  repoDir: string,
  mainShallow: string,
  pin: string,
  hasOrigin: boolean,
): { readonly ok: boolean; readonly err: string } => {
  try {
    const inRepo = (args: ReadonlyArray<string>) => git(["-c", "core.bare=true", `--git-dir=${repoDir}`, ...args]);
    const borrowsAlternates = fs.existsSync(path.join(repoDir, "objects", "info", "alternates"));
    const targetShallow = path.join(repoDir, "shallow");

    if (inRepo(["cat-file", "-e", `${pin}^{commit}`]).ok) {
      if (borrowsAlternates) mergeShallowBoundaries(mainShallow, targetShallow);
      return { ok: true, err: "" };
    }
    if (!hasOrigin) return { ok: false, err: `borrowed objects lack ${pin} and no submodule URL is configured` };
    const fetched = inRepo(["fetch", "--quiet", "--no-tags", "--depth=1", "origin", pin]);
    if (!fetched.ok) return fetched;
    // `git fetch --depth=1` prunes unreachable shallow entries; restore main's boundaries when borrowing alternates.
    if (borrowsAlternates) mergeShallowBoundaries(mainShallow, targetShallow);
    return { ok: true, err: "" };
  } catch (error) {
    return { ok: false, err: formatError(error) };
  }
};

/**
 * Stages a new module dir beside `layout.moduleDir`, borrowing objects from `layout.mainModuleDir/objects` via
 * `objects/info/alternates` (preserving any `shallow` boundary from the main module dir so borrowing works even if
 * main is shallow).
 */
const stageBorrowedModuleDir = (
  layout: Layout,
  pin: string,
  mode: "repair" | "populate",
): { readonly ok: true; readonly staged: string } | { readonly ok: false; readonly err: string } => {
  const { root, subPath, workTree, moduleDir, mainModuleDir } = layout;
  const staged = `${moduleDir}.setup.${uniqueSuffix()}`;
  const inStagedRepo = (args: ReadonlyArray<string>) => git([`--git-dir=${staged}`, ...args]);
  const inStagedWorkTree = (args: ReadonlyArray<string>) =>
    git([`--git-dir=${staged}`, `--work-tree=${workTree}`, ...args]);
  const url = resolveSubmoduleUrl(root);
  const mainObjects = canonicalizePath(path.join(mainModuleDir, "objects"));
  const mainShallow = path.join(mainModuleDir, "shallow");

  const steps: ReadonlyArray<() => { readonly ok: boolean; readonly err: string }> = [
    () => {
      fs.mkdirSync(path.dirname(staged), { recursive: true });
      // Bare init avoids touching `--work-tree` before `workTree` (or its parent) exists.
      return inStagedRepo(["init", "--quiet", "--bare"]);
    },
    () => {
      fs.writeFileSync(path.join(staged, "objects", "info", "alternates"), `${mainObjects}\n`);
      mergeShallowBoundaries(mainShallow, path.join(staged, "shallow"));
      return { ok: true, err: "" };
    },
    () => (url !== undefined ? inStagedRepo(["remote", "add", "origin", "--", url]) : { ok: true, err: "" }),
    () => {
      if (mode === "populate") {
        const available = ensurePinAvailable(staged, mainShallow, pin, url !== undefined);
        if (!available.ok) return available;
      }
      // update-ref refuses a commit the borrowed objects lack.
      return inStagedRepo(["update-ref", "--no-deref", "HEAD", pin]);
    },
    () => {
      if (mode === "populate") fs.mkdirSync(workTree, { recursive: true });
      const nonBare = inStagedRepo(["config", "core.bare", "false"]);
      if (!nonBare.ok) return nonBare;
      // Match git submodule's relative layout so the checkout stays relocatable.
      const configured = inStagedRepo(["config", "core.worktree", relativePath(moduleDir, workTree)]);
      if (!configured.ok) return configured;
      if (mode === "repair") {
        // Index only: leave the files on disk untouched.
        return inStagedWorkTree(["reset", "--quiet", "--mixed"]);
      }
      return inStagedWorkTree(["checkout", "--quiet", "--force", "HEAD"]);
    },
  ];

  for (const step of steps) {
    let result: { readonly ok: boolean; readonly err: string };
    try {
      result = step();
    } catch (error) {
      result = { ok: false, err: formatError(error) };
    }
    if (!result.ok) {
      safeRm(staged);
      if (mode === "populate") clearWorkTree(workTree);
      return { ok: false, err: result.err || `failed while setting up ${subPath}` };
    }
  }
  return { ok: true, staged };
};

const installBorrowedModuleDir = (layout: Layout, pin: string, mode: "repair" | "populate"): WorktreeSetupResult => {
  const { subPath, workTree, moduleDir } = layout;
  const action = mode === "repair" ? "repair" : "populate";
  const hint = mode === "repair" ? `move ${subPath} aside and run: ${INIT_COMMAND}` : `run: ${INIT_COMMAND}`;

  const stagedResult = stageBorrowedModuleDir(layout, pin, mode);
  if (!stagedResult.ok) {
    return { kind: "failed", message: `could not ${action} ${subPath} (${stagedResult.err}); ${hint}` };
  }

  let renamed = false;
  try {
    fs.renameSync(stagedResult.staged, moduleDir);
    renamed = true;
    pointAtModuleDir(layout);
  } catch (error) {
    safeRm(renamed ? moduleDir : stagedResult.staged);
    if (mode === "populate") clearWorkTree(workTree);
    return { kind: "failed", message: `could not ${action} ${subPath} (${formatError(error)}); ${hint}` };
  }

  return mode === "repair"
    ? {
        kind: "repaired",
        message: `${subPath}/.git pointed nowhere; gave this checkout its own ${moduleDir}, borrowing the main checkout's objects`,
      }
    : {
        kind: "populated",
        message: `populated ${subPath} in ${moduleDir}, borrowing the main checkout's objects`,
      };
};

/**
 * Gives a broken checkout its own module dir. It is prepared beside its final place and verified to have the pinned
 * commit before the dangling pointer is touched, so a failure leaves the checkout as it found it, and broken on the next
 * run too. A surviving module dir with a commit at HEAD (only the pointer broke) is re-pointed at and left alone.
 */
const repair = ({ layout, pin }: { readonly layout: Layout; readonly pin: string }): WorktreeSetupResult => {
  const { subPath, workTree, moduleDir, mainModuleDir } = layout;
  if (fs.existsSync(moduleDir)) {
    if (!hasCommitAtHead(moduleDir)) {
      return {
        kind: "failed",
        message: `${subPath}/.git points nowhere and this checkout's ${moduleDir} has no commit at HEAD; move both aside and run: ${INIT_COMMAND}`,
      };
    }
    const configured = git([`--git-dir=${moduleDir}`, "config", "core.worktree", relativePath(moduleDir, workTree)]);
    if (!configured.ok) {
      return {
        kind: "failed",
        message: `could not update core.worktree in ${moduleDir} (${configured.err}); move ${subPath} aside and run: ${INIT_COMMAND}`,
      };
    }
    if (!hasWorkTreeFiles(workTree)) {
      const checkedOut = git([
        `--git-dir=${moduleDir}`,
        `--work-tree=${workTree}`,
        "checkout",
        "--quiet",
        "--force",
        "HEAD",
      ]);
      if (!checkedOut.ok) {
        return {
          kind: "failed",
          message: `could not check out ${subPath} from ${moduleDir} (${checkedOut.err}); move ${subPath} aside and run: ${INIT_COMMAND}`,
        };
      }
    }
    try {
      pointAtModuleDir(layout);
    } catch (error) {
      return {
        kind: "failed",
        message: `could not repair ${subPath}/.git (${formatError(error)}); move ${subPath} aside and run: ${INIT_COMMAND}`,
      };
    }
    return { kind: "repaired", message: `re-pointed ${subPath}/.git at this checkout's ${moduleDir}` };
  }
  if (!fs.existsSync(path.join(mainModuleDir, "objects"))) {
    return {
      kind: "failed",
      message: `${subPath}/.git points nowhere and the main checkout has no ${SUBMODULE} objects to borrow; move ${subPath} aside and run: ${INIT_COMMAND}`,
    };
  }
  return installBorrowedModuleDir(layout, pin, "repair");
};

/**
 * Initialises an uninitialised submodule directly via `git submodule update --init` when offline borrowing from the
 * main checkout is not available (main checkout itself, or linked worktree whose main checkout never initialised
 * `t3code`). Fails loudly if `workTree` is non-empty, git fails, or the submodule is still not healthy afterward.
 */
const initSubmodule = ({ layout }: { readonly layout: Layout }): WorktreeSetupResult => {
  const { root, subPath, workTree } = layout;

  let empty: boolean;
  try {
    empty = !fs.existsSync(workTree) || fs.readdirSync(workTree).length === 0;
  } catch (error) {
    return { kind: "failed", message: `could not inspect ${subPath} (${formatError(error)})` };
  }
  if (!empty) {
    return {
      kind: "failed",
      message: `${subPath} has no .git file but is non-empty; move ${subPath} aside and run: ${INIT_COMMAND}`,
    };
  }

  const updated = git(["-C", root, "submodule", "update", "--init", "--", subPath]);
  if (!updated.ok) {
    return {
      kind: "failed",
      message: `could not initialise ${subPath} (${updated.err || "git submodule update failed"}); run: ${INIT_COMMAND}`,
    };
  }

  const verified = inspectCheckout(root);
  if (verified.kind !== "healthy") {
    return {
      kind: "failed",
      message: `${subPath} is still not healthy after ${INIT_COMMAND}; inspect ${subPath} and run: ${INIT_COMMAND}`,
    };
  }

  return { kind: "populated", message: `initialised ${subPath} via ${INIT_COMMAND}` };
};

const populateWorktree = ({ layout, pin }: { readonly layout: Layout; readonly pin: string }): WorktreeSetupResult => {
  const { subPath, workTree, moduleDir, mainModuleDir } = layout;

  let empty: boolean;
  try {
    empty = !fs.existsSync(workTree) || fs.readdirSync(workTree).length === 0;
  } catch (error) {
    return { kind: "failed", message: `could not inspect ${subPath} (${formatError(error)})` };
  }
  if (!empty) {
    return {
      kind: "failed",
      message: `${subPath} has no .git file but is non-empty; move ${subPath} aside and run: ${INIT_COMMAND}`,
    };
  }

  if (fs.existsSync(moduleDir)) {
    if (!hasCommitAtHead(moduleDir)) {
      return {
        kind: "failed",
        message: `${subPath} is uninitialised and ${moduleDir} has no commit at HEAD; remove ${moduleDir} and re-run`,
      };
    }
    const inModuleRepo = (args: ReadonlyArray<string>) =>
      git(["-c", "core.bare=true", `--git-dir=${moduleDir}`, ...args]);
    const hasOrigin = inModuleRepo(["remote", "get-url", "origin"]).ok;
    const available = ensurePinAvailable(moduleDir, path.join(mainModuleDir, "shallow"), pin, hasOrigin);
    if (!available.ok) {
      return {
        kind: "failed",
        message: `could not fetch ${pin} in ${subPath} (${available.err}); run: ${INIT_COMMAND}`,
      };
    }
    try {
      fs.mkdirSync(workTree, { recursive: true });
      const configured = inModuleRepo(["config", "core.worktree", relativePath(moduleDir, workTree)]);
      if (!configured.ok) {
        return {
          kind: "failed",
          message: `could not update core.worktree in ${moduleDir} (${configured.err})`,
        };
      }
      const checkedOut = git([
        `--git-dir=${moduleDir}`,
        `--work-tree=${workTree}`,
        "checkout",
        "--quiet",
        "--force",
        "--detach",
        pin,
      ]);
      if (!checkedOut.ok) {
        clearWorkTree(workTree);
        return { kind: "failed", message: `could not check out ${pin} in ${subPath} (${checkedOut.err})` };
      }
      pointAtModuleDir(layout);
    } catch (error) {
      clearWorkTree(workTree);
      return { kind: "failed", message: `could not populate ${subPath} (${formatError(error)})` };
    }
    return { kind: "populated", message: `checked out ${subPath} using existing ${moduleDir}` };
  }

  return installBorrowedModuleDir(layout, pin, "populate");
};

/**
 * Checks, populates (for linked worktrees when main has objects), auto-initialises via `git submodule update --init`,
 * or repairs the t3code submodule of the checkout at `root`. Healthy writes nothing; any failure to initialise or
 * repair returns `{ kind: "failed", message }` so callers exit non-zero loudly.
 */
export const worktreeSetup = (root: string): WorktreeSetupResult => {
  const inspection = inspectCheckout(root);
  switch (inspection.kind) {
    case "broken":
      return repair(inspection);
    case "uninitialised-worktree":
      return populateWorktree(inspection);
    case "uninitialised":
      return initSubmodule(inspection);
    default:
      return inspection;
  }
};
