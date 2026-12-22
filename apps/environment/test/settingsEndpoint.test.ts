// T-guards, T-endpoint, T-state (ADR-0035, plan D11): Owner-client endpoint HTTP security guards,
// 2026 header/body binding, and 2025 signed-session verification against forgery/expiry/wrong-identity.
import { applyMcpChange, CARD_TEXT_MAX, SETTINGS_SERVER } from "@t3flare/harness-registry";
import { afterEach, describe, expect, it, vi } from "vitest";

import { changePagePath } from "../src/harness/paths.ts";
import { capKeyOf, type ChangeRecord, newChangeId } from "../src/settings/changes.ts";
import { BODY_MAX, MODERN_VERSION, SUPPORTED_VERSIONS } from "../src/settings/endpoint.ts";
import { changesApiOf } from "../src/settings/server.ts";
import { signToken } from "../src/settings/tokens.ts";
import {
  ASKED,
  BOTH,
  bodyOf,
  ENDPOINT,
  endpointOf,
  initialize,
  KEY,
  legacy,
  modern,
  modernMeta,
  post,
  structuredOf,
  SUB,
} from "./settingsEndpointFixture.ts";
import { flush, NOW, settingsFixture, type SettingsFixture } from "./settingsFixture.ts";
import { skillMd } from "./skillRepo.fixture.ts";

let fixture: SettingsFixture | undefined;
const world = () => {
  fixture = settingsFixture();
  return fixture;
};
afterEach(() => {
  fixture?.dispose();
  vi.useRealTimers();
});

describe("T-guards: D11's pre-parse HTTP security guards", () => {
  it.each(["GET", "DELETE", "OPTIONS", "PUT"])("answers %s with 405", async (method) => {
    const response = await endpointOf(world())(
      new Request(ENDPOINT, { method, headers: { accept: "text/event-stream" } }),
    );
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("POST");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it.each(["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", ""])(
    "answers Content-Type %j with 415",
    async (type) => {
      const response = await endpointOf(world())(
        new Request(ENDPOINT, { method: "POST", headers: type === "" ? {} : { "content-type": type }, body: "{}" }),
      );
      expect(response.status).toBe(415);
    },
  );

  it.each([
    ["Origin", { origin: "https://t3.example.dev" }],
    ["Origin null", { origin: "null" }],
    ["Sec-Fetch-Site", { "sec-fetch-site": "same-origin" }],
    ["Sec-Fetch-Site none", { "sec-fetch-site": "none" }],
  ])("answers any %s with 403", async (_name, headers) => {
    const response = await endpointOf(world())(post({ jsonrpc: "2.0", id: 1, method: "ping" }, { headers }));
    expect(response.status).toBe(403);
  });

  it("answers a body past BODY_MAX with 413, by Content-Length and by streamed bytes", async () => {
    const endpoint = endpointOf(world());
    const big = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { pad: "x".repeat(BODY_MAX) } });
    expect((await endpoint(post(big))).status).toBe(413);
    const chunk = 1024 * 1024;
    const chunks = new ReadableStream<Uint8Array>({
      start: (controller) => {
        for (let index = 0; index <= BODY_MAX / chunk; index++) controller.enqueue(new Uint8Array(chunk).fill(32));
        controller.close();
      },
    });
    const streamed = new Request(ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: chunks,
      duplex: "half",
    } as RequestInit);
    expect((await endpoint(streamed)).status).toBe(413);
  });

  it("sends no CORS header and Cache-Control: no-store", async () => {
    const endpoint = endpointOf(world());
    for (const response of [
      await endpoint(modern("tools/list")),
      await endpoint(post("{nope")),
      await endpoint(new Request(ENDPOINT)),
    ]) {
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect([...response.headers.keys()].filter((name) => name.startsWith("access-control-"))).toEqual([]);
    }
  });
});

