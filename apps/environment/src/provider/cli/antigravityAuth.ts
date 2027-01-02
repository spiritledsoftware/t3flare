// @effect-diagnostics effectFnOpportunity:off globalDate:off cryptoRandomUUID:off globalJsonInEffect:off
// Google Antigravity CLI sign-in & sign-out controller (ADR-0051 §2-3, SPI-1464):
// runs unmodified `agy` inside the short-lived Auth runner Container (zero Projects/Workspaces required):
// - `oauth-personal`: `agy acp --login` (DISPLAY/WAYLAND_DISPLAY unset, SSH_CONNECTION set,
//   AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1) prints the Google copy-code link on stdout and reads the pasted code/URL on stdin;
// - `oauth-business`: `agy acp` with `/opt/t3flare/antigravity/browser` prepended to PATH, DISPLAY=:99,
//   T3FLARE_ANTIGRAVITY_BROWSER_FILE set, and ephemeral `settings.json` (`auth.type: "oauth-business"`, `gcp.project`,
//   `gcp.location`), forwarding the Owner's pasted `localhost`/`127.0.0.1` callback URL via `AuthRunner.forwardCallback`;
// - `logout`: best-effort ACP `initialize` + `logout` in the Auth runner pre-seeded with the sealed token bundle,
//   always deleting `cli-sign-in/antigravity/<instanceId>` in `ensuring` even if offline or Container start fails.
//
// Captures only the opaque `gemini/antigravity-acp/antigravity-oauth-token` file and seals it in `cliSignInStore` under
// `cli-sign-in/antigravity/<instanceId>` without ever parsing, refreshing, logging, or sharing Google OAuth tokens.
import { AUTH_TIMEOUT_MS, MAX_CALLBACK_URL_LENGTH, validateLoopbackCallbackUrl } from "@t3flare/harness-registry";
import { IMAGE_NODE } from "@t3flare/sandbox-image/leakscan";
import { CLI_HOMES } from "@t3flare/sandbox-image/process";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError, type ProviderAuthState } from "@t3tools/contracts/providerSetup";
import type { ProviderAuthController } from "@t3tools/provider-core/server/auth";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { AntigravityAuth } from "t3/src/provider/AntigravityAuth.ts";

import { ANTIGRAVITY_EXECUTABLE, antigravityProfileSettings } from "../../agents/acpProfiles.ts";

export { ANTIGRAVITY_EXECUTABLE };
import { type AuthRunnerHandle, type AuthRunnerRunInput, startAuthRunnerSession } from "../../agents/authRunner.ts";
import { environmentServices } from "../../agents/bindings.ts";
import type { CliSignInStore } from "../../credentials/cliSignIn.ts";
import { workersLog } from "../../platform/workersLog.ts";

/** Sealed CLI sign-in driver key for Google Antigravity (`cli-sign-in/antigravity/<instanceId>`). */
export const ANTIGRAVITY_SIGN_IN_DRIVER = "antigravity";

/** Off-PATH directory containing the `xdg-open` symlink to `t3flare-antigravity-browser` (M0 §4.4). */
export const ANTIGRAVITY_BROWSER_SHIM_DIR = "/opt/t3flare/antigravity/browser";

/** Absolute path to the Antigravity browser-capture helper binary in the Workspace image (M0 §4.4). */
export const ANTIGRAVITY_BROWSER_HELPER = "/opt/t3flare/bin/t3flare-antigravity-browser";

/** Relative path under the ephemeral process home where `agy` 1.5.19 writes its opaque OAuth token (`0600`, M0 §4.1). */
export const ANTIGRAVITY_AUTH_TOKEN_FILE = "gemini/antigravity-acp/antigravity-oauth-token";

/** Relative path under the ephemeral process home where `agy` reads non-secret `settings.json` (`auth.type`, `gcp`). */
export const ANTIGRAVITY_AUTH_SETTINGS_FILE = "gemini/antigravity-acp/settings.json";

/** Opaque auth files captured from the Auth runner Container on successful Antigravity sign-in. */
export const ANTIGRAVITY_AUTH_CAPTURE_FILES: ReadonlyArray<string> = [ANTIGRAVITY_AUTH_TOKEN_FILE];

/** Form field name for the pasted code in stock t3's `ProviderAuthenticationSection` (`oauth-personal`). */
export const ANTIGRAVITY_LOGIN_CODE_FIELD = "code";

/** Stderr line prefix emitted by the `oauth-business` browser capture bridge (matches `t3flare-antigravity-browser`). */
export const ANTIGRAVITY_AUTH_BROWSER_MARKER = "__T3_ANTIGRAVITY_AUTH_URL__";

/** Redirect URI Google uses for `agy acp --login` copy-code sign-in (`oauth-personal`). */
export const ANTIGRAVITY_PERSONAL_REDIRECT_URI = "https://antigravity.google/oauth-callback";

/**
 * Maximum time a one-shot Antigravity ACP `logout` may run inside the Auth runner Container (60 seconds; SPI-1464).
 * Guards against a hung Container or offline logout blocking local credential deletion.
 */
export const ANTIGRAVITY_LOGOUT_TIMEOUT_MS = 60_000;

/**
 * Maximum character length of a pasted Antigravity login code or callback URL (16 KiB; matches `MAX_CALLBACK_URL_LENGTH`).
 * Guards against oversized stdin writes into the Auth runner Container.
 */
export const MAX_ANTIGRAVITY_CODE_LENGTH = 16_384;

/**
 * Maximum character length of a Google authorization URL emitted by `agy` (16 KiB; matches stock `t3code`).
 * Guards DO memory and URL validation against oversized CLI output.
 */
export const MAX_ANTIGRAVITY_AUTH_URL_LENGTH = 16_384;

/**
 * Maximum stdout/stderr characters kept in memory in the Environment DO while scanning Auth runner streams (64 KiB).
 * Guards DO memory against unbounded CLI output during sign-in or sign-out.
 */
const MAX_AUTH_OUTPUT_CHARS = 65_536;

/**
 * Maximum length of an OAuth `state` query parameter accepted in a Google authorization URL (512 chars; matches stock
 * `t3code`). Guards DO memory and URL/callback state comparison against oversized CLI output.
 */
export const MAX_STATE_LENGTH = 512;

/**
 * Maximum length of a raw pasted copy-code token (2,048 chars; matches stock `t3code`'s `antigravityLoginResponse`).
 * Guards stdin writes into the Auth runner Container against oversized raw token pastes.
 */
export const MAX_RAW_CODE_LENGTH = 2_048;

/**
 * Headroom in characters for JSON string quoting/escaping around the authorization URL in a
 * `ANTIGRAVITY_AUTH_BROWSER_MARKER` stderr line (64 chars). Guards DO stderr parsing against oversized JSON payloads.
 */
const MAX_BROWSER_MARKER_JSON_OVERHEAD = 64;

/**
 * Poll interval in ms inside the Auth runner Container for `$T3FLARE_ANTIGRAVITY_BROWSER_FILE` during `oauth-business`
 * sign-in (50 ms). Guards Container CPU while delivering the captured URL promptly once `agy` runs `xdg-open`.
 */
const BUSINESS_BROWSER_POLL_MS = 50;

/**
 * Grace period in ms after stdin EOF before the `oauth-business` Auth runner bridge terminates `agy acp` (1,500 ms).
 * Ensures the process exits cleanly with code 0 after ACP `authenticate` succeeds so the Auth runner captures the token.
 */
const BUSINESS_EOF_GRACE_MS = 1_500;

/**
 * Container-side Node bridge for `oauth-business` sign-in inside the Auth runner Container (M0 §4.4, ADR-0051 §3):
 * `agy` 1.5.19 ignores `$BROWSER`, runs `xdg-open` from `$PATH` under `DISPLAY=:99`, and suppresses `xdg-open`'s stderr.
 * This bridge prepends `/opt/t3flare/antigravity/browser` to `PATH`, spawns `/opt/t3flare/bin/antigravity acp …` with
 * stdio connected directly to the Auth runner, polls `$T3FLARE_ANTIGRAVITY_BROWSER_FILE`, and emits
 * `__T3_ANTIGRAVITY_AUTH_URL__<json>\n` to its own stderr so the Environment DO receives the authorization URL immediately.
 * When the Environment DO closes stdin after ACP `authenticate` succeeds, exits `0` so the Auth runner captures the token.
 */
