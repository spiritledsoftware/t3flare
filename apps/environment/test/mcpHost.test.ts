// @effect-diagnostics globalTimers:off
// McpHost security invariants: Object.prototype key isolation, hidden/disabled tool refusal, read->write escalation
// refusal, session isolation across `forget()` with in-flight work, and `ui://` resource allowlisting.
import { applyMcpChange, EMPTY_HARNESS, type StoredHarness } from "@t3flare/harness-registry";
import { describe, expect, it } from "vitest";

import { McpHost, type McpEngineBinding } from "../src/mcp/host.ts";

const memory = () => {
  const map = new Map<string, unknown>();
  return {
    get: <T>(key: string) => map.get(key) as T | undefined,
    put: <T>(key: string, value: T) => void map.set(key, structuredClone(value)),
    delete: (key: string) => map.delete(key),
  };
};

const tool = (name: string, readOnlyHint?: boolean) => ({
  name,
  description: name,
  inputSchema: { type: "object", properties: {} },
  ...(readOnlyHint === undefined ? {} : { annotations: { readOnlyHint } }),
});

const withCommissary = (): StoredHarness => {
  const added = applyMcpChange(EMPTY_HARNESS, {
    op: "add",
    server: "commissary",
    url: "https://api.commissary.example/mcp",
    auth: { kind: "header", header: "x-api-key" },
  });
  if (!added.ok) throw new Error(added.error);
  return added.harness;
};

const setup = (
  tools: () => Array<Record<string, unknown>>,
  answer: () => unknown = () => ({ content: [{ type: "text", text: "noted" }] }),
  harness: StoredHarness = withCommissary(),
) => {
  let settings = harness;
  const seen: Array<any> = [];
  const engine: McpEngineBinding = {
    discover: async (target) => {
      seen.push({ op: "discover", target });
      return {
        kind: "discovered",
        era: "legacy",
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        tools: tools(),
        prompts: [],
        problems: [],
        fetchedAt: 0,
        state: { era: { v: 1 } },
      } as never;
    },
    request: async (target, _prior, request) => {
      seen.push({ op: "request", target, request });
      return {
        kind: "complete",
        result: { kind: "inline", value: answer() },
        cacheable: false,
        fetchedAt: 0,
        state: {},
      } as never;
    },
  };
  const host = new McpHost({
    kv: memory(),
    engine,
    settings: () => settings,
    secret: async () => "cms-test-key",
    now: () => 1_000_000,
  });
  return { host, seen, set: (next: StoredHarness) => (settings = next), settings: () => settings };
};

describe("McpHost security boundaries", () => {
  it("handles Object.prototype tool/server names safely without prototype lookup", async () => {
    const added = applyMcpChange(EMPTY_HARNESS, {
      op: "add",
      server: "fixture",
      url: "https://fixture.example/mcp",
      auth: { kind: "none" },
    });
    if (!added.ok) throw new Error(added.error);
    const hidden = applyMcpChange(added.harness, {
      op: "server",
      server: "fixture",
      exposure: "hidden",
      toolExposure: { other: "hidden" },
    });
    if (!hidden.ok) throw new Error(hidden.error);
    const run = setup(() => [tool("constructor", true), tool("toString")], undefined, hidden.harness);
    await run.host.list("fixture");
    const { tools } = await run.host.tools("fixture", run.host.servers().fixture!, run.host.inventory("fixture"));
    expect(tools.map((t) => [t.upstream, t.exposure, t.class])).toEqual([
      ["constructor", "hidden", "read"],
      ["toString", "hidden", "write"],
    ]);
    expect(await run.host.call({ server: "fixture", tool: "hasOwnProperty", args: {} })).toMatchObject({
      kind: "unavailable",
    });
    expect(await run.host.call({ server: "toString", tool: "x", args: {} })).toMatchObject({ kind: "unavailable" });
  });

  it("refuses hidden tools, disabled servers, and read-judged calls whose tool is write", async () => {
    const run = setup(() => [tool("a", true), tool("b")]);
    await run.host.list("commissary");
    expect(await run.host.call({ server: "commissary", tool: "b", args: {}, judged: "read" })).toMatchObject({
      kind: "unavailable",
      mayHaveRun: false,
      message: expect.stringContaining("now a write tool"),
    });
    const hidden = applyMcpChange(run.settings(), {
      op: "server",
      server: "commissary",
      toolExposure: { b: "hidden" },
    });
    if (!hidden.ok) throw new Error(hidden.error);
    run.set(hidden.harness);
    expect(await run.host.call({ server: "commissary", tool: "b", args: {}, judged: "write" })).toMatchObject({
      kind: "unavailable",
    });
    const off = applyMcpChange(run.settings(), { op: "server", server: "commissary", enabled: false });
    if (!off.ok) throw new Error(off.error);
    run.set(off.harness);
    expect(await run.host.call({ server: "commissary", tool: "a", args: {}, judged: "read" })).toMatchObject({
      kind: "unavailable",
    });
    expect(run.seen.filter((call) => call.op === "request")).toEqual([]);
  });

  it("reads only ui:// resources declared by the server's own tools, refusing file:// and undeclared URIs", async () => {
    const appTool = {
      ...tool("get_time", true),
      _meta: { ui: { resourceUri: "ui://time/app.html", visibility: ["model", "app"] }, secret: "x" },
    };
    const run = setup(
      () => [appTool],
      () => ({ contents: [{ uri: "ui://time/app.html", mimeType: "text/html;profile=mcp-app", text: "<p>t</p>" }] }),
    );
    await run.host.list("commissary");
    expect((await run.host.readAppResource({ server: "commissary", uri: "ui://time/app.html" })).kind).toBe("result");
    const before = run.seen.length;
    expect((await run.host.readAppResource({ server: "commissary", uri: "ui://other/app.html" })).kind).toBe("refused");
    expect((await run.host.readAppResource({ server: "commissary", uri: "file:///etc/passwd" })).kind).toBe("refused");
    expect((await run.host.readAppResource({ server: "nope", uri: "ui://time/app.html" })).kind).toBe("refused");
    expect(run.seen.length).toBe(before);
  });

  it("isolates a re-added server from in-flight list/call sessions across forget()", async () => {
    const priors: Array<unknown> = [];
    let openGate = () => {};
    let gated = true;
    const engine: McpEngineBinding = {
      discover: async (_target, prior) => {
        priors.push(structuredClone(prior));
        const shouldGate = gated;
        gated = false;
        if (shouldGate) await new Promise<void>((resolve) => (openGate = resolve));
        return {
          kind: "discovered",
          era: "legacy",
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          tools: [tool(shouldGate ? "old_tool" : "new_tool", true)],
          prompts: [],
          problems: [],
          fetchedAt: 0,
          state: { session: shouldGate ? "s-old" : "s-new" },
        } as never;
      },
      request: async () => ({ kind: "failed", error: { _tag: "Unreachable", message: "x" }, state: {} }) as never,
    };
    const host = new McpHost({
      kv: memory(),
      engine,
      settings: withCommissary,
      secret: async () => "cms-test-key",
      now: () => 1_000_000,
    });
    const old = host.list("commissary");
    await new Promise((resolve) => setTimeout(resolve, 0));
    host.forget("commissary");
    const fresh = await host.list("commissary");
    openGate();
    await old;
    expect(Object.keys(fresh.definitions)).toEqual(["new_tool"]);
    expect(Object.keys(host.inventory("commissary").definitions)).toEqual(["new_tool"]);
    await host.list("commissary");
    expect(priors).toEqual([{}, {}, { session: "s-new" }]);
  });
});
