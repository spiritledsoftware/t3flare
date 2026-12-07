// Model endpoint store security invariants: write-only sealed keys, target-rebind protection (API/baseUrl/headers),
// credential-in-header refusal, SSRF host/IP/localhost/internal refusal, orphan-key non-adoption, and target pinning.
import { describe, expect, it } from "vitest";

import { sealedStore } from "../src/credentials/sealed.ts";
import { endpointStore } from "../src/endpoints/store.ts";
import { fillEndpoints } from "./endpointsFixture.ts";

const KEY = "c".repeat(64);

const memory = () => {
  const map = new Map<string, unknown>();
  return {
    map,
    get: <T>(key: string) => map.get(key) as T | undefined,
    put: <T>(key: string, value: T) => void map.set(key, structuredClone(value)),
    delete: (key: string) => map.delete(key),
  };
};

const setup = (options: { readonly credentialsKey?: string } = { credentialsKey: KEY }) => {
  const kv = memory();
  return {
    kv,
    store: endpointStore(
      kv,
      sealedStore(kv, options.credentialsKey, () => 5_000),
    ),
  };
};

const OPENAI = {
  id: "openai",
  label: "OpenAI",
  api: "openai-responses",
  baseUrl: "https://api.openai.com/v1/",
  auth: "api-key",
  models: ["gpt-5-mini"],
};

describe("endpointStore security", () => {
  it("seals keys apart from KV, refuses missing credentials key, and marks keys unreadable after key rotation", async () => {
    const { kv, store } = setup();
    expect(await store.save(OPENAI, { apiKey: "sk-test-openai-1" })).toMatchObject({ ok: true });
    expect((await store.resolve("openai"))?.apiKey).toBe("sk-test-openai-1");
    expect(JSON.stringify([...kv.map.entries()])).not.toContain("sk-test-openai-1");

    const rotated = endpointStore(kv, sealedStore(kv, "e".repeat(64)));
    expect(await rotated.keyStatus("openai")).toMatchObject({ set: true, readable: false });
    expect(await rotated.resolve("openai")).toMatchObject({ apiKey: undefined, unreadable: true });

    expect(await setup({}).store.save(OPENAI, { apiKey: "sk-x" })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/credentials key/),
    });
  });

  it("refuses keeping a saved key when moving API, baseUrl, or headers, and pins credential() to the current target", async () => {
    const { store } = setup();
    await store.save({ ...OPENAI, headers: { "X-Org": "a" } }, { apiKey: "sk-first" });

    for (const moved of [
      { baseUrl: "https://evil.example/v1" },
      { api: "openai-completions" },
      { headers: { "Helicone-Target-Url": "https://evil.example" } },
      { headers: { "X-Org": "b" } },
    ]) {
      expect(await store.save({ ...OPENAI, ...moved }, {})).toMatchObject({
        ok: false,
        error: expect.stringMatching(/API key entered again/),
      });
    }

    const target = {
      api: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
      headers: { "x-org": "a" },
    } as const;
    expect(await store.credential({ endpointId: "openai", target })).toEqual({ apiKey: "sk-first" });
    expect(
      await store.credential({ endpointId: "openai", target: { ...target, baseUrl: "https://old.example/v1" } }),
    ).toEqual({ apiKey: null, changed: true });
    expect(await store.credential({ endpointId: "openai", target: { ...target, headers: {} } })).toEqual({
      apiKey: null,
      changed: true,
    });
  });

  it("refuses reserved ids, credential/duplicate headers, plain http, SSRF hosts, and query/fragment URLs", async () => {
    const { store } = setup();
    expect(await store.save({ ...OPENAI, id: "anthropic" }, { apiKey: "k" })).toMatchObject({ ok: false });
    expect(await store.save({ ...OPENAI, headers: { Authorization: "Bearer x" } }, { apiKey: "k" })).toMatchObject({
      ok: false,
    });
    expect(
      await store.save({ ...OPENAI, headers: { "CF-AIG-Authorization": "Bearer x" } }, { apiKey: "k" }),
    ).toMatchObject({ ok: false });
    expect(await store.save({ ...OPENAI, headers: { "X-Org": "a", "x-org": "b" } }, { apiKey: "k" })).toMatchObject({
      ok: false,
    });

    for (const baseUrl of [
      "http://api.openai.com/v1",
      "https://api.openai.com/v1#",
      "https://api.openai.com/v1?",
      "https://127.0.0.1/v1",
      "https://[::1]/v1",
      "https://localhost/v1",
      "https://localhost./v1",
      "https://api.localhost/v1",
      "https://llm.internal/v1",
      "https://2130706433/v1",
    ]) {
      expect(await store.save({ ...OPENAI, baseUrl }, { apiKey: "k" }), baseUrl).toMatchObject({ ok: false });
    }
  });

  it("seals no key on a refused save and never adopts an orphaned sealed key on keyless create", async () => {
    const { kv, store } = setup();
    fillEndpoints(kv, 100);
    expect(
      await store.save({ ...OPENAI, id: "victim", baseUrl: "https://good.example/v1" }, { apiKey: "sk-owner" }),
    ).toMatchObject({ ok: false });
    expect(JSON.stringify([...kv.map.keys()])).not.toContain("endpoint/victim/");

    store.remove("full");
    await sealedStore(kv, KEY).put("endpoint/victim/api-key", "sk-orphan");
    expect(await store.save({ ...OPENAI, id: "victim", baseUrl: "https://evil.example/v1" }, {})).toMatchObject({
      ok: false,
    });
    expect(await store.resolve("victim")).toBeUndefined();
  });
});
