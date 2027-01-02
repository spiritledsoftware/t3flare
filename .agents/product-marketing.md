# Product Marketing Context

**Document version:** v1
**Last updated:** 2026-12-08

## Product Overview

**One-liner:** A self-hosted T3 Code cloud Environment that runs coding agents inside your own Cloudflare account, driven by the stock T3 Code web, desktop, and mobile clients.
**What it does:** t3flare runs T3 Code's server inside a Cloudflare Durable Object and spins up on-demand Cloudflare Containers for each Workspace. You attach the stock T3 Code clients to it like any other Environment and run Pi Durable, Claude Code, Codex, OpenCode, Antigravity, and Pi CLI in the cloud beside your laptop, with sealed credentials, per-repo GitHub App tokens, browser previews, an X11 Container desktop, laptop Peer links, and phone notifications through T3 Connect.
**Product category:** Self-hosted cloud coding agent harness / self-hosted T3 Code Cloud Environment
**Product type:** Open-source self-hosted developer tool (MIT license, GitHub repository `spiritledsoftware/t3flare`)
**Business model:** Free and open source (MIT). Owners pay Cloudflare directly for their own account (Workers Paid + Containers) and bring their own model API keys or vendor CLI sign-ins. Optional funding through GitHub Sponsors (`@ian-pascoe` / `@spiritledsoftware`).

## Target Audience

**Target users:** Individual developers, indie builders, solo founders, and platform engineers who already use (or want to use) T3 Code and multi-agent coding workflows.
**Decision-makers:** Individual developer / Owner (single-Owner deployment by design).
**Primary use case:** Running coding agents asynchronously in your own cloud account from web, desktop, or phone without paying a hosted agent SaaS markup or handing your repos and API keys to a third-party sandbox.
**Jobs to be done:**

- Keep coding agents working when your laptop is closed, and steer, approve diffs, or review runs from your phone or browser.
- Run multiple coding agents (Claude Code, Codex, OpenCode, Antigravity, Pi) in one unified Environment without locking into one vendor's cloud UI.
- Offload long-running, parallel, scheduled, or webhook-triggered coding tasks to Cloudflare while staying connected to your Laptop Environment over Peer links.

**Use cases:**

- Kick off a task from T3 Code mobile, get a T3 Connect push notification when it finishes or asks a question, inspect the diff, and land the PR.
- Delegate a cloud child task (`delegate_task`) from your laptop's T3 Code session to your Cloud Environment.
- Build and verify web apps in a live Preview browser routed to the Container's `localhost`, or test native GUI apps (Electron, Tauri, GTK, Qt) on the Container's on-demand X11 desktop via noVNC.
- Run scheduled tasks or webhook-triggered agent runs that wake the Environment on demand and scale back down when idle.

## Personas

| Persona                                 | Cares about                                                                                               | Challenge                                                                             | Value we promise                                                                                                         |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| T3 Code power user                      | Staying inside stock T3 Code (web, desktop, mobile) with full thread, diff, worktree, and approval parity | Local T3 stops when the laptop sleeps and cannot run unattended cloud turns           | Stock clients connect natively to a persistent Cloud Environment with local parity out of the box                        |
| Multi-agent builder / platform engineer | Model and harness freedom, credential isolation, predictable infra cost, zero telemetry                   | Hosted cloud agents lock you to one vendor, mark up compute, and hold your keys/repos | Run 6 agents in your own Cloudflare account for ~$5-$10/mo at light-to-moderate use, with sealed keys and zero analytics |
| Mobile / async developer                | Reviewing runs, answering questions, and triggering work away from the desk                               | SSH/tmux on a VPS is painful on a phone and always-on VMs waste money                 | Native T3 mobile + T3 Connect push notifications, plus Containers that start on demand and stop when idle                |

## Problems & Pain Points

**Core problem:** Local coding agents stop when you close your laptop and compete for local CPU and RAM, while hosted cloud-agent SaaS products lock you into one vendor, charge steep monthly markups, and force you out of your T3 Code workflow.
**Why alternatives fall short:**

- **Local-only T3 Code / local CLIs:** Die when the laptop sleeps, burn local CPU/battery on parallel runs, and cannot wake up for scheduled jobs or webhooks.
- **Hosted cloud coding agents (Codex Cloud, Claude Code Web, Cursor Background Agents, Devin):** Each locks you to one agent/vendor, runs on vendor-owned infra with vendor telemetry, adds platform pricing or opaque limits, and fragments your workflow outside T3 Code.
- **DIY VPS + SSH/tmux/Tailscale:** Always-on server cost and patching, poor mobile UX, no durable turn recovery across restarts, no built-in credential broker, and manual wiring for previews, MCP servers, and X11.

