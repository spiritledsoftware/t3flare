// The model relay (SPI-1167; ADR-0016's model relay refinement): CLI agents reach Model endpoints at
// `http://computer.internal/t3flare/model/<endpointId>/…` in their Container, with a per-process **model handle** as
// their key. The Workers check the handle, swap in the endpoint's own credential and stream the request to the
// endpoint's base URL unchanged. These are the pieces both Workers share: the route, the handle's variable, and what the
// Environment answers for an endpoint (its target with the credential in its header). A CLI adds only its own config.
// SPI-1171: a sign-in's credential is the Credential broker's access token, asked for at each request, as a bearer; which
// CLI takes which sign-in is `RELAYED_SIGN_INS`.
import {
  ENDPOINT_APIS,
  ENDPOINT_ID,
  type EndpointApi,
  type EndpointAuth,
  endpointLabel,
  isLegacyClaudeAuth,
  isSignIn,
  LEGACY_CLAUDE_NOTICE,
  type ModelEndpoint,
  type ModelEndpoints,
  type SignIn,
  SIGN_INS,
  signInRequestTarget,
} from "./endpoints.ts";

/** The relay's path prefix in the Container's egress host. */
export const MODEL_RELAY_PREFIX = "/t3flare/model/";

/** The variable a CLI process reads its model handle from (Codex's provider `env_key`). */
export const MODEL_HANDLE_ENV = "T3FLARE_MODEL_HANDLE";

/**
 * OpenCode Console refresh & API bridge in `WorkspaceProxy` (Option B2b): unmodified `opencode` points its Console
 * `server` metadata here so single-use rotating refresh tokens stay exclusively in the Environment DO broker.
 */
export const OPENCODE_CONSOLE_PREFIX = "/t3flare/opencode-console";
export const OPENCODE_CONSOLE_URL = `http://computer.internal${OPENCODE_CONSOLE_PREFIX}`;
export const OPENCODE_CONSOLE_ORIGIN = "https://opencode.ai/console";
/** Per-process handle env var minted by `WorkspaceDO` for OpenCode direct launches (mutually exclusive with `MODEL_HANDLE_ENV`). */
export const OPENCODE_CONSOLE_HANDLE_ENV = "T3FLARE_OPENCODE_CONSOLE_HANDLE";

/** An endpoint's base URL as a CLI in the Container reaches it through the relay. */
export const modelRelayUrl = (endpointId: string): string =>
  `http://computer.internal${MODEL_RELAY_PREFIX}${endpointId}`;

/**
 * The relay's id for a request routed by its body's model (SPI-1168): a CLI that takes one base URL per process (Claude
 * Code's `ANTHROPIC_BASE_URL`) names its model as `<endpointId>/<modelId>`, and the relay sends the request to that
 * endpoint with the model's own id in the body. Never an endpoint's id (`ENDPOINT_ID` has no `_`).
 */
export const MODEL_ROUTED_ID = "_";

/** The model-routed base URL: every endpoint the process's handle is for, chosen per request by the body's model slug. */
export const modelRoutedRelayUrl = modelRelayUrl(MODEL_ROUTED_ID);

/**
 * Provider-instance relay target id namespace for Antigravity API-key modes (SPI-1462; ADR-0051 §4): `ag-` followed by
 * 32 lowercase hex digits (the first 128 bits of SHA-256 of the provider `instanceId`). Length 35 is strictly longer
 * than `ENDPOINT_ID`'s 32-character maximum, so it can never collide with any Owner-chosen Model endpoint id.
 */
export const ANTIGRAVITY_RELAY_PREFIX = "ag-";
export const ANTIGRAVITY_RELAY_TARGET_ID = /^ag-[0-9a-f]{32}$/;

/** Whether `id` is an Antigravity provider-instance relay target id (`ag-<32 lowercase hex>`). */
export const isAntigravityRelayTargetId = (id: string): boolean => ANTIGRAVITY_RELAY_TARGET_ID.test(id);

