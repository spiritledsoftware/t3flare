// Issue #363: T3 Code `secretRef` inputs on secret Environment variables and secret Extension settings:
// one-use atomic consumption, TTL, cross-project isolation, fail-closed deletion, pre-validation before consumption,
// ask -> approve sealing lifecycle, direct string fallback, and strict plaintext redaction.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EXTENSIONS, type ExtensionEntry } from "@t3flare/harness-registry";
import { ProjectId, SecretRef } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ThreadManagementService from "t3/src/orchestration-v2/ThreadManagementService.ts";
import * as SecretRequests from "t3/src/secrets/SecretRequests.ts";
import { afterEach, describe, expect, it } from "vitest";

import * as SecretResolver from "../../../t3code/packages/secret-provider-core/src/server/SecretResolver.ts";
import { valueSealer } from "../src/credentials/sealed.ts";
import { renderChangePage } from "../src/harness/changePage.ts";
import { handleHarness } from "../src/harness/panel.ts";
import { openExtensionSecret, openVariables } from "../src/harness/variableSeal.ts";
import * as SecretStore from "../src/platform/secretStore.ts";
import {
  makeCoordinatedSecretRefConsumer,
  makeSecretRefConsumer,
  type RuntimeSecretRefConsume,
  SECRET_REF_TTL_MS,
  type SecretRefConsumeResult,
  secretRefStorageKey,
  type SecretRefStorage,
  threadProjectIdFrom,
} from "../src/settings/secretRefs.ts";
import { nodeSqlStorage } from "./nodeSqlStorage.ts";
import { bodyOf, endpointOf, modern, OWNER } from "./settingsEndpointFixture.ts";
import {
  CREDENTIALS_KEY,
  HOST,
  NOW,
  settingsFixture,
  type SettingsFixture,
  structured,
  textOf,
} from "./settingsFixture.ts";

const REF_A = "secret-ref:0123456789abcdef0123456789abcdef";
const REF_B = "secret-ref:fedcba9876543210fedcba9876543210";
const REF_C = "secret-ref:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

const encodeRefPayload = (projectId: string, value: string, savedAt: number): Uint8Array =>
  new TextEncoder().encode(JSON.stringify({ projectId, value, savedAt }));

const memorySecretStorage = (options: { readonly delayMs?: number; readonly failDelete?: "throw" | "false" } = {}) => {
  const map = new Map<string, Uint8Array>();
  const tick = () =>
    options.delayMs === undefined
      ? Promise.resolve()
      : new Promise<void>((resolve) => setTimeout(resolve, options.delayMs));
  const storage: SecretRefStorage = {
    get: async <T = unknown>(key: string) => {
      await tick();
      return map.get(key) as T | undefined;
    },
    delete: async (key: string) => {
      await tick();
      if (options.failDelete === "throw") throw new Error("storage delete failed");
      if (options.failDelete === "false") return false;
      return map.delete(key);
    },
  };
  return {
    map,
    storage,
    putRef: (ref: string, projectId: string, value: string, savedAt = NOW) =>
      void map.set(secretRefStorageKey(ref), encodeRefPayload(projectId, value, savedAt)),
  };
};

const SECRET_EXTENSION: ExtensionEntry = {
  id: "vault-ext",
  title: "Vault Extension",
  description: "Test extension with a secret setting.",
  default: "off",
  settings: {
    apiKey: {
      title: "API key",
      description: "Secret API key for the extension.",
      schema: { type: "text", default: "", secret: true, maxLength: 128 },
      disclosure: "visible",
    },
    endpoint: {
      title: "Endpoint",
      description: "Non-secret endpoint label.",
      schema: { type: "text", default: "default" },
      disclosure: "visible",
    },
  },
};

const TEST_EXTENSIONS: ReadonlyArray<ExtensionEntry> = [...EXTENSIONS, SECRET_EXTENSION];

let fixture: SettingsFixture | undefined;
afterEach(() => {
  fixture?.dispose();
  fixture = undefined;
});

