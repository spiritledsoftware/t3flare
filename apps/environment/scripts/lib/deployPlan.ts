// What `stage.ts deploy` binds and sets up, decided before anything is built (SPI-1175), pure so it is tested
// (deployPlan.test.ts): the deploy-wide settings it needs (the GitHub App and the Deployment settings, docs/deploy.md),
// prod's optional custom domain (prod's alone, with a downgrade guard when dropping a prior custom domain to
// workers.dev), and the stage's Model endpoint. No model setting is bound.
import { stageNames } from "../../stage-names.ts";
import { EVERY_DEPLOY_SETTINGS, optionalSetting, requiredSetting, requiredSettings } from "./deploymentSettings.ts";
import { MODEL_ENDPOINT_VAR, type ModelEndpointSpecResult, stageEndpointSpec } from "./modelEndpointSpec.ts";

/** Required on every deploy: the GitHub App. */
export const DEPLOY_SECRETS = ["T3FLARE_GITHUB_APP_ID", "T3FLARE_GITHUB_APP_PRIVATE_KEY"] as const;

/** Required on every deploy: the GitHub App and the Deployment settings every stage needs. */
export const REQUIRED_DEPLOY_SETTINGS = [...DEPLOY_SECRETS, ...EVERY_DEPLOY_SETTINGS] as const;

/**
 * The settings read only when present: the stand-in's zone (a stage deployed with `T3FLARE_STANDIN=1` needs it), and
 * the fixture repository the stage scripts use (`stage.ts run`).
 */
export const OPTIONAL_DEPLOY_SETTINGS = ["T3FLARE_STANDIN_ZONE", "T3FLARE_FIXTURE_REPO"] as const;

/**
 * Optional settings `stage.ts` may read from `~/.config/t3flare/dev.env` for `stage`: `T3FLARE_DOMAIN` is allowed in
 * `dev.env` and loaded only when `stage === "prod"`, so throwaway stages stay on `workers.dev` without unsetting it
 * from `dev.env` (exporting `T3FLARE_DOMAIN` in `process.env` on non-`prod` still fails closed below).
 */
export const stageOptionalDeploySettings = (stage: string): ReadonlyArray<string> =>
  stage === "prod" ? [...OPTIONAL_DEPLOY_SETTINGS, "T3FLARE_DOMAIN"] : [...OPTIONAL_DEPLOY_SETTINGS];

/** Every deploy-wide setting `stage.ts` reads, then `extra` (such as T3FLARE_MODEL_ENDPOINT). */
export const allDeploySettings = (extra: ReadonlyArray<string> = []): ReadonlyArray<string> => [
  ...REQUIRED_DEPLOY_SETTINGS,
  ...extra,
];

/**
 * The names to read from ~/.config/t3flare/dev.env, given the settings the environment has (shell variables win):
 *
 * | The environment has                              | Read from dev.env              |
 * | ------------------------------------------------ | ------------------------------ |
 * | not every required setting                       | every setting (`allDeploySettings(extra)`) |
 * | every required setting, not all of `extra`       | the `extra` names it lacks     |
 * | every required setting, and all of `extra`       | nothing                        |
 *
 * The middle row keeps CI's settings as they are while a laptop's T3FLARE_MODEL_ENDPOINT still comes from dev.env.
 */
export const devEnvNames = (
  fromEnv: Readonly<Record<string, string>>,
  extra: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const hasCore = REQUIRED_DEPLOY_SETTINGS.every((name) => fromEnv[name] !== undefined);
  if (!hasCore) return allDeploySettings(extra);
  return extra.filter((name) => fromEnv[name] === undefined);
};

/** Whether `host` is a Cloudflare `*.workers.dev` hostname rather than a custom domain. */
export const isWorkersDevHost = (host: string): boolean =>
  host.trim().toLowerCase().replace(/\.$/, "").endsWith(".workers.dev");

/** Extracts the prior deployed host from a stage's `.alchemy/stages/<stage>.access.json` content, if valid. */
export const hostFromAccessFileContent = (text: string): string | undefined => {
  try {
    const parsed = JSON.parse(text) as { readonly url?: unknown };
    if (typeof parsed?.url !== "string" || parsed.url.trim() === "") return undefined;
    const host = new URL(parsed.url).host.trim().toLowerCase();
    return host === "" ? undefined : host;
  } catch {
    return undefined;
  }
};

