// @effect-diagnostics nodeBuiltinImport:off
// End-to-end DPoP pairing, replay rejection, rolling 30-day renewal past the 1 h access-token TTL, and DO-KV
// replay-marker pruning against real t3 `EnvironmentAuth`, `DoSql` (over Node SQLite), and `SecretStore` (real
// DO KV contract is additionally proven in `test/secretStore.workerd.test.ts`).
import type { DurableObjectStorage } from "@cloudflare/workers-types/index.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { computeDpopAccessTokenHash, computeDpopJwkThumbprint, type DpopPublicJwk } from "@t3tools/shared/dpop";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpServerRequest } from "effect/http";
import * as TestClock from "effect/testing/TestClock";
import * as crypto from "node:crypto";
import * as ServerConfig from "t3/src/config.ts";
import * as ServerEnvironment from "t3/src/environment/ServerEnvironment.ts";
import * as EnvironmentAuth from "t3/src/auth/EnvironmentAuth.ts";
import { checkRequestDpopProof, DPOP_REPLAY_MARKER_PREFIX } from "t3/src/auth/dpop.ts";
import { REPLAY_MARKER_MAX_AGE } from "t3/src/auth/replayMarkers.ts";
import { CLOUD_REPLAY_MARKER_PREFIXES } from "t3/src/cloud/CloudLink.ts";
import { runMigrations } from "t3/src/persistence/Migrations.ts";
import { describe, expect, it } from "vitest";

import * as ReplayMarkers from "../src/platform/replayMarkers.ts";
import * as SecretStore from "../src/platform/secretStore.ts";
import * as DoSql from "../src/platform/sql.ts";
import { layerManagedPolicy } from "../src/t3/managedPolicy.ts";
import { nodeSqlStorage } from "./nodeSqlStorage.ts";

const makeTestDpopKey = () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const publicJwk = publicKey.export({ format: "jwk" }) as DpopPublicJwk;
  let counter = 0;
  return {
    thumbprint: computeDpopJwkThumbprint(publicJwk),
    sign: (input: { readonly method: string; readonly url: string; readonly iat: number; readonly token?: string }) => {
      const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
      const header = encode({ typ: "dpop+jwt", alg: "ES256", jwk: publicJwk });
      const payload = encode({
        htm: input.method,
        htu: input.url,
        jti: `dpop-test-${++counter}`,
        iat: input.iat,
        ...(input.token === undefined ? {} : { ath: computeDpopAccessTokenHash(input.token) }),
      });
      const signature = crypto
        .sign("sha256", Buffer.from(`${header}.${payload}`), { key: privateKey, dsaEncoding: "ieee-p1363" })
        .toString("base64url");
      return `${header}.${payload}.${signature}`;
    },
  };
};

const makeDoStorage = (): DurableObjectStorage => {
  const sql = nodeSqlStorage();
  const kv = new Map<string, ArrayBuffer>();
  const toArrayBuffer = (value: Uint8Array): ArrayBuffer =>
    value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer;
  return {
    sql,
    transaction: async <T>(closure: (txn: unknown) => Promise<T>): Promise<T> => closure({}),
    get: async (key: string) => {
      const found = kv.get(key);
      return found === undefined ? undefined : found.slice(0);
    },
    put: async (key: string, value: Uint8Array | ArrayBuffer) => {
      kv.set(key, value instanceof Uint8Array ? toArrayBuffer(value) : value.slice(0));
    },
    delete: async (keyOrKeys: string | ReadonlyArray<string>) => {
      if (typeof keyOrKeys === "string") return kv.delete(keyOrKeys);
      let count = 0;
      for (const key of keyOrKeys) if (kv.delete(key)) count++;
      return count;
    },
    list: async (options?: { readonly prefix?: string; readonly startAfter?: string; readonly limit?: number }) => {
      const keys = [...kv.keys()]
        .filter(
          (key) =>
            (options?.prefix === undefined || key.startsWith(options.prefix)) &&
            (options?.startAfter === undefined || key > options.startAfter),
        )
        .toSorted();
      const slice = options?.limit === undefined ? keys : keys.slice(0, options.limit);
      return new Map(slice.map((key) => [key, kv.get(key)!.slice(0)]));
    },
  } as unknown as DurableObjectStorage;
};

