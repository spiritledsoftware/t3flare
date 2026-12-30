// @effect-diagnostics nodeBuiltinImport:off globalConsole:off -- local CLI entrypoint for `pnpm onboard`.
import { runAuthCommand } from "./src/onboard/auth.ts";
import { runCiCommand } from "./src/onboard/ci.ts";
import { formatMainHelp, formatSubcommandHelp, parseOnboardArgs } from "./src/onboard/cli.ts";
import { runConfigCommand } from "./src/onboard/config.ts";
import { runDeployCommand } from "./src/onboard/deploy.ts";
import { runDomainCommand } from "./src/onboard/domain.ts";
import { runEndpointCommand } from "./src/onboard/endpoint.ts";
import { runGitHubAppCommand } from "./src/onboard/githubApp.ts";
import { runPairCommand } from "./src/onboard/pair.ts";
import { runPersonalizeCommand } from "./src/onboard/personalize.ts";
import { runPreflightCommand } from "./src/onboard/preflight.ts";
import { createOnboardIO } from "./src/onboard/shared.ts";
import { runSyncCommand } from "./src/onboard/sync.ts";
import { runWizard } from "./src/onboard/wizard.ts";

const main = async (): Promise<number> => {
  const parsedResult = parseOnboardArgs(process.argv.slice(2));
  if (!parsedResult.ok) {
    console.error(`t3flare onboard: ${parsedResult.error}`);
    return 2;
  }

  const { command, help, json, nonInteractive, args } = parsedResult.parsed;
  const io = createOnboardIO({ json, nonInteractive });

  if (help) {
    const text = command === "wizard" ? formatMainHelp() : formatSubcommandHelp(command);
    if (json) {
      io.writeJson({ ok: true, command, help: text });
    } else {
      io.info(text);
    }
    return 0;
  }

  try {
    switch (command) {
      case "wizard":
        return await runWizard(io);
      case "preflight":
        return await runPreflightCommand(args, io);
      case "auth":
        return await runAuthCommand(args, io);
      case "config":
        return await runConfigCommand(args, io);
      case "github-app":
        return await runGitHubAppCommand(args, io);
      case "deploy":
        return await runDeployCommand(args, io);
      case "pair":
        return await runPairCommand(args, io);
      case "endpoint":
        return await runEndpointCommand(args, io);
      case "personalize":
        return await runPersonalizeCommand(args, io);
      case "domain":
        return await runDomainCommand(args, io);
      case "ci":
        return await runCiCommand(args, io);
      case "sync":
        return await runSyncCommand(args, io);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (json) {
      io.writeJson({ ok: false, command, error: message });
    }
    io.error(`t3flare onboard (${command}): ${message}`);
    return 1;
  }
};

process.exit(await main());
