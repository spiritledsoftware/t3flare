// Terminal OSC marker parser: strips busy/prompt markers across arbitrary chunk boundaries while preserving other ANSI/OSC escapes.
import { MARK_BUSY, MARK_PROMPT, scanMarkers } from "@t3flare/sandbox-image/terminal";
import { describe, expect, it } from "vitest";

describe("scanMarkers", () => {
  it("strips markers across chunk boundaries while passing other ANSI/OSC sequences through", () => {
    expect(scanMarkers("", `ls${MARK_BUSY}a b\r\n${MARK_PROMPT}$ `)).toEqual({
      text: "lsa b\r\n$ ",
      busy: false,
      prompts: 1,
      carry: "",
    });
    const first = scanMarkers("", `out${MARK_PROMPT.slice(0, 4)}`);
    expect(first).toMatchObject({ text: "out", prompts: 0, carry: MARK_PROMPT.slice(0, 4) });
    expect(scanMarkers(first.carry, `${MARK_PROMPT.slice(4)}$ `)).toEqual({
      text: "$ ",
      busy: false,
      prompts: 1,
      carry: "",
    });
    const other = "\x1b[1;34mblue\x1b[0m \x1b]0;title\x07 \x1b]6973;x\x07";
    expect(scanMarkers("", other).text).toBe(other);
  });
});
