/**
 * The pages t3flare declines unseen, and the ones it shows: golden lists, since a miss in either is a server sending
 * the owner somewhere it should not, or a page the owner is never shown.
 */
import * as Result from "effect/Result";
import { describe, expect, it } from "vitest";
import { checkElicitationUrl, registrableDomain } from "./elicitation-url.ts";

const OWN = new Set(["t3flare.example.com", "t3flare-dev.example.workers.dev"]);

const own = (host: string) => OWN.has(host) || host === "example.app" || host.endsWith(".example.app");

const problemOf = (url: string) => {
  const checked = checkElicitationUrl(url, own);

  return Result.isFailure(checked) ? checked.failure : undefined;
};

describe("the pages declined unseen", () => {
  it.each([
    ["http://example.com/auth", "the page isn't served over HTTPS"],
    ["ftp://example.com/auth", "the page isn't served over HTTPS"],
    ["javascript:alert(1)", "the page isn't served over HTTPS"],
    ["https://user@example.com/auth", "the address has a username or password in it"],
    ["https://user:secret@example.com/", "the address has a username or password in it"],
    ["https://:secret@example.com/", "the address has a username or password in it"],
  ])("%s", (url, reason) => {
    expect(problemOf(url)).toEqual({ kind: "declined", reason });
  });

  it.each([
    "https://localhost/auth",
    "https://db.internal/",
    "https://127.0.0.1/",
    "https://[::1]/",
    "https://2130706433/",
    "https://10.0.0.1/",
    "https://169.254.169.254/latest/meta-data",
    "https://[fe80::1]/",
    "https://100.64.0.1/",
    "https://[fc00::1]/",
    "https://[::ffff:127.0.0.1]/",
    "https://[64:ff9b::192.168.0.1]/",
  ])("%s is local or private", (url) => {
    expect(problemOf(url)).toEqual({
      kind: "declined",
      reason: "the page is on a local or private address",
    });
  });

  it.each(["https://t3flare.example.com/oauth/mcp/start"])("%s is one of t3flare's own hosts", (url) => {
    expect(problemOf(url)).toEqual({
      kind: "declined",
      reason: "the page is on one of t3flare's own hosts",
    });
  });

  it.each(["", "not a url", "https://", "https://exa mple.com/", "//example.com/"])("%j is malformed", (url) => {
    expect(problemOf(url)).toMatchObject({ kind: "malformed" });
  });

  it("takes an address of any length", () => {
    expect(problemOf(`https://example.com/?q=${"a".repeat(100_000)}`)).toBeUndefined();
  });
});

describe("the pages shown and homograph / PSL checks", () => {
  it("allows valid public addresses and normalizes host/domain", () => {
    for (const url of [
      "https://example.com/authorize?client=1#top",
      "https://172.15.0.1/",
      "https://172.32.0.1/",
      "https://100.63.255.255/",
      "https://100.128.0.1/",
      "https://localhost.example.com/",
    ]) {
      expect(problemOf(url), url).toBeUndefined();
    }
    const checked = checkElicitationUrl("https://Auth.Example.COM/a b?x=1", own);
    expect(Result.isSuccess(checked) ? checked.success : undefined).toEqual({
      url: "https://auth.example.com/a%20b?x=1",
      host: "auth.example.com",
      domain: "example.com",
    });
  });

  it("warns on IDN and mixed-script homographs, and uses public-suffix registrable domains", () => {
    const idn = checkElicitationUrl("https://münchen.example/", own);
    const mixed = checkElicitationUrl("https://\u0430pple.com/", own); // Cyrillic `а`
    const plain = checkElicitationUrl("https://apple.com/", own);

    expect(Result.isSuccess(idn) ? idn.success : undefined).toMatchObject({
      host: "xn--mnchen-3ya.example",
      warning: "idn",
    });
    expect(Result.isSuccess(mixed) ? mixed.success : undefined).toMatchObject({ warning: "mixed_script" });
    expect(Result.isSuccess(plain) ? plain.success : undefined).not.toHaveProperty("warning");

    expect(registrableDomain("auth.example.co.uk")).toBe("example.co.uk");
    expect(registrableDomain("www.attacker.github.io")).toBe("attacker.github.io");
  });
});
