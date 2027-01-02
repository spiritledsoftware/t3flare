# Directories, Awesome Lists, and Discovery Shortlist

## Readiness and Triage

t3flare is an experimental, MIT-licensed, self-hosted GitHub repository (not a hosted SaaS with a dedicated marketing site, pricing page, or SLA). Per the directory triage rules:

- **Focus on:** High-signal GitHub awesome lists and open-source developer directories where Cloudflare, Claude Code, and AI-agent builders actively browse.
- **Skip for now:** B2B SaaS review sites (G2, Capterra, TrustRadius), paid/badge-swap indie launch directories, and Product Hunt (unless you later build a standalone landing page and want a coordinated launch day).
- **Check eligibility carefully:** `awesome-selfhosted/awesome-selfhosted` generally rejects software that requires a proprietary cloud platform (Cloudflare Workers Paid + Containers) rather than a self-hosted Linux server. Do not waste a PR there when `theoephraim/awesome-cloudflare-selfhosted` is an exact fit.

---

## Listing Kit (Reusable Facts and Length-Limited Copy)

- **Name:** `t3flare`
- **URL:** `https://github.com/spiritledsoftware/t3flare`
- **License:** MIT
- **Category:** Self-hosted cloud coding agent environment (Cloudflare Workers + Durable Objects + Containers)
- **40 chars:** `Self-hosted T3 Code agents on Cloudflare`
- **60 chars:** `Self-hosted T3 Code cloud coding agents on Cloudflare`
- **100 chars:** `Self-hosted T3 Code cloud Environment on your Cloudflare account with Durable Objects and Containers`
- **160 chars:** `Run Claude Code, Codex, OpenCode, Antigravity, and Pi in your own Cloudflare account using the stock T3 Code web, desktop, and mobile clients. MIT, zero telemetry.`

---

## Priority Submission Queue (Unique Copy Per List)

_Before opening any PR or issue, verify the repo's `CONTRIBUTING.md` and latest merged PRs, and do not auto-submit without explicit approval._

### 1. `theoephraim/awesome-cloudflare-selfhosted` (Highest Fit)

- **Stars:** 1,429 | **Active:** Yes (pushed Dec 2026)
- **How to submit:** Open an issue using `https://github.com/theoephraim/awesome-cloudflare-selfhosted/issues/new?template=add-entry.yml` (3 fields, no PR needed; the repo audits your license and deploy config automatically).
- **Category:** `Developer tools`
- **Tailored entry copy ("What it replaces"):**
  `Hosted cloud coding agents (Codex Cloud, Claude Code Web, Cursor Background Agents): self-hosted T3 Code cloud Environment running Pi Durable, Claude Code, Codex, OpenCode, Antigravity, and Pi CLI in your own Cloudflare account with Durable Objects, on-demand Containers, Access, and zero telemetry.`

### 2. `zhuima/awesome-cloudflare`

- **Stars:** 15,670 | **Active:** Yes (pushed Nov 2026)
- **How to submit:** PR to `README.md` (check `CONTRIBUTING.md` and section ordering first).
- **Tailored entry copy:**
  `[t3flare](https://github.com/spiritledsoftware/t3flare) - Self-hosted T3 Code cloud coding-agent environment on Cloudflare Workers, Durable Objects (with WebSocket hibernation), Containers, and Access.`

### 3. `hesreallyhim/awesome-claude-code`

- **Stars:** 59,634 | **Active:** Very active (pushed Dec 2026)
- **How to submit:** Check the repo's submission template (`CONTRIBUTING.md` / `.github/ISSUE_TEMPLATE/` — many entries go via a structured PR or data file rather than hand-editing `README.md`).
- **Tailored entry copy (Claude Code angle):**
  `Self-hosted Cloudflare environment that runs Claude Code (via direct CLI sign-in or sealed API keys outside the Container) alongside Codex, OpenCode, Antigravity, and Pi, driven from the stock T3 Code web, desktop, and mobile clients.`

### 4. `e2b-dev/awesome-ai-agents`

- **Stars:** 31,247 | **Active:** Yes (pushed Dec 2026)
- **How to submit:** PR matching existing entry formatting in `README.md`.
- **Tailored entry copy (Multi-agent / infrastructure angle):**
  `Self-hosted multi-agent coding environment on Cloudflare Durable Objects and on-demand Containers that pairs with the stock T3 Code clients, runs 6 coding agents (Pi Durable, Claude Code, Codex, OpenCode, Antigravity, Pi CLI), and includes browser previews plus an on-demand X11 Container desktop.`

### 5. `AlternativeTo` (Free Dev/OSS Listing, Optional)

