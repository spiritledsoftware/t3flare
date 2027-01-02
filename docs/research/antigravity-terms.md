# Google Antigravity terms, ACP contract, and CLI distribution facts

Research date: 2026-11-28. Primary-source facts gathered to decide how `t3flare` supports Google Antigravity (`agy`) without violating Google's Terms of Service.

Conventions (matching [oss-release-facts.md](./oss-release-facts.md)):

- Every claim cites a primary URL or live measurement of the shipped `agy` `1.5.19` binary. Quotes are verbatim.
- **(derived)** = inference from cited statements, not stated verbatim in a source.
- **(interpretation)** = a reading of vendor terms that the vendor does not state explicitly.
- **UNCONFIRMED** = not yet verified in a live Container test (tracked as an M0 spike item before implementation).

---

## 1. Google Antigravity Additional Terms of Service

Source: `https://antigravity.google/terms` (fetched 2026-11-28).

### Prohibition on third-party OAuth access and intermediation

> "You must not abuse, harm, interfere with, or disrupt the Service. This includes, but is not limited to, using the Service in connection with products not provided by us. Using third party software, tools, or services to access the Service (e.g. using OpenClaw with Antigravity OAuth) is a breach of this Agreement. Such actions may be grounds for suspension or termination of your Antigravity and/or Gemini CLI accounts."

### Enterprise and API-key carve-out

> "If you are accessing the Service through Gemini Enterprise (Google Cloud), Gemini Enterprise for Business or a Google Workspace subscription on the Google Cloud Pre-GA Offering Terms, or with an API Key in Gemini for business, then you are subject to the terms of use accepted or signed by your administrator applicable to such service (including its applicable terms for downloadable software)."

### Third-party models selected inside Antigravity

> "If you select a third party or open source model as your main agent model, you will be subject to the terms of that model. For Anthropic specifically, you agree to be bound by its terms and conditions found at https://www.anthropic.com/legal/commercial-terms."

### Reading (interpretation)

- **Prohibited:** Extracting `agy`'s Google OAuth client ID/secret into `t3flare`'s Environment DO, running Google OAuth token exchange/refresh outside `agy`, proxying `agy`'s OAuth traffic to `daily-cloudcode-pa.googleapis.com` through `t3flare`'s Model relay (`--cloud_code_endpoint`), or letting non-Antigravity agents (Pi Durable, OpenCode, Pi) spend an Antigravity OAuth session.
- **Aligned with Google's documented ACP integration:** Running the unmodified official `agy acp` binary as an ACP subprocess where `agy` itself runs sign-in (`agy acp --login` or ACP `authenticate`), owns its own token refresh, and talks directly to Google — matching how stock `t3code`, Zed, JetBrains, and VS Code run `agy acp`.
- **API keys (`gemini-api-key`):** Governed by the Gemini API terms (pay-per-token), outside the consumer Antigravity OAuth restriction, so routing `gemini-api-key` requests through `t3flare`'s Model relay with a per-process Handle stays outside the third-party OAuth prohibition. (`agent-platform` in `agy` `1.5.19` does not accept `GOOGLE_API_KEY` Express Mode and ignores `GOOGLE_VERTEX_BASE_URL`; see §4.2.)

---

## 2. Official Antigravity ACP and authentication contract

Primary sources:

- `https://antigravity.google/docs/cli/acp` (`acp.md`, fetched 2026-11-28)
- `https://antigravity.google/docs/ide/extensions/acp` (`acp.md`, fetched 2026-11-28)
- `https://antigravity.google/docs/install` (`install.md`, fetched 2026-11-28)

### Documented ACP subprocess model

From `https://antigravity.google/docs/cli/acp`:

> "Your editor launches `agy acp` as a subprocess and talks to it with JSON-RPC over `stdin` and `stdout`. You don’t run the command yourself. The agent, its tools, your sign-in, and your settings come from Antigravity CLI, so the agent behaves the same in the editor as it does in the terminal."

### Documented ACP authentication methods

From `https://antigravity.google/docs/ide/extensions/acp` ("Authentication"):

