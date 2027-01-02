# MCP tools reach agents through the Environment's MCP host

Status: accepted (tools step, 2026-11-12). Plan: [`docs-archive-1:docs/steps/tools-plan.md`](https://github.com/spiritledsoftware/t3flare/blob/docs-archive-1/docs/steps/tools-plan.md) §3–§5, with its review changelog (H1–H3, M1, M3, M5, M7, M9–M13). Tickets: SPI-1001 (MCP part), SPI-1039. The MCP core is t3flare's own package since [ADR-0045](0045-copied-code-is-t3flares-own-with-no-upstream-to-sync.md).

**Amended and largely superseded (2026-12-09):** stock t3code's MCP gateway replaced t3flare's Direct MCP host and CLI relay; `packages/mcp`, `McpEngine`, `McpOAuth` and Patch 0007 are retired, and `t3flare-mcp` exports only `McpGatewayFetch`. See the 2026-12-09 refinement below; the original text below is kept as written.

Agents in t3flare had t3's own tools and nothing else. The owner wants Commissary's tools, and servers he adds himself such as Executor, for every agent kind, without a third-party server's credential ever reaching an agent, a Session or a Container.

1. **One MCP host, in the Environment DO.** It holds:
   - the **MCP server set**: Commissary's endpoint, plus **direct servers** added in the harness panel (ADR-0026);
   - their inventory, each server's tools listed and cached for 10 minutes, capped at 200 tools and 256 KiB of schemas per server (superseded: see the SPI-1363 refinement);
   - their credentials.

   Every MCP request goes through it.

2. **The engine is a Worker of its own**, `t3flare-mcp-<stage>`. It runs the MCP core (`packages/mcp`, official SDK 2.4.0) behind two entrypoints, `McpEngine` and `McpOAuth`. It has **no bindings** and `global_fetch_strictly_public`, and it makes every outbound MCP and OAuth request: discovery, registration, token exchange, refresh, list and call. Each request goes through a guard on every URL and hop, with `redirect: "manual"`. Its logs pass through `engine/scrub.ts`. The Environment DO calls it over service bindings and sends the credential with each request; the engine keeps none.
3. **Commissary's key** is the Workers-only `MODEL_PROXY_API_KEY`, read through `toolsKeyOf(env)` so a dedicated key can replace it. It never enters a Container (owner decision; no new secret). A **direct server** signs in with a header the owner types once, or with OAuth that he completes in the panel (DCR or CIMD, PKCE, single-use `state`, an `iss` check, one refresh in flight). Its credentials are kept write-only in the Environment DO's secret store (ADR-0012's tools refinement).
4. **A tool's class is read or write**: the tool's own `readOnlyHint` (true is read; anything else, write), as t3 does, unless the owner overrides it in the panel. Colliding sanitised names are refused. "Accept for the session" covers one tool definition (its hash): a changed definition asks again.
5. **One decision for every caller** (`decideCall`):
   - a read runs;
   - a write is refused in plan mode;
   - otherwise a write runs in full access or after "accept for the session", and asks in any other mode.

   A linked thread follows its own mode and sees every enabled server, as any thread does.

6. **Durable agents** get MCP tools from the Session's `mcp` extension, namespaced `mcp__<server>__<tool>`. They are deferred by default (reached by `tool_search` or from a code mode script, ADR-0027). A server removed or disabled mid-turn answers a tool error, and its tools are gone at the next turn.
7. **CLI agents** get one entry per server at `http://computer.internal/t3flare/mcp/<server>`, the **MCP relay**. `WorkspaceProxy` hands each request to `EnvironmentDO.mcpRelay`, where an MCP server of ours ends the protocol and calls through the same host.
   - The CLI authenticates with a **tool handle**: a per-process bearer that the Workspace DO issues at spawn and revokes at exit. It never sits in a Container-wide file (review H2).
   - The relay decides by the calling thread's own mode.
   - A write that asks raises t3's card on the CLI thread's live turn. The CLI wrapper injects the card (U37's mechanism), and it never offers "trust this Workspace again" (review M9).
   - CLI tool timeouts are 900 s, so a 10-minute approval fits (review M11).
8. **t3's own tools for CLI agents** come as stock t3 hands them: t3's per-thread MCP bearer, given to the CLI, at t3's public `/mcp` (t3 names its in-isolate address, which a Container cannot reach, so only the endpoint is rewritten; SPI-1039, ADR-0022's tools refinement). The relay's handles stay for third-party servers, whose credentials are real secrets.
9. **Not offered:**
   - **Local stdio servers** are refused (ADR-0024's table): Container-only, with no secrets, and served over HTTP instead.
   - **Elicitation is not declared** by any t3flare client (OD-T7: later). Superseded by the SPI-1079 refinement below: an agent's calls declare it, and the owner answers.
   - **MCP resources, prompts and apps** are not offered.
   - **Executor** is added directly, in `browser` elicitation mode, so the agent never holds the approval. Since SPI-1079 its `native` ("In your client") and `model` ("Through your agent") modes work too (refinement below). The owner chose direct over Commissary. `skills`, `search` and `describe` carry read hints; the owner marks `resume` read; `call` and `execute` are write.

## Considered options

- **The engine inside the Environment Worker.** Rejected: the SDK's heap and outbound fetches would share the isolate that holds t3, and outbound requests would need bindings-free isolation anyway (review M5).
- **Commissary only** (Route A). Rejected: there is no upstream elicitation, no resources, a 240 s cap per call, and a dependency on Commissary being up. Commissary stays the recommended route for servers it fronts well.
- **The CLIs reach Commissary or the server directly with a key.** Rejected: a key in a Container (ADR-0016).
- **Pinned classes** (review H3, built first): a class pinned by definition hash, a direct server's tools write until marked read, a flipped hint write until confirmed. Removed (owner, 2026-11-12, back to stock). On stage the pin also misfired: Executor's `resume`, marked read, fell back to write after a relist (`m6-executor.json`).
- **Linked writes asked every call** (owner decision 3, review M1/M10/M13, built first): every linked write asked, the "offered to linked threads" switch, and a tainted Workspace judged as linked. Removed (owner, 2026-11-12, back to stock).
- **The strictest mode across the Workspace** (review M7, built first). Removed (owner, 2026-11-12, back to stock).
- **t3's tools through the relay with handles** (`/t3flare/mcp/t3`, SPI-1039 as first built: t3's bearer swapped in the Environment, an allowlist, and a tainted owner handle refused, review H1). Removed (owner, 2026-11-12, back to stock).

## Consequences

- One more Worker per stage (ADR-0014's tools refinement).
- Per-server credentials now live in t3flare: an MCP-only exception to D5 (ADR-0012).
- A tool's class trusts the server's hint. A server that lies about `readOnlyHint` gets its write run without a card in modes that run reads; the owner's override is the remedy. Cards show the full arguments.
- A linked thread at full access runs MCP writes without a card, as its link allows (t3's Link fence still bounds the link's mode).
- t3's per-thread MCP bearer is in a CLI's Container, as in stock t3 (ADR-0022's tools refinement): root in the Container can read it, and it reaches t3's tools for that thread until the thread's session ends.
- Root in a Container can read another process's relay handle through `/proc`. A stolen handle is judged as its own thread (`m5-relay-hostile.json`, recorded before the back-to-stock cut).
- The pi CLI gets t3's tools only. It has no MCP client of its own in the image, so Commissary and direct servers do not reach it yet (deferred).

## Back to stock (owner, 2026-11-12)

The owner chose to stay close to stock t3 (`docs-archive-1:docs/scope-audit.md`). Removed, each "owner, 2026-11-12, back to stock":

1. Linked threads and MCP: the per-call rule for linked writes, the "offered to linked threads" switch, judging a tainted Workspace as linked, and the strictest-mode rule (M7). Linked threads follow their own mode and see every enabled server.
2. t3's tools for CLI agents: `mcp/t3Relay.ts`, the handle swap and the tainted-owner-handle refusal (H1). The CLI gets t3's per-thread bearer, as stock t3 hands it, at t3's public `/mcp`. The relay with per-process handles stays for Commissary and direct servers.
3. Tool classes: definition-hash pins and write-until-marked for direct servers. Each tool's `readOnlyHint` is trusted, and the owner can override a class in the panel.

Rerun on stage after the cut: the panel at its new path (`m3-panel-safety.json`), each CLI's relay and t3 tools with t3's bearer, with a prompt-injection case (`m5-cli-*.json`), a Durable direct-server read and write (`m6-direct-durable.json`), and prompt injection on linked threads (`m5-injection.json`).

## Server questions reach the owner as t3 cards (refinement, SPI-1079, 2026-11-13)

The owner wants Executor's "Through your agent" (`model`) and "In your client" (`native`) approval modes (owner,
2026-11-12, SPI-1079). Neither may let an agent answer its own approval. Plan: [`docs-archive-1:docs/steps/spi-1079-plan.md`](https://github.com/spiritledsoftware/t3flare/blob/docs-archive-1/docs/steps/spi-1079-plan.md);
report: [`docs-archive-1:docs/steps/spi-1079.md`](https://github.com/spiritledsoftware/t3flare/blob/docs-archive-1/docs/steps/spi-1079.md).

1. **Every agent call declares elicitation** (form and URL), Durable and relayed alike, with no per-server switch: a
   server that finds no elicitation may take that as consent. The panel's test and the inventory lists declare nothing.
2. **The MCP host makes the card** (`mcp/elicitation.ts`), and the caller only shows it. The Session gets its card
   through an `asker` it passes with `mcpCall` over Workers RPC; the relay gets its card through the CLI wrapper's asker
   (`cliQuestionAsker`), on the calling thread's live turn, while the CLI's HTTP request is held. The cards are t3's own:
   - a form with no fields, a page (URL mode) and an Executor `approval-required` become an `approval_request` of t3's
     `mcp-elicitation` kind (as t3's Codex adapter shows an approval-shaped elicitation). A page's card shows its link and
     site, and its accept is "Opened it";
   - a form with fields, or an Executor `input-required`, becomes a `user_input` card with one question per field (as
     t3's ACP adapter builds one), plus a last Send / Decline question, since t3 offers no way to dismiss a live question.
   - Every card names the server and shows the agent's call (tool and arguments), through `cardText`.
3. **The question waits live**, up to 10 minutes (the CLI card's `CLI_ASK_MS`). The engine pauses
   the call's 270 s bound meanwhile. No Modern `ResumeState` is kept: a Session or Environment restart ends the call, and
   the card closes as cancelled. A read is replayed and asks again; a write answers "cut off", as before.
4. **Only the owner answers**:
   - an approval card cannot be answered by an agent (t3's `t3_pending_request` answers `user_input` requests only);
   - a form card's request id carries `t3flare-elicit`, and the Environment refuses an agent's `t3_pending_request` `read`
     or `respond` naming it before t3 sees the request. The refusal is on `/mcp` (CLI agents, linked laptops) and on the
     Durable `mcp()` RPC (`mcp/ownerOnly.ts`). Stock t3 would let a parent agent answer a delegated child's question;
     here the parent is told to ask the owner;
   - an elicitation always asks, in every runtime mode, as in stock t3.
5. **Declined unseen**: a form whose field ends in a credential word (the spec forbids such forms, and t3 keeps every
   `user_input` answer in its event log), and a page that is not on HTTPS, is on a local or private host, or is on the
   t3 host. Malformed or over-bound forms are refused, and so are Sampling requests.
6. **No answer is kept by t3flare.** The Session holds its question cards in memory, never in storage, and logs name
   fields, never values. t3's own event log keeps a `user_input` card's answers, as it does for every question card;
   that is platform, which is why credential forms are declined.
7. **Pausing servers ("Through your agent")**: a server whose `resume` takes `requestId` and `response` is a pausing
   server. Detection is by that shape, not by name; browser mode's `resume` takes only a `requestId`, so it is untouched.
   - Its `resume` is hidden from every agent and refused if called.
   - A result whose `structuredContent` is a pause (`approval-required` or `input-required`, with a `requestId` and a
     form) raises the card, with the server's own text of what waits (its message and `_meta`) and the agent's call.
   - t3flare then calls `resume({ requestId, response })` itself, at most 16 rounds, and the agent gets only the final
     result. A `requestId` left in an expired outcome is masked.
   - `accept` is sent only when the owner approved. A decline is sent as Executor's own `{ action: "decline" }`, and a
     card nobody answered (no live turn, a timeout, Stop) as `{ action: "cancel" }`. Nothing is left to expire.
8. **"In your client" (`native`)** needs only items 1–6. Executor marks its `call` destructive there, so the write card
   t3flare already raises for `call` is that approval, and its approvals inside `execute` arrive as elicitations.

**Considered**:

- **Refusing the agent's `resume` until the owner answers** (an unlock per `requestId`). Rejected: the model would hold
  and relay the request, and each round would need another unlock.
- **Durable Modern questions** (`defer`/`resume` with a sealed `ResumeState`): the call would outlive a
  restart. Deferred; no server the owner uses is Modern-only.
- **Declining forms with fields**, as t3's Codex adapter does: safe, but Executor's `input-required` and real forms
  would fail.

**Consequences**:

- In `native` mode on a full-access thread, Executor's `call` runs without a card, as any write does there. Its
  `execute` approvals still ask, since an elicitation always asks.
- A `-32042` (URL required, Legacy) is still the server's error.
- One more import in the Environment Worker: `@t3flare/mcp/elicitation-url` (SDK-free; `sdk-isolation.test.ts`).

## Refinement (G11, 2026-11-13): MCP apps through the relay

The CLI wrapper no longer strips t3's `mcpApps`, so Codex renders an MCP server's App as stock does. The relay passes a tool's `_meta.ui` (and nothing else of its `_meta`) in `tools/list`, a result's `structuredContent`, and `resources/read` of a `ui://` URI that one of that server's offered tools declares, read through the engine as an App read and capped at 8 MiB. An App's own `tools/call` is judged as any call is. Claude's Apps stay ordinary tool rows: it runs over ACP (ADR-0031, O5).

## Refinement (SPI-1160, 2026-11-14): Commissary is a direct server the owner adds

Part of **Model endpoints** (owner, 2026-11-13): t3flare stops depending on the Model proxy, so the MCP host no longer reads its settings. Report: [`docs-archive-1:docs/steps/spi-1160.md`](https://github.com/spiritledsoftware/t3flare/blob/docs-archive-1/docs/steps/spi-1160.md).

1. **No built-in server.** The `commissary` server kind, `toolsKeyOf`, `COMMISSARY_TOOLS_URL` and `COMMISSARY_TOOLKITS` are gone. The MCP server set is the direct servers the owner added, and nothing else: a new Environment offers no MCP server until he adds one. This replaces item 3's first sentence and "Commissary's endpoint" in item 1.
2. **Commissary is added by hand**, in the Harness panel, as any direct server: its MCP endpoint on the API host (`https://<api host>/mcp`, with `?toolkits=a,b` to narrow it), signed in with an `x-api-key` header whose value the owner types once. The key is his choice, a Commissary API key with a tool scope; it is stored write-only like every direct server's secret, and never enters a Container (item 3's rule for direct servers). `docs/model-endpoints.md` says how.
3. **The name `commissary` is free** for that server (no longer reserved), so its tools keep their names (`mcp__commissary__<tool>`). `t3` and `t3-code` stay reserved.
4. **A stored entry of the old kind is dropped on load** (`mcpServersOf`): a Harness settings document that still names the built-in `commissary` server loads without it, and the next change to the server set saves it without it. Any entry whose kind is not `direct` is dropped this way; the `kind` field stays because stored documents carry it.
5. **An added server starts fresh.** Adding a server forgets any inventory and protocol state (era, session id) kept under its name, from a removed server or the retired built-in, so no old tool list shows as available and no old session id is sent with the new credential. A list or a single engine request still in flight for the old server writes nothing back (each name has a generation that the forget bumps), and the new server's first list does not join the old one. Known limit: a call paused on an owner's card while its server is removed and re-added resumes under the new generation; that needs a pausing server, a remove and a re-add within the card's wait.
6. **Errors name no Model proxy key.** A refused header is the ordinary "the MCP call failed" text; the tools no longer mention `MODEL_PROXY_API_KEY`.

**Considered**: keeping the old entry inert (listed, disabled, unremovable) until the owner removes it. Rejected: it would hold the name the owner re-adds Commissary under, and an entry with no URL can never work again.

**Consequences**: after the deploy, an Environment that used Commissary's tools has none until the owner adds the server; threads see the tools gone at their next turn, as for a removed server.

## Refinement (ADR-0035, 2026-11-14): the Settings server beside Direct servers, and the pi CLI gets the relay

Plan: [`docs-archive-1:docs/steps/settings-mcp-plan.md`](https://github.com/spiritledsoftware/t3flare/blob/docs-archive-1/docs/steps/settings-mcp-plan.md) (written before SPI-1160, when Commissary's
was a built-in kind; this refinement follows the SPI-1160 refinement above).

1. **The MCP server set has a second kind** beside Direct servers: the **Settings server**
   ([ADR-0035](0035-agents-change-t3flares-settings-through-the-settings-server.md)). The MCP host serves it in-process:
   no engine call, no inventory, no credential. Its entry is implied and enabled, with Exposure `deferred`, so a new
   Environment offers it before the owner adds any server: SPI-1160's "nothing else" (item 1 above) excepts it.
   `settings` is a reserved name, beside `t3` and `t3-code`. SPI-1160's item 4 still drops any other stored kind on
   load; the Settings server's entry, stored or implied, is set after that filter (`mcpServersOf`), and a Direct server
   stored under its name is ignored.
2. **It judges its own writes.** For this server the Session's `mcp` extension and the relay keep `decideCall`'s plan
   refusal and raise no write card of their own; the Settings server raises one card, with the change written by itself.
   Item 5 ("one decision for every caller") is unchanged for every other server.
3. **The caller reaches the host.** A Session's call now names its thread; the Environment derives the thread's modes
   and whether it is Linked work itself. A linked thread still sees every enabled server; the Settings server refuses
   its writes inside the call. (Since [ADR-0035](0035-agents-change-t3flares-settings-through-the-settings-server.md)'s
   SPI-1356 refinement it does not: Linked work writes as the owner's own thread does, and only the modes are derived.)
4. **The pi CLI gets the relay's servers** (SPI-1076), the enabled Direct servers and the Settings server, as every CLI
   agent does: one entry per server in its per-process `mcp.json`, with the Tool handle from its environment. This
   strikes the consequence above, "The pi CLI gets t3's tools only", and item 7's list of CLI agents now includes pi. t3flare grants pi no project trust, so a repository's `.pi/mcp.json` cannot
   replace an entry.
5. **The pausing rule (SPI-1079 §7) is unchanged.** The Settings server is a Pausing server only to an Owner client that
   chose the `model` mode, at its own endpoint; to t3flare's agents it lists no `resume` and returns no pause. Its pause
   has Executor's shape, so a host with this rule hides its `resume` and asks its own owner.
6. **Its card is the host's own.** The SPI-1079 rule that a page on the t3 host is declined unseen governs other
   servers' questions; the Settings server's card links to the panel's Change page.

## Refinement (SPI-1316, 2026-11-23): the Answer wait sets the question wait and the CLI tool timeout

_Superseded by the SPI-1389 refinement below: the Answer wait is gone; a card waits until it is answered._

The "up to 10 minutes" a question waits (the CLI card's `CLI_ASK_MS`) and the "900 s" CLI tool timeout above are no
longer fixed. A question, and a CLI agent's tool approval, waits the Answer wait, an Environment setting
(`ownerAnswerMinutes`, 10 by default;
[ADR-0032](0032-environment-settings-and-harness-settings-are-separate-entities-edited-on-one-owner-page.md)'s SPI-1316
refinement). A CLI process's MCP tool timeout is made from the wait at its spawn, `cliToolTimeoutSec(wait) = 2 × wait +
300 s` (1,500 s at the default), so an approval card and an in-call question, each up to the wait, fit with a call. The
process keeps that wait for its relay cards for its life: the Workspace DO passes the calling process's key with each
relay message, and the Environment DO reads the wait the process was started with.

## Refinement (SPI-1363, 2026-11-23): a server's inventory is bounded by the value that holds it

Supersedes the 200 tools and 256 KiB of schemas per server. A server's inventory is one Durable Object value (8 MB):
the tool definitions it keeps are at most half of it in stored bytes (`MAX_SCHEMA_BYTES`), the rest left for the tools
it refuses, its instructions and its other fields. The tools past it are refused by name; their count is the
server's.

## Refinement (SPI-1389, 2026-11-24): a question waits until it is answered

Supersedes the SPI-1316 refinement's wait. An MCP server's question, and a CLI agent's tool approval, wait until the Owner
answers them: the MCP host's question wait is `CARD_WAIT_MS` (the off deadline, a week, which the library's input bound
needs), and the CLI cards arm no timer. A CLI agent's turn parks after Park after (ADR-0015's SPI-1389 refinement): the
relay answers its held call with a complete tool result saying it parked and naming the limit. An MCP server's question
is cancelled with `PARKED_REASON`, and its held call too is answered with that parked result, not with whatever the
server makes of the cancel (`McpQuestionAnswer.parked`); the Settings server answers its own parked change. The CLI tool timeout is made from Park after at the spawn (ADR-0032's SPI-1389 refinement). A call the
Owner allowed on its parked question runs once without a card when it is repeated with the same arguments (the relay's
`allowance`, by tool and the SHA-256 of the arguments' canonical JSON).

## Refinement (2026-12-07): stock t3code MCP gateway alongside the MCP host

t3code v0.1.14 added an HTTP MCP gateway (**Settings → Labs → MCP gateway**, `/mcp/up/<name>`) and **Settings → Tools**
(`mcpServers`), which were initially locked off in `managedPolicy.ts`. The Owner chose to unlock them and wire every
agent kind in t3flare to stock `McpGateway` alongside t3flare's existing MCP host (which keeps serving the built-in
`settings` server and any Direct servers configured on `/_t3flare/settings`).

1. **Outbound isolation stays in `t3flare-mcp`.** A third entrypoint on the bindings-free, `global_fetch_strictly_public`
   MCP Worker, `McpGatewayFetch` (bound as `MCP_GATEWAY`), handles every outbound HTTP request made by stock
   `McpGatewayHttp`, static-header gateway relays, `McpClientOAuth`, `McpServerIcons`, and Durable Sessions' headerless
   public HTTPS calls. It allows only `https:` URLs without embedded credentials and enforces `redirect: "manual"`. The
   Environment DO never calls its own `fetch` for third-party MCP, OAuth, or icon traffic (`t3/mcpGateway.ts`).
2. **Static-header HTTP servers are proxied too (ADR-0016).** Stock `McpGateway` only routes servers with a T3-held OAuth
   grant. `layerCloudMcpGateway` + `layerCloudMcpGatewayHttp` also route static-header HTTPS servers (API keys, static
   Bearer headers) through `/mcp/up/<name>` when `mcpGatewayEnabled` is on, injecting their configured headers on the
   last hop (yielding to stock OAuth routing if an OAuth grant becomes active). When `mcpGatewayEnabled` is off,
   `cliSafeMcpTools` drops any un-routed HTTP server carrying headers or `oauth.clientSecret`, and always drops `stdio`
   servers (ADR-0024 remains intact) and non-HTTPS/credentialed URLs.
3. **Headerless public / un-signed-in HTTPS servers.** Headerless HTTPS servers carry no secret, so CLI agents may reach
   them directly (allowing un-signed-in OAuth servers to answer 401 and surface t3's sign-in card) while Durable Sessions
   reach them through `EnvironmentDO.mcp` → `MCP_GATEWAY`.
4. **All agent kinds and reserved names.** `settings`, `t3`, `t3-code`, and all enabled t3flare relay server names are
   reserved so `Settings → Tools` entries never shadow built-in or relayed servers in any agent: Codex and Antigravity
   via `t3McpForCli`, Claude Code and OpenCode via `acpDriver.ts` (`mcpOverHttp: true`), Pi CLI via per-process
   `mcp.json` (`${T3_MCP_BEARER_TOKEN}`, kept out of `T3FLARE_RELAY_SERVERS` so Pi's permission extension applies), and
   Pi Durable via `EnvironmentDO.mcp` (`target: gateway | public`) + `GatewayMcpClient` merged into `McpView` (deferred +
   codemode + `readOnlyHint`/`decideCall`).
5. **Verbatim byte relay.** Stock `/mcp/up/<name>` is a verbatim byte proxy: unlike t3flare's `McpHost` (SPI-1079), it
   does not intercept Pausing-server `resume` shapes or server-initiated elicitations (Durable's `GatewayMcpClient`
   declares `capabilities: {}`, matching `t3McpClient.ts`).

## Refinement (2026-12-09): stock MCP gateway replaces the Direct MCP host and CLI relay; `settings` routes in-process

Supersedes t3flare's Direct MCP servers, `McpHost`, the `computer.internal/t3flare/mcp/<server>` CLI MCP relay,
`packages/mcp`, `McpEngine`, `McpOAuth`, and Patch 0007.

1. **One MCP configuration surface.** Stock t3code's **Settings → Tools** (`mcpServers`) and **Settings → Labs → MCP
   gateway** (`mcpGatewayEnabled`, defaulted `true` and unlocked in `T3FLARE_POLICY`) are now the single place the Owner
   manages third-party MCP servers. The "MCP servers" section on `/_t3flare/settings` is removed, keeping only a
   **Settings server** section for t3flare's built-in `settings` server and its external Owner-client door
   (`/_t3flare/mcp`, ADR-0036).
2. **`t3flare-mcp` runs `McpGatewayFetch` only.** `McpEngine` and `McpOAuth` are deleted; `t3flare-mcp` exports only
   `McpGatewayFetch` (`MCP_GATEWAY`) with `global_fetch_strictly_public` and zero bindings.
3. **Built-in `settings` seeded once in Settings → Tools and served in-process.** On first boot, t3flare seeds
   `mcpServers.settings = { enabled: true, transport: { type: "http", url: "https://settings.t3flare.internal/mcp", headers: [] } }`
   once (gated by DO KV `t3flare:settings-mcp-seeded`), so `settings` is enabled by default and permanently disable-able
   or removable by the Owner. `layerCloudMcpGateway` routes `settings` at `SETTINGS_MCP_INTERNAL_URL` to
   `/mcp/up/settings` even if `mcpGatewayEnabled` is toggled off; `layerCloudMcpGatewayHttp` dispatches `/mcp/up/settings`
   in-process straight to `handleSettingsMcp` (never touching `MCP_GATEWAY`, which also refuses
   `SETTINGS_MCP_INTERNAL_URL`). `RESERVED_SERVER_NAMES` drops `"settings"` so all agents (Codex, Claude Code, OpenCode,
   Antigravity, Pi CLI, Pi Durable) receive `settings` through `/mcp/up/settings` alongside stock `t3-code` (non-disable-able).
4. **Pi CLI and Patch 0007.** Pi CLI receives stock MCP gateway and public HTTPS servers (including `settings`) in its
   per-process `mcp.json` using `${T3_MCP_BEARER_TOKEN}`. `T3FLARE_TOOL_HANDLE`, `T3FLARE_RELAY_SERVERS`, and Patch 0007
   are retired.
