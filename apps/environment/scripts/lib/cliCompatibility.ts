// Checks a candidate CLI pin version against `t3code`'s compatibility manifest (`model-manifest.json`, SPI-1465) so
// `scripts/cli-bump.ts` fails early on an unsupported or broken release before running the full check or stage deploy.
import { ProviderDriverKind } from "@t3tools/contracts";
import manifest from "t3/src/provider/model-manifest.json" with { type: "json" };
import { resolveProviderCompatibility } from "t3/src/provider/providerCompatibility.ts";

import type { UpdatableCli } from "../../src/updates/pins.ts";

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
