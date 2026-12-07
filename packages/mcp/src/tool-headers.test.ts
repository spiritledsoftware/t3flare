/**
 * `xMcpHeaderProblems` (SEP-2243): the rules the SDK's `listTools` applies, which discovery applies to the core's list.
 */
import type * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";
import { xMcpHeaders } from "./tool-headers.ts";
import { xMcpHeaderProblems } from "./types.ts";

const objectWith = (properties: Schema.Json): Schema.Json => ({ type: "object", properties });

describe("xMcpHeaderProblems & xMcpHeaders (SEP-2243)", () => {
  it("refuses invalid HTTP tokens, duplicate case-insensitive headers, non-primitive types, and non-properties paths", () => {
    expect(xMcpHeaderProblems(objectWith({ a: { type: "string", "x-mcp-header": "" } }))).toHaveLength(1);
    expect(xMcpHeaderProblems(objectWith({ a: { type: "string", "x-mcp-header": "Bad Header" } }))).toHaveLength(1);
    expect(xMcpHeaderProblems(objectWith({ a: { type: "number", "x-mcp-header": "A" } }))).toHaveLength(1);
    expect(
      xMcpHeaderProblems(
        objectWith({
          a: { type: "string", "x-mcp-header": "Region" },
          b: { type: "string", "x-mcp-header": "region" },
        }),
      ),
    ).toEqual(["b: x-mcp-header 'region' is also declared as 'Region'"]);
    expect(
      xMcpHeaderProblems(
        JSON.parse(
          '{"type":"object","$defs":{"x":{"type":"string","x-mcp-header":"X"}},"anyOf":[{"properties":{"y":{"type":"string","x-mcp-header":"Y"}}}]}',
        ),
      ),
    ).toHaveLength(2);
  });

  it("encodes non-ASCII, empty, and whitespace-padded header values in RFC base64 framing", () => {
    const schema = objectWith({
      region: { type: "string", "x-mcp-header": "Region" },
      nested: { type: "object", properties: { count: { type: "integer", "x-mcp-header": "Count" } } },
    });
    expect(xMcpHeaders(schema, { region: "eu", nested: { count: 3 } })).toEqual({
      "Mcp-Param-Region": "eu",
      "Mcp-Param-Count": "3",
    });
    expect(xMcpHeaders(schema, { region: "é" })).toEqual({ "Mcp-Param-Region": "=?base64?w6k=?=" });
    expect(xMcpHeaders(schema, { region: "" })).toEqual({ "Mcp-Param-Region": "=?base64??=" });
    expect(xMcpHeaders(schema, { region: " eu" })).toEqual({ "Mcp-Param-Region": "=?base64?IGV1?=" });
  });
});
