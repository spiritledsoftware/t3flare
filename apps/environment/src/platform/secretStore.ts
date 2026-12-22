// @effect-diagnostics effectFnOpportunity:off
// t3's server secrets (signing keys it creates at runtime) in DO key-value storage, apart
// from SQL (ADR-0010). Same service as t3's file-backed `ServerSecretStore`.
//
// Patch 0011: t3 writes a `request_secret` file (`delivery: "file"`, or a pasted `value`) beside its store, which here
// has no directory a command can read. `placeThreadFile` puts it in the thread's Workspace instead, where its Container's
// commands read it (the agents Worker's `secretFiles.ts`).
import type { DurableObjectStorage } from "@cloudflare/workers-types/index.ts";
import * as ServerSecretStore from "t3/src/auth/ServerSecretStore.ts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Semaphore from "effect/Semaphore";

import type { WorkspaceRpc } from "../agents/rpc.ts";

export const secretStorageKey = (name: string): string => `t3flare/secret/${name}`;

/** Per-storage FIFO async mutex shared by `ServerSecretStore` and `makeSecretRefConsumer` for `secret-request-*` keys. */
export class AsyncMutex {
  #tail: Promise<void> = Promise.resolve();
  run<A>(fn: () => Promise<A>): Promise<A> {
    const next = this.#tail.then(fn, fn);
    this.#tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}

const secretRequestLocks = new WeakMap<object, AsyncMutex>();

/** Returns the single per-storage serialization lock shared by `ServerSecretStore` and `secretRefs.ts`. */
export const secretRequestLockFor = (storage: object): AsyncMutex => {
  let lock = secretRequestLocks.get(storage);
  if (lock === undefined) {
    lock = new AsyncMutex();
    secretRequestLocks.set(storage, lock);
  }
  return lock;
};

const isSecretRequestName = (name: string): boolean => name.startsWith("secret-request-");

/** Reads one UTF-8 secret from DO KV storage without booting t3's Effect runtime (SPI-1462). */
export const readSecretText = async (
  storage: Pick<DurableObjectStorage, "get">,
  name: string,
): Promise<string | undefined> => {
  const value = await storage.get<ArrayBuffer | Uint8Array>(secretStorageKey(name));
  if (value === undefined) return undefined;
  return new TextDecoder().decode(value instanceof Uint8Array ? value : new Uint8Array(value));
};

/** The Workspace DO a thread's commands run in, or undefined when it has none that resolves. */
export type ThreadWorkspace = (threadId: string) => Pick<WorkspaceRpc, "placeSecretFile"> | undefined;

/** Patch 0011's hook, which the unpatched `ServerSecretStore` type t3flare is checked against does not name. */
type PlaceThreadFile = <E>(input: {
  readonly threadId: string;
  readonly name: string;
  readonly value: Effect.Effect<string, E>;
}) => Effect.Effect<string, E | ServerSecretStore.SecretStorePersistError>;

const placeThreadFileOf =
  (workspaceOf: ThreadWorkspace): PlaceThreadFile =>
  ({ threadId, name, value }) =>
    Effect.gen(function* () {
      const resource = `secret file ${name}`;
      const failed = (cause: unknown) => new ServerSecretStore.SecretStorePersistError({ resource, cause });
      const workspace = workspaceOf(threadId);
      if (workspace === undefined)
        return yield* failed(new Error(`t3flare: thread ${threadId} has no Workspace to write ${resource} in`));
      const place = (text?: string) =>
        Effect.tryPromise({
          try: () => workspace.placeSecretFile(text === undefined ? { name } : { name, text }),
          catch: failed,
        }).pipe(
          Effect.filterOrFail(
            (answer) => !("refused" in answer),
            (answer) => failed(new Error("refused" in answer ? answer.refused : "refused")),
          ),
        );
      // Read only when the file is not there yet: a retry of the same request gets the file the first one wrote.
      const there = yield* place();
      if ("path" in there) return there.path;
      const written = yield* place(yield* value);
      if ("path" in written) return written.path;
      return yield* failed(new Error(`t3flare: ${resource} was not written`));
    });

export const layer = (storage: DurableObjectStorage, workspaceOf?: ThreadWorkspace) =>
  Layer.effect(
    ServerSecretStore.ServerSecretStore,
    Effect.gen(function* () {
      const random = yield* SecureRandom.SecureRandom;
      // Cloudflare DO input gates block new external requests during storage I/O, not already-admitted Effect fibers
      // (e.g., concurrent requests yielding on WebCrypto before calling `create`), so one Semaphore serializes writes.
      const writeLock = yield* Semaphore.make(1);
      const refLock = secretRequestLockFor(storage);
      const runForSecretRequest = <A>(name: string, fn: () => Promise<A>): Promise<A> =>
        isSecretRequestName(name) ? refLock.run(fn) : fn();
      const keyOf = (name: string): Effect.Effect<string, ServerSecretStore.SecretStoreNameError> =>
        /[/\\\0]/.test(name)
          ? Effect.fail(new ServerSecretStore.SecretStoreNameError({ resource: `secret ${JSON.stringify(name)}` }))
          : Effect.succeed(secretStorageKey(name));
      const readKey = (name: string, key: string) =>
        Effect.tryPromise({
          try: () => runForSecretRequest(name, () => storage.get<ArrayBuffer | Uint8Array>(key)),
          catch: (cause) => new ServerSecretStore.SecretStoreReadError({ resource: name, cause }),
        }).pipe(
          Effect.map((value) =>
            value === undefined ? Option.none<Uint8Array>() : Option.some(new Uint8Array(value as ArrayBuffer)),
          ),
        );
      const writeKey = (name: string, key: string, value: Uint8Array) =>
        Effect.tryPromise({
          try: () => runForSecretRequest(name, () => storage.put(key, Uint8Array.from(value))),
          catch: (cause) => new ServerSecretStore.SecretStorePersistError({ resource: name, cause }),
        });
      const withWriteLock = <A, E>(name: string, run: (key: string) => Effect.Effect<A, E>) =>
        keyOf(name).pipe(Effect.flatMap((key) => writeLock.withPermits(1)(Effect.uninterruptible(run(key)))));
      const get = (name: string) => keyOf(name).pipe(Effect.flatMap((key) => readKey(name, key)));
      const set = (name: string, value: Uint8Array) => withWriteLock(name, (key) => writeKey(name, key, value));
      const create = (name: string, value: Uint8Array) =>
        withWriteLock(name, (key) =>
          readKey(name, key).pipe(
            Effect.flatMap((existing) =>
              Option.isSome(existing)
                ? Effect.fail(
                    new ServerSecretStore.SecretStorePersistError({
                      resource: name,
                      cause: PlatformError.systemError({
                        _tag: "AlreadyExists",
                        module: "SecretStore",
                        method: "create",
                        pathOrDescriptor: key,
                        description: `Secret ${name} already exists.`,
                      }),
                    }),
                  )
                : writeKey(name, key, value),
            ),
          ),
        );
      const remove = (name: string) =>
        withWriteLock(name, (key) =>
          Effect.tryPromise({
            try: () => runForSecretRequest(name, () => storage.delete(key)),
            catch: (cause) => new ServerSecretStore.SecretStoreRemoveError({ resource: name, cause }),
          }).pipe(Effect.asVoid),
        );
      const service = {
        get,
        set,
        create,
        getOrCreateRandom: (name: string, bytes: number) =>
          Effect.gen(function* () {
            const existing = yield* get(name);
            if (Option.isSome(existing)) return existing.value;
            const generated = yield* random.randomBytes(bytes);
            return yield* create(name, generated).pipe(
              Effect.as(Uint8Array.from(generated)),
              Effect.catch((error): Effect.Effect<Uint8Array, ServerSecretStore.SecretStoreError> =>
                ServerSecretStore.isSecretAlreadyExistsError(error)
                  ? get(name).pipe(
                      Effect.flatMap(
                        Option.match({
                          onNone: () =>
                            Effect.fail(new ServerSecretStore.SecretStoreConcurrentReadError({ resource: name })),
                          onSome: Effect.succeed,
                        }),
                      ),
                    )
                  : Effect.fail(error),
              ),
            );
          }),
        remove,
        ...(workspaceOf === undefined ? {} : { placeThreadFile: placeThreadFileOf(workspaceOf) }),
      };
      return ServerSecretStore.ServerSecretStore.of(service);
    }),
  );
