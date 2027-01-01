// @effect-diagnostics effectFnOpportunity:off globalDate:off
// OpenCode Console & Go ProviderAuthController (ADR-0051):
// drives RFC 8628 device authorization directly through the Environment DO's single-flight `OpenCodeBroker` (zero
// Auth-runner Container needed for sign-in or sign-out), emits stock `t3code`'s `deviceCode` interaction, polls in the
// background until approval or expiry, triggers a catalog probe on completion, and revokes/clears on logout.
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

import { environmentServices } from "../../agents/bindings.ts";
import type { OpenCodeBroker } from "../../credentials/opencodeBroker.ts";
import { workersLog } from "../../platform/workersLog.ts";

const isSetupError = Schema.is(ProviderSetupError);

interface AuthSnapshot {
  readonly ownerSessionId: string | null;
  readonly state: ProviderAuthState;
  readonly userCode: string | null;
}

interface AuthFlow {
  readonly id: string;
  readonly ownerSessionId: string;
  readonly expiresAtMillis: number;
  readonly userCode: string;
  state: ProviderAuthState;
  aborted: boolean;
  fiber: Fiber.Fiber<void> | undefined;
}

export interface OpenCodeBrokerAuthOptions {
  readonly instanceId: ProviderInstanceId;
  /** Called after sign-in or sign-out changes broker state so the provider snapshot refreshes at once. */
  readonly onChanged: Effect.Effect<void>;
  /** Optional hook run right after sign-in completes (e.g. initial Auth-runner catalog probe). */
  readonly onSignedIn?: Effect.Effect<void>;
  /** Optional hook run on sign-out (e.g. clearing local catalog cache). */
  readonly onSignedOut?: Effect.Effect<void>;
  /** Override for tests; defaults to `environmentServices().openCodeAuth`. */
  readonly broker?: () => OpenCodeBroker | undefined;
  /** Override sleep between polls (tests); defaults to `Effect.sleep(ms)`. */
  readonly sleep?: (ms: number) => Effect.Effect<void>;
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
  return "OpenCode sign-in failed. Start sign-in again.";
};

/**
 * Builds the `ProviderAuthController` for OpenCode Console & Go OAuth backed by `OpenCodeBroker`.
 * Stock `t3code`'s `ProviderAuthenticationSection` renders `deviceCode` with the verification URL and user code.
 */
