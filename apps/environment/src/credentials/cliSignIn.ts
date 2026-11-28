// Sealed CLI sign-in store (ADR-0051 §2, SPI-1461): stores opaque auth file bundles for unmodified CLI agents
// (Antigravity, Claude Code) in `SealedStore` (AES-256-GCM under `T3FLARE_CREDENTIALS_KEY`, record name as AAD),
// keyed by `cli-sign-in/<driver>/<instanceId>`, with secret-free status metadata in DO KV.
//
// t3flare never parses, refreshes, logs, or shares vendor tokens across drivers or instances: bundles are opaque
// `{ files: Record<relPath, base64> }` maps validated strictly for relative paths and bounded by
// `MAX_CLI_SIGN_IN_BYTES` (1 MiB).
import {
  type CliSignInBundle,
  MAX_CLI_SIGN_IN_BYTES,
  MAX_CLI_SIGN_IN_HINT_LENGTH,
  MAX_CLI_SIGN_IN_KEY_LENGTH,
  validateCliSignInBundle,
} from "@t3flare/harness-registry";

import type { KvStorage } from "../harness/keys.ts";
import type { SealedStore } from "./sealed.ts";

export { MAX_CLI_SIGN_IN_BYTES, MAX_CLI_SIGN_IN_HINT_LENGTH, MAX_CLI_SIGN_IN_KEY_LENGTH, type CliSignInBundle };

/** Safe identifier segment for a CLI sign-in driver or provider instance id (no `/`, `:`, whitespace, or traversal). */
const KEY_SEGMENT = /^[A-Za-z0-9._-]+$/;

const META_PREFIX = "t3flare:cli-sign-in:meta:";
const INDEX_KEY = "t3flare:cli-sign-in:index";

const assertSegment = (value: string, label: "driver" | "instanceId"): string => {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`t3flare: invalid CLI sign-in ${label}: must be a non-empty string`);
  }
  if (value.length > MAX_CLI_SIGN_IN_KEY_LENGTH) {
    throw new Error(
      `t3flare: CLI sign-in ${label} exceeds MAX_CLI_SIGN_IN_KEY_LENGTH (${MAX_CLI_SIGN_IN_KEY_LENGTH} characters, got ${value.length})`,
    );
  }
  if (!KEY_SEGMENT.test(value) || value === "." || value === "..") {
    throw new Error(`t3flare: invalid CLI sign-in ${label} (allowed: letters, digits, '.', '_', '-')`);
  }
  return value;
};

/** SealedStore record name (also bound as AES-GCM AAD): `cli-sign-in/<driver>/<instanceId>`. */
export const cliSignInRecordName = (driver: string, instanceId: string): string =>
  `cli-sign-in/${assertSegment(driver, "driver")}/${assertSegment(instanceId, "instanceId")}`;

const metaKeyOf = (driver: string, instanceId: string): string =>
  `${META_PREFIX}${assertSegment(driver, "driver")}:${assertSegment(instanceId, "instanceId")}`;

const indexEntryOf = (driver: string, instanceId: string): string =>
  `${assertSegment(driver, "driver")}:${assertSegment(instanceId, "instanceId")}`;

const parseIndexEntry = (entry: string): { readonly driver: string; readonly instanceId: string } | undefined => {
  const sep = entry.indexOf(":");
  if (sep <= 0 || sep === entry.length - 1 || entry.indexOf(":", sep + 1) !== -1) return undefined;
  const driver = entry.slice(0, sep);
  const instanceId = entry.slice(sep + 1);
  if (driver.length > MAX_CLI_SIGN_IN_KEY_LENGTH || !KEY_SEGMENT.test(driver) || driver === "." || driver === "..") {
    return undefined;
  }
  if (
    instanceId.length > MAX_CLI_SIGN_IN_KEY_LENGTH ||
    !KEY_SEGMENT.test(instanceId) ||
    instanceId === "." ||
    instanceId === ".."
  ) {
    return undefined;
  }
  return { driver, instanceId };
};

/** Optional non-secret metadata a caller may associate with a CLI sign-in (never tokens or secrets). */
export interface CliSignInMetaInput {
  readonly accountHint?: string | null;
  readonly mode?: string | null;
}

