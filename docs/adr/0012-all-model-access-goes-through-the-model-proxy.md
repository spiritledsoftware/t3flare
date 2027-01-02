# All model access goes through the model proxy

**Status: superseded on 2026-11-17 by [ADR-0034](0034-model-endpoints-are-the-owners-set-in-the-harness-panel.md)
(Model endpoints), at the hard cut (SPI-1176).** t3flare no longer knows a Model proxy: every model call goes to one of
the owner's Model endpoints, set in the Harness panel; `MODEL_PROXY_URL`, `MODEL_PROXY_API_KEY`,
`COMMISSARY_CONTAINER_API_KEY` and every `COMMISSARY_*` setting, the catalog, its static list and the proxy's failure
classifier are gone. Commissary is one endpoint among others, and its MCP tools a direct server the owner adds. The
text below is the decision as it stood, kept for its history.

Rewritten 2026-11-11 (owner decision); the decision it replaces is kept under [History](#history).

Every model call t3flare makes, for every kind of agent, goes to one model proxy: the Durable agents' turns, text generation, the model list, and the CLI agents (Codex, Claude Code, OpenCode and pi). t3flare holds the proxy's base URL and keys and nothing else: no vendor API key and no Subscription login of its own. The owner's subscriptions (Claude, ChatGPT, …) and provider keys are connected in the proxy, which pools, refreshes and rotates them. The code names the proxy's contract, not a deployment; the contract is Commissary's (below).

## Consequences

- Nothing in t3flare refreshes a token, so there is no Credential broker and no per-Environment sign-in: [ADR-0018](0018-the-environment-do-is-the-credential-broker-and-each-environment-signs-in-itself.md) is superseded. (Accepted again on 2026-11-16 for the Model endpoints' sign-ins, SPI-1164.)
- A CLI agent is pointed at the proxy with its base URL and a key. How that key reaches the Container is open ([ADR-0016](0016-no-vendor-credential-enters-a-container-and-cli-agents-reach-the-model-proxy.md)).
- A usage limit is the proxy's. When every account behind a model is exhausted it answers 429 with a reset hint; t3 shows the limit, pauses the thread and can resume it at the reset. Nothing retries into spend, and nothing falls back to another key or model. A refused key (401/403) is a failure that names the key, not a pause.
- Plan windows and usage meters belong to the proxy's accounts, so t3's usage readers stay empty.
- The terms-of-service risk of using a subscription through a third-party harness is still the owner's, chosen knowingly; it now sits in how the proxy is set up, not in t3flare's code.

## The contract is Commissary's (refinement, 2026-11-11)

"Nothing in code names it" means the code names the proxy's **contract**, not its deployment. That contract is [Commissary](https://github.com/spiritledsoftware/commissary)'s: the Anthropic Messages API for turns and text generation, protocol translation (so every model it serves is reached as an Anthropic Messages model), and `GET /v1/models` for the model list. The list is no longer static config: both Workers read it from the proxy, keep a copy in their Durable Object's storage, and fall back to the static list in `packages/models` before the first read. Only real model ids are used; Commissary's alias ids for non-Claude models are read back to them. What the proxy must provide, how to set it up, and what was verified: [`docs/model-proxy.md`](../model-endpoints.md). The CLI agents (step 4) will use whichever of Commissary's APIs each CLI speaks (OpenAI Responses for Codex, Anthropic Messages for the others).

## Usage limits as built (refinement, step 2a part 2)

The proxy's limit and key answers are classified once, in the Session, when the answer comes: a recording `fetch` keeps each answer's status and `retry-after`, and a pi-durable `afterResponse` hook classifies the failed response (`packages/models/src/proxyFailure.ts`) and records its class, code and reset on the turn. A limit with a reset (all accounts cooling down, a spend limit, Commissary Cloud's request rate, a 503 `no auth available` with `retry-after`, an upstream 429 with `retry-after`) is t3's `usage_limit` with that reset, held to at least 30 s after the turn ends and with no upper bound; a refused key is a `permission_error` that names `MODEL_PROXY_API_KEY`; an upstream account's refusal says to reconnect it in the proxy. For each of those the hook leaves pi-durable an error text no retry pattern matches, so the turn makes one request: no retry gate in `fetch` was needed. Overload and 5xx stay retried. The table and messages: [`docs/model-proxy.md` → Usage limits](../model-endpoints.md#usage-limits-and-failures). Proved on a stage with the Session's fault route (Commissary's own answers): a cooldown with a 2-minute reset failed after 1 request and the thread resumed by itself at the reset and completed ([report](https://github.com/spiritledsoftware/t3flare/blob/docs-archive-1/docs/steps/step-2a-part2.md)).

## History

### 2026-11-10: model access is per Provider instance, a proxy key or a Subscription login

Superseded on 2026-11-11 by the decision above. The original text:

> Each Provider instance declares how it reaches models: a proxy (base URL plus a key held as a Worker secret; the deployment default points at the owner's model proxy, but nothing in code names it) or a Subscription login held by the Credential broker (ADR-0018). Durable agents ask the broker for a short-lived access token and keep it in Session memory; it never reaches a Container. Two logins cover both agent modes in v1: ChatGPT through t3's managed Codex sign-in, and Claude through a pasted `claude setup-token` token. The model list is static config in pi's `models.json` shape, so the thinking-level picker has its metadata.
>
> - The owner carries the terms-of-service risk, chosen knowingly. The sharpest case is Durable agents on a Claude subscription: a third-party harness using subscription OAuth, where Anthropic's terms describe OAuth for its own applications.
> - At a usage limit a thread pauses and t3 auto-resumes at the reset time; it never falls back to the proxy key, which would turn a pause into spend.

### 2026-11-11: why it changed

The proxy already holds the owner's subscriptions, pools several accounts per vendor, refreshes their tokens and rotates between them when one is limited. Holding Subscription logins in t3flare as well would have meant a second refresher for the same rotating tokens, one sign-in per Environment, a broker, sealed storage and vendor-specific request shapes (pi-ai's Claude Code identity, ChatGPT token sharing) to keep current. The step 2a part 2 plan that would have built them (branch `step-2a2`, `docs/steps/step-2a2-plan.md`) is shelved.

## Refinement (SPI-1004): keys typed into t3 are refused for now (owner decision D5)

**Lifted** (owner, 2026-11-12, back to stock): see the last refinement.

Some stock t3 features keep a credential the owner types into t3's settings: cloud voice transcription (a vendor speech key), custom text generators (a vendor key per generator), and `request_secret` (an agent asks the owner for a secret). Each would put a credential in t3flare beside the proxy key, which this ADR rules out. They are **refused for now**:

- `cloudVoiceTranscription` is stripped.
- `textGenerators` is locked empty by t3flare's managed policy (ADR-0023).
- Agents are not offered `request_secret` (ADR-0022).

Text generation itself runs on the proxy through the Durable agent provider. A secret provider such as 1Password may come later through the broker pattern: the Environment DO fetches a secret per use and never stores it (ADR-0018's shape). That would take its own decision.

## Refinement (tools step): owner-added MCP servers' credentials (owner decision (b))

An exception to D5. A direct MCP server's credential is a header value the owner types once in the harness panel, or an OAuth sign-in he completes there (per server name and URL, owner-only, refreshed on use).

- It is stored write-only in the Environment DO's secret store, never read back (the API answers `set`, `setAt` and an HMAC fingerprint), and never in a Session, a Workspace, a Container or a log.
- Only the owner sets it, and removing the server deletes it at once.
- It is sent only from the strictly public MCP Worker, to that server's URL (ADR-0028).

Commissary's tools key is not typed in: it is `MODEL_PROXY_API_KEY`, a deploy secret, read through `toolsKeyOf(env)`. (Superseded by SPI-1160: Commissary is a direct server whose key the owner types in the panel; ADR-0028's SPI-1160 refinement.)

Subsumed by D5's lifting (below): what this exception allowed for MCP servers is now the general rule.

## Refinement (back to stock, owner 2026-11-12): D5 lifted

Owner, 2026-11-12, back to stock (scope audit row 12). t3's typed-key settings work as in stock t3: the owner may type a
vendor key into t3, and t3 keeps it in the Environment's secret store as it keeps its other secrets.

- Custom text generators: `textGenerators` is no longer locked by the managed policy (ADR-0023).
- Cloud voice transcription: `cloudVoiceTranscription` is advertised again. It is not host-bound: t3's `CloudSpeech`
  calls the vendor over fetch with the typed key, from the Environment DO.
- `request_secret` is offered to Durable agents (ADR-0022's back-to-stock refinement); CLI agents already had t3's list.
- The tools step's exception for owner-added MCP servers' credentials is subsumed.

The rest of this ADR stands: every model call of t3flare's own (Durable agents, CLI agents, titles and commit text by
default) still goes to the Model proxy, and no Subscription login is held. A text generator the owner adds is his
choice of a second path, as in stock t3.

## Refinement (parity batch 2, G8): reading usage and limits from the proxy

t3's Usage page and limit meters read Commissary's management API from the Environment Worker (`apps/environment/src/usage/`), with an org-admin management key and, on a self-hosted Commissary, an Access service token: Worker secrets, optional, never in a Container. Nothing is read from a vendor. See `docs/model-proxy.md`, "Usage and limits".
