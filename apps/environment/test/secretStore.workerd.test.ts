// t3's ServerSecretStore over DO key-value storage (ADR-0010), with real storage.
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ServerSecretStore from "t3/src/auth/ServerSecretStore.ts";
import { expect, it } from "vitest";

import * as ReplayMarkers from "../src/platform/replayMarkers.ts";
import * as SecretStore from "../src/platform/secretStore.ts";

it("stores, enforces atomic create AlreadyExists, validates names, generates once, and removes secrets in DO storage", async () => {
  await runInDurableObject(env.TEST_OBJECTS.getByName("secrets"), async (_instance, state) => {
    const layer = SecretStore.layer(state.storage as never).pipe(Layer.provide(NodeCrypto.layer));
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        const missing = yield* secrets.get("a");
        yield* secrets.set("a", new Uint8Array([1, 2, 3]));
        const duplicateCreate = yield* Effect.flip(secrets.create("a", new Uint8Array([9])));
        const a = yield* secrets.get("a");

        // Two concurrent fibers racing `create` on the same key: exactly one wins, the other gets AlreadyExists.
        const [race1, race2] = yield* Effect.all(
          [
            Effect.result(secrets.create("race", new Uint8Array([1]))),
            Effect.result(secrets.create("race", new Uint8Array([2]))),
          ],
          { concurrency: "unbounded" },
        );
        const racedValue = yield* secrets.get("race");

        // Concurrent `getOrCreateRandom` must converge on one persisted key without overwriting.
        const [random1, random2] = yield* Effect.all(
          [secrets.getOrCreateRandom("signing", 32), secrets.getOrCreateRandom("signing", 32)],
          { concurrency: "unbounded" },
        );

        const badSlash = yield* Effect.flip(secrets.get("../escape"));
        const badBackslash = yield* Effect.flip(secrets.create("bad\\name", new Uint8Array([1])));
        const badNull = yield* Effect.flip(secrets.remove("bad\0name"));

        yield* secrets.remove("a");
        const removed = yield* secrets.get("a");
        return {
          missing,
          duplicateCreate,
          a,
          race1,
          race2,
          racedValue,
          random1,
          random2,
          badSlash,
          badBackslash,
          badNull,
          removed,
        };
      }).pipe(Effect.provide(layer)),
    );
    expect(Option.isNone(result.missing)).toBe(true);
    expect(result.duplicateCreate._tag).toBe("SecretStorePersistError");
    expect(ServerSecretStore.isSecretAlreadyExistsError(result.duplicateCreate)).toBe(true);
    expect(Option.getOrThrow(result.a)).toEqual(new Uint8Array([1, 2, 3]));

    const successes = [result.race1, result.race2].filter((r) => r._tag === "Success");
    const failures = [result.race1, result.race2].filter((r) => r._tag === "Failure");
    expect(successes).toHaveLength(1);
    expect(failures).toHaveLength(1);
    expect(ServerSecretStore.isSecretAlreadyExistsError(failures[0]!.failure)).toBe(true);
    expect(Option.getOrThrow(result.racedValue)).toEqual(
      result.race1._tag === "Success" ? new Uint8Array([1]) : new Uint8Array([2]),
    );

    expect(result.random1.byteLength).toBe(32);
    expect(result.random2).toEqual(result.random1);
    expect(result.badSlash._tag).toBe("SecretStoreNameError");
    expect(result.badBackslash._tag).toBe("SecretStoreNameError");
    expect(result.badNull._tag).toBe("SecretStoreNameError");
    expect(Option.isNone(result.removed)).toBe(true);
    // Kept in key-value storage, apart from SQL.
    expect(new Uint8Array((await state.storage.get("t3flare/secret/signing")) as ArrayBuffer)).toEqual(result.random1);
  });
});

