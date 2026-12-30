// @effect-diagnostics nodeBuiltinImport:off -- local CLI GitHub Actions CI onboarding, not a Worker.
import { join } from "node:path";
import { parseArgs } from "node:util";
import { requiredSetting } from "../../../apps/environment/scripts/lib/deploymentSettings.ts";
import {
  AUTO_BUMP_ENV_VAR,
  CI_TOKEN_ENV_VAR,
  formatTokenMintFallbackMessage,
  isTokenMintPermissionError,
} from "../ci.ts";
import {
  CANONICAL_REPO,
  DEFAULT_DEV_ENV_PATH,
  INFRA_DIR,
  type OnboardIO,
  parseGitHubRepoFromRemote,
  readDevEnvFile,
  readTrimmedSecretFile,
  REPO_ROOT,
  spawnCapture,
  spawnStreaming,
  updateDevEnvFile,
} from "./shared.ts";

/** Validates `repo` and refuses the Canonical repository (`spiritledsoftware/t3flare`) unless `allowCanonical` is set. */
export const assertCiRepositoryAllowed = (repo: string, allowCanonical = false): string => {
  const checked = requiredSetting({ GITHUB_REPOSITORY: repo.trim() }, "GITHUB_REPOSITORY");
  if (!checked.ok) {
    throw new Error(checked.error);
  }
  if (!allowCanonical && checked.value.toLowerCase() === CANONICAL_REPO.toLowerCase()) {
    throw new Error(
      `Refusing to run CI setup against Canonical repository "${CANONICAL_REPO}". Point \`origin\` at your own fork (or pass --repo <owner/name>), or pass --allow-canonical if you are the Canonical Maintainer.`,
    );
  }
  return checked.value;
};

/** Auto-detects `GITHUB_REPOSITORY` from explicit override, `origin` git remote, env, or `dev.env`. */
export const detectCiRepository = async (options?: {
  readonly explicitRepo?: string | undefined;
  readonly repoRoot?: string | undefined;
  readonly devEnvPath?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}): Promise<string> => {
  if (options?.explicitRepo?.trim()) return options.explicitRepo.trim();

  const repoRoot = options?.repoRoot ?? REPO_ROOT;
  const remote = await spawnCapture("git", ["remote", "get-url", "origin"], { cwd: repoRoot });
  if (remote.status === 0) {
    const parsed = parseGitHubRepoFromRemote(remote.stdout);
    if (parsed) return parsed;
  }

  const env = options?.env ?? process.env;
  if (env.GITHUB_REPOSITORY?.trim()) return env.GITHUB_REPOSITORY.trim();

  const { values } = await readDevEnvFile(options?.devEnvPath ?? DEFAULT_DEV_ENV_PATH);
  if (values.GITHUB_REPOSITORY?.trim()) return values.GITHUB_REPOSITORY.trim();

  throw new Error(
    "Could not determine GITHUB_REPOSITORY from git remote `origin`, environment, or dev.env. Pass --repo <owner/name>.",
  );
};

export interface CiResult {
  readonly ok: true;
  readonly repository: string;
  readonly isPrivate: boolean | null;
  readonly actionsEnabled: boolean;
  readonly autoBump: boolean;
  readonly prPermissionsApplied: boolean;
  readonly notes: ReadonlyArray<string>;
}

export interface RunCiOptions {
  readonly repo?: string | undefined;
  readonly allowCanonical?: boolean | undefined;
  readonly autoBump?: boolean | undefined;
  readonly tokenFile?: string | undefined;
  readonly profile?: string | undefined;
  readonly skipActionsEnable?: boolean | undefined;
  readonly skipPrPermissions?: boolean | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly devEnvPath?: string | undefined;
  readonly repoRoot?: string | undefined;
}

