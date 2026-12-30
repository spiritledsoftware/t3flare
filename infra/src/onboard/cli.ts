// Pure CLI argument parser and help text for `pnpm onboard`.

export const ONBOARD_SUBCOMMANDS = [
  "preflight",
  "auth",
  "config",
  "github-app",
  "deploy",
  "pair",
  "endpoint",
  "personalize",
  "domain",
  "ci",
  "sync",
] as const;

export type OnboardSubcommand = (typeof ONBOARD_SUBCOMMANDS)[number];

export interface ParsedOnboardCli {
  readonly command: OnboardSubcommand | "wizard";
  readonly help: boolean;
  readonly json: boolean;
  readonly nonInteractive: boolean;
  /** Remaining arguments passed to the selected subcommand (global flags stripped). */
  readonly args: ReadonlyArray<string>;
}

export type ParseOnboardResult =
  | { readonly ok: true; readonly parsed: ParsedOnboardCli }
  | { readonly ok: false; readonly error: string };

const SUBCOMMAND_SET = new Set<string>(ONBOARD_SUBCOMMANDS);

/** Flags that take a following argument value so we don't misclassify their value as a subcommand or global flag. */
const VALUE_FLAGS = new Set([
  "--profile",
  "--token-file",
  "--account-id",
  "--subdomain",
  "--workers-dev-subdomain",
  "--access-team-domain",
  "--owner-email",
  "--track",
  "--domain",
  "--dev-env",
  "--name",
  "--label",
  "--access",
  "--scopes",
  "--preset",
  "--id",
  "--base-url",
  "--api",
  "--api-key-file",
  "--models",
  "--match",
  "--header",
  "--global-mise",
  "--global-mise-file",
  "--image-setup",
  "--image-setup-file",
  "--extension",
  "--skill",
  "--host",
  "--repo",
]);

/**
 * Parses `pnpm onboard` CLI arguments.
 * Supports bare wizard mode (`pnpm onboard`) and every modular subcommand, allowing `--json`,
 * `--non-interactive` (`--yes`), and `--help` (`-h`) before or after the subcommand name.
 */
export const parseOnboardArgs = (rawArgv: ReadonlyArray<string>): ParseOnboardResult => {
  // pnpm forwards a leading `--` when users run `pnpm onboard -- <args>`.
  const argv = rawArgv[0] === "--" ? rawArgv.slice(1) : [...rawArgv];

  let command: OnboardSubcommand | "wizard" = "wizard";
  let commandFound = false;
  let help = false;
  let json = false;
  let nonInteractive = false;
  const rest: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;

    if (token === "--") {
      rest.push(...argv.slice(i + 1));
      break;
    }

    if (token === "--help" || token === "-h") {
      help = true;
      continue;
    }
    if (token === "--json") {
      json = true;
      continue;
    }
    if (token === "--non-interactive" || token === "--yes" || token === "-y") {
      nonInteractive = true;
      continue;
    }

    // Preserve option + value pairs intact when scanning before/after the subcommand.
    if (token.startsWith("-")) {
      rest.push(token);
      if (VALUE_FLAGS.has(token) && i + 1 < argv.length) {
        i++;
        rest.push(argv[i]!);
      }
      continue;
    }

    if (!commandFound) {
      if (SUBCOMMAND_SET.has(token)) {
        command = token as OnboardSubcommand;
        commandFound = true;
        continue;
      }
      return {
        ok: false,
        error: `Unknown subcommand "${token}". Run \`pnpm onboard --help\` to see available commands.`,
      };
    }

    rest.push(token);
  }

  return {
    ok: true,
    parsed: {
      command,
      help,
      json,
      nonInteractive,
      args: rest,
    },
  };
};