describe("makeSecretRefConsumer: atomic one-use, TTL, project binding, and fail-closed deletion", () => {
  it("consumes once, serializes concurrent consumers so only one wins, and enforces cross-project isolation without burning the ref", async () => {
    const store = memorySecretStorage({ delayMs: 5 });
    let now = NOW;
    const consume = makeSecretRefConsumer(store.storage, () => now);
    store.putRef(REF_A, "proj-1", "top-secret-alpha", NOW);

    // Wrong project fails closed and leaves REF_A intact for its real project.
    expect(await consume({ ref: REF_A, projectId: "proj-2" })).toMatchObject({ ok: false, reason: "ref_unavailable" });
    expect(store.map.has(secretRefStorageKey(REF_A))).toBe(true);

    // Concurrent consumers for the real project race: exactly one wins, the other is rejected as unavailable.
    const [first, second] = await Promise.all([
      consume({ ref: REF_A, projectId: "proj-1" }),
      consume({ ref: REF_A, projectId: "proj-1" }),
    ]);
    const results = [first, second];
    expect(results.filter((r) => r.ok)).toEqual([{ ok: true, value: "top-secret-alpha" }]);
    expect(results.filter((r) => !r.ok)).toMatchObject([{ ok: false, reason: "ref_unavailable" }]);
    expect(store.map.has(secretRefStorageKey(REF_A))).toBe(false);

    // Replay after consumption is rejected.
    expect(await consume({ ref: REF_A, projectId: "proj-1" })).toMatchObject({ ok: false, reason: "ref_unavailable" });
  });

  it("enforces 24h TTL, rejects malformed refs, and fails closed when deletion throws or returns false", async () => {
    let now = NOW;
    const store = memorySecretStorage();
    const consume = makeSecretRefConsumer(store.storage, () => now);

    // Malformed refs never touch storage.
    for (const bad of ["secret-ref:short", "secret-ref:0123456789ABCDEF0123456789ABCDEF", "plain", "../secret"]) {
      expect(await consume({ ref: bad, projectId: "proj-1" })).toMatchObject({ ok: false, reason: "invalid_ref" });
    }

    // Expired ref (>24h) fails with ref_expired and removes the stale key.
    store.putRef(REF_A, "proj-1", "expired-secret", NOW);
    now = NOW + SECRET_REF_TTL_MS + 1;
    expect(await consume({ ref: REF_A, projectId: "proj-1" })).toMatchObject({ ok: false, reason: "ref_expired" });
    expect(store.map.has(secretRefStorageKey(REF_A))).toBe(false);

    // Fail-closed when delete throws or reports false: secret value is never returned.
    const throwing = memorySecretStorage({ failDelete: "throw" });
    throwing.putRef(REF_B, "proj-1", "must-not-leak", NOW);
    const throwResult = await makeSecretRefConsumer(
      throwing.storage,
      () => NOW,
    )({
      ref: REF_B,
      projectId: "proj-1",
    });
    expect(throwResult).toMatchObject({ ok: false, reason: "consume_failed" });
    expect(JSON.stringify(throwResult)).not.toContain("must-not-leak");

    const raced = memorySecretStorage({ failDelete: "false" });
    raced.putRef(REF_C, "proj-1", "must-not-leak-2", NOW);
    const raceResult = await makeSecretRefConsumer(
      raced.storage,
      () => NOW,
    )({
      ref: REF_C,
      projectId: "proj-1",
    });
    expect(raceResult).toMatchObject({ ok: false, reason: "ref_unavailable" });
    expect(JSON.stringify(raceResult)).not.toContain("must-not-leak-2");
  });

  it("threadProjectIdFrom resolves active threads and fails closed for deleted or unknown threads", () => {
    const sql = nodeSqlStorage();
    sql.exec(
      "CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT, deleted_at TEXT)",
    );
    sql.exec("INSERT INTO orchestration_v2_projection_threads VALUES ('t-live', 'proj-1', NULL)");
    sql.exec("INSERT INTO orchestration_v2_projection_threads VALUES ('t-del', 'proj-1', '2026-12-22T00:00:00Z')");
    const resolve = threadProjectIdFrom(sql);
    expect(resolve("t-live")).toBe("proj-1");
    expect(resolve("t-del")).toBeUndefined();
    expect(resolve("t-unknown")).toBeUndefined();
  });

  it("coordinates live SecretRequests.consume and Settings MCP consumption so racing consumers yield at most one success", async () => {
    const map = new Map<string, Uint8Array>();
    const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 10));
    const storage = {
      get: async <T = unknown>(key: string) => {
        await tick();
        return map.get(key) as T | undefined;
      },
      put: async (key: string, value: Uint8Array) => {
        await tick();
        map.set(key, value);
      },
      delete: async (key: string) => {
        await tick();
        return map.delete(key);
      },
    };
    const deps = Layer.mergeAll(
      NodeCrypto.layer,
      NodeServices.layer,
      Layer.mock(SecretResolver.SecretResolver)({}),
      SecretStore.layer(storage as never).pipe(Layer.provide(NodeCrypto.layer)),
      Layer.mock(ThreadManagementService.ThreadManagementService)({}),
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const service = yield* SecretRequests.SecretRequests;
        const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
        map.set(secretRefStorageKey(REF_A), encodeRefPayload("proj-1", "shared-one-use-secret", now));

        const liveConsume: RuntimeSecretRefConsume = (input) =>
          Effect.runPromise(
            service.consume({ ref: SecretRef.make(input.ref), projectId: ProjectId.make(input.projectId) }).pipe(
              Effect.match({
                onSuccess: (value): SecretRefConsumeResult => ({ ok: true, value }),
                onFailure: (error): SecretRefConsumeResult => ({
                  ok: false,
                  reason:
                    error.reason === "invalid_ref" ||
                    error.reason === "ref_unavailable" ||
                    error.reason === "ref_expired" ||
                    error.reason === "consume_failed" ||
                    error.reason === "read_failed"
                      ? error.reason
                      : "consume_failed",
                  error: error.message,
                }),
              }),
            ),
          );
        const settingsConsumer = makeCoordinatedSecretRefConsumer({
          storage,
          liveConsume: async () => liveConsume,
        });

        // Race t3's own `SecretRequests.consume` (as `t3_mcp_server_update`) against Settings MCP's consumer.
        const [fromT3, fromSettings] = yield* Effect.promise(() =>
          Promise.all([
            liveConsume({ ref: REF_A, projectId: "proj-1" }),
            settingsConsumer({ ref: REF_A, projectId: "proj-1" }),
          ]),
        );
        const outcomes = [fromT3, fromSettings];
        expect(outcomes.filter((o) => o.ok)).toEqual([{ ok: true, value: "shared-one-use-secret" }]);
        expect(outcomes.filter((o) => !o.ok)).toMatchObject([{ ok: false, reason: "ref_unavailable" }]);
        expect(map.has(secretRefStorageKey(REF_A))).toBe(false);
      }).pipe(Effect.provide(SecretRequests.layer.pipe(Layer.provide(deps))), Effect.scoped),
    );
  });
});

