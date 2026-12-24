// @effect-diagnostics globalDate:off
// Owner-client redirect URIs (ADR-0053): validation against Cloudflare Access's DCR `allowed_uris` contract, seeded DO
// KV storage with optimistic concurrency, and deploy-prod.yml tracking with lazy settlement.
import { storedValueProblem } from "@t3flare/harness-registry";

import type { KvStorage } from "../harness/keys.ts";
import type { ActionsClient } from "../updates/actions.ts";
import { SETTINGS_OAUTH_REDIRECT_URIS } from "./endpointLayout.ts";

export const REDIRECT_URIS_KEY = "t3flare:settings:redirect-uris";
export const REDIRECT_URIS_DEPLOY_KEY = "t3flare:settings:redirect-uris-deploy";

export const REDIRECT_URIS_DEPLOY_WORKFLOW = "deploy-prod.yml";
/** How long a dispatch may go unlisted by GitHub before settling as failed (matches ADR-0037 `UNLISTED_MS`). */
export const REDIRECT_URIS_UNLISTED_MS = 15 * 60_000;
/**
 * How long a running `deploy-prod.yml` may stay in flight after leaving the queue: `deploy-prod.yml`'s 45-minute
 * `timeout-minutes` plus a 15-minute runner startup/teardown margin (ADR-0048 §1).
 */
export const REDIRECT_URIS_DEPLOY_EXPIRY_MS = 60 * 60_000;
/** Clock-skew lookback when matching a newly dispatched workflow run on GitHub Actions (matches `updates/records.ts`). */
const FIND_RUN_LOOKBACK_MS = 60_000;

export const REDIRECT_URIS_EMPTY_COPY =
  "No non-loopback redirect URIs configured (localhost and 127.0.0.1 remain allowed).";

export const NO_REDIRECT_URI_DISPATCH =
  "This Environment has no update target (T3FLARE_UPDATE_REPO) to dispatch a prod deploy.";

export const redirectUrisRunName = (id: string) => `Deploy prod settings ${id}`;

const RFC3986_SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const FORBIDDEN_SCHEMES = new Set(["javascript:", "data:", "vbscript:", "file:", "blob:", "about:"]);
const LOOPBACK_HOSTS = new Set(["localhost", "localhost.", "127.0.0.1"]);
const FORMAT_CHARS = /\p{Cf}/u;

const hasDisallowedChars = (value: string): boolean => {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return FORMAT_CHARS.test(value);
};