/** Whether `id` is any relay target id accepted in `/t3flare/model/<id>/…`: a Model endpoint id or an Antigravity target id. */
export const isRelayTargetId = (id: string): boolean => ENDPOINT_ID.test(id) || isAntigravityRelayTargetId(id);

/** Deterministic, non-colliding relay target id (`ag-<32 lowercase hex>`) for an Antigravity provider `instanceId`. */
export const antigravityRelayTargetId = async (instanceId: string): Promise<string> => {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(instanceId)));
  let hex = "";
  for (let index = 0; index < 16; index += 1) hex += digest[index]!.toString(16).padStart(2, "0");
  return `${ANTIGRAVITY_RELAY_PREFIX}${hex}`;
};

// Antigravity API-key upstream routing (SPI-1462; ADR-0051 §4). Kept as localized constants so any path nuance revealed
// by Docker M0 verification is a single-line change.

/** Gemini API base URL for `gemini-api-key` mode: no trailing `/v1beta`, because `agy` sends `/v1beta/models/…`. */
export const ANTIGRAVITY_GEMINI_BASE_URL = "https://generativelanguage.googleapis.com";
/** Global Vertex AI host for `agent-platform` when `gcpLocation` is omitted or `global`. */
export const ANTIGRAVITY_VERTEX_GLOBAL_HOST = "aiplatform.googleapis.com";
/** Regional Vertex AI host suffix (`https://<gcpLocation>-aiplatform.googleapis.com`). */
export const ANTIGRAVITY_VERTEX_REGIONAL_SUFFIX = "-aiplatform.googleapis.com";
/** Optional path prefix appended to the Vertex AI base URL (empty unless M0 finds `GOOGLE_VERTEX_BASE_URL` needs one). */
export const ANTIGRAVITY_VERTEX_BASE_PATH = "";

/**
 * Valid Google Cloud locations for Vertex AI: `global`, multi-regions `us` / `eu`, or a GCP region (`us-central1`,
 * `europe-west4`, `northamerica-northeast1`, …). Rejects dots, slashes, ports, credentials, fragments, and control chars
 * so `gcpLocation` can never inject a host or cause SSRF.
 */
export const VERTEX_GCP_LOCATION = /^(?:global|us|eu|[a-z]{2,16}-[a-z]{2,16}[0-9]{1,2})$/;

/**
 * Clear ADR-0024 / ADR-0016 refusal for `agent-platform` (ADR-0051 §4): M0 Docker verification proved `agy` 1.5.19
 * rejects `GOOGLE_API_KEY` Express Mode, demands host Application Default Credentials (gcloud) even with `gcp.project`/
 * `gcp.location` + `GOOGLE_API_KEY`, and ignores `GOOGLE_VERTEX_BASE_URL`.
 */
export const ANTIGRAVITY_AGENT_PLATFORM_REFUSED_MESSAGE =
  "Antigravity Agent Platform (agent-platform) is not supported in the Cloud Environment: agy 1.5.19 requires host Application Default Credentials (gcloud) and ignores GOOGLE_VERTEX_BASE_URL (ADR-0024, ADR-0016); switch to Gemini API key (gemini-api-key) or Gemini Enterprise (oauth-business) in Settings → Providers → Antigravity";

/** Alias for `ANTIGRAVITY_AGENT_PLATFORM_REFUSED_MESSAGE` (kept for existing callers). */
export const ANTIGRAVITY_ADC_REFUSED_MESSAGE = ANTIGRAVITY_AGENT_PLATFORM_REFUSED_MESSAGE;

/** Resolves `gcpLocation` into a Vertex AI base URL, or refuses an invalid / host-injecting location. */
export const vertexBaseUrlFor = (
  gcpLocation: string | undefined,
): { readonly ok: true; readonly baseUrl: string } | { readonly ok: false; readonly message: string } => {
  const raw = (gcpLocation ?? "").trim().toLowerCase();
  if (raw === "" || raw === "global") {
    return { ok: true, baseUrl: `https://${ANTIGRAVITY_VERTEX_GLOBAL_HOST}${ANTIGRAVITY_VERTEX_BASE_PATH}` };
  }
  if (!VERTEX_GCP_LOCATION.test(raw)) {
    return {
      ok: false,
      message: `Antigravity Agent Platform GCP location ${JSON.stringify(gcpLocation)} is not a valid Google Cloud region (for example, global or us-central1)`,
    };
  }
  return {
    ok: true,
    baseUrl: `https://${raw}${ANTIGRAVITY_VERTEX_REGIONAL_SUFFIX}${ANTIGRAVITY_VERTEX_BASE_PATH}`,
  };
};

