// @effect-diagnostics globalTimers:off
// Security invariants for SessionEndpoints credential binding (SPI-1162): keys are bound to the endpoint's exact
// target so moving an endpoint to a new host never sends a new key to an old host or poisons the cache with an
// in-flight response for an old target.
import { createModels } from "@earendil-works/pi-ai";
import { type EndpointCredentialRequest, type ModelEndpoint, sameTarget } from "@t3flare/models/endpoints";
import { describe, expect, it } from "vitest";

import { ENDPOINT_KEY_TTL_MS, SessionEndpoints } from "../src/session/endpoints.ts";

const endpointAt = (baseUrl: string): ModelEndpoint => ({
  id: "gw",
  label: "GW",
  api: "anthropic-messages",
  baseUrl,
  auth: "api-key",
  headers: {},
  models: [
    {
      id: "claude-haiku-5-5",
      name: "h",
      reasoning: false,
      input: ["text"],
      contextWindow: 200_000,
      maxTokens: 1_000,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      known: true,
    },
  ],
});

describe("SessionEndpoints target-bound credential security", () => {
  it("never sends a key to a host the endpoint has left, even across failed refreshes or in-flight credential races", async () => {
    let environment = { revision: 1, endpoint: endpointAt("https://old-host.example"), key: "sk-K1-old" };
    let failRead = false;
    let clock = 0;
    let hold: Promise<void> | undefined;
    let asked = 0;
    const sent: Array<string> = [];
    const fetcher = (async (url: unknown, init?: RequestInit) => {
      sent.push(`${new URL(String(url)).host} <- ${new Headers(init?.headers).get("x-api-key")}`);
      return Response.json(
        { type: "error", error: { type: "invalid_request_error", message: "stub" } },
        { status: 400 },
      );
    }) as typeof fetch;
    const models = createModels();
    const map = new Map<string, unknown>();
    const endpoints = new SessionEndpoints({
      usage: { session: () => "s", record: () => undefined },
      limits: () => undefined,
      kv: { get: <T>(key: string) => map.get(key) as T | undefined, put: (key, value) => void map.set(key, value) },
      models,
      fetch: fetcher,
      now: () => clock,
      source: () => ({
        modelEndpoints: async () => {
          if (failRead) throw new Error("busy");
          return { revision: environment.revision, endpoints: [environment.endpoint] };
        },
        endpointCredential: async ({ target }: EndpointCredentialRequest) => {
          asked += 1;
          const answer = sameTarget(environment.endpoint, target)
            ? { apiKey: environment.key }
            : { apiKey: null, changed: true };
          if (hold !== undefined) await hold;
          return answer;
        },
      }),
    });

    await endpoints.take(50);
    // Start an in-flight credential fetch for old-host, move endpoint to new-host, install new-host, then release old answer.
    let release!: () => void;
    hold = new Promise((resolve) => (release = resolve));
    const inFlight = models.getAuth("gw").catch(() => undefined);
    while (asked === 0) await new Promise((resolve) => setTimeout(resolve, 1));
    environment = { revision: 2, endpoint: endpointAt("https://new-host.example"), key: "sk-K2-new" };
    await endpoints.take(50);
    release();
    hold = undefined;
    await inFlight;

    await models.completeSimple(models.getModel("gw", "claude-haiku-5-5")!, {
      messages: [{ role: "user", content: "hi", timestamp: 0 }],
    });
    expect(sent).toEqual(["new-host.example <- sk-K2-new"]);

    // Move endpoint again while endpoint refresh fails -> expired cache must refuse rather than send to stale host.
    environment = { revision: 3, endpoint: endpointAt("https://third-host.example"), key: "sk-K3" };
    failRead = true;
    await endpoints.take(50);
    clock += ENDPOINT_KEY_TTL_MS + 1;
    await expect(models.getAuth("gw")).rejects.toThrow(/changed or was removed/);
    expect(sent).toEqual(["new-host.example <- sk-K2-new"]);
  });
});