describe("T-endpoint: 2026 protocol header/body binding", () => {
  it("rejects unsupported versions (-32022) and header/body mismatches on Version, Method, and Name (-32020)", async () => {
    const endpoint = endpointOf(world());
    const unsupported = await endpoint(
      post({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2027-01-01" } },
      }),
    );
    expect(unsupported.status).toBe(400);
    expect((await bodyOf(unsupported)).error).toMatchObject({
      code: -32022,
      data: { supported: [...SUPPORTED_VERSIONS], requested: "2027-01-01" },
    });

    const send = async (method: string, params: Record<string, unknown>, headers: Record<string, string>) => {
      const response = await endpoint(
        post({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: modernMeta() } }, { headers }),
      );
      return { status: response.status, code: (await bodyOf(response)).error?.code };
    };
    const base = { "mcp-protocol-version": MODERN_VERSION, "mcp-method": "tools/list" };
    expect(await send("tools/list", {}, { "mcp-method": "tools/list" })).toEqual({ status: 400, code: -32020 });
    expect(await send("tools/list", {}, { ...base, "mcp-method": "ping" })).toEqual({ status: 400, code: -32020 });
    expect(await send("tools/list", {}, base)).toEqual({ status: 200, code: undefined });

    const call = { name: "get_status", arguments: {} };
    const callHeaders = { "mcp-protocol-version": MODERN_VERSION, "mcp-method": "tools/call" };
    expect(await send("tools/call", call, callHeaders)).toEqual({ status: 400, code: -32020 });
    expect(await send("tools/call", call, { ...callHeaders, "mcp-name": "get_settings" })).toEqual({
      status: 400,
      code: -32020,
    });
    expect(await send("tools/call", call, { ...callHeaders, "mcp-name": `=?base64?${btoa("get_status")}?=` })).toEqual({
      status: 200,
      code: undefined,
    });
    expect(await send("tools/call", call, { ...callHeaders, "mcp-name": "=?base64?***?=" })).toEqual({
      status: 400,
      code: -32020,
    });
  });
});

describe("T-state: signed 2025 session verification", () => {
  it("refuses forged, other-identity, expired, or wrong-kind signed sessions; accepts only a valid one", async () => {
    const f = world();
    const endpoint = endpointOf(f);
    const { session } = await initialize(endpoint, "2025-11-25");
    const forged = `${session.slice(0, -4)}AAAA`;
    const other = (await initialize(endpoint, "2025-11-25", BOTH, { kind: "owner", subject: "someone-else" })).session;
    const expired = await signToken(KEY, {
      kind: "session",
      sub: capKeyOf("owner", SUB),
      exp: NOW - 1,
      protocolVersion: "2025-11-25",
      elicitation: { form: true, url: true },
    });
    const wrongKind = await signToken(KEY, {
      kind: "state",
      sub: capKeyOf("owner", SUB),
      exp: NOW + 60_000,
      protocolVersion: "2025-11-25",
      elicitation: { form: true, url: true },
    });
    const crossDoor = (
      await initialize(endpoint, "2025-11-25", BOTH, { kind: "agent", thread: SUB, agent: "pi-durable" })
    ).session;
    for (const each of [forged, other, expired, wrongKind, crossDoor]) {
      const response = await endpoint(
        legacy(
          "tools/call",
          { name: "change_environment", arguments: ASKED },
          { session: each, query: "?elicitation_mode=browser" },
        ),
      );
      expect(response.headers.get("content-type")).toBe("application/json");
      expect(await structuredOf(response)).toMatchObject({ status: "waiting" });
    }
    const real = await endpoint(
      legacy(
        "tools/call",
        { name: "change_environment", arguments: ASKED },
        { session, query: "?elicitation_mode=browser" },
      ),
    );
    expect(real.headers.get("content-type")).toBe("text/event-stream");
    await real.text();
  });

  it("enforces agent elicitationMode against query override, includes requestId in Pause text, and enforces plan mode on native accept", async () => {
    const f = world();
    const endpoint = endpointOf(f);
    const agentFor = (thread: string) => {
      f.durable(thread, "full-access", "default");
      return { kind: "agent", thread, agent: "pi-durable" } as const;
    };

    // Default agent elicitationMode (`model`) includes requestId in plain text so text-only MCP clients can resume.
    const paused = await endpoint(
      modern("tools/call", { name: "change_environment", arguments: ASKED }),
      agentFor("thread-pause"),
    );
    const pausedBody = await bodyOf(paused);
    const result = pausedBody.result as {
      content: ReadonlyArray<{ text: string }>;
      structuredContent: { status: string; requestId: string };
    };
    expect(result.structuredContent.status).toBe("approval-required");
    expect(result.content[0]!.text).toContain(`requestId: ${result.structuredContent.requestId}`);

    // When the Owner sets Agent elicitation mode to `browser`, `?elicitation_mode=model` cannot override it.
    const toBrowser = applyMcpChange(f.store.load(), {
      op: "server",
      server: SETTINGS_SERVER,
      elicitationMode: "browser",
    });
    if (!toBrowser.ok) throw new Error(toBrowser.error);
    f.store.save(toBrowser.harness);
    const overrideAttempt = await endpoint(
      post(
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "change_environment", arguments: ASKED, _meta: modernMeta() },
        },
        {
          query: "?elicitation_mode=model",
          headers: {
            "mcp-protocol-version": MODERN_VERSION,
            "mcp-method": "tools/call",
            "mcp-name": "change_environment",
          },
        },
      ),
      agentFor("thread-browser"),
    );
    expect((await bodyOf(overrideAttempt)).result).toMatchObject({
      resultType: "input_required",
      inputRequests: { change: { params: { mode: "url" } } },
    });

    // In `native` mode, switching the thread into `plan` mode blocks accepting the pending change via requestState.
    const toNative = applyMcpChange(f.store.load(), {
      op: "server",
      server: SETTINGS_SERVER,
      elicitationMode: "native",
    });
    if (!toNative.ok) throw new Error(toNative.error);
    f.store.save(toNative.harness);
    const nativeAgent = agentFor("thread-native");
    const opened = await endpoint(
      modern("tools/call", { name: "change_environment", arguments: ASKED }, { capabilities: BOTH }),
      nativeAgent,
    );
    const openedResult = (await bodyOf(opened)).result as { resultType: string; requestState: string };
    expect(openedResult.resultType).toBe("input_required");

    f.durable("thread-native", "full-access", "plan");
    const acceptedInPlan = await endpoint(
      modern(
        "tools/call",
        {
          name: "change_environment",
          arguments: ASKED,
          requestState: openedResult.requestState,
          inputResponses: { change: { action: "accept" } },
        },
        { capabilities: BOTH },
      ),
      nativeAgent,
    );
    expect(await structuredOf(acceptedInPlan)).toMatchObject({ status: "refused" });
  });
});

