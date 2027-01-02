// A setting's schema and its validation, shared by the Harness settings' extension registry (index.ts) and the
// Environment settings (environment.ts): the panel renders a form from each and the API validates against it.
import {
  isSealedValue,
  normalizeVariables,
  type SealedValue,
  type StoredVariable,
  variablesProblem,
} from "./variables.ts";

/** A setting's schema: the JSON Schema subset the panel renders as a form and the API validates against. */
export type FieldSchema =
  | { readonly type: "boolean"; readonly default: boolean }
  /**
   * `maximum`: a named constraint or a sanity bound (ADR-0048 §1); absent only where no value breaks anything (the
   * SPI-1368 refinement), and then any safe integer from `minimum` is taken. `off`: a guardrail with no limit at 0
   * (SPI-1386), its `minimum` then 0: the Settings page shows 0 as an empty field, and a Change tier ranks it above every
   * limit (`offRank`) unless `offRank: "low"` marks 0 as the loosest value (disabled lockout/cooldown, where 0 ranks at
   * zero). `offLabel`: what the empty field says, where "off" would read wrong (a retention's "kept: off" reads as not
   * kept); "off" without it.
   */
  | {
      readonly type: "integer";
      readonly minimum: number;
      readonly maximum?: number;
      readonly default: number;
      readonly off?: true;
      readonly offLabel?: string;
      readonly offRank?: "high" | "low";
    }
  /**
   * A number with no maximum of t3flare's (a custom Container size's resources, SPI-1365: Cloudflare's account limits
   * bound them, and refuse a start past them); `whole`: an integer only.
   */
  | { readonly type: "number"; readonly minimum: number; readonly whole?: boolean; readonly default: number }
  /**
   * `labels`: what the panel shows for a value, where its stored name is not words; the value itself otherwise.
   * `integers`: a whole number of at least `minimum`, written in digits, is a value too (the Advisor's cadence, SPI-1365).
   */
  | {
      readonly type: "enum";
      readonly values: ReadonlyArray<string>;
      readonly default: string;
      readonly labels?: Readonly<Record<string, string>>;
      readonly integers?: { readonly minimum: number };
    }
  /**
   * Free text (SPI-1058: guardian's rules and policy, typed as pi-guardian's menu takes them); `multiline` is a text area.
   * `maxLength`, in characters, only where a constraint sets one; without it the value that stores the setting bounds it
   * (SPI-1368). `secret`: stored sealed with the Stage's credentials key (ADR-0046), never read back in clear, and
   * accepts `{ secretRef, prefix? }` on the Settings MCP server.
   */
  | {
      readonly type: "text";
      readonly maxLength?: number;
      readonly default: string;
      readonly multiline?: boolean;
      readonly secret?: true;
    }
  /**
   * The text of a file a Container gets (SPI-1150: the Global mise config): at most `maxBytes` of UTF-8, no NUL, line
   * ends stored as LF (`normalizeField`). The panel renders it as a monospace text area without `maxlength`, which would
   * count UTF-16 units; this check is the limit.
   */
  | { readonly type: "file"; readonly maxBytes: number; readonly default: string };

/**
 * An Environment setting's schema: a field's, or Variables (SPI-1152, ADR-0046): a list of `{ name, value, secret }`,
 * checked by `variablesProblem`, which the panel renders as a list. Harness settings hold scalars only.
 */
export type EnvironmentFieldSchema =
  | FieldSchema
  | { readonly type: "variables"; readonly default: ReadonlyArray<StoredVariable> }
  /**
   * A list of TCP ports (SPI-1364: the Container preview ports): 1 to `maxCount` distinct ports from 1 to 65535, none of
   * `reserved` (each port with what t3flare uses it for, which a refusal names). Stored ascending; the panel edits it as text ("3000, 5173"), which `normalizeField` reads. `off`: an
   * opt-in list (SPI-1390), whose empty list is no list at all, shown as `offLabel` ("off" without it).
   */
  | {
      readonly type: "ports";
      readonly maxCount: number;
      readonly reserved: Readonly<Record<number, string>>;
      readonly default: ReadonlyArray<number>;
      readonly off?: true;
      readonly offLabel?: string;
    };

export type SettingValue = boolean | number | string;

/** A Harness extension setting value as stored: a plain setting value, or a sealed secret (`secret: true`). */
export type StoredSettingValue = SettingValue | SealedValue;

/** Whether `schema` is a secret text setting, stored sealed and never read back in clear. */
export const isSecretField = (schema: EnvironmentFieldSchema): boolean =>
  schema.type === "text" && schema.secret === true;

