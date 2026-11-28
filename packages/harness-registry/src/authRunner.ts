// Shared constants and pure validators for CLI sign-in and the Auth runner (ADR-0051, SPI-1461).
// Imported by both Workers (`apps/environment` and `apps/agents`): reserved Durable Object name, timeout and alarm
// bounds, opaque auth-bundle validation, and strict loopback callback URL validation.

/**
 * The reserved name of the Auth runner (ADR-0051 §3): an instance of the Workspace DO's class that is never a
 * Workspace (boots from the Workspace image with no Workspace files, excluded from listing and the Sweep). A
 * Workspace's id never holds a colon, so none can take this name.
 */
export const AUTH_RUNNER = "t3flare:auth-runner";

/**
 * Maximum decoded size of one CLI sign-in opaque auth file bundle, in bytes (1 MiB; SPI-1461). Guards Environment DO
 * KV storage, DO RPC payloads, and isolate memory when sealing, transferring, and materializing opaque vendor auth
 * files, while giving every CLI's auth files generous room.
 */
export const MAX_CLI_SIGN_IN_BYTES = 1024 * 1024;

/**
 * Maximum UTF-16 length of a single relative path inside an opaque CLI sign-in bundle. Guards against pathological
 * path lengths while staying well below Linux's 4096-byte PATH_MAX.
 */
export const MAX_CLI_SIGN_IN_PATH_LENGTH = 1024;

/**
 * Minimum allowed time for a one-shot Auth runner interactive CLI operation, in ms (1 second; SPI-1461). Guards
 * against nonsensical zero or negative deadlines.
 */
export const MIN_AUTH_TIMEOUT_MS = 1_000;

/**
 * Maximum time a one-shot Auth runner interactive CLI operation (sign-in, sign-out, model refresh) may run, in ms
 * (5 minutes; SPI-1461). Matches stock t3's interactive sign-in timeout and bounds Auth runner Container lifetime.
 */
export const AUTH_TIMEOUT_MS = 300_000;

/**
 * Durable Object alarm delay armed when the Auth runner starts a Container, in ms (6 minutes, 1 minute past
 * `AUTH_TIMEOUT_MS`; SPI-1461). Guarantees any orphaned Auth runner Container is destroyed even after a DO reset or
 * dropped caller.
 */
export const AUTH_RUNNER_ALARM_MS = AUTH_TIMEOUT_MS + 60_000;

/**
 * Minimum allowed timeout for a loopback OAuth callback GET inside the Auth runner Container, in ms (1 second).
 */
export const MIN_CALLBACK_TIMEOUT_MS = 1_000;

/**
 * Default timeout for a loopback OAuth callback GET inside the Auth runner Container, in ms (10 seconds; matches
 * stock t3code's `forwardAntigravityCallback`).
 */
export const DEFAULT_CALLBACK_TIMEOUT_MS = 10_000;

/**
 * Maximum allowed timeout for a loopback OAuth callback GET inside the Auth runner Container, in ms (30 seconds).
 * Guards against hanging the Auth runner exec past its RPC deadline.
 */
export const MAX_CALLBACK_TIMEOUT_MS = 30_000;

/**
 * Maximum length of a loopback OAuth callback URL forwarded into the Auth runner Container (16 KiB; matches stock
 * t3code's `validateAntigravityCallbackUrl`). Guards against oversized RPC payloads and memory spikes.
 */
export const MAX_CALLBACK_URL_LENGTH = 16_384;

/**
 * Maximum character length of a CLI sign-in `driver` or `instanceId` key segment (128 characters). Guards DO KV and
 * SealedStore record key size.
 */
export const MAX_CLI_SIGN_IN_KEY_LENGTH = 128;

/**
 * Maximum character length of non-secret CLI sign-in metadata fields (`accountHint`, `mode`; 256 characters). Guards
 * DO KV metadata record size.
 */
export const MAX_CLI_SIGN_IN_HINT_LENGTH = 256;

/**
 * Maximum consecutive RPC read-loop failures before the Environment-side Auth runner client abandons the stream (5).
 * Guards against infinite error-retry spinning if the Auth runner DO is unreachable.
 */
export const AUTH_RUNNER_READ_MAX_FAILURES = 5;

/** Base retry backoff in ms between consecutive failed Auth runner read polls (200 ms). */
export const AUTH_RUNNER_READ_RETRY_BASE_MS = 200;