const dpopRequest = (method: string, url: string, proof: string, accessToken?: string) =>
  HttpServerRequest.fromWeb(
    new Request(url, {
      method,
      headers: {
        host: new URL(url).host,
        dpop: proof,
        ...(accessToken === undefined ? {} : { authorization: `DPoP ${accessToken}` }),
      },
    }),
  );

describe("DPoP pairing, renewal, replay protection, and DO-KV pruning", () => {
  it("keeps mirrored replay-marker prefixes and max age aligned with upstream t3code", () => {
    expect(ReplayMarkers.REPLAY_MARKER_PREFIXES).toEqual([DPOP_REPLAY_MARKER_PREFIX, ...CLOUD_REPLAY_MARKER_PREFIXES]);
    expect(ReplayMarkers.REPLAY_MARKER_MAX_AGE_MS).toBe(Duration.toMillis(REPLAY_MARKER_MAX_AGE));
  });

  it("pairs with DPoP, rejects replayed proofs, renews past the 1 h access-token TTL on the same session, and prunes expired DO-KV markers", async () => {
    const storage = makeDoStorage();
    const layerConfig = Layer.effect(
      ServerConfig.ServerConfig,
      Effect.map(ServerConfig.ServerConfig, (config) => ({
        ...config,
        mode: "web" as const,
        port: 443,
        host: "t3.example.test",
      })),
    ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3flare-dpop-test-" })));
    const layerPersistence = Layer.effectDiscard(runMigrations()).pipe(Layer.provideMerge(DoSql.layer(storage)));
    const layerSecrets = SecretStore.layer(storage).pipe(Layer.provide(NodeCrypto.layer));
    const layerAuth = EnvironmentAuth.layer.pipe(
      Layer.provide(layerManagedPolicy),
      Layer.provideMerge(layerPersistence),
      Layer.provideMerge(layerSecrets),
      Layer.provide(ServerEnvironment.layerIdentity.pipe(Layer.provide(layerSecrets))),
      Layer.provide(layerConfig),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );

    const startMs = Date.UTC(2026, 11, 14, 12, 0, 0);
    const tokenUrl = "https://t3.example.test/oauth/token";
    const sessionUrl = "https://t3.example.test/api/auth/session";
    const key = makeTestDpopKey();

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(startMs);
        const auth = yield* EnvironmentAuth.EnvironmentAuth;

        // 1. Mint a one-time pairing link and exchange it with an ES256 DPoP proof.
        const pairing = yield* auth.issuePairingCredential({ label: "desktop-dpop" });
        const pairProofJwt = key.sign({ method: "POST", url: tokenUrl, iat: Math.floor(startMs / 1000) });
        const pairProof = yield* checkRequestDpopProof({
          request: dpopRequest("POST", tokenUrl, pairProofJwt),
          proof: pairProofJwt,
        });
        const paired = yield* auth.exchangeBootstrapCredentialForAccessToken(
          pairing.credential,
          undefined,
          { deviceType: "desktop", os: "macOS" },
          { proofKeyThumbprint: pairProof.thumbprint, consumeProof: pairProof.consume },
        );

        // 2. Replaying the exact same DPoP proof must be rejected via DO KV `AlreadyExists`.
        const replayedPair = yield* Effect.flip(
          checkRequestDpopProof({
            request: dpopRequest("POST", tokenUrl, pairProofJwt),
            proof: pairProofJwt,
          }).pipe(Effect.flatMap((checked) => checked.consume)),
        );

        // 3. Authenticated HTTP request with `Authorization: DPoP` + fresh proof succeeds.
        const authedProof1 = key.sign({
          method: "GET",
          url: sessionUrl,
          iat: Math.floor(startMs / 1000),
          token: paired.access_token,
        });
        const authed1 = yield* auth.authenticateHttpRequest(
          dpopRequest("GET", sessionUrl, authedProof1, paired.access_token),
        );
        const initialSession = (yield* auth.listClientSessions(authed1.sessionId)).find(
          (s) => s.sessionId === authed1.sessionId,
        );

        // 4. Advance clock 2 hours (past the 1 h access-token TTL): direct HTTP fails expired, renewal succeeds on same sessionId.
        const after2hMs = startMs + 2 * 60 * 60_000;
        yield* TestClock.setTime(after2hMs);
        const expiredProof = key.sign({
          method: "GET",
          url: sessionUrl,
          iat: Math.floor(after2hMs / 1000),
          token: paired.access_token,
        });
        const expiredCall = yield* Effect.flip(
          auth.authenticateHttpRequest(dpopRequest("GET", sessionUrl, expiredProof, paired.access_token)),
        );

        const renewProofJwt = key.sign({ method: "POST", url: tokenUrl, iat: Math.floor(after2hMs / 1000) });
        const renewProof = yield* checkRequestDpopProof({
          request: dpopRequest("POST", tokenUrl, renewProofJwt),
          proof: renewProofJwt,
        });
        const renewed = yield* auth.renewAccessToken(paired.access_token, renewProof.thumbprint, renewProof.consume);

        // Replaying the renewal proof must also fail with `replay`.
        const replayedRenew = yield* Effect.flip(
          checkRequestDpopProof({
            request: dpopRequest("POST", tokenUrl, renewProofJwt),
            proof: renewProofJwt,
          }).pipe(
            Effect.flatMap((checked) =>
              auth.renewAccessToken(paired.access_token, checked.thumbprint, checked.consume),
            ),
          ),
        );

        // Renewed token authenticates with the same sessionId and extended 30-day expiry.
        const authedProof2 = key.sign({
          method: "GET",
          url: sessionUrl,
          iat: Math.floor(after2hMs / 1000),
          token: renewed.access_token,
        });
        const authed2 = yield* auth.authenticateHttpRequest(
          dpopRequest("GET", sessionUrl, authedProof2, renewed.access_token),
        );
        const renewedSession = (yield* auth.listClientSessions(authed2.sessionId)).find(
          (s) => s.sessionId === authed2.sessionId,
        );

        return {
          paired,
          replayedPair,
          authed1,
          initialSession,
          expiredCall,
          renewed,
          replayedRenew,
          authed2,
          renewedSession,
          after2hMs,
        };
      }).pipe(
        Effect.provide(layerAuth),
        Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        Effect.provide(TestClock.layer()),
      ),
    );

    expect(result.paired.token_type).toBe("DPoP");
    expect(result.paired.expires_in).toBeLessThanOrEqual(3600);
    expect(result.replayedPair).toMatchObject({
      _tag: "ServerAuthInvalidCredentialError",
      dpopFailureReason: "replay",
    });
    expect(result.authed1.method).toBe("dpop-access-token");

    expect(result.expiredCall).toMatchObject({
      _tag: "ServerAuthInvalidCredentialError",
      credentialFailureReason: "session_expired",
    });
    expect(result.renewed.token_type).toBe("DPoP");
    expect(result.replayedRenew).toMatchObject({
      _tag: "ServerAuthInvalidCredentialError",
      dpopFailureReason: "replay",
    });
    expect(result.authed2.sessionId).toBe(result.authed1.sessionId);
    expect(DateTime.toEpochMillis(result.renewedSession!.expiresAt)).toBeGreaterThan(
      DateTime.toEpochMillis(result.initialSession!.expiresAt),
    );

    // 5. Real `dpop.ts`-written markers in DO KV are pruned 25 hours later without touching `server-signing-key`.
    const markersBefore = await storage.list({ prefix: SecretStore.secretStorageKey(DPOP_REPLAY_MARKER_PREFIX) });
    expect(markersBefore.size).toBeGreaterThanOrEqual(4);
    const pruned = await ReplayMarkers.pruneReplayMarkers(storage, {
      dry: false,
      now: result.after2hMs + 25 * 60 * 60_000,
    });
    expect(pruned.removed).toBe(markersBefore.size);
    expect(pruned.unparseable).toBe(0);
    expect(await storage.get(SecretStore.secretStorageKey("server-signing-key"))).toBeDefined();
  });
});
