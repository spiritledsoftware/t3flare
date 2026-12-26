// @effect-diagnostics effectFnOpportunity:off globalDate:off cryptoRandomUUID:off
// Claude Code direct CLI sign-in & sign-out controller (ADR-0051 §2-3, SPI-1466):
// runs unmodified `claude auth login --claudeai` and `claude auth logout` inside the short-lived Auth runner
// Container (zero Projects/Workspaces required), captures Claude Code's opaque auth files under `CLAUDE_CONFIG_DIR`
// (`claude/.credentials.json`, `claude/.claude.json`), and seals them in `cliSignInStore` under
// `cli-sign-in/claude/<instanceId>` without ever parsing, refreshing, or sharing vendor tokens.
import { AUTH_TIMEOUT_MS, MAX_CLI_SIGN_IN_HINT_LENGTH } from "@t3flare/harness-registry";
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

import { CLAUDE_EXECUTABLE } from "../../agents/acpProfiles.ts";
import { type AuthRunnerHandle, type AuthRunnerRunInput, startAuthRunnerSession } from "../../agents/authRunner.ts";
import { environmentServices } from "../../agents/bindings.ts";
import type { CliSignInStore } from "../../credentials/cliSignIn.ts";
import { workersLog } from "../../platform/workersLog.ts";

/** Sealed CLI sign-in driver key for Claude Code (`cli-sign-in/claude/<instanceId>`). */
export const CLAUDE_SIGN_IN_DRIVER = "claude";

/**
 * Relative paths under the ephemeral process home captured from `CLAUDE_CONFIG_DIR=${home}/claude` after
 * `claude auth login` (verified by SPI-1466 M0 Docker probe on Claude Code 2.1.331):
 * - `claude/.credentials.json`: OAuth credential file (`0600`, required)
 * - `claude/.claude.json`: account display metadata & onboarding flags (`0600`, optional)
 */
export const CLAUDE_AUTH_CAPTURE_FILES: ReadonlyArray<string> = ["claude/.credentials.json", "claude/.claude.json"];

/** Form field name for the authorization code in t3's `ProviderAuthenticationSection`. */
export const CLAUDE_LOGIN_CODE_FIELD = "code";

/**
 * Maximum time a one-shot `claude auth logout` may run inside the Auth runner Container (60 seconds; SPI-1466).
 * Guards against a hung logout blocking local credential deletion.
 */
export const CLAUDE_LOGOUT_TIMEOUT_MS = 60_000;

/**
 * Maximum character length of a pasted Claude login code or callback URL (16 KiB; matches `MAX_CALLBACK_URL_LENGTH`).
 * Guards against oversized stdin writes into the Auth runner Container.
 */
export const MAX_CLAUDE_CODE_LENGTH = 16_384;

/**
 * Maximum stdout/stderr characters kept in memory in the Environment DO while scanning Auth runner streams for the
 * authorize URL and non-secret email hint (64 KiB). Guards DO memory against unbounded CLI output during sign-in.
 */
const MAX_AUTH_OUTPUT_CHARS = 65_536;

const isSetupError = Schema.is(ProviderSetupError);
const encoder = new TextEncoder();

const QUOTE_CHARS = new Set(['"', "'", "`", "\u2018", "\u2019", "\u201C", "\u201D"]);
const TRAILING_URL_PUNCT = new Set([")", ".", ",", ";"]);
const URL_PREFIXES = ["https://claude.ai/", "https://claude.com/"];
const CLAUDE_CALLBACK_HOST = "platform.claude.com";
const CLAUDE_CALLBACK_PATH = "/oauth/code/callback";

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

