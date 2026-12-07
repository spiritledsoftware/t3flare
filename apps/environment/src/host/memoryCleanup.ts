// Module-level diagnostic buffers (router trace, checkpoint trace, workspace path accesses) live in
// isolate memory across in-place hibernation. Each module registers a clear callback when loaded so
// `EnvironmentDO.stopRuntime()` frees them without eagerly importing modules that never ran.
const cleanups = new Set<() => void>();

export const registerRuntimeCleanup = (cleanup: () => void): void => {
  cleanups.add(cleanup);
};

export const runRuntimeCleanups = (): void => {
  for (const cleanup of cleanups) {
    try {
      cleanup();
    } catch {
      // Best-effort cleanup on runtime disposal.
    }
  }
};