/** Actionable error for `prod` when the checkout is not a clean `main` branch, or `undefined` when clean. */
export const prodCheckoutProblem = (input: {
  readonly branch: string | undefined;
  readonly dirty: boolean;
}): string | undefined => {
  const onMain = input.branch === "refs/heads/main";
  if (onMain && !input.dirty) return undefined;
  if (!onMain) {
    const current =
      !input.branch || input.branch === "refs/heads/" ? "(detached HEAD)" : input.branch.replace(/^refs\/heads\//, "");
    return input.dirty
      ? `t3flare: prod deploys only from a clean checkout of main (currently on ${current} with uncommitted changes). Stash or commit your changes, then run: git switch main`
      : `t3flare: prod deploys only from a clean checkout of main (currently on ${current}). Switch with: git switch main`;
  }
  return "t3flare: prod deploys only from a clean checkout of main (working tree has uncommitted changes). Inspect with `git status` and commit or run: git stash";
};

/** Actionable error for `prod` when `t3code` HEAD is not at a release tag for `track`, or `undefined` when exact. */
export const prodServerVersionProblem = (input: {
  readonly track: string;
  readonly exact: boolean;
}): string | undefined =>
  input.exact
    ? undefined
    : `t3flare: t3code HEAD has no ${input.track} release tag (git -C t3code tag --points-at HEAD); prod deploys only a tagged pin. Fetch tags with: git -C t3code fetch --tags`;

export type DeployPlan =
  | { readonly ok: false; readonly error: string }
  | {
      readonly ok: true;
      /** What alchemy gets: the deploy-wide settings read (never the Model endpoint's, which the panel's API takes). */
      readonly alchemyEnv: Readonly<Record<string, string>>;
      readonly endpoint: ModelEndpointSpecResult;
      readonly notes: ReadonlyArray<string>;
    };

/**
 * The deploy of `stage` with `args`, from the settings `read` (environment over dev.env, `T3FLARE_MODEL_ENDPOINT`
 * included) in an environment `env` (`T3FLARE_DOMAIN`: prod's optional custom domain, `T3FLARE_UPDATE_REPO`: the update
 * target, and `T3FLARE_STANDIN`, which alchemy reads from the environment). `priorHost` (from `.alchemy/stages/prod.access.json`)
 * guards against accidentally downgrading a custom-domain `prod` to `workers.dev` without `--allow-host-change`.
 * An error is a whole message, one line per problem.
 */
export const deployPlan = (input: {
  readonly stage: string;
  readonly args: ReadonlyArray<string>;
  readonly read: Readonly<Record<string, string>>;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly priorHost?: string | undefined;
}): DeployPlan => {
  const { stage, args, read, env } = input;
  const endpoint = stageEndpointSpec(read);
  if (!endpoint.ok && endpoint.invalid) return { ok: false, error: `t3flare: ${endpoint.reason}` };
  // Only prod may have a custom domain (docs/deploy.md). A throwaway stage deployed with one claims prod's host: its
  // Access application (found by domain) and the zone's rate-limit ruleset (owned whole by the stage that has the
  // domain). An environment that carries prod's T3FLARE_DOMAIN (a sourced dev.env) is refused, not stripped.
  // For prod, shell/CI env wins (including explicit `T3FLARE_DOMAIN=""`), otherwise `read.T3FLARE_DOMAIN` from dev.env.
  const domain =
    stage === "prod"
      ? env.T3FLARE_DOMAIN !== undefined
        ? env.T3FLARE_DOMAIN
        : (read.T3FLARE_DOMAIN ?? "")
      : (env.T3FLARE_DOMAIN ?? "");
  if (stage !== "prod" && domain !== "")
    return {
      ok: false,
      error: `t3flare: T3FLARE_DOMAIN is set (to ${domain}) for the stage ${stage}: only prod has a custom domain; unset it (was dev.env sourced into the shell?)`,
    };
  // A press on a stage with an update target lands a bump on the Deployment repository's main, which deploys prod.
  if (stage !== "prod" && (env.T3FLARE_UPDATE_REPO ?? "") !== "")
    return {
      ok: false,
      error: `t3flare: T3FLARE_UPDATE_REPO is set for the stage ${stage}: only prod has an update target (a press would land on main and deploy prod); unset it`,
    };
  if (args.includes("--no-model-proxy"))
    return { ok: false, error: "t3flare: --no-model-proxy is gone: there is no Model proxy; deploy without it" };
  const baseDeployEnv = Object.fromEntries(
    Object.entries(read).filter(([name]) => name !== MODEL_ENDPOINT_VAR && name !== "T3FLARE_DOMAIN"),
  );
  const deployEnv: Record<string, string> =
    stage === "prod" && domain !== "" ? { ...baseDeployEnv, T3FLARE_DOMAIN: domain } : baseDeployEnv;
  const missing = DEPLOY_SECRETS.filter((name) => deployEnv[name] === undefined);
  if (missing.length > 0)
    return {
      ok: false,
      error: `t3flare: missing ${missing.join(", ")} (set them, or put them in ~/.config/t3flare/dev.env)`,
    };
  // The Deployment settings, checked before anything is built; alchemy.run.ts checks them again.
  const problems = [
    requiredSettings(deployEnv, EVERY_DEPLOY_SETTINGS),
    optionalSetting({ T3FLARE_DOMAIN: domain }, "T3FLARE_DOMAIN"),
    optionalSetting(env, "T3FLARE_UPDATE_REPO"),
    ...(stage !== "prod" && env.T3FLARE_STANDIN === "1" ? [requiredSetting(deployEnv, "T3FLARE_STANDIN_ZONE")] : []),
  ].flatMap((result) => (result.ok ? [] : [result.error]));
  if (problems.length > 0) return { ok: false, error: problems.join("\n") };

  const notes: Array<string> = [];
  const priorHost = input.priorHost?.trim();
  if (stage === "prod" && priorHost && !isWorkersDevHost(priorHost) && domain === "") {
    const targetHost = `${stageNames(stage).environment}.${deployEnv.T3FLARE_WORKERS_DEV_SUBDOMAIN}.workers.dev`;
    if (!args.includes("--allow-host-change")) {
      return {
        ok: false,
        error: `t3flare: prod is currently deployed on custom domain ${priorHost}, but T3FLARE_DOMAIN is unset (this would downgrade prod to ${targetHost} and move its Access applications). Set T3FLARE_DOMAIN=${priorHost} in ~/.config/t3flare/dev.env or your shell to keep it, or pass --allow-host-change to downgrade to workers.dev.`,
      };
    }
    notes.push(`downgrading prod host from ${priorHost} to ${targetHost} (--allow-host-change)`);
  }

  return { ok: true, alchemyEnv: deployEnv, endpoint, notes };
};