**What it costs them:** Stalled runs whenever you step away from your desk, paying for multiple overlapping cloud-agent subscriptions or idle VMs, or spending weekends maintaining brittle remote dev boxes.
**Emotional tension:** Wanting always-available cloud agents without surrendering infra ownership, key hygiene, or the stock T3 Code interface.

## Competitive Landscape

**Direct:** DIY VPS deployments of `t3code` (always-on Linux box, pay for idle compute, no Durable Object turn recovery or sealed credential isolation, manual updates).
**Secondary:** Hosted cloud coding agents (Claude Code on the web, OpenAI Codex Cloud, Cursor Background Agents, GitHub Copilot Coding Agent, Devin) — lock you to one agent family, sit outside T3 Code's stock clients, keep your code and tokens on third-party infrastructure, and charge SaaS pricing.
**Indirect:** Remote dev sandboxes (Coder, Ona/Gitpod, DevPod, Fly Sprites, raw Hetzner/DO VPS) — give you a remote VM or IDE rather than a native T3 Code Environment with durable agents, mobile push approvals, model relay isolation, and unified multi-agent orchestration.

## Differentiation

**Key differentiators:**

- **Stock T3 Code clients, unmodified:** Pair the stock web, desktop, and mobile apps and keep threads, diffs, worktrees, terminals, plan mode, fork/rollback, scheduled tasks, and webhooks.
- **Your own Cloudflare account and bill:** Runs on Cloudflare Workers Paid + Durable Objects (with WebSocket hibernation) + on-demand Containers. ~$5.87/mo light, ~$9.85/mo moderate in the published cost model, plus zero product analytics (PostHog telemetry disabled by managed policy).
- **6 agents in one Environment:** Pi Durable (runs in Durable Objects and survives Environment restarts mid-turn) plus Codex, Claude Code, OpenCode, Antigravity, and Pi CLI in on-demand Containers.
- **Strict credential boundaries + ToS-aware auth:** API keys stay sealed in the Environment DO and are swapped at the Model relay outside the Container. Vendor plans that forbid OAuth proxying (Claude Pro/Max, Antigravity OAuth) sign in directly through the unmodified CLI in a short-lived Auth runner Container; OpenCode Console / OpenCode Go sign in directly through the Environment DO's OAuth broker with the unmodified CLI (no Auth runner Container). GitHub access uses per-repo GitHub App tokens.
- **Real visual verification:** Live Container browser previews for web apps AND an on-demand X11 Container desktop (`agent-desktop` + noVNC) for Electron, Tauri, GTK, and Qt apps.
- **Laptop link + phone push:** Bidirectional Peer links between your Laptop Environment and Cloud Environment, plus publish-only T3 Connect notifications to your phone.
- **Clean upstream tracking:** `t3code` stays a pinned submodule changed by Layer, Shadow, then Patch, with automated t3code bump PRs, in-place CLI updates via the Base Builder, and in-app server Update buttons when an update target is configured.

**How we do it differently:** Instead of building a hosted multi-tenant SaaS or wrapping a VPS, t3flare splits T3 Code into two Cloudflare Workers (an Environment DO control plane and an Agents worker managing Durable Sessions and on-demand Workspace Containers) that each Owner deploys to their own account.
**Why that's better:** Compute scales to zero when idle, secrets stay outside Containers, there is no vendor markup or telemetry, and you keep the stock T3 Code apps you already use.
**Why customers choose us:** They already like T3 Code and want real cloud agents they control end to end, with transparent Cloudflare pricing and multi-agent flexibility.

## Objections

