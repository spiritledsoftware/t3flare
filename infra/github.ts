// @effect-diagnostics nodeBuiltinImport:off
/**
 * CI credentials as code (ADR-0017): the repository Deployment variables/secrets and the `prod` GitHub Actions
 * environment (deployable from `main` only) with its scoped Cloudflare API token (`t3flare-ci-prod`) and everything
 * `.github/workflows/deploy-prod.yml` deploys `prod` with. Deployed once from a workstation using the active Alchemy
 * profile (`default` by default, honoring `--profile` / `ALCHEMY_PROFILE`), and again to rotate tokens or change
 * permissions:
 *
 *   pnpm --filter @t3flare/infra run ci:setup [--yes] [--auto-bump]
 *
 * Read from the environment (never committed; `ci:setup` exports ~/.config/t3flare/dev.env first). The Deployment
 * settings (docs/deploy.md) have no default; a missing or malformed one stops the run with its message
 * (apps/environment/scripts/lib/deploymentSettings.ts):
 *
 *   GITHUB_REPOSITORY  the Deployment repository, owner/name (required)
 *   T3FLARE_DOMAIN     (optional) prod's custom domain. When set, its Cloudflare zone ID is resolved dynamically via
 *                      the Zones API for `t3flare-ci-prod`'s zone permissions and set as `T3FLARE_DOMAIN` on `prod`.
 *                      When unset, `prod` deploys on `workers.dev` and `t3flare-ci-prod` omits zone permissions.
 *   T3FLARE_ACCESS_TEAM_DOMAIN, T3FLARE_WORKERS_DEV_SUBDOMAIN, T3FLARE_T3_TRACK   (required) repository variables of
 *                      those names (the t3 track, stable or nightly: ADR-0041)
 *   T3FLARE_OWNER_EMAIL  (required) a repository secret: Actions logs are public, and a variable prints unmasked
 *   T3FLARE_UPDATE_REPO  (optional) the variable of that name on `prod`, prod's update target; unset, none is set
 *                      unless `--auto-bump` (`T3FLARE_CI_AUTO_BUMP=1`) is passed, which defaults it to
 *                      `GITHUB_REPOSITORY` for the opt-in `bump.yml`/`land.yml` maintainer track.
 *   T3FLARE_GITHUB_APP_ID, T3FLARE_GITHUB_APP_PRIVATE_KEY   (required)
 *   T3FLARE_MODEL_ENDPOINT  (optional) Model endpoints set up through the panel's API (SPI-1175) on `prod`.
 *   T3FLARE_CI_CLOUDFLARE_API_TOKEN (or T3FLARE_CI_PROD_CLOUDFLARE_API_TOKEN)  (optional) 1-step fallback if your
 *                      Cloudflare credentials cannot mint an AccountApiToken: uses the supplied token directly as
 *                      `prod`'s `CLOUDFLARE_API_TOKEN` secret instead of creating `t3flare-ci-prod`.
 *   T3FLARE_PROD_ENV_FILE  prod's bootstrap and admin tokens, the laptop's (default:
 *                      ../apps/environment/.alchemy/stages/prod.env.json; set it when running from a worktree)
 *
 * Run `ci:setup` again after rotating any of those (prod's tokens, the GitHub App's key, the endpoint's key).
 *
 * Not managed here (set by hand for opt-in `--auto-bump` / Canonical maintainer track, ADR-0037 §7; SPI-1266): the
 * environment `land` (main only), whose one secret is `T3FLARE_LAND_DEPLOY_KEY`, and the ruleset bypass for it.
 *
 * Rotate the token: `pnpm --filter @t3flare/infra run ci:destroy`, then `ci:setup` again. The `prod` environment is
 * retained on destroy, so anything set on it by hand survives.
 */
import * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as GitHub from "@alchemy.run/github";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as fs from "node:fs";
import * as path from "node:path";

import { optionalSetting } from "../apps/environment/scripts/lib/deploymentSettings.ts";
import {
  MODEL_ENDPOINT_VAR,
  modelEndpointSecret,
  modelEndpointSpec,
} from "../apps/environment/scripts/lib/modelEndpointSpec.ts";
import { buildCiPlan } from "./src/ci.ts";

/** prod's bootstrap and admin tokens from the laptop's stage file (apps/environment/stage-files.ts), never printed. */
const readStageTokens = (file: string) => {
  const tokens = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, string | undefined>;
  return (name: string) => {
    const value = tokens[name];
    if (!value) throw new Error(`${file} has no ${name}`);
    return Redacted.make(value);
  };
};