- **Route:** Web form (`https://alternativeto.net`, requires account login).
- **Alternatives to tag:** OpenAI Codex Cloud, Cursor, Devin, Gitpod/Ona.
- **Tailored description:**
  `t3flare is an MIT-licensed self-hosted cloud environment for T3 Code that deploys into your own Cloudflare account. Connect the unmodified T3 Code web, desktop, and mobile apps to run Pi Durable (in Durable Objects) and Claude Code, Codex, OpenCode, Antigravity, and Pi CLI (in on-demand Cloudflare Containers) with sealed API keys, per-repo GitHub App tokens, browser previews, an X11 desktop over noVNC, and zero product analytics.`

### 6. `punkpeye/awesome-mcp-clients` (Secondary Fit)

- **Stars:** 6,654 | **Active:** Moderate (pushed Jun 2026)
- **Why secondary:** Only submit if you want to highlight the isolated MCP Worker + stock MCP gateway + Settings MCP server angle. Lower priority than #1 through #4.

---

## Submission Tracker

| Target                                                   | Route                                               | Status                          | Date       | Link / PR / Issue                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Notes                                                                                                                                |
| -------------------------------------------------------- | --------------------------------------------------- | ------------------------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `zhuima/awesome-cloudflare` (15.7k stars)                | GitHub Issue                                        | submitted (pending review)      | 2026-12-08 | https://github.com/zhuima/awesome-cloudflare/issues/341                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Submitted in `其他 / Others` alongside `Eden` and `Myrel`                                                                            |
| `theoephraim/awesome-cloudflare-selfhosted` (1.4k stars) | GitHub Web UI Issue Form (`add-entry.yml`)          | needs_human (1-click prefilled) | 2026-12-08 | [Prefilled form](https://github.com/theoephraim/awesome-cloudflare-selfhosted/issues/new?template=add-entry.yml&title=Add%3A+spiritledsoftware%2Ft3flare&repo=https%3A%2F%2Fgithub.com%2Fspiritledsoftware%2Ft3flare&name=t3flare&category=Developer+tools&summary=Hosted+cloud+coding-agent+alternative+%28Codex+Cloud%2C+Claude+Code+Web%29+running+T3+Code+and+6+agents+in+your+own+Cloudflare+account+with+Durable+Objects%2C+Containers%2C+and+Access.&notes=I+am+the+maintainer+of+t3flare.+MIT+licensed%2C+deployed+via+Alchemy+%28apps%2Fenvironment%2Falchemy.run.ts%29+with+Workers%2C+Durable+Objects+%28WebSocket+hibernation%29%2C+Containers%2C+Base+snapshots%2C+and+Cloudflare+Access.)                                                                                   | Web UI required so GitHub attaches the `submission` label that triggers `add-entry.yml` bot (`alchemy.run.ts` explicitly supported!) |
| `hesreallyhim/awesome-claude-code` (59.6k stars)         | GitHub Web UI Issue Form (`recommend-resource.yml`) | needs_human (1-click prefilled) | 2026-12-08 | [Prefilled form](https://github.com/hesreallyhim/awesome-claude-code/issues/new?template=recommend-resource.yml&display_name=t3flare&category=Providers%2C+Runtime+%26+Integration+Infrastructure&link=https%3A%2F%2Fgithub.com%2Fspiritledsoftware%2Ft3flare&author_name=Ian+Pascoe&author_link=https%3A%2F%2Fgithub.com%2Fian-pascoe&description=Self-hosted+Cloudflare+environment+for+running+Claude+Code+%28via+direct+CLI+sign-in+in+a+short-lived+Auth+runner+Container+or+sealed+Anthropic+API+keys+outside+the+Container%29+alongside+Codex%2C+OpenCode%2C+Antigravity%2C+and+Pi+in+on-demand+Containers.+Connects+to+the+stock+T3+Code+web%2C+desktop%2C+and+mobile+clients+with+browser+previews%2C+an+on-demand+X11+Container+desktop%2C+and+T3+Connect+phone+notifications.) | Repo explicitly forbids `gh` CLI and requires human Web UI submission; check first 5 boxes only (leave box 6 honeypot unchecked)     |
| `e2b-dev/awesome-ai-agents` (31.2k stars)                | GitHub PR                                           | skipped                         | 2026-12-08 | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Skipped: 2,200+ unmerged open PRs, 0 new agent additions merged in 6 months                                                          |
| `AlternativeTo`                                          | Web form                                            | pending                         | —          | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Needs human login                                                                                                                    |
| Show HN                                                  | `news.ycombinator.com/submit`                       | blocked (appeal)                | —          | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Fire when HN throttle clears                                                                                                         |
