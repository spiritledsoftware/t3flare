// @effect-diagnostics nodeBuiltinImport:off
// Maps changed files in the checkout to the minimal safe subset of `check:all` tasks (vite.config.ts).
// Used by `node scripts/check.ts --changed [base-ref]` (`pnpm run check:changed`).
// Plain Node, no dependencies.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

export interface WorkspacePackage {
  readonly name: string;
  /** Repo-relative POSIX directory, e.g. `apps/environment`, `packages/models`, `infra`. */
  readonly dir: string;
  readonly scripts: ReadonlySet<string>;
  readonly workspaceDeps: ReadonlySet<string>;
  /** Repo-relative POSIX paths of `package.json` and declared public entrypoints (`exports`, `main`, `types`). */
  readonly publicEntryFiles: ReadonlySet<string>;
}

export interface ChangedCheckPlan {
  readonly mode: "empty" | "full" | "targeted";
  readonly baseRef: string;
  readonly changedFiles: ReadonlyArray<string>;
  readonly reason: string;
  readonly tasks: ReadonlyArray<string>;
  readonly skippedTasks: ReadonlyArray<string>;
  readonly fmtFiles: ReadonlyArray<string>;
}

export interface CheckCliArgs {
  readonly target: string;
  readonly changed: boolean;
  readonly baseRef: string | undefined;
  readonly dryRun: boolean;
}

const ROOT_TASKS = [
  "check:patches",
  "check:fs",
  "check:workspace",
  "check:lock",
  "check:fmt",
  "typecheck:scripts",
  "lint:scripts",
  "test:scripts",
] as const;

const ROOT_CONFIG_EXACT = new Set(["package.json", "pnpm-workspace.yaml", "pnpm-lock.yaml", "vite.config.ts"]);
const ROOT_CONFIG_PATTERN = /^(?:tsconfig(?:\.[^/]+)?\.json|\.oxlintrc\.json|oxlint\.config\.[^/]+)$/;

const FMT_IGNORED_EXACT = new Set(["pnpm-workspace.yaml", "pnpm-lock.yaml", "package.json", "mise.toml"]);

/** Parses `scripts/check.ts` CLI flags (`[target]`, `--changed [base-ref]`, `--base <ref>`, `--dry-run`). */
export const parseCheckArgs = (argv: ReadonlyArray<string>): CheckCliArgs => {
  let target = "check:all";
  let targetSet = false;
  let changed = false;
  let baseRef: string | undefined;
  let dryRun = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") continue;
    if (arg === "--changed") {
      changed = true;
    } else if (arg.startsWith("--changed=")) {
      changed = true;
      const value = arg.slice("--changed=".length);
      if (value.length > 0) baseRef = value;
    } else if (arg === "--base") {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("-")) {
        baseRef = next;
        i++;
      }
    } else if (arg.startsWith("--base=")) {
      const value = arg.slice("--base=".length);
      if (value.length > 0) baseRef = value;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (!arg.startsWith("-")) {
      if (changed && baseRef === undefined) {
        baseRef = arg;
      } else if (!changed && !targetSet) {
        target = arg;
        targetSet = true;
      }
    }
  }
  return { target, changed, baseRef, dryRun };
};

const toPosix = (filePath: string): string => filePath.replaceAll("\\", "/").replace(/^\.\//, "");

const collectExportPaths = (value: unknown, out: Set<string>, dir: string) => {
  if (typeof value === "string") {
    const clean = toPosix(value);
    if (clean.length > 0 && !clean.includes("*")) out.add(`${dir}/${clean}`);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectExportPaths(item, out, dir);
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const nested of Object.values(value)) collectExportPaths(nested, out, dir);
  }
};

const readPackageManifest = (root: string, dir: string): WorkspacePackage | undefined => {
  const file = path.join(root, dir, "package.json");
  if (!fs.existsSync(file)) return undefined;
  const json = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  if (typeof json.name !== "string") return undefined;

  const scripts = new Set<string>(
    json.scripts !== null && typeof json.scripts === "object" ? Object.keys(json.scripts) : [],
  );
  const workspaceDeps = new Set<string>();
  for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    const block = json[field];
    if (block === null || typeof block !== "object") continue;
    for (const [dep, spec] of Object.entries(block as Record<string, unknown>)) {
      if (typeof spec === "string" && spec.startsWith("workspace:")) workspaceDeps.add(dep);
    }
  }

  const publicEntryFiles = new Set<string>([`${dir}/package.json`]);
  if (json.exports !== undefined) collectExportPaths(json.exports, publicEntryFiles, dir);
  for (const field of ["main", "module", "types"]) {
    if (typeof json[field] === "string") collectExportPaths(json[field], publicEntryFiles, dir);
  }
  if (publicEntryFiles.size === 1) {
    publicEntryFiles.add(`${dir}/src/index.ts`);
    publicEntryFiles.add(`${dir}/index.ts`);
  }

  return { name: json.name, dir, scripts, workspaceDeps, publicEntryFiles };
};

