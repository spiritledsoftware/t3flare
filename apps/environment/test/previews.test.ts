// G11 (previews, ADR-0031): security boundaries (reserved ports, cross-Workspace marker isolation, pgid 1 guard,
// loopback-only configured URLs) and the ServerBrowserContexts Shadow shape pin (U59).
import type { PortScan } from "@t3flare/sandbox-image/ports";
import { stopGroupArgv } from "@t3flare/sandbox-image/ports";
import { describe, expect, it } from "vitest";

import { containerPreviewPortOf } from "../src/preview/browserRun.ts";
import { type Lookups, normalizeConfiguredUrls, serversOf } from "../src/preview/portDiscovery.ts";
import { type PreviewNavigation, previewNavigation } from "../src/preview/previewRoutes.ts";
import { type HtmlBrowserDeps, SharedHtmlBrowser } from "../src/preview/htmlBrowser.ts";
import type { PreviewStore } from "../src/preview/store.ts";
import * as Shadow from "../src/shadows/serverBrowserContexts.ts";
import * as Stock from "t3/src/preview/ServerBrowserContexts.ts";

describe("preview port and SSRF boundaries (SPI-1390)", () => {
  const browser = (routed: ReadonlyArray<number>, allowlist: ReadonlyArray<number> = []) => ({
    workspace: true,
    routed,
    allowlist,
  });
  const pageOf = (navigation: PreviewNavigation) => {
    if (navigation.kind !== "page") throw new Error(`not a page: ${navigation.kind}`);
    expect(navigation.url.startsWith("data:text/html")).toBe(true);
    return decodeURIComponent(navigation.url);
  };

  it("refuses each of t3flare's reserved ports with a page naming it, routed or not, and at the entrypoint", () => {
    for (const routed of [[], [8080, 17_781]]) {
      expect(pageOf(previewNavigation("http://localhost:8080/", browser(routed)))).toContain(
        "Port 8080 is reserved by t3flare for computerd",
      );
      expect(pageOf(previewNavigation("http://127.0.0.1:17781/mcp", browser(routed)))).toContain(
        "Port 17781 is reserved by t3flare for the MCP bridge",
      );
    }
    expect(containerPreviewPortOf(new URL("http://4200.t3flare.internal/"))).toBe(4200);
    expect(containerPreviewPortOf(new URL("http://8080.t3flare.internal/"))).toBeUndefined();
    expect(containerPreviewPortOf(new URL("http://17781.t3flare.internal/"))).toBeUndefined();
    expect(containerPreviewPortOf(new URL("http://99999.t3flare.internal/"))).toBeUndefined();
    expect(containerPreviewPortOf(new URL("https://4200.t3flare.internal/"))).toBeUndefined();
  });

  it("configured preview URLs are taken only on loopback: metadata, private IPs and file URLs are never probed", () => {
    expect(
      normalizeConfiguredUrls([
        "http://localhost:5173/",
        "http://0.0.0.0:3000/x",
        "https://example.com/",
        "http://169.254.169.254/",
        "http://10.0.0.1/",
        "file:///etc/passwd",
        "nonsense",
      ]),
    ).toEqual(["http://localhost:5173/", "http://localhost:3000/x"]);
  });
});

const scan = (listeners: PortScan["listeners"], computerd: number | null = 7): PortScan => ({
  computerd,
  listeners,
  table: [],
});
const listener = (over: Partial<PortScan["listeners"][number]>): PortScan["listeners"][number] => ({
  port: 5173,
  host: "0.0.0.0",
  pid: 100,
  pgid: 100,
  comm: "node",
  exec: null,
  thread: null,
  ...over,
});

const LOOKUPS: Lookups = {
  terminal: (key) =>
    ({
      "term-a": { workspace: "ws-a", owner: { threadId: "thread-a", terminalId: "default" } },
      "term-b": { workspace: "ws-b", owner: { threadId: "thread-b", terminalId: "default" } },
      "term-unnamed": { workspace: "ws-a", owner: undefined },
    })[key],
  process: (key) =>
    ({
      "proc-a": { workspace: "ws-a", thread: "thread-a" },
      "proc-b": { workspace: "ws-b", thread: "thread-b" },
    })[key],
  threadWorkspace: (thread) => ({ "thread-a": "ws-a", "thread-b": "ws-b" })[thread],
};

