# Deploying t3flare

Anyone can deploy t3flare to their own Cloudflare account. Terms used here:

- **Owner**: the person a Deployment belongs to. Access admits only them to its admin routes.
- **Deployment**: one Owner's t3flare: their Cloudflare account, their GitHub App and their Stages (`prod`, and
  throwaway test Stages).
- **Deployment settings**: the Owner's own values a Deployment is made with (listed below). The source holds none of
  them and has no defaults: a deploy without one stops and names it.
- **Canonical repository**: [spiritledsoftware/t3flare](https://github.com/spiritledsoftware/t3flare), where t3flare is
  developed.
- **Deployment repository**: the repository whose CI deploys an Owner's `prod`: a fork or copy of the Canonical
  repository, or the Canonical repository itself for its Maintainer.

The [README](../README.md#requirements) lists what a Deployment needs: a Cloudflare Workers Paid account with
Containers and Access, a GitHub App, and a way to reach models.

## Onboarding CLI (`pnpm onboard`)

For first-time setup or Day-2 maintenance, use `pnpm onboard` (interactive wizard) or its composable, idempotent
subcommands (each supports `--non-interactive` and `--json`). Coding agents follow
[`docs/onboarding-agent.md`](onboarding-agent.md).

| Command                                | What it does                                                                                                        |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `pnpm onboard`                         | Resumable interactive wizard through preflight, auth, config, GitHub App, deploy, pair, model endpoint, and CI.     |
| `pnpm onboard preflight`               | Checks `git`, `gh`, Node 26, pnpm 12, Docker, clean `main`, `t3code` submodule + tags, and nested `node_modules`.   |
| `pnpm onboard auth`                    | Signs into Alchemy's single `default` profile via Cloudflare OAuth device flow (or `--token-file`) and probes APIs. |
| `pnpm onboard config`                  | Auto-discovers and writes Deployment settings to `~/.config/t3flare/dev.env` (`0600`).                              |
| `pnpm onboard github-app`              | Registers and installs your GitHub App (`t3flare-<github-login>`), writing credentials only to `dev.env`.           |
| `pnpm onboard deploy`                  | Deploys `prod` (`workers.dev` by default, or `T3FLARE_DOMAIN` if configured).                                       |
| `pnpm onboard pair`                    | Mints a one-time pairing link (`POST /_t3flare/pairing-token`, full admin scopes) without touching bootstrap.       |
| `pnpm onboard endpoint`                | Adds an API-key Model endpoint directly to the live `prod` Environment DO (no key written to `dev.env` or CI).      |
| `pnpm onboard personalize`             | Applies Base tools/skills via `/_t3flare/settings/api/*` and prints `t3flare-settings` MCP snippets.                |
| `pnpm onboard domain <host\|--remove>` | Upgrades `prod` to a custom domain or downgrades back to `workers.dev` (`--allow-host-change`), re-syncing CI.      |
| `pnpm onboard ci [--auto-bump]`        | Enables Actions on your fork and syncs repo vars/secrets + `prod` env (`--auto-bump` opts into `bump.yml`/`land`).  |
| `pnpm onboard sync`                    | Syncs Canonical `spiritledsoftware/t3flare` `main` into your fork and pushes `origin/main` to trigger CI.           |

## Deployment settings

On a laptop, put them in `~/.config/t3flare/dev.env` (0600, outside the repository; [`dev.env.example`](../dev.env.example)
lists every key). `stage.ts` reads the keys it needs from that file, and a value already in the environment wins, so one
can be given on the command line (`T3FLARE_OWNER_EMAIL=you@example.com node scripts/stage.ts deploy mystage`). Don't
source `dev.env` into your shell. In CI they are the Deployment repository's variables and secrets, which `pnpm onboard ci`
(`ci:setup`) sets from `dev.env` (below).

| Name                            | Required                               | Laptop                                   | CI                          | Shape                         | What it does                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------- | -------------------------------------- | ---------------------------------------- | --------------------------- | ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `T3FLARE_ACCESS_TEAM_DOMAIN`    | every deploy                           | `dev.env`                                | repository variable         | `<team>.cloudflareaccess.com` | The Access team of the account. The Worker checks admin requests against its keys.                                                                                                                                                                                                                                                                                                                                         |
| `T3FLARE_OWNER_EMAIL`           | every deploy                           | `dev.env`                                | repository **secret**       | an email address              | The one person Access admits to the admin routes. A secret in CI because Actions logs are public and a variable prints unmasked.                                                                                                                                                                                                                                                                                           |
| `T3FLARE_T3_TRACK`              | every deploy, the bump and the land    | `dev.env`                                | repository variable         | `stable` or `nightly`         | The t3 track: which of t3's releases the Deployment follows ([ADR-0041](adr/0041-a-deployment-follows-one-t3-track-set-as-a-deployment-setting.md)). It names the pin's Server version, the bump takes the newest tag on it (only forward: after a switch to stable, it waits for a stable that contains the nightly pin), and an in-app Update takes only its releases. Keep your stock clients on the same update track. |
| `T3FLARE_WORKERS_DEV_SUBDOMAIN` | every deploy                           | `dev.env`                                | repository variable         | a DNS label                   | The account's workers.dev subdomain (the `<x>` in `<x>.workers.dev`): a Stage without a domain is served at `t3flare-environment-<stage>.<x>.workers.dev`.                                                                                                                                                                                                                                                                 |
| `T3FLARE_DOMAIN`                | optional (`prod` only)                 | `dev.env` (read on `prod` only) or shell | `prod` environment variable | a hostname                    | Optional custom domain for `prod`, in a Cloudflare zone of the account (its zone ID is resolved dynamically via Cloudflare's Zones API). Unset, `prod` runs on `workers.dev`. Exporting it in `process.env` for any non-`prod` Stage is refused. Downgrading an existing custom-domain `prod` to `workers.dev` requires `--allow-host-change`.                                                                             |
| `T3FLARE_UPDATE_REPO`           | no (opt-in `--auto-bump` / maintainer) | not set                                  | `prod` environment variable | `owner/name`                  | The update target: the Deployment repository whose CI an in-app Update dispatches. Unset by default (see [Updating](#updating)); `--auto-bump` sets it to `GITHUB_REPOSITORY`. The one setting that fails open, so `deploy-prod.yml` logs `update target: set` or `update target: unset`.                                                                                                                                  |
| `GITHUB_REPOSITORY`             | `ci:setup`                             | `dev.env`                                | set by Actions              | `owner/name`                  | The Deployment repository that `ci:setup` configures. `pnpm onboard ci` auto-detects it from `origin` while refusing `spiritledsoftware/t3flare` unless `--allow-canonical` is passed.                                                                                                                                                                                                                                     |
| `T3FLARE_STANDIN_ZONE`          | a deploy with `T3FLARE_STANDIN=1`      | `dev.env`                                | not needed                  | a hostname                    | The zone a test Stage's stand-in laptop gets its hostname in ([outbound-link.md](outbound-link.md)).                                                                                                                                                                                                                                                                                                                       |
| `T3FLARE_FIXTURE_REPO`          | optional (local dev / stage scripts)   | `dev.env`                                | not needed                  | `owner/name`                  | Optional small repository the GitHub App is installed on, used only by local acceptance tests and stage scripts (`stage.ts run`). Not needed for `prod` or `ci:setup`.                                                                                                                                                                                                                                                     |

A missing or malformed setting stops the deploy before anything is built, with a message such as:

```text
t3flare: T3FLARE_OWNER_EMAIL is not set. Deployment settings are listed in docs/deploy.md: put them in ~/.config/t3flare/dev.env, or in the Deployment repository's variables for CI.
```

`alchemy.run.ts` reads them again the same way, so a direct alchemy run is held to the same rules.

The other keys in `dev.env` are not Deployment settings but credentials and options: `T3FLARE_GITHUB_APP_ID` and
`T3FLARE_GITHUB_APP_PRIVATE_KEY` (written by `pnpm onboard github-app` / `github-app:setup`), and optional
`T3FLARE_MODEL_ENDPOINT`, the Stages' Model endpoints ([model-endpoints.md](model-endpoints.md#the-stages-model-endpoints)).

## Deploy

`prod` runs on `workers.dev` by default (`t3flare-environment-prod.<subdomain>.workers.dev`) with Cloudflare Access on
`/_t3flare` and `/_t3flare/mcp`, and 256-bit tokens plus one-time pairing codes on t3's routes
([ADR-0010](adr/0010-the-endpoint-is-public-behind-t3s-own-auth.md)). When `T3FLARE_DOMAIN` is set, alchemy attaches it
as a Workers Custom Domain (DNS record and certificate included), puts the Access applications on it, turns off the
Worker's `workers.dev` and preview URLs, and adds the zone `http_ratelimit` rule on t3's auth routes (10 `POST`s per
10 s per IP, then 429 for 10 s; only one Stage per zone may have a domain). `T3FLARE_DOMAIN` may live in `dev.env` and
is read only when `stage === "prod"` (exporting it in `process.env` on a non-`prod` Stage still fails closed). Dropping
`T3FLARE_DOMAIN` on an already-deployed custom-domain `prod` requires `--allow-host-change` (or `pnpm onboard domain --remove`).

1. Install the tools: Node and pnpm at the versions in `mise.toml` (`mise install`; they follow t3code's), Docker
   (running, for a deploy), `gh` signed in, and `pnpm install --frozen-lockfile` (with the `t3code` submodule and its
   release tags checked out: `git submodule update --init t3code && git -C t3code fetch --tags`). Run pnpm and `vp` from
   the repository root, never inside `t3code/` ([AGENTS.md](../AGENTS.md)).
2. Sign in to Cloudflare with a single Alchemy `default` profile: run `pnpm onboard auth` (uses Cloudflare's RFC 8628
   OAuth device flow, or `--token-file <path>` for a stored API token), or manage profiles directly with `alchemy profile`
   (both deploys and `ci:setup` use `default`; override with `--profile` or `ALCHEMY_PROFILE` if needed).
3. Configure `~/.config/t3flare/dev.env` (mode 0600): run `pnpm onboard config` to auto-discover and write your
   Deployment settings, or copy [`dev.env.example`](../dev.env.example) and fill them in manually. Model endpoints are
   added after deploy via `pnpm onboard endpoint` or the Settings page (optional `T3FLARE_MODEL_ENDPOINT` is still
   supported for throwaway Stages; [model-endpoints.md](model-endpoints.md#the-stages-model-endpoints)).
4. Run `pnpm onboard github-app` (or `pnpm --filter @t3flare/infra run github-app:setup`), which registers a GitHub App
   (default name `t3flare-<github-login>`) and writes its id and key into `~/.config/t3flare/dev.env`. Install it on
   your personal account or organization (whichever repositories the cloud should work on). Optionally, upload
   [`assets/t3flare-app-icon.png`](assets/t3flare-app-icon.png) as its logo in the app's GitHub settings.
5. (Optional) Deploy a throwaway test Stage: `pnpm --filter @t3flare/environment run deploy <stage>`
   ([`apps/environment/scripts/stage.ts`](../apps/environment/scripts/stage.ts); a Stage name is lowercase letters,
   digits and inner dashes, short enough that the Environment Worker's name, `t3flare-environment-<stage>`, fits
   Cloudflare's 54-character limit on a Worker with preview URLs;
   [`stage-names.ts`](../apps/environment/stage-names.ts)). It rebuilds the web client when it is missing or its
   scripts lack the current Server version. Pass `--web` to force a rebuild. It also builds the two Workers,
   then runs alchemy, which builds and pushes the Container image, and then saves any
   `T3FLARE_MODEL_ENDPOINT` through the Settings page's API. A Stage's secrets are kept in
   `apps/environment/.alchemy/stages/` (gitignored). A deploy replaces the Environment's code at once (connected clients
   reconnect), while Cloudflare lets the agents Worker's busy Durable Objects finish their work first, for up to five
   minutes.
6. Deploy `prod` from a clean checkout of `main`: `pnpm onboard deploy` (or
   `pnpm --filter @t3flare/environment run deploy prod`).
7. Pair your first client: run `pnpm onboard pair`, which calls `POST /_t3flare/pairing-token` (full
   `AuthAdministrativeClientScopes`) and prints/opens a clickable one-time `https://<host>/pair#token=<code>` link
   without arming bootstrap or invalidating existing sessions. Then add a Model endpoint via `pnpm onboard endpoint` or
   on the Settings page ([model-endpoints.md](model-endpoints.md#the-setup-step)).
   - Pair every later device (desktop, phone, another browser) with another `pnpm onboard pair`, or with a one-time
     pairing link / QR code from an already-paired client: **Settings → Sharing & access**.
   - Recovery fallback: if you ever need bootstrap pairing directly, run
     `node scripts/stage.ts run <stage> admin POST "/_t3flare/arm-bootstrap?minutes=15"` from `apps/environment` and
     open `/pair#token=<T3_BOOTSTRAP_TOKEN>` (`.alchemy/stages/<stage>.env.json`). Don't reuse the bootstrap token for
     later devices: a second pairing with it signs the first bearer client out
     ([ADR-0010](adr/0010-the-endpoint-is-public-behind-t3s-own-auth.md)).
   - The mobile and desktop apps must speak the orchestration protocol of the t3code release t3flare is pinned to
     (`t3code/`): keep them on the Deployment's t3 track (**Settings → About → Update track**: Stable for `stable`,
     Nightly for `nightly`). The web client is served by the Stage itself, so it always matches.

### CI (optional)

From your fork (Deployment repository), after a first `prod` deploy from your laptop, run `pnpm onboard ci` (or
`pnpm --filter @t3flare/infra run ci:setup -- --yes`; [`infra/github.ts`](../infra/github.ts)). It runs on your single
`default` Alchemy profile (if Cloudflare ever rejects minting `t3flare-ci-prod` from your OAuth credentials, re-run with
`T3FLARE_CI_CLOUDFLARE_API_TOKEN=<token>` as a 1-step fallback). `pnpm onboard ci` enables Actions on the fork, refuses
`spiritledsoftware/t3flare` unless `--allow-canonical` is passed, and configures:

- the repository variables `T3FLARE_ACCESS_TEAM_DOMAIN`, `T3FLARE_WORKERS_DEV_SUBDOMAIN` and `T3FLARE_T3_TRACK`, and
  the repository secret `T3FLARE_OWNER_EMAIL`;
- the `prod` GitHub environment (`main` only), for [`deploy-prod.yml`](../.github/workflows/deploy-prod.yml), which
  deploys `prod` on every push to `main`: its scoped Cloudflare token `t3flare-ci-prod` (when `T3FLARE_DOMAIN` is set,
  its zone ID is resolved dynamically via the Zones API for zone domain/WAF permissions; when unset for `workers.dev`,
  zone permissions are omitted), `T3FLARE_DOMAIN` when set, `T3FLARE_UPDATE_REPO` only when configured or `--auto-bump`
  is passed, the GitHub App, optional `T3FLARE_MODEL_ENDPOINT`, and the laptop's `prod` tokens;
- the repository setting that lets Actions create pull requests (`allow-actions-prs.ts`).

Run it again after changing or rotating any of those (or use `pnpm onboard domain <host|--remove>` when changing
`T3FLARE_DOMAIN`).

#### Opt-in independent auto-bump (`--auto-bump` / Maintainer track)

By default, user forks sync Canonical `spiritledsoftware/t3flare`'s `main` (see [Updating](#updating)) and do **not**
enable `bump.yml` or `land.yml`, avoiding fork divergence when upstream `t3code` bumps need patch or shadow fixes. If
you want your fork to run independent `t3code` bumps and enable the stock clients' in-app server Update buttons:

1. Run `pnpm onboard ci --auto-bump` (or `pnpm --filter @t3flare/infra run ci:setup -- --yes --auto-bump`), which sets
   `T3FLARE_UPDATE_REPO` on `prod` to your `GITHUB_REPOSITORY`.
2. Create the `land` GitHub environment (`main` only), add its `T3FLARE_LAND_DEPLOY_KEY` secret, and configure the
   `main` ruleset bypass by hand ([ADR-0037](adr/0037-stock-clients-update-buttons-land-a-bump-the-do-dispatches-ci-which-proves-and-fast-forwards-main.md) §7).

## The Grace: when deleted projects' files go

Deleting a project or a thread in t3 removes no files. The Environment's Sweep purges a Workspace nothing references
(its files, its Container and its deleted threads' Sessions) once the **Grace** has passed: 7 days unless you change
it. The Grace is an Environment setting, not a Deployment setting, so it is set on the Settings page, for every Stage
`prod` included ([ADR-0043](adr/0043-the-grace-is-an-environment-setting-and-a-deletion-wakes-the-sweep.md)):

- `graceDays` ("Purge after"): any whole number of days, 0 for never, where the Sweep still marks what is unreferenced
  and purges nothing. A change moves the date of everything already waiting. Purging turned off before SPI-1387 reads
  as 0 until the Grace is next set.

Nothing is purged sooner than one Grace after purging was last turned on, and the first Sweep after a deploy that
carries this counts as turning it on. A test Stage may shorten the Grace for its checks with `T3FLARE_SWEEP_GRACE_MS`
(milliseconds, in the shell of its deploy), which overrides the days on that Stage.

`T3FLARE_SWEEP_PURGE` is retired: no deploy reads it. A Deployment repository that set it as a `prod` environment
variable can delete it.

## Updating

A Deployment runs the commit it was deployed from.

- **Default (Canonical `main` sync):** With CI set up in your fork (`pnpm onboard ci`), click GitHub's **Sync fork**
  button on your fork's `main` branch or run `pnpm onboard sync` locally. Both push Canonical
  `spiritledsoftware/t3flare`'s `main` to your fork's `main`, which triggers `deploy-prod.yml` to deploy `prod`
  automatically (giving you both `t3flare` changes and Canonical's tested `t3code` bumps with zero divergence). Without
  CI, pull `main` and run `pnpm onboard deploy`. CLI agent updates already run in place via the Base Builder
  ([ADR-0054](adr/0054-cli-updates-run-in-place-via-the-base-snapshot-builder.md)).
- **Opt-in independent auto-bump (`--auto-bump` / Maintainer):** When `prod` is deployed by CI with
  `T3FLARE_UPDATE_REPO` set to the Deployment repository (via `pnpm onboard ci --auto-bump` plus the `land` environment
  from [ADR-0037](adr/0037-stock-clients-update-buttons-land-a-bump-the-do-dispatches-ci-which-proves-and-fast-forwards-main.md) §7),
  the stock clients' Update buttons work too: a press dispatches that repository's bump workflow, which verifies the new
  pin and lands it on `main`, and the push deploys `prod`. The GitHub App must be installed on that repository. Only
  `prod` takes an update target: a deploy of any other Stage with `T3FLARE_UPDATE_REPO` set is refused, since a press
  there would land on `main` and deploy `prod`. Without an update target, a press answers: "This Environment has no
  update target. Update it by deploying: pull the Canonical repository's main and deploy this Stage again
  (docs/deploy.md, Updating)."
