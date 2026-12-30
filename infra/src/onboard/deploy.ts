// @effect-diagnostics nodeBuiltinImport:off -- local CLI deploy wrapper, not a Worker.
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { prodCheckoutProblem } from "../../../apps/environment/scripts/lib/deployPlan.ts";
import { type PairResult, runPair } from "./pair.ts";
import {
  isCiEnvironment,
  type OnboardIO,
  prodStagePaths,
  promptConfirm,
  readProdCredentials,
  REPO_ROOT,
  spawnCapture,
  spawnStreaming,
} from "./shared.ts";

export interface DeployResult {
  readonly ok: boolean;
  readonly stage: "prod";
  readonly host?: string | undefined;
  readonly url?: string | undefined;
  readonly settingsMcpUrl?: string | undefined;
  readonly freshDeploy: boolean;
  readonly paired?: PairResult | undefined;
}

export interface RunDeployOptions {
  readonly allowHostChange?: boolean | undefined;
  readonly web?: boolean | undefined;
  readonly noPair?: boolean | undefined;
  readonly profile?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly repoRoot?: string | undefined;
}

export const runDeploy = async (io: OnboardIO, options: RunDeployOptions = {}): Promise<DeployResult> => {
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const paths = prodStagePaths(repoRoot);
  const freshDeploy = !existsSync(paths.accessFile);

  // Upfront friendly diagnostics for dirty/non-main checkout before invoking stage.ts.
  const branchRes = await spawnCapture("git", ["branch", "--show-current"], { cwd: repoRoot });
  const statusRes = await spawnCapture("git", ["status", "--porcelain"], { cwd: repoRoot });
  const branch =
    process.env.GITHUB_ACTIONS === "true"
      ? process.env.GITHUB_REF
      : `refs/heads/${branchRes.status === 0 ? branchRes.stdout.trim() : ""}`;
  const checkoutIssue = prodCheckoutProblem({
    branch,
    dirty: statusRes.status === 0 && statusRes.stdout.trim() !== "",
  });
  if (checkoutIssue) {
    throw new Error(checkoutIssue);
  }

  // Friendly note if Docker is stopped before a fresh deploy.
  const dockerBin = process.env.DOCKER_BIN || "docker";
  const dockerRes = await spawnCapture(dockerBin, ["info"], { cwd: repoRoot });
  if (dockerRes.status !== 0 && freshDeploy) {
    throw new Error(
      `Docker daemon (${dockerBin}) is not running, and a fresh prod deploy builds the Workspace container image. Start Docker (e.g. \`orb start\` or Docker Desktop) and retry \`pnpm onboard deploy\`.`,
    );
  }

  const deployArgs = [
    "--filter",
    "@t3flare/environment",
    "run",
    "deploy",
    "prod",
    ...(options.web ? ["--web"] : []),
    ...(options.allowHostChange ? ["--allow-host-change"] : []),
  ];

  const deployEnv: Record<string, string | undefined> | undefined =
    options.env || options.profile
      ? {
          ...(options.profile ? { ALCHEMY_PROFILE: options.profile } : {}),
          ...options.env,
        }
      : undefined;

  io.warn(`Running: pnpm ${deployArgs.join(" ")}`);
  const ran = await spawnStreaming("pnpm", deployArgs, {
    cwd: repoRoot,
    env: deployEnv,
    json: io.json,
  });

  if (ran.status !== 0) {
    if (/Cannot connect to the Docker daemon|docker.*not running/i.test(ran.output)) {
      throw new Error(
        `Deploy failed because Docker is not running. Start Docker (e.g. \`orb start\` or Docker Desktop) and retry \`pnpm onboard deploy\`.`,
      );
    }
    throw new Error(`prod deploy failed (exit ${ran.status}).`);
  }

  const creds = await readProdCredentials({ repoRoot }).catch(() => undefined);
  let paired: PairResult | undefined;

  if (freshDeploy && !isCiEnvironment() && !options.noPair && io.isInteractive) {
    const shouldPair = await promptConfirm("prod is live! Mint a one-time pairing link and open it now?", true);
    if (shouldPair) {
      paired = await runPair(io, { repoRoot });
    }
  }

  const result: DeployResult = {
    ok: true,
    stage: "prod",
    ...(creds ? { host: creds.host, url: creds.url, settingsMcpUrl: creds.settingsMcpUrl } : {}),
    freshDeploy,
    ...(paired ? { paired } : {}),
  };

  if (!io.json && creds) {
    io.info(`[ok] prod deployed at ${creds.url}`);
    io.info(`     Settings MCP URL: ${creds.settingsMcpUrl}`);
  }

  return result;
};

export const runDeployCommand = async (args: ReadonlyArray<string>, io: OnboardIO): Promise<number> => {
  const { values } = parseArgs({
    args: [...args],
    options: {
      "allow-host-change": { type: "boolean", default: false },
      web: { type: "boolean", default: false },
      "no-pair": { type: "boolean", default: false },
      profile: { type: "string" },
    },
  });

  const result = await runDeploy(io, {
    allowHostChange: values["allow-host-change"],
    web: values.web,
    noPair: values["no-pair"],
    profile: values.profile,
  });

  if (io.json) io.writeJson(result);
  return result.ok ? 0 : 1;
};