export type AntigravityRelayAuthMethod = "oauth-personal" | "oauth-business" | "gemini-api-key" | "agent-platform";

/** What the Environment resolves of one Antigravity provider instance before building its relay target. */
export interface AntigravityRelayResolved {
  readonly instanceId: string;
  readonly enabled: boolean;
  readonly authMethod: AntigravityRelayAuthMethod;
  readonly apiKey: string | undefined;
  readonly gcpLocation: string;
  /** True when settings indicate a stored secret that is missing or unreadable in the secret store. */
  readonly unreadable?: boolean;
  /** True when `apiKey` holds a host-bound secret-provider reference (unsupported in the Cloud Environment). */
  readonly secretReference?: boolean;
}

/** The Model relay target for a resolved Antigravity provider instance (pure). */
export const antigravityRelayTargetOf = (
  resolved: AntigravityRelayResolved | undefined,
  targetId: string,
): ModelRelayTarget => {
  if (resolved === undefined) {
    return {
      ok: false,
      status: 404,
      message: `no Antigravity provider instance matches relay target ${targetId}: it was removed, or never saved`,
    };
  }
  if (!resolved.enabled) {
    return { ok: false, status: 403, message: `Antigravity provider instance ${resolved.instanceId} is disabled` };
  }
  // Google ToS (ADR-0051): OAuth / Gemini Enterprise sign-ins run directly from unmodified `agy` to Google and are never relayed.
  if (resolved.authMethod === "oauth-personal" || resolved.authMethod === "oauth-business") {
    return {
      ok: false,
      status: 403,
      message: `Antigravity ${resolved.authMethod} sign-in runs directly to Google and is never routed through the Model relay (ADR-0051)`,
    };
  }
  // M0 Docker verification (SPI-1460; ADR-0051 §4): `agy` 1.5.19 rejects Express API keys and ignores GOOGLE_VERTEX_BASE_URL.
  if (resolved.authMethod === "agent-platform") {
    return { ok: false, status: 403, message: ANTIGRAVITY_AGENT_PLATFORM_REFUSED_MESSAGE };
  }
  if (resolved.secretReference === true) {
    return {
      ok: false,
      status: 403,
      message: `Antigravity provider instance ${resolved.instanceId} uses a host secret-provider reference, which is not available in the Cloud Environment (ADR-0024); enter the API key directly in Settings → Providers → Antigravity`,
    };
  }
  const apiKey = resolved.apiKey;
  if (apiKey === undefined || apiKey === "") {
    if (resolved.unreadable === true) {
      return {
        ok: false,
        status: 503,
        message: `Antigravity provider instance ${resolved.instanceId}'s API key can no longer be read: enter it again in Settings → Providers → Antigravity`,
      };
    }
    return {
      ok: false,
      status: 503,
      message: `Antigravity provider instance ${resolved.instanceId} has no Gemini API key: enter one in Settings → Providers → Antigravity`,
    };
  }
  if (/\s/.test(apiKey)) {
    return { ok: false, status: 400, message: "Antigravity API key must be a single word without whitespace" };
  }
  const credential = credentialHeaderOf("google-generative-ai", apiKey);
  return {
    ok: true,
    api: "google-generative-ai",
    auth: "api-key",
    baseUrl: ANTIGRAVITY_GEMINI_BASE_URL,
    headers: { [credential.name]: credential.value },
    key: apiKey,
  };
};

/**
 * A CLI's provider id for a Model endpoint (Codex's, SPI-1167; OpenCode's, SPI-1169): derived from the endpoint's id,
 * which never changes, so a session that names it resumes. Prefixed, so no endpoint id can take one of the CLI's
 * built-in provider ids (`openai`, `ollama`, `openrouter`, …) and inherit its catalog entry.
 */
