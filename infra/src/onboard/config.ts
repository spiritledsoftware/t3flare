// @effect-diagnostics nodeBuiltinImport:off -- local CLI onboarding config writer, not a Worker.
import { parseArgs } from "node:util";
import {
  EVERY_DEPLOY_SETTINGS,
  optionalSetting,
  requiredSettings,
} from "../../../apps/environment/scripts/lib/deploymentSettings.ts";
import { probeCloudflareAccount, resolveCloudflareAccess } from "./auth.ts";
import {
  DEFAULT_DEV_ENV_PATH,
  type OnboardIO,
  promptLine,
  readDevEnvFile,
  REPO_ROOT,
  spawnCapture,
  updateDevEnvFile,
} from "./shared.ts";

export interface OnboardConfigValues {
  readonly T3FLARE_WORKERS_DEV_SUBDOMAIN: string;
  readonly T3FLARE_ACCESS_TEAM_DOMAIN: string;
  readonly T3FLARE_OWNER_EMAIL: string;
  readonly T3FLARE_T3_TRACK: string;
  readonly T3FLARE_DOMAIN?: string | undefined;
}

export interface ConfigResult {
  readonly ok: boolean;
  readonly devEnvPath: string;
  /** Non-secret Deployment config written to dev.env (never includes private keys or API keys). */
  readonly config: OnboardConfigValues;
}

export interface MergeDevEnvConfigInput {
  readonly existing: Readonly<Record<string, string>>;
  readonly discovered?: {
    readonly workersDevSubdomain?: string | undefined;
    readonly accessTeamDomain?: string | undefined;
    readonly ownerEmail?: string | undefined;
  };
  readonly overrides?: {
    readonly workersDevSubdomain?: string | undefined;
    readonly accessTeamDomain?: string | undefined;
    readonly ownerEmail?: string | undefined;
    readonly track?: string | undefined;
    readonly domain?: string | undefined;
    readonly clearDomain?: boolean | undefined;
  };
}

/**
 * Pure config resolution & validation for `~/.config/t3flare/dev.env`.
 * Combines explicit overrides > existing `dev.env` > auto-discovered values, defaults `T3FLARE_T3_TRACK` to
 * `stable`, leaves `T3FLARE_DOMAIN` unset by default (`workers.dev`), and never echoes secret keys.
 */
export const resolveOnboardConfig = (
  input: MergeDevEnvConfigInput,
): { readonly ok: true; readonly config: OnboardConfigValues } | { readonly ok: false; readonly error: string } => {
  const pick = (...candidates: ReadonlyArray<string | undefined>): string | undefined => {
    for (const candidate of candidates) {
      const trimmed = candidate?.trim();
      if (trimmed) return trimmed;
    }
    return undefined;
  };

  const workersDevSubdomain = pick(
    input.overrides?.workersDevSubdomain,
    input.existing.T3FLARE_WORKERS_DEV_SUBDOMAIN,
    input.discovered?.workersDevSubdomain,
  );
  const accessTeamDomain = pick(
    input.overrides?.accessTeamDomain,
    input.existing.T3FLARE_ACCESS_TEAM_DOMAIN,
    input.discovered?.accessTeamDomain,
  );
  const ownerEmail = pick(
    input.overrides?.ownerEmail,
    input.existing.T3FLARE_OWNER_EMAIL,
    input.discovered?.ownerEmail,
  );
  const track = pick(input.overrides?.track, input.existing.T3FLARE_T3_TRACK, "stable");
  const domain = input.overrides?.clearDomain
    ? undefined
    : pick(input.overrides?.domain, input.existing.T3FLARE_DOMAIN);

  const envMap: Record<string, string | undefined> = {
    T3FLARE_WORKERS_DEV_SUBDOMAIN: workersDevSubdomain,
    T3FLARE_ACCESS_TEAM_DOMAIN: accessTeamDomain,
    T3FLARE_OWNER_EMAIL: ownerEmail,
    T3FLARE_T3_TRACK: track,
    ...(domain === undefined ? {} : { T3FLARE_DOMAIN: domain }),
  };

  const validated = requiredSettings(envMap, EVERY_DEPLOY_SETTINGS);
  if (!validated.ok) return { ok: false, error: validated.error };

  const domainCheck = optionalSetting(envMap, "T3FLARE_DOMAIN");
  if (!domainCheck.ok) return { ok: false, error: domainCheck.error };

  return {
    ok: true,
    config: {
      T3FLARE_WORKERS_DEV_SUBDOMAIN: validated.value.T3FLARE_WORKERS_DEV_SUBDOMAIN,
      T3FLARE_ACCESS_TEAM_DOMAIN: validated.value.T3FLARE_ACCESS_TEAM_DOMAIN,
      T3FLARE_OWNER_EMAIL: validated.value.T3FLARE_OWNER_EMAIL,
      T3FLARE_T3_TRACK: validated.value.T3FLARE_T3_TRACK,
      ...(domainCheck.value === undefined ? {} : { T3FLARE_DOMAIN: domainCheck.value }),
    },
  };
};

