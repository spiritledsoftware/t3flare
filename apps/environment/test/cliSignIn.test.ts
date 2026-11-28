// Unit tests for the sealed CLI sign-in store (ADR-0051 §2, SPI-1461).
import { describe, expect, it } from "vitest";

import {
  cliSignInRecordName,
  cliSignInStore,
  MAX_CLI_SIGN_IN_BYTES,
  MAX_CLI_SIGN_IN_HINT_LENGTH,
  MAX_CLI_SIGN_IN_KEY_LENGTH,
} from "../src/credentials/cliSignIn.ts";
import { CredentialsKeyMissing, sealedStore } from "../src/credentials/sealed.ts";

const KEY = "a".repeat(64);
const OTHER_KEY = "b".repeat(64);

const memory = () => {
  const map = new Map<string, unknown>();
  return {
    map,
    get: <T>(key: string) => map.get(key) as T | undefined,
    put: <T>(key: string, value: T) => void map.set(key, structuredClone(value)),
    delete: (key: string) => map.delete(key),
  };
};

const toBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
};

describe("cliSignInStore", () => {
  it("round-trips opaque file bundles encrypted at rest with secret-free DO KV metadata", async () => {
    const kv = memory();
    let tick = 10_000;
    const store = cliSignInStore({ kv, sealed: sealedStore(kv, KEY, () => tick), now: () => tick });
    const secretPayload = JSON.stringify({ access_token: "ya29.secret-token-value", refresh_token: "1//refresh-xyz" });

    expect(store.has("antigravity", "default")).toBe(false);
    expect(store.status("antigravity", "default")).toEqual({
      driver: "antigravity",
      instanceId: "default",
      signedIn: false,
      signedInAt: null,
      updatedAt: null,
      fileCount: 0,
      totalBytes: 0,
      accountHint: null,
      mode: null,
    });

    const saved = await store.save(
      "antigravity",
      "default",
      {
        files: {
          ".gemini/oauth_creds.json": btoa(secretPayload),
          "./.gemini//google_accounts.json": btoa('{"active":"owner@example.com"}'),
        },
      },
      { accountHint: "owner@example.com", mode: "oauth-personal" },
    );

    expect(saved).toEqual({
      driver: "antigravity",
      instanceId: "default",
      signedIn: true,
      signedInAt: 10_000,
      updatedAt: 10_000,
      fileCount: 2,
      totalBytes: secretPayload.length + '{"active":"owner@example.com"}'.length,
      accountHint: "owner@example.com",
      mode: "oauth-personal",
    });
    expect(store.has("antigravity", "default")).toBe(true);

    // No plaintext secret anywhere in DO KV storage
    const serializedKv = JSON.stringify([...kv.map.entries()]);
    expect(serializedKv).not.toContain("ya29.secret-token-value");
    expect(serializedKv).not.toContain("1//refresh-xyz");
    expect(serializedKv).toContain(cliSignInRecordName("antigravity", "default"));

    // Loaded bundle has normalized paths and exact opaque base64 contents
    const loaded = await store.load("antigravity", "default");
    expect(loaded).toEqual({
      files: {
        ".gemini/oauth_creds.json": btoa(secretPayload),
        ".gemini/google_accounts.json": btoa('{"active":"owner@example.com"}'),
      },
    });

    // Updating preserves signedInAt and bumps updatedAt
    tick = 25_000;
    const updated = await store.save("antigravity", "default", {
      files: { ".gemini/oauth_creds.json": btoa('{"rotated":true}') },
    });
    expect(updated.signedInAt).toBe(10_000);
    expect(updated.updatedAt).toBe(25_000);
    expect(updated.accountHint).toBe("owner@example.com");
    expect(updated.mode).toBe("oauth-personal");
  });

  it("isolates records by driver and instanceId using AAD and supports list/filter/delete", async () => {
    const kv = memory();
    const store = cliSignInStore({ kv, sealed: sealedStore(kv, KEY, () => 1_000), now: () => 1_000 });

    await store.save(
      "antigravity",
      "work",
      { files: { "oauth_creds.json": btoa("ag-work") } },
      { mode: "oauth-business" },
    );
    await store.save("antigravity", "personal", { files: { "oauth_creds.json": btoa("ag-personal") } });
    await store.save("claude", "default", { files: { ".credentials.json": btoa("claude-secret") } });

    expect(store.list().map((s) => `${s.driver}/${s.instanceId}`)).toEqual([
      "antigravity/personal",
      "antigravity/work",
      "claude/default",
    ]);
    expect(store.list("antigravity").map((s) => s.instanceId)).toEqual(["personal", "work"]);
    expect(store.list("claude").map((s) => s.instanceId)).toEqual(["default"]);

    // Moving a sealed record to another driver/instance fails AAD verification
    const srcKey = `t3flare/sealed/${cliSignInRecordName("claude", "default")}`;
    const dstKey = `t3flare/sealed/${cliSignInRecordName("antigravity", "stolen")}`;
    kv.map.set(dstKey, kv.map.get(srcKey));
    expect(await store.load("antigravity", "stolen")).toBeUndefined();

    // Deleting removes both sealed record and metadata cleanly
    expect(store.delete("antigravity", "work")).toBe(true);
    expect(store.delete("antigravity", "work")).toBe(false);
    expect(store.has("antigravity", "work")).toBe(false);
    expect(await store.load("antigravity", "work")).toBeUndefined();
    expect(store.status("antigravity", "work").signedIn).toBe(false);
    expect(store.list("antigravity").map((s) => s.instanceId)).toEqual(["personal"]);
  });

  it("enforces path validation, 1 MiB byte cap, and credentials key requirements", async () => {
    const kv = memory();
    const store = cliSignInStore({ kv, sealed: sealedStore(kv, KEY, () => 1_000), now: () => 1_000 });

    // Reject path traversal, absolute paths, null bytes, backslashes, bad segments
    await expect(store.save("antigravity", "default", { files: { "../escape.json": btoa("x") } })).rejects.toThrow(
      /\.\./,
    );
    await expect(store.save("antigravity", "default", { files: { "/etc/passwd": btoa("x") } })).rejects.toThrow(
      /relative/,
    );
    await expect(store.save("antigravity", "default", { files: { "bad\0name": btoa("x") } })).rejects.toThrow(
      /null|control/,
    );
    await expect(store.save("antigravity", "default", { files: { "a\\b": btoa("x") } })).rejects.toThrow(/forward/);
    await expect(store.save("../bad", "default", { files: { "a.json": btoa("x") } })).rejects.toThrow(/driver/);
    await expect(store.save("antigravity", "a/b", { files: { "a.json": btoa("x") } })).rejects.toThrow(/instanceId/);
    await expect(
      store.save("antigravity", "default", { files: JSON.parse('{"__proto__":"eA=="}') as Record<string, string> }),
    ).rejects.toThrow(/__proto__/);
    await expect(store.save("antigravity", "default", { files: { ["sub/__proto__"]: btoa("x") } })).rejects.toThrow(
      /__proto__/,
    );
    await expect(
      store.save("a".repeat(MAX_CLI_SIGN_IN_KEY_LENGTH + 1), "default", { files: { "a.json": btoa("x") } }),
    ).rejects.toThrow(/MAX_CLI_SIGN_IN_KEY_LENGTH/);
    await expect(
      store.save(
        "antigravity",
        "default",
        { files: { "a.json": btoa("x") } },
        { accountHint: "h".repeat(MAX_CLI_SIGN_IN_HINT_LENGTH + 1) },
      ),
    ).rejects.toThrow(/MAX_CLI_SIGN_IN_HINT_LENGTH/);

    // Exactly 1 MiB succeeds and round-trips cleanly
    const exactOneMib = toBase64(new Uint8Array(MAX_CLI_SIGN_IN_BYTES).fill(0x41));
    const ok = await store.save("antigravity", "big", { files: { "blob.bin": exactOneMib } });
    expect(ok.totalBytes).toBe(MAX_CLI_SIGN_IN_BYTES);
    expect((await store.load("antigravity", "big"))?.files["blob.bin"]).toBe(exactOneMib);

    // 1 MiB + 1 byte is rejected
    const overOneMib = toBase64(new Uint8Array(MAX_CLI_SIGN_IN_BYTES + 1).fill(0x41));
    await expect(store.save("antigravity", "too-big", { files: { "blob.bin": overOneMib } })).rejects.toThrow(
      /MAX_CLI_SIGN_IN_BYTES/,
    );
    expect(store.has("antigravity", "too-big")).toBe(false);

    // Missing credentials key refuses to save
    const noKey = cliSignInStore({ kv: memory(), sealed: sealedStore(memory(), undefined) });
    expect(noKey.available).toBe(false);
    await expect(noKey.save("claude", "default", { files: { ".credentials.json": btoa("x") } })).rejects.toBeInstanceOf(
      CredentialsKeyMissing,
    );

    // Inspect reports readable=false when key rotates
    const rotated = cliSignInStore({ kv, sealed: sealedStore(kv, OTHER_KEY) });
    expect(await rotated.inspect("antigravity", "big")).toMatchObject({ signedIn: true, readable: false });
    expect(await store.inspect("antigravity", "big")).toMatchObject({ signedIn: true, readable: true });
  });
});
