// T-guards, T-endpoint, T-state (ADR-0035, plan D11): Owner-client endpoint HTTP security guards,
// 2026 header/body binding, and 2025 signed-session verification against forgery/expiry/wrong-identity.
import { applyMcpChange, SETTINGS_SERVER } from "@t3flare/harness-registry";
import { afterEach, describe, expect, it } from "vitest";

import { capKeyOf } from "../src/settings/changes.ts";
import { BODY_MAX, MODERN_VERSION, SUPPORTED_VERSIONS } from "../src/settings/endpoint.ts";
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
import { NOW, settingsFixture, type SettingsFixture } from "./settingsFixture.ts";

let fixture: SettingsFixture | undefined;
const world = () => {
  fixture = settingsFixture();
  return fixture;
};
afterEach(() => fixture?.dispose());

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
        legacy("tools/call", { name: "change_environment", arguments: ASKED }, { session: each }),
      );
      expect(response.headers.get("content-type")).toBe("application/json");
      expect(await structuredOf(response)).toMatchObject({ status: "waiting" });
    }
    const real = await endpoint(legacy("tools/call", { name: "change_environment", arguments: ASKED }, { session }));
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