export const formatMainHelp = (): string =>
  [
    "Usage: pnpm onboard [subcommand] [options]",
    "",
    "Run with no subcommand for the interactive end-to-end onboarding wizard (Phase A -> Phase B).",
    "",
    "Subcommands:",
    "  preflight     Check git, gh, Node 26, pnpm 12, Docker, clean main, t3code submodule & tags",
    "  auth          Authenticate Cloudflare (OAuth device flow or --token-file) and probe account readiness",
    "  config        Auto-discover and write ~/.config/t3flare/dev.env (0600)",
    "  github-app    Register & install the Deployment's GitHub App (idempotent)",
    "  deploy        Deploy prod via @t3flare/environment (and pair on fresh local deploy)",
    "  pair          Mint a one-time pairing URL (refused in CI)",
    "  endpoint      Seed an API-key Model endpoint directly into live prod",
    "  personalize   Apply Environment/Extensions/Skills settings, rebuild Base, and print MCP snippets",
    "  domain        Attach a custom domain (`domain <host>`) or downgrade to workers.dev (`domain --remove`)",
    "  ci            Configure GitHub Actions CI for your fork (refuses canonical repo by default)",
    "  sync          Sync local main from spiritledsoftware/t3flare main and push to origin",
    "",
    "Global options:",
    "  --non-interactive, --yes  Never prompt for interactive input",
    "  --json                    Emit only valid JSON on stdout (human logs go to stderr)",
    "  -h, --help                Show help for pnpm onboard or a subcommand",
  ].join("\n");

