// Lazy Docker preflight helpers for `apps/environment/scripts/stage.ts` (#389).
// `@alchemy.run/cloudflare`'s ContainerProvider hashes `apps/sandbox-image/image/` in pure Node and plans `NOOP`
// without probing Docker when the image is unchanged, so `stage.ts` no longer aborts upfront when Docker is stopped.

const DOCKER_UNAVAILABLE_PATTERNS: ReadonlyArray<RegExp> = [
  /Failed to run `docker`; is it installed and on PATH\?/i,
  /Cannot connect to the Docker daemon/i,
  /Is the docker daemon running/i,
  /failed to connect to the docker API/i,
  /error during connect.*docker/i,
  /spawn docker ENOENT|docker: command not found/i,
];

/** Whether Alchemy's combined deploy output failed because the Docker CLI or daemon was unavailable. */
export const isDockerUnavailableError = (output: string): boolean =>
  DOCKER_UNAVAILABLE_PATTERNS.some((pattern) => pattern.test(output));

/** Upfront log note when Docker is not running before `alchemy deploy` (undefined when Docker is available). */
export const dockerPreflightNote = (dockerAvailable: boolean): string | undefined =>
  dockerAvailable
    ? undefined
    : "t3flare: Docker isn't running; continuing because Alchemy skips container builds when apps/sandbox-image/image/ is unchanged";

/** Clear actionable error when `alchemy deploy` fails because a sandbox image build needed Docker. */
export const dockerFailureMessage = (input: {
  readonly dockerAvailable: boolean;
  readonly status: number;
  readonly output: string;
}): string | undefined =>
  input.status !== 0 && isDockerUnavailableError(input.output)
    ? "t3flare: Docker isn't running and this deploy needs to build the sandbox image: start Docker (e.g. `orb start`) and retry"
    : undefined;
