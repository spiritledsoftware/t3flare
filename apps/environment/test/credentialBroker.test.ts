// Credential broker security & concurrency invariants: single-flight refresh, persist-before-return crash safety
// for rotated refresh tokens, sign-out revoking in-flight exchange/refresh grants even when beforeRevoke throws,
// credentials-key enforcement, and zero secret leakage in storage/logs.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { type CredentialBroker, credentialBroker } from "../src/credentials/broker.ts";
import { chatgptSignIn } from "../src/credentials/chatgpt.ts";
import { sealedStore } from "../src/credentials/sealed.ts";
import { type FakeOpenAI, fakeOpenAI, gate } from "./fixtures/fakeOpenAIAuth.ts";

const KEY = "d".repeat(64);
const HOUR = 3_600_000;

const memory = () => {
  const map = new Map<string, unknown>();
  let failPut: ((key: string) => boolean) | undefined;
  return {
    map,
    failWhen: (test: ((key: string) => boolean) | undefined) => void (failPut = test),
    get: <T>(key: string) => map.get(key) as T | undefined,
    put: <T>(key: string, value: T) => {
      if (failPut?.(key) === true) throw new Error("storage write failed");
      map.set(key, structuredClone(value));
    },
    delete: (key: string) => map.delete(key),
  };
};

let logged: Array<string> = [];
beforeEach(() => {
  logged = [];
  for (const level of ["log", "warn", "error", "info"] as const)
    vi.spyOn(console, level).mockImplementation(
      (...args: Array<unknown>) => void logged.push(args.map(String).join(" ")),
    );
});
afterEach(() => vi.restoreAllMocks());

const setup = async (options: { readonly credentialsKey?: string } = {}) => {
  let clock = 1_000_000;
  const now = () => clock;
  const vendor = await fakeOpenAI({ now });
  const kv = memory();
  const broker = credentialBroker({
    kv,
    sealed: sealedStore(kv, options.credentialsKey ?? KEY, now),
    vendors: { chatgpt: chatgptSignIn({ fetch: vendor.fetch, now }) },
    now,
  });
  return { kv, vendor, broker, advance: (ms: number) => void (clock += ms) };
};

const signIn = async (broker: CredentialBroker, vendor: FakeOpenAI) => {
  const { authorizeUrl } = await broker.start("chatgpt", "chatgpt");
  return broker.complete("chatgpt", vendor.approve(authorizeUrl, { sub: "user-7", email: "owner@example.com" }));
};

const scan = (kv: ReturnType<typeof memory>, vendor: FakeOpenAI) => {
  const stored = JSON.stringify([...kv.map.entries()]);
  const output = logged.join("\n");
  for (const token of vendor.secrets()) {
    expect(stored).not.toContain(token);
    expect(output).not.toContain(token);
  }
};

describe("Credential broker security & concurrency", () => {
  it("refreshes once across concurrent callers, enforces persist-before-return crash safety, and refuses bad keys", async () => {
    const { kv, vendor, broker, advance } = await setup();
    await signIn(broker, vendor);
    const first = await broker.access("chatgpt");
    advance(HOUR - 60_000);

    const slow = gate();
    vendor.options.refreshGate = slow.opened;
    vendor.options.onRefresh = slow.reached;
    const asks = Promise.all(Array.from({ length: 5 }, () => broker.access("chatgpt")));
    await slow.arrived;
    slow.open();
    const answers = await asks;
    expect(vendor.counts.refreshes).toBe(1);
    const tokens = new Set(answers.map((a) => (a.ok ? a.accessToken : "refused")));
    expect(tokens.size).toBe(1);
    expect(tokens.has(first.ok ? first.accessToken : "")).toBe(false);

    // Crash safety: if persisting the rotated refresh token fails, caller never receives the new access token.
    advance(HOUR);
    kv.failWhen((key) => key.includes("endpoint/chatgpt/oauth"));
    const failed = await broker.access("chatgpt");
    expect(failed).toMatchObject({ ok: false, signedOut: false });
    expect(JSON.stringify(failed)).not.toContain(vendor.accessTokens.at(-1)!);
    kv.failWhen(undefined);
    scan(kv, vendor);

    const bad = await setup({ credentialsKey: "short" });
    await expect(bad.broker.start("chatgpt", "chatgpt")).rejects.toThrow(/credentials key/);
  });

  it("revokes fresh grants overtaken by sign-out during exchange or refresh, even when beforeRevoke throws", async () => {
    const c1 = await setup();
    const s1 = await c1.broker.start("chatgpt", "chatgpt");
    const exGate = gate();
    c1.vendor.options.exchangeGate = exGate.opened;
    c1.vendor.options.onExchange = exGate.reached;
    const completing = c1.broker.complete("chatgpt", c1.vendor.approve(s1.authorizeUrl));
    await exGate.arrived;
    expect(await c1.broker.signOut("chatgpt")).toEqual({ signedOut: false, revoked: false });
    exGate.open();
    expect(await completing).toMatchObject({ ok: false });
    expect(await c1.broker.read("chatgpt")).toBeUndefined();
    expect(c1.vendor.revoked.has(c1.vendor.currentRefresh()!)).toBe(true);
    scan(c1.kv, c1.vendor);

    const c2 = await setup();
    await signIn(c2.broker, c2.vendor);
    c2.advance(HOUR);
    const refGate = gate();
    c2.vendor.options.refreshGate = refGate.opened;
    c2.vendor.options.onRefresh = refGate.reached;
    const refreshing = c2.broker.access("chatgpt");
    await refGate.arrived;
    let removedBeforeHook = false;
    const out = c2.broker.signOut("chatgpt", {
      beforeRevoke: async () => {
        removedBeforeHook = (await c2.broker.read("chatgpt")) === undefined;
        throw new Error("a Session broke");
      },
    });
    refGate.open();
    await refreshing;
    expect(await out).toEqual({ signedOut: true, revoked: true });
    expect(removedBeforeHook).toBe(true);
    expect(c2.vendor.revoked.has(c2.vendor.currentRefresh()!)).toBe(true);
    scan(c2.kv, c2.vendor);
  });
});
