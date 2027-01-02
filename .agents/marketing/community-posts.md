# Community Launch Posts (Discord, Reddit, and Reserve Show HN)

Every draft below is written in Ian's voice, tailored to the specific room, and grounded in verified facts from the repo. Space Reddit posts out across a few days instead of dropping them all at once, and stay around for the first 30 to 60 minutes after each post to reply to technical questions.

---

## 1. Discord: T3 / Ping.gg Community

**Where:** Showcase / projects / t3code channel (check channel rules first).
**Attach:** The short demo video from the README (or a fresh 20-second clip showing mobile/web driving a cloud agent).

### Draft

Built `t3flare` so I could run a self-hosted T3 Code Cloud Environment inside my own Cloudflare account and attach the stock T3 web, desktop, and mobile clients to it.

Repo: https://github.com/spiritledsoftware/t3flare

(Unofficial and independent from T3 Tools. It pins `t3code` as a submodule and adapts it by Layers, Shadows, and Patches rather than forking it.)

What works today:

- Stock T3 clients pair over a hibernatable WebSocket to a single Environment Durable Object. Threads, diffs, approvals, plan mode, worktrees, terminals, scheduled tasks, and webhooks work as stock.
- Six built-in agents: Pi Durable (runs inside Durable Objects and survives an Environment restart mid-turn) plus Codex, Claude Code, OpenCode, Antigravity, and the pi CLI in on-demand Cloudflare Containers.
- API keys stay sealed in the Environment DO and get swapped at a Model relay outside the Container. Claude Pro/Max and Antigravity OAuth sign in directly through each unmodified CLI in a short-lived Auth runner Container, and OpenCode Console / OpenCode Go signs in directly via device OAuth brokered by the Environment DO (no Auth runner Container).
- Live browser previews routed to the Container's `localhost`, plus an on-demand X11 Container desktop (`agent-desktop` over noVNC) if an agent is building or testing an Electron/Tauri/GTK app.
- Bidirectional Peer links between your laptop T3 Code and the cloud Environment, plus T3 Connect push notifications to your phone when a run finishes or waits on you.

On Cloudflare's Workers Paid plan, light-to-moderate use lands around $5.87 to $9.85 a month (mostly the $5 base) since Containers stop when idle and the Environment DO hibernates open sockets at the edge.

It is still experimental and maintained best-effort (it is my own daily Deployment published under MIT), so expect rough edges around first-time setup (you need Workers Paid with Containers, Cloudflare Access, a GitHub App, and local Docker to build the image). Happy to answer questions or hear what breaks if anyone tries spinning up a Stage.

---

## 2. Discord: Cloudflare Developers

**Where:** `#containers` or `#showcase` (pick whichever is more active for full builds; do not cross-post to both on the same day).
**Angle:** Real production architecture combining Durable Objects, DO WebSocket Hibernation, Containers, Container Base Snapshots, and a bindings-free isolation Worker.

### Draft

Sharing an open-source build that pushes a lot of the Workers platform at once: `t3flare` runs a self-hosted T3 Code cloud coding-agent environment on your own Cloudflare account using Durable Objects, Cloudflare Containers, Base snapshots, and Cloudflare Access.

Repo: https://github.com/spiritledsoftware/t3flare

A few architectural details that might be useful if you are building agent harnesses on Containers + DOs:

- **Environment DO WebSocket hibernation:** Production telemetry showed a single idle open browser tab keeping our Environment DO resident 24/7 (~11,059 GB-s/day, ~332k GB-s/month). We moved `/ws` onto `ctx.acceptWebSocket` with `ctx.setWebSocketAutoResponse` answering Effect RPC's 5s `{"_tag":"Ping"}` frames at the edge, answering idle background activity polls in place without touching SQLite, and closing hibernated sockets with RFC 6455 `1012` on real wake so stock clients reconnect cleanly without us owning a custom re-subscribe layer (`docs/adr/0002-...`).
- **Workspace DO + on-demand Containers:** Each repo/worktree Workspace keeps its source-of-truth filesystem in a DO SQLite VFS and starts a Cloudflare Container from a prebuilt Container Base snapshot only when an agent needs real binaries, bash, git, or a CLI agent (Codex, Claude Code, OpenCode, Antigravity, Pi).
- **Credential boundary:** API keys stay sealed in the Environment DO and are swapped at a Model relay outside the Container. Third-party MCP and OAuth outbound traffic runs through a separate bindings-free `global_fetch_strictly_public` Worker.
- **On-demand X11 desktop in a Container:** The Workspace image also includes Xvfb, openbox, AT-SPI, and noVNC that start lazily on first `agent-desktop` call so coding agents can build and test native GUI apps while you watch or click inside a preview tab.

