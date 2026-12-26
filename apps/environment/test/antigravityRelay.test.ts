// Antigravity Model relay security invariants: non-colliding `ag-<hash>` target ids, Vertex `gcpLocation` SSRF
// validation, auth-mode refusals without key leaks, and stock t3 `settingsSecrets.ts` secret-name parity.
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { ENDPOINT_ID, validateEndpoint } from "@t3flare/models/endpoints";
import {
  ANTIGRAVITY_GEMINI_BASE_URL,
  antigravityRelayTargetId,
  antigravityRelayTargetOf,
  isAntigravityRelayTargetId,
  vertexBaseUrlFor,
} from "@t3flare/models/relay";
import { mapSettingsSecrets } from "t3/src/settingsSecrets.ts";
import { describe, expect, it } from "vitest";

import { antigravityApiKeySecretName } from "../src/endpoints/antigravityRelay.ts";

const GEMINI_KEY = "AIzaSyTestGeminiKey0123456789abcdefXYZ";
const VERTEX_KEY = "AQ.Ab8RN6TestVertexExpressKey0123456789";

describe("Antigravity relay security & upstream secret-name parity", () => {
  it("derives deterministic ag-<32hex> ids strictly disjoint from Owner-chosen Model endpoint ids", async () => {
    const a1 = await antigravityRelayTargetId("antigravity");
    const b = await antigravityRelayTargetId("antigravity-work");

    expect(a1).toBe(await antigravityRelayTargetId("antigravity"));
    expect(a1).not.toBe(b);
    expect(isAntigravityRelayTargetId(a1)).toBe(true);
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

    for (const bad of ["", "ag-", "ag-1234", `ag-${"G".repeat(32)}`, "openai"]) {
      expect(isAntigravityRelayTargetId(bad), bad).toBe(false);
    }
  });

  it("validates Vertex AI gcpLocation against SSRF, host injection, CRLF, and path traversal", () => {
    expect(vertexBaseUrlFor("us-central1")).toEqual({
      ok: true,
      baseUrl: "https://us-central1-aiplatform.googleapis.com",
    });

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
      "us-central1\r\nHost: evil.example",
      "us-central1%2e",
      "../global",
      "not-a-real-region-at-all",
    ]) {
      expect(vertexBaseUrlFor(malicious).ok, malicious).toBe(false);
    }
  });

  it("refuses non-gemini-api-key modes without leaking keys", () => {
    const id = `ag-${"a".repeat(32)}`;
    for (const authMethod of ["agent-platform", "oauth-personal", "oauth-business"] as const) {
      const refused = antigravityRelayTargetOf(
        { instanceId: "antigravity", enabled: true, authMethod, apiKey: VERTEX_KEY, gcpLocation: "us-central1" },
        id,
      );
      expect(refused).toMatchObject({ ok: false, status: 403 });
      expect(JSON.stringify(refused)).not.toContain(VERTEX_KEY);
    }
  });

  it("matches the exact secret name stock t3's settingsSecrets.ts writes to ServerSecretStore", () => {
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
  });
});