/** Writes validated non-secret config into `dev.env` (`0600`) without clobbering unrelated keys or leaking secrets. */
export const writeOnboardConfig = async (options: {
  readonly devEnvPath?: string | undefined;
  readonly config: OnboardConfigValues;
  readonly clearDomain?: boolean | undefined;
}): Promise<ConfigResult> => {
  const set: Record<string, string> = {
    T3FLARE_WORKERS_DEV_SUBDOMAIN: options.config.T3FLARE_WORKERS_DEV_SUBDOMAIN,
    T3FLARE_ACCESS_TEAM_DOMAIN: options.config.T3FLARE_ACCESS_TEAM_DOMAIN,
    T3FLARE_OWNER_EMAIL: options.config.T3FLARE_OWNER_EMAIL,
    T3FLARE_T3_TRACK: options.config.T3FLARE_T3_TRACK,
    ...(options.config.T3FLARE_DOMAIN !== undefined ? { T3FLARE_DOMAIN: options.config.T3FLARE_DOMAIN } : {}),
  };
  const unset = options.clearDomain && options.config.T3FLARE_DOMAIN === undefined ? ["T3FLARE_DOMAIN"] : [];
  const devEnvPath = await updateDevEnvFile({
    devEnvPath: options.devEnvPath,
    set,
    unset,
  });
  return { ok: true, devEnvPath, config: options.config };
};

const suggestEmailFromLocalTools = async (): Promise<string | undefined> => {
  const ghEmail = await spawnCapture("gh", ["api", "user", "--jq", ".email // empty"], { cwd: REPO_ROOT });
  if (ghEmail.status === 0 && ghEmail.stdout.trim().includes("@")) {
    return ghEmail.stdout.trim();
  }
  const ghEmails = await spawnCapture(
    "gh",
    ["api", "user/emails", "--jq", "map(select(.primary == true)) | .[0].email // empty"],
    { cwd: REPO_ROOT },
  );
  if (ghEmails.status === 0 && ghEmails.stdout.trim().includes("@")) {
    return ghEmails.stdout.trim();
  }
  const gitEmail = await spawnCapture("git", ["config", "user.email"], { cwd: REPO_ROOT });
  if (gitEmail.status === 0 && gitEmail.stdout.trim().includes("@")) {
    return gitEmail.stdout.trim();
  }
  return undefined;
};

export interface RunConfigOptions {
  readonly devEnvPath?: string | undefined;
  readonly profile?: string | undefined;
  readonly workersDevSubdomain?: string | undefined;
  readonly accessTeamDomain?: string | undefined;
  readonly ownerEmail?: string | undefined;
  readonly track?: string | undefined;
  readonly domain?: string | undefined;
  readonly clearDomain?: boolean | undefined;
  readonly discovered?: {
    readonly workersDevSubdomain?: string | undefined;
    readonly accessTeamDomain?: string | undefined;
    readonly ownerEmail?: string | undefined;
  };
}

