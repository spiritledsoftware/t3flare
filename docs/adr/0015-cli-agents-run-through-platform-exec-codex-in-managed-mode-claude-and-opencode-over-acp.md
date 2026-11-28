# CLI agents run through the platform's exec; Codex on the model proxy, Claude and OpenCode over ACP

(The file name keeps the original title's "managed mode"; the 2026-11-11 refinement below replaced it.)

CLI agents cannot run in a Durable Object (workerd's `child_process` is a stub, and the Claude Agent SDK statically imports it). We implement t3's `ChildProcessSpawner` service as RPC to a `ProcessHost` on the Workspace DO, which uses `ctx.container.exec` (streaming stdin, separate stdout and stderr, an explicit env, PTY). The Workspace DO keeps the Container awake with an alarm while processes live, since processes inside don't count as activity. Readiness comes from the image's manifest: our driver registrations wrap upstream's and replace the probe, and a spawn outside a Workspace fails fast so probes never start a Container.

- **Codex** runs `app-server` over stdio in t3's managed mode, where it calls a token helper and never sees `auth.json`.
- **Claude** runs as `@agentclientprotocol/claude-agent-acp` with a pinned `claude` binary, through t3's ACP adapter. It loses fork, live steering, a structured plan and usage-limit classification compared with t3's native Claude adapter.
- **OpenCode** runs `opencode acp`.
- The **pi CLI** is skipped; Durable agents cover it.

All are pre-installed in one image shared with Durable agents. At most 3 Containers run at once, and a turn may run at most 2 hours.

## Refinement (SPI-1176, 2026-11-17): every CLI on the Model endpoints

Since the hard cut no CLI reaches a Model proxy: each runs on the Model endpoints whose API it speaks, through the model
relay with a per-process handle ([ADR-0016](0016-no-vendor-credential-enters-a-container-and-cli-agents-reach-the-model-proxy.md)'s
SPI-1167 to SPI-1171 refinements), and is refused at its spawn without one. The refinement below is kept for its
history.

## Refinement (2026-11-11): every CLI on the model proxy, and the pi CLI added

After [ADR-0012](0012-all-model-access-goes-through-the-model-proxy.md), no CLI uses a vendor sign-in:

- **Codex** runs `app-server` with a model provider whose `base_url` is the proxy's (Commissary serves the OpenAI Responses API), not in managed mode against OpenAI. t3's managed mode shows the shape: a `model_providers` entry with `wire_api = "responses"` and an `auth` command (`CodexManagedRuntime.ts`).
- **Claude Code** and **OpenCode** use the proxy through their own base-URL settings.
- The **pi CLI** is no longer skipped. It runs through t3's built-in Pi provider (`packages/provider-pi`), shown as "Pi", with a pi `models.json` that names the proxy. That provider spawns `pi --mode rpc` through `ChildProcessSpawner` and speaks JSON lines over stdio, as Codex's `app-server` does, so it shares Codex's process channel (step 4a). It is a CLI agent, distinct from the Durable agent provider, which t3 shows as "Pi Durable" (driver kind `piDurable`).

How the proxy key reaches each CLI is open ([ADR-0016](0016-no-vendor-credential-enters-a-container-and-cli-agents-reach-the-model-proxy.md)).

## Considered Options

- **Our own supervisor daemon with output replay**: add behind the same interface only if DO resets mid-turn prove common.
- **Running the Claude SDK and a slice of t3's adapter in the Container**: remoting at the adapter boundary.

## Refinement (SPI-1004): vendor-login CLIs are refused (owner decision D3)

Stock t3 also drives CLIs that sign in to their vendor and reach no model through a base URL of the owner's choosing: Cursor, Antigravity, Kiro, Muse, Grok and Fx. Under ADR-0012 every model call goes through the model proxy, and none of these can be pointed at it. They are **refused**: they are not in the Workspace image, and t3flare registers no driver for them (`shadows/builtInDrivers.ts`), so t3 lists no such provider. The CLI agents are Codex, Claude Code, OpenCode and pi, as above. A vendor that later supports a custom base URL is a new decision, not a gap.

## Refinement (step 4a, 2026-11-12): the process channel as built

Codex and the pi CLI run as built in step 4a (`docs-archive-1:docs/steps/step-4a.md`); Claude Code and OpenCode are step 4b.

- **The channel.** t3's `ChildProcessSpawner` (the process router) answers `codex app-server` and `pi --mode rpc …` spawned in a Workspace by starting them in that Workspace's Container (`WorkspaceDO.processStart`, `agents/src/workspace/processHost.ts`) under the platform's non-PTY `exec`, and hands t3 a streaming handle (`apps/environment/src/agents/processChannel.ts`). Bytes end to end; stdin numbered without gaps, one write in flight, retried but never skipped; a spawn resolves once the process runs, so a cold start is spent before t3's `initialize`.
- **Pulled, not pushed.** The Environment reads output with a long poll per Workspace (`processRead`, also the processes' heartbeat), with a batch kept until acknowledged. A push (the Workspace calling the Environment, as terminals do, ADR-0021) nested one level deeper per request-response round trip, because each side answered inside the other's call, and hit the platform's "Subrequest depth limit exceeded" at the eighth round trip on step4a. A CLI is driven by its own output (request, response, next request); a terminal is driven by a person, so terminals keep the push.
- **Epochs** are durable boot counters (the Environment DO's and the Workspace DO's). A start from another Environment epoch first kills every process of that Workspace started under a different one; processes an earlier Workspace instance started are killed when the Environment heartbeats a key the new instance does not hold, and from the alarm. Stubs to a Workspace DO are made fresh for every call: a stub to an object that reset stays broken.
- **Lifetime.** A process holds its Container while its thread is in a turn and for 11 minutes after; t3's own idle release ends the session at 10 minutes (Patch 0003, all providers). A stop ends the CLI processes first (they flush their session files), then pulls. When the Container budget is full, a start asks the holders to stop a Container where nothing works (idle CLI sessions included). At most 4 CLI processes per Workspace (an idle Codex app-server is about 160 MB). The Environment's own idle reset (60 s without a client, ADR-0003) ends idle CLI processes at the Workspace's 90 s lapse; the next turn resumes the native thread in a new process.
- **Readiness wrappers.** Codex and Pi are registered by t3flare's drivers (`provider/cli/`) built from t3's `makeCodexAdapterV2` and `makePiAdapterV2`: the image's versions (`apps/sandbox-image/src/clis.ts`, checked against t3's compatibility manifest), the proxy's catalog, no spawning probe, text generation through the proxy, t3's MCP credential withheld (OD-3), and a wrapper that reports `supportsMultipleProviderThreadsPerSession: false` (one process per session, so per Workspace) and refuses forks into another Workspace.
- **Mode table** (superseded by the back-to-stock refinement below, owner 2026-11-12; M0 P2: bubblewrap works in Cloudflare Containers, probed at each start): Codex's per-turn policy comes from t3flare's guard: approval-required `untrusted` + read-only, auto-accept-edits `on-request` + workspace-write, full access `never`; `auto`, unknown and plan run as approval-required, plan declines file changes; without a sandbox everything but full access is `untrusted` with full access. The process default is `on-request` + read-only (Codex 0.167.2 refuses `untrusted` at process level). pi's permission extension is t3's own, required, copied into the process's home, and its mode always set (never the extension's full-access default); a plan turn on pi is refused.
- Shadows 2 (`builtInDrivers`, `processGroup`), Patches 3, a new Build shim exception (pi's extension source is skipped by the `node:fs` alias: its imports are text).

## Refinement (step 4b, 2026-11-12): Claude Code and OpenCode over t3's ACP adapter

Built in step 4b (`docs-archive-1:docs/steps/step-4b.md`); owner decision OD-1 confirmed shipping over ACP, with ACP flavor parity as SPI-1037.

- **Neither of t3's drivers for these CLIs speaks ACP.** t3's Claude provider runs the Claude Agent SDK in t3's process and spawns `claude` with Node's own `child_process`; t3's OpenCode provider runs `opencode serve` and talks HTTP and SSE to a local port. Both are out of reach from a Durable Object. t3flare registers **t3's own kinds** (`claudeAgent` "Claude", `opencode` "OpenCode") built on t3's generic ACP adapter (`makeAcpAdapterV2`) with flavors of ours (`apps/environment/src/provider/cli/acpDriver.ts`, `acpFlavor.ts`), spawning `claude-agent-acp` (0.106.0, Claude Code 2.1.322) and `opencode acp` (2.2.7) through 4a's process channel. The native drivers stay considered options: native Claude would put the SDK in the Worker and restate its spawn and fork worker; native OpenCode needs an HTTP/SSE tunnel to a Container port.
- **Every mode fails closed: the agent always asks, t3 decides** (the cwd containment, once-only cards, the `auto` refusal and the mode-drift ending are superseded by the back-to-stock refinement below, owner 2026-11-12). Claude is pinned to `default`, OpenCode to its `build` agent; t3flare's disposition answers what they ask: reads allowed; `approval-required` asks; `auto-accept-edits` allows an edit only when every location it names is inside the thread's cwd and outside `.git/`, `.claude/`, `.opencode/` (t3's own rule had no containment without a sandbox policy, review F2); `full-access` allows; a plan turn denies edits and Claude's request to leave plan mode; `auto` and unknown modes ask. The approval card never offers "for the session" (it would pick the agent's own "always": a saved rule, or an auto mode). A session whose agent offers `auto` or `bypassPermissions`, or moves to a mode we did not pin, is ended with a named failure.
- **Claude's plan** becomes t3's proposed plan when Claude asks to leave plan mode (captured from the `ExitPlanMode` request, which is then denied, review F1); OpenCode's plan arrives as text and todos.
- **Repositories cannot redirect or loosen them** (loosening is allowed again since the back-to-stock refinement below, owner 2026-11-12; redirecting is not). Claude Code's managed settings (`/etc/claude-code`, installed per spawn by the image's launcher) pin the endpoint (`allowedProviders: ["customEndpoint"]`, the proxy URL, the proxy, CA, provider and auth variables pinned empty), managed permission rules, hooks and MCP servers only, no marketplaces, no skill shell execution, no repo hooks, MCP or agents. OpenCode's system configuration (`/etc/opencode`) has one provider and deny-by-default policies (providers, plugins, MCP, skills, web search, `/connect`, any subagent but `general` and `explore`), with every agent's rules asking. A hostile fixture (M0 P4 locally, M5 on stage) changed nothing.
- **Parity cost** (OD-1, `docs/parity.md`): no fork (both CLIs answer `session/fork`; SPI-1037), steering by interrupt and restart, rollback off, OpenCode without a structured plan; the proxy's 429 is t3's usage limit through the flavor's prompt failure. Idle compaction is not started (it would send `/compact` turns to `claudeAgent`); `/goal` reaches Claude, which declines it under managed hooks.
- Shadows unchanged (2: `builtInDrivers` now registers four CLI drivers, `processGroup`), Patches unchanged (3).

## Refinement (SPI-1040): pushes from CLI threads ask on the thread

**Superseded** (owner, 2026-11-12, back to stock): pushes no longer ask; a CLI's `git push` goes to GitHub with the Workspace's token under the thread's mode (ADR-0013's back-to-stock refinement). The wrapper's injected card remains, for the MCP relay's tool cards (U37).

Before SPI-1040 a linked CLI thread could not push at all (step 4a F8: the credential helper had no way to ask). Now a CLI's `git push` goes through the push gateway like any push (ADR-0013's SPI-992 refinement), and when the gateway's policy asks on a CLI thread, the wrapper around t3's adapter raises t3's own "Allow git push?" card on that thread's live turn and answers t3's response itself; the CLI never sees the card. The ACP driver gives t3's adapter no client terminals, so an ACP agent's commands stay its own processes in the Container (U39). Evidence: `test/cliPushCard.test.ts`, `steps-evidence-1:docs/steps/spi-992/m3-cli-push-card.json`.

## Refinement (tools step): CLI agents get MCP tools through the relay

OD-3 is lifted. Each CLI gets MCP entries only in its managed or system scope: third-party servers at the MCP relay (`http://computer.internal/t3flare/mcp/<server>`, ADR-0028) with a per-process tool handle, and t3's own as stock t3 hands it, with t3's bearer at t3's public `/mcp` (owner, 2026-11-12, back to stock; ADR-0022):

- **Codex:** `mcp_servers.<name>` on argv, approval mode `approve`, a 900 s timeout.
- **Claude Code:** the relay's servers per session over ACP, pre-allowed in the managed `permissions.allow` (the admission lock by URL pattern was removed, owner 2026-11-12, back to stock).
- **OpenCode:** the relay's servers and `t3-code` pre-allowed by `tool.use` (the `mcp.use` deny was removed, owner 2026-11-12, back to stock).
- **pi:** t3's own tools only, through t3's pi extension. Commissary and direct servers wait for an MCP client in the image.

A repo's own MCP configuration is admitted since the back-to-stock cut (owner, 2026-11-12). A write that asks raises t3's card on the CLI thread, injected by the wrapper (U37). Evidence: `steps-evidence-1:docs/steps/tools/m5-cli-*.json`.

## Refinement (back to stock, owner 2026-11-12): t3's own mode table, and the repository's own configuration

Owner, 2026-11-12, back to stock (scope audit rows 2, 9 and 10). The CLIs behave as under stock t3; what stays is what
the platform forces, the endpoint and key pinning (K5), and the pinned asking mode through which the ACP flavors
implement t3's modes.

- **Mode table.** Codex's per-turn policy is t3's (`CodexAdapterV2`): approval-required `untrusted` + read-only,
  auto-accept-edits `on-request` + workspace-write, **`auto` `on-request` with Codex's `auto_review` reviewer** +
  workspace-write, full access `never`. Kept: without a working sandbox everything but full access is `untrusted`; plan
  runs read-only and declines file changes. Claude and OpenCode are pinned to their asking mode (`default`, `build`)
  and t3 decides what they ask by t3's own rules: `auto-accept-edits` allows **every** edit (no cwd containment),
  full access allows, the rest asks; **t3's `auto` puts Claude in its own `auto` mode** (stock t3's Claude adapter does
  the same; if Claude does not offer it, the session stays in `default`) and OpenCode asks, as stock t3's OpenCode
  does. Codex, Claude and OpenCode list `auto` again. The approval card is t3's own, "for the session" included (the
  agent's own "always" answer). An agent that changes its own mode is no longer ended. A plan turn on the Pi CLI runs
  as stock t3 runs it (pi has no plan mode).