describe("change_environment with { secretRef, prefix? } and strict redaction", () => {
  it("resolves secretRef with and without prefix, seals before open-change storage, applies on resume without re-consuming, and never leaks plaintext", async () => {
    const store = memorySecretStorage();
    const secretRaw = "live_token_no_prefix_991";
    const secretBearer = "live_bearer_secret_442";
    store.putRef(REF_A, "proj-1", secretRaw, NOW);
    store.putRef(REF_B, "proj-1", secretBearer, NOW);

    const f: SettingsFixture = (fixture = settingsFixture({
      consumeSecretRef: makeSecretRefConsumer(store.storage, () => fixture?.now() ?? NOW),
      threadProjectId: (thread) => (thread === "thread-p1" ? "proj-1" : thread === "thread-p2" ? "proj-2" : undefined),
    }));
    const agent = f.durable("thread-p1", "full-access", "default");
    const endpoint = endpointOf(f);

    const asked = await bodyOf(
      await endpoint(
        modern("tools/call", {
          name: "change_environment",
          arguments: {
            expectedRevision: 0,
            settings: {
              variables: [
                { name: "PLAIN_VAR", value: "visible", secret: false },
                { name: "RAW_SECRET", value: { secretRef: REF_A }, secret: true },
                { name: "AUTH_HEADER", value: { secretRef: REF_B, prefix: "Bearer " }, secret: true },
              ],
            },
          },
        }),
        { kind: "agent", thread: agent.thread!, agent: agent.agent! },
      ),
    );
    const pauseResult = asked.result as {
      isError: boolean;
      structuredContent: { status: string; requestId: string };
    };
    expect(pauseResult.isError).toBe(false);
    expect(pauseResult.structuredContent.status).toBe("approval-required");

    // Both one-use refs were consumed atomically during ask.
    expect(store.map.size).toBe(0);

    // Neither secret appears in response, Open change record, rendered Change page, or logs.
    const record = f.deps.changes.get(pauseResult.structuredContent.requestId)!;
    const changePageHtml = renderChangePage(record, {
      csrf: "csrf-tok",
      now: f.now(),
      environment: f.store.loadEnvironment(),
    });
    for (const secret of [secretRaw, secretBearer]) {
      expect(JSON.stringify(asked)).not.toContain(secret);
      expect(JSON.stringify(record)).not.toContain(secret);
      expect(changePageHtml).not.toContain(secret);
      expect(JSON.stringify(f.logs)).not.toContain(secret);
    }

    // Approve via resume: applies the already-sealed values without trying to re-consume the refs.
    const resumed = await f.resume(agent, pauseResult.structuredContent.requestId, { action: "accept" });
    expect(structured(resumed)).toMatchObject({ status: "applied", revision: 1 });

    // Stored variables open to the exact expected values (including prefix concatenation).
    const opened = await openVariables(f.store.loadEnvironment(), valueSealer(CREDENTIALS_KEY));
    expect(opened.unreadable).toEqual([]);
    expect(opened.variables).toEqual([
      { name: "PLAIN_VAR", value: "visible", secret: false },
      { name: "RAW_SECRET", value: secretRaw, secret: true },
      { name: "AUTH_HEADER", value: `Bearer ${secretBearer}`, secret: true },
    ]);

    // Reads and audit log never contain plaintext secrets.
    const settingsRead = await f.call(agent, "get_settings", { entity: "environment" });
    const auditRead = await f.call(agent, "read_audit");
    for (const secret of [secretRaw, secretBearer]) {
      expect(textOf(settingsRead)).not.toContain(secret);
      expect(textOf(auditRead)).not.toContain(secret);
      expect(JSON.stringify(f.kv.entries())).not.toContain(secret);
    }
  });

  it("validates before consuming so non-secret fields, malformed refs, stale revisions, plan mode, and cross-project attempts do not burn refs", async () => {
    const store = memorySecretStorage();
    store.putRef(REF_A, "proj-1", "preserved-secret-123", NOW);

    const f: SettingsFixture = (fixture = settingsFixture({
      consumeSecretRef: makeSecretRefConsumer(store.storage, () => fixture?.now() ?? NOW),
      threadProjectId: (thread) => (thread === "thread-p1" ? "proj-1" : thread === "thread-p2" ? "proj-2" : undefined),
    }));
    const agentP1 = f.durable("thread-p1", "full-access", "default");
    const agentP2 = f.durable("thread-p2", "full-access", "default");
    const agentUnknown = f.durable("thread-unknown", "full-access", "default");
    const agentPlan = f.durable("thread-plan", "full-access", "plan");

    // 1. Non-secret variable rejects { secretRef } without consuming.
    expect(
      structured(
        await f.call(agentP1, "change_environment", {
          expectedRevision: 0,
          settings: { variables: [{ name: "PUBLIC_VAR", value: { secretRef: REF_A }, secret: false }] },
        }),
      ),
    ).toMatchObject({ status: "refused" });
    expect(store.map.has(secretRefStorageKey(REF_A))).toBe(true);

    // 2. Malformed secretRef rejected cleanly.
    expect(
      structured(
        await f.call(agentP1, "change_environment", {
          expectedRevision: 0,
          settings: { variables: [{ name: "TOK", value: { secretRef: "secret-ref:bad", prefix: "x" }, secret: true }] },
        }),
      ),
    ).toMatchObject({ status: "refused" });

    // 3. Stale expectedRevision returns moved without burning REF_A.
    expect(
      structured(
        await f.call(agentP1, "change_environment", {
          expectedRevision: 99,
          settings: { variables: [{ name: "TOK", value: { secretRef: REF_A }, secret: true }] },
        }),
      ),
    ).toMatchObject({ status: "moved", revision: 0 });
    expect(store.map.has(secretRefStorageKey(REF_A))).toBe(true);

    // 4. Plan mode refuses without burning REF_A.
    expect(
      structured(
        await f.call(agentPlan, "change_environment", {
          expectedRevision: 0,
          settings: { variables: [{ name: "TOK", value: { secretRef: REF_A }, secret: true }] },
        }),
      ),
    ).toMatchObject({ status: "refused" });
    expect(store.map.has(secretRefStorageKey(REF_A))).toBe(true);

    // 5. Unknown thread project fails closed without burning REF_A.
    expect(
      structured(
        await f.call(agentUnknown, "change_environment", {
          expectedRevision: 0,
          settings: { variables: [{ name: "TOK", value: { secretRef: REF_A }, secret: true }] },
        }),
      ),
    ).toMatchObject({ status: "refused" });
    expect(store.map.has(secretRefStorageKey(REF_A))).toBe(true);

    // 6. Cross-project thread cannot steal or burn proj-1's REF_A.
    expect(
      structured(
        await f.call(agentP2, "change_environment", {
          expectedRevision: 0,
          settings: { variables: [{ name: "TOK", value: { secretRef: REF_A }, secret: true }] },
        }),
      ),
    ).toMatchObject({ status: "refused" });
    expect(store.map.has(secretRefStorageKey(REF_A))).toBe(true);

    // 7. Legitimate proj-1 thread still succeeds with the unburned ref.
    const ok = await f.call(agentP1, "change_environment", {
      expectedRevision: 0,
      settings: { variables: [{ name: "TOK", value: { secretRef: REF_A }, secret: true }] },
    });
    expect(structured(ok)).toMatchObject({ status: "paused" });
    expect(store.map.has(secretRefStorageKey(REF_A))).toBe(false);

    // 8. Replaying the already-consumed ref is rejected.
    expect(
      structured(
        await f.call(agentP1, "change_environment", {
          expectedRevision: 0,
          settings: { variables: [{ name: "TOK2", value: { secretRef: REF_A }, secret: true }] },
        }),
      ),
    ).toMatchObject({ status: "refused" });
  });

  it("preserves direct string fallback for native / external Owner clients", async () => {
    const f = (fixture = settingsFixture());
    const endpoint = endpointOf(f);
    const directSecret = "direct-owner-secret-777";

    const opened = await bodyOf(
      await endpoint(
        modern(
          "tools/call",
          {
            name: "change_environment",
            arguments: {
              expectedRevision: 0,
              settings: { variables: [{ name: "OWNER_SECRET", value: directSecret, secret: true }] },
            },
          },
          { query: "?elicitation_mode=native" },
        ),
        OWNER,
      ),
    );
    const requestState = (opened.result as { requestState: string }).requestState;
    expect(JSON.stringify(opened)).not.toContain(directSecret);

    const accepted = await bodyOf(
      await endpoint(
        modern(
          "tools/call",
          {
            name: "change_environment",
            arguments: {
              expectedRevision: 0,
              settings: { variables: [{ name: "OWNER_SECRET", value: directSecret, secret: true }] },
            },
            requestState,
            inputResponses: { change: { action: "accept" } },
          },
          { query: "?elicitation_mode=native" },
        ),
        OWNER,
      ),
    );
    expect(accepted.result).toMatchObject({ isError: false, structuredContent: { status: "applied", revision: 1 } });
    const openedVars = await openVariables(f.store.loadEnvironment(), valueSealer(CREDENTIALS_KEY));
    expect(openedVars.variables).toEqual([{ name: "OWNER_SECRET", value: directSecret, secret: true }]);
  });
});

