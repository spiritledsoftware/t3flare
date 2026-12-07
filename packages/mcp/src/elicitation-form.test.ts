/**
 * Elicitation form security invariants: credential-harvesting phishing blocks, control/bidi/tag stripping, and
 * prototype-key isolation.
 */
// @effect-diagnostics preferEffectRecord:off
import * as Result from "effect/Result";
import type * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";
import {
  answeredFields,
  endsInCredential,
  normalizeElicitationForm,
  plainLine,
  plainMessage,
  quote,
  safeName,
  validateElicitation,
  type Entered,
  type JsonObject,
} from "./types.ts";

const objectOf = (properties: JsonObject, required?: ReadonlyArray<string>): JsonObject =>
  required === undefined ? { type: "object", properties } : { type: "object", properties, required };

const formOf = (schema: Schema.Json | undefined) => {
  const normalized = normalizeElicitationForm(schema);
  if (Result.isFailure(normalized)) throw new Error(`malformed: ${normalized.failure}`);
  return normalized.success;
};

const reasonOf = (schema: Schema.Json | undefined) => {
  const normalized = normalizeElicitationForm(schema);
  return Result.isFailure(normalized) ? normalized.failure : undefined;
};

describe("elicitation form security", () => {
  it("declines credential-harvesting fields (including fullwidth and zero-width obfuscation) without false positives", () => {
    const declines = (name: string, property: JsonObject = { type: "string" }) =>
      formOf(objectOf({ [name]: property })).credential;

    for (const name of [
      "password",
      "pass_word",
      "api_key",
      "APIKey",
      "githubToken",
      "card_number",
      "ｐａｓｓｗｏｒｄ",
    ]) {
      expect(declines(name), name).toBe(name);
    }
    expect(declines("field1", { type: "string", title: "pass\u200Bword" })).toBe("password");
    expect(declines("api_token", { type: "string", writeOnly: true, enum: ["a"] })).toBe("api_token");
    expect(declines("reveal_secret", { type: "boolean" })).toBeUndefined();
    expect(declines("max_tokens", { type: "number" })).toBeUndefined();
    expect(declines("password_hint", { type: "string" })).toBeUndefined();
    expect(endsInCredential("HTTPSToken")).toBe(true);
    expect(endsInCredential("pass_the_word")).toBe(false);
  });

  it("strips control/bidi characters, rejects hostile field names, and prevents tag injection in error messages", () => {
    const { form } = formOf(
      objectOf({
        a: { type: "string", title: "Na\u202Eme\u0007", description: "line\none\u200F" },
      }),
    );
    expect(form.fields[0]?.title).toBe("Name");
    expect(form.fields[0]?.description).toBe("line one");
    expect(plainLine("a\u0000b\n c")).toBe("ab c");
    expect(plainMessage("one\r\ntwo\u202D")).toBe("one\ntwo");

    for (const name of ["", "a\u0007b", "a\u202Eb", "pass\u200Bword", "a\uFEFFb", "a  b", " a"]) {
      expect(reasonOf(objectOf({ [name]: { type: "string" } }))).toBeDefined();
    }
    expect(safeName("it's </harness> `x` \\ done")).toBe("its /harness x  done");
    expect(quote("a'b")).toBe("'ab'");
    expect(reasonOf(objectOf({ "a<b>'": { $ref: "#/x" } }))).toBe("'ab' uses $ref, which is not supported");
  });

  it("treats __proto__, constructor, and toString as own fields without prototype pollution", () => {
    const form = formOf(
      objectOf(
        {
          ["__proto__"]: { type: "string" },
          constructor: { type: "string" },
          toString: { type: "boolean" },
        },
        ["__proto__", "constructor"],
      ),
    ).form;

    const entered: Entered = Object.fromEntries([
      ["__proto__", "x"],
      ["constructor", "y"],
    ]);
    const checked = validateElicitation(form, entered);
    expect(Result.isSuccess(checked)).toBe(true);
    if (Result.isFailure(checked)) return;

    expect(Object.keys(checked.success)).toEqual(["__proto__", "constructor"]);
    expect(Object.getPrototypeOf(checked.success)).toBe(Object.prototype);
    expect(Object.hasOwn(checked.success, "toString")).toBe(false);
    expect(answeredFields(form, checked.success)).toEqual(["__proto__", "constructor"]);

    const lacking = validateElicitation(form, {});
    expect(Result.isFailure(lacking) && lacking.failure["__proto__"]).toBe("is required");
  });
});