/** Why plaintext `value` does not fit a secret text setting's constraints (never quotes `value`), or undefined. */
export const secretTextProblem = (schema: { readonly maxLength?: number }, value: string): string | undefined => {
  if (value.includes("\u0000")) return "contains a NUL character";
  return schema.maxLength === undefined || value.length <= schema.maxLength
    ? undefined
    : `text of at most ${schema.maxLength} characters`;
};

/**
 * A value an Environment setting may hold: a Harness setting's, or a set of Variables (SPI-1152; ADR-0046's list, or the
 * old `{ NAME: "value" }` set a store may still hold).
 */
export type EnvironmentValue =
  | SettingValue
  | ReadonlyArray<StoredVariable>
  | Readonly<Record<string, string>>
  | ReadonlyArray<number>;

/**
 * A setting's Change tier rule (ADR-0035 §3, plan D5): `free` in either direction; `down-free` free when a boolean is
 * set to false or an integer lowered, asked the other way; `up-free` free when an integer is raised, asked when it is
 * lowered (ADR-0043 §6: the Grace, which destroys sooner when shorter). The #364 refinements: `size-free`, the
 * Container size, free when it shrinks (every resource at most, one less; `tiers.ts` judges it against the resolved
 * custom resources); `removal-free`, Variables, free when the change only removes; `clear-free`, a file setting, free
 * when it is cleared to empty. Absent: every change to it is asked.
 */
export type SettingTier = "free" | "down-free" | "up-free" | "size-free" | "removal-free" | "clear-free";

/**
 * What shows a contextual setting (ADR-0049 §6): `equals`, one of `settings` (its group's own) holding that value (a
 * size being custom); `filled`, its group's setting `filled` holding text (a setup having a script); `extensionOn`, its
 * extension switched on (the Guardian); `toolOn`, its extension's tool offered, not hidden (web_search).
 */
export type DisclosureCondition =
  | { readonly settings: ReadonlyArray<string>; readonly equals: string }
  | { readonly filled: string }
  | { readonly extensionOn: true }
  | { readonly toolOn: string };

/**
 * Where the Settings page shows a setting (ADR-0049 §6): `visible` always, `contextual` only while its condition holds,
 * `advanced` collapsed under its section's Advanced. Only where it shows: the Settings server reads and changes every
 * setting, and a stored value applies whether or not the page shows it.
 */
export type Disclosure = "visible" | "advanced" | { readonly contextual: DisclosureCondition };

export interface SettingEntry {
  readonly title: string;
  readonly description: string;
  readonly schema: FieldSchema;
  readonly tier?: SettingTier;
  readonly disclosure: Disclosure;
}

/** An Environment setting: a `SettingEntry` whose schema may also be Variables. */
export interface EnvironmentSettingEntry {
  readonly title: string;
  readonly description: string;
  readonly schema: EnvironmentFieldSchema;
  readonly tier?: SettingTier;
  readonly disclosure: Disclosure;
  /** The setting whose row on the Settings page this one joins (a file's own row), rather than the Containers row. */
  readonly row?: string;
}

const utf8 = new TextEncoder();

/** `text`'s length in UTF-8 bytes. */
export const utf8ByteLength = (text: string): number => utf8.encode(text).length;

/** Why `text` cannot be a `file` field of at most `maxBytes`, or undefined. */
const fileProblem = (text: string, maxBytes: number): string | undefined => {
  if (text.includes("\u0000")) return "contains a NUL character";
  // A UTF-16 unit is at most 3 bytes of UTF-8 (a surrogate pair 4 for 2 units): only a long text needs encoding.
  if (text.length > maxBytes / 3 && utf8.encode(text).length > maxBytes)
    return `is longer than ${maxBytes} bytes of UTF-8`;
  return undefined;
};

/**
 * `value` as it is stored: a `file` field's line ends as LF, so a browser's CRLF round trip is never a change; the old
 * `{ NAME: "value" }` set of Variables as ADR-0046's list.
 */
export const normalizeField = (schema: EnvironmentFieldSchema, value: unknown): unknown => {
  if (schema.type === "file" && typeof value === "string") return value.replaceAll("\r\n", "\n");
  if (schema.type === "ports") return normalizePorts(value);
  return schema.type === "variables" ? normalizeVariables(value) : value;
};

/** Whether `value` is a whole number an enum with `integers` takes: digits, no leading zero, at least its minimum. */
const enumInteger = (schema: { readonly integers?: { readonly minimum: number } }, value: string): boolean =>
  schema.integers !== undefined &&
  /^(0|[1-9][0-9]*)$/.test(value) &&
  Number.isSafeInteger(Number(value)) &&
  Number(value) >= schema.integers.minimum;

