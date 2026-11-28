// Provider-instance API-key Model relay target for Antigravity (SPI-1462; ADR-0051 §4):
// deterministic non-colliding `ag-<hash>` target ids, strict Vertex `gcpLocation` validation against SSRF/host
// injection, Gemini & Vertex AI routing, ADR-0024 refusal when `agent-platform` lacks an API key, ToS refusal of
// OAuth modes, secret-store resolution matching stock t3's `settingsSecrets.ts`, and admin leak-check coverage.
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerSettings,
} from "@t3tools/contracts";
import { ENDPOINT_ID, type ModelEndpoints, validateEndpoint } from "@t3flare/models/endpoints";
import {
  ANTIGRAVITY_ADC_REFUSED_MESSAGE,
  ANTIGRAVITY_GEMINI_BASE_URL,
  ANTIGRAVITY_RELAY_TARGET_ID,
  antigravityRelayTargetId,
  antigravityRelayTargetOf,
  isAntigravityRelayTargetId,
  isRelayTargetId,
  vertexBaseUrlFor,
} from "@t3flare/models/relay";
import { mapSettingsSecrets, SECRET_REDACTED } from "t3/src/settingsSecrets.ts";
import { describe, expect, it } from "vitest";

import {
  antigravityApiKeySecretName,
  antigravityRelayTargetIds,
  resolveAntigravityRelayTarget,
} from "../src/endpoints/antigravityRelay.ts";
import { endpointLeakCredentials, signInLeakPatterns } from "../src/endpoints/leak.ts";

const GEMINI_KEY = "AIzaSyTestGeminiKey0123456789abcdefXYZ";
const VERTEX_KEY = "AQ.Ab8RN6TestVertexExpressKey0123456789";

describe("Antigravity provider-instance relay target ids (SPI-1462)", () => {
  it("derives deterministic ag-<32hex> ids that can never collide with user-chosen Model endpoint ids", async () => {
    const a1 = await antigravityRelayTargetId("antigravity");
    const a2 = await antigravityRelayTargetId("antigravity");
    const b = await antigravityRelayTargetId("antigravity-work");
    const upper = await antigravityRelayTargetId("Antigravity");

    expect(a1).toBe(a2);
    expect(a1).not.toBe(b);
    expect(a1).not.toBe(upper);
    expect(ANTIGRAVITY_RELAY_TARGET_ID.test(a1)).toBe(true);
    expect(isAntigravityRelayTargetId(a1)).toBe(true);
    expect(isRelayTargetId(a1)).toBe(true);
    expect(isRelayTargetId("openai")).toBe(true);

    // Strictly disjoint from ENDPOINT_ID (length 35 > max 32) and rejected by validateEndpoint.
    expect(ENDPOINT_ID.test(a1)).toBe(false);
    expect(
      validateEndpoint({
        id: a1,
        label: "Collision",
        api: "google-generative-ai",
        baseUrl: ANTIGRAVITY_GEMINI_BASE_URL,
        auth: "api-key",
        models: [],
      }),
    ).toMatchObject({ ok: false });

    // Non-matching strings are rejected.
    for (const bad of [
      "",
      "ag-",
      "ag-1234",
      `ag-${"G".repeat(32)}`,
      `ag-${"a".repeat(31)}`,
      `ag-${"a".repeat(33)}`,
      "openai",
    ]) {
      expect(isAntigravityRelayTargetId(bad), bad).toBe(false);
    }
  });
});

