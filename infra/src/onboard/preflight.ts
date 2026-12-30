// @effect-diagnostics nodeBuiltinImport:off -- local CLI onboarding preflight checks, not a Worker.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { type OnboardIO, REPO_ROOT, spawnCapture } from "./shared.ts";

export type PreflightCheckStatus = "ok" | "warn" | "fail";

export interface PreflightCheck {
  readonly id: string;
  readonly label: string;
  readonly status: PreflightCheckStatus;
  readonly detail: string;
  readonly fix?: string | undefined;
}

export interface PreflightResult {
  readonly ok: boolean;
  readonly repoRoot: string;
  readonly checks: ReadonlyArray<PreflightCheck>;
  readonly warnings: ReadonlyArray<string>;
  readonly actionsTaken: ReadonlyArray<string>;
  readonly meta: {
    readonly nodeVersion: string;
    readonly expectedNodeMajor: number;
    readonly pnpmVersion: string | null;
    readonly expectedPnpmMajor: number;
    readonly ghLogin: string | null;
    readonly branch: string | null;
    readonly dirty: boolean;
    readonly dockerRunning: boolean;
    readonly t3codeTags: ReadonlyArray<string>;
  };
}

const parseMajor = (version: string): number | undefined => {
  const match = /^v?(\d+)/.exec(version.trim());
  return match?.[1] ? Number(match[1]) : undefined;
};

const readExpectedToolchain = (repoRoot: string): { readonly nodeMajor: number; readonly pnpmMajor: number } => {
  try {
    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
      readonly engines?: { readonly node?: string };
      readonly packageManager?: string;
    };
    const nodeMajor = parseMajor(pkg.engines?.node ?? "") ?? 26;
    const pnpmMatch = /^pnpm@(\d+)/.exec(pkg.packageManager ?? "");
    const pnpmMajor = pnpmMatch?.[1] ? Number(pnpmMatch[1]) : 12;
    return { nodeMajor, pnpmMajor };
  } catch {
    return { nodeMajor: 26, pnpmMajor: 12 };
  }
};

export interface RunPreflightOptions {
  readonly checkOnly?: boolean | undefined;
  readonly repoRoot?: string | undefined;
}