export const endpointProviderId = (endpointId: string): string => `t3flare-endpoint-${endpointId}`;

/** The endpoint id a CLI's provider id names (`endpointProviderId`'s inverse), or undefined for any other provider id. */
export const endpointIdOfProvider = (providerId: string): string | undefined => {
  const prefix = endpointProviderId("");
  return providerId.startsWith(prefix) && providerId.length > prefix.length
    ? providerId.slice(prefix.length)
    : undefined;
};

/**
 * What a CLI profile reads of an endpoint it configures for the relay: its id (the route's and the CLI's provider's) and
 * label. A `ModelEndpoint` is one; the narrow type keeps the profiles from reading anything else.
 */
export interface RelayedEndpoint {
  readonly id: string;
  readonly label: string;
}

/** The CLI agents on the model relay. */
export type RelayCli = "codex" | "claude" | "opencode" | "pi";

/**
 * The sign-ins each CLI takes through the relay (SPI-1171; updated ADR-0051 / SPI-1467): Codex the ChatGPT sign-in
 * (a Responses provider), OpenCode and pi every active sign-in (ChatGPT, GitHub Copilot). Claude Code's Claude plan
 * runs via CLI sign-in (never through the Model relay). An endpoint with a key or none is every CLI's whose API
 * it speaks.
 */
export const RELAYED_SIGN_INS: Readonly<Record<RelayCli, ReadonlyArray<SignIn>>> = {
  codex: ["chatgpt"],
  claude: [],
  opencode: SIGN_INS,
  pi: SIGN_INS,
};

/**
 * The endpoints the model relay carries for `cli`: every active one with a key or none, and the sign-ins `cli` takes
 * (`RELAYED_SIGN_INS`). Retired legacy `auth: "claude"` endpoints are excluded. Every CLI's list of endpoints starts
 * here, so none lists one it cannot reach.
 */
export const relayedEndpoints = (endpoints: ModelEndpoints | undefined, cli: RelayCli): ReadonlyArray<ModelEndpoint> =>
  (endpoints?.endpoints ?? []).filter(
    (endpoint) =>
      !isLegacyClaudeAuth(endpoint.auth) && (!isSignIn(endpoint.auth) || RELAYED_SIGN_INS[cli].includes(endpoint.auth)),
  );

/** The endpoints relayed for `cli` that speak `api`, in the owner's order: those it reaches through the relay. */
export const endpointsOfApi = (
  endpoints: ModelEndpoints | undefined,
  api: EndpointApi,
  cli: RelayCli,
): ReadonlyArray<ModelEndpoint> => relayedEndpoints(endpoints, cli).filter((endpoint) => endpoint.api === api);

// What each API knows of keys and headers, in one place: the header its key goes in, and the request headers a CLI's
// client sends that the endpoint needs. The relay takes a handle from the key headers and forwards only the allowed
// headers (ADR-0034 §4: the key goes only to its target, headers included; a header-routed gateway must never get a
// host or a route from the Container).

/** The header an API takes its key in, and the value it sends. */
export const credentialHeaderOf = (
  api: EndpointApi,
  apiKey: string,
): { readonly name: string; readonly value: string } => {
  switch (api) {
    case "anthropic-messages":
      return { name: "x-api-key", value: apiKey };
    case "google-generative-ai":
      return { name: "x-goog-api-key", value: apiKey };
    case "openai-responses":
    case "openai-completions":
    case "mistral-conversations":
      return { name: "authorization", value: `Bearer ${apiKey}` };
  }
};

/** Every header a key goes in, for any API (lowercase), plus Azure's `api-key`: where a CLI's handle may come. */
export const KEY_HEADERS: ReadonlyArray<string> = [
  ...new Set([...ENDPOINT_APIS.map((api) => credentialHeaderOf(api, "").name), "api-key"]),
];

/** Request headers every API's requests may carry: the body's type and length, and what the client accepts. */
const FORWARDED_HEADERS: ReadonlyArray<string> = ["content-type", "content-length", "accept"];