export const runCi = async (io: OnboardIO, options: RunCiOptions = {}): Promise<CiResult> => {
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const devEnvPath = options.devEnvPath ?? DEFAULT_DEV_ENV_PATH;
  const rawRepo = await detectCiRepository({
    explicitRepo: options.repo,
    repoRoot,
    devEnvPath,
  });
  const repository = assertCiRepositoryAllowed(rawRepo, options.allowCanonical);

  const notes: string[] = [];

  // Keep GITHUB_REPOSITORY in dev.env aligned with the target fork.
  const { values: devEnv } = await readDevEnvFile(devEnvPath);
  if (devEnv.GITHUB_REPOSITORY !== repository) {
    await updateDevEnvFile({ devEnvPath, set: { GITHUB_REPOSITORY: repository } });
  }

  // Enable GitHub Actions on the fork (GitHub disables workflows on fresh forks by default).
  let actionsEnabled = false;
  if (!options.skipActionsEnable) {
    const enableRes = await spawnCapture(
      "gh",
      [
        "api",
        "--method",
        "PUT",
        `repos/${repository}/actions/permissions`,
        "-F",
        "enabled=true",
        "-f",
        "allowed_actions=all",
      ],
      { cwd: repoRoot },
    );
    if (enableRes.status === 0) {
      actionsEnabled = true;
      io.warn(`[ok] Enabled GitHub Actions on ${repository}.`);
    } else {
      const note = `Could not enable GitHub Actions automatically on ${repository}: ${(enableRes.stderr || enableRes.stdout).trim()}`;
      notes.push(note);
      io.warn(`[warn] ${note}`);
    }
  }

  // Surface private-fork Actions minutes note if private.
  let isPrivate: boolean | null = null;
  const repoInfo = await spawnCapture("gh", ["api", `repos/${repository}`, "--jq", ".private"], { cwd: repoRoot });
  if (repoInfo.status === 0) {
    const val = repoInfo.stdout.trim();
    if (val === "true") {
      isPrivate = true;
      const note =
        "Note: this fork is private, so GitHub Actions deploys consume your private-repository included minutes (2,000 min/month on Free; ~2-4 min per prod deploy).";
      notes.push(note);
      io.warn(`[note] ${note}`);
    } else if (val === "false") {
      isPrivate = false;
    }
  }

  // Prepare env for `infra/github.ts` (`dev.env` loaded + explicit overrides).
  const fallbackToken = options.tokenFile
    ? await readTrimmedSecretFile(options.tokenFile, "Cloudflare CI API token")
    : process.env[CI_TOKEN_ENV_VAR]?.trim() || undefined;

  const childEnv: Record<string, string | undefined> = {
    ...devEnv,
    ...process.env,
    ...options.env,
    GITHUB_REPOSITORY: repository,
    ...(options.autoBump ? { [AUTO_BUMP_ENV_VAR]: "1" } : {}),
    ...(fallbackToken ? { [CI_TOKEN_ENV_VAR]: fallbackToken } : {}),
  };

  // Preserve an existing `T3FLARE_UPDATE_REPO` configured on the `prod` GitHub environment
  // across re-runs (such as `domain` updates) even if it wasn't persisted to `dev.env` yet.
  if (!options.autoBump && !childEnv.T3FLARE_UPDATE_REPO?.trim()) {
    const existingUpdateRepo = await spawnCapture(
      "gh",
      ["api", `repos/${repository}/environments/prod/variables/T3FLARE_UPDATE_REPO`, "--jq", ".value"],
      { cwd: repoRoot },
    );
    const value = existingUpdateRepo.status === 0 ? existingUpdateRepo.stdout.trim() : "";
    if (value) {
      childEnv.T3FLARE_UPDATE_REPO = value;
    }
  }

  // Populate GITHUB_TOKEN from `gh auth token` when neither GitHub token env var is set,
  // preventing Alchemy's CredentialsRequired error when `github.json` isn't in the profile.
  if (!childEnv.GITHUB_ACCESS_TOKEN?.trim() && !childEnv.GITHUB_TOKEN?.trim()) {
    const ghToken = await spawnCapture("gh", ["auth", "token"], { cwd: repoRoot });
    if (ghToken.status === 0 && ghToken.stdout.trim()) {
      childEnv.GITHUB_TOKEN = ghToken.stdout.trim();
    }
  }

  const alchemyBin = join(INFRA_DIR, "node_modules/.bin/alchemy");
  const alchemyArgs = [
    "deploy",
    "--config",
    "github.ts",
    "--stage",
    "ci",
    "--yes",
    "--no-input",
    ...(options.profile ? ["--profile", options.profile] : []),
  ];

  io.warn(`Deploying GitHub Actions CI config for ${repository}...`);
  const deployed = await spawnStreaming(alchemyBin, alchemyArgs, {
    cwd: INFRA_DIR,
    env: childEnv,
    json: io.json,
  });

  if (deployed.status !== 0) {
    if (!fallbackToken && isTokenMintPermissionError(deployed.output)) {
      const fallback = formatTokenMintFallbackMessage({
        prodDomain: childEnv.T3FLARE_DOMAIN || undefined,
      });
      io.error("");
      io.error(fallback);
      throw new Error(
        `Cloudflare rejected minting t3flare-ci-prod. Create an Account API Token and re-run \`pnpm onboard ci --token-file <path>\`.`,
      );
    }
    throw new Error(`CI setup failed (alchemy exit ${deployed.status}).`);
  }

  // Persist T3FLARE_UPDATE_REPO in dev.env when `--auto-bump` is used so future `domain` / `ci` re-runs preserve it.
  if (options.autoBump) {
    const updateRepo = childEnv.T3FLARE_UPDATE_REPO?.trim() || repository;
    if (devEnv.T3FLARE_UPDATE_REPO !== updateRepo) {
      await updateDevEnvFile({ devEnvPath, set: { T3FLARE_UPDATE_REPO: updateRepo } });
    }
  }

  let prPermissionsApplied = false;
  if (!options.skipPrPermissions) {
    const prRes = await spawnStreaming(process.execPath, [join(INFRA_DIR, "allow-actions-prs.ts")], {
      cwd: INFRA_DIR,
      env: childEnv,
      json: io.json,
    });
    if (prRes.status === 0) {
      prPermissionsApplied = true;
    } else {
      const note = `allow-actions-prs.ts exited with ${prRes.status}; you can enable "Allow GitHub Actions to create and approve pull requests" in repo settings if using --auto-bump.`;
      notes.push(note);
      io.warn(`[warn] ${note}`);
    }
  }

  if (!io.json) {
    io.info(`[ok] GitHub Actions CI configured for ${repository} (prod environment ready).`);
    if (options.autoBump) {
      io.info("     --auto-bump enabled: T3FLARE_UPDATE_REPO set for opt-in bump.yml/land.yml updates.");
    } else {
      io.info(
        "     Updates: sync your fork from spiritledsoftware/t3flare main (GitHub 'Sync fork' or `pnpm onboard sync`) to trigger deploy-prod.yml.",
      );
    }
  }

  return {
    ok: true,
    repository,
    isPrivate,
    actionsEnabled,
    autoBump: Boolean(options.autoBump),
    prPermissionsApplied,
    notes,
  };
};