/** Why `value` does not fit `schema`, or undefined. */
export const fieldProblem = (schema: EnvironmentFieldSchema, value: unknown): string | undefined => {
  switch (schema.type) {
    case "boolean":
      return typeof value === "boolean" ? undefined : "true or false";
    case "integer":
      if (typeof value !== "number" || !Number.isSafeInteger(value)) return "an integer";
      if (value < schema.minimum) return `at least ${schema.minimum}`;
      return schema.maximum !== undefined && value > schema.maximum ? `at most ${schema.maximum}` : undefined;
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) return "a number";
      if (schema.whole === true && !Number.isSafeInteger(value)) return "a whole number";
      return value < schema.minimum ? `at least ${schema.minimum}` : undefined;
    case "enum":
      if (typeof value === "string" && (schema.values.includes(value) || enumInteger(schema, value))) return undefined;
      return schema.integers === undefined
        ? `one of ${schema.values.join(", ")}`
        : `one of ${schema.values.join(", ")}, or a whole number of at least ${schema.integers.minimum}`;
    case "text":
      if (schema.secret === true) {
        if (value === "") return undefined;
        return isSealedValue(value) ? undefined : "a sealed secret value";
      }
      if (typeof value !== "string") return "text";
      return schema.maxLength === undefined || value.length <= schema.maxLength
        ? undefined
        : `text of at most ${schema.maxLength} characters`;
    case "variables":
      return variablesProblem(value);
    case "file":
      return typeof value === "string" ? fileProblem(value, schema.maxBytes) : "text";
    case "ports":
      return portsProblem(value, schema.maxCount, schema.reserved, schema.off === true);
  }
};

/**
 * A ports value as stored: text ("3000, 5173" or "3000 5173") read as its numbers, a list sorted ascending without
 * repeats. A word that is not a whole number stays as it is, for `portsProblem` to refuse.
 */
const normalizePorts = (value: unknown): unknown => {
  const words =
    typeof value === "string"
      ? value.split(/[\s,]+/).filter((word) => word !== "")
      : Array.isArray(value)
        ? (value as ReadonlyArray<unknown>)
        : undefined;
  if (words === undefined) return value;
  const read = words.map((word) => (typeof word === "string" && /^\d+$/.test(word) ? Number(word) : word));
  if (!read.every((port) => typeof port === "number")) return read;
  return [...new Set(read as ReadonlyArray<number>)].sort((a, b) => a - b);
};

/** Whether `port` is a TCP port: a whole number from 1 to 65535. */
export const isPort = (port: unknown): boolean =>
  typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65_535;

/**
 * A stored ports list that no longer fits as much of it as still does (SPI-1390): its ports, each once, ascending, without
 * one that is no port or is `reserved` now, at most `maxCount`; `dropped`, the ports left out. An empty `ports` is
 * what a caller reads as none (any port).
 */
export const fitPorts = (
  value: unknown,
  maxCount: number,
  reserved: Readonly<Record<number, string>>,
): { readonly ports: ReadonlyArray<number>; readonly dropped: ReadonlyArray<unknown> } => {
  if (!Array.isArray(value)) return { ports: [], dropped: [] };
  const kept = [...new Set((value as ReadonlyArray<unknown>).filter(isPort).map(Number))]
    .filter((port) => reserved[port] === undefined)
    .sort((a, b) => a - b);
  const ports = kept.slice(0, maxCount);
  return { ports, dropped: (value as ReadonlyArray<unknown>).filter((port) => !ports.includes(port as number)) };
};

/** Why `value` is not a list of 1 to `maxCount` ports (0 too when `off`), none of `reserved`, or undefined. */
const portsProblem = (
  value: unknown,
  maxCount: number,
  reserved: Readonly<Record<number, string>>,
  off: boolean,
): string | undefined => {
  if (!Array.isArray(value)) return off ? "a list of ports, or none" : "a list of at least one port";
  if (value.length === 0) return off ? undefined : "a list of at least one port";
  for (const port of value as ReadonlyArray<unknown>) {
    if (!isPort(port)) return `ports from 1 to 65535, not ${String(port)}`;
    const use = reserved[Number(port)];
    if (use !== undefined) return `port ${Number(port)} is reserved by t3flare for ${use}`;
  }
  if (new Set(value).size !== value.length) return "each port once";
  return value.length > maxCount ? `at most ${maxCount} ports` : undefined;
};

/** Whether `value` is an `off` setting's no limit (SPI-1386): its 0, or an opt-in port list's none (SPI-1390). */
export const isOff = (schema: EnvironmentFieldSchema, value: unknown): boolean =>
  (schema.type === "integer" && schema.off === true && value === 0) ||
  (schema.type === "ports" && schema.off === true && Array.isArray(value) && value.length === 0);