/** The request headers of each API its clients send and the endpoint reads (versions and betas), beside the shared ones. */
const API_HEADERS: Readonly<Record<EndpointApi, ReadonlyArray<string>>> = {
  "anthropic-messages": ["anthropic-version", "anthropic-beta"],
  "openai-responses": ["openai-beta"],
  "openai-completions": ["openai-beta"],
  "google-generative-ai": [],
  "mistral-conversations": [],
};

/** The request headers the relay forwards for `api` (lowercase); every other header of the Container's is dropped. */
export const forwardedHeadersOf = (api: EndpointApi): ReadonlySet<string> =>
  new Set([...FORWARDED_HEADERS, ...API_HEADERS[api]]);

/**
 * The header a credential goes in at the relay: an API key in its API's (`credentialHeaderOf`); a sign-in's access token
 * always as a bearer (`authorization`), on every sign-in's API.
 */
export const credentialHeaderFor = (
  api: EndpointApi,
  auth: EndpointAuth,
  credential: string,
): { readonly name: string; readonly value: string } =>
  isSignIn(auth) ? { name: "authorization", value: `Bearer ${credential}` } : credentialHeaderOf(api, credential);

/** Where the relay sends an endpoint's request: its API, auth, base URL and the headers to add (its credential's among them). */
export interface RelayTarget {
  readonly api: EndpointApi;
  /** The endpoint's auth: a key, none, or a sign-in (SPI-1171), by which its failures are classified (SPI-1172). */
  readonly auth: EndpointAuth;
  readonly baseUrl: string;
  readonly headers: Readonly<Record<string, string>>;
}

/**
 * Why a sign-in gives no token now, as the Credential broker says it (SPI-1164, SPI-1171): signed out (sign in again), or
 * a passing failure, with when its vendor allows the next renewal (`retryAt`) while a back-off holds. Never a token.
 */
export interface SignInRefusal {
  readonly signedOut: boolean;
  readonly problem: string;
  readonly retryAt?: number;
}

/** A sign-in's answer in an Environment with no Credential broker. */
export const NO_CREDENTIAL_BROKER: SignInRefusal = {
  signedOut: true,
  problem: "this Environment has no Credential broker",
};

/**
 * A sign-in's refusal at the relay, by the one switch (`signedOut`): 401 and `sign_in_refused` signed out (sign in
 * again), 503 and `unavailable` a passing failure (retry); the codes are SPI-1172's table's.
 */
export const signInRefusalOutcome = (
  refusal: SignInRefusal,
):
  | { readonly status: 401; readonly code: "sign_in_refused" }
  | { readonly status: 503; readonly code: "unavailable" } =>
  refusal.signedOut ? { status: 401, code: "sign_in_refused" } : { status: 503, code: "unavailable" };

/** A sign-in's refusal at the relay, with the endpoint's API (the error's shape) and kind (the text's name). */
export interface RelaySignInRefusal extends SignInRefusal {
  readonly api: EndpointApi;
  readonly kind: SignIn;
}

/**
 * What the Environment answers the relay for an endpoint: where to send the request (its base URL) and the headers to
 * add (the endpoint's own, then its credential's), or why not, as an HTTP status. `key` is the credential the headers
 * carry, for the Workspace DO's sync guard to look for (by hash), never to send anywhere else. A sign-in's refusal says
 * why (`signIn`), and the relay words it for the CLI (the Session's text, naming the sign-in).
 */
export type ModelRelayTarget =
  | (RelayTarget & { readonly ok: true; readonly key: string | null })
  | { readonly ok: false; readonly status: number; readonly message: string; readonly signIn?: RelaySignInRefusal };

/** The Credential broker's answer for a sign-in, as the relay reads it (the Environment's `BrokerAccess`). */
export type RelaySignInAccess =
  | {
      readonly ok: true;
      readonly accessToken: string;
      readonly baseUrl?: string;
      readonly headers?: Readonly<Record<string, string>>;
    }
  | ({ readonly ok: false } & SignInRefusal);