describe("change_extension with secret settings, { secretRef, prefix? }, direct fallback, and redaction", () => {
  it("resolves secretRef with prefix on a secret extension setting, seals and redacts everywhere, rejects on non-secret settings, and keeps direct string fallback", async () => {
    const store = memorySecretStorage();
    const extSecret = "ext_key_live_8842";
    store.putRef(REF_A, "proj-1", extSecret, NOW);
    store.putRef(REF_B, "proj-1", "unused-ref-for-nonsecret", NOW);

    const f: SettingsFixture = (fixture = settingsFixture({
      extensions: TEST_EXTENSIONS,
      consumeSecretRef: makeSecretRefConsumer(store.storage, () => fixture?.now() ?? NOW),
      threadProjectId: (thread) => (thread === "thread-ext" ? "proj-1" : undefined),
    }));
    const agent = f.durable("thread-ext", "full-access", "default");
    const endpoint = endpointOf(f);

    // Non-secret extension field rejects { secretRef } without burning REF_B.
    expect(
      structured(
        await f.call(agent, "change_extension", {
          expectedRevision: 0,
          extension: "vault-ext",
          settings: { endpoint: { secretRef: REF_B } },
        }),
      ),
    ).toMatchObject({ status: "refused" });
    expect(store.map.has(secretRefStorageKey(REF_B))).toBe(true);

    // Secret extension setting accepts { secretRef, prefix } in model mode -> Pause -> resume applies without re-consuming.
    const paused = await bodyOf(
      await endpoint(
        modern("tools/call", {
          name: "change_extension",
          arguments: {
            expectedRevision: 0,
            extension: "vault-ext",
            enabled: true,
            settings: { apiKey: { secretRef: REF_A, prefix: "sk-" }, endpoint: "prod" },
          },
        }),
        { kind: "agent", thread: agent.thread!, agent: agent.agent! },
      ),
    );
    const requestId = (paused.result as { structuredContent: { requestId: string } }).structuredContent.requestId;
    expect(store.map.has(secretRefStorageKey(REF_A))).toBe(false);

    const record = f.deps.changes.get(requestId)!;
    const changePageHtml = renderChangePage(record, {
      csrf: "csrf-tok",
      now: f.now(),
      harness: f.store.load(),
    });
    expect(JSON.stringify(paused)).not.toContain(extSecret);
    expect(JSON.stringify(record)).not.toContain(extSecret);
    expect(changePageHtml).not.toContain(extSecret);
    expect(changePageHtml).toContain("secret, set");

    const applied = await f.resume(agent, requestId, { action: "accept" });
    expect(structured(applied)).toMatchObject({ status: "applied", revision: 1 });

    // Opens to the prefixed secret, while get_settings and read_audit never leak plaintext or ciphertext.
    expect(await openExtensionSecret("vault-ext", "apiKey", f.store.load(), valueSealer(CREDENTIALS_KEY))).toBe(
      `sk-${extSecret}`,
    );
    const settingsRead = await f.call(agent, "get_settings", { entity: "harness" });
    const auditRead = await f.call(agent, "read_audit");
    expect(textOf(settingsRead)).not.toContain(extSecret);
    expect(textOf(auditRead)).not.toContain(extSecret);
    expect(JSON.stringify(f.kv.entries())).not.toContain(extSecret);
    expect(JSON.stringify(f.logs)).not.toContain(extSecret);

    // Direct string fallback for an Owner client updates the secret extension setting cleanly.
    const directExtSecret = "direct_ext_secret_551";
    const ownerPaused = await bodyOf(
      await endpoint(
        modern("tools/call", {
          name: "change_extension",
          arguments: {
            expectedRevision: 1,
            extension: "vault-ext",
            settings: { apiKey: directExtSecret },
          },
        }),
        OWNER,
      ),
    );
    const ownerReqId = (ownerPaused.result as { structuredContent: { requestId: string } }).structuredContent.requestId;
    expect(JSON.stringify(ownerPaused)).not.toContain(directExtSecret);
    const ownerApplied = await bodyOf(
      await endpoint(
        modern("tools/call", {
          name: "resume",
          arguments: { requestId: ownerReqId, response: { action: "accept" } },
        }),
        OWNER,
      ),
    );
    expect(ownerApplied.result).toMatchObject({
      isError: false,
      structuredContent: { status: "applied", revision: 2 },
    });
    expect(await openExtensionSecret("vault-ext", "apiKey", f.store.load(), valueSealer(CREDENTIALS_KEY))).toBe(
      directExtSecret,
    );

    // GET /api/settings redacts sealed extension blobs (never returns raw `iv`/`data` ciphertext or plaintext).
    const panelRes = await handleHarness(new Request(`https://${HOST}/_t3flare/settings/api/settings`), f.panel());
    expect(panelRes.status).toBe(200);
    const panelJson = (await panelRes.json()) as {
      stored: { global: { extensions?: Record<string, { settings?: Record<string, unknown> }> } };
    };
    const panelRaw = JSON.stringify(panelJson);
    expect(panelRaw).not.toContain(directExtSecret);
    expect(panelJson.stored.global.extensions?.["vault-ext"]?.settings?.apiKey).toEqual({
      secret: true,
      valueRedacted: true,
      fingerprint: expect.stringMatching(/^[0-9a-f]{8}$/),
    });
  });
});