export const ANTIGRAVITY_BUSINESS_BRIDGE_SCRIPT = `
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const bin = process.argv[1];
const args = process.argv.slice(2);
const shimDir = ${JSON.stringify(ANTIGRAVITY_BROWSER_SHIM_DIR)};
const curPath = process.env.PATH || "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const nextPath = curPath.startsWith(shimDir + ":") ? curPath : shimDir + ":" + curPath;
const child = spawn(bin, args, {
  stdio: ["pipe", "inherit", "inherit"],
  env: { ...process.env, PATH: nextPath },
  shell: false,
});
let exited = false;
let endedAfterEof = false;
let eofTimer = null;
const captureFile = process.env.T3FLARE_ANTIGRAVITY_BROWSER_FILE || "";
let reported = false;
const poll = captureFile
  ? setInterval(() => {
      if (reported || exited) return;
      try {
        const text = fs.readFileSync(captureFile, "utf8").trim();
        if (text.length > 0) {
          reported = true;
          clearInterval(poll);
          process.stderr.write(${JSON.stringify(ANTIGRAVITY_AUTH_BROWSER_MARKER)} + JSON.stringify(text) + "\\n");
        }
      } catch {}
    }, ${BUSINESS_BROWSER_POLL_MS})
  : null;
process.stdin.on("data", (chunk) => {
  if (!exited && child.stdin && !child.stdin.destroyed) child.stdin.write(chunk);
});
process.stdin.on("end", () => {
  if (child.stdin && !child.stdin.destroyed) child.stdin.end();
  if (!exited && eofTimer === null) {
    eofTimer = setTimeout(() => {
      if (!exited) {
        endedAfterEof = true;
        try { child.kill("SIGTERM"); } catch {}
      }
    }, ${BUSINESS_EOF_GRACE_MS});
  }
});
const forwardSignal = (sig) => {
  if (!exited) {
    try { child.kill(sig); } catch {}
  }
};
process.on("SIGTERM", () => forwardSignal("SIGTERM"));
process.on("SIGINT", () => forwardSignal("SIGINT"));
child.on("error", (err) => {
  exited = true;
  if (poll) clearInterval(poll);
  if (eofTimer) clearTimeout(eofTimer);
  process.stderr.write("t3flare: failed to start antigravity: " + String(err && err.code || err) + "\\n");
  process.exit(1);
});
child.on("exit", (code) => {
  exited = true;
  if (poll) clearInterval(poll);
  if (eofTimer) clearTimeout(eofTimer);
  process.exit(endedAfterEof ? 0 : (code === null ? 1 : code));
});
`;

export type AntigravityOAuthMethod = "oauth-personal" | "oauth-business";

const isSetupError = Schema.is(ProviderSetupError);
const encoder = new TextEncoder();

const encodeBase64Utf8 = (text: string): string => {
  const bytes = encoder.encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
};

const QUOTE_CHARS = new Set(['"', "'", "`", "\u2018", "\u2019", "\u201C", "\u201D"]);
const TRAILING_URL_PUNCT = new Set([")", ".", ",", ";"]);
const GOOGLE_AUTH_PREFIX = "https://accounts.google.com/";
const GOOGLE_AUTH_ORIGIN = "https://accounts.google.com";
const GOOGLE_AUTH_PATHS = new Set(["/o/oauth2/auth", "/o/oauth2/v2/auth"]);

const hasControlChar = (value: string): boolean => {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
};

const hasWhitespace = (value: string): boolean => {
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\v" || ch === "\f") return true;
  }
  return false;
};

const isUrlTerminator = (ch: string): boolean => ch <= " " || ch === '"' || ch === "'" || ch === "<" || ch === ">";

const stripTrailingChars = (value: string, chars: ReadonlySet<string>): string => {
  let end = value.length;
  while (end > 0 && chars.has(value[end - 1]!)) end--;
  return value.slice(0, end);
};

const stripSurroundingQuotes = (value: string): string => {
  let start = 0;
  let end = value.length;
  if (start < end && QUOTE_CHARS.has(value[start]!)) start++;
  if (end > start && QUOTE_CHARS.has(value[end - 1]!)) end--;
  return value.slice(start, end);
};

const isRawCodeChar = (code: number): boolean =>
  (code >= 0x30 && code <= 0x39) || // 0-9
  (code >= 0x41 && code <= 0x5a) || // A-Z
  (code >= 0x61 && code <= 0x7a) || // a-z
  code === 0x5f || // _
  code === 0x2e || // .
  code === 0x2f || // /
  code === 0x7e || // ~
  code === 0x2d; // -

const parsePortString = (portText: string): number | undefined => {
  if (portText.length === 0 || portText.length > 5) return undefined;
  if (portText.length > 1 && portText.startsWith("0")) return undefined;
  for (let i = 0; i < portText.length; i++) {
    const c = portText.charCodeAt(i);
    if (c < 0x30 || c > 0x39) return undefined;
  }
  const port = Number(portText);
  return Number.isInteger(port) && port >= 1_024 && port <= 65_535 ? port : undefined;
};

/** Validated Google OAuth authorization request emitted by `agy` during sign-in. */
export interface AntigravityPendingAuth {
  readonly authorizationUrl: string;
  readonly redirectUri: string;
  readonly state: string;
  readonly redirectPort?: number;
  readonly redirectPathname?: string;
}

export type AntigravityOAuthUrlResult =
  | { readonly ok: true; readonly pending: AntigravityPendingAuth }
  | { readonly ok: false; readonly detail: string };

/**
 * Validates a Google OAuth authorization URL emitted by `agy` 1.5.19 (M0 §4.4), naming `MAX_ANTIGRAVITY_AUTH_URL_LENGTH`
 * or `MAX_STATE_LENGTH` and their values when exceeded (ADR-0049):
 * - accepts both `/o/oauth2/auth` (1.5.19) and `/o/oauth2/v2/auth`;
 * - for `oauth-personal`, requires `redirect_uri=https://antigravity.google/oauth-callback`;
 * - for `oauth-business`, accepts `http://localhost:<port>/…` or `http://127.0.0.1:<port>/…` with `1024 <= port <= 65535`.
 * Pure linear checks (no backtracking regexes).
 */
export const validateAntigravityOAuthUrl = (
  rawUrl: string,
  mode: AntigravityOAuthMethod,
): AntigravityOAuthUrlResult => {
  const invalid = { ok: false as const, detail: "Invalid Google authorization URL." };
  if (typeof rawUrl !== "string" || rawUrl.length === 0) return invalid;
  if (rawUrl.length > MAX_ANTIGRAVITY_AUTH_URL_LENGTH) {
    return {
      ok: false,
      detail: `Google authorization URL exceeds MAX_ANTIGRAVITY_AUTH_URL_LENGTH (${MAX_ANTIGRAVITY_AUTH_URL_LENGTH} characters).`,
    };
  }
  if (hasControlChar(rawUrl) || hasWhitespace(rawUrl)) return invalid;
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return invalid;
  }
  if (
    url.origin !== GOOGLE_AUTH_ORIGIN ||
    !GOOGLE_AUTH_PATHS.has(url.pathname) ||
    url.username !== "" ||
    url.password !== "" ||
    url.hash !== ""
  ) {
    return invalid;
  }
  if (
    url.searchParams.getAll("response_type").length !== 1 ||
    url.searchParams.get("response_type") !== "code" ||
    url.searchParams.getAll("state").length !== 1 ||
    url.searchParams.getAll("redirect_uri").length !== 1
  ) {
    return invalid;
  }
  const state = url.searchParams.get("state");
  const redirectUri = url.searchParams.get("redirect_uri");
  if (state === null || state.length === 0 || redirectUri === null || redirectUri.length === 0) {
    return invalid;
  }
  if (state.length > MAX_STATE_LENGTH) {
    return {
      ok: false,
      detail: `Google authorization URL state exceeds MAX_STATE_LENGTH (${MAX_STATE_LENGTH} characters).`,
    };
  }
  if (hasControlChar(state) || hasWhitespace(state)) return invalid;
  if (mode === "oauth-personal") {
    if (redirectUri !== ANTIGRAVITY_PERSONAL_REDIRECT_URI) return invalid;
    return { ok: true, pending: { authorizationUrl: url.toString(), redirectUri, state } };
  }
  if (hasControlChar(redirectUri) || hasWhitespace(redirectUri) || redirectUri.includes("#")) {
    return invalid;
  }
  let redirect: URL;
  try {
    redirect = new URL(redirectUri);
  } catch {
    return invalid;
  }
  const port = parsePortString(redirect.port);
  if (
    redirect.protocol !== "http:" ||
    (redirect.hostname !== "localhost" && redirect.hostname !== "127.0.0.1") ||
    port === undefined ||
    redirect.username !== "" ||
    redirect.password !== "" ||
    redirect.hash !== "" ||
    redirect.search !== ""
  ) {
    return invalid;
  }
  return {
    ok: true,
    pending: {
      authorizationUrl: url.toString(),
      redirectUri,
      state,
      redirectPort: port,
      redirectPathname: redirect.pathname,
    },
  };
};