describe("Vertex AI base URL and gcpLocation SSRF validation (SPI-1462)", () => {
  it("resolves omitted or global locations to the global Vertex AI host, and valid regions to regional hosts", () => {
    expect(vertexBaseUrlFor(undefined)).toEqual({ ok: true, baseUrl: "https://aiplatform.googleapis.com" });
    expect(vertexBaseUrlFor("")).toEqual({ ok: true, baseUrl: "https://aiplatform.googleapis.com" });
    expect(vertexBaseUrlFor("   ")).toEqual({ ok: true, baseUrl: "https://aiplatform.googleapis.com" });
    expect(vertexBaseUrlFor("global")).toEqual({ ok: true, baseUrl: "https://aiplatform.googleapis.com" });
    expect(vertexBaseUrlFor("GLOBAL")).toEqual({ ok: true, baseUrl: "https://aiplatform.googleapis.com" });
    expect(vertexBaseUrlFor("us-central1")).toEqual({
      ok: true,
      baseUrl: "https://us-central1-aiplatform.googleapis.com",
    });
    expect(vertexBaseUrlFor("europe-west4")).toEqual({
      ok: true,
      baseUrl: "https://europe-west4-aiplatform.googleapis.com",
    });
    expect(vertexBaseUrlFor("northamerica-northeast1")).toEqual({
      ok: true,
      baseUrl: "https://northamerica-northeast1-aiplatform.googleapis.com",
    });
    expect(vertexBaseUrlFor("us")).toEqual({ ok: true, baseUrl: "https://us-aiplatform.googleapis.com" });
    expect(vertexBaseUrlFor("eu")).toEqual({ ok: true, baseUrl: "https://eu-aiplatform.googleapis.com" });
  });

  it("rejects SSRF, host injection, traversal, and malformed gcpLocation values", () => {
    for (const malicious of [
      "evil.example#",
      "evil.example?",
      "evil.example/",
      "evil.example@",
      "us-central1.evil.example",
      "us-central1:8080",
      "localhost",
      "127.0.0.1",
      "-us-central1",
      "us-central1-",
      "us--central1",
      "us-central1\r\nHost: evil.example",
      "us-central1%2e",
      "../global",
      "not-a-real-region-at-all",
    ]) {
      const result = vertexBaseUrlFor(malicious);
      expect(result.ok, malicious).toBe(false);
    }
  });
});