export default Alchemy.Stack(
  "t3flare-github",
  {
    providers: Layer.mergeAll(Cloudflare.providers(), GitHub.providers()),
    state: Cloudflare.state(),
  },
  Effect.gen(function* () {
    const { accountId } = yield* yield* Cloudflare.CloudflareEnvironment;

    // Resolve the Cloudflare zone dynamically when a custom domain is configured; omit for workers.dev prod.
    const domainSetting = optionalSetting(process.env, "T3FLARE_DOMAIN");
    if (!domainSetting.ok) return yield* Effect.die(new Error(domainSetting.error));
    const prodDomainZoneId =
      domainSetting.value === undefined
        ? undefined
        : yield* Cloudflare.Zone.resolveZoneId({
            accountId,
            zone: undefined,
            hostname: domainSetting.value,
          }).pipe(Effect.orDie);

    // Every setting is checked before anything is planned, and every problem reported at once.
    const planned = buildCiPlan({
      env: process.env,
      accountId,
      zoneId: prodDomainZoneId,
    });
    if (!planned.ok) return yield* Effect.die(new Error(planned.error));
    const { plan } = planned;
    const { repo } = plan;

    // The Deployment settings every deploy needs (apps/environment/alchemy.run.ts), for every workflow: three repository
    // variables, and the Owner's email as a repository secret (a variable's value prints unmasked in the public logs).
    yield* GitHub.Variable("AccessTeamDomain", {
      ...repo,
      name: "T3FLARE_ACCESS_TEAM_DOMAIN",
      value: plan.repoVariables.T3FLARE_ACCESS_TEAM_DOMAIN,
    });
    yield* GitHub.Variable("WorkersDevSubdomain", {
      ...repo,
      name: "T3FLARE_WORKERS_DEV_SUBDOMAIN",
      value: plan.repoVariables.T3FLARE_WORKERS_DEV_SUBDOMAIN,
    });
    yield* GitHub.Variable("T3Track", {
      ...repo,
      name: "T3FLARE_T3_TRACK",
      value: plan.repoVariables.T3FLARE_T3_TRACK,
    });
    yield* GitHub.Secret("OwnerEmail", {
      ...repo,
      name: "T3FLARE_OWNER_EMAIL",
      value: Redacted.make(plan.ownerEmail),
    });

    // SPI-1175: optional Model endpoints (T3FLARE_MODEL_ENDPOINT) set up through the panel's API. Never printed.
    const endpoint = modelEndpointSpec(process.env);
    if (!endpoint.ok && endpoint.invalid) return yield* Effect.die(new Error(endpoint.reason));
    const endpointSecret = endpoint.ok ? Redacted.make(modelEndpointSecret(endpoint.specs)) : undefined;

    // prod (deploy-prod.yml): deployable from main only, retained on destroy so anything set by hand survives.
    const prod = yield* GitHub.Environment("Prod", {
      ...repo,
      name: "prod",
      deploymentBranchPolicy: { customBranchPolicies: ["main"] },
    }).pipe(Alchemy.RemovalPolicy.retain());

    // Mint a scoped account API token unless the caller supplied a pre-created CI token (1-step fallback for restricted
    // Cloudflare credentials that cannot call POST /accounts/{id}/tokens).
    const prodTokenValue =
      plan.suppliedCiToken !== undefined
        ? Redacted.make(plan.suppliedCiToken)
        : (yield* Cloudflare.ApiToken.AccountApiToken("ProdToken", {
            name: "t3flare-ci-prod",
            accountId,
            policies: plan.prodTokenPolicies,
          })).value;

    // prod's bootstrap and admin tokens are the laptop's: new ones would lock the owner's clients out.
    const prodEnvFile = yield* Config.String("T3FLARE_PROD_ENV_FILE").pipe(
      Config.withDefault(path.join(import.meta.dirname, "../apps/environment/.alchemy/stages/prod.env.json")),
    );
    const fromProdEnvFile = readStageTokens(prodEnvFile);

    yield* GitHub.Secret("ProdCloudflareApiToken", {
      ...repo,
      environment: prod,
      name: "CLOUDFLARE_API_TOKEN",
      value: prodTokenValue,
    });

    const prodSecrets: Record<string, Redacted.Redacted<string>> = {
      T3FLARE_GITHUB_APP_ID: yield* Config.Redacted("T3FLARE_GITHUB_APP_ID"),
      T3FLARE_GITHUB_APP_PRIVATE_KEY: yield* Config.Redacted("T3FLARE_GITHUB_APP_PRIVATE_KEY"),
      T3_BOOTSTRAP_TOKEN: fromProdEnvFile("T3_BOOTSTRAP_TOKEN"),
      T3FLARE_ADMIN_TOKEN: fromProdEnvFile("T3FLARE_ADMIN_TOKEN"),
      ...(endpointSecret === undefined ? {} : { [MODEL_ENDPOINT_VAR]: endpointSecret }),
    };
    for (const [name, value] of Object.entries(prodSecrets)) {
      yield* GitHub.Secret(`Prod${name}`, { ...repo, environment: prod, name, value });
    }

    yield* GitHub.Variable("ProdCloudflareAccountId", {
      ...repo,
      environment: prod,
      name: "CLOUDFLARE_ACCOUNT_ID",
      value: accountId,
    });

    if (plan.prodDomain !== undefined) {
      yield* GitHub.Variable("ProdDomain", {
        ...repo,
        environment: prod,
        name: "T3FLARE_DOMAIN",
        value: plan.prodDomain,
      });
    }

    // prod's update target (in-app Updates, ADR-0037), when dev.env names one or --auto-bump opts in.
    if (plan.updateRepo === undefined) {
      yield* Effect.logWarning(
        "ci:setup: no T3FLARE_UPDATE_REPO: prod gets no update target (sync from Canonical main, or pass --auto-bump)",
      );
    } else {
      yield* GitHub.Variable("ProdUpdateRepo", {
        ...repo,
        environment: prod,
        name: "T3FLARE_UPDATE_REPO",
        value: plan.updateRepo,
      });
    }

    return {
      environments: [...plan.environments],
      tokens: plan.suppliedCiToken === undefined ? ["t3flare-ci-prod"] : [],
    };
  }),
);