/** What the store's `resolve` gives the relay: the endpoint with its key, or its sign-in's answer at this request. */
export interface RelayResolved {
  readonly endpoint: ModelEndpoint;
  readonly apiKey: string | undefined;
  readonly unreadable: boolean;
  readonly signIn?: RelaySignInAccess;
}

/**
 * The paths below a sign-in's base URL the relay carries, by kind: its inference calls only, as the CLIs make them
 * (OpenAI Responses), each a POST. Any other path is refused before the vendor is asked, so a subscription's token
 * never goes there.
 */
export const SIGN_IN_RELAY_PATHS: Readonly<Record<SignIn, ReadonlyArray<string>>> = {
  chatgpt: ["/responses"],
  copilot: ["/responses"],
};

/** Whether the relay carries a `method` request to `path` (below the base URL, no query) on a `kind` sign-in. */
export const signInRelayAllows = (kind: SignIn, method: string, path: string): boolean =>
  method === "POST" && SIGN_IN_RELAY_PATHS[kind].includes(path);

/** A sign-in endpoint's target with the broker's token (`signInRequestTarget`, the Session's rule), or why not. */
const signInRelayTarget = (endpoint: ModelEndpoint, kind: SignIn, access: RelaySignInAccess): ModelRelayTarget => {
  if (!access.ok) {
    const signIn: RelaySignInRefusal = {
      api: endpoint.api,
      kind,
      signedOut: access.signedOut,
      problem: access.problem,
      ...(access.retryAt === undefined ? {} : { retryAt: access.retryAt }),
    };
    return {
      ok: false,
      status: signInRefusalOutcome(signIn).status,
      message: `the Model endpoint ${endpoint.id}'s sign-in gave no token (${access.problem})`,
      signIn,
    };
  }
  const sent = signInRequestTarget(endpoint, access);
  const credential = credentialHeaderFor(endpoint.api, kind, access.accessToken);
  const headers = Object.fromEntries(
    Object.entries(sent.headers).filter(([name]) => name.toLowerCase() !== credential.name),
  );
  return {
    ok: true,
    api: endpoint.api,
    auth: kind,
    baseUrl: sent.baseUrl,
    headers: { ...headers, [credential.name]: credential.value },
    key: access.accessToken,
  };
};

/** The relay's target for a resolved endpoint and its key or sign-in (pure; the store's `resolve` gives them). */
export const relayTargetOf = (resolved: RelayResolved | undefined, endpointId: string): ModelRelayTarget => {
  if (resolved === undefined)
    return { ok: false, status: 404, message: `no Model endpoint ${endpointId}: it was removed, or never saved` };
  const { endpoint, apiKey } = resolved;
  if (isLegacyClaudeAuth(endpoint.auth))
    return { ok: false, status: 410, message: `${endpointLabel(endpointId)}: ${LEGACY_CLAUDE_NOTICE}` };
  if (isSignIn(endpoint.auth))
    return signInRelayTarget(endpoint, endpoint.auth, resolved.signIn ?? { ok: false, ...NO_CREDENTIAL_BROKER });
  if (endpoint.auth === "none")
    return {
      ok: true,
      api: endpoint.api,
      auth: "none",
      baseUrl: endpoint.baseUrl,
      headers: { ...endpoint.headers },
      key: null,
    };
  if (apiKey === undefined) {
    return {
      ok: false,
      status: 503,
      message: resolved.unreadable
        ? `the Model endpoint ${endpointId}'s API key can no longer be read: enter it again on the Settings page`
        : `the Model endpoint ${endpointId} has no API key`,
    };
  }
  const credential = credentialHeaderOf(endpoint.api, apiKey);
  // The endpoint's own headers never carry a credential (validateEndpoint), so the key's header is the only one.
  const headers = Object.fromEntries(
    Object.entries(endpoint.headers).filter(([name]) => name.toLowerCase() !== credential.name),
  );
  return {
    ok: true,
    api: endpoint.api,
    auth: "api-key",
    baseUrl: endpoint.baseUrl,
    headers: { ...headers, [credential.name]: credential.value },
    key: apiKey,
  };
};