describe("antigravityRelayTargetOf (SPI-1462)", () => {
  const id = `ag-${"a".repeat(32)}`;

  it("routes gemini-api-key to generativelanguage.googleapis.com without /v1beta and injects x-goog-api-key", () => {
    const target = antigravityRelayTargetOf(
      {
        instanceId: "antigravity",
        enabled: true,
        authMethod: "gemini-api-key",
        apiKey: GEMINI_KEY,
        gcpProject: "",
        gcpLocation: "",
      },
      id,
    );
    expect(target).toEqual({
      ok: true,
      api: "google-generative-ai",
      auth: "api-key",
      baseUrl: "https://generativelanguage.googleapis.com",
      headers: { "x-goog-api-key": GEMINI_KEY },
      key: GEMINI_KEY,
    });
    expect(target.ok && target.baseUrl.endsWith("/v1beta")).toBe(false);
  });

  it("routes agent-platform to global or regional Vertex AI and injects x-goog-api-key", () => {
    expect(
      antigravityRelayTargetOf(
        {
          instanceId: "antigravity",
          enabled: true,
          authMethod: "agent-platform",
          apiKey: VERTEX_KEY,
          gcpProject: "",
          gcpLocation: "",
        },
        id,
      ),
    ).toEqual({
      ok: true,
      api: "google-generative-ai",
      auth: "api-key",
      baseUrl: "https://aiplatform.googleapis.com",
      headers: { "x-goog-api-key": VERTEX_KEY },
      key: VERTEX_KEY,
    });
    expect(
      antigravityRelayTargetOf(
        {
          instanceId: "antigravity",
          enabled: true,
          authMethod: "agent-platform",
          apiKey: VERTEX_KEY,
          gcpProject: "my-proj",
          gcpLocation: "us-central1",
        },
        id,
      ),
    ).toEqual({
      ok: true,
      api: "google-generative-ai",
      auth: "api-key",
      baseUrl: "https://us-central1-aiplatform.googleapis.com",
      headers: { "x-goog-api-key": VERTEX_KEY },
      key: VERTEX_KEY,
    });
  });

  it("refuses agent-platform without an API key (GCP project/location only) with a clear ADR-0024 message", () => {
    const refused = antigravityRelayTargetOf(
      {
        instanceId: "antigravity",
        enabled: true,
        authMethod: "agent-platform",
        apiKey: undefined,
        gcpProject: "my-gcp-project",
        gcpLocation: "us-central1",
      },
      id,
    );
    expect(refused).toEqual({
      ok: false,
      status: 403,
      message: ANTIGRAVITY_ADC_REFUSED_MESSAGE,
    });
    expect(refused.ok === false && refused.message).toMatch(/Application Default Credentials/i);
    expect(refused.ok === false && refused.message).toMatch(/gcloud/i);
    expect(refused.ok === false && refused.message).toMatch(/API key/i);
    expect(refused.ok === false && refused.message).toMatch(/ADR-0024/);
  });

  it("refuses oauth-personal and oauth-business (Google ToS / ADR-0051)", () => {
    for (const authMethod of ["oauth-personal", "oauth-business"] as const) {
      const refused = antigravityRelayTargetOf(
        {
          instanceId: "antigravity",
          enabled: true,
          authMethod,
          apiKey: GEMINI_KEY,
          gcpProject: "p",
          gcpLocation: "us-central1",
        },
        id,
      );
      expect(refused).toMatchObject({ ok: false, status: 403 });
      expect(refused.ok === false && refused.message).toContain("ADR-0051");
      expect(JSON.stringify(refused)).not.toContain(GEMINI_KEY);
    }
  });

  it("refuses missing, disabled, unreadable, secret-reference, whitespace-key, and invalid-location configs", () => {
    expect(antigravityRelayTargetOf(undefined, id)).toMatchObject({ ok: false, status: 404 });
    expect(
      antigravityRelayTargetOf(
        {
          instanceId: "antigravity",
          enabled: false,
          authMethod: "gemini-api-key",
          apiKey: GEMINI_KEY,
          gcpProject: "",
          gcpLocation: "",
        },
        id,
      ),
    ).toMatchObject({ ok: false, status: 403 });
    expect(
      antigravityRelayTargetOf(
        {
          instanceId: "antigravity",
          enabled: true,
          authMethod: "gemini-api-key",
          apiKey: undefined,
          unreadable: true,
          gcpProject: "",
          gcpLocation: "",
        },
        id,
      ),
    ).toMatchObject({ ok: false, status: 503 });
    expect(
      antigravityRelayTargetOf(
        {
          instanceId: "antigravity",
          enabled: true,
          authMethod: "agent-platform",
          apiKey: undefined,
          secretReference: true,
          gcpProject: "",
          gcpLocation: "",
        },
        id,
      ),
    ).toMatchObject({ ok: false, status: 403 });
    expect(
      antigravityRelayTargetOf(
        {
          instanceId: "antigravity",
          enabled: true,
          authMethod: "gemini-api-key",
          apiKey: "key with spaces",
          gcpProject: "",
          gcpLocation: "",
        },
        id,
      ),
    ).toMatchObject({ ok: false, status: 400 });
    expect(
      antigravityRelayTargetOf(
        {
          instanceId: "antigravity",
          enabled: true,
          authMethod: "agent-platform",
          apiKey: VERTEX_KEY,
          gcpProject: "",
          gcpLocation: "evil.example#",
        },
        id,
      ),
    ).toMatchObject({ ok: false, status: 400 });
  });
});