| Objection                                                                          | Response                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "Deploying Cloudflare Workers, Access, Containers, and a GitHub App sounds heavy." | `github-app:setup` registers the GitHub App, one `dev.env` holds your Deployment settings, `alchemy` deploys Workers, Containers, and Access (and custom domain + rate limits when `T3FLARE_DOMAIN` is set) in one command, and `ci:setup` wires GitHub Actions auto-deploy (and in-app Updates when `T3FLARE_UPDATE_REPO` is set).       |
| "Is this official or supported by T3?"                                             | No. It is an independent MIT project by Ian Pascoe (Spirit-Led Software LLC), built on pinned `t3code`, maintained best-effort. Do not file t3flare issues on `t3code`.                                                                                                                                                                   |
| "Will Cloudflare Containers rack up a surprise bill?"                              | Containers start on demand and stop when idle. The published cost model in `docs/cost.md` is ~$5.87/mo light and ~$9.85/mo moderate (mostly the $5 Workers Paid base), and EnvironmentDO WebSocket hibernation cuts idle DO duration further.                                                                                             |
| "Will upstream t3code updates constantly break it?"                                | `t3code` is pinned to a chosen track (`stable` or `nightly`), modified by Layer then Shadow then Patch, and an automated bump job tests new releases before opening a PR.                                                                                                                                                                 |
| "Is it safe to put API keys and repo access in cloud Containers?"                  | API keys never enter a Container (the Model relay swaps a per-process handle outside it). GitHub tokens are minted per repo via your own GitHub App, and admin routes sit behind Cloudflare Access for your email alone.                                                                                                                  |
| "Does this violate Claude/Google/OpenAI subscription ToS?"                         | API keys are the primary supported path. For vendor plans, Claude Code and Antigravity run unmodified CLIs direct to their vendor via CLI sign-in, and OpenCode Console / OpenCode Go signs in via direct device OAuth brokered by the Environment DO; `docs/model-endpoints.md` quotes vendor terms verbatim so you decide for yourself. |

**Anti-persona:**

- Developers who want a 1-click hosted SaaS with an SLA and customer support queue.
- Multi-user teams needing org RBAC, shared workspaces, or per-seat billing (t3flare is single-Owner by design).
- People who do not use T3 Code or do not want to run a Cloudflare Workers Paid account and local Docker for image builds.

## Switching Dynamics

**Push:** Local agents die when the laptop closes, parallel runs peg local CPU/RAM, and hosted cloud agents lock you into one vendor or charge high SaaS markups.
**Pull:** Stock T3 Code clients (including mobile push), ~$5-$10/mo self-hosted Cloudflare cost, 6 built-in agents, sealed credentials, live previews + X11 desktop, and laptop Peer links.
**Habit:** Local T3 Code and terminal CLIs already work with zero setup whenever you are at your desk.
**Anxiety:** Initial setup friction (Cloudflare Paid + Access + GitHub App + Docker), fear of surprise cloud bills, and hesitation around an experimental single-maintainer project tracking upstream `t3code`.

## Customer Language

**How they describe the problem:**

- (Pending verbatim quotes from community replies, Discussions, and DMs)

**How they describe us:**

- "T3 Code cloud agents running within your own cloudflare account." (Nov 20, 2026 X launch post)

**Words to use:** self-hosted, your own Cloudflare account, stock T3 Code clients, Cloud Environment, Durable agents, on-demand Containers, Model endpoints, Peer link, Container desktop, local parity.
**Words to avoid:** "official T3 cloud" (not affiliated with T3 Tools Inc.), "AI-powered" / "seamless" / "revolutionary" (hype), "platform" / "enterprise" (single-Owner dev tool), "VM" or "sandbox" when referring to a `Workspace` or `Container` (follow `GLOSSARY.md`).
**Glossary:** Canonical terms live in `GLOSSARY.md` (`Owner`, `Deployment`, `Cloud Environment`, `Laptop Environment`, `Workspace`, `Container`, `Model endpoint`, `Peer link`, `Container desktop`, `CLI sign-in`).

## Brand Voice

Built from Ian's voice (`ian-voice`) and the repo's docs (`README.md`, `docs/cost.md`, `docs/model-endpoints.md`):

| Attribute                         | Means                                                                                                 | Doesn't mean                                 | Example line                                                                                                                                                                  |
| --------------------------------- | ----------------------------------------------------------------------------------------------------- | -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Mechanism-first                   | Lead with how it works, real numbers, and concrete failure modes                                      | Marketing adjectives or vague promises       | "At light and moderate use the bill is almost all of Cloudflare's $5 Workers Paid minimum."                                                                                   |
| Plainly honest about scope        | State experimental status, vendor terms, and non-affiliation upfront                                  | Underselling real engineering or apologizing | "Experimental. t3flare is one Maintainer's working Deployment, published so others can run their own."                                                                        |
| Builder-to-builder                | Direct, clean sentences, zero fluff, zero emojis on public/dev surfaces                               | Stiff corporate copy or casual text slang    | "Every model call goes to a Model endpoint you add, with its key held by the Environment, never by a Container."                                                              |
| Clean punctuation & zero AI tells | Periods, commas, parentheses for caveats; zero em-dashes, en-dashes, semicolons, or contrast gimmicks | Choppy bullet soup                           | "Your laptop's T3 Code can delegate a task to a cloud agent and follow it, and a phone notification through T3 Connect tells you when a cloud run finishes or waits for you." |

