// The Model endpoints' store (SPI-1162; draft ADR-0034): the owner's endpoints as their own entity in the Environment DO's
// storage, under their own key with their own revision, apart from the Harness settings and the Environment settings
// (ADR-0032), so a change to one never makes another's readers take it again. Sessions take a new revision at a turn's
// start; the Pi Durable picker reads it at once.
//
// The entity holds no secret. An endpoint's API key is sealed apart from it (credentials/sealed.ts), write-only: what
// the panel shows is that it is set, when, its fingerprint, and whether it still opens. A saved key goes only to the
// target it was saved with (API, base URL and headers, `sameTarget`): an edit that moves any of them must give the key
// again. A sealed key exists only beside its endpoint: every check runs before a key is sealed, and a key left without
// one is removed. `resolve` gives an endpoint with its key to a caller in this object that uses it (a Session's
// credential request; the model relay, SPI-1167); the endpoint it returns is the key's target.
//
// A sign-in endpoint (SPI-1164) has no key: its tokens are the Credential broker's (credentials/broker.ts), and a
// Session's request for its credential gets the broker's access token, again only for the endpoint's target now. Its API
// and base URL are the sign-in's own, it has no headers, and its auth never changes (remove it to change it). A Copilot
// sign-in's (SPI-1166) stored base URL is a stand-in: the broker gives the one its token names, with the editor headers,
// beside each token.
import { storedValueProblem } from "@t3flare/harness-registry";
import {
  EMPTY_ENDPOINTS,
  type EndpointApi,
  type EndpointCredential,
  type EndpointCredentialRequest,
  endpointModelOf,
  type EndpointInput,
  type EndpointModel,
  type EndpointModelInput,
  isLegacyClaudeAuth,
  isSignIn,
  LEGACY_CLAUDE_NOTICE,
  type ModelEndpoint,
  type ModelEndpoints,
  sameTarget,
  SIGN_INS,
  type SignIn,
  validateEndpoint,
} from "@t3flare/models/endpoints";
import { knownModel } from "@t3flare/models/known";
import { NO_CREDENTIAL_BROKER } from "@t3flare/models/relay";

import type { BrokerAccess, CredentialBroker } from "../credentials/broker.ts";
import { CredentialsKeyMissing, type SealedMark, type SealedStore } from "../credentials/sealed.ts";
import type { KvStorage } from "../harness/keys.ts";

/** Substring marker of a Claude subscription OAuth access token (checked via `.includes`): refused as an API key (ADR-0051, SPI-1467). */
const CLAUDE_OAUTH_TOKEN_MARK = "sk-ant-oat";

export const ENDPOINTS_KEY = "t3flare:endpoints:settings";
/** Per-vendor terms acknowledgement timestamps (`Record<SignIn, number>`): remembered once per vendor across sign-ins. */
export const TERMS_ACK_KEY = "t3flare:endpoints:terms-acknowledged";

/** The sealed name of an endpoint's API key. */
export const endpointKeyName = (id: string): string => `endpoint/${id}/api-key`;

export type EndpointSave =
  | {
      readonly ok: true;
      readonly endpoints: ModelEndpoints;
      readonly endpoint: ModelEndpoint;
      readonly before: ModelEndpoint | undefined;
      readonly added: boolean;
      readonly key: SealedMark;
    }
  | { readonly ok: false; readonly error: string };

export type EndpointRemove =
  | { readonly ok: true; readonly endpoints: ModelEndpoints; readonly removed: ModelEndpoint }
  | { readonly ok: false; readonly error: string };

/**
 * An endpoint with its key; `unreadable` when a key is stored that this Environment's credentials key no longer opens. A
 * sign-in endpoint's credential is the Credential broker's answer at this call (`signIn`, SPI-1171): its access token,
 * renewed first when near its expiry, or why not.
 */
export interface ResolvedEndpoint {
  readonly endpoint: ModelEndpoint;
  readonly apiKey: string | undefined;
  readonly unreadable: boolean;
  readonly signIn?: BrokerAccess;
}