export const makeOpenCodeBrokerAuth = Effect.fn("makeOpenCodeBrokerAuth")(function* (
  options: OpenCodeBrokerAuthOptions,
): Effect.fn.Return<ProviderAuthController, never, SecureRandom.SecureRandom | Scope.Scope> {
  const random = yield* SecureRandom.SecureRandom;
  const instanceScope = yield* Scope.Scope;
  const lock = yield* Semaphore.make(1);
  const closed = yield* Deferred.make<void>();
  const getBroker = options.broker ?? (() => environmentServices().openCodeAuth);
  const sleep = options.sleep ?? ((ms: number) => Effect.sleep(ms));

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
    userCode: null,
  });

  let activeFlow: AuthFlow | undefined;
  let operation: "idle" | "auth" | "logout" | "cancel" | "closed" = "idle";

  const setupError = (name: string, detail: string) =>
    new ProviderSetupError({ instanceId: options.instanceId, operation: name, detail });

  const currentState = (ownerSessionId: string) =>
    SubscriptionRef.get(snapshot).pipe(Effect.map((value) => visibleSnapshot(value, ownerSessionId)));

  const publishFlow = (flow: AuthFlow, state: ProviderAuthState, userCode: string | null = flow.userCode) => {
    flow.state = state;
    return SubscriptionRef.set(snapshot, {
      ownerSessionId: flow.ownerSessionId,
      state,
      userCode,
    });
  };

  const finishFlow = (flow: AuthFlow, result: Exit.Exit<void, unknown>) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        if (activeFlow !== flow) return;
        activeFlow = undefined;
        operation = "idle";
        yield* publishFlow(
          flow,
          {
            ...flow.state,
            phase: Exit.isSuccess(result) ? "succeeded" : "failed",
            authorizationUrl: null,
            interaction: null,
            expiresAt: null,
            message: Exit.isSuccess(result) ? "Signed in to OpenCode." : safeAuthFailure(result.cause),
          },
          null,
        );
      }),
    );

  const requireFlow = Effect.fn("OpenCodeBrokerAuth.requireFlow")(function* (
    ownerSessionId: string,
    flowId: string,
    name: string,
  ) {
    const flow = activeFlow;
    if (!flow || flow.id !== flowId || flow.ownerSessionId !== ownerSessionId) {
      return yield* setupError(name, "This sign-in is no longer active in this client.");
    }
    return flow;
  });

  const pollUntilComplete = (flow: AuthFlow, initialDelayMs: number) =>
    Effect.gen(function* () {
      const broker = getBroker();
      if (broker === undefined || !broker.available) {
        return yield* setupError("start", "OpenCode sign-in requires T3FLARE_CREDENTIALS_KEY to seal the credentials.");
      }
      let delayMs = Math.max(0, initialDelayMs);
      for (;;) {
        if (flow.aborted || activeFlow !== flow) return;
        const now = yield* Clock.currentTimeMillis;
        if (now >= flow.expiresAtMillis) {
          return yield* setupError(
            "start",
            "OpenCode's device code expired before it was approved. Start sign-in again.",
          );
        }
        if (delayMs > 0) {
          yield* sleep(Math.min(delayMs, Math.max(0, flow.expiresAtMillis - now)));
        }
        if (flow.aborted || activeFlow !== flow) return;
        const polled = yield* Effect.tryPromise({
          try: () => broker.poll(options.instanceId),
          catch: (error) =>
            setupError(
              "start",
              `OpenCode sign-in poll failed: ${error instanceof Error ? error.message : String(error)}`,
            ),
        });
        if (polled.ok) {
          workersLog("log", { t3flare: "opencode-oauth-sign-in", instanceId: options.instanceId });
          if (options.onSignedIn !== undefined) {
            yield* lock.withPermits(1)(
              Effect.gen(function* () {
                if (activeFlow !== flow) return;
                yield* publishFlow(
                  flow,
                  {
                    ...flow.state,
                    phase: "verifying",
                    authorizationUrl: null,
                    interaction: null,
                    expiresAt: null,
                    message: "Signed in to OpenCode. Loading models…",
                  },
                  null,
                );
              }),
            );
          }
          yield* options.onChanged;
          if (options.onSignedIn !== undefined) {
            yield* options.onSignedIn.pipe(Effect.ignore);
            yield* options.onChanged;
          }
          return;
        }
        if (polled.waiting === true) {
          const after = yield* Clock.currentTimeMillis;
          delayMs = Math.max(250, polled.nextPollAt - after);
          continue;
        }
        return yield* setupError("start", polled.problem);
      }
    }).pipe(
      Effect.exit,
      Effect.flatMap((result) => finishFlow(flow, result)),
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
              return yield* setupError("start", "OpenCode sign-in or sign-out is already in progress.");
            }
            const broker = getBroker();
            if (broker === undefined || !broker.available) {
              return yield* setupError(
                "start",
                "OpenCode sign-in requires T3FLARE_CREDENTIALS_KEY to seal the credentials.",
              );
            }
            yield* stopSessions;
            const flowId = yield* random
              .uuidV4()
              .pipe(Effect.mapError(() => setupError("start", "Could not start OpenCode sign-in. Try again.")));
            const started = yield* Effect.tryPromise({
              try: () => broker.start(options.instanceId),
              catch: (error) =>
                setupError(
                  "start",
                  error instanceof Error ? error.message : "Could not start OpenCode device sign-in.",
                ),
            });
            const state: ProviderAuthState = {
              ...emptyState,
              phase: "waiting",
              flowId,
              authorizationUrl: started.authorizeUrl,
              expiresAt: DateTime.formatIso(DateTime.makeUnsafe(started.expiresAt)),
              credentialOwner: "provider",
              interaction: {
                type: "deviceCode",
                id: flowId,
                url: started.authorizeUrl,
                userCode: started.userCode,
              },
              message: `Open the OpenCode sign-in page and confirm code ${started.userCode}.`,
            };
            const flow: AuthFlow = {
              id: flowId,
              ownerSessionId,
              expiresAtMillis: started.expiresAt,
              userCode: started.userCode,
              state,
              aborted: false,
              fiber: undefined,
            };
            activeFlow = flow;
            operation = "auth";
            yield* publishFlow(flow, state, started.userCode);
            flow.fiber = yield* pollUntilComplete(flow, Math.max(250, Math.round(started.intervalSeconds * 1000))).pipe(
              Effect.interruptible,
              Effect.forkIn(instanceScope),
            );
            return state;
          }),
        ),
      ),

    respond: () =>
      Effect.fail(
        setupError("respond", "OpenCode device sign-in completes automatically once approved in your browser."),
      ),

    complete: () =>
      Effect.fail(
        setupError("complete", "OpenCode device sign-in completes automatically once approved in your browser."),
      ),

    cancel: Effect.fn("OpenCodeBrokerAuth.cancel")(function* (ownerSessionId, flowId) {
      const flow = yield* lock.withPermits(1)(requireFlow(ownerSessionId, flowId, "cancel"));
      yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const detached = yield* lock.withPermits(1)(
            Effect.gen(function* () {
              if (activeFlow !== flow) return false;
              activeFlow = undefined;
              flow.aborted = true;
              operation = "cancel";
              yield* publishFlow(
                flow,
                {
                  ...flow.state,
                  phase: "cancelled",
                  authorizationUrl: null,
                  interaction: null,
                  expiresAt: null,
                  message: "OpenCode sign-in was cancelled.",
                },
                null,
              );
              return true;
            }),
          );
          if (!detached) return;
          yield* Effect.ensuring(
            Effect.gen(function* () {
              if (flow.fiber !== undefined) yield* Fiber.interrupt(flow.fiber);
              const broker = getBroker();
              if (broker !== undefined) {
                yield* Effect.promise(() => broker.cancelPending(options.instanceId).catch(() => undefined));
              }
            }),
            lock.withPermits(1)(
              Effect.sync(() => {
                if (operation === "cancel") operation = "idle";
              }),
            ),
          );
        }),
      );
      return flow.state;
    }),

    logout: Effect.fn("OpenCodeBrokerAuth.logout")(function* (stopSessions) {
      const task = Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const flow = yield* lock.withPermits(1)(
            Effect.gen(function* () {
              if (operation !== "idle" && operation !== "auth") {
                return yield* setupError("logout", "OpenCode sign-out is already in progress.");
              }
              operation = "logout";
              const current = activeFlow;
              activeFlow = undefined;
              if (current !== undefined) {
                current.aborted = true;
                yield* publishFlow(
                  current,
                  {
                    ...current.state,
                    phase: "cancelled",
                    authorizationUrl: null,
                    interaction: null,
                    expiresAt: null,
                    message: "OpenCode sign-in was cancelled by sign-out.",
                  },
                  null,
                );
              }
              return current;
            }),
          );
          const stopActive = flow?.fiber === undefined ? Effect.void : Fiber.interrupt(flow.fiber);
          const result = yield* restore(
            Effect.gen(function* () {
              yield* stopSessions.pipe(Effect.ensuring(stopActive));
              const broker = getBroker();
              if (broker !== undefined) {
                yield* Effect.promise(() => broker.signOut(options.instanceId));
              }
              if (options.onSignedOut !== undefined) {
                yield* options.onSignedOut.pipe(Effect.ignore);
              }
              workersLog("log", { t3flare: "opencode-oauth-sign-out", instanceId: options.instanceId });
              yield* options.onChanged;
            }),
          ).pipe(Effect.exit);
          yield* lock.withPermits(1)(
            Effect.gen(function* () {
              operation = "idle";
              yield* SubscriptionRef.set(snapshot, {
                ownerSessionId: null,
                userCode: null,
                state: {
                  ...emptyState,
                  phase: Exit.isSuccess(result) ? "idle" : "failed",
                  message: Exit.isSuccess(result) ? "Signed out of OpenCode." : "OpenCode sign-out failed. Try again.",
                },
              });
            }),
          );
          if (Exit.isFailure(result)) {
            const failure = Cause.findErrorOption(result.cause);
            return yield* Option.isSome(failure) && isSetupError(failure.value)
              ? failure.value
              : setupError("logout", "OpenCode sign-out failed. Try again.");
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
              state.phase === "waiting" && state.authorizationUrl && state.flowId && value.userCode
                ? {
                    type: "deviceCode" as const,
                    id: state.flowId,
                    url: state.authorizationUrl,
                    userCode: value.userCode,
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
        flow.aborted = true;
        if (flow.fiber !== undefined) yield* Fiber.interrupt(flow.fiber);
      }
      yield* Deferred.succeed(closed, undefined);
    }),
  );

  return controller;
});