it("prunes only expired replay markers across >128-key DO KV pages, preserving fresh, boundary, unparseable, and real secrets", async () => {
  await runInDurableObject(env.TEST_OBJECTS.getByName("replay-prune"), async (_instance, state) => {
    const encoder = new TextEncoder();
    const now = Date.UTC(2026, 11, 14, 12, 0, 0);
    const expiredIso = new Date(now - ReplayMarkers.REPLAY_MARKER_MAX_AGE_MS - 1_000).toISOString();
    const boundaryIso = new Date(now - ReplayMarkers.REPLAY_MARKER_MAX_AGE_MS).toISOString();
    const freshIso = new Date(now - 60_000).toISOString();

    // 135 expired DPoP markers (> DO's 128-key list page & delete batch limit).
    for (let i = 0; i < 135; i++) {
      await state.storage.put(
        SecretStore.secretStorageKey(`dpop-proof-exp-${String(i).padStart(3, "0")}`),
        encoder.encode(`thumbprint=t\njti=j${i}\niat=100\nconsumedAt=${expiredIso}`),
      );
    }
    // Expired cloud marker (bare ISO-8601 body) and expired iat-only fallback DPoP marker.
    await state.storage.put(SecretStore.secretStorageKey("cloud-mint-jti-exp"), encoder.encode(expiredIso));
    await state.storage.put(
      SecretStore.secretStorageKey("dpop-proof-iat-exp"),
      encoder.encode(
        `thumbprint=t\njti=old\niat=${Math.floor((now - ReplayMarkers.REPLAY_MARKER_MAX_AGE_MS - 1_000) / 1000)}`,
      ),
    );
    // Exact boundary (strict `<` keeps it), fresh marker, and unparseable marker (fail closed).
    await state.storage.put(
      SecretStore.secretStorageKey("dpop-proof-boundary"),
      encoder.encode(`thumbprint=t\njti=b\nconsumedAt=${boundaryIso}`),
    );
    await state.storage.put(
      SecretStore.secretStorageKey("dpop-proof-fresh"),
      encoder.encode(`thumbprint=t\njti=f\nconsumedAt=${freshIso}`),
    );
    await state.storage.put(SecretStore.secretStorageKey("dpop-proof-corrupt"), encoder.encode("not-a-timestamp"));
    // Non-marker secrets must never be touched.
    for (const secretName of ["server-signing-key", "cloud-linked-user-id", "provider-config-1"]) {
      await state.storage.put(SecretStore.secretStorageKey(secretName), encoder.encode("keep-me"));
    }

    const dry = await ReplayMarkers.pruneReplayMarkers(state.storage as never, { dry: true, now });
    expect(dry).toEqual({
      scanned: 140,
      expired: 137,
      removed: 0,
      unparseable: 1,
      sampleUnparseableKey: "t3flare/secret/dpop-proof-corrupt",
    });
    expect(await state.storage.get(SecretStore.secretStorageKey("dpop-proof-exp-000"))).toBeDefined();

    const live = await ReplayMarkers.pruneReplayMarkers(state.storage as never, { dry: false, now });
    expect(live).toEqual({
      scanned: 140,
      expired: 137,
      removed: 137,
      unparseable: 1,
      sampleUnparseableKey: "t3flare/secret/dpop-proof-corrupt",
    });

    expect(await state.storage.get(SecretStore.secretStorageKey("dpop-proof-exp-000"))).toBeUndefined();
    expect(await state.storage.get(SecretStore.secretStorageKey("dpop-proof-exp-134"))).toBeUndefined();
    expect(await state.storage.get(SecretStore.secretStorageKey("cloud-mint-jti-exp"))).toBeUndefined();
    expect(await state.storage.get(SecretStore.secretStorageKey("dpop-proof-iat-exp"))).toBeUndefined();

    expect(await state.storage.get(SecretStore.secretStorageKey("dpop-proof-boundary"))).toBeDefined();
    expect(await state.storage.get(SecretStore.secretStorageKey("dpop-proof-fresh"))).toBeDefined();
    expect(await state.storage.get(SecretStore.secretStorageKey("dpop-proof-corrupt"))).toBeDefined();
    for (const secretName of ["server-signing-key", "cloud-linked-user-id", "provider-config-1"]) {
      expect(await state.storage.get(SecretStore.secretStorageKey(secretName))).toBeDefined();
    }
  });
});