export interface EndpointStore {
  /** Whether the Environment has a credentials key, without which no API key is stored. */
  readonly sealing: boolean;
  load(): ModelEndpoints;
  /**
   * Adds the endpoint, or edits the one with its id (ids never change). `apiKey`: a value replaces the key; absent (or
   * empty) keeps it, unless the edit moves the target (API, base URL or headers), which is refused without a new key. An
   * API-key endpoint must end with a key; one with no auth keeps none. A new endpoint always needs its key given.
   */
  save(input: unknown, key: { readonly apiKey?: string }): Promise<EndpointSave>;
  remove(id: string): EndpointRemove;
  /** The key's mark, with whether it still opens. */
  keyStatus(id: string): Promise<SealedMark>;
  /** An endpoint with its key, for a caller here that uses it: the endpoint returned is the key's target. */
  resolve(id: string): Promise<ResolvedEndpoint | undefined>;
  /**
   * A Session's request for a key it will send to `target`: the key only when that is the endpoint's target now
   * (`changed` otherwise, as for an endpoint that is gone).
   */
  credential(request: EndpointCredentialRequest): Promise<EndpointCredential>;
  /** Sign-in vendors whose terms the Owner has already acknowledged in this Environment. */
  acknowledgedTerms(): ReadonlyArray<SignIn>;
  /** Remembers that the Owner acknowledged `kind`'s vendor terms, so later sign-ins do not re-prompt. */
  acknowledgeTerms(kind: SignIn, at?: number): void;
}

/** Each model with its metadata, pi-ai's where its catalog knows the model (the owner's own fields win). */
export const modelsWithMetadata = (
  endpoint: { readonly api: EndpointApi; readonly baseUrl: string },
  models: ReadonlyArray<EndpointModelInput>,
): Array<EndpointModel> => models.map((model) => endpointModelOf(model, knownModel(model.id, endpoint)));

/** The endpoint as stored. */
const withMetadata = (input: EndpointInput): ModelEndpoint => ({
  ...input,
  models: modelsWithMetadata(input, input.models),
});

/** `current` with `endpoint` added, or in place of the one with its id, at the next revision. */
const withEndpoint = (current: ModelEndpoints, endpoint: ModelEndpoint): ModelEndpoints => ({
  revision: current.revision + 1,
  endpoints: current.endpoints.some((entry) => entry.id === endpoint.id)
    ? current.endpoints.map((entry) => (entry.id === endpoint.id ? endpoint : entry))
    : [...current.endpoints, endpoint],
});

/** A sign-in's answer in an Environment with no Credential broker. */
const NO_BROKER: BrokerAccess = { ok: false, ...NO_CREDENTIAL_BROKER };

/** The save in flight, per storage. */
const saving = new WeakMap<object, Promise<unknown>>();

/** Recursively freezes a plain JSON-like value so callers cannot mutate a cached snapshot. */
const deepFreeze = <T>(value: T): T => {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  return Object.freeze(value);
};