/**
 * Convenience wrapper over `validateAntigravityOAuthUrl` returning the validated authorization request or `undefined`.
 */
export const parseAntigravityOAuthUrl = (
  rawUrl: string,
  mode: AntigravityOAuthMethod,
): AntigravityPendingAuth | undefined => {
  const result = validateAntigravityOAuthUrl(rawUrl, mode);
  return result.ok ? result.pending : undefined;
};

/**
 * Extracts a validated `oauth-personal` Google authorization URL from `agy acp --login` stdout using linear scanning.
 */
export const extractAntigravityPersonalAuthorizationUrl = (output: string): AntigravityPendingAuth | undefined => {
  const lower = output.toLowerCase();
  let cursor = 0;
  while (cursor < lower.length) {
    const next = lower.indexOf(GOOGLE_AUTH_PREFIX, cursor);
    if (next === -1) return undefined;
    let end = next;
    while (end < output.length && !isUrlTerminator(output[end]!)) end++;
    const candidate = stripTrailingChars(output.slice(next, end), TRAILING_URL_PUNCT);
    cursor = end;
    const parsed = parseAntigravityOAuthUrl(candidate, "oauth-personal");
    if (parsed !== undefined) return parsed;
  }
  return undefined;
};

/**
 * Extracts a validated `oauth-business` Google authorization URL from the Auth runner bridge's stderr marker lines.
 */
export const extractAntigravityBusinessAuthorizationUrl = (
  stderrOutput: string,
): AntigravityPendingAuth | undefined => {
  let cursor = 0;
  while (cursor < stderrOutput.length) {
    const newline = stderrOutput.indexOf("\n", cursor);
    const end = newline === -1 ? stderrOutput.length : newline;
    const rawLine = stderrOutput.slice(cursor, end);
    cursor = newline === -1 ? stderrOutput.length : newline + 1;
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (!line.startsWith(ANTIGRAVITY_AUTH_BROWSER_MARKER)) continue;
    const payload = line.slice(ANTIGRAVITY_AUTH_BROWSER_MARKER.length);
    if (payload.length === 0 || payload.length > MAX_ANTIGRAVITY_AUTH_URL_LENGTH + MAX_BROWSER_MARKER_JSON_OVERHEAD) {
      continue;
    }
    try {
      const decoded: unknown = JSON.parse(payload);
      if (typeof decoded !== "string") continue;
      const parsed = parseAntigravityOAuthUrl(decoded, "oauth-business");
      if (parsed !== undefined) return parsed;
    } catch {
      continue;
    }
  }
  return undefined;
};

export type AntigravityCodeResult =
  | { readonly ok: true; readonly code: string }
  | { readonly ok: false; readonly detail: string };

/**
 * Validates the Owner's pasted code or full callback URL for `oauth-personal` (`agy acp --login`), naming
 * `MAX_ANTIGRAVITY_CODE_LENGTH` and its value when exceeded (ADR-0049). Never echoes or logs the pasted code.
 */
export const parseAntigravityLoginCode = (pending: AntigravityPendingAuth, raw: string): AntigravityCodeResult => {
  const generic = "Paste the code from the Antigravity page, or that page's full URL.";
  if (typeof raw !== "string") return { ok: false, detail: generic };
  const trimmed = stripSurroundingQuotes(raw.trim()).trim();
  if (trimmed.length === 0) return { ok: false, detail: generic };
  if (trimmed.length > MAX_ANTIGRAVITY_CODE_LENGTH) {
    return {
      ok: false,
      detail: `Sign-in code exceeds MAX_ANTIGRAVITY_CODE_LENGTH (${MAX_ANTIGRAVITY_CODE_LENGTH} characters). Copy only the code or callback URL from the Antigravity sign-in page.`,
    };
  }
  if (hasControlChar(trimmed) || hasWhitespace(trimmed)) return { ok: false, detail: generic };
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("http://") || lower.startsWith("https://")) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return { ok: false, detail: generic };
    }
    if (
      `${parsed.origin}${parsed.pathname}` !== pending.redirectUri ||
      parsed.username !== "" ||
      parsed.password !== "" ||
      parsed.hash !== "" ||
      parsed.searchParams.getAll("state").length !== 1 ||
      parsed.searchParams.get("state") !== pending.state ||
      parsed.searchParams.getAll("code").length !== 1 ||
      !parsed.searchParams.get("code")?.trim()
    ) {
      return { ok: false, detail: generic };
    }
    return { ok: true, code: trimmed };
  }
  if (trimmed.length > MAX_RAW_CODE_LENGTH) {
    return {
      ok: false,
      detail: `Sign-in code exceeds MAX_RAW_CODE_LENGTH (${MAX_RAW_CODE_LENGTH} characters). Copy only the code or full callback URL from the Antigravity sign-in page.`,
    };
  }
  for (let i = 0; i < trimmed.length; i++) {
    if (!isRawCodeChar(trimmed.charCodeAt(i))) return { ok: false, detail: generic };
  }
  return { ok: true, code: trimmed };
};

export type AntigravityBusinessCallbackResult =
  | { readonly ok: true; readonly forwardUrl: string }
  | { readonly ok: false; readonly detail: string };

/**
 * Validates a pasted `oauth-business` redirect URL (`http://localhost:<port>/auth/callback?...` or
 * `http://127.0.0.1:<port>/auth/callback?...`) against the active sign-in flow and rewrites `localhost` -> `127.0.0.1`
 * for `AuthRunner.forwardCallback` (M0 §4.4, ADR-0051 §3). Never logs or echoes query parameters.
 */
export const parseAntigravityBusinessCallbackUrl = (
  pending: AntigravityPendingAuth,
  rawUrl: string,
): AntigravityBusinessCallbackResult => {
  if (typeof rawUrl !== "string") {
    return { ok: false, detail: "Paste the complete redirect URL from the Google sign-in page." };
  }
  const trimmed = stripSurroundingQuotes(rawUrl.trim()).trim();
  if (trimmed.length === 0) {
    return { ok: false, detail: "Paste the complete redirect URL from the Google sign-in page." };
  }
  if (trimmed.length > MAX_CALLBACK_URL_LENGTH) {
    return {
      ok: false,
      detail: `The sign-in redirect URL exceeds MAX_CALLBACK_URL_LENGTH (${MAX_CALLBACK_URL_LENGTH} characters).`,
    };
  }
  if (hasControlChar(trimmed) || hasWhitespace(trimmed) || trimmed.includes("#")) {
    return { ok: false, detail: "This redirect URL does not belong to the current sign-in." };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, detail: "Paste the complete redirect URL from the Google sign-in page." };
  }
  const port = parsePortString(parsed.port);
  if (
    parsed.protocol !== "http:" ||
    (parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1") ||
    port === undefined ||
    port !== pending.redirectPort ||
    parsed.pathname !== pending.redirectPathname ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.hash !== ""
  ) {
    return { ok: false, detail: "This redirect URL does not belong to the current sign-in." };
  }
  const states = parsed.searchParams.getAll("state");
  if (states.length !== 1 || states[0] !== pending.state) {
    return { ok: false, detail: "This redirect URL does not belong to the current sign-in." };
  }
  const codes = parsed.searchParams.getAll("code");
  const errors = parsed.searchParams.getAll("error");
  const hasSingleCode = codes.length === 1 && Boolean(codes[0]) && errors.length === 0;
  const hasSingleError = errors.length === 1 && Boolean(errors[0]) && codes.length === 0;
  if (!hasSingleCode && !hasSingleError) {
    return { ok: false, detail: "The redirect URL must contain one Google sign-in response." };
  }
  const issuers = parsed.searchParams.getAll("iss");
  if (issuers.length > 1 || (issuers.length === 1 && issuers[0] !== GOOGLE_AUTH_ORIGIN)) {
    return { ok: false, detail: "The redirect URL is not a Google sign-in response." };
  }
  const forwardUrl = `http://127.0.0.1:${port}${parsed.pathname}${parsed.search}`;
  try {
    validateLoopbackCallbackUrl(forwardUrl);
  } catch {
    return { ok: false, detail: "This redirect URL does not belong to the current sign-in." };
  }
  return { ok: true, forwardUrl };
};