| Method                           | ID               | Documented behavior                                                                                                                                                                                                                                                                  |
| -------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Log in with Google               | `oauth-personal` | Browser sign-in for a personal Google account; headless/SSH uses `agy acp --login` (copy-code flow via `https://antigravity.google/oauth-callback`).                                                                                                                                 |
| Log in with Gemini Enterprise    | `oauth-business` | Browser sign-in for a Gemini Enterprise account (with `gcp.project` and `gcp.location` in `settings.json`).                                                                                                                                                                          |
| Gemini API key                   | `gemini-api-key` | Reads `GEMINI_API_KEY` from the agent's environment.                                                                                                                                                                                                                                 |
| Gemini Enterprise Agent Platform | `agent-platform` | Formerly Vertex AI; uses Application Default Credentials with `GOOGLE_CLOUD_PROJECT` / `GOOGLE_CLOUD_LOCATION` (or `gcp.project` / `gcp.location` in `settings.json`), or Vertex express API key (`GOOGLE_API_KEY` per `t3code/apps/server/src/provider/antigravityAuthSupport.ts`). |
| Log in from the terminal         | `terminal-login` | Interactive terminal code paste for clients supporting ACP terminal auth.                                                                                                                                                                                                            |

### Documented ACP flags relevant to `t3flare`

From `https://antigravity.google/docs/ide/extensions/acp` ("Flags") and `agy acp --help` (`1.5.19`):

- `--gemini-dir <path>` / `--app-data-dir <subpath>`: isolates profile directory (`t3code` passes `--gemini-dir <profile> --app-data-dir antigravity-acp`).
- `--login`: signs in with Google interactively by printing an authorization URL and reading the pasted code/redirect on stdin, then exits. Works over SSH / without a local browser.
- `--process-per-session`: documented as _"Required for HTTP MCP servers that your editor configures."_ Verified in M0 (§4.3): **not required** for single-session `agy acp` processes — HTTP MCP (`initialize`, `tools/list`, `tools/call` with `Authorization` header) works identically both with and without `--process-per-session`.
- `--disable-telemetry`: disables telemetry.

### Model availability note

From `https://antigravity.google/docs/ide/extensions/acp`:

> "Gemini models are available in every client. Third-party models are only offered to JetBrains IDEs (including JetBrains Air), Android Studio, Android Performance Analyzer, Zed, and Xcode."

---

## 3. Binary distribution and self-build model

Primary sources:

- `t3code/apps/server/src/provider/antigravityCliRelease.ts`
- Live manifest `https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json` (fetched 2026-11-28)
- Live `HEAD` on `https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.19-4821414830800896/linux-x64/cli_linux_x64.tar.gz` (2026-11-28)

Facts observed on 2026-11-28:

- Manifest JSON fields: `version` (`1.5.19`), `url` (`https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.19-4821414830800896/linux-x64/cli_linux_x64.tar.gz`), `sha512` (128 hex chars).
- Compressed `linux-x64` tarball size: `103,658,205` bytes (~99 MiB); unpacked `antigravity` `1.5.19` binary is `281,375,456` bytes (~268 MiB; standalone Go binary, boots sub-second without the ~1 GB PyInstaller unpack of older `1.4` builds). `linux-arm64` (`linux-arm/cli_linux_arm64.tar.gz`, used only by `test:docker` on arm64 hosts): `94,382,838` bytes (~90 MiB) compressed, `263,475,936` bytes (~251 MiB) unpacked.
- Under [ADR-0040](../adr/0040-the-workspace-image-is-built-by-each-owner-and-never-published.md), the Canonical repository contains only the Dockerfile pin and SHA-512 digest; each Owner builds their own Workspace image for their own Deployment and never redistributes a prebuilt image. (derived)

---

## 4. Live wire checks (`agy` `1.5.19`) and M0 verification