/** Discovers our workspace packages (`apps/*`, `packages/*`, `infra`) from their `package.json` manifests. */
export const discoverWorkspace = (root: string): Array<WorkspacePackage> => {
  const packages: Array<WorkspacePackage> = [];
  for (const group of ["apps", "packages"]) {
    const groupDir = path.join(root, group);
    if (!fs.existsSync(groupDir)) continue;
    for (const entry of fs.readdirSync(groupDir).sort()) {
      const pkg = readPackageManifest(root, `${group}/${entry}`);
      if (pkg !== undefined) packages.push(pkg);
    }
  }
  const infra = readPackageManifest(root, "infra");
  if (infra !== undefined) packages.push(infra);
  return packages;
};

/** Returns the exact `check:all` task specifiers for a workspace package, matching `vite.config.ts`. */
export const tasksForPackage = (pkg: WorkspacePackage): Array<string> => {
  const tasks: Array<string> = [];
  if (pkg.scripts.has("typecheck")) tasks.push(`${pkg.name}#typecheck`);
  if (pkg.scripts.has("lint")) tasks.push(`${pkg.name}#lint`);
  if (pkg.scripts.has("test:node") && pkg.scripts.has("test:workerd")) {
    tasks.push(`${pkg.name}#test:node`, `${pkg.name}#test:workerd`);
  } else if (pkg.scripts.has("test")) {
    tasks.push(`${pkg.name}#test`);
  }
  return tasks;
};

/** Returns whether a repo-relative file path is subject to `vp fmt --check` (mirrors `vite.config.ts` `fmt.ignorePatterns`). */
export const isFormattableFile = (file: string): boolean => {
  const normalized = toPosix(file);
  if (normalized === "t3code" || normalized.startsWith("t3code/")) return false;
  if (normalized.startsWith("tools/demo-video/")) return false;
  if (FMT_IGNORED_EXACT.has(normalized)) return false;
  if (normalized.startsWith("test/fixtures/") || normalized.includes("/test/fixtures/")) return false;
  if (normalized.startsWith("__snapshots__/") || normalized.includes("/__snapshots__/")) return false;
  return true;
};

/** Returns whether a repo-relative file path is a root config file that requires falling back to `check:all`. */
export const isRootConfigFile = (file: string): boolean => {
  const normalized = toPosix(file);
  return ROOT_CONFIG_EXACT.has(normalized) || ROOT_CONFIG_PATTERN.test(normalized);
};

const transitiveDependents = (
  startName: string,
  workspace: ReadonlyArray<WorkspacePackage>,
): Array<WorkspacePackage> => {
  const byName = new Map(workspace.map((pkg) => [pkg.name, pkg]));
  const directDependents = new Map<string, Array<string>>();
  for (const pkg of workspace) {
    for (const dep of pkg.workspaceDeps) {
      const list = directDependents.get(dep) ?? [];
      list.push(pkg.name);
      directDependents.set(dep, list);
    }
  }

  const visited = new Set<string>();
  const queue = [...(directDependents.get(startName) ?? [])];
  while (queue.length > 0) {
    const name = queue.shift()!;
    if (visited.has(name) || name === startName) continue;
    visited.add(name);
    for (const next of directDependents.get(name) ?? []) queue.push(next);
  }
  return [...visited]
    .sort()
    .map((name) => byName.get(name)!)
    .filter((pkg): pkg is WorkspacePackage => pkg !== undefined);
};

