// @effect-diagnostics nodeBuiltinImport:off globalFetch:off -- unit tests for CI canonical guard, pair CI refusal, and endpoint seeding.
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { assertCiRepositoryAllowed } from "./ci.ts";
import { buildEndpointDraft, buildSaveEndpointPayload, runEndpoint, selectEndpointModels } from "./endpoint.ts";
import { assertPairAllowedInEnv, buildPairRequestBody, runPair } from "./pair.ts";
import { createOnboardIO, parseGitHubRepoFromRemote } from "./shared.ts";

describe("ci.ts Canonical repository safety guard", () => {
  it("refuses spiritledsoftware/t3flare by default and allows it only with --allow-canonical", () => {
    expect(() => assertCiRepositoryAllowed("spiritledsoftware/t3flare")).toThrow(/Refusing to run CI setup/);
    expect(() => assertCiRepositoryAllowed("SpiritLedSoftware/T3Flare")).toThrow(/Refusing to run CI setup/);
    expect(assertCiRepositoryAllowed("spiritledsoftware/t3flare", true)).toBe("spiritledsoftware/t3flare");
    expect(assertCiRepositoryAllowed("octocat/t3flare")).toBe("octocat/t3flare");
  });

  it("parses owner/repo from HTTPS and SSH GitHub remotes", () => {
    expect(parseGitHubRepoFromRemote("https://github.com/octocat/t3flare.git")).toBe("octocat/t3flare");
    expect(parseGitHubRepoFromRemote("git@github.com:octocat/t3flare.git")).toBe("octocat/t3flare");
    expect(parseGitHubRepoFromRemote("ssh://git@github.com/octocat/t3flare")).toBe("octocat/t3flare");
  });
});

describe("pair.ts strict CI refusal and payload construction", () => {
  it("refuses minting pairing links whenever CI is set in env", async () => {
    expect(() => assertPairAllowedInEnv({ CI: "true" })).toThrow(/Refusing to mint a pairing link while CI is set/);
    expect(() => assertPairAllowedInEnv({ CI: "1" })).toThrow(/Refusing to mint a pairing link while CI is set/);
    expect(() => assertPairAllowedInEnv({ CI: "" })).not.toThrow();

    const io = createOnboardIO({ json: true, nonInteractive: true, stdout: () => {}, stderr: () => {} });
    await expect(runPair(io, { env: { CI: "true" } })).rejects.toThrow(/CI is set/);
  });

  it("builds default admin-scope body and --peer-link body cleanly", () => {
    expect(buildPairRequestBody({})).toEqual({});
    expect(buildPairRequestBody({ label: "MacBook" })).toEqual({ label: "MacBook" });
    expect(buildPairRequestBody({ peerLink: true, label: "Laptop" })).toEqual({
      label: "Laptop",
      purpose: "peer-link",
      access: "full-access",
    });
  });
});

describe("endpoint.ts presets, payload construction, and no dev.env sprawl", () => {
  it("builds valid preset drafts, rejects reserved IDs, and selects sensible default models", () => {
    const anthropic = buildEndpointDraft({ preset: "anthropic" });
    expect(anthropic).toMatchObject({
      id: "anthropic-api",
      api: "anthropic-messages",
      baseUrl: "https://api.anthropic.com",
      auth: "api-key",
    });

    const google = buildEndpointDraft({ preset: "google" });
    expect(google).toMatchObject({
      id: "google",
      api: "google-generative-ai",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    });

    expect(() => buildEndpointDraft({ preset: "anthropic", id: "anthropic" })).toThrow(/reserved/);
    expect(() => buildEndpointDraft({ preset: "custom", id: "my-gw" })).toThrow(/baseUrl is required/);

    const picked = selectEndpointModels(["text-embedding-3-large", "gpt-5", "gpt-5-mini", "dall-e-3"], "openai");
    expect(picked).toEqual(["gpt-5", "gpt-5-mini"]);

    const payload = buildSaveEndpointPayload(anthropic, ["claude-sonnet-4-5"], "sk-ant-test-secret");
    expect(payload).toEqual({
      op: "save",
      endpoint: { ...anthropic, models: ["claude-sonnet-4-5"] },
      apiKey: "sk-ant-test-secret",
    });
  });

  it("posts directly to prod /_t3flare/settings/api/endpoints without writing the key to dev.env or echoing it", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "onboard-endpoint-"));
    const stagesDir = join(repoRoot, "apps/environment/.alchemy/stages");
    mkdirSync(stagesDir, { recursive: true });
    writeFileSync(
      join(stagesDir, "prod.access.json"),
      JSON.stringify({
        url: "https://prod.example.workers.dev",
        clientId: "cid-1",
        clientSecret: "csec-1",
      }),
    );
    writeFileSync(join(stagesDir, "prod.env.json"), JSON.stringify({ T3FLARE_ADMIN_TOKEN: "admin-tok" }));

    const keyFile = join(repoRoot, "api.key");
    const secretKey = "sk-ant-super-secret-value-12345";
    writeFileSync(keyFile, `  ${secretKey}\n`, { mode: 0o600 });

    const requests: Array<{ readonly url: string; readonly method: string; readonly body: unknown }> = [];
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      requests.push({ url, method, body });

      if (url.endsWith("/_t3flare/settings/api/endpoints") && method === "GET") {
        return new Response(JSON.stringify({ endpoints: [] }), { status: 200 });
      }
      if (url.endsWith("/_t3flare/settings/api/endpoints/discover")) {
        return new Response(
          JSON.stringify({
            ok: true,
            models: [{ id: "claude-sonnet-4-5" }, { id: "claude-haiku-4-5" }],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/_t3flare/settings/api/endpoints") && method === "POST") {
        return new Response(
          JSON.stringify({
            ok: true,
            endpoint: { id: "anthropic-api", models: [{ id: "claude-sonnet-4-5" }, { id: "claude-haiku-4-5" }] },
          }),
          { status: 200 },
        );
      }
      return new Response("unexpected", { status: 404 });
    };

    let output = "";
    const io = createOnboardIO({
      json: true,
      nonInteractive: true,
      stdout: (c) => {
        output += c;
      },
      stderr: (c) => {
        output += c;
      },
    });

    const result = await runEndpoint(io, {
      preset: "anthropic",
      apiKeyFile: keyFile,
      repoRoot,
      fetch: mockFetch,
    });

    expect(result).toEqual({
      ok: true,
      outcome: "created",
      host: "prod.example.workers.dev",
      id: "anthropic-api",
      label: "Anthropic",
      api: "anthropic-messages",
      baseUrl: "https://api.anthropic.com",
      models: ["claude-sonnet-4-5", "claude-haiku-4-5"],
    });
    expect(requests.map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual([
      "GET /_t3flare/settings/api/endpoints",
      "POST /_t3flare/settings/api/endpoints/discover",
      "POST /_t3flare/settings/api/endpoints",
    ]);
    expect(output).not.toContain(secretKey);
    expect(JSON.stringify(result)).not.toContain(secretKey);
    expect(existsSync(join(repoRoot, "dev.env"))).toBe(false);
  });
});
