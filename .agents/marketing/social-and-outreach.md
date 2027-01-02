# X Follow-Up Posts and Targeted Peer Outreach

All drafts below follow Ian's public plain-text voice rules: normal paragraphs, bare tool names, zero Markdown backticks, zero bullet lists, zero emojis, and zero em-dashes, en-dashes, or semicolons.

For a small X account, **peer DMs and substantive replies to relevant threads will outperform cold standalone posts by an order of magnitude.** Use the standalone X posts as concrete artifacts you can also point people to (and attach native video longer than 8 seconds or a crisp screenshot to every post that carries a link so X renders native media instead of a bare link card).

---

## Part 1: Follow-Up X Posts (Space 3 to 5 Days Apart)

### Post 1: The Full Technical Update (Flagship Artifact)

**Media to attach:** A 15 to 30 second screen recording showing stock T3 Code (desktop or mobile) running a cloud agent turn, or the updated demo clip from README.
**Post timing:** When you can stay online for 30 minutes to reply.

> Running coding agents on my laptop died every time I closed the lid, and hosted cloud agents lock you to one vendor and mark up the bill. I built t3flare to run a self-hosted T3 Code environment inside my own Cloudflare account for about $6 to $10 a month.
>
> Stock T3 web, desktop, and mobile apps connect straight to it and run Pi Durable (in Durable Objects) and Claude Code, Codex, OpenCode, Antigravity, and Pi CLI (in on-demand Containers). API keys stay sealed outside the Container, idle WebSockets hibernate at the edge, and zero telemetry leaves your account.
>
> MIT licensed and unofficial: https://github.com/spiritledsoftware/t3flare

**Reply 1 (post right after, only if you want a concrete pointer):**

> Cost audit and all 55 architecture decisions are in the repo (docs/cost.md and docs/adr). It is still experimental and requires Cloudflare Workers Paid with Containers, Access, a GitHub App, and local Docker to build your own image.

---

### Post 2: The X11 Container Desktop Hook (High DM-Share Potential)

**Media to attach:** A 15 to 25 second screen recording of an agent calling agent-desktop and driving a real GUI app inside a Cloudflare Container while you watch and click it live over noVNC in a T3 preview tab.

> Coding agents can now build and test native Electron, Tauri, and GTK apps inside a Cloudflare Container while you watch live in a browser tab.
>
> In t3flare, each Workspace Container ships with Xvfb, openbox, AT-SPI, and noVNC that stay completely off until an agent runs agent-desktop. Nothing extra runs when you are just editing backend code, and when the Container goes idle the whole desktop tears down with it.
>
> Code and docs: https://github.com/spiritledsoftware/t3flare/blob/main/docs/container-desktop.md

---

### Post 3: The Durable Object WebSocket Hibernation Story (Cloudflare Builders Angle)

**Media to attach:** Screenshot of the before/after Durable Object GB-s graph from your Cloudflare dashboard (if clean and credential-free) or a clean diagram of the 1012 wake flow.

> Leaving one browser tab open overnight was keeping our Cloudflare Durable Object awake 24/7 and burning 11,059 GB-s a day (about 332k GB-s a month for a single idle user).
>
> Moving t3flare onto the DO WebSocket Hibernation API fixed it without writing a custom Effect RPC re-subscribe layer. Edge auto-pong answers the 5s ping frames without waking the DO, idle background activity polls get answered in place with zero SQLite writes, and a real wake closes hibernated sockets with RFC 6455 code 1012 so stock T3 Code clients reconnect cleanly.
>
> Full writeup in ADR-0002: https://github.com/spiritledsoftware/t3flare/blob/main/docs/adr/0002-the-environment-is-one-durable-object-and-clients-connect-over-a-plain-websocket.md

---

### Post 4: The Sealed Credential / ToS-Aware Auth Story (Security + Multi-Agent Angle)

**Media to attach:** A simple 1-image architecture graphic showing Environment DO -> Model relay (API keys) vs. ephemeral Auth runner Container (Claude / Antigravity direct CLI sign-in).

> Putting raw API keys in a cloud Container means any bash command a coding agent runs can read them. In t3flare, API keys stay sealed inside the Environment Durable Object and get swapped at a Model relay outside the Container using a per-process handle.
>
> For Claude Pro/Max and Google Antigravity OAuth (where vendor terms forbid third-party OAuth proxying), the unmodified CLI signs in directly through a short-lived Auth runner Container instead. Same stock T3 Code UI, clean boundaries for every provider.
>
> Details in ADR-0051: https://github.com/spiritledsoftware/t3flare/blob/main/docs/adr/0051-antigravity-and-cli-sign-ins-run-the-unmodified-cli-direct-to-its-vendor.md

