// @effect-diagnostics globalDate:off
// One-use T3 Code `secretRef` consumption for the Settings MCP server (issue #363): validates the exact
// `secret-ref:<hex32>` format, reads the stored JSON `{ projectId, value, savedAt }` from the Environment DO's
// `ServerSecretStore` KV namespace (`t3flare/secret/secret-request-<hex32>`), enforces project binding and the 24h TTL
// from `t3code/apps/server/src/secrets/SecretRequests.ts`, and atomically deletes before returning the value so a ref
// is never consumed twice and deletion failures fail closed.
import type { SqlStorage } from "@cloudflare/workers-types/index.ts";
import { isRecord } from "@t3flare/harness-registry";

import { type AsyncMutex, secretRequestLockFor, secretStorageKey } from "../platform/secretStore.ts";

/** Upstream `SecretRequests.ts` prefix and 32-hex-char pattern. */
export const SECRET_REF_PREFIX = "secret-ref:";
export const SECRET_REF_PATTERN = /^secret-ref:[0-9a-f]{32}$/;
/** Upstream `SecretRequests.ts` TTL: 24 hours. */
export const SECRET_REF_TTL_MS = 24 * 60 * 60 * 1000;

/** The `ServerSecretStore` name for a valid `secretRef`. */
export const secretRefStoreName = (ref: string): string => `secret-request-${ref.slice(SECRET_REF_PREFIX.length)}`;

/** The DO KV storage key where `SecretStore.layer` stores `ref`. */
export const secretRefStorageKey = (ref: string): string => secretStorageKey(secretRefStoreName(ref));

/** A `{ secretRef, prefix? }` value accepted on secret Variables and secret Extension settings. */
export interface SecretRefInput {
  readonly secretRef: string;
  readonly prefix?: string;
}

/** Whether `value` is a plain object carrying a `secretRef` property. */
export const isSecretRefObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  isRecord(value) && Object.hasOwn(value, "secretRef");

/**
 * Validates `{ secretRef, prefix? }` strictly before any one-use consumption occurs: rejects unknown keys, malformed
 * refs, non-string prefixes, and NUL characters in `prefix`.
 */
export const parseSecretRefInput = (
  value: unknown,
): { readonly ok: true; readonly input: SecretRefInput } | { readonly ok: false; readonly error: string } => {
  if (!isRecord(value) || !Object.hasOwn(value, "secretRef"))
    return { ok: false, error: "must be { secretRef, prefix? }" };
  for (const key of Object.keys(value)) {
    if (key !== "secretRef" && key !== "prefix") {
      return { ok: false, error: `secretRef object allows only secretRef and optional prefix (unexpected ${key})` };
    }
  }
  const ref = value.secretRef;
  if (typeof ref !== "string" || !SECRET_REF_PATTERN.test(ref))
    return { ok: false, error: "That secretRef is not valid." };
  if (value.prefix !== undefined) {
    if (typeof value.prefix !== "string") return { ok: false, error: "secretRef prefix must be text" };
    if (value.prefix.includes("\u0000")) return { ok: false, error: "secretRef prefix holds a NUL character" };
  }
  return {
    ok: true,
    input: {
      secretRef: ref,
      ...(value.prefix === undefined ? {} : { prefix: value.prefix }),
    },
  };
};

/** The DO KV storage surface needed to consume one-use secret refs. */
export interface SecretRefStorage {
  get<T = unknown>(key: string): Promise<T | undefined>;
  delete(key: string): Promise<boolean>;
}

export type SecretRefFailureReason =
  | "invalid_ref"
  | "ref_unavailable"
  | "ref_expired"
  | "consume_failed"
  | "read_failed";

export interface SecretRefConsumeInput {
  readonly ref: string;
  /** Caller's project id: required for own-agent callers; omitted only for environment-wide Owner callers. */
  readonly projectId?: string;
}

export type SecretRefConsumeResult =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly reason: SecretRefFailureReason; readonly error: string };

export type SecretRefConsumer = (input: SecretRefConsumeInput) => Promise<SecretRefConsumeResult>;

const REF_UNAVAILABLE_MESSAGE =
  "That secretRef was already used or does not exist. Ask the user again with request_secret.";
const REF_EXPIRED_MESSAGE = "That secretRef expired. Ask the user again with request_secret.";

interface StoredSecretRecord {
  readonly projectId: string;
  readonly value: string;
  readonly savedAt: number;
}

const decodeStoredSecret = (raw: unknown): StoredSecretRecord | undefined => {
  const bytes = raw instanceof Uint8Array ? raw : raw instanceof ArrayBuffer ? new Uint8Array(raw) : undefined;
  if (bytes === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return undefined;
  }
  if (
    !isRecord(parsed) ||
    typeof parsed.projectId !== "string" ||
    typeof parsed.value !== "string" ||
    typeof parsed.savedAt !== "number" ||
    !Number.isFinite(parsed.savedAt)
  ) {
    return undefined;
  }
  return { projectId: parsed.projectId, value: parsed.value, savedAt: parsed.savedAt };
};

