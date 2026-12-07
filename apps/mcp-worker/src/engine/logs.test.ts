import { describe, expect, it } from "vitest";
import { callLogs, RAW_LOG_CHARACTERS, secretsOf } from "./logs.ts";

const collector = (tokens: ReadonlySet<string> = new Set()) => {
  let now = 0;

  return callLogs({ now: () => ++now, tokens: () => tokens });
};

describe("callLogs & secretsOf", () => {
  it("never leaks a truncated token split across the RAW_LOG_CHARACTERS boundary", () => {
    const token = "t".repeat(40);
    const logs = collector(new Set([token]));

    logs.hear({ level: "warning", data: `${"a".repeat(RAW_LOG_CHARACTERS - 20)}${token}` });
    const [entry] = logs.entries();
    expect(entry?.data).not.toContain("t");
    expect(entry?.data.length).toBeGreaterThan(RAW_LOG_CHARACTERS - 20 - 9 * token.length - 1);
  });

  it("extracts secrets from credential headers only (Bearer, Basic password, cookies, API keys)", () => {
    expect(
      secretsOf({
        kind: "http",
        conn: "c",
        name: "docs",
        url: "https://docs.example.test/mcp",
        redact: ["named-secret"],
        headers: {
          authorization: "Bearer abcdefgh",
          "Proxy-Authorization": `Basic ${btoa("user:pa:ss")}`,
          cookie: 'a=one-value; b="two-value"; c=xy',
          "X-Api-Key": "key-0123456789",
          "x-org": "acme",
          accept: "application/json",
        },
      }),
    ).toEqual(["named-secret", "abcdefgh", btoa("user:pa:ss"), "pa:ss", "one-value", "two-value", "key-0123456789"]);
  });
});