describe("port discovery isolation and signal safety (review M7)", () => {
  it("ignores unattributed servers, computerd, and markers naming another Workspace's terminal, process or thread", () => {
    const servers = serversOf(
      "ws-a",
      scan([
        listener({ exec: null }),
        listener({ port: 8080, pid: 7, comm: "computerd" }),
        listener({ port: 9000, pid: 7, exec: "term-a" }),
        listener({ port: 3000, exec: "term-b" }),
        listener({ port: 3001, exec: "proc-b" }),
        listener({ port: 4173, exec: "exec-1", thread: "thread-b" }),
        listener({ port: 4321, exec: "exec-2", thread: "no-such-thread" }),
        listener({ port: 5174, exec: "term-unnamed" }),
      ]),
      LOOKUPS,
    );
    expect(servers).toEqual([]);
  });

  it("refuses to signal group 1 or a malformed group", () => {
    expect(stopGroupArgv(1, [1], 3000)).toEqual([]);
    expect(stopGroupArgv(0, [], 3000)).toEqual([]);
    expect(stopGroupArgv(1.5, [], 3000)).toEqual([]);
    expect(stopGroupArgv(42, [42, -1, 43], 3000).slice(3)).toEqual(["t3flare-stop", "42", "30", "42", "43"]);
  });
});

describe("the ServerBrowserContexts Shadow (U59)", () => {
  it("exports what stock exports, and the class has stock's public methods", () => {
    expect(Object.keys(Shadow)).toEqual(expect.arrayContaining(Object.keys(Stock)));
    const methods = (prototype: object) =>
      Object.getOwnPropertyNames(prototype).filter(
        (name) =>
          name !== "constructor" && typeof Object.getOwnPropertyDescriptor(prototype, name)?.value === "function",
      );
    const stock = methods(Stock.ServerBrowserContexts.prototype).filter(
      (name) =>
        ![
          "chromium",
          "fs",
          "launchOptions",
          "launch",
          "sharedBrowser",
          "sharedContext",
          "retireWhenIdle",
          "retire",
          "createContext",
          "profileDirectory",
          "dispose",
        ].includes(name),
    );
    expect(methods(Shadow.ServerBrowserContexts.prototype)).toEqual(expect.arrayContaining(stock));
  });
});

describe("preview browser session and download edge cases", () => {
  it("forgets only the stale session that failed, not a newer shared session", async () => {
    const socket = () => ({
      accept: () => undefined,
      send: () => undefined,
      close: () => undefined,
      addEventListener: () => undefined,
    });
    const connection = (sessionId: string) => ({
      sessionId,
      webSocket: { fetch: async () => ({ webSocket: socket() }) },
    });
    const stale: Array<(error: Error) => void> = [];
    let launches = 0;
    const binding = {
      launch: async () => connection(`S${++launches}`),
      connectSession: async (sessionId: string) => {
        if (sessionId === "S1") {
          await new Promise<void>((_, reject) => {
            stale.push(reject);
          });
        }
        return {
          webSocket: { fetch: async () => ({ webSocket: socket() }) },
        };
      },
      closeSession: async () => undefined,
    };
    const opened: Array<string> = [];
    const closed: Array<string> = [];
    const store: PreviewStore = {
      sessionOpened: (record) => void opened.push(record.id),
      sessionClosed: (id) => void closed.push(id),
      sessions: () => [],
      profile: () => undefined,
      saveProfile: () => undefined,
      clearProfile: () => undefined,
    };
    const deps: HtmlBrowserDeps = { binding: () => binding as never, store: () => store };
    const browser = new SharedHtmlBrowser();
    const first = await browser.connect(deps);
    first.release();

    const a = browser.connect(deps);
    const b = browser.connect(deps);
    for (let attempt = 0; attempt < 20 && stale.length < 2; attempt++)
      await new Promise((resolve) => setTimeout(resolve, 0));
    expect(stale).toHaveLength(2);
    stale.shift()!(new Error("S1 is gone"));
    const connectionA = await a;
    stale.shift()!(new Error("S1 is gone"));
    const connectionB = await b;
    expect(launches).toBe(2);
    expect(opened).toEqual(["S1", "S2"]);
    expect(closed).toEqual(["S1"]);
    connectionA.release();
    connectionB.release();
  });

  it("throws on same-origin HTTP error responses when downloading from a page", async () => {
    const originalFetch = globalThis.fetch;
    const page = {
      evaluate: async (fn: (arg: unknown) => Promise<unknown>, arg: unknown) => fn(arg),
    } as never;
    const response = (status: number, ok: boolean, body: string) => ({
      ok,
      status,
      type: "basic",
      arrayBuffer: async () => new TextEncoder().encode(body).buffer,
    });
    try {
      globalThis.fetch = (async () => response(404, false, "not found")) as unknown as typeof fetch;
      await expect(Shadow.fetchFromPage(page, "https://example.test/missing")).rejects.toThrow("HTTP 404");
      globalThis.fetch = (async () => response(200, true, "ok")) as unknown as typeof fetch;
      const bytes = await Shadow.fetchFromPage(page, "https://example.test/file");
      expect(new TextDecoder().decode(bytes)).toBe("ok");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
