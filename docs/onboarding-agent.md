# t3flare Agent Onboarding Runbook

Walk the Owner from a cloned fork to a deployed, paired, personalized `prod` Cloud Environment in two phases (~8–10 minutes total).

## Operating Rules

- **Secrets stay out of chat.** When an API key or optional Cloudflare API token is needed, collect it via `request_secret({ delivery: "file" })` in T3 Code and pass the file path (`--api-key-file` / `--token-file`). Outside T3 Code, direct the Owner to the CLI's hidden TTY prompt or `--token-file` / `--api-key-file`.
- **Repo root only.** Run `pnpm` and `vp` from the repository root, never inside `t3code/`.
- **Idempotent CLI.** Every `pnpm onboard <step>` command is safe to re-run and supports `--non-interactive --json` (machine JSON on stdout, human progress on stderr).

---

## Phase A — Deploy & Pair `prod` (~5 min)

Execute steps 1–6 in order. Do not advance past a failed step until its blocker is resolved.

### 1. Preflight

```sh
pnpm onboard preflight --json
```

Verifies `git`, `gh` auth, Node 26, pnpm 12, running Docker daemon, clean `main` branch, `t3code` submodule + release tags (auto-fetching tags if missing), and absence of nested `t3code/node_modules`.

- **Done when:** every preflight check reports passing. If Docker is stopped or `gh` is unauthenticated, guide the Owner to start/sign in and re-run.

### 2. Cloudflare Auth & Account Probes

```sh
pnpm onboard auth --non-interactive --json
```

- If a valid Alchemy `default` profile already exists, this skips login and runs account probes directly.
- Otherwise, `auth` starts Cloudflare's RFC 8628 OAuth device flow and emits a clickable verification URL and code. Present the URL and code to the Owner so they can approve in one browser click while the command polls.
- **Non-TTY agent shells:** `auth` blocks while polling for browser approval without auto-opening a browser; stream or read stderr immediately to surface the clickable URL and code.
- **Fallback (headless / restricted OAuth):** collect a Cloudflare API token via `request_secret({ delivery: "file" })` and run `pnpm onboard auth --token-file <path> --non-interactive --json`.
- **Account probes:** confirm Workers Paid / Containers (`/containers/me`), Zero Trust Access (`/access/organizations` — if uninitialized, share `https://one.dash.cloudflare.com/` for one-time team creation), and a `workers.dev` subdomain (allow registration on `404`).
- **Done when:** `auth` exits 0 with a valid `default` profile and all required account capabilities ready.

### 3. Deployment Settings

```sh
pnpm onboard config
```

Auto-discovers `T3FLARE_WORKERS_DEV_SUBDOMAIN`, `T3FLARE_ACCESS_TEAM_DOMAIN`, and a suggested `T3FLARE_OWNER_EMAIL`; defaults `T3FLARE_T3_TRACK=stable` (`--track nightly` optional).

- Ask whether the Owner wants the default `workers.dev` host (fastest, zero DNS setup; upgradable anytime via `pnpm onboard domain <hostname>`) or a custom domain (`T3FLARE_DOMAIN`) in one of their Cloudflare zones.
- Pass `--non-interactive --json` with explicit flags (`--workers-dev-subdomain`, `--access-team-domain`, `--owner-email`, and `--domain <hostname>` or `--no-domain`) once confirmed, writing `~/.config/t3flare/dev.env` (`0600`).
- **Done when:** `~/.config/t3flare/dev.env` has all required Deployment settings.

### 4. GitHub App

```sh
pnpm onboard github-app
```

- Short-circuits immediately if valid app credentials and an active installation already exist.
- Otherwise, registers a GitHub App via the Manifest flow (default name `t3flare-<github-login>`), writes `T3FLARE_GITHUB_APP_ID` and `T3FLARE_GITHUB_APP_PRIVATE_KEY` to `~/.config/t3flare/dev.env` (`0600`), opens/prints the install URL, and polls automatically until any personal or org installation is active.
- **Non-TTY agent shells:** like `auth`, `github-app` blocks while polling for browser approval/installation without auto-opening a browser; stream or read stderr immediately to surface the clickable URL.
- **Done when:** the GitHub App is registered and installed on at least one account or organization.

### 5. Deploy `prod`

```sh
pnpm onboard deploy
```

Builds the web client, Workers, and Workspace Container image via local Docker and deploys `prod` to Cloudflare.

- **Done when:** deploy exits 0 and reports the live `prod` host (`https://<host>`).

### 6. Pair First Client

```sh
pnpm onboard pair
```

Calls `POST /_t3flare/pairing-token` (full `AuthAdministrativeClientScopes`, without arming bootstrap or invalidating existing sessions) and prints a clickable one-time `https://<host>/pair#token=<code>` URL.

- Present the clickable URL to the Owner to pair their browser/desktop client.
- For mobile or additional devices, note stock T3 Code's native QR screen (**Settings → Sharing & access**) or running `pnpm onboard pair` again.
- **Phase A done when:** `prod` is live and the Owner confirms their first client is paired.

---

## Phase B — Personalize & Day 2 (~3–5 min)

Run steps 1–3 in order, then run step 4 in parallel while `rebuild_base` executes in the cloud.

### 1. Wire `t3flare-settings` MCP

