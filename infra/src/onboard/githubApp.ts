// @effect-diagnostics nodeBuiltinImport:off -- local CLI wrapper for GitHub App onboarding, not a Worker.
import { parseArgs } from "node:util";
import { type GitHubAppSetupResult, runGitHubAppSetup } from "../github-app.ts";
import type { OnboardIO } from "./shared.ts";

export interface RunGitHubAppOptions {
  readonly name?: string | undefined;
  readonly force?: boolean | undefined;
  readonly noBrowser?: boolean | undefined;
  readonly devEnvPath?: string | undefined;
}

export const runGitHubApp = async (
  io: OnboardIO,
  options: RunGitHubAppOptions = {},
): Promise<GitHubAppSetupResult & { readonly ok: true }> => {
  const result = await runGitHubAppSetup({
    name: options.name,
    force: options.force,
    nonInteractive: io.nonInteractive,
    openBrowser: options.noBrowser ? false : io.isInteractive,
    devEnvPath: options.devEnvPath,
    log: (line) => {
      if (io.json) io.warn(line);
      else io.info(line);
    },
  });
  return { ok: true, ...result };
};

export const runGitHubAppCommand = async (args: ReadonlyArray<string>, io: OnboardIO): Promise<number> => {
  const { values } = parseArgs({
    args: [...args],
    options: {
      name: { type: "string" },
      force: { type: "boolean", default: false },
      "no-browser": { type: "boolean", default: false },
      "dev-env": { type: "string" },
    },
  });

  const result = await runGitHubApp(io, {
    name: values.name,
    force: values.force,
    noBrowser: values["no-browser"],
    devEnvPath: values["dev-env"],
  });

  if (io.json) io.writeJson(result);
  return 0;
};