---

## Part 2: Targeted Peer DMs (Highest Leverage for a Small Account)

Send these one by one as real engineer-to-engineer notes, not copy-paste blasts. Customize the opening reference if they posted something recent you just read.

### 1. Thomas Gauvin (`@thomasgauvin`, Senior PM, Cloudflare Containers / Agents)

> Hey Thomas, read your post on rebuilding Cloudflare Containers for agent sandboxes and wanted to share a production build we have been running daily on top of it.
>
> I built t3flare, an open-source self-hosted cloud environment for T3 Code that runs Durable Object sessions, on-demand Workspace Containers from Base snapshots, DO WebSocket hibernation with edge auto-pong, and an on-demand X11 noVNC desktop inside the Container: https://github.com/spiritledsoftware/t3flare
>
> Light-to-moderate use is landing around $6 to $10 a month on standard-3. If your team ever wants real-world feedback on Container snapshot lifecycle limits (like listing or deleting snapshots from test builds) or DO hibernation edge cases, happy to share what we hit.

### 2. Mike Nomitch (Principal PM, Cloudflare Containers / Sandboxes)

> Hey Mike, I have been building and daily-driving an open-source cloud coding-agent harness on Cloudflare Containers and Durable Objects called t3flare: https://github.com/spiritledsoftware/t3flare
>
> It pairs the stock T3 Code web, desktop, and mobile apps to your own Cloudflare account and spins up Containers on demand from Base snapshots to run Claude Code, Codex, OpenCode, Antigravity, and Pi (plus an X11 desktop over noVNC for GUI app testing). Thought your team might find the real cost audit (docs/cost.md) and snapshot notes useful since we are pushing Containers pretty hard in daily use.

### 3. Sam Goodwin (`sam-goodwin`, Creator of Alchemy)

> Hey Sam, wanted to share a pretty hefty real-world Alchemy deployment we have been running in production.
>
> t3flare uses Alchemy to deploy a self-hosted T3 Code cloud coding-agent stack to any user's own Cloudflare account (Workers, Durable Objects, Containers, Cloudflare Access, plus a custom domain and zone rate limits when T3FLARE_DOMAIN is set, plus a second stack that provisions GitHub Actions environments and tokens): https://github.com/spiritledsoftware/t3flare
>
> Being able to keep every owner's settings outside the repo and deploy throwaway test Stages with one command has been huge for our workflow. Feel free to point to apps/environment/alchemy.run.ts if you ever want another multi-Worker plus Containers reference example.

### 4. Mario Zechner (`@badlogicgames`, Creator of Pi)

> Hey Mario, built a self-hosted cloud coding-agent setup on Cloudflare called t3flare that uses pi-ai and the pi CLI heavily: https://github.com/spiritledsoftware/t3flare
>
> We run a durable pi agent directly inside Cloudflare Durable Objects (survives Environment restarts mid-turn and only wakes a Linux Container when it needs bash or git) alongside the pi CLI, Codex, Claude Code, OpenCode, and Antigravity inside Containers. Thought you might get a kick out of seeing pi-ai running durable turns on Durable Objects.

### 5. T3 Code Maintainers (X DM or GitHub/Discord Peer Note)

> Hey [Name], I have been building an unofficial self-hosted Cloudflare environment for stock T3 Code clients (web, desktop, mobile) called t3flare: https://github.com/spiritledsoftware/t3flare
>
> We keep t3code pinned as an untouched submodule and layer over it so we track upstream releases cleanly. One real thing we caught from production telemetry while adding WebSocket hibernation: backgroundActivityReporter.ts in the web client sends server.reportClientActivity on a timer even on hidden tabs (every 25s when we found it; upstream moved it to 75s in the pinned v0.1.18), which was keeping our Durable Object awake 24/7 (~332k GB-s a month). Figured I would share both the project and that finding in case throttling hidden-tab polls makes sense upstream.

---

## Part 3: Lightweight Daily X Routine (15 Minutes/Day While Growing a Small Account)

1. Reply substantively (with real engineering experience, not "great post") to 3 to 5 posts a day from people talking about T3 Code, Cloudflare Containers, Durable Objects, Alchemy, Claude Code, Codex, or self-hosted coding agents.
2. Only drop a link to `t3flare` when someone explicitly asks how to run cloud agents on Cloudflare, run T3 Code remotely, or isolate agent API keys.
3. Keep your X profile bio sharp and pin Post 1 once you publish it with a fresh demo clip so every profile click from your replies converts into a GitHub visit or follow.