Full cost audit is in `docs/cost.md` (~$5.87/mo light, ~$9.85/mo moderate on `standard-3` before the hibernation savings), and all 55 architecture decisions are in `docs/adr/`. Deployed with Alchemy. Curious if anyone else has hit interesting edge cases with DO WebSocket hibernation or Container snapshot retention.

---

## 3. Discord: Alchemy

**Where:** `#showcase` / `#general`.
**Angle:** Non-trivial multi-Worker + Containers + Access + custom domain + rate-limit + GitHub CI provisioning all driven by Alchemy.

### Draft

Built and run `t3flare` in production using Alchemy: it deploys a self-hosted T3 Code cloud coding-agent environment to your own Cloudflare account (Workers, Durable Objects, Containers, Cloudflare Access policies, plus a Workers Custom Domain and zone rate limits when `T3FLARE_DOMAIN` is set, and an optional `ci:setup` stack that wires GitHub Actions environments and tokens).

Repo: https://github.com/spiritledsoftware/t3flare

The nice part of using Alchemy here is that every Owner brings their own `~/.config/t3flare/dev.env` outside the source tree and deploys both throwaway test Stages and `prod` with one command (`pnpm --filter @t3flare/environment run deploy <stage>`), while keeping our custom Worker bundle uploaded unbundled (`docs/adr/0020-...`).

All 55 ADRs and the Alchemy definitions (`apps/environment/alchemy.run.ts` and `infra/github.ts`) are public under MIT if anyone wants a real-world multi-Worker + Containers reference.

---

## 4. Reddit: r/CloudFlare

**Title:** `I built a self-hosted cloud coding-agent environment on Cloudflare Workers, Durable Objects, and Containers (~$6-$10/mo)`

### Body

I wanted to run coding agents (Claude Code, Codex, OpenCode, Antigravity, Pi) asynchronously from my phone and browser when my laptop is closed, without paying for a hosted cloud-agent SaaS or keeping a VPS running 24/7.

