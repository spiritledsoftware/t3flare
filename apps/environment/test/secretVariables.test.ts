// Secret Variables (ADR-0046): AES-GCM sealing and AAD name binding (`variableSeal.ts`).
import { EMPTY_ENVIRONMENT, type StoredEnvironment } from "@t3flare/harness-registry";
import { describe, expect, it } from "vitest";

import { valueSealer } from "../src/credentials/sealed.ts";
import { openVariables, readVariables, sealVariablesIn } from "../src/harness/variableSeal.ts";
import { CREDENTIALS_KEY } from "./settingsFixture.ts";

const SECRET = "npm_l1ve_s3cret_value";
const sealer = valueSealer(CREDENTIALS_KEY);
const plain = (name: string, value: string) => ({ name, value, secret: false });
const secret = (name: string, value: string) => ({ name, value, secret: true });
const kept = (name: string) => ({ name, value: "", secret: true, valueRedacted: true });

describe("sealing (variableSeal.ts)", () => {
  it("seals a secret's value: the stored change holds its sealed value and fingerprint, never the value", async () => {
    const sealed = await sealVariablesIn(
      { variables: [plain("A", "1"), secret("NPM_TOKEN", SECRET)] },
      EMPTY_ENVIRONMENT,
      sealer,
    );
    if (!sealed.ok) throw new Error(sealed.error);
    expect(JSON.stringify(sealed.settings)).not.toContain(SECRET);
    expect(sealed.settings.variables).toEqual([
      plain("A", "1"),
      {
        name: "NPM_TOKEN",
        value: "",
        secret: true,
        sealed: {
          iv: expect.any(String),
          data: expect.any(String),
          fingerprint: expect.stringMatching(/^[0-9a-f]{8}$/),
        },
      },
    ]);
  });

  it("keeps a redacted secret's stored value, refuses one with nothing stored, and leaves the rest as given", async () => {
    const first = await sealVariablesIn({ variables: [secret("T", SECRET)] }, EMPTY_ENVIRONMENT, sealer);
    if (!first.ok) throw new Error(first.error);
    const stored: StoredEnvironment = { revision: 1, settings: first.settings as StoredEnvironment["settings"] };
    const again = await sealVariablesIn({ variables: [kept("T"), plain("B", "2")] }, stored, sealer);
    expect(again).toEqual({
      ok: true,
      settings: first.ok ? { variables: [...(first.settings.variables as Array<unknown>), plain("B", "2")] } : {},
    });
    expect(await sealVariablesIn({ variables: [kept("U")] }, stored, sealer)).toEqual({
      ok: false,
      error: 'variables: "U" keeps a secret value, and none is stored under that name: give its value',
    });
  });

  it("refuses a sealed value from outside; the door's own replay keeps one only if it opens under its name", async () => {
    const first = await sealVariablesIn({ variables: [secret("T", SECRET)] }, EMPTY_ENVIRONMENT, sealer);
    if (!first.ok) throw new Error(first.error);
    const entry = (first.settings.variables as Array<{ sealed: unknown }>)[0]!;
    const given = { variables: [{ name: "T", value: "", secret: true, sealed: entry.sealed }] };
    // ADR-0046 §1: a change gives a value or valueRedacted; a sealed value seen once could bring back an old value.
    expect(await sealVariablesIn(given, EMPTY_ENVIRONMENT, sealer)).toEqual({
      ok: false,
      error: 'variables: "T" gives a sealed value: give its value, or valueRedacted to keep the one stored',
    });
    expect(await sealVariablesIn(given, EMPTY_ENVIRONMENT, sealer, { sealedAtDoor: true })).toMatchObject({ ok: true });
    expect(
      await sealVariablesIn(
        { variables: [{ name: "MOVED", value: "", secret: true, sealed: entry.sealed }] },
        EMPTY_ENVIRONMENT,
        sealer,
        { sealedAtDoor: true },
      ),
    ).toEqual({
      ok: false,
      error: 'variables: "MOVED"\'s sealed value does not open here: give its value',
    });
  });

  it("refuses a sealed value on a plain Variable too, at the door's replay as from outside", async () => {
    const first = await sealVariablesIn({ variables: [secret("T", SECRET)] }, EMPTY_ENVIRONMENT, sealer);
    if (!first.ok) throw new Error(first.error);
    const entry = (first.settings.variables as Array<{ sealed: unknown }>)[0]!;
    const plainSealed = { variables: [{ name: "X", value: "1", secret: false, sealed: entry.sealed }] };
    const refused = {
      ok: false,
      error: 'variables: "X" gives a sealed value: give its value, or valueRedacted to keep the one stored',
    };
    expect(await sealVariablesIn(plainSealed, EMPTY_ENVIRONMENT, sealer)).toEqual(refused);
    expect(await sealVariablesIn(plainSealed, EMPTY_ENVIRONMENT, sealer, { sealedAtDoor: true })).toEqual(refused);
  });

  it("refuses a secret with an empty value, without a credentials key, or with a NUL character", async () => {
    expect(await sealVariablesIn({ variables: [secret("T", "")] }, EMPTY_ENVIRONMENT, sealer)).toEqual({
      ok: false,
      error: 'variables: "T" is secret and has no value: give its value',
    });
    expect(
      await sealVariablesIn({ variables: [secret("T", SECRET)] }, EMPTY_ENVIRONMENT, valueSealer(undefined)),
    ).toEqual({
      ok: false,
      error:
        "variables: this Environment has no credentials key (T3FLARE_CREDENTIALS_KEY), so it stores no secret Variable",
    });
    expect(await sealVariablesIn({ variables: [secret("T", "a\u0000b")] }, EMPTY_ENVIRONMENT, sealer)).toEqual({
      ok: false,
      error: 'variables: "T"\'s value holds a NUL character, which no environment can',
    });
  });

  it("reads and opens secrets under the matching key, marking unreadable ones without leaking values", async () => {
    const first = await sealVariablesIn(
      { variables: [plain("A", "1"), secret("T", SECRET)] },
      EMPTY_ENVIRONMENT,
      sealer,
    );
    if (!first.ok) throw new Error(first.error);
    const stored: StoredEnvironment = { revision: 1, settings: first.settings as StoredEnvironment["settings"] };
    const set = { name: "T", value: "", secret: true, valueRedacted: true, fingerprint: expect.any(String) };
    expect(await readVariables(stored, sealer)).toEqual([plain("A", "1"), set]);
    expect(await readVariables(stored, valueSealer("d".repeat(64)))).toEqual([
      plain("A", "1"),
      { ...set, unreadable: true },
    ]);
    expect(await readVariables(stored, undefined)).toEqual([plain("A", "1"), { ...set, unreadable: true }]);
    expect(await openVariables(stored, sealer)).toEqual({
      variables: [plain("A", "1"), secret("T", SECRET)],
      unreadable: [],
    });
    expect(await openVariables(stored, valueSealer("d".repeat(64)))).toEqual({
      variables: [plain("A", "1")],
      unreadable: ["T"],
    });
  });
});