/** Maps `changedFiles` to a minimal safe subset of `check:all` tasks, or falls back to `check:all` on root config edits. */
export const selectChangedTasks = (
  changedFiles: ReadonlyArray<string>,
  workspace: ReadonlyArray<WorkspacePackage>,
  baseRef: string,
): ChangedCheckPlan => {
  const files = [...new Set(changedFiles.map(toPosix).filter((f) => f.length > 0))].sort();
  const allTasks: Array<string> = [...ROOT_TASKS, ...workspace.flatMap(tasksForPackage)];

  if (files.length === 0) {
    return {
      mode: "empty",
      baseRef,
      changedFiles: files,
      reason: "no changed files",
      tasks: [],
      skippedTasks: allTasks,
      fmtFiles: [],
    };
  }

  const rootConfigs = files.filter(isRootConfigFile);
  if (rootConfigs.length > 0) {
    return {
      mode: "full",
      baseRef,
      changedFiles: files,
      reason: `root config changed (${rootConfigs.join(", ")})`,
      tasks: ["check:all"],
      skippedTasks: [],
      fmtFiles: [],
    };
  }

  const selected = new Set<string>();
  const sortedPackages = [...workspace].sort((a, b) => b.dir.length - a.dir.length);

  for (const file of files) {
    if (file.startsWith("scripts/")) {
      selected.add("typecheck:scripts");
      selected.add("lint:scripts");
      selected.add("test:scripts");
      if (file === "scripts/gen-workspace.ts" || file === "scripts/lock.ts" || file === "scripts/lockGraph.ts") {
        selected.add("check:workspace");
        selected.add("check:lock");
      } else if (file === "scripts/verify-lock.ts") {
        selected.add("check:lock");
      }
      continue;
    }

    if (file === "t3code" || file.startsWith("t3code/")) {
      selected.add("check:patches");
      selected.add("check:fs");
      selected.add("check:workspace");
      selected.add("check:lock");
      continue;
    }

    if (file === "mise.toml") {
      selected.add("check:workspace");
      continue;
    }

    if (file.startsWith("patches/deps/")) {
      selected.add("check:workspace");
      selected.add("check:lock");
      continue;
    }

    if (file.startsWith("patches/")) {
      selected.add("check:patches");
      selected.add("check:fs");
      continue;
    }

    const pkg = sortedPackages.find((candidate) => file === candidate.dir || file.startsWith(`${candidate.dir}/`));
    if (pkg !== undefined) {
      for (const task of tasksForPackage(pkg)) selected.add(task);

      if (file === "apps/environment/build.ts" || file.startsWith("apps/environment/patches/")) {
        selected.add("check:patches");
        selected.add("check:fs");
      }

      if (pkg.publicEntryFiles.has(file)) {
        for (const dependent of transitiveDependents(pkg.name, workspace)) {
          for (const task of tasksForPackage(dependent)) selected.add(task);
        }
      }
    }
  }

  const fmtFiles = files.filter(isFormattableFile);
  const tasks = allTasks.filter((task) => selected.has(task));
  const skippedTasks = allTasks.filter((task) => !selected.has(task) && !(task === "check:fmt" && fmtFiles.length > 0));

  return {
    mode: "targeted",
    baseRef,
    changedFiles: files,
    reason: `${files.length} changed file(s)`,
    tasks,
    skippedTasks,
    fmtFiles,
  };
};

const runGit = (root: string, args: ReadonlyArray<string>) =>
  spawnSync("git", ["-C", root, "-c", "submodule.recurse=false", ...args], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });

const refExists = (root: string, ref: string): boolean =>
  runGit(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).status === 0;

/** Parses `git status --porcelain=v1 -uall -z` output into repo-relative POSIX paths. */
export const parsePorcelainZ = (output: string): Array<string> => {
  const tokens = output.split("\0");
  const files: Array<string> = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.length < 4) continue;
    const status = token.slice(0, 2);
    const filePath = token.slice(3);
    if (filePath.length > 0) files.push(toPosix(filePath));
    // Renames/copies emit an extra NUL-terminated original path right after the destination path.
    if (status[0] === "R" || status[0] === "C" || status[1] === "R" || status[1] === "C") {
      const orig = tokens[++i];
      if (orig && orig.length > 0) files.push(toPosix(orig));
    }
  }
  return files;
};

/** Resolves the base ref (defaulting to `origin/main`, else `main`, else `HEAD`) and collects committed + working-tree changes. */
export const collectChangedFiles = (
  root: string,
  requestedBaseRef?: string,
): { readonly baseRef: string; readonly files: Array<string> } => {
  let baseRef: string;
  if (requestedBaseRef !== undefined) {
    if (!refExists(root, requestedBaseRef)) {
      throw new Error(`base ref "${requestedBaseRef}" does not resolve to a commit`);
    }
    baseRef = requestedBaseRef;
  } else if (refExists(root, "origin/main")) {
    baseRef = "origin/main";
  } else if (refExists(root, "main")) {
    baseRef = "main";
  } else {
    baseRef = "HEAD";
  }

  const collected = new Set<string>();
  if (baseRef !== "HEAD") {
    let diff = runGit(root, ["diff", "--name-only", "-z", `${baseRef}...HEAD`]);
    if (diff.status !== 0) {
      diff = runGit(root, ["diff", "--name-only", "-z", baseRef, "HEAD"]);
    }
    if (diff.status === 0) {
      for (const entry of diff.stdout.split("\0")) {
        if (entry.length > 0) collected.add(toPosix(entry));
      }
    }
  }

  const status = runGit(root, ["status", "--porcelain=v1", "-uall", "-z"]);
  if (status.status !== 0) {
    throw new Error(`git status failed: ${status.stderr.trim()}`);
  }
  for (const entry of parsePorcelainZ(status.stdout)) collected.add(entry);

  return { baseRef, files: [...collected].sort() };
};

/** Computes the complete `--changed` check plan for `root`. */
export const planChangedCheck = (root: string, requestedBaseRef?: string): ChangedCheckPlan => {
  const { baseRef, files } = collectChangedFiles(root, requestedBaseRef);
  const workspace = discoverWorkspace(root);
  return selectChangedTasks(files, workspace, baseRef);
};