/** Maximum retry backoff in ms between consecutive failed Auth runner read polls (2,000 ms). */
export const AUTH_RUNNER_READ_RETRY_MAX_MS = 2_000;

/** An opaque bundle of CLI auth files: normalized relative POSIX path -> base64-encoded file bytes. */
export interface CliSignInBundle {
  readonly files: Readonly<Record<string, string>>;
}

/** Validated and normalized opaque CLI sign-in bundle with aggregate byte metrics. */
export interface ValidatedCliSignInBundle {
  readonly files: Readonly<Record<string, string>>;
  readonly fileCount: number;
  readonly totalBytes: number;
}

/** Validated loopback callback URL target inside the Auth runner Container. */
export interface ValidatedLoopbackCallback {
  readonly url: URL;
  readonly port: number;
  /** `pathname + search` sent directly to 127.0.0.1 without proxy or redirect following. */
  readonly path: string;
}

// oxlint-disable-next-line no-control-regex -- control characters and NUL bytes are explicitly forbidden in paths
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/**
 * Validates and normalizes a relative POSIX path inside an opaque CLI sign-in bundle or process ephemeral home:
 * - rejects empty paths, leading/trailing slashes, backslashes, NUL/control characters, and any `..` segment;
 * - collapses redundant `/` and `.` segments;
 * - preserves dotfiles and dotdirs (e.g. `.credentials.json`, `.gemini/oauth_creds.json`).
 */
export const normalizeCliSignInPath = (raw: string): string => {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new Error("t3flare: CLI sign-in file path must be a non-empty string");
  }
  if (raw.length > MAX_CLI_SIGN_IN_PATH_LENGTH) {
    throw new Error(
      `t3flare: CLI sign-in file path exceeds MAX_CLI_SIGN_IN_PATH_LENGTH (${MAX_CLI_SIGN_IN_PATH_LENGTH} characters, got ${raw.length})`,
    );
  }
  if (CONTROL_CHARS.test(raw)) {
    throw new Error("t3flare: CLI sign-in file path must not contain null or control characters");
  }
  if (raw.includes("\\")) {
    throw new Error("t3flare: CLI sign-in file path must use forward slashes only");
  }
  if (raw.startsWith("/")) {
    throw new Error("t3flare: CLI sign-in file path must be relative, not absolute");
  }
  if (raw.endsWith("/")) {
    throw new Error("t3flare: CLI sign-in file path must name a file, not a directory");
  }
  const normalized: Array<string> = [];
  for (const segment of raw.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      throw new Error("t3flare: CLI sign-in file path must not contain '..' traversal segments");
    }
    if (segment === "__proto__") {
      throw new Error("t3flare: CLI sign-in file path must not contain '__proto__' segment");
    }
    normalized.push(segment);
  }
  if (normalized.length === 0) {
    throw new Error("t3flare: CLI sign-in file path must name a file");
  }
  return normalized.join("/");
};

/**
 * Validates a relative directory path (e.g. an Auth runner capture root) under the ephemeral process home.
 * Allows `"."` or `""` to mean the root itself, or a normalized relative path with no `..`, leading `/`, `\`, or NUL.
 */
export const normalizeCliSignInRoot = (raw: string): string => {
  if (typeof raw !== "string") {
    throw new Error("t3flare: CLI sign-in capture root must be a string");
  }
  if (raw === "" || raw === ".") return "";
  let end = raw.length;
  while (end > 0 && raw.charCodeAt(end - 1) === 47) end -= 1;
  const trimmed = raw.slice(0, end);
  if (trimmed === "" || trimmed === ".") {
    if (raw.startsWith("/")) {
      throw new Error("t3flare: CLI sign-in capture root must be relative, not absolute");
    }
    return "";
  }
  return normalizeCliSignInPath(trimmed);
};

/**
 * Computes the decoded byte length of a strict standard RFC 4648 base64 string, throwing if invalid.
 * Never logs or includes the payload in errors.
 */
export const decodedBase64Bytes = (value: string, label = "CLI sign-in file"): number => {
  if (typeof value !== "string") {
    throw new Error(`t3flare: ${label} content must be a base64 string`);
  }
  if (value.length === 0) return 0;
  if (value.length % 4 !== 0 || !BASE64_PATTERN.test(value)) {
    throw new Error(`t3flare: ${label} content is not valid base64`);
  }
  let padding = 0;
  if (value.endsWith("==")) padding = 2;
  else if (value.endsWith("=")) padding = 1;
  return (value.length / 4) * 3 - padding;
};