const isEmailLike = (value: string): boolean => {
  const at = value.indexOf("@");
  if (at <= 0 || at !== value.lastIndexOf("@") || at >= value.length - 3) return false;
  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  const lastDot = domain.lastIndexOf(".");
  if (lastDot <= 0 || domain.length - lastDot - 1 < 2) return false;
  const isLocalChar = (c: number) =>
    (c >= 0x30 && c <= 0x39) ||
    (c >= 0x41 && c <= 0x5a) ||
    (c >= 0x61 && c <= 0x7a) ||
    c === 0x2e ||
    c === 0x5f ||
    c === 0x25 ||
    c === 0x2b ||
    c === 0x2d;
  const isDomainChar = (c: number) =>
    (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || c === 0x2e || c === 0x2d;
  const isAlpha = (c: number) => (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);
  for (let i = 0; i < local.length; i++) if (!isLocalChar(local.charCodeAt(i))) return false;
  for (let i = 0; i < domain.length; i++) if (!isDomainChar(domain.charCodeAt(i))) return false;
  for (let i = lastDot + 1; i < domain.length; i++) if (!isAlpha(domain.charCodeAt(i))) return false;
  return true;
};

/**
 * Extracts a validated Anthropic OAuth authorize URL (`https://claude.ai/.../oauth/authorize?...` or
 * `https://claude.com/.../oauth/authorize?...`) from `claude auth login` stdout using linear scanning (no backtracking
 * regex). Returns undefined until present.
 */
export const extractClaudeAuthorizationUrl = (output: string): string | undefined => {
  const lower = output.toLowerCase();
  let cursor = 0;
  while (cursor < lower.length) {
    let next = -1;
    for (const prefix of URL_PREFIXES) {
      const idx = lower.indexOf(prefix, cursor);
      if (idx !== -1 && (next === -1 || idx < next)) next = idx;
    }
    if (next === -1) return undefined;
    let end = next;
    while (end < output.length && !isUrlTerminator(output[end]!)) end++;
    const candidate = stripTrailingChars(output.slice(next, end), TRAILING_URL_PUNCT);
    cursor = end;
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol !== "https:") continue;
      if (parsed.hostname !== "claude.ai" && parsed.hostname !== "claude.com") continue;
      if (!parsed.pathname.endsWith("/oauth/authorize") || parsed.search.length <= 1) continue;
      return parsed.toString();
    } catch {
      continue;
    }
  }
  return undefined;
};

/**
 * Extracts an optional non-secret email hint printed on stdout by `claude auth login` (never reads or parses
 * `.credentials.json`). Uses linear tokenization to avoid regex backtracking. Returns null when none is present.
 */
export const extractClaudeAccountHint = (output: string): string | null => {
  const tokens = output.split(/\s+/).filter((token) => token.length > 0);
  for (let i = 0; i + 2 < tokens.length; i++) {
    const first = tokens[i]!.toLowerCase();
    if ((first !== "logged" && first !== "signed") || tokens[i + 1]!.toLowerCase() !== "in") continue;
    const candidateIndex = tokens[i + 2]!.toLowerCase() === "as" ? i + 3 : i + 2;
    if (candidateIndex >= tokens.length) continue;
    const candidate = stripTrailingChars(stripSurroundingQuotes(tokens[candidateIndex]!), TRAILING_URL_PUNCT);
    if (candidate.length > 0 && candidate.length <= MAX_CLI_SIGN_IN_HINT_LENGTH && isEmailLike(candidate)) {
      return candidate;
    }
  }
  return null;
};

export type ClaudeLoginCodeResult =
  | { readonly ok: true; readonly code: string }
  | { readonly ok: false; readonly detail: string };

/**
 * Parses and validates the Owner's pasted login code for `claude auth login`'s stdin (`Paste code here if prompted >`),
 * returning a specific limit error naming `MAX_CLAUDE_CODE_LENGTH` when exceeded. Never logs or echoes the code.
 */
export const parseClaudeLoginCode = (raw: string): ClaudeLoginCodeResult => {
  if (typeof raw !== "string") {
    return { ok: false, detail: "Paste the code from the Claude page (or that page's full URL)." };
  }
  const trimmed = stripSurroundingQuotes(raw.trim()).trim();
  if (trimmed.length === 0) {
    return { ok: false, detail: "Paste the code from the Claude page (or that page's full URL)." };
  }
  if (trimmed.length > MAX_CLAUDE_CODE_LENGTH) {
    return {
      ok: false,
      detail: `Sign-in code exceeds MAX_CLAUDE_CODE_LENGTH (${MAX_CLAUDE_CODE_LENGTH} characters). Copy only the code or callback URL from the Claude sign-in page.`,
    };
  }
  if (hasControlChar(trimmed)) {
    return { ok: false, detail: "Paste the code from the Claude page (or that page's full URL)." };
  }
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("http://") || lower.startsWith("https://")) {
    try {
      const parsed = new URL(trimmed);
      if (
        parsed.protocol === "https:" &&
        parsed.hostname === CLAUDE_CALLBACK_HOST &&
        parsed.pathname === CLAUDE_CALLBACK_PATH
      ) {
        const code = parsed.searchParams.get("code")?.trim();
        const state = parsed.searchParams.get("state")?.trim();
        if (!code || !state || hasControlChar(code) || hasControlChar(state)) {
          return { ok: false, detail: "Paste the code from the Claude page (or that page's full URL)." };
        }
        return { ok: true, code: `${code}#${state}` };
      }
    } catch {
      return { ok: false, detail: "Paste the code from the Claude page (or that page's full URL)." };
    }
    return { ok: false, detail: "Paste the code from the Claude page (or that page's full URL)." };
  }
  if (hasWhitespace(trimmed)) {
    return { ok: false, detail: "Paste the code from the Claude page (or that page's full URL)." };
  }
  return { ok: true, code: trimmed };
};