/** Secret-free status record kept in DO KV and returned by `status`, `inspect`, `save`, and `list`. */
export interface CliSignInStatus {
  readonly driver: string;
  readonly instanceId: string;
  readonly signedIn: boolean;
  readonly signedInAt: number | null;
  readonly updatedAt: number | null;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly accountHint: string | null;
  readonly mode: string | null;
  /** Only populated by `inspect`: whether the Environment's credentials key currently opens the sealed bundle. */
  readonly readable?: boolean;
}

interface StoredCliSignInMeta {
  readonly v: 1;
  readonly driver: string;
  readonly instanceId: string;
  readonly signedInAt: number;
  readonly updatedAt: number;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly accountHint: string | null;
  readonly mode: string | null;
}

interface SealedCliSignInPayload {
  readonly v: 1;
  readonly files: Readonly<Record<string, string>>;
}

export interface CliSignInStore {
  /** Whether a credentials key is bound: without one, `save` rejects with `CredentialsKeyMissing`. */
  readonly available: boolean;
  /** Validates and seals an opaque file bundle under `cli-sign-in/<driver>/<instanceId>`; returns secret-free status. */
  save(
    driver: string,
    instanceId: string,
    bundle: CliSignInBundle,
    meta?: CliSignInMetaInput,
  ): Promise<CliSignInStatus>;
  /** Opens and re-validates the sealed opaque file bundle, or undefined when missing/unreadable. */
  load(driver: string, instanceId: string): Promise<CliSignInBundle | undefined>;
  /** Deletes both the sealed bundle and its secret-free metadata; returns whether an entry existed. */
  delete(driver: string, instanceId: string): boolean;
  /** Whether a CLI sign-in bundle is currently stored for `(driver, instanceId)`. */
  has(driver: string, instanceId: string): boolean;
  /** Secret-free status metadata for `(driver, instanceId)`. */
  status(driver: string, instanceId: string): CliSignInStatus;
  /** Secret-free status metadata with `readable` checked against the current credentials key. */
  inspect(driver: string, instanceId: string): Promise<CliSignInStatus>;
  /** Secret-free status metadata for all stored CLI sign-ins, optionally filtered by `driver`. */
  list(driver?: string): ReadonlyArray<CliSignInStatus>;
}

export interface CliSignInStoreDeps {
  readonly kv: KvStorage & { delete(key: string): unknown };
  readonly sealed: SealedStore;
  readonly now?: () => number;
}

const validateHint = (value: string | null | undefined, field: "accountHint" | "mode"): string | null => {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw new Error(`t3flare: CLI sign-in ${field} must be a string or null`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > MAX_CLI_SIGN_IN_HINT_LENGTH) {
    throw new Error(
      `t3flare: CLI sign-in ${field} exceeds MAX_CLI_SIGN_IN_HINT_LENGTH (${MAX_CLI_SIGN_IN_HINT_LENGTH} characters, got ${trimmed.length})`,
    );
  }
  return trimmed;
};

const notSignedIn = (driver: string, instanceId: string): CliSignInStatus => ({
  driver,
  instanceId,
  signedIn: false,
  signedInAt: null,
  updatedAt: null,
  fileCount: 0,
  totalBytes: 0,
  accountHint: null,
  mode: null,
});

