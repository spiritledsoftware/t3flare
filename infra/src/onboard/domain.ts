// @effect-diagnostics nodeBuiltinImport:off -- local CLI Day-2 custom domain upgrade/downgrade helper, not a Worker.
import { parseArgs } from "node:util";
import { optionalSetting } from "../../../apps/environment/scripts/lib/deploymentSettings.ts";
import { resolveZoneIdForHostname } from "../ci.ts";
import { resolveCloudflareAccess } from "./auth.ts";
import { detectCiRepository, isCiConfiguredForRepo, runCi } from "./ci.ts";
import { runDeploy } from "./deploy.ts";
import { type PairResult, runPair } from "./pair.ts";
import { printMcpSnippets } from "./personalize.ts";
import {
  buildMcpSnippets,
  CANONICAL_REPO,
  DEFAULT_DEV_ENV_PATH,
  isCiEnvironment,
  type McpSnippets,
  type OnboardIO,
  REPO_ROOT,
  updateDevEnvFile,
} from "./shared.ts";

export interface DomainResult {
  readonly ok: true;
  readonly action: "set" | "remove";
  readonly domain: string | null;
  readonly zone?: { readonly id: string; readonly name: string } | undefined;
  readonly host: string;
  readonly ciUpdated: boolean;
  readonly paired?: PairResult | undefined;
  readonly mcp: McpSnippets;
}

export interface RunDomainOptions {
  readonly hostname?: string | undefined;
  readonly remove?: boolean | undefined;
  readonly profile?: string | undefined;
  readonly noPair?: boolean | undefined;
  readonly allowCanonical?: boolean | undefined;
  readonly devEnvPath?: string | undefined;
  readonly repoRoot?: string | undefined;
}

export const runDomain = async (io: OnboardIO, options: RunDomainOptions): Promise<DomainResult> => {
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const devEnvPath = options.devEnvPath ?? DEFAULT_DEV_ENV_PATH;

  if (options.remove && options.hostname) {
    throw new Error("Pass either a <hostname> or --remove, not both.");
  }
  if (!options.remove && !options.hostname) {
    throw new Error("Usage: pnpm onboard domain <hostname>  OR  pnpm onboard domain --remove");
  }

  let zone: { readonly id: string; readonly name: string } | undefined;
  let newDomain: string | null = null;

  if (!options.remove) {
    const hostname = options.hostname!.trim().toLowerCase().replace(/\.$/, "");
    const valid = optionalSetting({ T3FLARE_DOMAIN: hostname }, "T3FLARE_DOMAIN");
    if (!valid.ok || !valid.value) {
      throw new Error(valid.ok ? "Hostname must not be empty." : valid.error);
    }

    const cf = await resolveCloudflareAccess({ profile: options.profile });
    if (!cf) {
      throw new Error("No valid Cloudflare credentials found. Run `pnpm onboard auth` first.");
    }

    zone = await resolveZoneIdForHostname({
      accountId: cf.accountId,
      hostname: valid.value,
      token: cf.token,
    });
    io.warn(`[ok] Verified Cloudflare zone "${zone.name}" (${zone.id}) owns ${valid.value}.`);
    newDomain = valid.value;
  }

  const domainEnvOverride = { T3FLARE_DOMAIN: newDomain ?? "" };
  const deployed = await runDeploy(io, {
    allowHostChange: true,
    noPair: true,
    profile: options.profile,
    repoRoot,
    env: domainEnvOverride,
  });

  // Persist T3FLARE_DOMAIN to dev.env only after prod deploy succeeds so a failed deploy never drifts dev.env.
  if (options.remove) {
    await updateDevEnvFile({ devEnvPath, unset: ["T3FLARE_DOMAIN"] });
    io.warn(`[ok] Removed T3FLARE_DOMAIN from ${devEnvPath}.`);
  } else if (newDomain) {
    await updateDevEnvFile({ devEnvPath, set: { T3FLARE_DOMAIN: newDomain } });
    io.warn(`[ok] Set T3FLARE_DOMAIN=${newDomain} in ${devEnvPath}.`);
  }

  const host = deployed.host ?? newDomain ?? "";
  if (!host) {
    throw new Error("prod deployed, but its resulting hostname could not be read from prod.access.json.");
  }

  // Automatically re-run CI setup if CI is already configured on this fork.
  let ciUpdated = false;
  const repo = await detectCiRepository({ repoRoot, devEnvPath }).catch(() => undefined);
  if (
    repo &&
    (options.allowCanonical || repo.toLowerCase() !== CANONICAL_REPO.toLowerCase()) &&
    (await isCiConfiguredForRepo(repo, repoRoot))
  ) {
    io.warn(`Detected existing CI setup on ${repo}; updating prod CI secrets/variables for the new host...`);
    await runCi(io, {
      repo,
      allowCanonical: options.allowCanonical,
      profile: options.profile,
      env: domainEnvOverride,
      devEnvPath,
      repoRoot,
    });
    ciUpdated = true;
  }

  // Mint a fresh pairing link for the new host (refused in CI).
  let paired: PairResult | undefined;
  if (!options.noPair && !isCiEnvironment()) {
    paired = await runPair(io, { repoRoot });
  }

  const mcp = buildMcpSnippets(host);
  if (!io.json) {
    io.info("");
    io.info(`[ok] prod is now served on https://${host}`);
    io.info(`     Update your t3flare-settings MCP server URL to: ${mcp.url}`);
  }
  printMcpSnippets(io, mcp);

  return {
    ok: true,
    action: options.remove ? "remove" : "set",
    domain: newDomain,
    ...(zone ? { zone } : {}),
    host,
    ciUpdated,
    ...(paired ? { paired } : {}),
    mcp,
  };
};

export const runDomainCommand = async (args: ReadonlyArray<string>, io: OnboardIO): Promise<number> => {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      remove: { type: "boolean", default: false },
      profile: { type: "string" },
      "no-pair": { type: "boolean", default: false },
      "allow-canonical": { type: "boolean", default: false },
      "dev-env": { type: "string" },
    },
  });

  if (positionals.length > 1) {
    throw new Error(`Unexpected extra arguments: ${positionals.slice(1).join(" ")}`);
  }

  const result = await runDomain(io, {
    hostname: positionals[0],
    remove: values.remove,
    profile: values.profile,
    noPair: values["no-pair"],
    allowCanonical: values["allow-canonical"],
    devEnvPath: values["dev-env"],
  });

  if (io.json) io.writeJson(result);
  return 0;
};
