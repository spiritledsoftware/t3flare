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

export const redirectUrisRunName = (id: string) => `Deploy prod settings ${id}`;

const RFC3986_SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const FORBIDDEN_SCHEMES = new Set(["javascript:", "data:", "vbscript:", "file:", "blob:", "about:"]);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

const hasWhitespaceOrControl = (value: string): boolean => {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
};

/** Validates one redirect URI against Cloudflare Access's DCR `allowed_uris` contract and OAuth 2.1 rules. */
export const validateRedirectUri = (
  raw: unknown,
): { readonly ok: true; readonly uri: string } | { readonly ok: false; readonly error: string } => {
  if (typeof raw !== "string") return { ok: false, error: "Each redirect URI must be a string." };
  if (raw.length === 0) return { ok: false, error: "Redirect URI cannot be empty." };
  if (hasWhitespaceOrControl(raw)) {
    return { ok: false, error: `Redirect URI ${JSON.stringify(raw)} cannot contain whitespace or control characters.` };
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
  if (parsed.username !== "" || parsed.password !== "") {
    return { ok: false, error: `Redirect URI ${JSON.stringify(raw)} cannot contain embedded credentials.` };
  }

  if (scheme === "http:") {
    const host = parsed.hostname.toLowerCase();
    if (LOOPBACK_HOSTS.has(host)) {
      return {
        ok: false,
        error:
          "Loopback redirect URIs (localhost, 127.0.0.1, [::1]) are already allowed automatically and do not need to be added.",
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

export interface RedirectUrisStore {
  load(): StoredRedirectUris;
  save(uris: ReadonlyArray<string>, expectedRevision: number): SaveRedirectUrisResult;
  markApplied(revision: number, uris: ReadonlyArray<string>): StoredRedirectUris;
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
      const problem = storedValueProblem("the Owner-client redirect URIs", next);
      if (problem !== undefined) return { ok: false, kind: "too_large", error: problem };
      kv.put(REDIRECT_URIS_KEY, next);
      return { ok: true, state: next, previous: current };
    },
    markApplied: (revision, uris) => {
      const current = load();
      if (revision < current.appliedRevision) return current;
      const next: StoredRedirectUris = {
        uris: [...current.uris],
        revision: current.revision,
        appliedUris: [...uris],
        appliedRevision: revision,
      };
      kv.put(REDIRECT_URIS_KEY, next);
      return next;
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
  readonly targetUris: ReadonlyArray<string>;
  readonly runName: string;
  readonly dispatchedAt: number;
  readonly run: { readonly id: number; readonly url: string } | null;
  readonly startedAt: number | null;
  readonly outcome: RedirectUrisDeployOutcome | null;
}

export const isRedirectUrisDeployInFlight = (
  record: RedirectUrisDeployRecord | undefined,
): record is RedirectUrisDeployRecord => record !== undefined && record.outcome === null;

export interface RedirectUrisDeployer {
  readonly configured: boolean;
  record(): RedirectUrisDeployRecord | undefined;
  settle(): Promise<RedirectUrisDeployRecord | undefined>;
  dispatch(targetRevision: number, targetUris: ReadonlyArray<string>): Promise<RedirectUrisDeployRecord>;
}

export const redirectUrisDeployer = (deps: {
  readonly kv: KvStorage;
  readonly actions: ActionsClient | undefined;
  readonly now: () => number;
  readonly newId: () => string;
}): RedirectUrisDeployer => {
  const record = () => deps.kv.get<RedirectUrisDeployRecord>(REDIRECT_URIS_DEPLOY_KEY);
  const save = (next: RedirectUrisDeployRecord) => {
    deps.kv.put(REDIRECT_URIS_DEPLOY_KEY, next);
    return next;
  };
  const settleWith = (current: RedirectUrisDeployRecord, status: RedirectUrisDeployOutcome["status"], reason: string) =>
    save({ ...current, outcome: { status, reason, at: deps.now() } });

  const settle = async (): Promise<RedirectUrisDeployRecord | undefined> => {
    let current = record();
    if (!isRedirectUrisDeployInFlight(current) || deps.actions === undefined) return current;
    const actions = deps.actions;
    if (current.run === null) {
      const run = await actions.findRun(REDIRECT_URIS_DEPLOY_WORKFLOW, current.runName, current.dispatchedAt - 60_000);
      if (run !== undefined) current = save({ ...current, run: { id: run.id, url: run.url } });
    }
    if (current.run !== null) {
      const run = await actions.getRun(current.run.id);
      if (current.startedAt === null && run.started) current = save({ ...current, startedAt: deps.now() });
      if (run.status === "completed") {
        if (run.conclusion === "success") {
          return settleWith(current, "succeeded", `Applied redirect URIs (revision ${current.targetRevision}).`);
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
        `The prod deploy did not finish within ${REDIRECT_URIS_DEPLOY_EXPIRY_MS / 60_000} minutes of its start: ${current.run?.url ?? ""}`,
      );
    }
    return current;
  };

  return {
    configured: deps.actions !== undefined,
    record,
    settle,
    dispatch: async (targetRevision, targetUris) => {
      if (deps.actions === undefined) {
        throw new Error("This Environment has no update target (T3FLARE_UPDATE_REPO) to dispatch a prod deploy.");
      }
      const id = deps.newId();
      const created = save({
        id,
        targetRevision,
        targetUris: [...targetUris],
        runName: redirectUrisRunName(id),
        dispatchedAt: deps.now(),
        run: null,
        startedAt: null,
        outcome: null,
      });
      try {
        await deps.actions.dispatch(REDIRECT_URIS_DEPLOY_WORKFLOW, { stage: "prod", deploy_id: id });
      } catch (error: unknown) {
        return settleWith(
          created,
          "failed",
          `Could not dispatch prod deploy: ${error instanceof Error ? error.message : String(error)}`,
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

/** Settles any in-flight deploy lazily (degrading gracefully on GitHub read errors) and builds the panel/API view. */
export const redirectUrisViewOf = async (api: RedirectUrisApi): Promise<RedirectUrisView> => {
  let deploy: RedirectUrisDeployRecord | undefined = api.deployer.record();
  let deployError: string | undefined;
  if (isRedirectUrisDeployInFlight(deploy)) {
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