/**
 * Normalizes the Owner's pasted login code for `claude auth login`'s stdin (`Paste code here if prompted >`):
 * strips whitespace and surrounding quotes, and accepts either `code#state` or Anthropic's full
 * `https://platform.claude.com/oauth/code/callback?code=...&state=...` URL. Never logs or echoes the code.
 */
export const normalizeClaudeLoginCode = (raw: string): string | undefined => {
  const parsed = parseClaudeLoginCode(raw);
  return parsed.ok ? parsed.code : undefined;
};

/** Builds the Auth runner invocation input for `claude auth login --claudeai` or `claude auth logout`. */
export const claudeAuthRunnerInput = (
  action: "login" | "logout",
  key: string,
  authFiles?: Readonly<Record<string, string>>,
): AuthRunnerRunInput => {
  const home = `${CLI_HOMES}/${key}`;
  const env: Record<string, string> = {
    HOME: home,
    CLAUDE_CONFIG_DIR: `${home}/claude`,
    LANG: "C.UTF-8",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    DISABLE_TELEMETRY: "1",
    DISABLE_ERROR_REPORTING: "1",
    ...(action === "login" ? { BROWSER: "/usr/bin/true" } : {}),
  };
  return {
    key,
    argv:
      action === "login" ? [CLAUDE_EXECUTABLE, "auth", "login", "--claudeai"] : [CLAUDE_EXECUTABLE, "auth", "logout"],
    env,
    ...(action === "login"
      ? { capture: { files: CLAUDE_AUTH_CAPTURE_FILES }, timeoutMs: AUTH_TIMEOUT_MS }
      : { ...(authFiles === undefined ? {} : { authFiles }), timeoutMs: CLAUDE_LOGOUT_TIMEOUT_MS }),
  };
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
  authorizationUrl: string | undefined;
  submitted: boolean;
  aborted: boolean;
  handle: AuthRunnerHandle | undefined;
  fiber: Fiber.Fiber<void> | undefined;
}

export interface ClaudeCliAuthOptions {
  readonly instanceId: ProviderInstanceId;
  /** Called after sign-in or sign-out changes the stored CLI sign-in so the provider snapshot refreshes at once. */
  readonly onChanged: Effect.Effect<void>;
  /** Override for tests; defaults to `environmentServices().cliSignIns`. */
  readonly cliSignIns?: () => CliSignInStore | undefined;
  /** Override for tests; defaults to `startAuthRunnerSession` over `environmentServices().authRunner`. */
  readonly startSession?: (input: AuthRunnerRunInput) => Promise<AuthRunnerHandle>;
  /** Override for tests; defaults to `proc-<randomUUID>`. */
  readonly newKey?: () => string;
  /** Override for tests; defaults to `AUTH_TIMEOUT_MS`. */
  readonly timeoutMs?: number;
  /** Override for tests; defaults to `CLAUDE_LOGOUT_TIMEOUT_MS`. */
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
  return "Claude sign-in failed. Start sign-in again.";
};

const defaultStartSession = (input: AuthRunnerRunInput): Promise<AuthRunnerHandle> => {
  const runner = environmentServices().authRunner;
  if (runner === undefined) {
    return Promise.reject(new Error("the Auth runner is not available in this Environment"));
  }
  return startAuthRunnerSession({ remote: runner.remote, environmentEpoch: runner.environmentEpoch }, input);
};

/**
 * Builds the `ProviderAuthController` for Claude Code direct CLI sign-in (ADR-0051, SPI-1466).
 * Wired onto `ClaudeCliDriver`'s `ProviderInstance`, so stock `t3code`'s Settings -> Providers -> Claude card drives
 * sign-in and sign-out directly against the Auth runner Container and `cliSignInStore`.
 */
