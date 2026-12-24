# Settings OAuth Redirect URIs — Primary-Source Facts

Verified 2026-12-24 for
[ADR-0053](../adr/0053-owner-client-redirect-uris-live-in-environment-do-and-sync-at-deploy-time.md).

## 1. Cloudflare Access `oauth_configuration.dynamic_client_registration.allowed_uris`

- **Primary source:** `@distilled.cloud/cloudflare` OpenAPI schema (`lib/services/zero_trust.d.ts:1728–1762`).
- **Schema:**
  - `allow_any_on_localhost?: boolean` — allows any dynamically registered client with redirect URIs on `localhost`.
  - `allow_any_on_loopback?: boolean` — allows any dynamically registered client with redirect URIs on `127.0.0.1`.
  - `allowed_uris?: Array<string>` — verbatim OpenAPI description:
    > _"The URIs that are allowed as redirect URIs for dynamically registered clients. HTTP and HTTPS paths may end in `/*` to match all sub-paths. Custom-scheme URIs must be explicitly configured and match exactly."_
- **Limits:** OpenAPI declares `allowed_uris` as `Array<string>` with no schema `minItems`, `maxItems`, or `maxLength`
  bound.

## 2. `@alchemy.run/cloudflare` `Cloudflare.Access.Application` In-Place Update & Preservation

- **Primary source:** `@alchemy.run/cloudflare@2.0.0-beta.88` (`src/Access/Application.ts`).
- **In-place update (`aud` preserved):**
  - `stables: ["applicationId", "aud", "type", "accountId"]`.
  - `diff` returns `{ action: "replace" }` only when `olds.type !== news.type` or `news.applicationId !== output.applicationId`.
  - Changing `oauthConfiguration.dynamicClientRegistration.allowedUris` calls `updateAccessApplicationForAccount` in
    place via `mergeOAuthConfiguration(observed.oauthConfiguration, body.oauthConfiguration)`, keeping `applicationId`
    and `aud` (`T3FLARE_ACCESS_SETTINGS_AUD`) unchanged.
- **`undefined` preserves observed; explicit `[]` overrides observed:**
  - `mergeOAuthConfiguration`: `allowedUris: desired.dynamicClientRegistration.allowedUris ?? observed?.dynamicClientRegistration?.allowedUris`.
  - `oauthConfigurationEquals`: compares `allowedUris` only when `desiredRegistration?.allowedUris !== undefined`.
  - Passing `allowedUris: undefined` during upgrade (`404`) or recovery (`5xx`/timeout) is a no-op that preserves
    Cloudflare's live `allowed_uris`; passing `allowedUris: []` explicitly clears non-loopback URIs.
- **State lookup:** `alchemy/State` is exported by `alchemy` and provided in `StackEffect`, allowing `alchemy.run.ts` to
  distinguish a brand-new stage (`SettingsAccess` absent from stack state) from an existing stage without calling
  `Cloudflare.Access.Application.lookup` (which dies on missing resources and refuses stack-managed resources).