/** Checks whether the fork already has a `prod` GitHub Actions environment configured. */
export const isCiConfiguredForRepo = async (repository: string, repoRoot: string = REPO_ROOT): Promise<boolean> => {
  const res = await spawnCapture("gh", ["api", `repos/${repository}/environments/prod`], { cwd: repoRoot });
  return res.status === 0;
};

export const runCiCommand = async (args: ReadonlyArray<string>, io: OnboardIO): Promise<number> => {
  const { values } = parseArgs({
    args: [...args],
    options: {
      repo: { type: "string" },
      "allow-canonical": { type: "boolean", default: false },
      "auto-bump": { type: "boolean", default: false },
      "token-file": { type: "string" },
      profile: { type: "string" },
      "skip-actions-enable": { type: "boolean", default: false },
      "skip-pr-permissions": { type: "boolean", default: false },
      "dev-env": { type: "string" },
    },
  });

  const result = await runCi(io, {
    repo: values.repo,
    allowCanonical: values["allow-canonical"],
    autoBump: values["auto-bump"],
    tokenFile: values["token-file"],
    profile: values.profile,
    skipActionsEnable: values["skip-actions-enable"],
    skipPrPermissions: values["skip-pr-permissions"],
    devEnvPath: values["dev-env"],
  });

  if (io.json) io.writeJson(result);
  return 0;
};