export const makeClaudeCliAuth = Effect.fn("makeClaudeCliAuth")(function* (
  options: ClaudeCliAuthOptions,
): Effect.fn.Return<ProviderAuthController, never, SecureRandom.SecureRandom | Scope.Scope> {
  const random = yield* SecureRandom.SecureRandom;
  const instanceScope = yield* Scope.Scope;
  const lock = yield* Semaphore.make(1);
  const closed = yield* Deferred.make<void>();
  const getStore = options.cliSignIns ?? (() => environmentServices().cliSignIns);
  const startSession = options.startSession ?? defaultStartSession;
  const newKey = options.newKey ?? (() => `proc-${crypto.randomUUID()}`);
  const timeoutMs = options.timeoutMs ?? AUTH_TIMEOUT_MS;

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

  const finishFlow = (flow: AuthFlow, result: Exit.Exit<void, unknown>) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        if (activeFlow !== flow) return;
        activeFlow = undefined;
        operation = "idle";
        flow.handle = undefined;
        yield* publishFlow(flow, {
          ...flow.state,
          phase: Exit.isSuccess(result) ? "succeeded" : "failed",
          authorizationUrl: null,
          expiresAt: null,
          message: Exit.isSuccess(result) ? "Signed in to Claude." : safeAuthFailure(result.cause),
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

  const requireFlow = Effect.fn("ClaudeCliAuth.requireFlow")(function* (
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
        `Claude sign-in expired after AUTH_TIMEOUT_MS (${timeoutMs} ms / ${Math.round(timeoutMs / 60_000)} min). Start sign-in again.`,
      );
    }
    return flow;
  });

  const runSignIn = Effect.fn("ClaudeCliAuth.runSignIn")(
    function* (flow: AuthFlow, stopSessions: Effect.Effect<void, ProviderSetupError>) {
      const store = getStore();
      if (store === undefined || !store.available) {
        return yield* setupError(
          "start",
          "Claude Code sign-in requires T3FLARE_CREDENTIALS_KEY to seal the credentials.",
        );
      }
      yield* stopSessions;
      const key = newKey();
      // Start uninterruptibly inside an acquireRelease so a cancel/logout arriving while `startSession` is awaiting
      // never leaks the Auth runner Container: the handle is stopped immediately on release or abort.
      const handle = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () => startSession(claudeAuthRunnerInput("login", key)),
          catch: (error) =>
            setupError(
              "start",
              `Could not start Claude sign-in in the Auth runner: ${error instanceof Error ? error.message : String(error)}`,
            ),
        }),
        (acquired) =>
          Effect.promise(() => {
            if (flow.handle === acquired) flow.handle = undefined;
            return acquired.stop().catch(() => undefined);
          }),
      );
      if (flow.aborted || activeFlow !== flow) {
        return;
      }
      flow.handle = handle;

      let stdoutText = "";
      let stderrText = "";
      const runWithServices = Effect.runPromiseWith(yield* Effect.context<never>());
      const readStdout = Effect.promise(async () => {
        const decoder = new TextDecoder();
        for await (const chunk of handle.stdout) {
          stdoutText = (stdoutText + decoder.decode(chunk, { stream: true })).slice(-MAX_AUTH_OUTPUT_CHARS);
          if (flow.authorizationUrl === undefined) {
            const url = extractClaudeAuthorizationUrl(stdoutText);
            if (url !== undefined) {
              flow.authorizationUrl = url;
              await runWithServices(
                lock.withPermits(1)(
                  Effect.gen(function* () {
                    if (activeFlow !== flow || operation !== "auth") return;
                    yield* publishFlow(flow, {
                      ...flow.state,
                      phase: "waiting",
                      authorizationUrl: url,
                      message: "Open the Claude sign-in link, approve, then paste the code from the Claude page here.",
                    });
                  }),
                ),
              );
            }
          }
        }
        stdoutText = (stdoutText + decoder.decode()).slice(-MAX_AUTH_OUTPUT_CHARS);
      });
      const readStderr = Effect.promise(async () => {
        const decoder = new TextDecoder();
        for await (const chunk of handle.stderr) {
          stderrText = (stderrText + decoder.decode(chunk, { stream: true })).slice(-MAX_AUTH_OUTPUT_CHARS);
        }
        stderrText = (stderrText + decoder.decode()).slice(-MAX_AUTH_OUTPUT_CHARS);
      });

      const stdoutFiber = yield* Effect.forkScoped(readStdout);
      const stderrFiber = yield* Effect.forkScoped(readStderr);

      const result = yield* Effect.tryPromise({
        try: () => handle.complete(),
        catch: (error) =>
          setupError(
            "start",
            `Claude sign-in did not complete: ${error instanceof Error ? error.message : String(error)}`,
          ),
      });
      yield* Fiber.await(stdoutFiber);
      yield* Fiber.await(stderrFiber);

      if (result.captureError !== undefined) {
        return yield* setupError("start", `Could not capture Claude sign-in files: ${result.captureError}`);
      }
      if (result.exitCode !== 0) {
        const invalidCode = /code wasn't accepted|invalid_grant|expired/i.test(stderrText);
        return yield* setupError(
          "start",
          invalidCode
            ? "Claude did not accept that sign-in code. It may be incomplete, expired, or already used. Start sign-in again."
            : `Claude sign-in exited with code ${result.exitCode}. Start sign-in again.`,
        );
      }
      const credentialsFile = result.files["claude/.credentials.json"];
      if (typeof credentialsFile !== "string" || credentialsFile.length === 0) {
        return yield* setupError("start", "Claude sign-in finished without writing credentials. Start sign-in again.");
      }
      const accountHint = extractClaudeAccountHint(stdoutText);
      yield* Effect.tryPromise({
        try: () =>
          store.save(
            CLAUDE_SIGN_IN_DRIVER,
            options.instanceId,
            { files: result.files },
            { accountHint, mode: "claudeai" },
          ),
        catch: (error) =>
          setupError(
            "start",
            `Could not save Claude sign-in credentials: ${error instanceof Error ? error.message : String(error)}`,
          ),
      });
      workersLog("log", {
        t3flare: "claude-cli-sign-in",
        instanceId: options.instanceId,
        files: Object.keys(result.files).length,
      });
      yield* options.onChanged;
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
                `Claude sign-in expired after AUTH_TIMEOUT_MS (${timeoutMs} ms / ${Math.round(timeoutMs / 60_000)} min). Start sign-in again.`,
              ),
            ),
        }),
        Effect.exit,
        Effect.flatMap((result) => finishFlow(flow, result)),
      ),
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
              return yield* setupError("start", "Claude sign-in or sign-out is already in progress.");
            }
            const store = getStore();
            if (store === undefined || !store.available) {
              return yield* setupError(
                "start",
                "Claude Code sign-in requires T3FLARE_CREDENTIALS_KEY to seal the credentials.",
              );
            }
            const flowId = yield* random
              .uuidV4()
              .pipe(Effect.mapError(() => setupError("start", "Could not start Claude sign-in. Try again.")));
            const expiresAtMillis = (yield* Clock.currentTimeMillis) + timeoutMs;
            const state: ProviderAuthState = {
              ...emptyState,
              phase: "starting",
              flowId,
              expiresAt: DateTime.formatIso(DateTime.makeUnsafe(expiresAtMillis)),
              message: "Starting Claude sign-in in the Auth runner…",
            };
            const flow: AuthFlow = {
              id: flowId,
              ownerSessionId,
              expiresAtMillis,
              state,
              authorizationUrl: undefined,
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

    respond: Effect.fn("ClaudeCliAuth.respond")(function* (ownerSessionId, input) {
      return yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const flow = yield* requireFlow(ownerSessionId, input.flowId, "respond");
          if (flow.authorizationUrl === undefined || flow.handle === undefined || flow.submitted) {
            return yield* setupError(
              "respond",
              flow.submitted
                ? "The sign-in code was already sent. Wait for Claude to finish."
                : "Wait for the Claude sign-in link before sending a code.",
            );
          }
          const parsed =
            input.interactionId === flow.id && input.response.type === "credentials"
              ? parseClaudeLoginCode(input.response.values[CLAUDE_LOGIN_CODE_FIELD] ?? "")
              : { ok: false as const, detail: "Paste the code from the Claude page (or that page's full URL)." };
          if (!parsed.ok) {
            return yield* setupError("respond", parsed.detail);
          }
          flow.submitted = true;
          const handle = flow.handle;
          yield* Effect.tryPromise({
            try: async () => {
              await handle.write(encoder.encode(`${parsed.code}\n`));
              await handle.closeStdin();
            },
            catch: () => setupError("respond", "Could not send the code to Claude sign-in. Start sign-in again."),
          });
          yield* publishFlow(flow, {
            ...flow.state,
            phase: "verifying",
            authorizationUrl: null,
            message: "Waiting for Claude to finish sign-in…",
          });
          return flow.state;
        }),
      );
    }),

    complete: () =>
      Effect.fail(
        setupError(
          "complete",
          "Claude CLI sign-in uses the code paste field in Settings → Providers → Claude instead of a loopback redirect.",
        ),
      ),

    cancel: Effect.fn("ClaudeCliAuth.cancel")(function* (ownerSessionId, flowId) {
      const flow = yield* lock.withPermits(1)(requireFlow(ownerSessionId, flowId, "cancel"));
      yield* stopFlow(flow, "cancelled", "Claude sign-in was cancelled.");
      return flow.state;
    }),

    logout: Effect.fn("ClaudeCliAuth.logout")(function* (stopSessions) {
      const task = Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const flow = yield* lock.withPermits(1)(
            Effect.gen(function* () {
              if (operation !== "idle" && operation !== "auth") {
                return yield* setupError("logout", "Claude sign-out is already in progress.");
              }
              operation = "logout";
              const current = activeFlow;
              activeFlow = undefined;
              if (current !== undefined) {
                current.aborted = true;
                yield* publishFlow(current, {
                  ...current.state,
                  phase: "cancelled",
                  authorizationUrl: null,
                  expiresAt: null,
                  message: "Claude sign-in was cancelled by sign-out.",
                });
              }
              return current;
            }),
          );
          const stopActive = flow === undefined ? Effect.void : stopFlowResources(flow);
          const result = yield* restore(
            Effect.gen(function* () {
              yield* stopSessions.pipe(Effect.ensuring(stopActive));
              const store = getStore();
              const existing =
                store === undefined
                  ? undefined
                  : yield* Effect.promise(() =>
                      store.load(CLAUDE_SIGN_IN_DRIVER, options.instanceId).catch(() => undefined),
                    );
              yield* Effect.ensuring(
                existing !== undefined && Object.keys(existing.files).length > 0
                  ? // Run unmodified `claude auth logout` in the Auth runner Container (best-effort; local sealed
                    // bundle is always deleted in `ensuring` so a transient Container failure never traps the Owner).
                    Effect.scoped(
                      Effect.gen(function* () {
                        const handle = yield* Effect.acquireRelease(
                          Effect.tryPromise({
                            try: () => startSession(claudeAuthRunnerInput("logout", newKey(), existing.files)),
                            catch: () => undefined,
                          }),
                          (acquired) => Effect.promise(() => acquired.stop().catch(() => undefined)),
                        );
                        yield* Effect.promise(() => handle.complete().catch(() => undefined));
                      }),
                    ).pipe(
                      Effect.timeoutOrElse({
                        duration: options.logoutTimeoutMs ?? CLAUDE_LOGOUT_TIMEOUT_MS,
                        orElse: () => Effect.void,
                      }),
                      Effect.ignore,
                    )
                  : Effect.void,
                Effect.sync(() => {
                  store?.delete(CLAUDE_SIGN_IN_DRIVER, options.instanceId);
                }),
              );
              workersLog("log", { t3flare: "claude-cli-sign-out", instanceId: options.instanceId });
              yield* options.onChanged;
            }),
          ).pipe(Effect.exit);
          yield* lock.withPermits(1)(
            Effect.gen(function* () {
              operation = "idle";
              yield* SubscriptionRef.set(snapshot, {
                ownerSessionId: null,
                state: {
                  ...emptyState,
                  phase: Exit.isSuccess(result) ? "idle" : "failed",
                  message: Exit.isSuccess(result) ? "Signed out of Claude." : "Claude sign-out failed. Try again.",
                },
              });
            }),
          );
          if (Exit.isFailure(result)) {
            const failure = Cause.findErrorOption(result.cause);
            return yield* Option.isSome(failure) && isSetupError(failure.value)
              ? failure.value
              : setupError("logout", "Claude sign-out failed. Try again.");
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
                ? {
                    type: "credentials" as const,
                    id: state.flowId,
                    fields: [
                      {
                        name: CLAUDE_LOGIN_CODE_FIELD,
                        label: "Code from the Claude page",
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
      yield* Deferred.succeed(closed, undefined);
    }),
  );

  return controller;
});