- **In T3 Code:** call `t3_mcp_server_update` with the bare MCP URL (never append `?elicitation_mode=`, which breaks OAuth discovery):

  ```json
  {
    "name": "t3flare-settings",
    "server": {
      "url": "https://<host>/_t3flare/mcp",
      "enabled": true
    }
  }
  ```

  Have the Owner complete the single browser OAuth click, then call `get_status` on `t3flare-settings` to verify the connection.

- **In Claude Code / Codex / other clients:** run `pnpm onboard personalize` (which prints copy-paste MCP snippets, including `claude mcp add --transport http t3flare-settings https://<host>/_t3flare/mcp`, Codex TOML, and Cursor) and use `pnpm onboard personalize` for step 3 below.
- **Done when:** `get_status` succeeds (T3 Code) or MCP snippets are delivered (other clients).

### 2. Model Access (3 Paths)

Ask the Owner which model access path(s) they want to configure:

1. **API key (Anthropic, OpenAI, Google, OpenRouter, or custom OpenAI-compatible):**
   - Collect the key via `request_secret({ delivery: "file" })` (never in chat), then run:
     ```sh
     pnpm onboard endpoint --preset <anthropic|openai|google|openrouter|custom> --api-key-file <path>
     ```
     (For `--preset custom`, also pass `--id <slug>` and `--base-url <url>`.)
   - This writes the Model endpoint directly to the live `prod` Environment DO via `/_t3flare/settings/api/endpoints` (sealed, survives redeploys) and does **not** duplicate the key into `dev.env` or CI secrets.
2. **Claude Pro/Max, Antigravity or OpenCode Console/Go direct CLI sign-in:**
   - Direct the Owner to **Settings → Providers** in their paired T3 client ([ADR-0051](adr/0051-antigravity-and-cli-sign-ins-run-the-unmodified-cli-direct-to-its-vendor.md)). Claude Pro/Max and Antigravity use the ephemeral Auth runner Container; OpenCode Console/Go completes an RFC 8628 device OAuth sign-in through the Environment DO's single-flight broker (no Auth runner Container).
   - Note that Pi Durable and automatic thread titles still benefit from an API-key Model endpoint.
3. **ChatGPT or GitHub Copilot subscription:**
   - Direct the Owner to `https://<host>/_t3flare/settings/endpoints` to complete subscription sign-in.

- **Done when:** at least one model path is active on `prod`.

### 3. Base Personalization & Opt-In Laptop Mirroring

Offer a **read-only** scan of the Owner's laptop toolchain and skills to mirror into their Cloud Environment's Base snapshot:

- Inspect `~/.config/mise/config.toml` (tool versions only) and local skills directories (skill names and sources only). Strictly exclude secrets, `.env` files, tokens, and private credentials.
- Present the proposed `globalMiseConfig`, `imageSetup`, and Environment skills for single-step Owner approval.
- Apply the approved changes:
  - **In T3 Code:** call `change_environment` and `change_skills` on `t3flare-settings`, then `rebuild_base`.
  - **Outside T3 Code:** apply via `pnpm onboard personalize` (e.g., `--skill <owner/repo>`, repeatable, plus `--global-mise-file`, `--image-setup-file`, and `--extension <id=on|off>`).
- **Done when:** `rebuild_base` is triggered in the cloud (or the Owner opts to skip personalization).

### 4. Parallel Work While `rebuild_base` Runs

While the Builder builds the Base snapshot in the cloud, offer both optional Day-2 items in parallel:

1. **Laptop ↔ Cloud Peer Link:**
   - In T3 Code, offer `t3_environment_link` (or `pnpm onboard pair --peer-link`) so the Laptop Environment and Cloud Environment can delegate tasks to each other.
2. **Day-2 GitHub Actions CI (`pnpm onboard ci`):**
   - Auto-detects the fork from `origin` (refusing `spiritledsoftware/t3flare` unless `--allow-canonical`), enables Actions on the fork, syncs repository variables/secrets and the `prod` GitHub environment, and runs `allow-actions-prs.ts`.
   - Explain the **default fork update workflow**: sync Canonical `spiritledsoftware/t3flare`'s `main` via GitHub's **Sync fork** button or `pnpm onboard sync`, and `deploy-prod.yml` deploys `prod` automatically.
   - Note that independent `bump.yml` + `land.yml` (in-app server Update buttons) are opt-in via `pnpm onboard ci --auto-bump` plus manual `land` environment setup ([ADR-0037](adr/0037-stock-clients-update-buttons-land-a-bump-the-do-dispatches-ci-which-proves-and-fast-forwards-main.md) §7).
   - If the fork is private, mention GitHub Actions minutes usage.

Once the Owner finishes (or declines) these items, check `get_status` and report when the Base snapshot is ready.

- **Phase B done when:** `get_status` confirms the Base snapshot is ready (if triggered) and all chosen Phase B items are complete.

---

## Day-2 Custom Domain Upgrade or Downgrade

Anytime after onboarding, switch `prod` between `workers.dev` and a custom domain in one command:

```sh
pnpm onboard domain t3.example.com    # upgrade workers.dev -> custom domain
pnpm onboard domain --remove          # downgrade custom domain -> workers.dev (--allow-host-change)
```

`domain` verifies Cloudflare zone ownership, updates `~/.config/t3flare/dev.env`, deploys `prod`, re-runs `pnpm onboard ci` if CI is configured, mints a fresh pairing link, and prints the updated `t3flare-settings` MCP URL.