export const formatSubcommandHelp = (command: OnboardSubcommand): string => {
  switch (command) {
    case "preflight":
      return [
        "Usage: pnpm onboard preflight [--check-only] [--json]",
        "",
        "Checks local prerequisites (git, gh auth, Node 26, pnpm 12, Docker, clean main, t3code submodule + tags,",
        "and nested t3code/node_modules guard). Fetches missing t3code tags automatically unless --check-only is set.",
      ].join("\n");
    case "auth":
      return [
        "Usage: pnpm onboard auth [options]",
        "",
        "Options:",
        "  --profile <name>      Alchemy profile name (default: $ALCHEMY_PROFILE or default)",
        "  --token-file <path>   Store a Cloudflare API token read from file via --method stored",
        "  --account-id <id>     Select a specific Cloudflare account ID",
        "  --subdomain <name>    Register this workers.dev subdomain if none is registered yet",
        "  --force               Re-authenticate even if the profile already has valid credentials",
        "  --skip-probes         Skip Containers/Paid, Zero Trust Access, and workers.dev probes",
        "  --no-wait             Do not poll waiting for Paid upgrade or Zero Trust activation",
        "  --no-browser          Do not automatically open browser URLs",
        "  --non-interactive     Disable prompts",
        "  --json                Emit JSON on stdout",
      ].join("\n");
    case "config":
      return [
        "Usage: pnpm onboard config [options]",
        "",
        "Options:",
        "  --workers-dev-subdomain <label>  Set T3FLARE_WORKERS_DEV_SUBDOMAIN",
        "  --access-team-domain <domain>    Set T3FLARE_ACCESS_TEAM_DOMAIN (<team>.cloudflareaccess.com)",
        "  --owner-email <email>            Set T3FLARE_OWNER_EMAIL",
        "  --track <stable|nightly>         Set T3FLARE_T3_TRACK (default: stable)",
        "  --domain <hostname>              Set optional T3FLARE_DOMAIN for prod",
        "  --no-domain                      Clear T3FLARE_DOMAIN (use workers.dev)",
        "  --profile <name>                 Alchemy profile used for Cloudflare auto-discovery",
        "  --non-interactive                Use discovered/provided values without prompting",
        "  --json                           Emit JSON on stdout",
      ].join("\n");
    case "github-app":
      return [
        "Usage: pnpm onboard github-app [--name <app-name>] [--force] [--non-interactive] [--json]",
        "",
        "Short-circuits if valid GitHub App credentials + an active installation already exist.",
      ].join("\n");
    case "deploy":
      return [
        "Usage: pnpm onboard deploy [--profile <name>] [--allow-host-change] [--web] [--no-pair] [--non-interactive] [--json]",
        "",
        "Deploys prod (`pnpm --filter @t3flare/environment run deploy prod`). On a fresh local interactive",
        "deploy (never in CI), offers/mints a one-time pairing link automatically.",
      ].join("\n");
    case "pair":
      return [
        "Usage: pnpm onboard pair [--label <name>] [--peer-link] [--access <level>] [--scopes <a,b>] [--no-browser] [--json]",
        "",
        "Strictly refused when CI is set. Mints a one-time pairing credential via POST /_t3flare/pairing-token.",
      ].join("\n");
    case "endpoint":
      return [
        "Usage: pnpm onboard endpoint --preset <anthropic|openai|google|openrouter|custom> [options]",
        "",
        "Options:",
        "  --preset <name>        anthropic | openai | google | openrouter | custom",
        "  --api-key-file <path>  Read & trim API key from file (never echoed; never written to dev.env)",
        "  --id <slug>            Override endpoint ID (required for custom)",
        "  --label <text>         Override endpoint display label",
        "  --api <kind>           Override API protocol (anthropic-messages, openai-responses, etc.)",
        "  --base-url <url>       Override endpoint base URL (required for custom)",
        "  --models <a,b,...>     Explicit comma-separated model IDs (skip auto-discovery)",
        "  --match <regex>        Filter discovered models by regular expression",
        "  --all-models           Keep every discovered model without trimming large catalogs",
        "  --overwrite            Overwrite an existing endpoint with the same ID",
        "  --non-interactive      Fail instead of prompting for missing values",
        "  --json                 Emit JSON on stdout",
      ].join("\n");
    case "personalize":
      return [
        "Usage: pnpm onboard personalize [options]",
        "",
        "Options:",
        "  --global-mise <toml>        Set globalMiseConfig inline",
        "  --global-mise-file <path>   Read globalMiseConfig from a file",
        "  --image-setup <script>      Set imageSetup inline",
        "  --image-setup-file <path>   Read imageSetup from a file",
        "  --extension <id=on|off>     Enable or disable a harness extension (repeatable)",
        "  --skill <source>            Install Environment skills from a GitHub source (repeatable)",
        "  --rebuild                   Trigger a Base snapshot rebuild",
        "  --no-rebuild                Do not automatically trigger a Base rebuild after env changes",
        "  --snippets-only             Print t3flare-settings MCP snippets without modifying prod",
        "  --host <hostname>           Host override for --snippets-only",
        "  --json                      Emit JSON on stdout",
      ].join("\n");
    case "domain":
      return [
        "Usage: pnpm onboard domain <hostname> [--no-pair] [--non-interactive] [--json]",
        "       pnpm onboard domain --remove [--no-pair] [--non-interactive] [--json]",
        "",
        "Validates Cloudflare zone ownership, updates T3FLARE_DOMAIN in dev.env (0600), deploys prod,",
        "re-runs CI setup if CI is configured, mints a fresh pairing link, and prints the new MCP URL.",
      ].join("\n");
    case "ci":
      return [
        "Usage: pnpm onboard ci [options]",
        "",
        "Options:",
        "  --repo <owner/name>    Override GITHUB_REPOSITORY (defaults to origin remote)",
        "  --allow-canonical      Explicitly allow running CI setup against spiritledsoftware/t3flare",
        "  --auto-bump            Opt in to T3FLARE_UPDATE_REPO / bump.yml + land.yml track",
        "  --token-file <path>    Read fallback Cloudflare CI API token from file",
        "  --profile <name>       Alchemy profile name (default: $ALCHEMY_PROFILE or default)",
        "  --skip-actions-enable  Do not call PUT /repos/{owner}/{repo}/actions/permissions",
        "  --skip-pr-permissions  Do not run allow-actions-prs.ts",
        "  --non-interactive      Disable prompts",
        "  --json                 Emit JSON on stdout",
      ].join("\n");
    case "sync":
      return [
        "Usage: pnpm onboard sync [--merge] [--no-push] [--deploy] [--non-interactive] [--json]",
        "",
        "Fetches spiritledsoftware/t3flare main (without mutating origin), fast-forwards (or merges with --merge)",
        "local main, pushes to origin/main, and advises/offers local deploy if CI is not configured.",
      ].join("\n");
  }
};