describe("Issue #360: elicitation mode preservation, unified defaults, and SSE/resume resilience", () => {
  const setServerMode = (f: SettingsFixture, elicitationMode: "model" | "native" | "browser") => {
    const applied = applyMcpChange(f.store.load(), { op: "server", server: SETTINGS_SERVER, elicitationMode });
    if (!applied.ok) throw new Error(applied.error);
    f.store.save(applied.harness);
  };

  it("honors configured model/native modes for secret variables, skills, and oversize diffs with concise summaries, optional Change link, and secret redaction", async () => {
    const f = world();
    const endpoint = endpointOf(f);

    // 1. Secret Environment variable in `model` mode: Pause + inline `resume` approval, never leaking plaintext secret.
    const secretModelVal = "sk-live-model-secret-999";
    const secretModelPause = await bodyOf(
      await endpoint(
        modern(
          "tools/call",
          {
            name: "change_environment",
            arguments: {
              expectedRevision: 0,
              settings: { variables: [{ name: "API_TOKEN", value: secretModelVal, secret: true }] },
            },
          },
          { query: "?elicitation_mode=model" },
        ),
      ),
    );
    const secretModelStructured = (
      secretModelPause.result as { structuredContent: { status: string; requestId: string } }
    ).structuredContent;
    expect(secretModelStructured.status).toBe("approval-required");
    expect(JSON.stringify(secretModelPause)).not.toContain(secretModelVal);
    expect(JSON.stringify(f.deps.changes.get(secretModelStructured.requestId))).not.toContain(secretModelVal);
    const secretModelApplied = await structuredOf(
      await endpoint(
        modern(
          "tools/call",
          {
            name: "resume",
            arguments: { requestId: secretModelStructured.requestId, response: { action: "accept" } },
          },
          { query: "?elicitation_mode=model", id: 2 },
        ),
      ),
    );
    expect(secretModelApplied).toMatchObject({ status: "applied", revision: 1 });

    // 2. Secret Environment variable in `native` mode: form elicitation + inline accept, sealed and redacted on readback.
    const secretNativeVal = "sk-live-native-secret-888";
    const secretNativeArgs = {
      expectedRevision: 1,
      settings: {
        variables: [
          { name: "API_TOKEN", value: "", secret: true, valueRedacted: true },
          { name: "WEBHOOK_SECRET", value: secretNativeVal, secret: true },
        ],
      },
    };
    const secretNativePrompt = await bodyOf(
      await endpoint(
        modern(
          "tools/call",
          { name: "change_environment", arguments: secretNativeArgs },
          { capabilities: BOTH, query: "?elicitation_mode=native", id: 3 },
        ),
      ),
    );
    const secretNativeResult = secretNativePrompt.result as {
      resultType: string;
      requestState: string;
      inputRequests: { change: { params: { mode: string } } };
    };
    expect(secretNativeResult.resultType).toBe("input_required");
    expect(secretNativeResult.inputRequests.change.params.mode).toBe("form");
    expect(JSON.stringify(secretNativePrompt)).not.toContain(secretNativeVal);
    const secretNativeApplied = await structuredOf(
      await endpoint(
        modern(
          "tools/call",
          {
            name: "change_environment",
            arguments: secretNativeArgs,
            requestState: secretNativeResult.requestState,
            inputResponses: { change: { action: "accept" } },
          },
          { capabilities: BOTH, query: "?elicitation_mode=native", id: 4 },
        ),
      ),
    );
    expect(secretNativeApplied).toMatchObject({ status: "applied", revision: 2 });
    const envRead = await bodyOf(
      await endpoint(modern("tools/call", { name: "get_settings", arguments: { entity: "environment" } }, { id: 5 })),
    );
    expect(JSON.stringify(envRead)).not.toContain(secretModelVal);
    expect(JSON.stringify(envRead)).not.toContain(secretNativeVal);

    // 3. Skills install in `model` mode: Pause with concise summary + optional Change link, approved inline via resume.
    const commit = f.github.push("o/r", {
      "skills/alpha/SKILL.md": skillMd("alpha", "Full SKILL.md body."),
      "skills/alpha/helper.ts": "export const x = 1;",
    });
    const skillPause = await bodyOf(
      await endpoint(
        modern(
          "tools/call",
          {
            name: "change_skills",
            arguments: { expectedRevision: 0, op: "install", source: "o/r", commit, folders: ["skills/alpha"] },
          },
          { query: "?elicitation_mode=model", id: 6 },
        ),
      ),
    );
    const skillResult = skillPause.result as {
      content: ReadonlyArray<{ text: string }>;
      structuredContent: { status: string; requestId: string; url?: string };
    };
    const skillStructured = skillResult.structuredContent;
    const skillText = skillResult.content[0]!.text;
    expect(skillStructured.status).toBe("approval-required");
    expect(skillStructured.url).toBe(`https://t3.example.dev${changePagePath(skillStructured.requestId)}`);
    expect(skillText).toContain("alpha");
    expect(skillText).toContain(skillStructured.url!);
    const skillApplied = await structuredOf(
      await endpoint(
        modern(
          "tools/call",
          { name: "resume", arguments: { requestId: skillStructured.requestId, response: { action: "accept" } } },
          { query: "?elicitation_mode=model", id: 7 },
        ),
      ),
    );
    expect(skillApplied).toMatchObject({ status: "applied" });
    expect(f.skills.store.list().map((skill) => skill.name)).toEqual(["alpha"]);

    // 4. Oversize diff (> CARD_TEXT_MAX) in `native` mode: form elicitation (never forced browser), safely truncated with
    // optional Change page link preserved, and inline accept applies cleanly.
    const bigConfig = Array.from({ length: 400 }, (_, i) => `tool_${i} = "${"v".repeat(50)}"`).join("\n");
    const envRev = f.store.loadEnvironment().revision;
    const oversizeArgs = { expectedRevision: envRev, settings: { globalMiseConfig: bigConfig } };
    const oversizePrompt = await bodyOf(
      await endpoint(
        modern(
          "tools/call",
          { name: "change_environment", arguments: oversizeArgs },
          { capabilities: BOTH, query: "?elicitation_mode=native", id: 8 },
        ),
      ),
    );
    const oversizeResult = oversizePrompt.result as {
      resultType: string;
      requestState: string;
      inputRequests: { change: { params: { mode: string; message: string } } };
    };
    expect(oversizeResult.resultType).toBe("input_required");
    expect(oversizeResult.inputRequests.change.params.mode).toBe("form");
    const oversizeMessage = oversizeResult.inputRequests.change.params.message;
    expect(oversizeMessage.length).toBeLessThanOrEqual(CARD_TEXT_MAX);
    expect(oversizeMessage).toContain("[TRUNCATED:");
    const [oversizeOpen] = f.deps.changes.open();
    expect(oversizeOpen!.needsPage).toBe("oversize");
    expect(oversizeOpen!.mode).toBe("native");
    expect(oversizeMessage).toContain(`https://t3.example.dev${changePagePath(oversizeOpen!.id)}`);

    const oversizeApplied = await structuredOf(
      await endpoint(
        modern(
          "tools/call",
          {
            name: "change_environment",
            arguments: oversizeArgs,
            requestState: oversizeResult.requestState,
            inputResponses: { change: { action: "accept" } },
          },
          { capabilities: BOTH, query: "?elicitation_mode=native", id: 9 },
        ),
      ),
    );
    expect(oversizeApplied).toMatchObject({ status: "applied", revision: envRev + 1 });

    // 5. When origin is unset, omit Change page URL rather than emitting a relative path.
    const noOriginEndpoint = endpointOf(f, { server: { ...f.deps, origin: () => undefined } });
    const noOriginPause = await bodyOf(
      await noOriginEndpoint(
        modern(
          "tools/call",
          { name: "change_environment", arguments: { expectedRevision: envRev + 1, settings: { containerBudget: 8 } } },
          { query: "?elicitation_mode=model", id: 10 },
        ),
      ),
    );
    const noOriginResult = noOriginPause.result as {
      content: ReadonlyArray<{ text: string }>;
      structuredContent: { status: string; url?: string };
    };
    expect(noOriginResult.structuredContent.status).toBe("approval-required");
    expect(noOriginResult.structuredContent.url).toBeUndefined();
    expect(noOriginResult.content[0]!.text).not.toContain("/_t3flare/settings/changes/");
  });

  it("defaults new and unnamed external Owner clients to the Settings server's configured elicitation mode while preserving overrides", async () => {
    const f = world();
    const endpoint = endpointOf(f);

    // Default Settings server elicitationMode (`model`): unnamed client defaults to `model`, not `browser`.
    const unnamedBody = await bodyOf(
      await endpoint(
        post(
          {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "change_environment",
              arguments: ASKED,
              _meta: {
                "io.modelcontextprotocol/protocolVersion": MODERN_VERSION,
                "io.modelcontextprotocol/clientCapabilities": BOTH,
              },
            },
          },
          {
            headers: {
              "mcp-protocol-version": MODERN_VERSION,
              "mcp-method": "tools/call",
              "mcp-name": "change_environment",
            },
          },
        ),
      ),
    );
    expect(unnamedBody.result?.structuredContent).toMatchObject({ status: "approval-required" });

    // Switch Settings server configured elicitationMode to `native`: newly seen named client defaults to `native`.
    setServerMode(f, "native");
    const namedNative = await bodyOf(
      await endpoint(
        modern("tools/call", {
          name: "change_environment",
          arguments: { expectedRevision: 0, settings: { containerSize: "standard-4" } },
        }),
      ),
    );
    expect(namedNative.result).toMatchObject({
      resultType: "input_required",
      inputRequests: { change: { params: { mode: "form" } } },
    });
    expect(f.clients.list().find((client) => client.clientName === "claude-code")?.mode).toBe("native");

    // Explicit per-client override and `?elicitation_mode=` query override still take precedence.
    f.clients.setMode(SUB, "claude-code", "browser");
    const perClient = await bodyOf(
      await endpoint(
        modern("tools/call", {
          name: "change_environment",
          arguments: { expectedRevision: 0, settings: { containerSize: "standard-4" } },
        }),
      ),
    );
    expect(perClient.result).toMatchObject({
      resultType: "input_required",
      inputRequests: { change: { params: { mode: "url" } } },
    });

    const queryOverride = await bodyOf(
      await endpoint(
        modern(
          "tools/call",
          {
            name: "change_environment",
            arguments: { expectedRevision: 0, settings: { containerSize: "standard-4" } },
          },
          { query: "?elicitation_mode=model" },
        ),
      ),
    );
    expect(queryOverride.result?.structuredContent).toMatchObject({ status: "approval-required" });
  });

  it("keeps Open changes open on SSE disconnect and returns browser Change links promptly without a 45 s hold", async () => {
    const f = world();
    const endpoint = endpointOf(f);

    // 2025 `native` SSE disconnect: cancelling the stream does NOT auto-withdraw the Open change; answering afterwards applies.
    const { session } = await initialize(endpoint, "2025-11-25", BOTH);
    const nativeStream = await endpoint(
      legacy(
        "tools/call",
        { name: "change_environment", arguments: ASKED },
        { session, query: "?elicitation_mode=native" },
      ),
    );
    expect(nativeStream.headers.get("content-type")).toBe("text/event-stream");
    const reader = nativeStream.body!.getReader();
    const firstChunk = await reader.read();
    const frameText = new TextDecoder().decode(firstChunk.value);
    const elicitMatch = frameText.match(/data: (.+)\n/);
    const elicitEvent = JSON.parse(elicitMatch![1]!) as { id: string; method: string };
    expect(elicitEvent.method).toBe("elicitation/create");
    await reader.cancel();
    await flush();

    const [openAfterCut] = f.deps.changes.open();
    expect(openAfterCut?.state).toBe("open");

    // Client can still POST its form answer after the SSE stream dropped and apply the change cleanly.
    const formAnswer = await endpoint(
      post(
        { jsonrpc: "2.0", id: elicitEvent.id, result: { action: "accept" } },
        { headers: { "mcp-session-id": session } },
      ),
    );
    expect(formAnswer.status).toBe(202);
    expect(f.deps.changes.get(openAfterCut!.id)?.state).toBe("applied");
    expect(f.store.loadEnvironment().revision).toBe(1);

    // `browser` mode prompt return (no 45 s hold) on BOTH 2025-11-25 SSE and 2026 `requestState` accept retry.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const nextArgs = { expectedRevision: 1, settings: { containerBudget: 5 } };
    const sseBrowser = await endpoint(
      legacy(
        "tools/call",
        { name: "change_environment", arguments: nextArgs },
        { session, query: "?elicitation_mode=browser", id: 2 },
      ),
    );
    expect(sseBrowser.headers.get("content-type")).toBe("text/event-stream");
    const sseText = await sseBrowser.text();
    expect(sseText).toContain('"method":"elicitation/create"');
    expect(sseText).toContain('"status":"waiting"');

    const modernBrowser = await bodyOf(
      await endpoint(
        modern(
          "tools/call",
          { name: "change_environment", arguments: nextArgs },
          { query: "?elicitation_mode=browser", id: 3 },
        ),
      ),
    );
    const retryBrowser = await structuredOf(
      await endpoint(
        modern(
          "tools/call",
          {
            name: "change_environment",
            arguments: nextArgs,
            requestState: modernBrowser.result?.requestState,
            inputResponses: { change: { action: "accept" } },
          },
          { query: "?elicitation_mode=browser", id: 4 },
        ),
      ),
    );
    expect(retryBrowser).toMatchObject({ status: "waiting" });
    vi.useRealTimers();
  });

  it("resume returns the settled outcome cleanly without erroring for every already-closed state", async () => {
    const f = world();
    const endpoint = endpointOf(f);
    const closedStates = ["applied", "declined", "withdrawn", "expired", "moved", "failed"] as const;
    for (const state of closedStates) {
      const id = newChangeId();
      const record: ChangeRecord = {
        id,
        entity: "environment",
        expectedRevision: 0,
        tool: "change_environment",
        args: ASKED,
        hash: `hash-${state}`,
        tier: "asked",
        mode: "model",
        caller: { door: "owner", key: SUB, principal: "owner" },
        createdAt: NOW,
        expiresAt: NOW + 60_000,
        state,
        closed: {
          at: NOW + 1_000,
          by: "page",
          ...(state === "applied" || state === "moved" ? { revision: 1 } : {}),
          ...(state === "failed" ? { error: "apply failed" } : {}),
        },
      };
      f.deps.changes.insert(record);
      const response = await bodyOf(
        await endpoint(
          modern("tools/call", {
            name: "resume",
            arguments: { requestId: id, response: { action: "accept" } },
          }),
        ),
      );
      expect(response.result?.isError).toBe(false);
      expect(response.result?.structuredContent).toMatchObject({
        alreadyClosed: true,
        state,
        changeId: id,
      });
    }
  });

  it("handles elicitation mode switches gracefully for resume and requestState retries while preserving mode boundaries", async () => {
    const f = world();
    const endpoint = endpointOf(f);
    const agent = { kind: "agent", thread: "thread-switch", agent: "pi-durable" } as const;
    f.durable("thread-switch", "full-access", "default");

    // 1. Open in `model`, switch to `browser`: `resume` remains listed and callable to finish the in-flight change.
    const openedModel = await bodyOf(
      await endpoint(modern("tools/call", { name: "change_environment", arguments: ASKED }), agent),
    );
    const modelReqId = (openedModel.result as { structuredContent: { requestId: string } }).structuredContent.requestId;
    setServerMode(f, "browser");
    const listedInBrowser = await bodyOf(await endpoint(modern("tools/list"), agent));
    const listedTools = (listedInBrowser.result as { tools: ReadonlyArray<{ name: string }> }).tools;
    expect(listedTools.map((tool) => tool.name)).toContain("resume");
    const resumedAfterSwitch = await structuredOf(
      await endpoint(
        modern("tools/call", { name: "resume", arguments: { requestId: modelReqId, response: { action: "accept" } } }),
        agent,
      ),
    );
    expect(resumedAfterSwitch).toMatchObject({ status: "applied", revision: 1 });

    // 2. Open in `browser`: while still in `browser`, `resume` is refused (cannot bypass browser mode).
    const rev1Args = { expectedRevision: 1, settings: { containerBudget: 5 } };
    await endpoint(modern("tools/call", { name: "change_environment", arguments: rev1Args }), agent);
    const [browserOpen] = f.deps.changes.open();
    const bypassAttempt = await structuredOf(
      await endpoint(
        modern("tools/call", {
          name: "resume",
          arguments: { requestId: browserOpen!.id, response: { action: "accept" } },
        }),
        agent,
      ),
    );
    expect(bypassAttempt).toMatchObject({ status: "refused" });
    expect(f.store.loadEnvironment().revision).toBe(1);

    // Switch to `model` and retry the original tool call: reuses the open change in `model` mode (no open-thread refusal).
    setServerMode(f, "model");
    const retriedInModel = await bodyOf(
      await endpoint(modern("tools/call", { name: "change_environment", arguments: rev1Args }), agent),
    );
    expect(retriedInModel.result?.structuredContent).toMatchObject({
      status: "approval-required",
      requestId: browserOpen!.id,
    });
    expect(
      await structuredOf(
        await endpoint(
          modern("tools/call", {
            name: "resume",
            arguments: { requestId: browserOpen!.id, response: { action: "accept" } },
          }),
          agent,
        ),
      ),
    ).toMatchObject({ status: "applied", revision: 2 });

    // 3. Open in `native` (2026), switch to `model`, and retry with `requestState` accept: succeeds without `other-mode`.
    setServerMode(f, "native");
    const rev2Args = { expectedRevision: 2, settings: { containerBudget: 6 } };
    const openedNative = await bodyOf(
      await endpoint(modern("tools/call", { name: "change_environment", arguments: rev2Args }), agent),
    );
    const nativeState = (openedNative.result as { requestState: string }).requestState;
    setServerMode(f, "model");
    const nativeRetry = await structuredOf(
      await endpoint(
        modern("tools/call", {
          name: "change_environment",
          arguments: rev2Args,
          requestState: nativeState,
          inputResponses: { change: { action: "accept" } },
        }),
        agent,
      ),
    );
    expect(nativeRetry).toMatchObject({ status: "applied", revision: 3 });

    // Verify page approval still works cleanly on an open change.
    const rev3Args = { expectedRevision: 3, settings: { containerBudget: 7 } };
    await endpoint(modern("tools/call", { name: "change_environment", arguments: rev3Args }), agent);
    const [lastOpen] = f.deps.changes.open();
    const pageApproved = await changesApiOf(f.deps).answer(lastOpen!.id, {
      answerer: { kind: "owner", subject: SUB },
      action: "approve",
    });
    expect(pageApproved).toMatchObject({ ok: true, outcome: { state: "applied", revision: 4 } });
  });
});