export const cliSignInStore = (deps: CliSignInStoreDeps): CliSignInStore => {
  const { kv, sealed } = deps;
  const now = deps.now ?? Date.now;

  const readMeta = (driver: string, instanceId: string): StoredCliSignInMeta | undefined =>
    kv.get<StoredCliSignInMeta>(metaKeyOf(driver, instanceId));

  const readIndex = (): Array<string> => [...(kv.get<ReadonlyArray<string>>(INDEX_KEY) ?? [])];

  const statusOf = (driver: string, instanceId: string): CliSignInStatus => {
    const validDriver = assertSegment(driver, "driver");
    const validInstance = assertSegment(instanceId, "instanceId");
    const recordName = cliSignInRecordName(validDriver, validInstance);
    const mark = sealed.mark(recordName);
    const meta = readMeta(validDriver, validInstance);
    if (!mark.set) return notSignedIn(validDriver, validInstance);
    return {
      driver: validDriver,
      instanceId: validInstance,
      signedIn: true,
      signedInAt: meta?.signedInAt ?? mark.setAt,
      updatedAt: meta?.updatedAt ?? mark.setAt,
      fileCount: meta?.fileCount ?? 0,
      totalBytes: meta?.totalBytes ?? 0,
      accountHint: meta?.accountHint ?? null,
      mode: meta?.mode ?? null,
    };
  };

  return {
    available: sealed.available,

    async save(driver, instanceId, bundle, meta) {
      const validDriver = assertSegment(driver, "driver");
      const validInstance = assertSegment(instanceId, "instanceId");
      const accountHint = meta?.accountHint !== undefined ? validateHint(meta.accountHint, "accountHint") : undefined;
      const mode = meta?.mode !== undefined ? validateHint(meta.mode, "mode") : undefined;
      const validated = validateCliSignInBundle(bundle);
      const recordName = cliSignInRecordName(validDriver, validInstance);
      const payload: SealedCliSignInPayload = { v: 1, files: validated.files };
      await sealed.put(recordName, JSON.stringify(payload));
      const ts = now();
      const existing = readMeta(validDriver, validInstance);
      const storedMeta: StoredCliSignInMeta = {
        v: 1,
        driver: validDriver,
        instanceId: validInstance,
        signedInAt: existing?.signedInAt ?? ts,
        updatedAt: ts,
        fileCount: validated.fileCount,
        totalBytes: validated.totalBytes,
        accountHint: accountHint !== undefined ? accountHint : (existing?.accountHint ?? null),
        mode: mode !== undefined ? mode : (existing?.mode ?? null),
      };
      kv.put(metaKeyOf(validDriver, validInstance), storedMeta);
      const entry = indexEntryOf(validDriver, validInstance);
      const index = readIndex();
      if (!index.includes(entry)) kv.put(INDEX_KEY, [...index, entry]);
      return statusOf(validDriver, validInstance);
    },

    async load(driver, instanceId) {
      const recordName = cliSignInRecordName(driver, instanceId);
      const raw = await sealed.open(recordName);
      if (raw === undefined) return undefined;
      try {
        const parsed = JSON.parse(raw) as Partial<SealedCliSignInPayload>;
        if (parsed.v !== 1 || parsed.files === undefined) return undefined;
        const validated = validateCliSignInBundle({ files: parsed.files });
        return { files: validated.files };
      } catch {
        return undefined;
      }
    },

    delete(driver, instanceId) {
      const validDriver = assertSegment(driver, "driver");
      const validInstance = assertSegment(instanceId, "instanceId");
      const recordName = cliSignInRecordName(validDriver, validInstance);
      const existed = sealed.mark(recordName).set || readMeta(validDriver, validInstance) !== undefined;
      sealed.remove(recordName);
      kv.delete(metaKeyOf(validDriver, validInstance));
      const entry = indexEntryOf(validDriver, validInstance);
      const index = readIndex();
      if (index.includes(entry)) {
        kv.put(
          INDEX_KEY,
          index.filter((item) => item !== entry),
        );
      }
      return existed;
    },

    has(driver, instanceId) {
      const recordName = cliSignInRecordName(driver, instanceId);
      return sealed.mark(recordName).set;
    },

    status: statusOf,

    async inspect(driver, instanceId) {
      const base = statusOf(driver, instanceId);
      if (!base.signedIn) return base;
      const opened = await this.load(driver, instanceId);
      return { ...base, readable: opened !== undefined };
    },

    list(driver) {
      const filterDriver = driver === undefined ? undefined : assertSegment(driver, "driver");
      const results: Array<CliSignInStatus> = [];
      for (const entry of readIndex()) {
        const parsed = parseIndexEntry(entry);
        if (parsed === undefined) continue;
        if (filterDriver !== undefined && parsed.driver !== filterDriver) continue;
        const status = statusOf(parsed.driver, parsed.instanceId);
        if (status.signedIn) results.push(status);
      }
      return results.toSorted((a, b) =>
        a.driver === b.driver ? a.instanceId.localeCompare(b.instanceId) : a.driver.localeCompare(b.driver),
      );
    },
  };
};
