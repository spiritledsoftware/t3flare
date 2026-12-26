// Pure compatibility gate for candidate CLI updates against `t3code`'s bundled `model-manifest.json` (SPI-1465,
// ADR-0054 #385). Zero Node-only imports so both workerd (`EnvironmentDO` in-place CLI updates) and plain Node
// (`scripts/cli-compatibility.ts` / `scripts/cli-bump.ts`) share one source of truth.
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import manifest from "t3/src/provider/model-manifest.json" with { type: "json" };
import { resolveProviderCompatibility } from "t3/src/provider/providerCompatibility.ts";

import type { UpdatableCli } from "./pins.ts";

const DRIVER_OF_CLI: Readonly<Record<UpdatableCli, ProviderDriverKind>> = {
  codex: ProviderDriverKind.make("codex"),
  pi: ProviderDriverKind.make("pi"),
  claude: ProviderDriverKind.make("claudeAgent"),
  opencode: ProviderDriverKind.make("opencode"),
  antigravity: ProviderDriverKind.make("antigravity"),
};

export interface CliCompatibilityResult {
  readonly ok: boolean;
  readonly cli: UpdatableCli;
  readonly driver: ProviderDriverKind;
  readonly version: string;
  readonly status: string;
  readonly message: string | null;
  readonly recommendedRange: string | null;
  readonly recommendedVersion: string | null;
}

/** Evaluates `version` for `cli` against `t3code`'s bundled `model-manifest.json` compatibility policies. */
export const checkCliCompatibility = (cli: UpdatableCli, version: string): CliCompatibilityResult => {
  const driver = DRIVER_OF_CLI[cli];
  // SAFETY: the JSON is t3's bundled ProviderCompatibilityPolicy array (model-manifest.json).
  const advisory = resolveProviderCompatibility(manifest.compatibility as never, driver, version);
  const status = advisory?.status ?? "unknown";
  return {
    ok: status === "supported",
    cli,
    driver,
    version,
    status,
    message: advisory?.message ?? null,
    recommendedRange: advisory?.recommendedRange ?? null,
    recommendedVersion: advisory?.recommendedVersion ?? null,
  };
};

/** Formats a failing `CliCompatibilityResult` into one actionable error line. */
export const formatCliCompatibilityFailure = (result: CliCompatibilityResult): string => {
  const recommendation = result.recommendedVersion ?? result.recommendedRange;
  return `${result.cli} ${result.version} is ${result.status} in t3code's compatibility manifest${recommendation ? ` (recommended: ${recommendation})` : ""}${result.message ? `: ${result.message}` : ""}`;
};
