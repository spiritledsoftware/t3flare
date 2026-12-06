// Shared `ChildProcessSpawner.ChildProcessHandle` exit fields (Effect 4.2 added `exitStatus` beside `exitCode`).
import * as Effect from "effect/Effect";
import type * as PlatformError from "effect/PlatformError";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

/** Returns `{ exitCode, exitStatus }` for handles that report termination only by exit code. */
export const exitedFields = <E extends PlatformError.PlatformError>(
  exitCode: Effect.Effect<ChildProcessSpawner.ExitCode, E>,
): {
  readonly exitCode: Effect.Effect<ChildProcessSpawner.ExitCode, E>;
  readonly exitStatus: Effect.Effect<ChildProcessSpawner.ExitStatus, E>;
} => ({
  exitCode,
  exitStatus: Effect.map(exitCode, (code): ChildProcessSpawner.ExitStatus => ({ _tag: "Exited", code })),
});
