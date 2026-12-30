// End-to-end tests for `POST /_t3flare/pairing-token` against real t3 `EnvironmentAuth`, `DoSql` (Node SQLite),
// and `SecretStore`: default `AuthAdministrativeClientScopes` (including `relay:configure`), explicit scopes and
// `purpose: "peer-link"`, 400 payload validation, and non-disruption of existing paired sessions or bootstrap state.
import type { DurableObjectStorage } from "@cloudflare/workers-types/index.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthAdministrativeClientScopes, AuthRelayConfigureScope, mcpClientScopes } from "@t3tools/contracts/auth";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as EnvironmentAuth from "t3/src/auth/EnvironmentAuth.ts";
import * as ServerConfig from "t3/src/config.ts";
import * as ServerEnvironment from "t3/src/environment/ServerEnvironment.ts";
import { runMigrations } from "t3/src/persistence/Migrations.ts";
import { describe, expect, it } from "vitest";

import { handlePairingToken, type PairingTokenDeps, type PairingTokenResponse } from "../src/host/pairingToken.ts";
import * as SecretStore from "../src/platform/secretStore.ts";
import * as DoSql from "../src/platform/sql.ts";
import { layerManagedPolicy } from "../src/t3/managedPolicy.ts";
import { nodeSqlStorage } from "./nodeSqlStorage.ts";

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

const makeAuthHarness = async (host = "t3.example.test") => {
  const storage = makeDoStorage();
  const layerConfig = Layer.effect(
    ServerConfig.ServerConfig,
    Effect.map(ServerConfig.ServerConfig, (config) => ({
      ...config,
      mode: "web" as const,
      port: 443,
      host,
    })),
  ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3flare-pairing-token-test-" })));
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
  const scope = Scope.makeUnsafe();
  const context = await Effect.runPromise(Layer.buildWithScope(layerAuth, scope));
  const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.runPromise(Effect.provideContext(effect, context) as Effect.Effect<A, E, never>);

  let boots = 0;
  const deps: PairingTokenDeps = {
    boot: async () => {
      boots++;
      return { run };
    },
    publicOrigin: () => `https://${host}`,
  };

  const post = (body?: string) =>
    handlePairingToken(
      new Request(`https://${host}/_t3flare/pairing-token`, {
        method: "POST",
        headers: body === undefined ? {} : { "content-type": "application/json" },
        ...(body === undefined ? {} : { body }),
      }),
      deps,
    );

  return {
    post,
    run,
    boots: () => boots,
    dispose: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };
};

describe("POST /_t3flare/pairing-token", () => {
  it("defaults to AuthAdministrativeClientScopes (including relay:configure), returns pairUrl, and leaves existing sessions intact", async () => {
    const harness = await makeAuthHarness("t3flare-environment-prod.myacct.workers.dev");
    try {
      // Device #1 pairs with an empty-body pairing token.
      const res1 = await harness.post();
      expect(res1.status).toBe(200);
      expect(res1.headers.get("cache-control")).toBe("no-store");
      const token1 = (await res1.json()) as PairingTokenResponse;
      expect(token1.scopes).toEqual([...AuthAdministrativeClientScopes]);
      expect(token1.scopes).toContain(AuthRelayConfigureScope);
      expect(token1.pairUrl).toBe(
        `https://t3flare-environment-prod.myacct.workers.dev/pair#token=${encodeURIComponent(token1.credential)}`,
      );
      expect(Number.isNaN(Date.parse(token1.expiresAt))).toBe(false);

      const session1 = await harness.run(
        Effect.flatMap(EnvironmentAuth.EnvironmentAuth, (auth) =>
          auth.createBrowserSession(token1.credential, { deviceType: "desktop", label: "device-1" }),
        ),
      );
      expect(session1.response.permissions).toEqual([...AuthAdministrativeClientScopes]);

      // Device #2 pairs with a labeled second token; device #1's session MUST remain active.
      const res2 = await harness.post(JSON.stringify({ label: "device-2" }));
      expect(res2.status).toBe(200);
      const token2 = (await res2.json()) as PairingTokenResponse;
      expect(token2.label).toBe("device-2");
      expect(token2.scopes).toEqual([...AuthAdministrativeClientScopes]);

      const session2 = await harness.run(
        Effect.flatMap(EnvironmentAuth.EnvironmentAuth, (auth) =>
          auth.createBrowserSession(token2.credential, { deviceType: "desktop", label: "device-2" }),
        ),
      );
      expect(session2.sessionToken).not.toBe(session1.sessionToken);

      const activeSessions = await harness.run(
        Effect.flatMap(EnvironmentAuth.EnvironmentAuth, (auth) => auth.listSessions()),
      );
      expect(activeSessions).toHaveLength(2);
      expect(activeSessions.map((session) => session.client.label ?? "").toSorted()).toEqual(["device-1", "device-2"]);
      expect(harness.boots()).toBe(2);
    } finally {
      await harness.dispose();
    }
  });

  it("supports explicit scopes and purpose: peer-link with access", async () => {
    const harness = await makeAuthHarness();
    try {
      const scopedRes = await harness.post(JSON.stringify({ label: "ro", scopes: ["orchestration:read"] }));
      expect(scopedRes.status).toBe(200);
      const scoped = (await scopedRes.json()) as PairingTokenResponse;
      expect(scoped.scopes).toEqual(["orchestration:read"]);
      expect(scoped.pairUrl).toBe(`https://t3.example.test/pair#token=${encodeURIComponent(scoped.credential)}`);

      const scopedSession = await harness.run(
        Effect.flatMap(EnvironmentAuth.EnvironmentAuth, (auth) =>
          auth.createBrowserSession(scoped.credential, { deviceType: "desktop" }),
        ),
      );
      expect(scopedSession.response.permissions).toEqual(["orchestration:read"]);

      const peerRes = await harness.post(
        JSON.stringify({ label: "laptop-link", access: "auto", purpose: "peer-link" }),
      );
      expect(peerRes.status).toBe(200);
      const peer = (await peerRes.json()) as PairingTokenResponse;
      expect(peer.purpose).toBe("peer-link");
      expect(peer.access).toBe("auto");
      expect(peer.scopes).toEqual([...mcpClientScopes("auto")]);
      expect(peer.pairUrl).toBeUndefined();
    } finally {
      await harness.dispose();
    }
  });

  it("rejects malformed or conflicting payloads with 400 without booting the runtime", async () => {
    const harness = await makeAuthHarness();
    try {
      for (const body of [
        "{not json",
        "[]",
        JSON.stringify({ purpose: "peer-link" }),
        JSON.stringify({ access: "auto", scopes: ["orchestration:read"] }),
        JSON.stringify({ scopes: [] }),
        JSON.stringify({ scopes: ["orchestration:read", "orchestration:read"] }),
        JSON.stringify({ purpose: "unknown" }),
      ]) {
        const res = await harness.post(body);
        expect(res.status, body).toBe(400);
      }
      expect(harness.boots()).toBe(0);
    } finally {
      await harness.dispose();
    }
  });
});