export const runPreflight = async (io: OnboardIO, options: RunPreflightOptions = {}): Promise<PreflightResult> => {
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const checkOnly = options.checkOnly ?? false;
  const expected = readExpectedToolchain(repoRoot);
  const checks: PreflightCheck[] = [];
  const actionsTaken: string[] = [];

  // 1. git
  const gitVersion = await spawnCapture("git", ["--version"], { cwd: repoRoot });
  checks.push(
    gitVersion.status === 0
      ? { id: "git", label: "git", status: "ok", detail: gitVersion.stdout.trim() }
      : {
          id: "git",
          label: "git",
          status: "fail",
          detail: "git is not installed or not on PATH",
          fix: "Install git and ensure it is on PATH.",
        },
  );

  // 2. gh auth
  const ghAuth = await spawnCapture("gh", ["auth", "status"], { cwd: repoRoot });
  let ghLogin: string | null = null;
  if (ghAuth.status === 0) {
    const loginRes = await spawnCapture("gh", ["api", "user", "--jq", ".login"], { cwd: repoRoot });
    if (loginRes.status === 0 && loginRes.stdout.trim() !== "") {
      ghLogin = loginRes.stdout.trim();
    }
    checks.push({
      id: "gh",
      label: "GitHub CLI (gh)",
      status: "ok",
      detail: ghLogin ? `authenticated as ${ghLogin}` : "authenticated",
    });
  } else {
    checks.push({
      id: "gh",
      label: "GitHub CLI (gh)",
      status: "fail",
      detail: ghAuth.status === 127 ? "gh is not installed" : "gh is not authenticated",
      fix: "Install GitHub CLI (https://cli.github.com/) and run `gh auth login`.",
    });
  }

  // 3. Node 26
  const nodeVersion = process.versions.node;
  const nodeMajor = parseMajor(nodeVersion);
  checks.push(
    nodeMajor === expected.nodeMajor
      ? { id: "node", label: `Node ${expected.nodeMajor}`, status: "ok", detail: `v${nodeVersion}` }
      : {
          id: "node",
          label: `Node ${expected.nodeMajor}`,
          status: "fail",
          detail: `found v${nodeVersion}, expected Node ${expected.nodeMajor}.x`,
          fix: "Run `mise install` or install Node 26 matching mise.toml.",
        },
  );

  // 4. pnpm 12
  const pnpmRes = await spawnCapture("pnpm", ["--version"], { cwd: repoRoot });
  const pnpmVersion = pnpmRes.status === 0 ? pnpmRes.stdout.trim() : null;
  const pnpmMajor = pnpmVersion ? parseMajor(pnpmVersion) : undefined;
  checks.push(
    pnpmMajor === expected.pnpmMajor
      ? { id: "pnpm", label: `pnpm ${expected.pnpmMajor}`, status: "ok", detail: `v${pnpmVersion}` }
      : {
          id: "pnpm",
          label: `pnpm ${expected.pnpmMajor}`,
          status: "fail",
          detail: pnpmVersion
            ? `found v${pnpmVersion}, expected pnpm ${expected.pnpmMajor}.x`
            : "pnpm is not installed",
          fix: "Run `mise install` or install pnpm 12 matching package.json.",
        },
  );

  // 5. Docker daemon
  const dockerBin = process.env.DOCKER_BIN || "docker";
  const dockerRes = await spawnCapture(dockerBin, ["info"], { cwd: repoRoot });
  const dockerRunning = dockerRes.status === 0;
  checks.push(
    dockerRunning
      ? { id: "docker", label: "Docker daemon", status: "ok", detail: `${dockerBin} daemon reachable` }
      : {
          id: "docker",
          label: "Docker daemon",
          status: "warn",
          detail: `${dockerBin} daemon is not running (needed for first deploy or container image changes)`,
          fix: "Start Docker (e.g. `orb start` or Docker Desktop) before deploying.",
        },
  );

  // 6. Clean main branch
  const branchRes = await spawnCapture("git", ["branch", "--show-current"], { cwd: repoRoot });
  const statusRes = await spawnCapture("git", ["status", "--porcelain"], { cwd: repoRoot });
  const branch = branchRes.status === 0 ? branchRes.stdout.trim() || null : null;
  const dirty = statusRes.status === 0 && statusRes.stdout.trim() !== "";
  if (branch === "main" && !dirty) {
    checks.push({ id: "git-main", label: "Clean main branch", status: "ok", detail: "on clean main" });
  } else {
    const why =
      branch !== "main"
        ? `on ${branch ?? "(detached HEAD)"}${dirty ? " with uncommitted changes" : ""}`
        : "main has uncommitted changes";
    checks.push({
      id: "git-main",
      label: "Clean main branch",
      status: "warn",
      detail: `${why} (prod deploys require a clean checkout of main)`,
      fix:
        branch !== "main"
          ? dirty
            ? "Commit or stash your changes, then run `git switch main`."
            : "Switch to main before deploying prod: `git switch main`."
          : "Commit or stash your uncommitted changes (`git status`).",
    });
  }

  // 7. Nested t3code/node_modules guard
  const nestedPnpmPath = join(repoRoot, "t3code/node_modules/.pnpm");
  const hasNestedNodeModules = existsSync(nestedPnpmPath);
  checks.push(
    hasNestedNodeModules
      ? {
          id: "t3code-nested-node-modules",
          label: "No nested t3code/node_modules",
          status: "fail",
          detail: "t3code/node_modules/.pnpm exists (a pnpm or vp command ran inside t3code/)",
          fix: "Run `rm -rf t3code/node_modules && pnpm install --frozen-lockfile` from the repo root.",
        }
      : {
          id: "t3code-nested-node-modules",
          label: "No nested t3code/node_modules",
          status: "ok",
          detail: "clean root workspace install",
        },
  );

  // 8. t3code submodule + tags
  const t3codeDir = join(repoRoot, "t3code");
  const submoduleInitialized = existsSync(join(t3codeDir, ".git"));
  checks.push(
    submoduleInitialized
      ? { id: "t3code-submodule", label: "t3code submodule", status: "ok", detail: "initialized" }
      : {
          id: "t3code-submodule",
          label: "t3code submodule",
          status: "fail",
          detail: "t3code submodule is not initialized",
          fix: "Run `git submodule update --init t3code && git -C t3code fetch --tags`.",
        },
  );

  let t3codeTags: string[] = [];
  if (submoduleInitialized) {
    const readTags = async () => {
      const res = await spawnCapture("git", ["-C", t3codeDir, "tag", "--points-at", "HEAD"], { cwd: repoRoot });
      return res.status === 0
        ? res.stdout
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean)
        : [];
    };

    t3codeTags = await readTags();
    if (t3codeTags.length === 0 && !checkOnly) {
      io.warn("t3code HEAD has no local tags; running `git -C t3code fetch --tags`...");
      const fetched = await spawnCapture("git", ["-C", t3codeDir, "fetch", "--tags"], { cwd: repoRoot });
      if (fetched.status === 0) {
        actionsTaken.push("git -C t3code fetch --tags");
        t3codeTags = await readTags();
      }
    }

    checks.push(
      t3codeTags.length > 0
        ? { id: "t3code-tags", label: "t3code release tags", status: "ok", detail: t3codeTags.join(", ") }
        : {
            id: "t3code-tags",
            label: "t3code release tags",
            status: "fail",
            detail: "t3code HEAD has no release tags locally",
            fix: "Run `git -C t3code fetch --tags`.",
          },
    );
  } else {
    checks.push({
      id: "t3code-tags",
      label: "t3code release tags",
      status: "fail",
      detail: "skipped (t3code submodule not initialized)",
      fix: "Run `git submodule update --init t3code && git -C t3code fetch --tags`.",
    });
  }

  const ok = checks.every((check) => check.status !== "fail");
  const warnings = checks.filter((check) => check.status === "warn").map((check) => `${check.label}: ${check.detail}`);

  const result: PreflightResult = {
    ok,
    repoRoot,
    checks,
    warnings,
    actionsTaken,
    meta: {
      nodeVersion,
      expectedNodeMajor: expected.nodeMajor,
      pnpmVersion,
      expectedPnpmMajor: expected.pnpmMajor,
      ghLogin,
      branch,
      dirty,
      dockerRunning,
      t3codeTags,
    },
  };

  if (!io.json) {
    for (const check of checks) {
      const icon = check.status === "ok" ? "[ok]" : check.status === "warn" ? "[warn]" : "[fail]";
      io.info(`${icon} ${check.label}: ${check.detail}`);
      if (check.fix && check.status !== "ok") {
        io.info(`       Fix: ${check.fix}`);
      }
    }
  }

  return result;
};

export const runPreflightCommand = async (args: ReadonlyArray<string>, io: OnboardIO): Promise<number> => {
  const { values } = parseArgs({
    args: [...args],
    options: {
      "check-only": { type: "boolean", default: false },
    },
  });
  const result = await runPreflight(io, { checkOnly: values["check-only"] });
  if (io.json) io.writeJson(result);
  return result.ok ? 0 : 1;
};
