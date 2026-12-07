import { describe, expect, it } from "vitest";

import { applyEnvironmentChange, EMPTY_ENVIRONMENT, readStoredEnvironment, resolveEnvironment } from "./environment.ts";
import { fitVariableEnv, MAX_ENV_STRING_BYTES, variableEnv, withheldFromCommands } from "./variables.ts";

const apply = (variables: unknown) => applyEnvironmentChange(EMPTY_ENVIRONMENT, { settings: { variables } });
const plain = (name: string, value: string) => ({ name, value, secret: false });
const SEALED = { iv: "aXZpdml2aXZpdml2", data: "c2VhbGVk", fingerprint: "0a1b2c3d" };
const sealedSecret = (name: string, sealed = SEALED) => ({ name, value: "", secret: true, sealed });

describe("Variables security & kernel env bounds", () => {
  it("enforces Linux MAX_ARG_STRLEN and ARG_MAX UTF-8 bounds", () => {
    const fits = MAX_ENV_STRING_BYTES - "BIG=".length - 1;
    expect(apply([plain("BIG", "y".repeat(fits))])).toMatchObject({ ok: true });
    expect(apply([plain("BIG", "y".repeat(fits + 1))])).toMatchObject({ ok: false });
    expect(apply([plain("BIG", "é".repeat(fits / 2 + 1))])).toMatchObject({ ok: false });

    const big = (at: number) => plain(`B${at}`, "z".repeat(100 * 1024));
    const ten = Array.from({ length: 10 }, (_, at) => big(at));
    expect(apply([...ten, big(10)])).toMatchObject({ ok: false });
  });

  it("stores secrets sealed-only and never leaks sealed ciphertext or plaintext on resolve/read", () => {
    expect(apply([{ name: "NPM_TOKEN", value: "npm_x", secret: true }])).toMatchObject({ ok: false });
    expect(apply([{ name: "NPM_TOKEN", value: "npm_x", secret: true, sealed: SEALED }])).toMatchObject({ ok: false });
    expect(apply([{ name: "A", value: "1", secret: false, sealed: SEALED }])).toMatchObject({ ok: false });

    const applied = apply([plain("A", "1"), sealedSecret("NPM_TOKEN")]);
    if (!applied.ok) throw new Error(applied.error);
    const shown = { name: "NPM_TOKEN", value: "", secret: true, valueRedacted: true, fingerprint: "0a1b2c3d" };
    expect(resolveEnvironment(applied.environment).variables).toEqual([plain("A", "1"), shown]);
    expect(readStoredEnvironment(applied.environment).settings.variables).toEqual([plain("A", "1"), shown]);
    expect(JSON.stringify(readStoredEnvironment(applied.environment))).not.toContain(SEALED.data);
  });

  it("withholds redacted secrets, PATH/HOME, and reserved T3FLARE_/T3CODE_ prefixes from commands", () => {
    const mixed = resolveEnvironment({
      revision: 1,
      settings: {
        variables: [
          plain("A", "1"),
          sealedSecret("S"),
          plain("PATH", "/nope"),
          plain("HOME", "/elsewhere"),
          plain("T3FLARE_PASSIVE_READ", "1"),
          plain("T3CODE_THREAD_ID", "1"),
          plain("T3_OK", "1"),
        ],
      },
    }).variables;
    expect(variableEnv(mixed)).toEqual({ A: "1", T3_OK: "1" });
    expect(withheldFromCommands("T3FLARE_PASSIVE_READ")).toBe(true);
    expect(withheldFromCommands("T3CODE_THREAD_ID")).toBe(true);
    expect(withheldFromCommands("PATH")).toBe(true);
    expect(fitVariableEnv({ A: "1", PATH: "/nope", "BAD-NAME": "x", N: 3, T3FLARE_PASSIVE_READ: "1" })).toEqual({
      A: "1",
    });
  });
});
