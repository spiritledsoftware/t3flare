// @effect-diagnostics globalFetch:off -- standalone Cloudflare Zones API lookup for CLI/onboarding callers.
// Pure CI plan builders, dynamic Cloudflare zone lookup, and token-minting fallback helpers shared by `infra/github.ts`
// and onboarding commands (`infra/src/onboard/ci.ts`, `infra/src/onboard/domain.ts`).
import { optionalSetting, requiredSettings } from "../../apps/environment/scripts/lib/deploymentSettings.ts";

/** Account-scoped "Access: Apps and Policies Write" (the catalog name is shared with a zone-scoped group). */
export const ACCESS_APPS_AND_POLICIES_WRITE = { id: "1e13c5124ca64b72b1969a67e8829049" } as const;

/**
 * "Access: Service Tokens Write": each stage declares its admin service token (ADR-0010), and "Apps and Policies
 * Write" does not cover `POST /access/service_tokens`.
 */
export const ACCESS_SERVICE_TOKENS_WRITE = { id: "a1c0fec57cf94af79479a6d827fa518c" } as const;

/**
 * Everything a stage deploy touches (apps/environment/alchemy.run.ts): the Workers and their workers.dev subdomain,
 * alchemy's state store (Secrets Store Write: it binds its token secret to a short-lived Worker on every run), and the
 * admin path's Access application, policies and service token. Workers Containers Write: the Workspace DO's Container
 * application and the push of its image to Cloudflare's registry.
 */
export const STAGE_DEPLOY_PERMISSIONS = [
  "Workers Scripts Write",
  "Workers Containers Write",
  "Secrets Store Write",
  "Account Settings Read",
  ACCESS_APPS_AND_POLICIES_WRITE,
  ACCESS_SERVICE_TOKENS_WRITE,
] as const;

/**
 * Zone permissions needed only when `prod` uses a custom domain (`T3FLARE_DOMAIN`):
 * Zone Read (alchemy looks the zone up by name), Workers Routes Write (Custom Domain), and Zone WAF Write
 * (`http_ratelimit` on t3's auth routes, ADR-0010).
 */
export const CUSTOM_DOMAIN_ZONE_PERMISSIONS = ["Zone Read", "Workers Routes Write", "Zone WAF Write"] as const;

/** The Deployment settings every CI setup requires (docs/deploy.md). */
export const CI_REQUIRED_SETTINGS = [
  "GITHUB_REPOSITORY",
  "T3FLARE_ACCESS_TEAM_DOMAIN",
  "T3FLARE_WORKERS_DEV_SUBDOMAIN",
  "T3FLARE_T3_TRACK",
  "T3FLARE_OWNER_EMAIL",
] as const;

/** Opt-in env var enabling the maintainer auto-bump update target (`--auto-bump`). */
export const AUTO_BUMP_ENV_VAR = "T3FLARE_CI_AUTO_BUMP";

/** Fallback env vars for a user-supplied Cloudflare CI token when OAuth token minting is rejected. */
export const CI_TOKEN_ENV_VAR = "T3FLARE_CI_CLOUDFLARE_API_TOKEN";
export const CI_PROD_TOKEN_ENV_VAR = "T3FLARE_CI_PROD_CLOUDFLARE_API_TOKEN";

/** A Cloudflare API token policy compatible with `Cloudflare.ApiToken.AccountApiToken`. */
export type ProdTokenPolicy = {
  readonly effect: "allow";
  readonly permissionGroups: Array<
    (typeof STAGE_DEPLOY_PERMISSIONS)[number] | (typeof CUSTOM_DOMAIN_ZONE_PERMISSIONS)[number]
  >;
  readonly resources: Record<string, string | Record<string, string>>;
};

/**
 * Builds the `t3flare-ci-prod` token policies.
 * When `zoneId` is provided (custom domain `prod`), includes the zone-scoped policy; when omitted (`workers.dev`
 * `prod`), returns only the account-scoped policy.
 */
export const buildProdTokenPolicies = (accountId: string, zoneId?: string): Array<ProdTokenPolicy> => {
  const policies: Array<ProdTokenPolicy> = [
    {
      effect: "allow",
      permissionGroups: [...STAGE_DEPLOY_PERMISSIONS],
      resources: { [`com.cloudflare.api.account.${accountId}`]: "*" },
    },
  ];

  if (zoneId !== undefined) {
    policies.push({
      effect: "allow",
      permissionGroups: [...CUSTOM_DOMAIN_ZONE_PERMISSIONS],
      resources: {
        [`com.cloudflare.api.account.${accountId}`]: {
          [`com.cloudflare.api.account.zone.${zoneId}`]: "*",
        },
      },
    });
  }

  return policies;
};

