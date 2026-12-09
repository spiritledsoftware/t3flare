import { JSON_ESCAPE_MAX_BYTES, SESSION_ROW_BYTES, SESSION_ROW_ENVELOPE_BYTES } from "@t3flare/session-protocol";
import { describe, expect, it } from "vitest";

import {
  applyChange,
  applyMcpChange,
  applyToolsChange,
  DO_VALUE_BYTES,
  EMPTY_HARNESS,
  MAX_TOOL_OUTPUT_KIB,
  resolveHarness,
  SETTINGS_SERVER,
  type StoredHarness,
  withoutQuery,
} from "./index.ts";

describe("Harness security & storage invariants", () => {
  it("rejects locked extensions, prototype keys, and Settings-server limits on Direct servers", () => {
    expect(applyChange(EMPTY_HARNESS, { extension: "permissions", enabled: false })).toMatchObject({ ok: false });
    expect(applyChange(EMPTY_HARNESS, { extension: "codemode", settings: { constructor: 1 } })).toMatchObject({
      ok: false,
    });
    expect(
      applyMcpChange(EMPTY_HARNESS, { op: "server", server: SETTINGS_SERVER, limits: JSON.parse('{"__proto__":1}') }),
    ).toMatchObject({ ok: false });

    const withLegacyDirect = {
      ...EMPTY_HARNESS,
      mcp: {
        servers: { fixture: { kind: "direct", enabled: true, exposure: "deferred" } },
      },
    } as unknown as StoredHarness;
    expect(applyMcpChange(withLegacyDirect, { op: "server", server: "fixture", limits: { strikes: 2 } })).toMatchObject(
      {
        ok: false,
      },
    );

    const applied = applyToolsChange(EMPTY_HARNESS, { t3: { tools: JSON.parse('{"__proto__":"hidden"}') } });
    if (!applied.ok) throw new Error(applied.error);
    expect(Object.hasOwn(resolveHarness(applied.harness).t3.tools, "__proto__")).toBe(true);
  });

  it("enforces DO_VALUE_BYTES and keeps MAX_TOOL_OUTPUT_KIB within half a Session row under worst-case JSON escaping", () => {
    expect(
      applyChange(EMPTY_HARNESS, {
        extension: "guardian",
        settings: { policy: "x".repeat(Math.ceil(DO_VALUE_BYTES / 3) + 1) },
      }),
    ).toMatchObject({ ok: false });

    expect(MAX_TOOL_OUTPUT_KIB * 1024 * JSON_ESCAPE_MAX_BYTES).toBeLessThanOrEqual(
      (SESSION_ROW_BYTES - SESSION_ROW_ENVELOPE_BYTES) / 2,
    );
    expect((MAX_TOOL_OUTPUT_KIB + 1) * 1024 * JSON_ESCAPE_MAX_BYTES).toBeGreaterThan(
      (SESSION_ROW_BYTES - SESSION_ROW_ENVELOPE_BYTES) / 2,
    );
  });

  it("withoutQuery strips query and fragment secrets from valid and unparseable URLs", () => {
    expect(withoutQuery("https://mcp.example/mcp?connection=conn_1&key=s3cr3t#frag")).toBe("https://mcp.example/mcp");
    expect(withoutQuery("https://h:99999/p?key=x")).toBe("https://h:99999/p");
    expect(withoutQuery("https://?key=s3cr3t")).toBe("https://");
    expect(withoutQuery("https://h:99999/p#key=x?y")).toBe("https://h:99999/p");
    expect(withoutQuery("not a url ?key=x")).toBe("not a url ");
  });
});