- **Repository configuration.** Claude Code honours the project's `.claude/` (hooks, MCP servers, agents, skills,
  plugins, marketplaces, permission rules); OpenCode the project's config (plugins, MCP servers, skills, agents).
  Removed from the managed settings: `allowManaged*Only`, `allowedMcpServers`, `strictKnownMarketplaces`,
  `disableSkillShellExecution`, `strictPluginOnlyCustomization`, `disableAutoMode`; from OpenCode's system policies:
  the `mcp.use`, `skill.use`, `plugin.use` and subagent denies. **Kept (K5):** fixed environment, fresh homes, the proxy
  as the only provider (`allowedProviders`, `apiKeyHelper`, the redirect variables pinned empty in the managed `env`;
  OpenCode's `provider.use` pin), so a repository still cannot send the proxy key elsewhere; no vendor account
  (`disableClaudeAiConnectors`, OpenCode's `integration.connect` and hosted `websearch.use` denied, K3). OpenCode's
  asking rules stay in its system configuration: they are the pinned asking mode, as stock t3's per-session rules are.
- **Codex request guard.** t3's methods and thread config pass as t3 sends them. Kept: the provider pin (thread params
  and config keys naming another provider, profile, base URL or policy are dropped), `feedback/*` and `account/*`
  refused (a vendor upload and a vendor sign-in), and the per-turn policy above. `features.multi_agent` is no longer
  turned off: it was in M0 P10's batch for no reason of its own.

Accepted, as in stock t3: fewer prompts and more unasked actions inside the Container; a cloned repo's hooks and MCP
servers run there as they would on a laptop.

## Refinement (in-app updates, ADR-0037, 2026-11-17): CLI pins and CLI bumps

Each CLI agent's version in the Workspace image is a **CLI pin**: `apps/sandbox-image/src/clis.ts`, equal to the
Dockerfile's ARGs and the image's npm locks (`test/cliManifest.test.ts`, which also checks it against t3's compatibility
manifest). A **CLI bump** moves one: `scripts/cli-bump.ts`, run by `cli-bump.yml`, resolves the newest version (latest
only), edits the pin (Codex's version and tarball hashes, pi's lock, Claude's adapter and lock with the SDK it pins and
that SDK's `claudeCodeVersion`), proves it on the `bump` stage, and lands it through the land workflow. On prod, t3's
provider-update button starts one for the pi CLI, Codex or Claude Code (`t3flare-cli-update <cli>`, answered by the
process router). OpenCode's pin still moves by hand. A running Container keeps its CLI until it restarts: Containers
take the image at start.

## Refinement (SPI-1315, 2026-11-22): the Turn limit is a setting

The 2-hour turn above is now the Turn limit, an Environment setting (`turnLimitMinutes`, 120 minutes by default;
superseded: off by default since the SPI-1386 refinement below) shared
with the Durable agent and read at each turn's start: [ADR-0032](0032-environment-settings-and-harness-settings-are-separate-entities-edited-on-one-owner-page.md)'s
SPI-1315 refinement.

## Refinement (SPI-1386, 2026-11-24): the Turn limit is off by default

Stock t3 has no turn limit, so the Turn limit is off, 0, by default
([ADR-0049](0049-settings-follow-local-parity-and-guardrails-are-opt-in.md)): the CLI wrapper starts no timer for a
turn, and the Session arms no alarm for one. An Owner who sets minutes opts in to it as a cost guard. [ADR-0032](0032-environment-settings-and-harness-settings-are-separate-entities-edited-on-one-owner-page.md)'s SPI-1386
refinement says what off does elsewhere.

## Refinement (SPI-1389, 2026-11-24): a CLI agent's turn parks, and its answer resumes it

A CLI agent's process holds its Container while it is in a turn, so a card left waiting kept the Container running.
Cloudflare cannot pause a Container with its memory (`snapshotContainer` keeps files only), so the turn parks instead.
When a card has waited Park after (`parkAfterMinutes`, ADR-0032's SPI-1389 refinement) on a live turn, the CLI wrapper
(`provider/cli/park.ts`):

- keeps a parked record of every open card in the Environment DO's SQLite (`provider/cli/parked.ts`), in one
  transaction: when one cannot be kept, nothing parks and every card stays live (logged as an error). A record holds the
  thread, the kind (`tool`, `native`, `question`, `change`), the title, the call an allow lets run (its tool and the
  SHA-256 of its whole arguments as canonical JSON), an MCP question's server, an Open change's id, and the CLI's own
  session id;
- raises each card again as t3's non-blocking `user_input` question (`responseCapability: message`), with Allow,
  Allow for this session and Decline for an approval, Approve and Decline for an Open change, and an MCP server's own
  options or form. Its id carries `PARK_QUESTION_MARKER`: only the Owner answers it, since the Environment refuses an
  agent's `t3_pending_request` on it (`mcp/ownerOnly.ts`), as it refuses one on an MCP server's question;
- answers each held relay call, an MCP server's question's included, with a complete tool result that names the limit,
  its value and where to change it; an Open change's says the change stays open. The CLI's own pending requests are
  cancelled;
- interrupts the turn and ends the process at once, so nothing holds the Container (`processHost.holdsContainer`). A
  card or a CLI request raised before the interrupted turn ends is parked the same way.

Stock t3 sends a non-blocking question's answer as the message `async-answer:<request id>`, which starts a new turn (or
is steered into a running one); t3 needs no Patch. The wrapper recognises the parked id and reads the Owner's decision
from t3's own record of the answer (its projection of the request, written with the message in one transaction), never
from the message's text: a message t3 queues behind a busy turn can be edited before it runs. An agent's `t3_queue` edit,
cancel or promote of such a queued answer, and its `task_cancel` of a delegated task whose threads hold one, are refused
besides (`mcp/ownerOnly.ts`, by t3's runs and subagents projections), so the answer's turn always runs. When t3 holds
no answer that can be read for a resolved park question, its card is asked again as a new park question, never left
parked against a question no one can answer twice. The wrapper turns the answer into what the agent should repeat, and
records a one-time allowance:

- a relay call with the same tool and arguments' hash runs once without a card;
- a CLI request whose whole call matches runs once: the call is read off the process's stdout by the native id t3
  gives the request (`provider/cli/nativeCalls.ts`): ACP's tool call (the tool's name, from Claude Code's
  `_meta.claudeCode.toolName`, else OpenCode's `name`, else the name an earlier update gave, the title only last, since
  an MCP tool's kind is only `other` and OpenCode gives a subagent's untitled tools its title; its kind; and its raw
  input: a
  command, or a file path and the edit's content), or Codex's request (every param but its ids, times, the decisions it
  offers and the model's reason, with a file change's edits). Never by t3's title or the model's reason, which another
  call can share. A request whose call was not read keeps no allowance, and its repeat asks again.
  An allowance lasts until it is used or its answer turn ends; a steered answer's lasts through the steer's restart too
  where the CLI restarts on a steer (Claude Code and OpenCode; Codex and pi steer in place). The Environment drops every
  allowance at its boot, since an answer turn's process ends with the instance that ran it. A repeat with other
  arguments asks again. A Turn limit hit while a card is open parks the turn rather than only ending it.

A parked card's CLI session is kept from session pruning while it waits: each pi or Claude Code spawn touches the files
of the parked sessions (`ParkedCards.nativeSessions`: every file whose path carries a session's id, in a directory
named for it too; an id shorter than 8 characters, or `.` or `..`, is not kept, since `*id*` would name most files)
before pi's prune
(`piSessionRetentionDays`) and Claude Code's own cleanup (`cleanupPeriodDays`) run, so the answer turn resumes the
conversation it parked.

`test/docker/park.docker.test.ts` runs Claude Code, Codex, OpenCode and pi against the Environment's own relay, store
and argument hash: each parks a held relay call, is killed, and its answer turn's repeat runs once on the allowance.
Claude Code's, OpenCode's and Codex's own approval requests, cancelled by a park, come back the same in the answer turn's
process, and their calls, read as the wrapper reads them, take the allowance once. An MCP server's question and an Open
change are tested with the Environment's code (`cliCard.test.ts`, `settingsCard.test.ts`).

## Refinement (SPI-1459, 2026-11-28): Antigravity added as a pinned unmodified CLI agent

[ADR-0051](0051-antigravity-and-cli-sign-ins-run-the-unmodified-cli-direct-to-its-vendor.md) adds Google's pinned
unmodified `antigravity` (`agy`) CLI to its own layer of the **Workspace image**, superseding the `SPI-1004` refusal of
Antigravity. Antigravity runs over ACP through t3's own Antigravity modules, with `gemini-api-key` routed through the
**Model relay** and `oauth-personal`/`oauth-business` running as a direct **CLI sign-in**.