export type AntigravityAuthRunnerAction =
  | { readonly action: "login-personal"; readonly key: string; readonly timeoutMs?: number }
  | {
      readonly action: "login-business";
      readonly key: string;
      readonly gcpProject: string;
      readonly gcpLocation: string;
      readonly timeoutMs?: number;
    }
  | {
      readonly action: "logout";
      readonly key: string;
      readonly authMethod: AntigravityOAuthMethod;
      readonly gcpProject?: string;
      readonly gcpLocation?: string;
      readonly authFiles: Readonly<Record<string, string>>;
      readonly timeoutMs?: number;
    }
  | {
      readonly action: "refresh";
      readonly key: string;
      readonly authMethod: AntigravityOAuthMethod;
      readonly gcpProject?: string;
      readonly gcpLocation?: string;
      readonly authFiles: Readonly<Record<string, string>>;
      readonly timeoutMs: number;
    };

/** Builds the Auth runner invocation input for Antigravity sign-in (`oauth-personal`, `oauth-business`), `logout`, or `refresh`. */
export const antigravityAuthRunnerInput = (input: AntigravityAuthRunnerAction): AuthRunnerRunInput => {
  const home = `${CLI_HOMES}/${input.key}`;
  const geminiHome = `${home}/gemini`;
  const acpArgs = [
    ANTIGRAVITY_EXECUTABLE,
    "acp",
    "--gemini-dir",
    geminiHome,
    "--app-data-dir",
    "antigravity-acp",
    "--disable-telemetry",
  ];
  const baseEnv: Record<string, string> = {
    HOME: `${home}/home`,
    GEMINI_HOME: geminiHome,
    LANG: "C.UTF-8",
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
  };

  switch (input.action) {
    case "login-personal": {
      const settingsB64 = encodeBase64Utf8(antigravityProfileSettings({ authMethod: "oauth-personal" }));
      return {
        key: input.key,
        // Explicitly unset DISPLAY/WAYLAND_DISPLAY (inherited from COMMAND_ENV's DESKTOP_ENV) so `agy --login` runs
        // in headless copy-code mode instead of attempting to launch a browser.
        argv: ["/usr/bin/env", "-u", "DISPLAY", "-u", "WAYLAND_DISPLAY", ...acpArgs, "--login"],
        env: {
          ...baseEnv,
          SSH_CONNECTION: "127.0.0.1 1 127.0.0.1 22",
        },
        authFiles: { [ANTIGRAVITY_AUTH_SETTINGS_FILE]: settingsB64 },
        capture: { files: ANTIGRAVITY_AUTH_CAPTURE_FILES },
        timeoutMs: input.timeoutMs ?? AUTH_TIMEOUT_MS,
      };
    }
    case "login-business": {
      const settingsB64 = encodeBase64Utf8(
        antigravityProfileSettings({
          authMethod: "oauth-business",
          gcpProject: input.gcpProject,
          gcpLocation: input.gcpLocation,
        }),
      );
      return {
        key: input.key,
        argv: [IMAGE_NODE, "-e", ANTIGRAVITY_BUSINESS_BRIDGE_SCRIPT, ...acpArgs],
        env: {
          ...baseEnv,
          DISPLAY: ":99",
          BROWSER: ANTIGRAVITY_BROWSER_HELPER,
          T3FLARE_ANTIGRAVITY_BROWSER_FILE: `${home}/browser-url.txt`,
        },
        authFiles: { [ANTIGRAVITY_AUTH_SETTINGS_FILE]: settingsB64 },
        capture: { files: ANTIGRAVITY_AUTH_CAPTURE_FILES },
        timeoutMs: input.timeoutMs ?? AUTH_TIMEOUT_MS,
      };
    }
    case "logout": {
      const settingsB64 = encodeBase64Utf8(
        antigravityProfileSettings({
          authMethod: input.authMethod,
          ...(input.gcpProject ? { gcpProject: input.gcpProject } : {}),
          ...(input.gcpLocation ? { gcpLocation: input.gcpLocation } : {}),
        }),
      );
      return {
        key: input.key,
        argv: ["/usr/bin/env", "-u", "DISPLAY", "-u", "WAYLAND_DISPLAY", ...acpArgs],
        env: baseEnv,
        authFiles: { ...input.authFiles, [ANTIGRAVITY_AUTH_SETTINGS_FILE]: settingsB64 },
        timeoutMs: input.timeoutMs ?? ANTIGRAVITY_LOGOUT_TIMEOUT_MS,
      };
    }
    case "refresh": {
      const settingsB64 = encodeBase64Utf8(
        antigravityProfileSettings({
          authMethod: input.authMethod,
          ...(input.gcpProject ? { gcpProject: input.gcpProject } : {}),
          ...(input.gcpLocation ? { gcpLocation: input.gcpLocation } : {}),
        }),
      );
      return {
        key: input.key,
        argv: ["/usr/bin/env", "-u", "DISPLAY", "-u", "WAYLAND_DISPLAY", ...acpArgs],
        env: baseEnv,
        authFiles: { ...input.authFiles, [ANTIGRAVITY_AUTH_SETTINGS_FILE]: settingsB64 },
        timeoutMs: input.timeoutMs,
      };
    }
  }
};

interface JsonRpcResponse {
  readonly id?: unknown;
  readonly result?: unknown;
  readonly error?: { readonly code?: unknown; readonly message?: unknown };
}

const parseJsonRpcLine = (line: string): JsonRpcResponse | undefined => {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
    return parsed as JsonRpcResponse;
  } catch {
    return undefined;
  }
};

const safeAcpAuthErrorMessage = (error: { readonly code?: unknown; readonly message?: unknown }): string => {
  const message = typeof error.message === "string" ? error.message : "";
  if (message.includes("SUBSCRIPTION_REQUIRED")) {
    return "Google requires an eligible Antigravity subscription for this account.";
  }
  if (/access_denied|denied access|cancelled/i.test(message)) {
    return "Google sign-in was not approved. Start sign-in again.";
  }
  return "Google sign-in failed. Start sign-in again.";
};

interface AuthSnapshot {
  readonly ownerSessionId: string | null;
  readonly state: ProviderAuthState;
}

interface AuthFlow {
  readonly id: string;
  readonly ownerSessionId: string;
  readonly expiresAtMillis: number;
  state: ProviderAuthState;
  pending: AntigravityPendingAuth | undefined;
  submitted: boolean;
  aborted: boolean;
  handle: AuthRunnerHandle | undefined;
  fiber: Fiber.Fiber<void> | undefined;
}

interface OwnedProcess {
  readonly stop: Effect.Effect<void>;
  startup: Fiber.Fiber<unknown, unknown> | undefined;
}

export interface AntigravityCliAuthOptions {
  readonly instanceId: ProviderInstanceId;
  readonly authMethod: AntigravityOAuthMethod;
  readonly gcpProject?: string | undefined;
  readonly gcpLocation?: string | undefined;
  /** Called after sign-in seals credentials so the driver can refresh its snapshot and probe models. */
  readonly onSignedIn: Effect.Effect<void>;
  /** Called after sign-out deletes credentials so the driver clears cached models and publishes unauthenticated state. */
  readonly onSignedOut: Effect.Effect<void>;
  /** Override for tests; defaults to `environmentServices().cliSignIns`. */
  readonly cliSignIns?: () => CliSignInStore | undefined;
  /** Override for tests; defaults to `startAuthRunnerSession` over `environmentServices().authRunner`. */
  readonly startSession?: (input: AuthRunnerRunInput) => Promise<AuthRunnerHandle>;
  /** Override for tests; defaults to `proc-<randomUUID>`. */
  readonly newKey?: () => string;
  /** Override for tests; defaults to `AUTH_TIMEOUT_MS`. */
  readonly timeoutMs?: number;
  /** Override for tests; defaults to `ANTIGRAVITY_LOGOUT_TIMEOUT_MS`. */
  readonly logoutTimeoutMs?: number;
}

