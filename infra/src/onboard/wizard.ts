// @effect-diagnostics nodeBuiltinImport:off -- local CLI interactive end-to-end onboarding wizard, not a Worker.
import { runAuth } from "./auth.ts";
import { runCi } from "./ci.ts";
import { runConfig } from "./config.ts";
import { runDeploy } from "./deploy.ts";
import { runEndpoint } from "./endpoint.ts";
import { runGitHubApp } from "./githubApp.ts";
import { runPair } from "./pair.ts";
import { runPersonalize } from "./personalize.ts";
import { runPreflight } from "./preflight.ts";
import { isCiEnvironment, type OnboardIO, promptConfirm } from "./shared.ts";

/**
 * Resumable interactive wizard stepping through Phase A (preflight -> auth -> config -> github-app -> deploy -> pair)
 * and Phase B (optional model endpoint -> MCP personalization snippets -> optional GitHub Actions CI).
 */
export const runWizard = async (io: OnboardIO): Promise<number> => {
  io.warn("=== Phase A: Deploy & pair your t3flare prod environment ===");

  // 1. Preflight
  const preflight = await runPreflight(io);
  if (!preflight.ok) {
    const message = "Preflight checks failed. Resolve the [fail] items above and re-run `pnpm onboard`.";
    if (io.json) io.writeJson({ ok: false, step: "preflight", error: message, preflight });
    else io.error(message);
    return 1;
  }

  // 2. Cloudflare auth & account probes
  const auth = await runAuth(io);

  // 3. Deployment config (~/.config/t3flare/dev.env)
  const discovered = {
    workersDevSubdomain: auth.probes?.workersDev.status === "ready" ? auth.probes.workersDev.subdomain : undefined,
    accessTeamDomain: auth.probes?.access.status === "ready" ? auth.probes.access.teamDomain : undefined,
    ownerEmail: auth.probes?.userEmail,
  };
  const config = await runConfig(io, { discovered });

  // 4. GitHub App (idempotent)
  const githubApp = await runGitHubApp(io);

  // 5. Deploy prod
  const deploy = await runDeploy(io, { noPair: true });

  // 6. Pair first client (refused in CI)
  const pair = isCiEnvironment() ? undefined : await runPair(io);

  io.warn("");
  io.warn("=== Phase B: Personalize your cloud dev machine ===");

  // 7. Optional API-key Model endpoint
  let endpoint: Awaited<ReturnType<typeof runEndpoint>> | undefined;
  if (io.isInteractive && (await promptConfirm("Seed an API-key Model endpoint into prod now?", false))) {
    endpoint = await runEndpoint(io);
  }

  // 8. Print t3flare-settings MCP snippets
  const personalize = await runPersonalize(io, {
    snippetsOnly: true,
    host: deploy.host,
  });

  // 9. Optional Day-2 GitHub Actions CI setup
  let ci: Awaited<ReturnType<typeof runCi>> | undefined;
  if (
    io.isInteractive &&
    (await promptConfirm(
      "Configure GitHub Actions CI on your fork so pushes to main deploy prod automatically?",
      false,
    ))
  ) {
    ci = await runCi(io);
  }

  if (io.json) {
    io.writeJson({
      ok: true,
      preflight,
      auth,
      config,
      githubApp,
      deploy,
      ...(pair ? { pair } : {}),
      ...(endpoint ? { endpoint } : {}),
      personalize,
      ...(ci ? { ci } : {}),
    });
  } else {
    io.info("");
    io.info("[ok] Onboarding complete! Re-run any individual step anytime with `pnpm onboard <subcommand>`.");
  }

  return 0;
};
