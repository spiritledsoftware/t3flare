# Owner-client redirect URIs live in EnvironmentDO and are synced to Cloudflare Access at deploy time

Status: accepted (owner, 2026-12-24). Facts:
[`docs/research/settings-oauth-redirect-uris-facts.md`](../research/settings-oauth-redirect-uris-facts.md). Refines
[ADR-0036](0036-owner-clients-reach-the-settings-server-at-t3flare-mcp-behind-an-access-application-of-its-own.md)
(the non-loopback redirect allowlist is seeded from `SETTINGS_OAUTH_REDIRECT_URIS` and editable on the Settings page).

Cloudflare Access enforces `SettingsAccess`'s managed OAuth DCR redirect allowlist (`allowed_uris`) at the edge before
requests reach the Environment Worker, and Alchemy's `deploy-prod.yml` reconciles `SettingsAccess` on every deploy.
Editing Owner-client redirect URIs from `/_t3flare/settings/settings-server` without putting an account-wide Cloudflare
Access API token inside the Worker runtime works by storing the list in `EnvironmentDO` and pulling it at deploy time:

1. **Seeded DO KV storage, no env var.** `EnvironmentDO` stores the full non-loopback redirect allowlist in DO KV
   (`redirectUrisStore` on `this.ctx.storage.kv`, key `t3flare:settings:redirect-uris`) with
   `{ uris, revision, appliedUris, appliedRevision }` and optimistic concurrency (`expectedRevision`, `409 Conflict`). Absence of the key resolves to the seeded defaults
   (`SETTINGS_OAUTH_REDIRECT_URIS`, `revision: 0`, `appliedRevision: 0`); any save writes explicitly so `uris: []`
   ("loopback only") is preserved and never re-seeded. Loopback (`allowAnyOnLocalhost` and `allowAnyOnLoopback`) stays
   always on.
2. **Settings page only, never an MCP tool.** Only the Owner-only Settings page (`/_t3flare/settings/settings-server`,
   behind `/_t3flare` Access + `Origin` + `Sec-Fetch-Site` + CSRF) and the stage admin API (`service-token` +
   `T3FLARE_ADMIN_TOKEN`) can read or change redirect URIs. There is no tool on the Settings server MCP because redirect
   URIs define the Access OAuth boundary for `/_t3flare/mcp` itself and saving restarts `prod`.
3. **Validation matches Cloudflare Access + ADR-0048.** One shared dependency-free validator allows exact `https://`
   URIs, `https://` paths ending in `/*` (empty query string, no other `*`, consequence stated once in the UI), and
   exact RFC 3986 custom-scheme URIs; rejects all `http://` URIs (tailored errors for loopback vs. cleartext web),
   fragments, userinfo, whitespace/control chars, and dangerous schemes; deduplicates preserving order; and bounds
   storage solely by `DO_VALUE_BYTES` (`storedValueProblem`), with no arbitrary per-URI length or count caps.
4. **Deploy-time sync inside `alchemy.run.ts` + post-deploy mark-applied in `stage.ts`.** Before declaring
   `SettingsAccess`, `alchemy.run.ts` checks Alchemy's `State` service for an existing `SettingsAccess`:
   - _Brand-new stage_ (absent from `State`): pass `SETTINGS_OAUTH_REDIRECT_URIS` directly.
   - _Steady-state stage_ (present in `State`, live `/_t3flare/settings/api/mcp/redirect-uris` answers `200`, including
     in Safe mode since `worker.ts` routes `/_t3flare/settings/*` directly to `EnvironmentDO.harness()`): re-validate
     and pass `allowedUris: [...uris]` in place (preserving `SettingsAccess.aud`), then write `{ revision, uris }` to a
     stage handoff file so `stage.ts` calls the service-token-only `POST /_t3flare/settings/api/mcp/redirect-uris/applied`
     after `alchemy deploy` succeeds (monotonically advancing `appliedRevision`/`appliedUris` across CI deploys, `main`
     pushes, and laptop deploys alike).
   - _First upgrade (`404`) or recovery (`5xx`, auth error, timeout)_: pass `allowedUris: undefined` so Alchemy's
     `mergeOAuthConfiguration` preserves Cloudflare's live `observed.allowedUris` untouched — never blocking a recovery
     deploy and never wiping saved URIs back to defaults.
5. **CI dispatch reuses `deploy-prod.yml` and existing permissions.** On CI-deployed `prod` (`T3FLARE_UPDATE_REPO` set),
   **Save & Deploy** saves to DO KV, records an in-flight deploy (`t3flare:settings:redirect-uris-deploy`), and dispatches
   `.github/workflows/deploy-prod.yml` with `{ stage: "prod", deploy_id }` using the existing
   `UPDATE_DISPATCH_GITHUB_PERMISSIONS` (`actions: "write"`, `metadata: "read"`). `deploy-prod.yml` uses optional
   `deploy_id` solely in `run-name` (`Deploy prod settings <deploy_id>`), leaving `land.yml`'s `Deploy prod <sha>`
   unchanged. Tracking settles lazily on `GET` / `POST` strictly when `run.status === "completed"` (15 min unlisted,
   unbounded queue wait, 60 min running). On laptop-deployed `prod` and throwaway stages without `T3FLARE_UPDATE_REPO`,
   **Save** writes directly to DO KV and prompts the Owner to run `stage.ts deploy <stage>`.

## Considered Options

- **Store in a GitHub Actions variable (`T3FLARE_SETTINGS_OAUTH_REDIRECT_URIS`) and pass via `deploy-prod.yml` + Worker env binding.** Rejected: environment-level variables require `environments: write` (which also grants `PUT`/`DELETE` on `prod` and `land` secrets), repository-level variables still add a new GitHub App permission (`actions_variables`) and a 5 KiB Cloudflare Workers env-var cap, and laptop-deployed stages would fall back to `dev.env` instead of editing in the UI.
- **Give the Environment Worker a Cloudflare `Access: Apps and Policies: Edit` API token.** Rejected: Cloudflare API tokens cannot be scoped to a single Access application (only account-wide), widening the Worker's blast radius and introducing drift against Alchemy's `SettingsAccess` resource.
- **Patch `SettingsAccess` via raw Cloudflare `PUT` in `stage.ts` after `alchemy deploy`.** Rejected: Cloudflare's `PUT` resets omitted fields, forcing `stage.ts` to duplicate `@alchemy.run/cloudflare`'s `Application.ts` merge logic and causing state drift.
- **Replace Cloudflare Access managed OAuth with Worker-owned OAuth.** Rejected: disproportionate auth rewrite just to edit redirect URIs.

## Consequences

- No new GitHub App permission, no new Deployment setting, and no Cloudflare API credentials in the Worker runtime.
- Redirect-URI changes on CI `prod` take one `deploy-prod.yml` cycle (~5–8 minutes) and restart `prod`'s Environment DO (`codeUpdateStrategy: "immediate"`, ending running turns per ADR-0004).
- Existing `SettingsAccess` applications keep their `aud` across redirect-URI edits (in-place update), so active Owner-client OAuth sessions are unaffected.