/**
 * Creates a serialized one-use `secretRef` consumer backed by `storage` (the Environment DO's KV storage).
 * Shares the per-storage lock (`secretRequestLockFor(storage)`) with `platform/secretStore.ts` and mirrors
 * `t3code/apps/server/src/secrets/SecretRequests.ts`:
 * - Serializes read+delete in FIFO order so concurrent consumers cannot read the same ref.
 * - Checks `projectId` binding BEFORE deleting so another project cannot steal or burn a ref.
 * - Enforces the 24h TTL (`SECRET_REF_TTL_MS`) and deletes expired refs.
 * - Fails closed if `storage.delete` throws or returns `false` (never returns the secret value).
 */
export const makeSecretRefConsumer = (
  storage: SecretRefStorage,
  now: () => number = Date.now,
  lock: AsyncMutex = secretRequestLockFor(storage),
): SecretRefConsumer => {
  return (input) =>
    lock.run(async (): Promise<SecretRefConsumeResult> => {
      if (!SECRET_REF_PATTERN.test(input.ref)) {
        return { ok: false, reason: "invalid_ref", error: "That secretRef is not valid." };
      }
      const key = secretRefStorageKey(input.ref);
      let raw: unknown;
      try {
        raw = await storage.get<ArrayBuffer | Uint8Array>(key);
      } catch {
        return { ok: false, reason: "read_failed", error: "Could not read the secret." };
      }
      if (raw === undefined) {
        return { ok: false, reason: "ref_unavailable", error: REF_UNAVAILABLE_MESSAGE };
      }
      const decoded = decodeStoredSecret(raw);
      if (decoded === undefined) {
        return { ok: false, reason: "ref_unavailable", error: REF_UNAVAILABLE_MESSAGE };
      }
      if (input.projectId !== undefined && decoded.projectId !== input.projectId) {
        return { ok: false, reason: "ref_unavailable", error: REF_UNAVAILABLE_MESSAGE };
      }
      if (now() - decoded.savedAt > SECRET_REF_TTL_MS) {
        await storage.delete(key).catch(() => false);
        return { ok: false, reason: "ref_expired", error: REF_EXPIRED_MESSAGE };
      }
      let deleted: boolean;
      try {
        deleted = await storage.delete(key);
      } catch {
        return { ok: false, reason: "consume_failed", error: "Could not use that secretRef. Try again." };
      }
      if (!deleted) {
        return { ok: false, reason: "ref_unavailable", error: REF_UNAVAILABLE_MESSAGE };
      }
      return { ok: true, value: decoded.value };
    });
};

/** Live t3 `SecretRequests.consume` adapter used when the Environment DO's Effect runtime is running. */
export type RuntimeSecretRefConsume = (input: {
  readonly ref: string;
  readonly projectId: string;
}) => Promise<SecretRefConsumeResult>;

/**
 * Coordinates one-use `secretRef` consumption across both a live t3 runtime (`SecretRequests.consume`, sharing t3's
 * `consumeLock` with `t3_mcp_server_update` and `saveToFile`) and cold DO KV storage (`makeSecretRefConsumer`, sharing
 * `secretRequestLockFor(storage)` with `platform/secretStore.ts`), preventing cross-consumer double-use races.
 */
export const makeCoordinatedSecretRefConsumer = (options: {
  readonly storage: SecretRefStorage;
  readonly now?: () => number;
  readonly liveConsume: () => Promise<RuntimeSecretRefConsume | undefined>;
}): SecretRefConsumer => {
  const lock = secretRequestLockFor(options.storage);
  const direct = makeSecretRefConsumer(options.storage, options.now ?? Date.now, lock);
  return async (input) => {
    if (!SECRET_REF_PATTERN.test(input.ref)) {
      return { ok: false, reason: "invalid_ref", error: "That secretRef is not valid." };
    }
    const consumeLive = await options.liveConsume();
    if (consumeLive === undefined) return direct(input);
    let projectId = input.projectId;
    if (projectId === undefined) {
      // External Owner call while t3 is live: peek `projectId` non-destructively under the shared storage lock, then
      // delegate consumption to `SecretRequests.consume` so `SecretRequests.consumeLock` serializes every consumer.
      const key = secretRefStorageKey(input.ref);
      let raw: unknown;
      try {
        raw = await lock.run(() => options.storage.get<ArrayBuffer | Uint8Array>(key));
      } catch {
        return { ok: false, reason: "read_failed", error: "Could not read the secret." };
      }
      const decoded = decodeStoredSecret(raw);
      if (decoded === undefined) {
        return { ok: false, reason: "ref_unavailable", error: REF_UNAVAILABLE_MESSAGE };
      }
      projectId = decoded.projectId;
    }
    return consumeLive({ ref: input.ref, projectId });
  };
};

/**
 * Resolves a calling thread's T3 `projectId` from the Environment DO's projection table (fails closed to `undefined`
 * if the thread is unknown or deleted, or if the table schema changes).
 */
export const threadProjectIdFrom =
  (sql: Pick<SqlStorage, "exec">) =>
  (threadId: string): string | undefined => {
    try {
      const row = sql
        .exec<{ project_id: string | null }>(
          "SELECT project_id FROM orchestration_v2_projection_threads WHERE thread_id = ? AND deleted_at IS NULL",
          threadId,
        )
        .toArray()[0];
      return typeof row?.project_id === "string" && row.project_id !== "" ? row.project_id : undefined;
    } catch {
      return undefined;
    }
  };
