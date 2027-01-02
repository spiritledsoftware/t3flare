// DoS / pathological HTML nesting guards for the Worker-side HTML converter.
import { describe, expect, it } from "vitest";
import { convertContent, type WebFetchFormat } from "../../src/extensions/web/content.ts";
import {
  htmlToMarkdown,
  MARKDOWN_MAX_OUTPUT_CHARS,
  MAX_FRAMES,
  MAX_SPANS,
} from "../../src/extensions/web/html-markdown.ts";
import { HtmlTooDeepError, MAX_HTML_DEPTH } from "../../src/extensions/web/html-parse.ts";

const page = (html: string, format: WebFetchFormat): string => convertContent(html, "text/html", format);

describe("HTML converter DoS guards", () => {
  it.each(["markdown", "text"] as const)(
    "bounds nested block quotes without quadratic blowup in %s format",
    (format) => {
      const html = `${"<blockquote><p>line</p>".repeat(1_000)}end${"</blockquote>".repeat(1_000)}`;
      const output = page(html, format);
      expect(output.length).toBeLessThan(500_000);
      expect(output).toContain("end");
    },
  );

  it("caps nested inline spans in linear time without losing text", () => {
    const output = htmlToMarkdown(`${"<b>".repeat(1_000)}deep text${"</b>".repeat(1_000)} after`);
    expect(output).toBe(`${"**".repeat(MAX_SPANS)}deep text${"**".repeat(MAX_SPANS)} after`);
  });

  it("refuses an unclosed-element bomb beyond MAX_HTML_DEPTH", () => {
    const bomb = `<main>${"<div>".repeat(MAX_HTML_DEPTH + 100)}text`;
    expect(() => page(bomb, "markdown")).toThrow(HtmlTooDeepError);
  });

  it("keeps a space across `<br>` inside an inline span or heading, and a hard break outside", () => {
    expect(htmlToMarkdown("<strong>a<br>b</strong>")).toBe("**a b**");
    expect(htmlToMarkdown("<h1>a<br>b</h1>")).toBe("# a b");
    expect(htmlToMarkdown("<p>a<br>b</p>")).toBe("a  \nb");
  });

  it("fails rather than exceed the output limit on amplified quotes", () => {
    const chunk = `<p>${"x".repeat(20_000)}</p>`;
    const count = Math.ceil(MARKDOWN_MAX_OUTPUT_CHARS / 20_000) + 10;
    const html = `${"<blockquote>".repeat(MAX_FRAMES)}${chunk.repeat(count)}`;
    expect(() => htmlToMarkdown(html)).toThrow(/too large/);
  });
});
