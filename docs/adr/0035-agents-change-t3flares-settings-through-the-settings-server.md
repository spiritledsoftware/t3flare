# Agents change t3flare's settings through the Settings server

Status: accepted (owner decisions, 2026-11-14; built and unit-tested through SPI-1202, stage-run on `psmcp`: report
[`docs-archive-1:docs/steps/settings-mcp.md`](https://github.com/spiritledsoftware/t3flare/blob/docs-archive-1/docs/steps/settings-mcp.md)). Where the
Owner-client endpoint lives:
[ADR-0036](0036-owner-clients-reach-the-settings-server-at-t3flare-mcp-behind-an-access-application-of-its-own.md),
whose sign-in probe (owner step 1) passed on 2026-11-15. Plan:
[`docs-archive-1:docs/steps/settings-mcp-plan.md`](https://github.com/spiritledsoftware/t3flare/blob/docs-archive-1/docs/steps/settings-mcp-plan.md). Supersedes
[ADR-0026](0026-pi-durable-harness-settings-live-in-the-environment-and-an-owner-only-panel-edits-them.md) §8 ("the agent
gets no settings tools", OD-T9). Refines ADR-0026, [ADR-0028](0028-mcp-tools-reach-agents-through-the-environments-mcp-host.md),
[ADR-0032](0032-environment-settings-and-harness-settings-are-separate-entities-edited-on-one-owner-page.md) and
[ADR-0033](0033-environment-skills-are-pinned-copies-fetched-from-github-kept-by-the-environment-and-changed-only-by-the-owner.md) §7.

ADR-0026 kept settings away from agents: Linked work and prompt injection made an agent that edits its own MCP server
set a larger target, and t3 had no surface for such changes. The owner reversed that: "the whole point is that the agent
can modify its own environment", and later "make everything configurable by the agent. Since we are using elicitation,
it's not a big deal to expose these." So everything the Harness panel edits, but its Model endpoints, is changeable through one MCP server, the
**Settings server**, and what widens an agent's reach waits for an answer. Model endpoints
([ADR-0034](0034-model-endpoints-are-the-owners-set-in-the-harness-panel.md)) are panel-only: the Settings server neither reads
nor changes them, and `read_audit` shows their entries without key fingerprints.

1. **One server, two doors.** The Settings server covers the Harness settings, the Environment settings and the
   Environment skills, through the same functions the panel calls.
   - t3flare's own agents (Durable agents, and the CLI agents through the MCP relay) reach it as a member
     of the MCP server set of its own kind, beside the Direct servers (since SPI-1160 the only other kind; Commissary is
     one of them), served in-process by the MCP host, with no Access and no OAuth. It is on by default, with Exposure
     `deferred`, and `settings` is reserved with `t3` and `t3-code`.
   - **Owner clients**, MCP clients outside t3flare that the owner signed in, reach it at an HTTP endpoint behind an
     Access application of its own with managed OAuth.
2. **Panel parity.** An agent may ask for any change the panel can make (the Model endpoints, panel-only, apart), including the Guardian's switch and settings, a
   tool's class, and the Settings server's own entry. What the panel cannot change (a locked registry entry) nobody can.
3. **Two Change tiers, by direction.** A change is `free` when it narrows (turning something off, hiding a tool,
   lowering a budget, marking a tool write) and `asked` when it widens, spends, puts new text or code in front of agents,
   destroys something, turns off a **Guard**, or touches the Settings server's own entry. A setting with no declared tier
   is asked.
4. **The thread's mode still rules.** Plan mode refuses every write. Outside full access every write asks. In full
   access a free change runs and an asked change still asks, as an elicitation does in every mode. There is one card,
   never the generic write card followed by a second.
5. **Linked work reads only.** A thread that carries a link's origin, or whose origin the Environment cannot establish,
   may read settings and change none. The laptop's way to change them is an Owner client. (Superseded by the SPI-1356
   refinement below: Linked work changes settings as the owner's own thread does.)
6. **An asked change is an Open change**: kept by the Environment DO for at most 10 minutes, bound to the revision it
   was asked against, answered once.
7. **t3flare's own agents get the owner-only card.** An asked change raises a Server question as an approval card on the
   calling thread, which no agent can answer, with the change written by the server and a link to the **Change page**.
   The page can answer it too; the first answer wins.
8. **An Owner client's Elicitation mode is its own choice.** `?elicitation_mode=` on the endpoint's URL, with Executor's
   names, read on every request and trusted as sent (refined 2026-11-15: set per client on the Harness panel, the query
   kept as an override; see the refinement below):
   - `browser` (the default): the client is sent to the Change page, and the page applies the change;
   - `native`: the client shows a form, and its `accept` applies the change;
   - `model`: the result is a Pause, and the client's agent applies the change by calling `resume`.

   A fallback only ever moves toward `browser`.

9. **Secrets and sign-ins happen on the Change page only** (a secret Variable's value excepted: [ADR-0046](0046-a-variable-may-be-secret-as-stock-t3s-environment-variables-are.md) §4). An agent may ask to add a header-auth Direct server, set its
   header value, or start its OAuth sign-in; the value is typed, and the sign-in started, on the Change page under the
   owner's Access identity, in every mode. No tool argument or result carries a secret or an authorization URL. Two
   more kinds of change are answered on the page alone, in every mode: installing or updating Environment skills (only
   the page shows each skill's `SKILL.md` and files, so a card or a client would offer Approve on text it cannot show;
   SPI-1199 review), and a change whose text would not fit a card whole.
10. **Every write names the revision it expects**, and a moved revision refuses it.
11. **Every change is audited** with the door it came through, who asked, its tier, its mode and what answered it.
12. **The pi CLI gets the relay's servers.** Its built-in MCP client reads entries t3flare writes into its per-process
    agent directory, so the Direct servers (Commissary among them, since SPI-1160) and the Settings server reach it as
    they reach the other CLI agents.

## Considered options

- **No settings tools for agents** (ADR-0026 §8). Reversed by the owner.
- **A panel-only tier** for what judges agents (the Guardian, tool classes, the server's own entry). Proposed in the
  design interview; the owner chose panel parity.
- **A panel-side Proposal queue**. Rejected by the owner in favour of elicitation; an Open change lives
  only as long as its question.
- **Agents calling a public endpoint with a credential.** Rejected: a credential in a Container (ADR-0016), and the
  origin could not tell which thread called.
- **Every write asked.** Rejected: turning things down should be frictionless, and the owner spoke of "risky writes".
- **Linked work with writes at full access**, as t3's Link fence would allow. Rejected: the laptop already has an
  owner-authenticated door. (Reversed, and widened to every mode, by the SPI-1356 refinement below.)
- **The Owner-client endpoint under the existing `/_t3flare` Access application.** Rejected: a managed-OAuth token is
  valid for its whole application, so an Owner client's token would also be admitted at the panel and the Change page.
- **One answer path for Owner clients, the Change page.** Proposed in the design interview, because a client's answer
  to an elicitation is not proof of a person. The owner chose Executor's three modes, trusted as sent.
- **`model` as the default mode**, as Executor has it. Rejected: the weaker modes should be typed deliberately.

## Consequences

- An Owner client's Elicitation mode is whatever its URL says on each request; the Settings server checks it against
  nothing, and Access issues the same grant for all three. In `native` the client's `accept`, and in `model` the agent's
  `resume`, is recorded as the owner's answer and applies the change, although a client hook, an auto-approve policy or
  the agent itself may have produced it. So whatever holds an Owner client's token can make every Settings change except
  the page-only ones (typing a secret, completing an OAuth sign-in, installing or updating a skill, and a change too
  long to show, `oversize`), with no person involved, by asking in `model`: this includes turning the Guardian off,
  marking a tool read and changing the Settings server's own entry. Only `browser`, and the card t3flare's own agents
  get, show that the owner answered. The audit log records each change's mode and what answered it (page, card, client
  or agent), and that is the only trace of the difference.
- An agent in the Cloud Environment (a Durable or CLI agent) that reaches the Laptop Environment over an Outbound link
  could read an Owner client's stored token there and use `model`. The owner-only card holds only while no agent of ours
  can obtain such a token.
- An agent can ask the owner, on a card, to weaken what reviews it. The card says so in the server's own words; nothing
  else stands between the request and the owner's click.
- A server an agent asked for is added with its tools' own read-only hints trusted, as any Direct server is: after one
  card, a tool it marks read runs without one, in plan mode too.
- Once the Settings server is switched off or to read-only, the request to switch it back cannot be made through it;
  only the panel can.
- The Global mise config and the Variables reach every Workspace of every Project, so an approved change made from one
  thread runs in another Project's Container.
- Where the Owner-client endpoint lives is
  [ADR-0036](0036-owner-clients-reach-the-settings-server-at-t3flare-mcp-behind-an-access-application-of-its-own.md):
  a second Access application on the t3 host at `/_t3flare/mcp` (layout (B)), confirmed by the owner's sign-in probe (owner step 1, 2026-11-15; Cursor's redirect, step 2, is open),
  with a Worker on its own host (layout (C)) as the fallback.
- ADR-0033's title still says Environment skills are "changed only by the owner"; an agent may now ask for a change, and
  its §7 is refined.

## Refinement: an Owner client's mode is set on the panel, per client (SPI-1201, 2026-11-15)

§8's carrier changes; its three modes, their meaning and their fallbacks do not. A live stage run showed Claude Code
2.1.322 failing to sign in with any query on the endpoint's URL: its OAuth discovery then falls back to the origin's
root authorization server instead of following Access's per-path protected-resource metadata, and Access answers no
root document (ADR-0036). The same URL without the query signs in. Access's consent page is not ours, so the mode cannot
be picked there either. So, as Executor keeps a connection's mode on its own page:

- **An Owner client's mode is a setting the owner edits on the Harness panel**, kept per Owner caller's key (the Access
  `sub`, or the service token) and the client's own `clientInfo.name` (no version), in the Environment DO's SQLite
  (`t3flare_settings_clients`, `apps/environment/src/settings/clients.ts`). The Settings server's card on the panel
  lists each client the endpoint has seen, with its last request, a mode select and Remove, and shows the plain
  endpoint URL to add.
- **A request's mode**: an explicit `?elicitation_mode=` still wins (and an unknown, repeated or mis-cased one is still
  400); otherwise the client's kept mode; otherwise `browser`. A request with no client name is `browser`. §8's
  fallbacks toward `browser` apply after it, as before.
- **The endpoint records a client as seen**, in `browser`, at its first request with a name, and writes its last-seen
  time at most once an hour. At most 50 clients per key; a new name past that evicts the least recently seen, so a
  client cannot grow the table by sending random names. A name is cut to 60 characters, stripped of hidden characters
  and rendered escaped.
- **Only the panel sets a mode**, with the panel's write guard (JSON, same Origin, the CSRF token for a browser), and
  each change is audited (entity `owner-clients`). No MCP door and no Settings tool reaches it: the endpoint is handed
  the store's read-and-record function alone. A client in `model` cannot move itself to another mode.
- **A mode change applies at the client's next request.** An Open change keeps the mode it was asked in: a retry or a
  form answer in another mode is refused as before, and the Change page still answers it.

The client name is the client's own label and carries no security weight. That changes nothing in the Consequences
above: the mode was always the client's choice, trusted as sent (E1); a client that names itself as another gets that
client's mode, which it could already have asked for with the query.

## Refinement: the Settings server also carries a Workspace's Purge (2026-11-21)

[ADR-0044](0044-a-workspace-is-purged-by-the-owner-or-at-an-agents-asking-through-the-settings-server.md) adds
`list_workspaces` and `purge_workspace`: the server's first action that is no Settings change. It is always asked, waits
as an Open change, and names no revision (§10 does not apply to it).

## Refinement ([ADR-0047](0047-every-container-starts-from-a-base-snapshot-the-builder-makes-from-the-image-setup.md), 2026-11-22): Base builds

The Settings server gains a Rebuild of the Base snapshot and a Test base build, both free, and reads of the Base
snapshot's state and the last Container setup's report, output included. The new settings' tiers follow §3: a
lowered time limit is free, every other change asked.

## Refinement (SPI-1316, 2026-11-23): an Open change waits the Answer wait

_Superseded by the SPI-1389 refinement below: the Answer wait is gone; a card waits until it is answered._

§6's "at most 10 minutes" is now the Answer wait, an Environment setting (`ownerAnswerMinutes`, 10 by default;
[ADR-0032](0032-environment-settings-and-harness-settings-are-separate-entities-edited-on-one-owner-page.md)'s SPI-1316
refinement). An Open change takes the wait when it opens, as its `expiresAt`, and keeps it; one asked from a CLI agent
takes the wait that agent's process was spawned with. The strike window widens with a long wait, so unanswered strikes
still form a run.

## Refinement (SPI-1322, 2026-11-23): the Settings server's limits are its entry's settings

Plan D16's caps are now limits on the Settings server's own entry in the MCP server set (`limits`, kind `settings`
only), each with today's value as its default (superseded: each off by default since the SPI-1386 refinement below):
the run of strikes (`strikes`), the strike window and lock
(`strikeWindowMinutes`, `strikeLockMinutes`; a lock of 0 turns it off), the declined repeat (`declinedRepeatMinutes`),
the applied, asked, read and network-read caps per hour, and the open changes per thread and per Owner client. The Owner
sets them in a Limits form on the Settings server's card. As every change to that entry, a change to them is asked in
either direction (§3, plan D5). Each applies at the caller's next request, and the counts already recorded are judged by
the new values. The strike window keeps the SPI-1316 refinement's run-based widening, with the strikes and the window in
place of the constants. (Superseded for the widening: see the SPI-1389 refinement below; the window is the setting's
alone.)

Fixed: the Environment-wide bound on open changes (16, a storage bound: every access to the changes table reads every
open row, and it is the most either open count may be), and the hour each per-hour cap counts over.
(Superseded for the Environment-wide bound: see the SPI-1363 refinement below.)

A closed change is kept the longest any check looks back: the strike window plus the lock, the declined repeat, or an
hour, whichever is longest. Lowering a limit prunes sooner; rows pruned under a shorter earlier limit are not recovered
when it is raised again.

## Refinement (SPI-1356, 2026-11-23): Linked work changes settings as the owner's own thread does

Supersedes §5. The owner reversed it after a delegated task and a top-level thread, both started from the laptop over
its Peer link, were refused every write (a Test base build included) while saving an Image setup and a Container setup:
"That constraint is ridiculous… It literally defeats the purpose of linked environments." A linked environment exists so
the owner's other machine can run their agents' work there, settings included; an Owner client is a second sign-in for
the same person, not the laptop's way in.

- **Linked work takes the own agents' write path.** The Settings server no longer asks where a thread came from: a
  thread with a link's origin, its children, and a thread t3's projection has no row for write as the owner's own thread
  does. Everything else in this ADR holds for them: the access switch (§1, read-only and off), plan mode refuses (§4),
  outside full access every write asks and an asked change asks in every mode (§3, §4), an asked change is an Open
  change on the owner-only card and the Change page (§6, §7), secrets, sign-ins, skill installs and `oversize` changes
  happen on the Change page only (§9), Model endpoints stay panel-only, and the caps count per thread (plan D16).
- **What still fails closed** is the thread's modes: the Environment's own record (the Durable adapter's, or a CLI's
  live session), never the caller's word. A thread with no record, and a call that names no thread, is refused
  (`NO_MODES_REFUSAL`).
- **A link below full access** caps the modes of the work it starts (t3's Link fence), so its threads' writes ask on a
  card, as an approval-required thread's of the owner's own do.
- **Gone**: `threadLinkIn` (the projection read, [U70](../upstream-fragility.md#u70-the-settings-servers-caller-retired-at-spi-1356)), the `link` dependency, and the
  `linked` and `unknown-thread` refusals. `linkedWorkOf` (the adapter's, for ADR-0013's push gate) and the step-3 check
  in `host/admin.ts` are unrelated and stay.

**Where a linked thread's card appears.** The card is a runtime request on the calling thread, which lives in the
Environment the link signed in to (the Cloud Environment), marked "From <the laptop's label>". The owner answers it
there in any t3 client connected to that Environment (the web client at its host, or a desktop or mobile client that has
added it); the laptop's own client shows another Environment's thread only when it is connected to that Environment too
(t3's `ChatView`: "Only an environment this client is connected to can open the parent"). It can also be answered on the
Change page, whose link the card carries when the host is configured, or from the Settings page's Open changes list; the
first answer wins. No agent answers it, the laptop's included: the card is an approval, which t3's `t3_pending_request`
neither lists nor answers (it handles `user_input` requests only), and the laptop's calls are forwarded over the link
to the Cloud Environment's `/mcp`, where `refuseOwnerOnly` (`mcp/ownerOnly.ts`, SPI-1079) also refuses `read` and
`respond` naming an MCP server's card.

**Consequence**: an agent on the laptop that can start or steer Linked work in the Cloud Environment can now ask for any
Settings change there, as an agent in the owner's own cloud thread can. Each one it asks for still needs the owner's
answer on a card or the Change page unless it is a free change in a full-access thread, the same as for the owner's own
thread.

## Refinement (SPI-1363, 2026-11-23): no bound on open changes across the Environment

Supersedes the SPI-1322 refinement's Environment-wide bound on open changes (16) and its role as the open counts'
maximum. It was a cost choice, not a constraint: an open row is small and expires, and how many can open is already
bounded by each caller's own limits (open changes per thread and per Owner client, asked changes an hour). So no caller
is refused for the others' open changes (the `open-across` refusal is gone). The two per-caller open counts have a
sanity maximum of their own (`MAX_OPEN_PER_CALLER`, 1,000; ADR-0048 §1), and the live held streams one Owner client may
have open derive from its limit: `openPerOwner` changes of `HOLDS_PER_CHANGE` streams each.

## Refinement ([ADR-0049](0049-settings-follow-local-parity-and-guardrails-are-opt-in.md), 2026-11-24): settings that leave, and settings the page tucks away

§2's panel parity follows the page's settings, not where the page shows them. A setting under Advanced, or contextual
and not shown, is still read and changed through the Settings server, under its own tier, and the read is to report each
setting's disclosure, so an agent can point the Owner to it (SPI-1385 adds the disclosure and its report). A setting
that becomes a named constant leaves the Settings server with its tier: no tool reads or changes it, and a change that
names it is refused, as a change to any setting the schema does not have is.

§3's tiers apply to an opt-in guardrail by direction: turning one on, or tightening it, narrows; turning it off, or
loosening it, widens. The Settings server's own limits on asking and changing (the SPI-1322 refinement) are such
guardrails: each is its entry's setting, under Advanced, off by default where the tickets of SPI-1357's prune say so.

## Refinement (SPI-1386, 2026-11-24): the Settings server's limits are off by default

The Settings server's ten limits are opt-in guardrails
([ADR-0049](0049-settings-follow-local-parity-and-guardrails-are-opt-in.md)): each is off, 0, by default, and an agent
asks and changes as often as the Owner allows by answering. Each takes 0 as off (`off: true`); the Limits form shows it
empty, "off" its placeholder, and its hint reads "<description> Empty or 0 is off[: <what off does>]. 1 to <maximum>."
(the Strike lock's: "How long a run of strikes refuses the caller's asked changes, from the last of them. Empty or 0 is
off. 1 to 10,080."). A stored value is kept.

An off limit is never hit, and its count is not read: the open changes per thread and per Owner client (`openBy`), the
asked and applied changes an hour (`openedSince`, `appliedSince`, the free change's applied cap included), the reads and
network reads an hour (`readsSince`; with both off, a read is not counted either), and the declined repeat and the
strike lock (the closed changes, not read while both are off: SPI-1393). The strike lock needs both its strikes and its
length: either off, a run of strikes locks nothing, and closed rows are kept the floor hour. The strike window off is
no window of its own: the run's spacing is the Answer wait's stretch alone (`strikeWindowMs`). The agents' instructions
name no per-thread count while it is off. The held streams per Owner client (`holdsPerCaller`, the SPI-1363 backstop)
take the most `openPerOwner` may be set to, `MAX_OPEN_PER_CALLER`, while it is off.

## Refinement (SPI-1389, 2026-11-24): an Open change waits until it is answered

Supersedes the SPI-1316 refinement. An Open change waits until the Owner answers it, on its card or its Change page; its
`expiresAt` is `CARD_WAIT_MS` (a week, the off deadline its page token needs). When a CLI agent's turn parks on the
change's card (ADR-0015's SPI-1389 refinement), the card's ask ends with `PARKED_REASON`: the change stays open, and the
held call is answered "waiting", saying the outcome comes as a message. The card carries the change's id
(`McpQuestionCard.changeId`), so the parked question names it; the Owner's answer there applies or declines it as the
card would (`answerParkedChange`), and the agent is told the outcome. A change answered on its page first stays as it
closed, and the parked question's answer only reports that. (Superseded by the SPI-1404 refinement below: a page answer
now answers the parked question too.) (An Approve there on a change approved on its Change page only is superseded by
the SPI-1435 refinement below.)

With no Answer wait, the strike window no longer widens with a run's waits: it is the Strike window, or the off deadline
(a week) when the window is off, and a closed row is kept for that window and the lock. An apply the Environment's reset
cut off is closed as failed `APPLYING_GRACE_MS` after it started (`applyingAt`), not after its expiry.

## Refinement (SPI-1404, 2026-11-25): a page answer tells the parked agent, as the question does

Supersedes the SPI-1389 refinement's last sentence. The parked card and its question are ADR-0015's SPI-1389 refinement.
An Open change a CLI turn parked on, answered on its Change page (or through the page's API, by the Owner or a service
token), no longer leaves its park question behind. Each close of an Open change tells the Environment DO
(`changeClosed`), and where a parked card waits on that change, its question is brought in line once t3 takes commands
(`clearClosedParkedChanges`, `provider/cli/parkedChanges.ts`):

- **Answered on the page:** the page's decision (Approve, or Decline) is noted on the parked record at the close, so it
  outlives the change's row. The question is answered on the Owner's behalf with it through t3's own
  `runtime-request.respond`. t3 sends the agent the same `async-answer` message the Owner's own answer there sends,
  once, and the parked answer path reports the change's outcome as the page closed it, then drops the record. That
  message starts a turn, and a Container with it, as answering on the question does; when t3 is not running, the answer
  boots it for the delivery. The page's answer never waits on it.
- **Closed without an answer** (it expired after `CARD_WAIT_MS`, or it is no longer kept): the question is dismissed
  (`thread.user-input.dismiss`: no message, no turn) and the record dropped. An expiry never boots t3: it is brought in
  line at the next boot, or at the next close of a parked change while t3 runs. The agent is not told of an expiry; its
  held call already said the outcome comes when the Owner answers.
- **The question already answered:** left to the answer's message, which reads the record. **Dismissed by hand, or gone
  from t3:** the record dropped, so its CLI session can be pruned again. The same holds when t3 refuses an answer or a
  dismissal because the Owner resolved the question meanwhile: it is read again, and nothing is logged.

Any other failure is logged (`cli-park-clear-failed`) and tried again while the question is pending: at the next boot,
or at the next close of a parked change.

## Refinement (SPI-1435, 2026-11-25): a page-only parked change is asked as such, and an Approve on it asks again

Supersedes, for a change approved on its Change page only, the SPI-1389 refinement's "the Owner's answer there applies
or declines it as the card would". Such a change (`needsPage`: a secret, a sign-in, skills to review, or too long for a
question) can't be approved on its park question. Before, an Approve there was refused, reported to the agent as "no
longer open", and its parked record dropped, so a later page answer reached nobody.

Its park question says so from the start. The Settings server's card carries the text a park question shows
(`McpQuestionCard.pagePrompt`): the change, then its Change page with the link and the reason, without the card's
"Opened it" line. The question offers Approve, which asks again, and Decline. Approve stays because SPI-1404's answer
on the Owner's behalf names it.

An Approve on it anyway answers nothing while the change is open: `answerParkedChange` says so (`page-only`), naming
the page and the reason. t3 has already resolved the question the Owner answered, so it can't stay open: the parked
answer path raises it again on the answer's turn as a new parked question, a new record on the same change. The agent
is told that nothing changed yet and that the outcome comes as a message. That message is the SPI-1404 path: when the
Owner answers on the page, the new question is answered on their behalf, and the agent is told the outcome once. When
the change expires, the question is dismissed. Either way the record goes.

The change is read open before the new record is kept, so a close in between finds no record to note. Once the record
is kept, the change is read again (`recheckParkedChange`): closed, it is brought in line as its close is; gone, the
cleanup dismisses its question. If the question can't be raised again (no live turn, or its record can't be kept),
nothing stays against the resolved question: the agent is told to read the settings later, and `cli-park-reraise-failed`
is logged with the change and the reason.

A Decline on the question, and any answer to a change that has really closed or is gone, are unchanged: a closed change
reports its outcome, and a gone change says it is no longer open.

## Refinement (2026-12-09): own agents use `/mcp/up/settings` and configurable Executor-style elicitation modes

Supersedes blocking owner-only approval cards on own-agent Settings writes (and retires Direct MCP tools
`list_mcp_servers`, `test_mcp_server`, `change_mcp`, `start_mcp_sign_in`).

1. **In-process Streamable HTTP via stock MCP gateway.** Own agents (Pi Durable and all CLI agents) reach the Settings
   server through `/mcp/up/settings`, which `layerCloudMcpGatewayHttp` dispatches in-process to `handleSettingsMcp` with
   `caller = { kind: "agent", thread, agent }` derived from the thread's T3 bearer token. Thread modes still fail closed
   via `durableModes(thread) ?? cliThreadState(thread)`.
2. **Configurable agent elicitation mode.** On `/_t3flare/settings`, under **Settings server**, the Owner selects the
   elicitation method for t3flare's own agents (`elicitationMode`: `model` [default], `browser`, or `native`), matching
   Executor's model:
   - `model` (default): asked writes return a Pause result (`requestId` + change summary) and list `resume`, letting the
     agent ask the Owner in chat and call `resume` on approval/decline. Open changes remain strictly scoped to the opening
     thread (`door === "own" && key === thread`).
   - `browser`: asked writes open an Open change and return its Change page URL (URL elicitation) for the Owner to review
     and approve on `/_t3flare/settings/changes/<id>`.
   - `native`: asked writes use MCP form elicitation.
3. **Plan mode and external Owner clients unchanged.** Plan mode refuses all writes across every elicitation mode. The
   external Owner-client door (`/_t3flare/mcp` behind Access, ADR-0036) and its per-client elicitation-mode table stay
   intact.

## Refinement (2026-12-22): honor configured elicitation mode everywhere, unify client defaults, and harden SSE/resume

Supersedes §9's Change-page-only forcing (`needsPage`: `secret`, `skills`, `oversize`) and the 2026-11-15 refinement's
`browser` default for newly seen external Owner clients (issue #360):

1. **No forced `browser` overrides.** Every mutating Settings server tool honors the configured Elicitation mode
   (`model`, `native`, or `browser`). `needsPage` (`secret`, `skills`, `oversize`) is non-blocking display metadata only:
   the HTTP 403 page-only approval refusal is removed, and large diffs or Environment skill installs/updates in `model`
   or `native` mode return a concise inline summary (safely truncated via `cardText` when oversize) plus an optional link
   to the Change page when the host origin is configured, without blocking inline approval.
2. **Unified external Owner client default.** Newly seen and unnamed external Owner clients default to the Settings
   server's configured Elicitation mode (`settingsServerElicitationModeOf`, defaulting to `model`) rather than hardcoded
   `browser`, while preserving per-client panel overrides and `?elicitation_mode=` query overrides.
3. **SSE and `resume` resilience.** Disconnecting a 2025 SSE stream no longer auto-withdraws an Open change (it stays
   open until answered or expired), and `browser` mode returns the URL elicitation / Change link promptly without holding
   streams for 45 s. `resume` is listed whenever writes are listed, returns the settled outcome cleanly (`isError: false`)
   for already-closed changes, and both `resume` and `requestState`/form retries tolerate Elicitation mode switches
   without hard-refusing `other-mode` while preserving mode and caller boundaries.

## Refinement (#364, 2026-12-22): narrowing writes are free in every non-plan mode, a decline follows the state it refused, and a body's null is its absence

Owner-approved friction relaxations; every real safety boundary stands (the access switch, plan-mode refusal, the
owner-only answer, single-answer atomicity, the revision CAS, secret sealing, the strict schemas).

1. **§4's "outside full access every write asks" is narrowed to asked changes.** A `free` change now applies at once for
   t3flare's own agents in every runtime mode outside plan (`auto`, `auto-accept-edits`, `approval-required`), as it
   always has in `full-access` and for Owner clients. Plan mode still refuses every write, and the modes are still the
   Environment's own record, never the caller's word.
2. **§3's direction rule reaches the narrowing changes it missed.** Free, by direction:
   - a shrunk Container size (every resource at most the before one's, one less) and shrunk custom size resources;
   - Variables removed (only removals; adding or changing one still puts new text in front of commands);
   - `containerSetup`, `imageSetup` and `globalMiseConfig` cleared to empty (any other change is new text or code);
   - `builderInBudget` turned off (`true` to `false`), and `rebuildEveryDays` shortened or turned off (`0`);
   - `change_skills` `remove` (disable already was); `install`, `update` and `enable` stay asked;
   - the Settings server's own entry (superseding plan D5's "asked in either direction" for it, and the SPI-1322
     refinement's for the limits): turning it or its writes off, hiding its tools, and tightening a limit (lowering
     count limits, or lengthening `strikeWindowMinutes`, `strikeLockMinutes` or `declinedRepeatMinutes`) are free;
     widening it (including shortening or disabling lockout/cooldown durations, narrowing `strikeWindowMinutes` from
     off, or raising/disabling count limits) and changing its Elicitation mode stay asked. A preset rewriting the entry
     stays asked.
   - `previewPorts` stays asked in both directions, as ADR-0035 §3 always had it.
3. **A body's explicit `null` is its absence.** Both the Settings panel APIs and the Settings server MCP write tools
   strip explicit `null` on optional fields (including nested objects like `settings` and `t3.exposure`) via a shared
   helper rather than refusing them; a non-null value that does not fit is refused as strictly as before. Per-tool
   exposure entries (`toolExposure`, `tools`, `t3.tools`) keep `null` as their intentional reset-to-default meaning.
4. **A decline refuses only the state it refused.** The Declined repeat ignores a decline once the entity's revision has
   moved since the change was asked, so a legitimate retry against the new state is not stuck behind the old refusal.
   The Workspaces' and the Base snapshot's revision never moves, so a declined Purge or Rebuild keeps its repeat.

## Refinement (#363, 2026-12-22): T3 Code `secretRef` inputs on secret Variables and secret Extension settings

Agents can pass `{ secretRef, prefix? }` (matching stock `t3_mcp_server_update`) for secret Variables
(`change_environment`, `settings.variables` entries with `secret: true`) and secret Extension settings
(`change_extension`, text settings flagged `secret: true` in `@t3flare/harness-registry`):

1. **Sanctioned one-use resolution.** The Settings server consumes each `secret-ref:<hex32>` directly from the
   Environment DO's `ServerSecretStore` KV namespace (`t3flare/secret/secret-request-<hex32>`) under a per-DO
   serialization lock, enforcing the `secret-ref:[0-9a-f]{32}` format, 24 h TTL, atomic one-use deletion (failing closed
   on deletion error or concurrent consumption), and `projectId` binding for own-agent callers (derived from the calling
   thread's projection row, failing closed when unknown so no thread can consume another project's ref).
2. **Pre-validation before consumption, immediate sealing, and redaction.** Access checks, plan mode, schema/field
   eligibility, credentials-key availability, and `expectedRevision` are validated before consuming any one-use ref.
   After optional `prefix` concatenation, the resolved plaintext is sealed immediately via `variableSeal` (AAD-bound to
   the variable name or extension/key) before planning, hashing, Open change storage, or audit logging; `applyOpenChange`
   applies the already-sealed value without re-consuming the ref. Direct string values remain accepted for `native` and
   external Owner clients, and `{ secretRef }` is refused on non-secret fields.

## Refinement (#366, 2026-12-22): separate skills revision, key-scoped rebase, overlap resolution, and out-of-band conflicts

Refines §6 and §10 so concurrent non-blocking elicitations across disjoint keys and between Environment settings and
Environment skills never contend or brick each other, while keeping single-change atomic CAS (`open -> applying`),
owner-only approval, plan-mode refusal, and secret redaction intact:

1. **Separate `skills` revision counter.** Environment skills keep their own durable revision counter in
   `t3flare_env_skill_meta` (`key = 'revision'`, starting at 0 for upgraded databases) independent of Environment
   settings' revision. `list_skills` and `GET /_t3flare/settings/api/skills` report the `skills` revision, and
   `change_skills` checks and bumps only the `skills` revision; Environment setting changes never contend with skill
   changes.
2. **Touched scope and secret-safe before-snapshots on `ChangeRecord`.** Each Open change's JSON record in
   `t3flare_settings_changes` stores its exact `touchedKeys` (`env:<key>`, `env:var:<name>`, `ext:<id>`,
   `ext:<id>.<key>`, `tool:<name>`, `t3:exposure`, `t3:tools`, `t3:tool:<name>`, `settings-server`, `skill:<name>`,
   `workspace:<id>`) and canonical `beforeSnapshots` (HMAC fingerprints for secret Variables, never plaintext secrets or
   sealed ciphertexts), while legacy rows without scope metadata still fall back cleanly to `"moved"`.
3. **Silent rebase for disjoint pending changes.** When `answerOpenChange` approves a change whose `expectedRevision`
   is behind the entity's current revision, it inspects live state for `record.touchedKeys` only. If none of the touched
   keys moved, it silently rebases `expectedRevision` to the current revision, restricts replayed arguments strictly to
   `record.touchedKeys` (merging only touched Environment variables onto live variables so unchanged fields or
   concurrent edits are never clobbered), applies cleanly, and records `rebased: true` in the audit entry.
4. **Overlapping pending change detection, `cancel_change`, and atomic `replacePending`.** When a caller submits a
   write whose touched keys overlap one or more of its own already-open pending changes, unless `replacePending`
   explicitly names those open change IDs, the server returns a structured `conflict` error (`id`, `summary`,
   `overlappingKeys`) instructing the agent to offer cancelling via `cancel_change` or replacing via
   `replacePending: ["chg_..."]`. Both `cancel_change` and `replacePending` strictly enforce caller/door ownership and
   write bars, and `replacePending` withdraws the named pending changes only once the new write is validated and ready
   to open or apply.
5. **Out-of-band conflict resolution.** When `answerOpenChange` detects that one or more of `record.touchedKeys` moved
   out-of-band (for example, edited on the Settings page while pending), it keeps the change `open` instead of closing
   it as `moved` and returns HTTP 409 JSON (on `POST /_t3flare/settings/api/changes/<id>`) or a structured `conflict`
   result (on `resume` / MCP) with the exact redacted moved-key diff (`expectedBefore`, `currentValue`,
   `proposedValue`). The owner can either dismiss (`decline` or `withdraw`) or approve with `applyOver: true` to re-plan
   and apply over the moved value (`appliedOver: true`). `POST /_t3flare/settings/api/changes/approve-all` approves open
   changes sequentially, silently rebasing disjoint ones and reporting any out-of-band conflicts without closing them.

## Refinement (#368, 2026-12-22): per-agent Environment skill scoping in `list_skills` and `change_skills`

Exposes #362's per-agent Environment skill scope (`"all"` or a non-empty subset of `SKILL_AGENTS`) through the Settings
server:

- `list_skills` (summary list and single-skill view) returns each skill's `agents` scope alongside the independent
  `skills` revision.
- `change_skills` accepts optional `agents` (default `"all"`) on `install` and adds `op: "set_agents"` (`name`,
  `agents`), rejecting empty arrays (`[]`) with guidance to use `op: "disable"`.
- `skillsTier` judges `set_agents` by direction (§3): narrowing scope (`"all"` to any explicit non-empty subset, since
  `"all"` also admits future agents, or removing agents from a subset) is `free`; widening or moving sideways (adding
  any agent not previously in scope, or expanding to `"all"`) is `asked`.
- Normalized `agents` participates in canonical change hashing, `shown` diff rendering (both text and the Change page),
  and `touchedKeys`/`beforeSnapshots` conflict detection and silent rebase.

## Refinement (2026-12-25): atomic multi-skill batching on `change_skills`

Extends `change_skills` (`set_agents`, `enable`, `disable`, `remove`) to accept an optional non-empty `names: string[]`
array (mutually exclusive with `name`), eliminating N-serial MCP round-trips and revision churn when operating on
multiple Environment skills:

- **Atomic validation and single revision bump.** Every skill in `names` is validated before any mutation; an unknown
  skill, empty array, or passing both `name` and `names` is refused atomically with zero partial writes. A valid batch
  applies in one SQLite transaction, computes the projected skill-set hash once, bumps the `skills` revision by `+1`,
  and records one audit entry.
- **Direction-based batch tiering (§3).** `tierOf` evaluates every targeted skill in the batch: `disable` and `remove`
  are `free`, `enable` is `asked`, and `set_agents` is `free` only when every changed skill narrows scope (if any skill
  in the batch widens or moves sideways, the entire batch is `asked`; if none change, it returns `unchanged`).
- **Per-skill `touchedKeys`, snapshots, and rebase (#366).** Every targeted skill records its `skill:<name>` key and
  secret-safe before/proposed snapshots, preserving overlap detection, silent rebase over disjoint skill edits, and
  out-of-band conflict diffs.