export const runConfig = async (io: OnboardIO, options: RunConfigOptions = {}): Promise<ConfigResult> => {
  const devEnvPath = options.devEnvPath ?? DEFAULT_DEV_ENV_PATH;
  const { values: existing } = await readDevEnvFile(devEnvPath);

  let workersDevSubdomain = options.discovered?.workersDevSubdomain;
  let accessTeamDomain = options.discovered?.accessTeamDomain;
  let ownerEmail = options.discovered?.ownerEmail;

  // Auto-discover missing values from Cloudflare if authenticated.
  if (
    (!options.workersDevSubdomain && !existing.T3FLARE_WORKERS_DEV_SUBDOMAIN && !workersDevSubdomain) ||
    (!options.accessTeamDomain && !existing.T3FLARE_ACCESS_TEAM_DOMAIN && !accessTeamDomain) ||
    (!options.ownerEmail && !existing.T3FLARE_OWNER_EMAIL && !ownerEmail)
  ) {
    const cf = await resolveCloudflareAccess({ profile: options.profile }).catch(() => undefined);
    if (cf) {
      const probes = await probeCloudflareAccount({
        token: cf.token,
        accountId: cf.accountId,
        io,
        wait: false,
        openBrowser: false,
      }).catch(() => undefined);
      if (probes) {
        if (!workersDevSubdomain && probes.workersDev.status === "ready") {
          workersDevSubdomain = probes.workersDev.subdomain;
        }
        if (!accessTeamDomain && probes.access.status === "ready") {
          accessTeamDomain = probes.access.teamDomain;
        }
        if (!ownerEmail && probes.userEmail) {
          ownerEmail = probes.userEmail;
        }
      }
    }
  }

  if (!options.ownerEmail && !existing.T3FLARE_OWNER_EMAIL && !ownerEmail) {
    ownerEmail = await suggestEmailFromLocalTools();
  }

  let finalSubdomain = options.workersDevSubdomain ?? existing.T3FLARE_WORKERS_DEV_SUBDOMAIN ?? workersDevSubdomain;
  let finalTeamDomain = options.accessTeamDomain ?? existing.T3FLARE_ACCESS_TEAM_DOMAIN ?? accessTeamDomain;
  let finalEmail = options.ownerEmail ?? existing.T3FLARE_OWNER_EMAIL ?? ownerEmail;
  let finalTrack = options.track ?? existing.T3FLARE_T3_TRACK ?? "stable";
  let finalDomain = options.clearDomain ? undefined : (options.domain ?? existing.T3FLARE_DOMAIN);

  if (io.isInteractive) {
    finalSubdomain = await promptLine("Cloudflare workers.dev subdomain (without .workers.dev)", finalSubdomain);
    finalTeamDomain = await promptLine("Cloudflare Access team domain (<team>.cloudflareaccess.com)", finalTeamDomain);
    finalEmail = await promptLine("Owner email (for Cloudflare Access)", finalEmail);
    finalTrack = await promptLine("t3 track (stable or nightly)", finalTrack || "stable");
    if (!options.clearDomain) {
      const domainInput = await promptLine(
        "Optional custom domain for prod (leave blank for workers.dev)",
        finalDomain ?? "",
      );
      finalDomain = domainInput === "" ? undefined : domainInput;
    }
  }

  const resolved = resolveOnboardConfig({
    existing,
    discovered: { workersDevSubdomain, accessTeamDomain, ownerEmail },
    overrides: {
      workersDevSubdomain: finalSubdomain,
      accessTeamDomain: finalTeamDomain,
      ownerEmail: finalEmail,
      track: finalTrack,
      domain: finalDomain,
      clearDomain: options.clearDomain || finalDomain === undefined,
    },
  });

  if (!resolved.ok) {
    throw new Error(resolved.error);
  }

  const written = await writeOnboardConfig({
    devEnvPath,
    config: resolved.config,
    clearDomain: options.clearDomain,
  });

  if (!io.json) {
    io.info(`[ok] Wrote Deployment settings to ${written.devEnvPath} (mode 0600):`);
    io.info(`     T3FLARE_WORKERS_DEV_SUBDOMAIN=${written.config.T3FLARE_WORKERS_DEV_SUBDOMAIN}`);
    io.info(`     T3FLARE_ACCESS_TEAM_DOMAIN=${written.config.T3FLARE_ACCESS_TEAM_DOMAIN}`);
    io.info(`     T3FLARE_OWNER_EMAIL=${written.config.T3FLARE_OWNER_EMAIL}`);
    io.info(`     T3FLARE_T3_TRACK=${written.config.T3FLARE_T3_TRACK}`);
    if (written.config.T3FLARE_DOMAIN) {
      io.info(`     T3FLARE_DOMAIN=${written.config.T3FLARE_DOMAIN}`);
    } else {
      io.info("     T3FLARE_DOMAIN=(unset — prod deploys on workers.dev)");
    }
  }

  return written;
};

export const runConfigCommand = async (args: ReadonlyArray<string>, io: OnboardIO): Promise<number> => {
  const { values } = parseArgs({
    args: [...args],
    options: {
      "workers-dev-subdomain": { type: "string" },
      "access-team-domain": { type: "string" },
      "owner-email": { type: "string" },
      track: { type: "string" },
      domain: { type: "string" },
      "no-domain": { type: "boolean", default: false },
      profile: { type: "string" },
      "dev-env": { type: "string" },
    },
  });

  const result = await runConfig(io, {
    devEnvPath: values["dev-env"],
    profile: values.profile,
    workersDevSubdomain: values["workers-dev-subdomain"],
    accessTeamDomain: values["access-team-domain"],
    ownerEmail: values["owner-email"],
    track: values.track,
    domain: values.domain,
    clearDomain: values["no-domain"],
  });

  if (io.json) io.writeJson(result);
  return result.ok ? 0 : 1;
};
