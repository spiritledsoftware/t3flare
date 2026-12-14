// @effect-diagnostics globalDate:off
// Prunes expired auth replay markers (`dpop-proof-*`, `cloud-*`) from DO key-value storage during the Sweep
// (ADR-0010, ADR-0003; fragility U122). Upstream `ReplayMarkers.layer` scans `secretsDir` via `FileSystem`
// (DO SQLite here), which never sees keys written through `SecretStore.layer` (DO KV).
import type { DurableObjectStorage } from "@cloudflare/workers-types/index.ts";

import { secretStorageKey } from "./secretStore.ts";

/**
 * Mirrored from `t3/src/auth/dpop.ts` (`DPOP_REPLAY_MARKER_PREFIX`) and `t3/src/cloud/CloudLink.ts`
 * (`CLOUD_REPLAY_MARKER_PREFIXES`); pinned by `test/dpopRenewal.workerd.test.ts` and `upstream-fingerprint.json` (U122).
 */
export const REPLAY_MARKER_PREFIXES = [
  "dpop-proof-",
  "cloud-mint-nonce-",
  "cloud-mint-jti-",
  "cloud-health-nonce-",
  "cloud-health-jti-",
] as const;

/**
 * Mirrored from `t3/src/auth/replayMarkers.ts` (`REPLAY_MARKER_MAX_AGE`, 1 day): guards DO KV size while keeping
 * every replay marker well past the proof's time-check window (10 min for DPoP, 7 min for cloud proofs).
 */
export const REPLAY_MARKER_MAX_AGE_MS = 24 * 60 * 60_000;

/** Bounds memory per `storage.list` page and aligns with Cloudflare DO's 128-key `storage.delete` batch limit. */
const REPLAY_MARKER_PAGE_SIZE = 128;

/** Cloudflare Durable Objects limit on keys passed to one `storage.delete(keys)` call. */
const DO_DELETE_BATCH_LIMIT = 128;

const decoder = new TextDecoder();

export interface ReplayMarkerPruneReport {
  readonly scanned: number;
  readonly expired: number;
  readonly removed: number;
  readonly unparseable: number;
  readonly sampleUnparseableKey?: string;
}

/**
 * Parses a replay marker's creation timestamp (epoch ms) from its raw UTF-8 bytes without altering stored secret
 * formats. Returns `undefined` on unparseable bytes so callers fail closed and never delete a live marker.
 */
const parseMarkerTimestampMs = (bytes: Uint8Array): number | undefined => {
  const text = decoder.decode(bytes);
  // `dpop-proof-*`: `thumbprint=...\njti=...\niat=...\nconsumedAt=<ISO>`.
  const consumedAt = /^consumedAt=(.+)$/m.exec(text);
  if (consumedAt !== null) {
    const parsed = Date.parse(consumedAt[1]!.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  const iat = /^iat=(\d+)$/m.exec(text);
  if (iat !== null) {
    const parsed = Number(iat[1]) * 1000;
    if (Number.isFinite(parsed)) return parsed;
  }
  // `cloud-*`: bare ISO-8601 timestamp written by `CloudLink.ts`.
  const trimmed = text.trim();
  if (/^\d{4}-\d{2}-\d{2}T/.test(trimmed)) {
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
};

/**
 * Scans DO KV under each replay-marker prefix and deletes markers strictly older than `REPLAY_MARKER_MAX_AGE_MS`
 * (`createdAt < now - REPLAY_MARKER_MAX_AGE_MS`). With `dry: true`, counts expired markers without deleting any.
 */
export const pruneReplayMarkers = async (
  storage: Pick<DurableObjectStorage, "list" | "delete">,
  options: { readonly dry: boolean; readonly now: number },
): Promise<ReplayMarkerPruneReport> => {
  const cutoff = options.now - REPLAY_MARKER_MAX_AGE_MS;
  let scanned = 0;
  let expired = 0;
  let removed = 0;
  let unparseable = 0;
  let sampleUnparseableKey: string | undefined;

  for (const markerPrefix of REPLAY_MARKER_PREFIXES) {
    const prefix = secretStorageKey(markerPrefix);
    let cursor: string | undefined;
    for (;;) {
      const page = await storage.list<ArrayBuffer | Uint8Array>({
        prefix,
        limit: REPLAY_MARKER_PAGE_SIZE,
        ...(cursor === undefined ? {} : { startAfter: cursor }),
      });
      if (page.size === 0) break;
      const toDelete: Array<string> = [];
      for (const [key, raw] of page) {
        cursor = key;
        scanned++;
        const bytes = raw instanceof Uint8Array ? raw : raw instanceof ArrayBuffer ? new Uint8Array(raw) : undefined;
        const createdAt = bytes === undefined ? undefined : parseMarkerTimestampMs(bytes);
        if (createdAt === undefined) {
          unparseable++;
          sampleUnparseableKey ??= key;
          continue;
        }
        if (createdAt < cutoff) {
          expired++;
          if (!options.dry) toDelete.push(key);
        }
      }
      if (!options.dry && toDelete.length > 0) {
        for (let i = 0; i < toDelete.length; i += DO_DELETE_BATCH_LIMIT) {
          const chunk = toDelete.slice(i, i + DO_DELETE_BATCH_LIMIT);
          removed += await storage.delete(chunk);
        }
      }
      if (page.size < REPLAY_MARKER_PAGE_SIZE) break;
    }
  }

  return {
    scanned,
    expired,
    removed,
    unparseable,
    ...(sampleUnparseableKey === undefined ? {} : { sampleUnparseableKey }),
  };
};