const visibleSnapshot = (snapshot: AuthSnapshot, ownerSessionId: string): ProviderAuthState => {
  if (snapshot.ownerSessionId === null || snapshot.ownerSessionId === ownerSessionId) {
    return snapshot.state;
  }
  const busy = ["starting", "waiting", "verifying"].includes(snapshot.state.phase);
  return {
    ...snapshot.state,
    flowId: null,
    authorizationUrl: null,
    interaction: null,
    expiresAt: null,
    ...(busy ? { message: "Sign-in is in progress in another client." } : {}),
  };
};

const safeAuthFailure = (cause: Cause.Cause<unknown>): string => {
  const error = Cause.findErrorOption(cause);
  if (Option.isSome(error) && isSetupError(error.value)) {
    return error.value.detail;
  }
  return "Google sign-in failed. Start sign-in again.";
};

const defaultStartSession = (input: AuthRunnerRunInput): Promise<AuthRunnerHandle> => {
  const runner = environmentServices().authRunner;
  if (runner === undefined) {
    return Promise.reject(new Error("the Auth runner is not available in this Environment"));
  }
  return startAuthRunnerSession({ remote: runner.remote, environmentEpoch: runner.environmentEpoch }, input);
};

/**
 * Builds the `AntigravityAuth` (`controller`, `withProcess`, `onSignedInElsewhere`) for Antigravity CLI sign-in
 * (`oauth-personal` and `oauth-business`; ADR-0051, SPI-1464).
 */
