// @effect-diagnostics globalConsole:off
// `node scripts/cli-compatibility.ts <cli> <version>`: checks a candidate CLI pin against `t3code`'s compatibility
// manifest (`model-manifest.json`). Used by `scripts/cli-bump.ts` right after pinning to fail fast on incompatible
// releases before running `pnpm run check` or deploying the `bump` stage.
import { isUpdatableCli, UPDATABLE_CLIS } from "../src/updates/pins.ts";
import { checkCliCompatibility } from "./lib/cliCompatibility.ts";

const [cli, version] = process.argv.slice(2);
if (!isUpdatableCli(cli) || version === undefined || version.trim() === "") {
  console.error(`usage: node scripts/cli-compatibility.ts ${UPDATABLE_CLIS.join("|")} <version>`);
  process.exit(2);
}

const result = checkCliCompatibility(cli, version);
console.log(JSON.stringify(result));
if (!result.ok) {
  const recommendation = result.recommendedVersion ?? result.recommendedRange;
  console.error(
    `${cli} ${version} is ${result.status} in t3code's compatibility manifest${recommendation ? ` (recommended: ${recommendation})` : ""}${result.message ? `: ${result.message}` : ""}`,
  );
  process.exit(1);
}