/** Hostname plus each parent domain candidate, longest first (skipping bare TLD labels). */
export const zoneNameCandidates = (hostname: string): ReadonlyArray<string> => {
  const normalized = hostname.trim().toLowerCase().replace(/\.$/, "");
  const parts = normalized.split(".").filter((part) => part !== "");
  if (parts.length < 2) return [];
  return parts.slice(0, -1).map((_, index) => parts.slice(index).join("."));
};

/** A Cloudflare zone resolved from a hostname. */
export type ResolvedZone = {
  readonly id: string;
  readonly name: string;
};

type ZonesApiResponse = {
  readonly success?: boolean;
  readonly result?: ReadonlyArray<{
    readonly id?: string;
    readonly name?: string;
    readonly account?: { readonly id?: string };
  }>;
  readonly errors?: ReadonlyArray<{ readonly message?: string }>;
};

/**
 * Resolves the Cloudflare zone ID owning `hostname` in `accountId` via the Cloudflare Zones API
 * (`GET /zones?account.id=...&name=...`), trying the hostname and each parent domain longest-first.
 */
export const resolveZoneIdForHostname = async (options: {
  readonly accountId: string;
  readonly hostname: string;
  readonly token: string;
  readonly fetch?: typeof globalThis.fetch | undefined;
  readonly apiBaseUrl?: string | undefined;
}): Promise<ResolvedZone> => {
  const candidates = zoneNameCandidates(options.hostname);
  if (candidates.length === 0) {
    throw new Error(`Invalid hostname "${options.hostname}": expected a domain with at least two labels.`);
  }

  const doFetch = options.fetch ?? fetch;
  const baseUrl = (options.apiBaseUrl ?? "https://api.cloudflare.com/client/v4").replace(/\/$/, "");

  for (const candidate of candidates) {
    const url = `${baseUrl}/zones?account.id=${encodeURIComponent(options.accountId)}&name=${encodeURIComponent(candidate)}&per_page=1`;
    const response = await doFetch(url, {
      method: "GET",
      headers: {
        authorization: `Bearer ${options.token}`,
        accept: "application/json",
      },
    });

    const body = (await response.json().catch(() => null)) as ZonesApiResponse | null;
    if (!response.ok || body?.success === false) {
      const detail =
        body?.errors
          ?.map((err) => err.message)
          .filter((msg): msg is string => typeof msg === "string" && msg.length > 0)
          .join("; ") ?? "";
      throw new Error(
        `Cloudflare Zones API failed for "${candidate}" (${response.status}${detail ? `: ${detail}` : ""})`,
      );
    }

    const match = (body?.result ?? []).find(
      (zone) =>
        typeof zone.id === "string" &&
        typeof zone.name === "string" &&
        zone.name.toLowerCase() === candidate &&
        zone.account?.id === options.accountId,
    );
    if (match?.id !== undefined && match.name !== undefined) {
      return { id: match.id, name: match.name };
    }
  }

  throw new Error(
    `Cloudflare zone not found for "${options.hostname}" in account ${options.accountId}. Add the domain to this Cloudflare account first.`,
  );
};

export type CiPlanInput = {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly accountId: string;
  readonly zoneId?: string | undefined;
  readonly autoBump?: boolean | undefined;
};

export type CiPlan = {
  readonly repo: { readonly owner: string; readonly repository: string };
  readonly repoVariables: Readonly<{
    T3FLARE_ACCESS_TEAM_DOMAIN: string;
    T3FLARE_WORKERS_DEV_SUBDOMAIN: string;
    T3FLARE_T3_TRACK: string;
  }>;
  readonly ownerEmail: string;
  readonly prodDomain: string | undefined;
  readonly updateRepo: string | undefined;
  readonly autoBump: boolean;
  readonly suppliedCiToken: string | undefined;
  readonly prodTokenPolicies: Array<ProdTokenPolicy>;
  readonly environments: readonly ["prod"];
};

export type CiPlanResult =
  | { readonly ok: true; readonly plan: CiPlan }
  | { readonly ok: false; readonly error: string };

const isTruthyFlag = (value: string | undefined): boolean => {
  if (value === undefined) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
};

/**
 * Validates Deployment settings and builds the pure CI resource plan for `infra/github.ts`.
 * Manages repo variables/secrets + the `prod` environment only (no `T3FLARE_DOMAIN_ZONE_ID`, no
 * `T3FLARE_FIXTURE_REPO`, and no `bump` environment).
 */