Verified live against the pinned `agy` `1.5.19` (build `4821414830800896`) binary in isolated Docker Containers (`apps/environment/test/docker/antigravityM0.docker.test.ts`, removed in #325; successor coverage in `apps/environment/test/docker/antigravityProfile.docker.test.ts`, 2026-11-28):

### 4.1 Token storage (`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`)

- **Exact env var:** `agy` `1.5.19` checks `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` (logging `composite_token_storage.go: Using file-based token storage because AGY_CLI_FORCE_FILE_TOKEN_STORAGE is set`). Legacy `AGY_ACP_FORCE_FILE_STORAGE=1` (still set by `t3code`'s `antigravityAuthSupport.ts`) is absent from the `1.5.19` binary.
- **Exact file path:** `$GEMINI_HOME/<app-data-dir>/antigravity-oauth-token` (i.e. `$GEMINI_HOME/antigravity-acp/antigravity-oauth-token` when invoked with `--gemini-dir $GEMINI_HOME --app-data-dir antigravity-acp`), mode `0600`. Both `oauth-personal` and `oauth-business` open this exact path (`strace`-confirmed).
- **Format & cross-Container portability:** Plaintext JSON (`{"token":{"access_token", "token_type", "refresh_token", "expiry"}, "auth_method": "consumer", "user_tier", "project_id", ...}`) with **no encryption and no machine-key binding**. Verified by mounting the same `antigravity-oauth-token` into two distinct Containers with different hostnames (`agy-m0-container-a` vs `agy-m0-container-b`) and different `/etc/machine-id` values: both loaded the token (`keyringAuth: loaded token`) and authenticated cleanly.
- **Concurrent reads:** Two concurrent `agy acp` processes reading the same `antigravity-oauth-token` simultaneously both succeeded with no lock contention or file corruption; when the token is unexpired, neither rewrote the file.
- **Sign-out cleanup:** ACP `logout` deletes `$GEMINI_HOME/antigravity-acp/antigravity-oauth-token`.
- **Note on plugin secret storage:** `agy` also logs `Using file-based secret storage at $HOME/.config/antigravity/plugin-secrets.json` and checks `$HOME/.config/antigravity/credential-user-scope`; downstream profiles should isolate `HOME` into the process's ephemeral Container-local directory alongside `GEMINI_HOME`.

### 4.2 API-key wire format (`gemini-api-key` vs `agent-platform`)

- **`gemini-api-key` + `GOOGLE_GEMINI_BASE_URL` (VERIFIED — works through Model relay):**
  - `authenticate({ methodId: "gemini-api-key" })` succeeds with `GEMINI_API_KEY`.
  - `session/prompt` appends `/v1beta/models/<model>:streamGenerateContent?alt=sse` directly onto `GOOGLE_GEMINI_BASE_URL`, **preserving any path prefix** (e.g. `GOOGLE_GEMINI_BASE_URL=http://computer.internal/t3flare/model/<id>` sends `POST /t3flare/model/<id>/v1beta/models/<model>:streamGenerateContent?alt=sse`) with header `x-goog-api-key: <GEMINI_API_KEY>`.
  - Upstream target base URL at the Model relay must be `https://generativelanguage.googleapis.com` (no trailing `/v1beta`).
- **`agent-platform` + `GOOGLE_VERTEX_BASE_URL` (M0 SURPRISE — blocks Model relay & Express API key):**
  - **`GOOGLE_API_KEY` Express Mode is unsupported by `agy` `1.5.19` ACP:** Calling `authenticate({ methodId: "agent-platform" })` with `GOOGLE_API_KEY` fails with JSON-RPC `-32602`:
    > `"Agent Platform authentication in CLI ACP requires Application Default Credentials with GOOGLE_CLOUD_PROJECT and GOOGLE_CLOUD_LOCATION (or settings.json gcp.project and gcp.location); GOOGLE_API_KEY Express Mode without project/location is not supported (use \"gemini-api-key\" for Gemini Developer API keys)."`
    > Even when `gcp.project` and `gcp.location` are also set in `settings.json`, `agent-platform` ignores `GOOGLE_API_KEY` and demands Application Default Credentials (`GOOGLE_APPLICATION_CREDENTIALS` / `gcloud` ADC).
  - **`GOOGLE_VERTEX_BASE_URL` is ignored by `agent-platform`:** Even with valid ADC (`GOOGLE_APPLICATION_CREDENTIALS`) and both `GOOGLE_VERTEX_BASE_URL` and `GOOGLE_GENAI_USE_VERTEXAI=true` set, `agy` `1.5.19` sends requests directly to `https://<location>-aiplatform.googleapis.com/v1/projects/<project>/locations/<location>/publishers/google/models/<model>:streamGenerateContent?alt=sse` (confirmed via loopback `HTTPS_PROXY` CONNECT trap: `0` requests hit `GOOGLE_VERTEX_BASE_URL`, direct `CONNECT us-central1-aiplatform.googleapis.com:443`).
  - **Impact on downstream tickets (SPI-1462, SPI-1463):** `gemini-api-key` is the only API-key mode `agy` `1.5.19` supports through the Model relay. Under ADR-0024 (host-bound ADC refused) and ADR-0016, `agent-platform` cannot run via a Vertex express API key or Model relay in `agy` `1.5.19` and should be refused with a clear message pointing the Owner to `gemini-api-key` or `oauth-business`.

### 4.3 HTTP MCP over ACP (`--process-per-session`)

- **Not required for single-session processes:** Verified end-to-end against a local Streamable HTTP MCP server (`type: "http"`, `Authorization: Bearer <tool-handle>`) both **without** and **with** `--process-per-session`.
- In both configurations, `agy` `1.5.19` sends `Authorization: Bearer <tool-handle>` on every MCP request (`server/discover` → fallback `initialize` → `notifications/initialized` → `tools/list` → `tools/call`), registers the tool as `mcp_<server>_<tool>` (automatically injecting a required `toolSummary` parameter), raises `session/request_permission` with title `Run mcp_<server>_<tool>`, executes `tools/call` on approval, and feeds the tool result back to the model.
- **ACP eager-loading 48 KB cutoff vs `mcp_config.json` lazy loading (verified 2026-11-28):** `agy` `1.5.19` treats all servers passed via ACP `session/new` `mcpServers` as `Eager:` (no `call_mcp_tool`), packing schemas smallest-first into a ~48 KB (~12K token) budget and silently dropping overflow tools (`t3-code` alone is ~59 KB across 91 tools, dropping its 12 largest tools alongside large Direct MCP tools). Writing those Streamable HTTP servers (with literal `headers`, as `mcp_config.json` does not expand OS env vars) into `$GEMINI_HOME/config/mcp_config.json` activates `Lazy:` loading with `call_mcp_tool`, zero dropped tools, and `MCP Tool <tool>` permission requests (`rawInput: { ServerName, ToolName, Arguments }`), which `isAntigravityT3McpRequest` and `isAntigravityRelayedMcpRequest` both handle. `t3flare-antigravity` therefore materializes `$GEMINI_HOME/config/mcp_config.json` (mode `0600`) from `T3_MCP_URL`/`T3_MCP_BEARER_TOKEN` and `T3FLARE_RELAY_SERVERS`/`T3FLARE_TOOL_HANDLE` and unsets all four env vars before `exec`.
- Omitting `--process-per-session` avoids spawning two extra worker processes per single-session ACP run (with `--process-per-session`, `agy` starts a front router plus worker 1 for `authenticate` and worker 2 for `session/new`).

### 4.4 Interactive sign-in flows (`oauth-personal` vs `oauth-business`)

- **`oauth-personal` (`agy acp --login`):** Without `DISPLAY` (and with `SSH_CONNECTION` set), prints `https://accounts.google.com/o/oauth2/auth?...&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&...` on stdout and reads the pasted code or redirect URL on stdin.
- **`oauth-business` (`authenticate` + `xdg-open` shim, M0 SURPRISE):**
  - `agy` `1.5.19` **ignores `$BROWSER`** on Linux. Without `DISPLAY` / `WAYLAND_DISPLAY`, `authenticate({ methodId: "oauth-business" })` fails immediately (`"No browser is available here"`). With `DISPLAY=:99`, `agy` executes `xdg-open <url>` from `$PATH` and **suppresses `xdg-open`'s stderr**.
  - To capture the URL cleanly without polluting default `PATH`, the Workspace image installs `/opt/t3flare/bin/t3flare-antigravity-browser` and symlinks `/opt/t3flare/antigravity/browser/xdg-open` to it. Prepending `/opt/t3flare/antigravity/browser` to `PATH` with `DISPLAY=:99` and `T3FLARE_ANTIGRAVITY_BROWSER_FILE=<path>` captures the authorization URL atomically (`0600`).
  - **Callback shape difference vs legacy 1.4 (`t3code`):** `oauth-business` in `1.5.19` emits pathname `/o/oauth2/auth` (not `/o/oauth2/v2/auth`) and `redirect_uri=http://localhost:<port>/auth/callback` (not `http://127.0.0.1:<port>/`). Inside the Container, `agy` accepts the forwarded callback on `http://127.0.0.1:<port>/auth/callback` (HTTP 200) and resolves the pending `authenticate` RPC. Downstream Auth runner / callback validation (SPI-1461, SPI-1464) must accept `/o/oauth2/auth` and `http://localhost:<port>/auth/callback`.
