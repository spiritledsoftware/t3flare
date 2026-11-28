// End-to-end Model relay pipeline tests for Antigravity API-key provider-instance targets (SPI-1462):
// Handle scoping to `ag-<hash>` and revocation on process exit, `/v1beta/models/...` preservation without path
// doubling, header allowlisting & dummy key stripping, path-traversal refusal, failure classification & secret
// redaction, Usage record observation under `antigravity`, and sync-guard `EndpointKeyPatterns` registration.
// @effect-diagnostics globalTimers:off
import { antigravityRelayTargetId, modelRelayUrl, modelRoutedRelayUrl } from "@t3flare/models/relay";
import type { UsageEntry } from "@t3flare/models/usage";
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

const sse = (events: ReadonlyArray<unknown>): string =>
  events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");

const fakeProcess = (): { readonly exit: (code: number) => void; readonly process: CliProcess } => {
  let exit!: (code: number) => void;
  const exitCode = new Promise<number>((resolve) => (exit = resolve));
  const empty = () => new ReadableStream<Uint8Array>({ start: (controller) => controller.close() });
  return {
    exit,
    process: {
      stdin: new WritableStream<Uint8Array>(),
      stdout: empty(),
      stderr: empty(),
      exitCode,
    },
  };
};

describe("Antigravity API-key Model relay pipeline (SPI-1462)", () => {
  it("relays gemini-api-key through a live ProcessHost Handle, preserves /v1beta/models/..., strips dummy keys, registers sync-guard hash, and revokes on exit", async () => {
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
      spawn: async (_argv, env) => {
        spawnedEnv.push(env);
        return child.process;
      },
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
    expect(handle).toMatch(/^[0-9a-f]{64}$/);

    const endpointKeys = new EndpointKeyPatterns();
    const sent: Array<Request> = [];
    const recorded: Array<UsageEntry> = [];
    const outcomes: Array<unknown> = [];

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
      fetch: async (request) => {
        sent.push(request);
        const body = sse([
          {
            candidates: [{ content: { parts: [{ text: "hello" }] } }],
            modelVersion: "gemini-2.5-pro",
            usageMetadata: {
              promptTokenCount: 1200,
              cachedContentTokenCount: 200,
              candidatesTokenCount: 45,
              thoughtsTokenCount: 15,
            },
          },
        ]);
        return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
      },
      log: () => undefined,
      now: () => 1_700_000_000_000,
      usage: (entry) => void recorded.push(entry),
      limits: () => undefined,
      outcome: async (handleId, failure) => void outcomes.push([handleId, failure]),
    };

    // Container sends request with Handle as x-goog-api-key AND a dummy ?key= query param + disallowed headers.
    const requestUrl = `${modelRelayUrl(targetId)}/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse&key=${handle}`;
    const response = await handleModelRelay(
      new Request(requestUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "text/event-stream",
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

    // Upstream URL preserves /v1beta/models/... without doubling, strips ?key=, keeps ?alt=sse, swaps in sealed key.
    expect(sent).toHaveLength(1);
    const upstream = sent[0]!;
    expect(upstream.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse",
    );
    expect(upstream.headers.get("x-goog-api-key")).toBe(GEMINI_KEY);
    expect(upstream.headers.get("x-forwarded-host")).toBeNull();
    expect(upstream.headers.get("cookie")).toBeNull();
    expect(JSON.stringify([upstream.url, [...upstream.headers.entries()]])).not.toContain(handle);

    // Usage is recorded under `antigravity`.
    expect(recorded).toEqual([
      {
        agent: "antigravity",
        endpointId: targetId,
        modelId: "gemini-2.5-pro",
        at: 1_700_000_000_000,
        session: "proc-ag-1",
        input: 1000,
        cacheRead: 200,
        cacheWrite: 0,
        output: 60,
        reasoning: 15,
        costUsd: null,
      },
    ]);

    // Sync guard has registered the real API key's hash without storing plaintext.
    expect(endpointKeys.values()).toEqual([await patternOf(`endpoint:${targetId}`, GEMINI_KEY)]);
    expect(JSON.stringify(endpointKeys.values())).not.toContain(GEMINI_KEY);

    // Refuses requests for any other ag-<hash> target or Model endpoint (403).
    const otherAg = await handleModelRelay(
      new Request(`${modelRelayUrl(otherTargetId)}/v1beta/models/gemini-2.5-pro:generateContent`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": handle },
        body: "{}",
      }),
      deps,
    );
    expect(otherAg.status).toBe(403);

    const otherEndpoint = await handleModelRelay(
      new Request(`${modelRelayUrl("openai")}/responses`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": handle },
        body: "{}",
      }),
      deps,
    );
    expect(otherEndpoint.status).toBe(403);

    // Refuses path traversal on ag-<hash> (400) before contacting authorize/upstream.
    const traversal = await handleModelRelay(
      new Request(`${modelRelayUrl(targetId)}/%252e%252e/admin`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": handle },
        body: "{}",
      }),
      deps,
    );
    expect(traversal.status).toBe(400);

    // Model-routed `_` path cannot route to an ag-<hash> target (400).
    const routedAttempt = await handleModelRelay(
      new Request(`${modelRoutedRelayUrl}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": handle },
        body: JSON.stringify({ model: `${targetId}/gemini-2.5-pro` }),
      }),
      deps,
    );
    expect(routedAttempt.status).toBe(400);

    // After process exit, the Handle is immediately revoked (401).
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

  it("relays Vertex AI agent-platform requests, classifies & redacts error bodies, and falls back to path model when modelVersion is omitted", async () => {
    const targetId = await antigravityRelayTargetId("antigravity-vertex");
    const handle = "b".repeat(64);
    const grant: ModelRelayGrant = {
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
    const sent: Array<Request> = [];
    const recorded: Array<UsageEntry> = [];
    const outcomes: Array<unknown> = [];

    // 1. Successful Vertex AI JSON response without `modelVersion`: falls back to the URL path's model id.
    const okDeps: ModelRelayDeps = {
      authorize: async () => grant,
      fetch: async (request) => {
        sent.push(request);
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: "ok" }] } }],
            usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 10 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
      log: () => undefined,
      now: () => 2_000,
      usage: (entry) => void recorded.push(entry),
      limits: () => undefined,
      outcome: async (handleId, failure) => void outcomes.push([handleId, failure]),
    };

    const okRes = await handleModelRelay(
      new Request(
        `${modelRelayUrl(targetId)}/v1/publishers/google/models/gemini-2.5-flash:generateContent?key=${handle}`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        },
      ),
      okDeps,
    );
    expect(okRes.status).toBe(200);
    await okRes.text();
    expect(sent[0]!.url).toBe(
      "https://us-central1-aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-flash:generateContent",
    );
    expect(sent[0]!.headers.get("x-goog-api-key")).toBe(VERTEX_KEY);
    expect(recorded).toEqual([
      {
        agent: "antigravity",
        endpointId: targetId,
        modelId: "gemini-2.5-flash",
        at: 2_000,
        session: "proc-v-1",
        input: 50,
        cacheRead: 0,
        cacheWrite: 0,
        output: 10,
        reasoning: 0,
        costUsd: null,
      },
    ]);

    // 2. Upstream 403 error echoing the Vertex express API key: classified as key_refused and redacted.
    const errDeps: ModelRelayDeps = {
      ...okDeps,
      fetch: async () =>
        new Response(
          JSON.stringify({
            error: {
              code: 403,
              message: `API key not valid: ${VERTEX_KEY}`,
              status: "PERMISSION_DENIED",
            },
          }),
          { status: 403, headers: { "content-type": "application/json" } },
        ),
    };
    const errRes = await handleModelRelay(
      new Request(`${modelRelayUrl(targetId)}/v1/publishers/google/models/gemini-2.5-flash:generateContent`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": handle },
        body: "{}",
      }),
      errDeps,
    );
    expect(errRes.status).toBe(403);
    const errBody = await errRes.text();
    expect(errBody).not.toContain(VERTEX_KEY);
    expect(JSON.parse(errBody)).toMatchObject({
      error: { code: 403, status: "PERMISSION_DENIED", message: "API key not valid: [redacted]" },
    });
    expect(outcomes.at(-1)).toEqual([
      "proc-v-1",
      expect.objectContaining({
        endpointId: targetId,
        class: "permission_error",
        code: "key_refused",
        message: "Antigravity refused its API key (HTTP 403): check it in Settings → Providers → Antigravity.",
        retryable: false,
        stop: true,
      }),
    ]);
  });

  it("extracts Google path model when the colon is percent-encoded (%3A) and strips padded ?key= Handles on non-Google endpoints", async () => {
    const targetId = await antigravityRelayTargetId("antigravity-encoded");
    const handle = "c".repeat(64);
    const recorded: Array<UsageEntry> = [];
    const agGrant: ModelRelayGrant = {
      kind: "granted",
      handleId: "proc-enc-1",
      cli: "antigravity",
      workspace: "ws-1",
      target: {
        api: "google-generative-ai",
        auth: "api-key",
        baseUrl: "https://generativelanguage.googleapis.com",
        headers: { "x-goog-api-key": GEMINI_KEY },
      },
    };
    const encodedRes = await handleModelRelay(
      new Request(`${modelRelayUrl(targetId)}/v1beta/models/gemini-2.5-flash%3AstreamGenerateContent?alt=sse`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": handle },
        body: "{}",
      }),
      {
        authorize: async () => agGrant,
        fetch: async () =>
          new Response(sse([{ usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } }]), {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          }),
        log: () => undefined,
        now: () => 3_000,
        usage: (entry) => void recorded.push(entry),
        limits: () => undefined,
      },
    );
    expect(encodedRes.status).toBe(200);
    await encodedRes.text();
    expect(recorded).toMatchObject([{ agent: "antigravity", endpointId: targetId, modelId: "gemini-2.5-flash" }]);

    // Regression: `?key=%20<handle>%20` on a non-Google endpoint must strip `key` and never leak the Handle upstream.
    const sent: Array<Request> = [];
    const nonGoogleGrant: ModelRelayGrant = {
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
    };
    const oaiRes = await handleModelRelay(
      new Request(`${modelRelayUrl("openai")}/responses?stream=true&key=%20${handle}%20`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
      {
        authorize: async () => nonGoogleGrant,
        fetch: async (request) => {
          sent.push(request);
          return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
        },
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