So I built `t3flare`, a self-hosted Cloud Environment for the open-source [t3code](https://github.com/pingdotgg/t3code) clients (web, desktop, mobile) that runs inside your own Cloudflare account. It is independent and unofficial (MIT licensed), and it is what I run daily myself.

Repo: https://github.com/spiritledsoftware/t3flare

**How it fits on Cloudflare**

- **Control plane (`EnvironmentDO`):** Runs `t3code`'s server inside one Durable Object backed by DO SQLite. We just moved all client `/ws` connections onto the DO WebSocket Hibernation API after production telemetry showed a single idle browser tab left open overnight burning ~11,059 GB-s/day (~332k GB-s/month). Now `setWebSocketAutoResponse` handles the 5s RPC ping/pong at the edge without waking the DO, idle background polls are answered in place with zero SQLite reads or writes, and a real wake closes hibernated sockets with `1012` so stock clients reconnect cleanly.
- **On-demand compute (`WorkspaceDO` + Containers):** Each project or worktree is a Workspace DO whose SQLite VFS is the source of truth. A Cloudflare Container starts on demand from a cached Base snapshot only when an agent runs bash, git, a terminal, or a CLI agent, and stops automatically when idle.
- **Durable turns (`SessionDO`):** Pi Durable runs inside Durable Objects and survives an Environment restart mid-turn.
- **Security boundaries:** Model API keys stay sealed in the Environment DO and get swapped at a Model relay outside the Container, so a bash command inside a Container never sees your API keys. Outbound third-party MCP and OAuth requests go through a separate bindings-free Worker (`global_fetch_strictly_public`). Admin routes sit behind Cloudflare Access for your email alone, and GitHub access uses per-repo tokens from your own GitHub App.
- **Live previews + X11 desktop:** Web previews route `localhost` inside the thread's Container to a browser tab. If an agent is testing an Electron/Tauri/GTK app, an on-demand Xvfb + noVNC desktop starts lazily inside the Container so you can watch and click through it in a preview tab.

**Real cost numbers (`docs/cost.md`)**

On Cloudflare's $5 Workers Paid plan with `standard-3` Containers (2 vCPU, 8 GiB, 16 GB):

- Light use (15 Container-hours/mo): ~$5.87/mo
- Moderate use (60 Container-hours/mo): ~$9.85/mo
- Heavy use before WebSocket hibernation (360 Container-hours/mo, client open 24/7): ~$51.70/mo (and hibernation cuts that 24/7 DO duration cliff down significantly)

**Honest caveats**

It is experimental and maintained best-effort by one person (`main` is the only branch, no versioned releases). First-time deploy takes a bit of setup: you need Cloudflare Workers Paid with Containers, Cloudflare Access, a GitHub App (automated by a setup script), and local Docker to build your own Workspace image (we never publish a prebuilt image with third-party proprietary CLIs). A custom domain is optional: `prod` defaults to `workers.dev`, and you can set `T3FLARE_DOMAIN` later.

Happy to answer questions on the Durable Objects / Containers architecture, the WebSocket hibernation setup, or the cost math.

---

## 5. Reddit: r/selfhosted

**Title:** `t3flare: self-hosted cloud coding agents (Claude Code, Codex, OpenCode, Antigravity, Pi) for the stock T3 Code web, desktop, and mobile apps`

### Body

If you use coding agents locally, closing your laptop kills active runs and running several worktrees in parallel pegs your CPU. Hosted cloud agents solve that, but they lock you to one vendor, put your repos and keys on someone else's infrastructure, and add SaaS pricing on top of model usage.

I built `t3flare` (MIT, independent from T3 Tools) to run a self-hosted T3 Code Cloud Environment in your own Cloudflare account that the unmodified T3 Code web, desktop, and mobile apps attach to.

Repo: https://github.com/spiritledsoftware/t3flare

**What it does**

- **Stock T3 Code clients:** Pair your web, desktop, or mobile client and get threads, diffs, approvals, plan mode, terminals, worktrees, scheduled tasks, and webhooks.
- **Six agents in one place:** Pi Durable (runs in Durable Objects and survives restarts mid-turn) plus Claude Code, Codex, OpenCode, Antigravity, and Pi CLI in on-demand Linux Containers that stop when idle.
- **Bring your own keys or CLI sign-ins:** API keys stay sealed in the Environment DO and are swapped at a relay outside the Container. For Claude Pro/Max and Antigravity OAuth, the unmodified CLI signs in directly through a short-lived Auth runner Container; OpenCode Console / OpenCode Go signs in directly via device OAuth brokered by the Environment DO.
- **Zero telemetry:** Stock T3 sends PostHog analytics by default. t3flare's managed policy turns telemetry off so zero product analytics leave your Environment.
- **Browser previews and X11 desktop:** Preview web apps running on `localhost` inside the Container, or let an agent drive an on-demand X11 desktop (Xvfb + noVNC) to build and test native GUI apps while you watch in a preview tab.
- **Laptop link and mobile push:** Delegate tasks between your laptop T3 Code and your cloud Environment over Peer links, and get phone notifications via a publish-only T3 Connect link when a run finishes or asks a question.

**Cost and requirements**

Note upfront: this self-hosts inside your own Cloudflare Workers Paid account ($5/mo base), not on a bare-metal homelab box. Light-to-moderate use lands around $6 to $10/mo total because Containers only run on demand and idle WebSockets hibernate at the edge (`docs/cost.md` has the breakdown). You also need Cloudflare Access, a GitHub App (registered via a setup script), and local Docker for building the Container image; a custom domain is optional (`prod` defaults to `workers.dev`).

It is experimental and maintained best-effort (it is my own daily setup published so others can deploy theirs). Curious how other self-hosters here are running async coding agents right now.

---

## 6. Reddit: r/ClaudeCode (or r/codex / r/opencode)

_Pick ONE of these subreddits first (do not spam all three at once). `r/ClaudeCode` has the largest active audience; adjust the lead sentence if posting to `r/codex` or `r/opencode`._

**Title (for r/ClaudeCode):** `Built a self-hosted cloud environment to run Claude Code (plus Codex, OpenCode, Antigravity, Pi) from T3 Code mobile/web on my own Cloudflare account`

### Body

I wanted to kick off Claude Code runs from my phone or browser when away from my MacBook, check diffs, approve commands, and get push notifications when a turn finishes, without paying for another hosted agent platform or keeping an idle VPS up all month.

I built `t3flare`, an open-source (MIT) self-hosted Cloud Environment for the stock [t3code](https://github.com/pingdotgg/t3code) web, desktop, and mobile apps that deploys into your own Cloudflare account.

Repo: https://github.com/spiritledsoftware/t3flare

A few things specific to how Claude Code runs in it:

- **Direct CLI sign-in or sealed API keys:** If you use an Anthropic API key, it stays sealed in the Environment Durable Object and gets swapped at a Model relay outside the Container, so commands running inside the Container never see your key. If you use a Claude Pro/Max subscription, you sign in directly to the unmodified `claude` CLI via a short-lived Auth runner Container (we do not proxy or intermediate Claude OAuth tokens).
- **On-demand Containers:** Each project or worktree spins up a Cloudflare Container only when needed and stops automatically when idle (a cold Claude Code session answers its first prompt in about 18s after a Container stop).
- **Real previews and X11 desktop:** If Claude is building a web app, you get a live preview tab routed to the Container's `localhost`. If it is building a native GUI app (Electron, Tauri, GTK), an on-demand X11 desktop starts lazily so you can watch and interact over noVNC.
- **Same UI for every agent:** You can run Claude Code, Codex, OpenCode, Antigravity, Pi CLI, and Pi Durable side by side in the same Environment, delegate tasks back and forth with your laptop T3 Code, and get phone notifications when a run finishes or blocks on a question.

Light-to-moderate Cloudflare cost is about $6 to $10/mo (`docs/cost.md`). It is experimental (my own daily setup, published MIT, unofficial and not affiliated with T3 Tools), and initial setup requires a Cloudflare Workers Paid account with Containers, Cloudflare Access, a GitHub App, and local Docker. Happy to answer questions if anyone wants to try deploying one or dig into the ACP/auth isolation details.

---

## 7. Reserve: Show HN (Hold Until HN Appeal Clears)

**Do not post until your HN account throttle is lifted.** When it is, post on a Tuesday, Wednesday, or Thursday morning (8:30 to 10:30 AM ET).

**Title:** `Show HN: T3flare (self-hosted cloud coding agents on Cloudflare for T3 Code)`

**URL:** `https://github.com/spiritledsoftware/t3flare`

### First Comment (Maker Story)

I wanted coding agents that keep running when I close my laptop and let me review diffs, answer approvals, and spin up tasks from my phone, without handing my repos and API keys to a hosted cloud-agent SaaS or babysitting a 24/7 VPS.

I built `t3flare` (MIT, unofficial and not affiliated with T3 Tools) to run a self-hosted `t3code` Environment inside your own Cloudflare account so the unmodified T3 Code web, desktop, and mobile apps connect to it directly.

How it works under the hood:

- One Environment Durable Object runs `t3code`'s server on DO SQLite. Production telemetry showed a single idle browser tab burning ~11,059 GB-s/day (~332k GB-s/month), so we moved `/ws` onto Cloudflare's DO WebSocket Hibernation API with edge auto-pong for Effect RPC's 5s pings and `1012` close-on-wake so stock clients reconnect cleanly without a custom re-subscribe layer.
- Each repo or worktree is a Workspace DO (SQLite VFS as source of truth) that starts a Cloudflare Container on demand from a cached Base snapshot and stops it when idle.
- It runs Pi Durable (in Durable Objects, surviving Environment restarts mid-turn) alongside Codex, Claude Code, OpenCode, Antigravity, and Pi CLI in Containers.
- API keys stay sealed in the Environment DO and are swapped at a Model relay outside the Container. For Claude Pro/Max and Antigravity OAuth (whose terms forbid third-party OAuth proxying), each unmodified CLI signs in directly through an ephemeral Auth runner Container; OpenCode Console / OpenCode Go signs in via device OAuth brokered by the Environment DO. GitHub tokens are minted per repo via your own GitHub App, outbound third-party MCP/OAuth traffic runs through a bindings-free Worker, and stock PostHog analytics are disabled.
- Agents can verify web apps through a Container `localhost` preview tab or drive an on-demand X11 desktop (`agent-desktop` + noVNC) for Electron/Tauri/GTK apps.

Light-to-moderate Cloudflare cost lands around $5.87 to $9.85/month (`docs/cost.md`), mostly the $5 Workers Paid minimum.

Honest caveats: it is experimental and maintained best-effort by one person, `main` is the only supported version, and first-time setup requires Cloudflare Workers Paid with Containers, Cloudflare Access, a GitHub App, and local Docker to build your own Workspace image. All 55 ADRs are in `docs/adr/` if you want to dig into the tradeoffs (especially keeping `t3code` as a pinned submodule modified by Layers, Shadows, and Patches rather than a fork).

Happy to answer questions about the Durable Objects / Containers architecture, WebSocket hibernation, or credential isolation.
