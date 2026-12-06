// @effect-diagnostics globalTimers:off
// `proper-lockfile` for t3's server modules inside the Environment DO (ADR-0007): the real package
// calls `graceful-fs` inside `node_modules`, which bypasses build.ts's `node:fs` alias and hits
// workerd's empty virtual file system with ENOENT (breaking custom theme publish in
// `environmentTheme.ts` and maintenance locks in `providerMaintenanceCommandCoordinator.ts`).
// One Environment DO is the only process accessing `/t3` (State directory in DO SQLite), so an
// in-isolate lock set gives the same mutual exclusion without touching workerd's fs. Cleared on
// DO construction (`resetLocks`) so a warm-isolate `ctx.abort()` never strands a lock (ADR-0003).
import * as store from "../platform/stateStore.ts";

export interface LockOptions {
  readonly lockfilePath?: string | undefined;
  readonly realpath?: boolean | undefined;
  readonly stale?: number | undefined;
  readonly update?: number | undefined;
  readonly retries?:
    | number
    | {
        readonly retries?: number | undefined;
        readonly factor?: number | undefined;
        readonly minTimeout?: number | undefined;
        readonly maxTimeout?: number | undefined;
      }
    | undefined;
  readonly onCompromised?: ((error: Error) => void) | undefined;
}

// Guards retry polling cadence when a caller supplies a retry count without explicit backoff timings.
const DEFAULT_RETRY_MIN_MS = 25;
const DEFAULT_RETRY_MAX_MS = 250;
const DEFAULT_RETRY_FACTOR = 2;

const held = new Set<string>();

/** Clears in-isolate lock state when the Environment DO boots after a warm-isolate reset (ADR-0003). */
export const resetLocks = (): void => {
  held.clear();
};

const lockKeyOf = (file: string, options?: LockOptions): string => {
  const normalized = store.normalize(file);
  if (options?.realpath !== false) {
    const entry = store.resolve(normalized);
    if (entry === undefined) throw new store.FsError("ENOENT", "realpath", normalized);
    return options?.lockfilePath !== undefined ? store.normalize(options.lockfilePath) : `${entry.path}.lock`;
  }
  return options?.lockfilePath !== undefined ? store.normalize(options.lockfilePath) : `${normalized}.lock`;
};

const lockedError = (file: string): Error & { readonly code: "ELOCKED"; readonly file: string } =>
  Object.assign(new Error(`Lock file is already being held: ${file}`), {
    code: "ELOCKED" as const,
    file,
  });

const retryPlan = (
  retries: LockOptions["retries"],
): { readonly count: number; readonly minTimeout: number; readonly maxTimeout: number; readonly factor: number } => {
  if (typeof retries === "number") {
    return {
      count: Math.max(0, retries),
      minTimeout: DEFAULT_RETRY_MIN_MS,
      maxTimeout: DEFAULT_RETRY_MAX_MS,
      factor: DEFAULT_RETRY_FACTOR,
    };
  }
  if (typeof retries === "object" && retries !== null) {
    return {
      count: Math.max(0, retries.retries ?? 0),
      minTimeout: Math.max(1, retries.minTimeout ?? DEFAULT_RETRY_MIN_MS),
      maxTimeout: Math.max(1, retries.maxTimeout ?? DEFAULT_RETRY_MAX_MS),
      factor: Math.max(1, retries.factor ?? DEFAULT_RETRY_FACTOR),
    };
  }
  return {
    count: 0,
    minTimeout: DEFAULT_RETRY_MIN_MS,
    maxTimeout: DEFAULT_RETRY_MAX_MS,
    factor: DEFAULT_RETRY_FACTOR,
  };
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function lock(file: string, options?: LockOptions): Promise<() => Promise<void>> {
  const key = lockKeyOf(file, options);
  const plan = retryPlan(options?.retries);
  for (let attempt = 0; ; attempt++) {
    if (!held.has(key)) {
      held.add(key);
      let released = false;
      return async () => {
        if (released) return;
        released = true;
        held.delete(key);
      };
    }
    if (attempt >= plan.count) throw lockedError(file);
    const delay = Math.min(plan.maxTimeout, Math.round(plan.minTimeout * plan.factor ** attempt));
    await sleep(delay);
  }
}

export async function check(file: string, options?: LockOptions): Promise<boolean> {
  return held.has(lockKeyOf(file, options));
}

export async function unlock(file: string, options?: LockOptions): Promise<void> {
  held.delete(lockKeyOf(file, options));
}

export default { lock, check, unlock };