**Tone by context:**

- Support / Issues: Direct, pragmatic, answer first with concrete steps and exact commands.
- Launch: Specifics carry the energy (what shipped, architecture, cost numbers, short video/demo). Never hype.
- Errors / Docs: State what failed, the limit name/value, and where to change it.
- Social (X, HN, Reddit, Discord): Founder voice, problem-then-mechanism narrative, honest about current tradeoffs and experimental status.
- Outreach / DMs: Short, peer-to-peer, anchored in why you are messaging them, tiny or zero ask.

**Terms we own:** Cloud Environment, Pi Durable, Model relay, Container desktop, Peer link, local parity.
**Never use (and why):**

- "Seamless" / "effortless" / "game-changer" (hype that clashes with experimental honesty).
- "Official" / "T3 Cloud" (misstates independence from T3 Tools Inc.).
- Em-dashes, en-dashes, semicolons, or "it's not X, it's Y" (violates Ian's voice).

## Proof Points

**Metrics:**

- ~$5.87/mo light use, ~$9.85/mo moderate use on Cloudflare Workers Paid (`docs/cost.md`, before WebSocket hibernation savings)
- 6 built-in agent runtimes (Pi Durable, Codex, Claude Code, OpenCode, Antigravity, Pi CLI)
- 55 Architecture Decision Records (`docs/adr/`)
- 0 analytics/telemetry events sent (PostHog disabled via managed policy)
- 18s cold Claude Code first-prompt response after Container stop (`docs/cost.md`)
- 14 GitHub stars, 3 forks on `spiritledsoftware/t3flare` (as of 2026-12-08)

**Customers / Deployers:**

- Used daily as the Maintainer's own working Deployment

**Testimonials:**

- (None captured yet)

**Value themes:**

| Theme                   | Proof                                                                                                                                            |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Own your stack & bill   | Runs in your Cloudflare account; ~$5-$10/mo light-to-moderate (`docs/cost.md`); MIT license                                                      |
| Real security & privacy | Sealed keys outside Containers (`ADR-0016`, `ADR-0034`); per-repo GitHub App tokens (`ADR-0013`); Cloudflare Access; zero telemetry (`ADR-0023`) |
| Full T3 Code parity     | Stock web/desktop/mobile clients, worktrees, diffs, terminals, previews, X11 Container desktop (`ADR-0050`), Peer links, T3 Connect phone push   |

## Goals

**Business goal:** Grow self-hoster adoption and contributor feedback, build GitHub stars and developer audience for Ian Pascoe / Spirit-Led Software LLC, drive GitHub Sponsors (`@ian-pascoe` / `@spiritledsoftware`), and get t3flare onto the T3 and Cloudflare communities' radar.
**Conversion action:** Star `spiritledsoftware/t3flare`, watch the demo, deploy a test Stage, or engage in GitHub Discussions.
**Current metrics (2026-12-08):**

- GitHub: 14 stars, 3 forks
- Nov 20, 2026 X launch post (`@ianpascoe_`): 1 like, 72 views (small account cold-start)
- Hacker News: account currently throttled and under appeal (hold Show HN until appeal clears)

## Learnings

_Decisions and tested lessons. Newest first. Keep it to about 20 active entries._

| Date       | Learning                                                                                                                                                                                                                                                      | Evidence                                                                        | Applies to     | Status |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | -------------- | ------ |
| 2026-12-08 | Cold-posting a short one-liner from a small X account does not get organic reach even when tagging large accounts; distribution needs borrowed-audience channels (T3/Cloudflare Discords, Reddit, peer DMs, directories) and substantive technical artifacts. | Nov 20, 2026 X launch post tagging `@theo` and `@t3dotcodes`: 72 views, 1 like. | social, launch | watch  |

## Changelog

_Newest first. One line per revision: what changed and why._

- v1 (2026-12-08) — Initial context auto-drafted from repository docs, ADRs, GitHub metadata, and Nov 20 X launch baseline.
