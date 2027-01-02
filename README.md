<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/t3flare-logo-dark.png">
    <img alt="t3flare" src="docs/assets/t3flare-logo-light.png" width="420">
  </picture>
</h1>

A self-hosted [t3code](https://github.com/pingdotgg/t3code) Environment on your own Cloudflare account: pair the stock
T3 Code clients (web, desktop, mobile) like any other Environment and run coding agents in the cloud beside your laptop,
with your own model keys or CLI sign-ins, zero telemetry, and containers that start on demand and stop when idle.

https://github.com/user-attachments/assets/5dbc7d46-0e75-45ba-b2b1-4526ab2d507d

> **An independent project.** Not affiliated with, endorsed by, or supported by T3 Tools Inc. t3code is theirs;
> t3flare is built on t3code by T3 Tools Inc. and runs it, pinned, as a submodule. Please don't take t3flare's issues
> to the t3code project.

## Quick Start

Paste this prompt into **T3 Code**, **Claude Code**, or **Codex** (no fork needed beforehand):

```markdown
Set up my own t3flare cloud dev environment from `spiritledsoftware/t3flare`.
If we are not already inside a `t3flare` git repo: verify `gh` is logged in (guide me if not),
fork and clone `spiritledsoftware/t3flare` into `~/src/t3flare` (or `./t3flare` if `~/src` does
not exist; reuse an existing fork cleanly), run `git submodule update --init t3code` and
`git -C t3code fetch --tags`, install the toolchain (`mise install` if available, else Node 26
and pnpm 12) and `pnpm install --frozen-lockfile`.
Then read `docs/onboarding-agent.md` and walk me through Phase A (deploy & pair `prod` on
`workers.dev` or my domain) and Phase B (Settings MCP, models, Base tools/skills, optional
peer link & GitHub Actions CI). Never ask me to paste secrets into chat.
```

**No agent? Run the interactive wizard:**

```sh
gh repo fork spiritledsoftware/t3flare --clone && cd t3flare
git submodule update --init t3code && git -C t3code fetch --tags
mise install && pnpm install --frozen-lockfile
pnpm onboard
```

Prefer manual or modular steps? See [`docs/deploy.md`](docs/deploy.md).

## Status

Experimental. t3flare is one Maintainer's working Deployment, published so others can run their own. It is maintained
on a best-effort basis, with no stability guarantee: `main` is the only supported version, and there are no releases,
tags or changelog. The commit log and the t3 bump pull requests are the record. [`docs/history.md`](docs/history.md) has
the milestones done so far.

## What you get

- **A Cloud Environment for the stock clients.** Pair the web, desktop or mobile client and work with projects, threads,
  diffs, approvals, plan mode, terminals, worktrees, scheduled tasks and webhooks as t3 shows them. The Environment DO
  hibernates idle WebSockets at the Cloudflare edge and wakes on demand.
- **Durable agents.** Pi Durable runs in Durable Objects, keeps its turn through an Environment restart, and runs
  commands in a Workspace's Container only when needed.
- **CLI agents with real credential boundaries.** Codex, Claude Code, OpenCode, Antigravity and the pi CLI run in each
  Workspace's Container. API keys stay sealed in the Environment DO and are swapped at the Model relay outside the
  Container, while Claude Pro/Max and Antigravity OAuth sign in directly through each unmodified CLI in a short-lived
  Auth runner Container, and OpenCode Console/Go signs in directly through the Environment DO's OAuth broker with the
  unmodified CLI ([ADR-0051](docs/adr/0051-antigravity-and-cli-sign-ins-run-the-unmodified-cli-direct-to-its-vendor.md)).
- **Browser previews, X11 Container desktop, and Container Docker.** Preview web apps in a live browser tab routed to
  the Container's `localhost` ([ADR-0031](docs/adr/0031-previews-run-in-browser-run-with-localhost-routed-to-the-threads-container.md)),
  build and test native GUI apps (Electron, Tauri, GTK, Qt) on an on-demand X11 Container desktop driven by
  `agent-desktop` and watched live over noVNC ([docs/container-desktop.md](docs/container-desktop.md)), and run
  `docker`, `docker build`, `docker compose`, and Testcontainers via on-demand socket-activated rootful Docker Engine
  ([docs/container-docker.md](docs/container-docker.md)).
- **Bidirectional laptop links and phone notifications.** Delegate tasks between your Laptop Environment and Cloud
  Environment over Peer links, and get phone notifications through a publish-only T3 Connect link when a cloud run
  finishes or waits on you.
- **MCP servers, code mode and one Settings page.** Manage Model endpoints, Environment skills, Base snapshots and
  settings behind Cloudflare Access, and wire MCP servers through stock t3's MCP gateway (`Settings → Tools`), with Pi
  Durable's code mode and tool search over their tools
  ([ADR-0028](docs/adr/0028-mcp-tools-reach-agents-through-the-environments-mcp-host.md)).

## How it works

The environment Worker runs t3's server in one Durable Object, the Environment DO, which clients reach over hibernatable
WebSockets with edge auto-pong
([ADR-0002](docs/adr/0002-the-environment-is-one-durable-object-and-clients-connect-over-a-plain-websocket.md),
[ADR-0014](docs/adr/0014-two-workers-environment-and-agents.md)). The agents Worker holds the Sessions and Workspaces:
each Workspace is a Durable Object with a Container it starts on demand from a cached Base snapshot
([ADR-0047](docs/adr/0047-every-container-starts-from-a-base-snapshot-the-builder-makes-from-the-image-setup.md)). A
bindings-free MCP Worker isolates outbound third-party MCP and OAuth traffic
([ADR-0028](docs/adr/0028-mcp-tools-reach-agents-through-the-environments-mcp-host.md)). Every API-key model call goes
through a Model endpoint you add, with its key held by the Environment and never inside a Container. Direct CLI sign-ins
for Claude Code and Antigravity run unmodified CLIs through an ephemeral Auth runner Container, and OpenCode Console/Go
sign-in runs the unmodified CLI through an Environment DO OAuth broker
([ADR-0051](docs/adr/0051-antigravity-and-cli-sign-ins-run-the-unmodified-cli-direct-to-its-vendor.md)). `t3code` stays a
pinned submodule, changed only by Layers, then Shadows, then Patches
([ADR-0001](docs/adr/0001-t3code-is-a-pinned-submodule-changed-by-layer-then-shadow-then-patch.md)), and automated bump
jobs propose each new t3code release once it passes on your chosen track (`stable` or `nightly`,
[ADR-0041](docs/adr/0041-a-deployment-follows-one-t3-track-set-as-a-deployment-setting.md)); CLI agents update in place
through the Base Builder ([ADR-0054](docs/adr/0054-cli-updates-run-in-place-via-the-base-snapshot-builder.md)).

## Requirements

1. **Cloudflare**: a Workers **Paid** account with **Containers**, and Cloudflare Access (Zero Trust) for the admin
   routes ([ADR-0010](docs/adr/0010-the-endpoint-is-public-behind-t3s-own-auth.md)). `prod` runs on `workers.dev` out of
   the box; a custom domain in a Cloudflare zone of your account is optional (and can be added later with
   `pnpm onboard domain <hostname>`). Local Docker, which builds the Container image during a deploy.
2. **A GitHub App** that gives each Workspace a token for its one repository
   ([ADR-0013](docs/adr/0013-github-access-through-a-github-app-with-per-repo-tokens.md)). `pnpm onboard github-app`
   registers it under your account.
3. **Model access**: an API key for a provider pi-ai speaks (Anthropic, OpenAI, Google, OpenRouter, or any
   OpenAI-compatible API), a ChatGPT/Copilot subscription, or a Claude Pro/Max, OpenCode Console/Go or Antigravity CLI
   sign-in. You add it
   after the first deploy via `pnpm onboard endpoint` or the Settings page; no deploy setting holds a model key.
   [`docs/model-endpoints.md`](docs/model-endpoints.md) is the guide.

## Deploy your own

Use the [Quick Start](#quick-start) above (`pnpm onboard` or the agent prompt), or run the modular steps directly:

```sh
mise install && pnpm install --frozen-lockfile             # Node 26, pnpm 12; t3code submodule + tags checked out
pnpm onboard auth                                          # single default Alchemy profile (Cloudflare OAuth)
pnpm onboard config                                        # writes ~/.config/t3flare/dev.env (0600)
pnpm onboard github-app                                    # registers your GitHub App
pnpm onboard deploy                                        # deploys prod (workers.dev, or T3FLARE_DOMAIN if set)
pnpm onboard pair                                          # opens a one-time pairing link for your first client
```

[`docs/deploy.md`](docs/deploy.md) is the full guide: every Deployment setting (the source holds none of yours, and
has no defaults), `pnpm onboard` subcommands, manual stage deploys, and optional CI that deploys `prod` on every push
to `main`.

## Updating

A Deployment runs the commit it was deployed from. With CI set up in your fork (`pnpm onboard ci`), sync the Canonical
repository's `main` via GitHub's **Sync fork** button or `pnpm onboard sync`, and `deploy-prod.yml` deploys `prod`
automatically. Without CI, pull `main` and run `pnpm onboard deploy`. Opt-in independent `bump.yml`/`land.yml`
workflows (`--auto-bump`) also enable the stock clients' in-app **server** Update buttons; CLI agent Updates run in
place through the Base Builder ([ADR-0054](docs/adr/0054-cli-updates-run-in-place-via-the-base-snapshot-builder.md))
([docs/deploy.md, Updating](docs/deploy.md#updating)).

## Cost

At light to moderate use the bill is mostly Cloudflare's $5 Workers Paid minimum (about $5.87/mo light and $9.85/mo
moderate on default `standard-3` Containers in [`docs/cost.md`](docs/cost.md)). Environment DO WebSocket hibernation
keeps an idle open browser or desktop tab from burning Durable Object duration overnight
([ADR-0002](docs/adr/0002-the-environment-is-one-durable-object-and-clients-connect-over-a-plain-websocket.md)), and
Containers start on demand and stop when idle. [`docs/cost.md`](docs/cost.md) has the full model and what to watch.

## Privacy

**No product analytics.** Stock t3 sends usage analytics to t3's PostHog (`ingest.t3.codes`) by default. The Cloud
Environment never does: t3flare's built-in managed policy sets t3's `telemetry` limit to off, and t3 then drops every
event, its own and the ones clients relay
([ADR-0023](docs/adr/0023-the-cloud-environment-tells-clients-only-what-it-does.md)). The same policy shows the
settings of features the cloud doesn't do as "Managed by t3flare".

## Third-party agents

The Workspace image's CLI agents are not part of t3flare and are not covered by its licence. Each deploy builds the image
itself, downloading each CLI from its publisher, so by deploying you accept each one's terms. The project never
publishes a prebuilt image ([ADR-0040](docs/adr/0040-the-workspace-image-is-built-by-each-owner-and-never-published.md)).

| Agent                                                                                                  | Publisher                      | Terms                                                                                                               |
| ------------------------------------------------------------------------------------------------------ | ------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| [Codex CLI](https://github.com/openai/codex)                                                           | OpenAI                         | Apache-2.0                                                                                                          |
| [Claude Code](https://code.claude.com), with the Claude Agent SDK                                      | Anthropic                      | Proprietary: use is subject to [Anthropic's legal agreements](https://code.claude.com/docs/en/legal-and-compliance) |
| [claude-agent-acp](https://github.com/agentclientprotocol/claude-agent-acp), Claude Code's ACP adapter | Agent Client Protocol          | Apache-2.0                                                                                                          |
| [OpenCode](https://github.com/anomalyco/opencode)                                                      | Anomaly                        | MIT                                                                                                                 |
| [Antigravity](https://antigravity.google) (`agy`)                                                      | Google                         | Proprietary: use is subject to [Google Antigravity Additional Terms of Service](https://antigravity.google/terms)   |
| [pi](https://github.com/earendil-works/pi)                                                             | Earendil Works (Mario Zechner) | MIT                                                                                                                 |

## Support and contributing

- Questions and ideas: [Discussions](https://github.com/spiritledsoftware/t3flare/discussions).
- Bugs: [Issues](https://github.com/spiritledsoftware/t3flare/issues), using the forms.
- Vulnerabilities: privately, as [`SECURITY.md`](SECURITY.md) says, never in a public issue.
- Changes: [`CONTRIBUTING.md`](CONTRIBUTING.md). Everyone taking part follows the
  [Code of Conduct](CODE_OF_CONDUCT.md).
- Funding: sponsor [@ian-pascoe](https://github.com/sponsors/ian-pascoe) or
  [@spiritledsoftware](https://github.com/sponsors/spiritledsoftware) on GitHub Sponsors.

## Documentation

- Deployers: [`docs/onboarding-agent.md`](docs/onboarding-agent.md), [`docs/deploy.md`](docs/deploy.md),
  [`docs/model-endpoints.md`](docs/model-endpoints.md), [`docs/cost.md`](docs/cost.md).
- Owners: [`docs/container-desktop.md`](docs/container-desktop.md), the Linux desktop agents drive in a Workspace's
  Container; [`docs/container-docker.md`](docs/container-docker.md), on-demand Docker Engine in a Workspace's
  Container.
- Contributors: [`CONTRIBUTING.md`](CONTRIBUTING.md), [`GLOSSARY.md`](GLOSSARY.md), the decisions in
  [`docs/adr/`](docs/adr/), the platform facts in [`docs/research/`](docs/research/), and
  [`docs/upstream-fragility.md`](docs/upstream-fragility.md) for where following t3code's nightlies breaks t3flare.
- History: [`docs/history.md`](docs/history.md), the milestones and what each delivered, and where the step reports,
  plans and reviews are archived.

## License

[MIT](LICENSE), Copyright (c) 2026 Spirit-Led Software LLC. Some files come from other projects under their own
licences; [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) lists them.