describe("Environment Antigravity provider secret resolution (SPI-1462)", () => {
  it("uses the exact secret name stock t3's settingsSecrets.ts writes to ServerSecretStore", () => {
    for (const instanceId of ["antigravity", "antigravity-work", "Antigravity_Prod2"]) {
      const seen: Array<string> = [];
      const settings: ServerSettings = {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: {
          [ProviderInstanceId.make(instanceId)]: {
            driver: ProviderDriverKind.make("antigravity"),
            displayName: "Antigravity",
            enabled: true,
            config: { authMethod: "gemini-api-key", apiKey: GEMINI_KEY },
          },
        },
      };
      mapSettingsSecrets(settings, (secret) => {
        if (secret.kind === "field" && secret.value === GEMINI_KEY) seen.push(secret.secretName);
        return { value: secret.value, redacted: false };
      });
      expect(seen).toEqual([antigravityApiKeySecretName(instanceId)]);
    }
    // Non-ASCII UTF-8 instance ids match Node Buffer base64url encoding too.
    expect(antigravityApiKeySecretName("ag-é漢")).toBe(
      `provider-config-${Buffer.from("ag-é漢", "utf8").toString("base64url")}-${Buffer.from("antigravity", "utf8").toString("base64url")}-${Buffer.from("apiKey", "utf8").toString("base64url")}`,
    );
  });

  it("resolves a redacted apiKey from ServerSecretStore without booting t3, for multiple Antigravity instances", async () => {
    const geminiId = await antigravityRelayTargetId("antigravity");
    const vertexId = await antigravityRelayTargetId("antigravity-vertex");
    const adcId = await antigravityRelayTargetId("antigravity-adc");
    const oauthId = await antigravityRelayTargetId("antigravity-oauth");
    const unknownId = await antigravityRelayTargetId("does-not-exist");

    const settingsJson = JSON.stringify({
      providerInstances: {
        antigravity: {
          driver: "antigravity",
          label: "Gemini Key",
          enabled: true,
          config: { authMethod: "gemini-api-key", apiKey: SECRET_REDACTED },
        },
        "antigravity-vertex": {
          driver: "antigravity",
          label: "Vertex Express",
          enabled: true,
          config: { authMethod: "agent-platform", apiKey: SECRET_REDACTED, gcpLocation: "europe-west4" },
        },
        "antigravity-adc": {
          driver: "antigravity",
          label: "Vertex ADC",
          enabled: true,
          config: { authMethod: "agent-platform", apiKey: "", gcpProject: "my-proj", gcpLocation: "us-central1" },
        },
        "antigravity-oauth": {
          driver: "antigravity",
          label: "Personal Google",
          enabled: true,
          config: { authMethod: "oauth-personal" },
        },
      },
    });
    const secrets = new Map<string, string>([
      [antigravityApiKeySecretName("antigravity"), GEMINI_KEY],
      [antigravityApiKeySecretName("antigravity-vertex"), VERTEX_KEY],
    ]);
    const deps = {
      readSettings: () => settingsJson,
      readSecret: async (name: string) => secrets.get(name),
    };

    expect(await resolveAntigravityRelayTarget(geminiId, deps)).toEqual({
      ok: true,
      api: "google-generative-ai",
      auth: "api-key",
      baseUrl: "https://generativelanguage.googleapis.com",
      headers: { "x-goog-api-key": GEMINI_KEY },
      key: GEMINI_KEY,
    });
    expect(await resolveAntigravityRelayTarget(vertexId, deps)).toEqual({
      ok: true,
      api: "google-generative-ai",
      auth: "api-key",
      baseUrl: "https://europe-west4-aiplatform.googleapis.com",
      headers: { "x-goog-api-key": VERTEX_KEY },
      key: VERTEX_KEY,
    });
    expect(await resolveAntigravityRelayTarget(adcId, deps)).toEqual({
      ok: false,
      status: 403,
      message: ANTIGRAVITY_ADC_REFUSED_MESSAGE,
    });
    expect(await resolveAntigravityRelayTarget(oauthId, deps)).toMatchObject({ ok: false, status: 403 });
    expect(await resolveAntigravityRelayTarget(unknownId, deps)).toMatchObject({ ok: false, status: 404 });

    // Leak check includes every Antigravity API-key instance's key.
    const ids = await antigravityRelayTargetIds(() => settingsJson);
    expect(ids).toEqual([geminiId, vertexId, adcId, oauthId]);
    const empty: ModelEndpoints = { revision: 0, endpoints: [] };
    const leak = await endpointLeakCredentials({
      endpoints: async () => empty,
      providerTargets: async () => ids,
      target: (targetId) => resolveAntigravityRelayTarget(targetId, deps),
      signIn: async () => signInLeakPatterns([]),
    });
    expect(leak.credentials).toEqual([
      { name: `endpoint:${geminiId}`, value: GEMINI_KEY },
      { name: `endpoint:${vertexId}`, value: VERTEX_KEY },
    ]);
  });

  it("refuses a redacted apiKey whose secret-store entry is missing as 503 unreadable", async () => {
    const id = await antigravityRelayTargetId("antigravity");
    const settingsJson = JSON.stringify({
      providerInstances: {
        antigravity: {
          driver: "antigravity",
          enabled: true,
          config: { authMethod: "gemini-api-key", apiKey: SECRET_REDACTED },
        },
      },
    });
    const result = await resolveAntigravityRelayTarget(id, {
      readSettings: () => settingsJson,
      readSecret: async () => undefined,
    });
    expect(result).toMatchObject({ ok: false, status: 503 });
    expect(result.ok === false && result.message).toMatch(/no longer be read/i);
  });
});
