// Antigravity API-key Model relay security invariants (SPI-1462): Handle scoping to `ag-<hash>` & revocation on exit,
// `/v1beta/models/...` preservation, `?key=` stripping, path-traversal & `_` routing refusal, sync-guard key hash,
// Vertex 403 key-echo redaction, and padded `?key=%20<handle>%20` stripping on non-Google endpoints.
// @effect-diagnostics globalTimers:off
import { antigravityRelayTargetId, modelRelayUrl, modelRoutedRelayUrl } from "@t3flare/models/relay";
import { patternOf } from "@t3flare/sandbox-image/leakscan";
import type { ProcessStartInput } from "@t3flare/workspace-client";
import { describe, expect, it } from "vitest";

import { EndpointKeyPatterns } from "../src/workspace/endpointKeys.ts";
import {
  authorizeModelRelay,
  handleModelRelay,
  type ModelRelayDeps,
  type ModelRelayGrant,
} from "../src/workspace/modelRelay.ts";
import { type CliProcess, ProcessHost } from "../src/workspace/processHost.ts";

const GEMINI_KEY = "AIzaSyTestGeminiKey0123456789abcdefXYZ";
const VERTEX_KEY = "AQ.Ab8RN6TestVertexExpressKey0123456789";

const fakeProcess = (): { readonly exit: (code: number) => void; readonly process: CliProcess } => {
  let exit!: (code: number) => void;
  const exitCode = new Promise<number>((resolve) => (exit = resolve));
  const empty = () => new ReadableStream<Uint8Array>({ start: (controller) => controller.close() });
  return {
    exit,
    process: { stdin: new WritableStream<Uint8Array>(), stdout: empty(), stderr: empty(), exitCode },
  };
};