const authorityOf = (raw: string, scheme: string): string | undefined => {
  const prefix = `${scheme}//`;
  if (!raw.toLowerCase().startsWith(prefix)) return undefined;
  const rest = raw.slice(prefix.length);
  const end = rest.search(/[/?#]/);
  return end === -1 ? rest : rest.slice(0, end);
};

/** Validates one redirect URI against Cloudflare Access's DCR `allowed_uris` contract and OAuth 2.1 rules. */
export const validateRedirectUri = (
  raw: unknown,
): { readonly ok: true; readonly uri: string } | { readonly ok: false; readonly error: string } => {
  if (typeof raw !== "string") return { ok: false, error: "Each redirect URI must be a string." };
  if (raw.length === 0) return { ok: false, error: "Redirect URI cannot be empty." };
  if (hasDisallowedChars(raw)) {
    return {
      ok: false,
      error: `Redirect URI ${JSON.stringify(raw)} cannot contain whitespace, control, or hidden formatting characters.`,
    };
  }
  if (raw.includes("\\")) {
    return { ok: false, error: `Redirect URI ${JSON.stringify(raw)} cannot contain backslashes (\\).` };
  }
  if (!RFC3986_SCHEME.test(raw)) {
    return {
      ok: false,
      error: `Redirect URI ${JSON.stringify(raw)} must be an absolute URI with a scheme (e.g. https:// or custom-scheme://).`,
    };
  }
  if (raw.includes("#")) {
    return { ok: false, error: `Redirect URI ${JSON.stringify(raw)} cannot contain a fragment (#).` };
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, error: `Redirect URI ${JSON.stringify(raw)} is not a valid URI.` };
  }

  const scheme = parsed.protocol.toLowerCase();
  if (FORBIDDEN_SCHEMES.has(scheme)) {
    return { ok: false, error: `Redirect URI scheme ${scheme} is not allowed.` };
  }
  const authority = authorityOf(raw, scheme);
  if (parsed.username !== "" || parsed.password !== "" || (authority !== undefined && authority.includes("@"))) {
    return {
      ok: false,
      error: `Redirect URI ${JSON.stringify(raw)} cannot contain embedded credentials or userinfo (@).`,
    };
  }

  if (scheme === "http:") {
    const host = parsed.hostname.toLowerCase();
    if (LOOPBACK_HOSTS.has(host)) {
      return {
        ok: false,
        error:
          "Loopback redirect URIs (localhost and 127.0.0.1) are already allowed automatically and do not need to be added.",
      };
    }
    return {
      ok: false,
      error: "Use https:// for web redirect URIs (OAuth 2.1 requires TLS for non-loopback redirects).",
    };
  }

  if (scheme === "https:") {
    if (parsed.hostname === "") {
      return { ok: false, error: `Redirect URI ${JSON.stringify(raw)} must include a hostname.` };
    }
    if (raw.includes("*")) {
      // Cloudflare Access allows trailing `/*` on HTTPS paths only, with no query string and no other wildcards.
      if (parsed.search !== "" || !raw.endsWith("/*")) {
        return {
          ok: false,
          error: `Wildcards in ${JSON.stringify(raw)} are only allowed as a trailing /* on an https:// path with no query string.`,
        };
      }
      const withoutTrailing = raw.slice(0, -2);
      if (withoutTrailing.includes("*") || parsed.hostname.includes("*")) {
        return {
          ok: false,
          error: `Wildcards in ${JSON.stringify(raw)} are only allowed as a trailing /* on an https:// path (not in the host or mid-path).`,
        };
      }
    }
    return { ok: true, uri: raw };
  }

  // Custom-scheme URIs must match exactly per Cloudflare Access DCR rules (no wildcards).
  if (raw.includes("*")) {
    return {
      ok: false,
      error: `Custom-scheme redirect URI ${JSON.stringify(raw)} cannot contain wildcards (*).`,
    };
  }
  return { ok: true, uri: raw };
};

/** Validates and deduplicates a list of redirect URIs, preserving insertion order. */
export const validateRedirectUris = (
  input: unknown,
): { readonly ok: true; readonly uris: ReadonlyArray<string> } | { readonly ok: false; readonly error: string } => {
  if (!Array.isArray(input)) return { ok: false, error: "Redirect URIs must be an array of strings." };
  const uris: string[] = [];
  const seen = new Set<string>();
  for (const item of input) {
    const checked = validateRedirectUri(item);
    if (!checked.ok) return checked;
    if (!seen.has(checked.uri)) {
      seen.add(checked.uri);
      uris.push(checked.uri);
    }
  }
  return { ok: true, uris };
};

export const sameRedirectUriList = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean =>
  a.length === b.length && a.every((value, index) => value === b[index]);

export interface StoredRedirectUris {
  readonly uris: ReadonlyArray<string>;
  readonly revision: number;
  readonly appliedUris: ReadonlyArray<string>;
  readonly appliedRevision: number;
}

export type SaveRedirectUrisResult =
  | { readonly ok: true; readonly state: StoredRedirectUris; readonly previous: StoredRedirectUris }
  | { readonly ok: false; readonly kind: "conflict"; readonly current: StoredRedirectUris }
  | { readonly ok: false; readonly kind: "too_large"; readonly error: string };

export type MarkAppliedRedirectUrisResult =
  | { readonly ok: true; readonly state: StoredRedirectUris; readonly changed: boolean }
  | { readonly ok: false; readonly kind: "invalid_revision" | "too_large"; readonly error: string };

export interface RedirectUrisStore {
  load(): StoredRedirectUris;
  save(uris: ReadonlyArray<string>, expectedRevision: number): SaveRedirectUrisResult;
  markApplied(revision: number, uris: ReadonlyArray<string>): MarkAppliedRedirectUrisResult;
}

const seededState = (): StoredRedirectUris => ({
  uris: [...SETTINGS_OAUTH_REDIRECT_URIS],
  revision: 0,
  appliedUris: [...SETTINGS_OAUTH_REDIRECT_URIS],
  appliedRevision: 0,
});

export const redirectUrisStore = (kv: KvStorage): RedirectUrisStore => {
  const load = (): StoredRedirectUris => {
    const stored = kv.get<StoredRedirectUris>(REDIRECT_URIS_KEY);
    if (stored === undefined) return seededState();
    return {
      uris: [...stored.uris],
      revision: stored.revision,
      appliedUris: [...stored.appliedUris],
      appliedRevision: stored.appliedRevision,
    };
  };

  return {
    load,
    save: (uris, expectedRevision) => {
      const current = load();
      if (expectedRevision !== current.revision) return { ok: false, kind: "conflict", current };
      const next: StoredRedirectUris = {
        uris: [...uris],
        revision: current.revision + 1,
        appliedUris: [...current.appliedUris],
        appliedRevision: current.appliedRevision,
      };
      // Check both the pending write and the post-deploy state (when `appliedUris` mirrors `uris`) against `DO_VALUE_BYTES`
      // so a saved allowlist can never fail later when `markApplied` writes the applied copy.
      const problem =
        storedValueProblem("the Owner-client redirect URIs", next) ??
        storedValueProblem("the Owner-client redirect URIs", {
          ...next,
          appliedUris: next.uris,
          appliedRevision: next.revision,
        });
      if (problem !== undefined) return { ok: false, kind: "too_large", error: problem };
      kv.put(REDIRECT_URIS_KEY, next);
      return { ok: true, state: next, previous: current };
    },
    markApplied: (revision, uris) => {
      const stored = kv.get<StoredRedirectUris>(REDIRECT_URIS_KEY);
      const current = stored === undefined ? seededState() : load();
      if (revision > current.revision) {
        return {
          ok: false,
          kind: "invalid_revision",
          error: `Applied revision ${revision} is ahead of saved revision ${current.revision}.`,
        };
      }
      if (revision < current.appliedRevision) return { ok: true, state: current, changed: false };
      // Keep unedited stages unmaterialized so future default seeds still apply until the Owner explicitly saves.
      if (stored === undefined && revision === 0) return { ok: true, state: current, changed: false };
      if (revision === current.appliedRevision && sameRedirectUriList(uris, current.appliedUris)) {
        return { ok: true, state: current, changed: false };
      }
      const next: StoredRedirectUris = {
        uris: [...current.uris],
        revision: current.revision,
        appliedUris: [...uris],
        appliedRevision: revision,
      };
      const problem = storedValueProblem("the Owner-client redirect URIs", next);
      if (problem !== undefined) return { ok: false, kind: "too_large", error: problem };
      kv.put(REDIRECT_URIS_KEY, next);
      return { ok: true, state: next, changed: true };
    },
  };
};

export interface RedirectUrisDeployOutcome {
  readonly status: "succeeded" | "failed";
  readonly reason: string;
  readonly at: number;
}

export interface RedirectUrisDeployRecord {
  readonly id: string;
  readonly targetRevision: number;
  readonly runName: string;
  readonly dispatchedAt: number;
  readonly run: { readonly id: number; readonly url: string } | null;
  readonly startedAt: number | null;
  readonly outcome: RedirectUrisDeployOutcome | null;
}

export const isRedirectUrisDeployInFlight = (
  record: RedirectUrisDeployRecord | undefined,
): record is RedirectUrisDeployRecord & { readonly outcome: null } => record !== undefined && record.outcome === null;

export interface RedirectUrisDeployer {
  readonly configured: boolean;
  record(): RedirectUrisDeployRecord | undefined;
  settle(): Promise<RedirectUrisDeployRecord | undefined>;
  dispatch(targetRevision: number): Promise<RedirectUrisDeployRecord>;
}

export const redirectUrisDeployer = (deps: {
  readonly kv: KvStorage;
  readonly actions: ActionsClient | undefined;
  readonly appliedRevision: () => number;
  readonly now: () => number;
  readonly newId: () => string;
}): RedirectUrisDeployer => {
  const record = () => deps.kv.get<RedirectUrisDeployRecord>(REDIRECT_URIS_DEPLOY_KEY);
  const save = (next: RedirectUrisDeployRecord) => {
    deps.kv.put(REDIRECT_URIS_DEPLOY_KEY, next);
    return next;
  };
  /** Guard post-await updates so a slow poll can never overwrite a newer dispatch record. */
  const saveIfStillCurrent = (
    expectedId: string,
    next: RedirectUrisDeployRecord,
  ): RedirectUrisDeployRecord | undefined => {
    const latest = record();
    if (latest?.id !== expectedId || !isRedirectUrisDeployInFlight(latest)) return latest;
    return save(next);
  };
  const settleWith = (
    current: RedirectUrisDeployRecord,
    status: RedirectUrisDeployOutcome["status"],
    reason: string,
  ): RedirectUrisDeployRecord | undefined =>
    saveIfStillCurrent(current.id, { ...current, outcome: { status, reason, at: deps.now() } });

  const settle = async (): Promise<RedirectUrisDeployRecord | undefined> => {
    let current = record();
    if (!isRedirectUrisDeployInFlight(current) || deps.actions === undefined) return current;
    const actions = deps.actions;
    const deployId = current.id;
    if (current.run === null) {
      const run = await actions.findRun(
        REDIRECT_URIS_DEPLOY_WORKFLOW,
        current.runName,
        current.dispatchedAt - FIND_RUN_LOOKBACK_MS,
      );
      if (run !== undefined) {
        const updated = saveIfStillCurrent(deployId, { ...current, run: { id: run.id, url: run.url } });
        if (updated?.id !== deployId || !isRedirectUrisDeployInFlight(updated)) return updated;
        current = updated;
      }
    }
    if (current.run !== null) {
      const run = await actions.getRun(current.run.id);
      if (current.startedAt === null && run.started) {
        const updated = saveIfStillCurrent(deployId, { ...current, startedAt: deps.now() });
        if (updated?.id !== deployId || !isRedirectUrisDeployInFlight(updated)) return updated;
        current = updated;
      }
      if (run.status === "completed") {
        if (run.conclusion === "success") {
          const applied = deps.appliedRevision();
          if (applied >= current.targetRevision) {
            return settleWith(current, "succeeded", `Applied redirect URIs (revision ${current.targetRevision}).`);
          }
          return settleWith(
            current,
            "failed",
            `The prod deploy finished without confirming revision ${current.targetRevision} on Cloudflare Access (applied revision is still ${applied}).`,
          );
        }
        const step = await actions.failedStep(run.id).catch(() => undefined);
        const conclusion = run.conclusion !== null && run.conclusion !== "failure" ? ` (${run.conclusion})` : "";
        return settleWith(
          current,
          "failed",
          `The prod deploy failed${step === undefined ? "" : ` at "${step}"`}${conclusion}.`,
        );
      }
    }
    const now = deps.now();
    if (current.run === null && now - current.dispatchedAt > REDIRECT_URIS_UNLISTED_MS) {
      return settleWith(
        current,
        "failed",
        `The prod deploy never started: GitHub listed no run ${REDIRECT_URIS_UNLISTED_MS / 60_000} minutes after dispatch.`,
      );
    }
    if (current.startedAt !== null && now - current.startedAt > REDIRECT_URIS_DEPLOY_EXPIRY_MS) {
      return settleWith(
        current,
        "failed",
        `The prod deploy did not finish within ${REDIRECT_URIS_DEPLOY_EXPIRY_MS / 60_000} minutes of its start.`,
      );
    }
    return current;
  };

  return {
    configured: deps.actions !== undefined,
    record,
    settle,
    dispatch: async (targetRevision) => {
      if (deps.actions === undefined) throw new Error(NO_REDIRECT_URI_DISPATCH);
      const id = deps.newId();
      const created = save({
        id,
        targetRevision,
        runName: redirectUrisRunName(id),
        dispatchedAt: deps.now(),
        run: null,
        startedAt: null,
        outcome: null,
      });
      try {
        await deps.actions.dispatch(REDIRECT_URIS_DEPLOY_WORKFLOW, { stage: "prod", deploy_id: id });
      } catch (error: unknown) {
        return (
          settleWith(
            created,
            "failed",
            `Could not dispatch prod deploy: ${error instanceof Error ? error.message : String(error)}`,
          ) ?? created
        );
      }
      return created;
    },
  };
};

export interface RedirectUrisView {
  readonly uris: ReadonlyArray<string>;
  readonly revision: number;
  readonly appliedUris: ReadonlyArray<string>;
  readonly appliedRevision: number;
  readonly pendingDeploy: boolean;
  readonly defaults: ReadonlyArray<string>;
  readonly canDispatch: boolean;
  readonly deploy: RedirectUrisDeployRecord | null;
  readonly deployError?: string;
}

export interface RedirectUrisApi {
  readonly store: RedirectUrisStore;
  readonly deployer: RedirectUrisDeployer;
}

/** Settles any in-flight deploy lazily (unless `settle: false`, e.g. for service-token reads) and builds the view. */
export const redirectUrisViewOf = async (
  api: RedirectUrisApi,
  options?: { readonly settle?: boolean; readonly deploy?: RedirectUrisDeployRecord | undefined },
): Promise<RedirectUrisView> => {
  let deploy: RedirectUrisDeployRecord | undefined =
    options?.deploy !== undefined ? options.deploy : api.deployer.record();
  let deployError: string | undefined;
  if (options?.settle !== false && isRedirectUrisDeployInFlight(deploy)) {
    try {
      deploy = await api.deployer.settle();
    } catch (error: unknown) {
      deployError = error instanceof Error ? error.message : String(error);
    }
  }
  const state = api.store.load();
  return {
    uris: state.uris,
    revision: state.revision,
    appliedUris: state.appliedUris,
    appliedRevision: state.appliedRevision,
    pendingDeploy: state.revision !== state.appliedRevision,
    defaults: [...SETTINGS_OAUTH_REDIRECT_URIS],
    canDispatch: api.deployer.configured,
    deploy: deploy ?? null,
    ...(deployError === undefined ? {} : { deployError }),
  };
};