export const endpointStore = (
  kv: KvStorage,
  sealed: SealedStore,
  signIns?: Pick<CredentialBroker, "access">,
): EndpointStore => {
  // Single-writer EnvironmentDO memo: caches the parsed endpoints entity and decrypted non-sign-in targets
  // ("api-key" | "none") in memory. Sign-in broker tokens are NEVER cached here, and save()/remove() synchronously
  // invalidate both caches before returning so key rotation/revocation takes effect with 0 ms lag.
  let cacheEpoch = 0;
  let cachedEndpoints: ModelEndpoints | undefined;
  const cachedResolved = new Map<string, ResolvedEndpoint>();
  const invalidate = (): void => {
    cacheEpoch++;
    cachedEndpoints = undefined;
    cachedResolved.clear();
  };
  const load = (): ModelEndpoints => {
    if (cachedEndpoints === undefined) {
      cachedEndpoints = deepFreeze(kv.get<ModelEndpoints>(ENDPOINTS_KEY) ?? EMPTY_ENDPOINTS);
    }
    return cachedEndpoints;
  };
  const keyMark = (id: string) => sealed.mark(endpointKeyName(id));
  const resolveApiKeyEndpoint = async (endpoint: ModelEndpoint): Promise<ResolvedEndpoint> => {
    const cached = cachedResolved.get(endpoint.id);
    if (cached !== undefined) return cached;
    const epoch = cacheEpoch;
    const apiKey = await sealed.open(endpointKeyName(endpoint.id));
    const resolved: ResolvedEndpoint = Object.freeze({
      endpoint,
      apiKey,
      unreadable: apiKey === undefined && keyMark(endpoint.id).set,
    });
    if (cacheEpoch === epoch && !resolved.unreadable) {
      cachedResolved.set(endpoint.id, resolved);
    }
    return resolved;
  };
  const save = async (input: unknown, { apiKey }: { readonly apiKey?: string }): Promise<EndpointSave> => {
    const valid = validateEndpoint(input);
    if (!valid.ok) return valid;
    const { id } = valid.endpoint;
    const given = apiKey === undefined || apiKey === "" ? undefined : apiKey;
    // Every check runs before anything is sealed: a refused save leaves no key behind.
    const refusal = (): string | undefined => {
      const current = load();
      const seen = current.endpoints.find((entry) => entry.id === id);
      // The one bound on how many endpoints and models: they are one Durable Object value together.
      const tooLarge = storedValueProblem("the endpoints", withEndpoint(current, withMetadata(valid.endpoint)));
      if (tooLarge !== undefined) return tooLarge;
      if (seen !== undefined && isLegacyClaudeAuth(seen.auth)) return LEGACY_CLAUDE_NOTICE;
      if (
        seen !== undefined &&
        seen.auth !== valid.endpoint.auth &&
        (isSignIn(seen.auth) || isSignIn(valid.endpoint.auth))
      ) {
        return "an endpoint's sign-in is fixed: remove it to change its auth";
      }
      if (isSignIn(valid.endpoint.auth))
        return given === undefined ? undefined : "a sign-in endpoint takes no API key: its credential is its sign-in";
      if (valid.endpoint.auth === "none")
        return given === undefined ? undefined : "an endpoint with no auth takes no API key";
      if (given !== undefined) {
        // One word, as a header value takes it; its length is bounded by the sealed value that holds it (SPI-1366).
        if (/\s/.test(given)) return "the API key is one word";
        // pi-ai sends such a token with Claude Code's request shape, and Anthropic prohibits routing Claude plan OAuth
        // tokens through third-party proxies (ADR-0051, SPI-1467).
        return given.includes(CLAUDE_OAUTH_TOKEN_MARK)
          ? "that is a Claude subscription token, not an API key: use an Anthropic API key here, or sign in via Claude Code's CLI sign-in (Settings → Providers → Claude)"
          : undefined;
      }
      // Keyless: only an existing API-key endpoint keeps its key, and only at the same target.
      if (seen === undefined || seen.auth !== "api-key" || !keyMark(id).set)
        return "an API-key endpoint needs its API key";
      if (!sameTarget(seen, valid.endpoint))
        return "a new API, base URL or header needs the API key entered again: the saved key goes only where it was saved for";
      return undefined;
    };
    const before = refusal();
    if (before !== undefined) return { ok: false, error: before };
    if (given !== undefined) {
      // A new endpoint's id may hold a key left from a refused or interleaved save: it is replaced here.
      try {
        await sealed.put(endpointKeyName(id), given);
      } catch (error) {
        if (error instanceof CredentialsKeyMissing) return { ok: false, error: error.message };
        throw error;
      }
      invalidate();
    }
    // From here on nothing awaits: the checks run again on the entity as it is now, then it is read, bumped and written
    // in one step, so interleaved saves never write from a stale copy.
    const after = refusal();
    const current = load();
    const previous = current.endpoints.find((entry) => entry.id === id);
    if (after !== undefined) {
      // An endpoint that does not exist keeps no key.
      if (previous === undefined) {
        sealed.remove(endpointKeyName(id));
        invalidate();
      }
      return { ok: false, error: after };
    }
    if (valid.endpoint.auth !== "api-key") sealed.remove(endpointKeyName(id));
    const endpoint = withMetadata(valid.endpoint);
    const endpoints = withEndpoint(current, endpoint);
    kv.put(ENDPOINTS_KEY, endpoints);
    invalidate();
    return { ok: true, endpoints, endpoint, before: previous, added: previous === undefined, key: keyMark(id) };
  };
  return {
    sealing: sealed.available,
    load,
    keyStatus: (id) => sealed.inspect(endpointKeyName(id)),
    // One save at a time per storage: its checks, its seal and its write are never interleaved with another's.
    save: (input, key) => {
      const next = (saving.get(kv) ?? Promise.resolve()).then(() => save(input, key));
      saving.set(
        kv,
        next.catch(() => undefined),
      );
      return next;
    },
    remove: (id) => {
      const current = load();
      const removed = current.endpoints.find((entry) => entry.id === id);
      if (removed === undefined) return { ok: false, error: `no endpoint ${id}` };
      const endpoints: ModelEndpoints = {
        revision: current.revision + 1,
        endpoints: current.endpoints.filter((entry) => entry.id !== id),
      };
      kv.put(ENDPOINTS_KEY, endpoints);
      sealed.remove(endpointKeyName(id));
      invalidate();
      return { ok: true, endpoints, removed };
    },
    resolve: async (id) => {
      const cached = cachedResolved.get(id);
      if (cached !== undefined) return cached;
      const endpoint = load().endpoints.find((entry) => entry.id === id);
      if (endpoint === undefined) return undefined;
      if (isLegacyClaudeAuth(endpoint.auth)) return { endpoint, apiKey: undefined, unreadable: false };
      // A sign-in's token is the broker's, asked for now (SPI-1171: the model relay asks at every request, so a token
      // renewed mid-thread is the next request's), never kept here.
      if (isSignIn(endpoint.auth))
        return {
          endpoint,
          apiKey: undefined,
          unreadable: false,
          signIn: signIns === undefined ? NO_BROKER : await signIns.access(id),
        };
      if (endpoint.auth !== "api-key") {
        const resolved: ResolvedEndpoint = Object.freeze({ endpoint, apiKey: undefined, unreadable: false });
        cachedResolved.set(id, resolved);
        return resolved;
      }
      return resolveApiKeyEndpoint(endpoint);
    },
    credential: async ({ endpointId, target }) => {
      const endpoint = load().endpoints.find((entry) => entry.id === endpointId);
      if (endpoint === undefined || !sameTarget(endpoint, target)) return { apiKey: null, changed: true };
      if (isLegacyClaudeAuth(endpoint.auth)) return { apiKey: null, signedOut: true, problem: LEGACY_CLAUDE_NOTICE };
      if (endpoint.auth === "none") return { apiKey: null };
      if (isSignIn(endpoint.auth)) {
        if (signIns === undefined) return { apiKey: null, signedOut: true, problem: NO_CREDENTIAL_BROKER.problem };
        const access = await signIns.access(endpointId);
        // Where the token goes and the headers it takes, when the token decides (Copilot's): the broker's, never stored here.
        return access.ok
          ? {
              apiKey: access.accessToken,
              expiresAt: access.expiresAt,
              ...(access.baseUrl === undefined ? {} : { baseUrl: access.baseUrl }),
              ...(access.headers === undefined ? {} : { headers: access.headers }),
            }
          : { apiKey: null, ...(access.signedOut ? { signedOut: true } : {}), problem: access.problem };
      }
      const { apiKey, unreadable } = await resolveApiKeyEndpoint(endpoint);
      return apiKey === undefined ? { apiKey: null, ...(unreadable ? { unreadable: true } : {}) } : { apiKey };
    },
    acknowledgedTerms: () => {
      const stored = kv.get<Record<string, unknown>>(TERMS_ACK_KEY);
      if (stored === undefined || stored === null || typeof stored !== "object") return [];
      return Object.entries(stored)
        .filter(
          ([kind, at]) =>
            (SIGN_INS as ReadonlyArray<string>).includes(kind) && typeof at === "number" && Number.isFinite(at),
        )
        .map(([kind]) => kind as SignIn);
    },
    acknowledgeTerms: (kind, at = 0) => {
      const stored = kv.get<Record<string, number>>(TERMS_ACK_KEY);
      const next: Record<string, number> =
        stored !== undefined && stored !== null && typeof stored === "object" ? { ...stored } : {};
      if (typeof next[kind] !== "number") {
        next[kind] = at;
        kv.put(TERMS_ACK_KEY, next);
      }
    },
  };
};
