// Security invariants for blankSecrets (ADR-0047 §7): overlapping secrets, UTF-8 character boundaries, and
// secrets split across the tail-window head (both single-byte and multibyte, up to MAX_VARIABLE_VALUE_BYTES).
import { MAX_VARIABLE_VALUE_BYTES } from "@t3flare/harness-registry";
import { SECRET_MARGIN_BYTES } from "@t3flare/sandbox-image/containerSetup";
import { describe, expect, it } from "vitest";

import { blankSecrets } from "../src/workspace/containerSetup.ts";

describe("blankSecrets", () => {
  const tailOf = (whole: string, bytes: number) => whole.slice(Math.max(0, whole.length - bytes));
  const KEPT = 4 * 1024;
  const WINDOW = KEPT + SECRET_MARGIN_BYTES;

  it("blanks overlapping and adjacent secrets without leaking partial fragments or splitting UTF-8 characters", () => {
    expect(blankSecrets("ab abc abcd", ["abc", "abcd", ""], 100)).toBe("ab *** ***");
    expect(blankSecrets("xx abcdefgh yy", ["abc", "bcdefgh"], 100)).toBe("xx *** yy");
    expect(blankSecrets("aaaa-tok tok", ["aaa", "tok"], 100)).toBe("***-*** ***");
    expect(blankSecrets(`€${"x".repeat(9)}`, [], 10)).toBe("x".repeat(9));
    expect(SECRET_MARGIN_BYTES).toBeGreaterThanOrEqual(MAX_VARIABLE_VALUE_BYTES);
  });

  it("leaks no part of a long or repeated secret split at the window head or kept-part start", () => {
    const longSecret = `s3cr3t-${"Q".repeat(MAX_VARIABLE_VALUE_BYTES - 7)}`;
    const whole = Array.from({ length: 15 }, (_, i) => `line ${i}: token=${longSecret}\n`).join("");
    const shownLong = blankSecrets(tailOf(whole, WINDOW), [longSecret], KEPT);
    expect(shownLong).not.toMatch(/Q/);
    expect(shownLong).toBe("***\n");

    const token = `ghp_${"Z".repeat(36)}`;
    const lineOf = (pad: number) =>
      `+ curl -sf -H 'Authorization: Bearer ${token}' https://api.github.com/repos/me/dotfiles?q=${"1".repeat(pad)}\n`;
    const wholeOf = (line: string) => `${line.repeat(Math.ceil(WINDOW / line.length) + 10)}+ done\n`;
    const pad = Array.from({ length: 200 }, (_, at) => at).find((at) => {
      const line = lineOf(at);
      const into = (wholeOf(line).length - WINDOW) % line.length;
      return into > line.indexOf("ghp_") + 5 && into < line.indexOf("ghp_") + token.length - 5;
    })!;
    const window = wholeOf(lineOf(pad)).slice(wholeOf(lineOf(pad)).length - WINDOW);
    const shownToken = blankSecrets(window, [token], KEPT);
    expect(shownToken).not.toMatch(/Z|ghp_/);
    expect(new TextEncoder().encode(shownToken).length).toBeLessThanOrEqual(KEPT);

    // Secret crossing the kept part's start is blanked whole.
    const cross = "S".repeat(40);
    const shownCross = blankSecrets(`${"x".repeat(100)}${cross}${"y".repeat(KEPT - 20)}`, [cross], KEPT);
    expect(shownCross.startsWith("***y")).toBe(true);
    expect(shownCross).not.toMatch(/S/);
  });

  it("blanks a multibyte secret straddling the kept-window head when the cut falls mid-character", () => {
    const secret = "sécret-ü-值値";
    const log = `start\n${secret}${"é".repeat(16_381)}x`;
    const bytes = new TextEncoder().encode(log);
    const window = new TextDecoder().decode(bytes.slice(Math.max(0, bytes.length - (32 * 1024 + SECRET_MARGIN_BYTES))));
    const output = blankSecrets(window, [secret], 32 * 1024);
    for (const fragment of ["值", "値", "ü", "-", "\uFFFD"]) expect(output).not.toContain(fragment);
    expect(output.startsWith("***é")).toBe(true);
    expect(output.endsWith("éx")).toBe(true);
    expect(new TextEncoder().encode(output).length).toBeLessThanOrEqual(32 * 1024);
  });
});
