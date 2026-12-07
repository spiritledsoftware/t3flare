// DoS / pathological HTML nesting guards for the Worker-side HTML converter.
// @effect-diagnostics globalDate:off
import { describe, expect, it } from "vitest";
import { convertContent, type WebFetchFormat } from "../../src/extensions/web/content.ts";
import { htmlToMarkdown, MAX_FRAMES, MAX_SPANS } from "../../src/extensions/web/html-markdown.ts";
import { HtmlTooDeepError } from "../../src/extensions/web/html-parse.ts";

const page = (html: string, format: WebFetchFormat): string => convertContent(html, "text/html", format);

describe("HTML converter DoS guards", () => {
  const timed = (convert: () => string) => {
    const started = Date.now();
    const output = convert();
    return { output, ms: Date.now() - started };
  };

  it.each(["markdown", "text"] as const)(
    "bounds nested block quotes without quadratic blowup in %s format",
    (format) => {
      const html = `${"<blockquote><p>line</p>".repeat(1_000)}end${"</blockquote>".repeat(1_000)}`;
      const { output, ms } = timed(() => page(html, format));
      expect(output.length).toBeLessThan(500_000);
      expect(output).toContain("end");
      expect(ms).toBeLessThan(5_000);
    },
  );

  it("caps nested inline spans in linear time without losing text", () => {
    const { output, ms } = timed(() => htmlToMarkdown(`${"<b>".repeat(1_000)}deep text${"</b>".repeat(1_000)} after`));
    expect(output).toBe(`${"**".repeat(MAX_SPANS)}deep text${"**".repeat(MAX_SPANS)} after`);
    expect(ms).toBeLessThan(3_000);
  });

  it.each(["markdown", "text"] as const)("refuses a 1M unclosed-element bomb immediately in %s format", (format) => {
    const bomb = `<main>${"<div>".repeat(1_000_000)}text`;
    const started = Date.now();
    expect(() => page(bomb, format)).toThrow(HtmlTooDeepError);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("fails rather than exceed the output limit on amplified quotes", () => {
    const html = `${"<blockquote>".repeat(MAX_FRAMES)}${"<p>x</p>".repeat(400_000)}`;
    expect(() => htmlToMarkdown(html)).toThrow(/too large/);
  }, 60_000);
});
