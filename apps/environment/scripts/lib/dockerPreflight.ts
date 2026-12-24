// Lazy Docker failure detection for `apps/environment/scripts/stage.ts` (#389).
// `@alchemy.run/cloudflare`'s ContainerProvider hashes `apps/sandbox-image/image/` in pure Node and plans `NOOP`
// without probing Docker when the Workspace image is unchanged, so `stage.ts` no longer aborts upfront when Docker is
// stopped and instead reports a clear Docker error only if `alchemy deploy` actually fails needing Docker.

const DOCKER_UNAVAILABLE_PATTERNS: ReadonlyArray<RegExp> = [
  /Failed to run `[^`]+`; is it installed and on PATH\?/i,
  /Cannot connect to the Docker daemon/i,
  /Is the docker daemon running/i,
  /failed to connect to the docker API/i,
  /error during connect.*docker/i,
  /permission denied.*docker\.sock|docker daemon socket/i,
  /spawn docker ENOENT|docker: command not found/i,
];

/** Whether Alchemy's combined deploy output failed because the Docker CLI or daemon was unavailable. */
export const isDockerUnavailableError = (output: string): boolean =>
  DOCKER_UNAVAILABLE_PATTERNS.some((pattern) => pattern.test(output));