export const makeAntigravityCliAuth = Effect.fn("makeAntigravityCliAuth")(function* (
  options: AntigravityCliAuthOptions,
): Effect.fn.Return<AntigravityAuth, never, SecureRandom.SecureRandom | Scope.Scope> {
  const random = yield* SecureRandom.SecureRandom;
  const instanceScope = yield* Scope.Scope;
  const lock = yield* Semaphore.make(1);
  const closed = yield* Deferred.make<void>();
  const getStore = options.cliSignIns ?? (() => environmentServices().cliSignIns);
  const startSession = options.startSession ?? defaultStartSession;
  const newKey = options.newKey ?? (() => `proc-${crypto.randomUUID()}`);
  const timeoutMs = options.timeoutMs ?? AUTH_TIMEOUT_MS;
  const isBusiness = options.authMethod === "oauth-business";
  const label = isBusiness ? "Gemini Enterprise" : "Google";

  const emptyState: ProviderAuthState = {
    instanceId: options.instanceId,
    phase: "idle",
    flowId: null,
    authorizationUrl: null,
    expiresAt: null,
    message: null,
  };
  const snapshot = yield* SubscriptionRef.make<AuthSnapshot>({
    ownerSessionId: null,
    state: emptyState,
  });

  const processes = new Set<OwnedProcess>();
  let activeFlow: AuthFlow | undefined;
  let operation: "idle" | "auth" | "logout" | "cancel" | "closed" = "idle";

  const setupError = (name: string, detail: string) =>
    new ProviderSetupError({ instanceId: options.instanceId, operation: name, detail });

  const currentState = (ownerSessionId: string) =>
    SubscriptionRef.get(snapshot).pipe(Effect.map((value) => visibleSnapshot(value, ownerSessionId)));

  const publishFlow = (flow: AuthFlow, state: ProviderAuthState) => {
    flow.state = state;
    return SubscriptionRef.set(snapshot, {
      ownerSessionId: flow.ownerSessionId,
      state,
    });
  };

  const stopOwnedProcesses = Effect.suspend(() =>
    Effect.forEach(
      Array.from(processes),
      (owned) =>
        Effect.gen(function* () {
          if (owned.startup !== undefined) {
            yield* Fiber.interrupt(owned.startup);
          }
          yield* owned.stop;
        }),
      { discard: true, concurrency: "unbounded" },
    ),
  );

  const withProcess: AntigravityAuth["withProcess"] = (stop, task) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const scope = yield* Scope.Scope;
        const owned: OwnedProcess = { stop, startup: undefined };
        const fiber = yield* lock.withPermits(1)(
          Effect.gen(function* () {
            if (operation !== "idle") {
              return yield* setupError(
                "startProcess",
                "Antigravity sign-in or sign-out is in progress. Try again after it finishes.",
              );
            }
            processes.add(owned);
            yield* Scope.addFinalizer(
              scope,
              Effect.sync(() => {
                processes.delete(owned);
              }),
            );
            const child = yield* restore(task).pipe(Effect.forkIn(scope));
            owned.startup = child;
            return child;
          }),
        );
        return yield* restore(Fiber.await(fiber)).pipe(
          Effect.flatten,
          Effect.ensuring(Fiber.interrupt(fiber)),
          Effect.ensuring(
            Effect.sync(() => {
              owned.startup = undefined;
            }),
          ),
        );
      }),
    );

  const finishFlow = (flow: AuthFlow, result: Exit.Exit<void, unknown>) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        if (activeFlow !== flow) return;
        activeFlow = undefined;
        operation = "idle";
        flow.handle = undefined;
        flow.pending = undefined;
        yield* publishFlow(flow, {
          ...flow.state,
          phase: Exit.isSuccess(result) ? "succeeded" : "failed",
          authorizationUrl: null,
          expiresAt: null,
          message: Exit.isSuccess(result) ? `Signed in with ${label}.` : safeAuthFailure(result.cause),
        });
      }),
    );

  const stopFlowResources = (flow: AuthFlow) =>
    Effect.gen(function* () {
      flow.aborted = true;
      const handle = flow.handle;
      flow.handle = undefined;
      if (handle !== undefined) {
        yield* Effect.promise(() => handle.stop().catch(() => undefined));
      }
      if (flow.fiber !== undefined) {
        yield* Fiber.interrupt(flow.fiber);
      }
    });

  const stopFlow = (flow: AuthFlow, phase: "cancelled" | "failed", message: string) =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        const detached = yield* lock.withPermits(1)(
          Effect.gen(function* () {
            if (activeFlow !== flow) return false;
            activeFlow = undefined;
            flow.aborted = true;
            flow.pending = undefined;
            operation = "cancel";
            yield* publishFlow(flow, {
              ...flow.state,
              phase,
              authorizationUrl: null,
              expiresAt: null,
              message,
            });
            return true;
          }),
        );
        if (!detached) return;
        yield* stopFlowResources(flow);
        yield* lock.withPermits(1)(
          Effect.sync(() => {
            if (operation === "cancel") operation = "idle";
          }),
        );
      }),
    );

  const requireFlow = Effect.fn("AntigravityCliAuth.requireFlow")(function* (
    ownerSessionId: string,
    flowId: string,
    name: string,
  ) {
    const flow = activeFlow;
    if (!flow || flow.id !== flowId || flow.ownerSessionId !== ownerSessionId) {
      return yield* setupError(name, "This sign-in is no longer active in this client.");
    }
    const now = yield* Clock.currentTimeMillis;
    if (now >= flow.expiresAtMillis) {
      return yield* setupError(
        name,
        `Antigravity sign-in expired after AUTH_TIMEOUT_MS (${timeoutMs} ms / ${Math.round(timeoutMs / 60_000)} min). Start sign-in again.`,
      );
    }
    return flow;
  });

  const runPersonalSignIn = Effect.fn("AntigravityCliAuth.runPersonalSignIn")(function* (
    flow: AuthFlow,
    handle: AuthRunnerHandle,
  ) {
    let stdoutText = "";
    let stderrText = "";
    const runWithServices = Effect.runPromiseWith(yield* Effect.context<never>());
    const readStdout = Effect.promise(async () => {
      const decoder = new TextDecoder();
      try {
        for await (const chunk of handle.stdout) {
          stdoutText = (stdoutText + decoder.decode(chunk, { stream: true })).slice(-MAX_AUTH_OUTPUT_CHARS);
          if (flow.pending === undefined) {
            const pending = extractAntigravityPersonalAuthorizationUrl(stdoutText);
            if (pending !== undefined) {
              flow.pending = pending;
              await runWithServices(
                lock.withPermits(1)(
                  Effect.gen(function* () {
                    if (activeFlow !== flow || operation !== "auth") return;
                    yield* publishFlow(flow, {
                      ...flow.state,
                      phase: "waiting",
                      authorizationUrl: pending.authorizationUrl,
                      message: "Open the Google sign-in link, then paste the code from the Antigravity page here.",
                    });
                  }),
                ),
              );
            }
          }
        }
        stdoutText = (stdoutText + decoder.decode()).slice(-MAX_AUTH_OUTPUT_CHARS);
      } catch {
        // `handle.complete()` reports process/transport failures.
      }
    });
    const readStderr = Effect.promise(async () => {
      const decoder = new TextDecoder();
      try {
        for await (const chunk of handle.stderr) {
          stderrText = (stderrText + decoder.decode(chunk, { stream: true })).slice(-MAX_AUTH_OUTPUT_CHARS);
        }
        stderrText = (stderrText + decoder.decode()).slice(-MAX_AUTH_OUTPUT_CHARS);
      } catch {
        // `handle.complete()` reports process/transport failures.
      }
    });
    const stdoutFiber = yield* Effect.forkScoped(readStdout);
    const stderrFiber = yield* Effect.forkScoped(readStderr);

    const result = yield* Effect.tryPromise({
      try: () => handle.complete(),
      catch: (error) =>
        setupError(
          "start",
          `Antigravity sign-in did not complete: ${error instanceof Error ? error.message : String(error)}`,
        ),
    });
    yield* Fiber.await(stdoutFiber);
    yield* Fiber.await(stderrFiber);

    if (result.captureError !== undefined) {
      return yield* setupError("start", `Could not capture Antigravity sign-in files: ${result.captureError}`);
    }
    if (result.exitCode !== 0) {
      const invalidCode = /invalid_grant|expired|bad code|not accepted/i.test(`${stdoutText}\n${stderrText}`);
      return yield* setupError(
        "start",
        invalidCode
          ? "Google did not accept that sign-in code. It may be incomplete, expired, or already used. Start sign-in again."
          : `Antigravity sign-in exited with code ${result.exitCode}. Start sign-in again.`,
      );
    }
    return result;
  });

  const runBusinessSignIn = Effect.fn("AntigravityCliAuth.runBusinessSignIn")(function* (
    flow: AuthFlow,
    handle: AuthRunnerHandle,
  ) {
    let stderrText = "";
    let rpcAuthError: string | undefined;
    let initResolved = false;
    let authResolved = false;
    let resolveInit!: () => void;
    let resolveAuth!: () => void;
    const initDone = new Promise<void>((resolve) => {
      resolveInit = resolve;
    });
    const authDone = new Promise<void>((resolve) => {
      resolveAuth = resolve;
    });
    const runWithServices = Effect.runPromiseWith(yield* Effect.context<never>());

    const readStdout = Effect.promise(async () => {
      const decoder = new TextDecoder();
      let buffer = "";
      try {
        for await (const chunk of handle.stdout) {
          buffer += decoder.decode(chunk, { stream: true });
          let nl: number;
          while ((nl = buffer.indexOf("\n")) !== -1) {
            const line = buffer.slice(0, nl);
            buffer = buffer.slice(nl + 1);
            const msg = parseJsonRpcLine(line);
            if (msg === undefined) continue;
            if (msg.id === 1 && !initResolved) {
              initResolved = true;
              if (msg.error !== undefined) {
                rpcAuthError = "Antigravity could not initialize Gemini Enterprise sign-in. Start sign-in again.";
              }
              resolveInit();
            } else if (msg.id === 2 && !authResolved) {
              authResolved = true;
              if (msg.error !== undefined) {
                rpcAuthError = safeAcpAuthErrorMessage(msg.error);
              }
              resolveAuth();
            }
          }
          if (buffer.length > MAX_AUTH_OUTPUT_CHARS) {
            buffer = buffer.slice(-MAX_AUTH_OUTPUT_CHARS);
          }
        }
      } catch (error) {
        rpcAuthError ??= `Antigravity Gemini Enterprise sign-in stream failed: ${error instanceof Error ? error.message : String(error)}`;
      } finally {
        if (!initResolved) {
          initResolved = true;
          rpcAuthError ??= "Antigravity Gemini Enterprise sign-in stopped before initializing. Start sign-in again.";
          resolveInit();
        }
        if (!authResolved) {
          authResolved = true;
          rpcAuthError ??= "Antigravity Gemini Enterprise sign-in stopped before completing. Start sign-in again.";
          resolveAuth();
        }
      }
    });

    const readStderr = Effect.promise(async () => {
      const decoder = new TextDecoder();
      try {
        for await (const chunk of handle.stderr) {
          stderrText = (stderrText + decoder.decode(chunk, { stream: true })).slice(-MAX_AUTH_OUTPUT_CHARS);
          if (flow.pending === undefined) {
            const pending = extractAntigravityBusinessAuthorizationUrl(stderrText);
            if (pending !== undefined) {
              flow.pending = pending;
              await runWithServices(
                lock.withPermits(1)(
                  Effect.gen(function* () {
                    if (activeFlow !== flow || operation !== "auth") return;
                    yield* publishFlow(flow, {
                      ...flow.state,
                      phase: "waiting",
                      authorizationUrl: pending.authorizationUrl,
                      message: "Open the Gemini Enterprise sign-in link, approve, then paste the redirect URL here.",
                    });
                  }),
                ),
              );
            }
          }
        }
        stderrText = (stderrText + decoder.decode()).slice(-MAX_AUTH_OUTPUT_CHARS);
      } catch {
        // Stdout / `handle.complete()` own sign-in failure reporting.
      }
    });

    const stdoutFiber = yield* Effect.forkScoped(readStdout);
    const stderrFiber = yield* Effect.forkScoped(readStderr);

    yield* Effect.tryPromise({
      try: async () => {
        await handle.write(
          encoder.encode(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "initialize",
              params: {
                protocolVersion: 1,
                clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
              },
            })}\n`,
          ),
        );
        await initDone;
        if (rpcAuthError !== undefined) {
          await handle.closeStdin().catch(() => undefined);
          return;
        }
        await handle.write(
          encoder.encode(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: 2,
              method: "authenticate",
              params: { methodId: "oauth-business" },
            })}\n`,
          ),
        );
        await authDone;
        await handle.closeStdin().catch(() => undefined);
      },
      catch: (error) =>
        setupError(
          "start",
          `Antigravity Gemini Enterprise sign-in did not complete: ${error instanceof Error ? error.message : String(error)}`,
        ),
    });

    if (rpcAuthError !== undefined) {
      return yield* setupError("start", rpcAuthError);
    }

    const result = yield* Effect.tryPromise({
      try: () => handle.complete(),
      catch: (error) =>
        setupError(
          "start",
          `Antigravity Gemini Enterprise sign-in did not complete: ${error instanceof Error ? error.message : String(error)}`,
        ),
    });
    yield* Fiber.await(stdoutFiber);
    yield* Fiber.await(stderrFiber);

    if (rpcAuthError !== undefined) {
      return yield* setupError("start", rpcAuthError);
    }
    if (result.captureError !== undefined) {
      return yield* setupError("start", `Could not capture Antigravity sign-in files: ${result.captureError}`);
    }
    if (result.exitCode !== 0) {
      return yield* setupError(
        "start",
        `Antigravity Gemini Enterprise sign-in exited with code ${result.exitCode}. Start sign-in again.`,
      );
    }
    return result;
  });

  const runSignIn = Effect.fn("AntigravityCliAuth.runSignIn")(
    function* (flow: AuthFlow, stopSessions: Effect.Effect<void, ProviderSetupError>) {
      const store = getStore();
      if (store === undefined || !store.available) {
        return yield* setupError(
          "start",
          "Antigravity sign-in requires T3FLARE_CREDENTIALS_KEY to seal the credentials.",
        );
      }
      if (isBusiness && (!options.gcpProject?.trim() || !options.gcpLocation?.trim())) {
        return yield* setupError(
          "start",
          "Gemini Enterprise needs a GCP project and location in the Antigravity provider settings.",
        );
      }
      yield* stopSessions.pipe(Effect.ensuring(stopOwnedProcesses));
      const key = newKey();
      const runnerInput = isBusiness
        ? antigravityAuthRunnerInput({
            action: "login-business",
            key,
            gcpProject: options.gcpProject!.trim(),
            gcpLocation: options.gcpLocation!.trim(),
            timeoutMs,
          })
        : antigravityAuthRunnerInput({ action: "login-personal", key, timeoutMs });

      const result = yield* Effect.scoped(
        Effect.gen(function* () {
          // Acquire uninterruptibly inside acquireRelease so cancel/logout during startSession never leaks a Container.
          const handle = yield* Effect.acquireRelease(
            Effect.tryPromise({
              try: () => startSession(runnerInput),
              catch: (error) =>
                setupError(
                  "start",
                  `Could not start Antigravity sign-in in the Auth runner: ${error instanceof Error ? error.message : String(error)}`,
                ),
            }),
            (acquired) =>
              Effect.promise(() => {
                if (flow.handle === acquired) flow.handle = undefined;
                return acquired.stop().catch(() => undefined);
              }),
          );
          if (flow.aborted || activeFlow !== flow) return undefined;
          flow.handle = handle;
          return isBusiness ? yield* runBusinessSignIn(flow, handle) : yield* runPersonalSignIn(flow, handle);
        }),
      );
      if (result === undefined || flow.aborted || activeFlow !== flow) {
        return;
      }

      const tokenFile = result.files[ANTIGRAVITY_AUTH_TOKEN_FILE];
      if (typeof tokenFile !== "string" || tokenFile.length === 0) {
        return yield* setupError(
          "start",
          "Antigravity sign-in finished without writing credentials. Start sign-in again.",
        );
      }
      yield* Effect.tryPromise({
        try: () =>
          store.save(
            ANTIGRAVITY_SIGN_IN_DRIVER,
            options.instanceId,
            { files: { [ANTIGRAVITY_AUTH_TOKEN_FILE]: tokenFile } },
            { mode: options.authMethod },
          ),
        catch: (error) =>
          setupError(
            "start",
            `Could not save Antigravity sign-in credentials: ${error instanceof Error ? error.message : String(error)}`,
          ),
      });
      workersLog("log", {
        t3flare: "antigravity-cli-sign-in",
        instanceId: options.instanceId,
        mode: options.authMethod,
      });
      yield* lock.withPermits(1)(
        Effect.gen(function* () {
          if (activeFlow !== flow) return;
          flow.pending = undefined;
          yield* publishFlow(flow, {
            ...flow.state,
            phase: "verifying",
            authorizationUrl: null,
            message: "Checking Antigravity access and models…",
          });
        }),
      );
      yield* options.onSignedIn;
    },
    (effect, flow) =>
      effect.pipe(
        Effect.scoped,
        Effect.timeoutOrElse({
          duration: timeoutMs,
          orElse: () =>
            Effect.fail(
              setupError(
                "start",
                `Antigravity sign-in expired after AUTH_TIMEOUT_MS (${timeoutMs} ms / ${Math.round(timeoutMs / 60_000)} min). Start sign-in again.`,
              ),
            ),
        }),
        Effect.exit,
        Effect.flatMap((result) => finishFlow(flow, result)),
      ),
  );

  const runRemoteLogout = (existingFiles: Readonly<Record<string, string>>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: () =>
              startSession(
                antigravityAuthRunnerInput({
                  action: "logout",
                  key: newKey(),
                  authMethod: options.authMethod,
                  ...(options.gcpProject ? { gcpProject: options.gcpProject } : {}),
                  ...(options.gcpLocation ? { gcpLocation: options.gcpLocation } : {}),
                  authFiles: existingFiles,
                  timeoutMs: options.logoutTimeoutMs ?? ANTIGRAVITY_LOGOUT_TIMEOUT_MS,
                }),
              ),
            catch: () => setupError("logout", "Could not start Antigravity remote sign-out."),
          }),
          (acquired) => Effect.promise(() => acquired.stop().catch(() => undefined)),
        );
        yield* Effect.tryPromise({
          try: async () => {
            let initDone!: () => void;
            let logoutDone!: () => void;
            let initResolved = false;
            let logoutResolved = false;
            const waitInit = new Promise<void>((r) => {
              initDone = r;
            });
            const waitLogout = new Promise<void>((r) => {
              logoutDone = r;
            });
            const reader = (async () => {
              const decoder = new TextDecoder();
              let buffer = "";
              try {
                for await (const chunk of handle.stdout) {
                  buffer += decoder.decode(chunk, { stream: true });
                  let nl: number;
                  while ((nl = buffer.indexOf("\n")) !== -1) {
                    const msg = parseJsonRpcLine(buffer.slice(0, nl));
                    buffer = buffer.slice(nl + 1);
                    if (msg?.id === 1 && !initResolved) {
                      initResolved = true;
                      initDone();
                    } else if (msg?.id === 2 && !logoutResolved) {
                      logoutResolved = true;
                      logoutDone();
                    }
                  }
                  if (buffer.length > MAX_AUTH_OUTPUT_CHARS) buffer = buffer.slice(-MAX_AUTH_OUTPUT_CHARS);
                }
              } catch {
                // Best-effort remote logout; local credential deletion always runs.
              } finally {
                if (!initResolved) {
                  initResolved = true;
                  initDone();
                }
                if (!logoutResolved) {
                  logoutResolved = true;
                  logoutDone();
                }
              }
            })();
            await handle.write(
              encoder.encode(
                `${JSON.stringify({
                  jsonrpc: "2.0",
                  id: 1,
                  method: "initialize",
                  params: {
                    protocolVersion: 1,
                    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
                  },
                })}\n`,
              ),
            );
            await waitInit;
            await handle.write(
              encoder.encode(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "logout", params: {} })}\n`),
            );
            await waitLogout;
            await handle.closeStdin().catch(() => undefined);
            await handle.stop().catch(() => undefined);
            await reader.catch(() => undefined);
          },
          catch: () => setupError("logout", "Antigravity remote sign-out did not complete."),
        });
      }),
    ).pipe(
      Effect.timeoutOrElse({
        duration: options.logoutTimeoutMs ?? ANTIGRAVITY_LOGOUT_TIMEOUT_MS,
        orElse: () => Effect.void,
      }),
      Effect.ignore,
    );

  const controller: ProviderAuthController = {
    start: (ownerSessionId, stopSessions = Effect.void) =>
      lock.withPermits(1)(
        Effect.uninterruptible(
          Effect.gen(function* () {
            if (activeFlow?.ownerSessionId === ownerSessionId && operation === "auth") {
              return activeFlow.state;
            }
            if (operation !== "idle") {
              return yield* setupError("start", "Antigravity sign-in or sign-out is already in progress.");
            }
            const store = getStore();
            if (store === undefined || !store.available) {
              return yield* setupError(
                "start",
                "Antigravity sign-in requires T3FLARE_CREDENTIALS_KEY to seal the credentials.",
              );
            }
            if (isBusiness && (!options.gcpProject?.trim() || !options.gcpLocation?.trim())) {
              return yield* setupError(
                "start",
                "Gemini Enterprise needs a GCP project and location in the Antigravity provider settings.",
              );
            }
            const flowId = yield* random
              .uuidV4()
              .pipe(Effect.mapError(() => setupError("start", `Could not start ${label} sign-in. Try again.`)));
            const expiresAtMillis = (yield* Clock.currentTimeMillis) + timeoutMs;
            const state: ProviderAuthState = {
              ...emptyState,
              phase: "starting",
              flowId,
              expiresAt: DateTime.formatIso(DateTime.makeUnsafe(expiresAtMillis)),
              message: `Starting ${label} sign-in in the Auth runner…`,
            };
            const flow: AuthFlow = {
              id: flowId,
              ownerSessionId,
              expiresAtMillis,
              state,
              pending: undefined,
              submitted: false,
              aborted: false,
              handle: undefined,
              fiber: undefined,
            };
            activeFlow = flow;
            operation = "auth";
            yield* publishFlow(flow, state);
            flow.fiber = yield* runSignIn(flow, stopSessions).pipe(Effect.interruptible, Effect.forkIn(instanceScope));
            return state;
          }),
        ),
      ),

    respond: Effect.fn("AntigravityCliAuth.respond")(function* (ownerSessionId, input) {
      if (isBusiness) {
        return yield* setupError(
          "respond",
          "Gemini Enterprise sign-in uses the redirect URL field instead of a pasted code.",
        );
      }
      const outcome = yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const flow = yield* requireFlow(ownerSessionId, input.flowId, "respond");
          if (flow.pending === undefined || flow.handle === undefined || flow.submitted) {
            return yield* setupError(
              "respond",
              flow.submitted
                ? "The sign-in code was already sent. Wait for Google to finish."
                : "Wait for the Google sign-in link before sending a code.",
            );
          }
          const parsed =
            input.interactionId === flow.id && input.response.type === "credentials"
              ? parseAntigravityLoginCode(flow.pending, input.response.values[ANTIGRAVITY_LOGIN_CODE_FIELD] ?? "")
              : { ok: false as const, detail: "Paste the code from the Antigravity page, or that page's full URL." };
          if (!parsed.ok) {
            return yield* setupError("respond", parsed.detail);
          }
          flow.submitted = true;
          const handle = flow.handle;
          const sent = yield* Effect.tryPromise({
            try: async () => {
              await handle.write(encoder.encode(`${parsed.code}\n`));
              await handle.closeStdin();
              return true;
            },
            catch: () => undefined,
          }).pipe(Effect.orElseSucceed(() => false));
          if (!sent) {
            flow.submitted = false;
            return { flow, sent: false as const };
          }
          yield* publishFlow(flow, {
            ...flow.state,
            phase: "verifying",
            authorizationUrl: null,
            message: "Waiting for Google to finish sign-in…",
          });
          return { flow, sent: true as const, state: flow.state };
        }),
      );
      if (!outcome.sent) {
        const message = "Could not send the code to Antigravity sign-in. Start sign-in again.";
        yield* stopFlow(outcome.flow, "failed", message);
        return yield* setupError("respond", message);
      }
      return outcome.state;
    }),

    complete: Effect.fn("AntigravityCliAuth.complete")(function* (ownerSessionId, input) {
      if (!isBusiness) {
        return yield* setupError(
          "complete",
          "Antigravity personal Google sign-in uses the code paste field in Settings → Providers → Antigravity instead of a loopback redirect.",
        );
      }
      const prepared = yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const flow = yield* requireFlow(ownerSessionId, input.flowId, "complete");
          if (flow.pending === undefined || flow.handle === undefined || flow.submitted) {
            return yield* setupError(
              "complete",
              flow.submitted
                ? "The sign-in response was already sent. Wait for Google to finish."
                : "Wait for the Gemini Enterprise sign-in link before sending a redirect URL.",
            );
          }
          const parsed = parseAntigravityBusinessCallbackUrl(flow.pending, input.callbackUrl);
          if (!parsed.ok) {
            return yield* setupError("complete", parsed.detail);
          }
          flow.submitted = true;
          yield* publishFlow(flow, {
            ...flow.state,
            phase: "verifying",
            authorizationUrl: null,
            message: "Waiting for Gemini Enterprise to finish sign-in…",
          });
          return { flow, handle: flow.handle, forwardUrl: parsed.forwardUrl };
        }),
      );
      const delivered = yield* Effect.tryPromise({
        try: () => prepared.handle.forwardCallback(prepared.forwardUrl),
        catch: () => undefined,
      }).pipe(Effect.orElseSucceed(() => ({ ok: false as const })));
      if (!delivered.ok) {
        yield* stopFlow(prepared.flow, "failed", "Could not deliver the sign-in response. Start sign-in again.");
        return yield* setupError("complete", "Could not deliver the sign-in response. Start sign-in again.");
      }
      return prepared.flow.state;
    }),

    cancel: Effect.fn("AntigravityCliAuth.cancel")(function* (ownerSessionId, flowId) {
      const flow = yield* lock.withPermits(1)(requireFlow(ownerSessionId, flowId, "cancel"));
      yield* stopFlow(flow, "cancelled", `${label} sign-in was cancelled.`);
      return flow.state;
    }),

    logout: Effect.fn("AntigravityCliAuth.logout")(function* (stopSessions) {
      const task = Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const flow = yield* lock.withPermits(1)(
            Effect.gen(function* () {
              if (operation !== "idle" && operation !== "auth") {
                return yield* setupError("logout", "Antigravity sign-out is already in progress.");
              }
              operation = "logout";
              const current = activeFlow;
              activeFlow = undefined;
              if (current !== undefined) {
                current.aborted = true;
                current.pending = undefined;
                yield* publishFlow(current, {
                  ...current.state,
                  phase: "cancelled",
                  authorizationUrl: null,
                  expiresAt: null,
                  message: `${label} sign-in was cancelled by sign-out.`,
                });
              }
              return current;
            }),
          );
          const stopRemaining = Effect.gen(function* () {
            if (flow !== undefined) yield* stopFlowResources(flow);
            yield* stopOwnedProcesses;
          });
          const store = getStore();
          let signedOut = false;
          const deleteLocal = Effect.sync(() => {
            store?.delete(ANTIGRAVITY_SIGN_IN_DRIVER, options.instanceId);
          });
          const result = yield* restore(
            Effect.gen(function* () {
              yield* stopSessions.pipe(Effect.ensuring(stopRemaining));
              const existing =
                store === undefined
                  ? undefined
                  : yield* Effect.promise(() =>
                      store.load(ANTIGRAVITY_SIGN_IN_DRIVER, options.instanceId).catch(() => undefined),
                    );
              if (existing !== undefined && Object.keys(existing.files).length > 0) {
                yield* runRemoteLogout(existing.files);
              }
              yield* deleteLocal;
              workersLog("log", {
                t3flare: "antigravity-cli-sign-out",
                instanceId: options.instanceId,
                mode: options.authMethod,
              });
              signedOut = true;
              yield* options.onSignedOut;
            }).pipe(
              Effect.ensuring(
                Effect.gen(function* () {
                  yield* deleteLocal;
                  if (!signedOut) {
                    signedOut = true;
                    yield* Effect.ignore(options.onSignedOut);
                  }
                }),
              ),
            ),
          ).pipe(Effect.exit);
          yield* lock.withPermits(1)(
            Effect.gen(function* () {
              operation = "idle";
              yield* SubscriptionRef.set(snapshot, {
                ownerSessionId: null,
                state: {
                  ...emptyState,
                  phase: Exit.isSuccess(result) ? "idle" : "failed",
                  message: Exit.isSuccess(result)
                    ? `Signed out of ${label}.`
                    : "Antigravity sign-out failed. Try again.",
                },
              });
            }),
          );
          if (Exit.isFailure(result)) {
            const failure = Cause.findErrorOption(result.cause);
            return yield* Option.isSome(failure) && isSetupError(failure.value)
              ? failure.value
              : setupError("logout", "Antigravity sign-out failed. Try again.");
          }
          return yield* currentState("");
        }),
      );
      const worker = yield* task.pipe(Effect.forkIn(instanceScope));
      return yield* Fiber.await(worker).pipe(Effect.flatten);
    }),

    subscribe: (ownerSessionId) =>
      SubscriptionRef.changes(snapshot).pipe(
        Stream.map((value) => {
          const state = visibleSnapshot(value, ownerSessionId);
          return {
            ...state,
            credentialOwner: "provider" as const,
            interaction:
              state.phase === "waiting" && state.authorizationUrl && state.flowId
                ? isBusiness
                  ? {
                      type: "browser" as const,
                      id: state.flowId,
                      url: state.authorizationUrl,
                      requiresConsent: false,
                      acceptsCallback: true,
                    }
                  : {
                      type: "credentials" as const,
                      id: state.flowId,
                      fields: [
                        {
                          name: ANTIGRAVITY_LOGIN_CODE_FIELD,
                          label: "Code from the Antigravity page",
                          secret: false,
                        },
                      ],
                    }
                : null,
          };
        }),
        Stream.interruptWhen(Deferred.await(closed)),
      ),

    isLogoutPrompt: (text, hasAttachments) => !hasAttachments && text.trim() === "/logout",
  };

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      operation = "closed";
      const flow = activeFlow;
      activeFlow = undefined;
      if (flow !== undefined) {
        yield* stopFlowResources(flow);
      }
      yield* stopOwnedProcesses;
      yield* Deferred.succeed(closed, undefined);
    }),
  );

  const onSignedInElsewhere = SubscriptionRef.update(snapshot, (value) =>
    activeFlow === undefined &&
    operation === "idle" &&
    (value.state.phase === "failed" || value.state.phase === "cancelled")
      ? { ownerSessionId: null, state: emptyState }
      : value,
  );

  return { controller, withProcess, onSignedInElsewhere };
});
