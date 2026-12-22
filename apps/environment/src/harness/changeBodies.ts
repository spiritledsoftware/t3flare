// The Settings API's change bodies, decoded rather than trusted: the shapes of `@t3flare/harness-registry`'s `McpChange`
// and `HarnessChange` (which has no Effect dependency, so the Schemas live here). The registry still judges the values
// (a known server, extension and setting); these only promise the types it reads them as.
//
// An optional field sent explicitly as `null` is as its absence (#364): the decode drops it, so a client that mirrors a
// read back — its nulls included — is not refused for it. A value that is neither the field's own shape nor null is
// still refused, as strict validation always was.
import type { HarnessChange, McpChange, ToolsChange } from "@t3flare/harness-registry";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

const Exposure = Schema.Literals(["direct", "deferred", "codemode", "hidden"]);
const ElicitationMode = Schema.Literals(["model", "browser", "native"]);

/**
 * `McpChange` as a body may carry it (Settings server entry only). `toolExposure`'s own values keep their null: a tool
 * named with `null` returns to the server's Exposure; the whole field's `null` is as its absence.
 */
export const McpChangeBody = Schema.Struct({
  op: Schema.Literal("server"),
  server: Schema.String,
  enabled: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  exposure: Schema.optionalKey(Schema.NullOr(Exposure)),
  toolExposure: Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.NullOr(Exposure)))),
  writes: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  elicitationMode: Schema.optionalKey(Schema.NullOr(ElicitationMode)),
  // The Settings server's limits (SPI-1322): the registry checks each key and value against its schema.
  limits: Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))),
});

/** `HarnessChange` as a body may carry it. */
export const HarnessChangeBody = Schema.Struct({
  extension: Schema.String,
  enabled: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  settings: Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))),
});

/** Whether `A` and `B` are the same type, both ways (`readonly`, optional and `null` included). */
type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const sameType = <_ extends true>() => undefined;
/** A decoded body's type with each optional field's `null` dropped: what `withoutNulls` returns. */
type WithoutNull<T> = { readonly [K in keyof T]: Exclude<T[K], null> };
// A field added to the registry's type, or to a Schema, fails here rather than being dropped by the decode.
sameType<Equals<WithoutNull<typeof McpChangeBody.Type>, McpChange>>();
sameType<Equals<WithoutNull<typeof HarnessChangeBody.Type>, HarnessChange>>();

/** The decoded change, or the decoder's account of what is wrong with it. */
export type Decoded<T> = { readonly ok: true; readonly change: T } | { readonly ok: false; readonly error: string };

/**
 * Drops explicit `null` entries from a shallow object (#364), so an optional field sent as `null` is treated as
 * omitted. Does not recurse: callers apply it only to objects whose own keys have no null-as-clear meaning (leaving
 * per-tool exposure maps like `toolExposure`, `tools`, and `t3.tools` untouched so `null` still resets a tool to its
 * default).
 */
export const withoutNulls = <T extends object>(record: T): WithoutNull<T> =>
  Object.fromEntries(Object.entries(record).filter(([, value]) => value !== null)) as WithoutNull<T>;

const isPlainObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const decoder =
  <T extends object>(schema: Schema.Decoder<T>) =>
  (body: unknown): Decoded<WithoutNull<T>> => {
    const result = Schema.decodeUnknownResult(schema)(body);
    return Result.isSuccess(result)
      ? { ok: true, change: withoutNulls(result.success) }
      : { ok: false, error: result.failure.message };
  };

const decodeMcpBody = decoder(McpChangeBody);
const decodeHarnessBody = decoder(HarnessChangeBody);

export const decodeMcpChange = (body: unknown): Decoded<McpChange> => {
  const decoded = decodeMcpBody(body);
  if (!decoded.ok) return decoded;
  const { change } = decoded;
  return {
    ok: true,
    change: change.limits === undefined ? change : { ...change, limits: withoutNulls(change.limits) },
  };
};

export const decodeHarnessChange = (body: unknown): Decoded<HarnessChange> => {
  const decoded = decodeHarnessBody(body);
  if (!decoded.ok) return decoded;
  const { change } = decoded;
  return {
    ok: true,
    change: change.settings === undefined ? change : { ...change, settings: withoutNulls(change.settings) },
  };
};

/**
 * Normalizes a tools change (`{ preset?, tools?, t3?: { exposure?, tools? } }`) for both the panel API and the
 * Settings server's `change_tools`: explicit `null` on optional fields (`preset`, `tools`, `t3`, `t3.exposure`,
 * `t3.tools`) is dropped as omitted, while `null` entries inside `tools` and `t3.tools` are preserved to reset those
 * tools to their defaults. `applyToolsChange` still strictly validates every remaining value.
 */
export const decodeToolsChange = (body: Readonly<Record<string, unknown>>): Decoded<ToolsChange> => {
  const { preset, tools, t3 } = withoutNulls(body);
  if (tools !== undefined && !isPlainObject(tools))
    return { ok: false, error: "tools is an object of tool names and Exposures" };
  if (t3 !== undefined && !isPlainObject(t3))
    return { ok: false, error: "t3 is an object: exposure, and tools by t3's names" };
  const cleanT3 = t3 === undefined ? undefined : withoutNulls(t3);
  if (cleanT3?.tools !== undefined && !isPlainObject(cleanT3.tools))
    return { ok: false, error: "t3.tools is an object of t3 tool names and Exposures" };
  return {
    ok: true,
    change: {
      ...(preset === undefined ? {} : { preset }),
      ...(tools === undefined ? {} : { tools }),
      ...(cleanT3 === undefined
        ? {}
        : {
            t3: {
              ...(cleanT3.exposure === undefined ? {} : { exposure: cleanT3.exposure }),
              ...(cleanT3.tools === undefined ? {} : { tools: cleanT3.tools }),
            },
          }),
    } as ToolsChange,
  };
};