describe("Antigravity API-key Model relay security (SPI-1462)", () => {
  it("scopes Handle to ag-<hash>, strips dummy ?key= and disallowed headers, registers sync-guard hash, blocks traversal/cross-target, and revokes on exit", async () => {
    const targetId = await antigravityRelayTargetId("antigravity");
    const otherTargetId = await antigravityRelayTargetId("antigravity-other");
    const spawnedEnv: Array<Record<string, string>> = [];
    const child = fakeProcess();
    const host = new ProcessHost({
      epoch: 1,
      running: () => true,
      startContainer: async () => undefined,
      filesMayHaveChanged: () => undefined,
      baseEnv: {},
      allowProbe: false,
      now: () => 1_000,
      remember: () => undefined,
      remembered: () => [],
      spawn: async (_argv, env) => (spawnedEnv.push(env), child.process),
      kill: async () => undefined,
    });

    const startInput: ProcessStartInput = {
      key: "proc-ag-1",
      environmentEpoch: 1,
      cli: "antigravity",
      t3Path: "/w/p1",
      cwd: "/w/p1",
      argv: ["/usr/local/bin/agy", "acp"],
      env: {},
      modelRelay: [targetId],
    };
    expect((await host.start(startInput)).ok).toBe(true);
    const handle = spawnedEnv[0]!.T3FLARE_MODEL_HANDLE!;

    const endpointKeys = new EndpointKeyPatterns();
    const sent: Array<Request> = [];
    const deps: ModelRelayDeps = {
      authorize: (input) =>
        authorizeModelRelay(input, {
          workspace: "ws-1",
          destroyed: false,
          caller: (h) => host.modelCaller(h),
          target: async (id) =>
            id === targetId
              ? {
                  ok: true,
                  api: "google-generative-ai",
                  auth: "api-key",
                  baseUrl: "https://generativelanguage.googleapis.com",
                  headers: { "x-goog-api-key": GEMINI_KEY },
                  key: GEMINI_KEY,
                }
              : { ok: false, status: 404, message: `no target ${id}` },
          remember: (id, key) => endpointKeys.remember(id, key),
        }),
      fetch: async (request) => (
        sent.push(request),
        new Response("data: {}\n\n", { status: 200, headers: { "content-type": "text/event-stream" } })
      ),
      log: () => undefined,
      now: () => 1_700_000_000_000,
      usage: () => undefined,
      limits: () => undefined,
    };

    const requestUrl = `${modelRelayUrl(targetId)}/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse&key=${handle}`;
    const response = await handleModelRelay(
      new Request(requestUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": handle,
          "x-forwarded-host": "evil.example",
          cookie: "a=b",
        },
        body: '{"contents":[]}',
      }),
      deps,
    );
    expect(response.status).toBe(200);
    await response.text();

    const upstream = sent[0]!;
    expect(upstream.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse",
    );
    expect(upstream.headers.get("x-goog-api-key")).toBe(GEMINI_KEY);
    expect(upstream.headers.get("x-forwarded-host")).toBeNull();
    expect(upstream.headers.get("cookie")).toBeNull();
    expect(JSON.stringify([upstream.url, [...upstream.headers.entries()]])).not.toContain(handle);
    expect(endpointKeys.values()).toEqual([await patternOf(`endpoint:${targetId}`, GEMINI_KEY)]);
    expect(JSON.stringify(endpointKeys.values())).not.toContain(GEMINI_KEY);

    // Cross-target (403), traversal (400), and `_` routed attempt (400) refused.
    for (const [url, status, body] of [
      [`${modelRelayUrl(otherTargetId)}/v1beta/models/gemini-2.5-pro:generateContent`, 403, "{}"],
      [`${modelRelayUrl("openai")}/responses`, 403, "{}"],
      [`${modelRelayUrl(targetId)}/%252e%252e/admin`, 400, "{}"],
      [`${modelRoutedRelayUrl}/v1/messages`, 400, JSON.stringify({ model: `${targetId}/gemini-2.5-pro` })],
    ] as const) {
      const res = await handleModelRelay(
        new Request(url, {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": handle },
          body,
        }),
        deps,
      );
      expect(res.status, url).toBe(status);
    }

    // Immediate revocation on process exit (401).
    child.exit(0);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const afterExit = await handleModelRelay(
      new Request(`${modelRelayUrl(targetId)}/v1beta/models/gemini-2.5-pro:generateContent`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": handle },
        body: "{}",
      }),
      deps,
    );
    expect(afterExit.status).toBe(401);
    expect(sent).toHaveLength(1);
  });

  it("redacts echoed Vertex API keys on 403 and strips padded ?key= Handles on non-Google endpoints", async () => {
    const targetId = await antigravityRelayTargetId("antigravity-vertex");
    const handle = "b".repeat(64);
    const vertexGrant: ModelRelayGrant = {
      kind: "granted",
      handleId: "proc-v-1",
      cli: "antigravity",
      workspace: "ws-1",
      target: {
        api: "google-generative-ai",
        auth: "api-key",
        baseUrl: "https://us-central1-aiplatform.googleapis.com",
        headers: { "x-goog-api-key": VERTEX_KEY },
      },
    };
    const errRes = await handleModelRelay(
      new Request(`${modelRelayUrl(targetId)}/v1/publishers/google/models/gemini-2.5-flash:generateContent`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": handle },
        body: "{}",
      }),
      {
        authorize: async () => vertexGrant,
        fetch: async () =>
          Response.json(
            { error: { code: 403, message: `API key not valid: ${VERTEX_KEY}`, status: "PERMISSION_DENIED" } },
            { status: 403 },
          ),
        log: () => undefined,
        now: () => 2_000,
        usage: () => undefined,
        limits: () => undefined,
      },
    );
    expect(errRes.status).toBe(403);
    expect(await errRes.text()).not.toContain(VERTEX_KEY);

    const sent: Array<Request> = [];
    const oaiRes = await handleModelRelay(
      new Request(`${modelRelayUrl("openai")}/responses?stream=true&key=%20${handle}%20`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
      {
        authorize: async () => ({
          kind: "granted",
          handleId: "proc-oai-1",
          cli: "codex",
          workspace: "ws-1",
          target: {
            api: "openai-responses",
            auth: "api-key",
            baseUrl: "https://api.openai.com/v1",
            headers: { authorization: "Bearer sk-real-openai" },
          },
        }),
        fetch: async (request) => (sent.push(request), new Response("{}", { status: 200 })),
        log: () => undefined,
        now: () => 3_000,
        usage: () => undefined,
        limits: () => undefined,
      },
    );
    expect(oaiRes.status).toBe(200);
    expect(sent[0]!.url).toBe("https://api.openai.com/v1/responses?stream=true");
    expect(sent[0]!.url).not.toContain(handle);
  });
});