export const buildCiPlan = (input: CiPlanInput): CiPlanResult => {
  const settings = requiredSettings(input.env, CI_REQUIRED_SETTINGS);
  if (!settings.ok) return { ok: false, error: settings.error };

  const prodDomainResult = optionalSetting(input.env, "T3FLARE_DOMAIN");
  if (!prodDomainResult.ok) return { ok: false, error: prodDomainResult.error };

  const updateRepoResult = optionalSetting(input.env, "T3FLARE_UPDATE_REPO");
  if (!updateRepoResult.ok) return { ok: false, error: updateRepoResult.error };

  const prodDomain = prodDomainResult.value;
  if (prodDomain !== undefined && (input.zoneId === undefined || input.zoneId === "")) {
    return {
      ok: false,
      error: `t3flare: Cloudflare zone ID could not be resolved for T3FLARE_DOMAIN (${prodDomain}).`,
    };
  }

  const [owner = "", repository = ""] = settings.value.GITHUB_REPOSITORY.split("/");
  const autoBump = input.autoBump ?? isTruthyFlag(input.env[AUTO_BUMP_ENV_VAR]);
  const updateRepo = updateRepoResult.value ?? (autoBump ? settings.value.GITHUB_REPOSITORY : undefined);
  const rawSuppliedToken = (input.env[CI_PROD_TOKEN_ENV_VAR] ?? input.env[CI_TOKEN_ENV_VAR])?.trim();
  const suppliedCiToken = rawSuppliedToken === "" ? undefined : rawSuppliedToken;

  return {
    ok: true,
    plan: {
      repo: { owner, repository },
      repoVariables: {
        T3FLARE_ACCESS_TEAM_DOMAIN: settings.value.T3FLARE_ACCESS_TEAM_DOMAIN,
        T3FLARE_WORKERS_DEV_SUBDOMAIN: settings.value.T3FLARE_WORKERS_DEV_SUBDOMAIN,
        T3FLARE_T3_TRACK: settings.value.T3FLARE_T3_TRACK,
      },
      ownerEmail: settings.value.T3FLARE_OWNER_EMAIL,
      prodDomain,
      updateRepo,
      autoBump,
      suppliedCiToken,
      prodTokenPolicies: buildProdTokenPolicies(input.accountId, prodDomain === undefined ? undefined : input.zoneId),
      environments: ["prod"],
    },
  };
};

const errorText = (value: unknown): string => {
  if (value instanceof Error) return value.message;
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
};

/** Whether an error or command output indicates Cloudflare rejected `AccountApiToken` creation on restricted creds. */
export const isTokenMintPermissionError = (errorOrOutput: unknown): boolean => {
  const text = errorText(errorOrOutput);
  const mentionsTokenCreate = /AccountApiToken|t3flare-ci-prod|\/accounts\/[^/]+\/tokens|API Tokens/i.test(text);
  const mentionsAuthOrPermission = /401|403|10000|Authentication error|Unauthorized|Forbidden|permission/i.test(text);
  return mentionsTokenCreate && mentionsAuthOrPermission;
};

/** Actionable 1-step fallback instructions when Cloudflare rejects `AccountApiToken` creation. */
export const formatTokenMintFallbackMessage = (options?: {
  readonly prodDomain?: string | undefined;
  readonly cause?: unknown;
}): string => {
  const accountPerms = [
    "Workers Scripts: Edit",
    "Workers Containers: Edit",
    "Secrets Store: Edit",
    "Account Settings: Read",
    "Access: Apps and Policies: Edit",
    "Access: Service Tokens: Edit",
  ];
  const zonePerms =
    options?.prodDomain !== undefined
      ? ["Zone: Read", "Workers Routes: Edit", "Zone WAF: Edit (for the custom domain's zone)"]
      : [];

  const lines = [
    "Cloudflare rejected creating the `t3flare-ci-prod` account API token with your current credentials.",
    "This happens when your Cloudflare login is not a Super Administrator or uses a scoped API token without `Account API Tokens: Edit`.",
    "",
    "1-step fallback: create a Cloudflare Account API Token in the dashboard with:",
    `  Account permissions: ${accountPerms.join(", ")}`,
    ...(zonePerms.length > 0 ? [`  Zone permissions (${options?.prodDomain}): ${zonePerms.join(", ")}`] : []),
    "",
    `Then re-run CI setup with ${CI_TOKEN_ENV_VAR} set:`,
    `  ${CI_TOKEN_ENV_VAR}=<your-token> pnpm --filter @t3flare/infra run ci:setup`,
  ];

  if (options?.cause !== undefined) {
    const detail = errorText(options.cause).trim();
    if (detail !== "") lines.push("", `Original error: ${detail}`);
  }

  return lines.join("\n");
};