/**
 * Validates an opaque CLI sign-in bundle: normalizes relative paths, rejects collisions and invalid base64, and
 * enforces `MAX_CLI_SIGN_IN_BYTES` (1 MiB) across all decoded file bytes.
 */
export const validateCliSignInBundle = (bundle: CliSignInBundle): ValidatedCliSignInBundle => {
  if (
    bundle === null ||
    typeof bundle !== "object" ||
    bundle.files === null ||
    typeof bundle.files !== "object" ||
    Array.isArray(bundle.files)
  ) {
    throw new Error("t3flare: CLI sign-in bundle must be an object with a 'files' map");
  }
  const files: Record<string, string> = {};
  let totalBytes = 0;
  let fileCount = 0;
  for (const [rawPath, encoded] of Object.entries(bundle.files)) {
    const relPath = normalizeCliSignInPath(rawPath);
    if (Object.hasOwn(files, relPath)) {
      throw new Error(`t3flare: duplicate CLI sign-in file path after normalization: ${relPath}`);
    }
    const bytes = decodedBase64Bytes(encoded, `CLI sign-in file '${relPath}'`);
    totalBytes += bytes;
    if (totalBytes > MAX_CLI_SIGN_IN_BYTES) {
      throw new Error(
        `t3flare: CLI sign-in bundle exceeds MAX_CLI_SIGN_IN_BYTES (${MAX_CLI_SIGN_IN_BYTES} bytes / 1 MiB)`,
      );
    }
    Object.defineProperty(files, relPath, {
      value: encoded,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    fileCount++;
  }
  return { files, fileCount, totalBytes };
};

/**
 * Validates a loopback callback URL for Auth runner forwarding (ADR-0051 §3, SPI-1461):
 * - strictly `http://127.0.0.1:<port>/…` (rejects `https:`, `localhost`, `[::1]`, shortened/octal/hex IP forms);
 * - explicit numeric port with `1024 <= port <= 65535`;
 * - no username, no password, no `@` in authority, no `#` fragment, no control characters;
 * - bounded by `MAX_CALLBACK_URL_LENGTH`.
 * Never echoes query parameters in thrown error messages.
 */
export const validateLoopbackCallbackUrl = (rawUrl: string): ValidatedLoopbackCallback => {
  if (typeof rawUrl !== "string" || rawUrl.length === 0) {
    throw new Error("t3flare: loopback callback URL must be a non-empty string");
  }
  if (rawUrl.length > MAX_CALLBACK_URL_LENGTH) {
    throw new Error(
      `t3flare: loopback callback URL exceeds MAX_CALLBACK_URL_LENGTH (${MAX_CALLBACK_URL_LENGTH} characters)`,
    );
  }
  if (CONTROL_CHARS.test(rawUrl) || /\s/.test(rawUrl)) {
    throw new Error("t3flare: loopback callback URL must not contain whitespace or control characters");
  }
  if (rawUrl.includes("#")) {
    throw new Error("t3flare: loopback callback URL must not contain a fragment");
  }
  // Require literal `http://127.0.0.1:<digits>/...` so shortened/hex/octal loopback encodings and empty `@` userinfo
  // are rejected before WHATWG URL normalization can rewrite them.
  const prefix = /^http:\/\/127\.0\.0\.1:(\d+)(\/|$|\?)/i.exec(rawUrl);
  if (prefix === null) {
    throw new Error("t3flare: loopback callback URL must use http://127.0.0.1:<port>/... with an explicit port");
  }
  const portText = prefix[1]!;
  if (portText.length > 5 || (portText.length > 1 && portText.startsWith("0"))) {
    throw new Error("t3flare: loopback callback URL port must be a valid port between 1024 and 65535");
  }
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error(`t3flare: loopback callback URL port must be between 1024 and 65535 (got ${port})`);
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("t3flare: loopback callback URL is not a valid URL");
  }
  if (
    parsed.protocol !== "http:" ||
    parsed.hostname !== "127.0.0.1" ||
    parsed.port !== String(port) ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.hash !== ""
  ) {
    throw new Error("t3flare: loopback callback URL failed strict 127.0.0.1 validation");
  }
  return { url: parsed, port, path: `${parsed.pathname}${parsed.search}` };
};
