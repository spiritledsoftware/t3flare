import { describe, expect, it } from "vitest";
import {
  boundStructuredText,
  fitWindowedOutput,
  selectLines,
  STRUCTURED_MAX_BYTES,
} from "../../src/extensions/web/output.ts";
import { DEFAULT_TOOL_OUTPUT_LIMITS } from "../../src/extensions/toolOutput.ts";

const { maxBytes: OUTPUT_MAX_BYTES } = DEFAULT_TOOL_OUTPUT_LIMITS;

const lines = (count: number, make = (index: number) => `line ${index + 1}`): string =>
  Array.from({ length: count }, (_, index) => make(index)).join("\n");

const bytes = (text: string): number => new TextEncoder().encode(text).length;

/** A window over a whole text, as a fetch without `offset`/`limit` has. */
const whole = (text: string) => ({ firstLine: 1, totalLines: text.split("\n").length });

describe("fitWindowedOutput", () => {
  it("cuts at the byte limit with the note inside the limit, counting multibyte text", () => {
    const text = lines(1000, (index) => `日本語の行 ${index}: ${"é".repeat(60)}`);
    const out = fitWindowedOutput(text, whole(text));

    expect(out.truncated).toBe(true);
    expect(bytes(out.content)).toBeLessThanOrEqual(OUTPUT_MAX_BYTES);
    expect(out.content).toMatch(/Use offset=\d+ to continue\.\]$/);
  });

  it("pages through a long page with the notes' offsets and sees every line exactly once", () => {
    const text = lines(7000, (index) => `row ${index + 1} ${"x".repeat(index % 40)}`);
    const total = text.split("\n").length;
    const seen: string[] = [];
    let offset = 1;

    while (offset <= total) {
      const selected = selectLines(text, offset, undefined);

      expect(selected).toBeDefined();

      const out = fitWindowedOutput(selected?.text ?? "", selected?.window ?? whole(text));
      const next = /Use offset=(\d+) to continue\.\]$/.exec(out.content);

      const body = next === null ? out.content : out.content.slice(0, out.content.lastIndexOf("\n\n[Showing"));

      seen.push(...body.split("\n"));
      offset = next === null ? total + 1 : Number(next[1]);
    }

    expect(seen).toEqual(text.split("\n"));
  });

  it("shows the start of a first line that is over the byte limit, and where to read on", () => {
    const text = `${"x".repeat(OUTPUT_MAX_BYTES * 2)}\nsecond`;
    const out = fitWindowedOutput(text, whole(text));

    expect(out.truncated).toBe(true);
    expect(bytes(out.content)).toBeLessThanOrEqual(OUTPUT_MAX_BYTES);
    expect(out.content.startsWith("xxxx")).toBe(true);
    expect(out.content).toMatch(
      /Line 1 is longer than the 50 KiB output limit.*Use offset=2 to continue after it\.\]$/,
    );
  });
});

describe("boundStructuredText", () => {
  it("cuts at 1 MiB of JSON on a character boundary, escapes counted (SPI-1362)", () => {
    const text = "é".repeat(STRUCTURED_MAX_BYTES);
    const bounded = boundStructuredText(text);

    expect(bounded.truncated).toBe(true);
    expect(bytes(bounded.content)).toBeLessThanOrEqual(STRUCTURED_MAX_BYTES);
    const controls = boundStructuredText("\u0001".repeat(STRUCTURED_MAX_BYTES));
    expect(bytes(JSON.stringify(controls.content))).toBeLessThanOrEqual(STRUCTURED_MAX_BYTES + 2);
    expect(bounded.content).not.toContain("\ufffd");
    expect(boundStructuredText("small")).toEqual({ content: "small", truncated: false });
  });
});
