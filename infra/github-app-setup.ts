/**
 * Registers t3flare's GitHub App (ADR-0013) through GitHub's manifest flow and writes its credentials to
 * `~/.config/t3flare/dev.env` (`0600`). Run from a workstation with `gh` signed in and a browser:
 *
 *   pnpm --filter @t3flare/infra run github-app:setup [--name <app-name>] [--force] [--non-interactive] [--json]
 *
 * 1. Short-circuits idempotently if valid credentials + an active installation already exist (use `--force` to
 *    register a new app anyway).
 * 2. Defaults the app name to `t3flare-<github-login>` (with a short collision suffix fallback if taken).
 * 3. Writes `T3FLARE_GITHUB_APP_ID` and `T3FLARE_GITHUB_APP_PRIVATE_KEY` only to `~/.config/t3flare/dev.env` (`0600`).
 * 4. Polls GitHub automatically every ~2s until any active personal or organization installation appears.
 */
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off -- a local CLI script, not a Worker.
import { parseArgs } from "node:util";
import { runGitHubAppSetup } from "./src/github-app.ts";

const rawArgs = process.argv.slice(2);
const argv = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;

const { values: args } = parseArgs({
  args: argv,
  options: {
    name: { type: "string" },
    force: { type: "boolean", default: false },
    "non-interactive": { type: "boolean", default: false },
    json: { type: "boolean", default: false },
  },
});

const result = await runGitHubAppSetup({
  name: args.name,
  force: args.force,
  nonInteractive: args["non-interactive"],
  log: args.json ? (line) => console.error(line) : (line) => console.log(line),
});

if (args.json) {
  console.log(JSON.stringify(result, null, 2));
}
