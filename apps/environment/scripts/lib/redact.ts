// @effect-diagnostics globalDate:off
// Secret redaction shared by the stage evidence scripts: string values under secret-looking keys become "[redacted]",
// with optional script-specific key patterns and text transforms.

/** Keys whose string values are secrets in nearly every stage script's evidence. */
export const SECRET_KEYS = /token|authorization|cookie|secret|handle|bearer|credential|csrf/i;

export interface RedactOptions {
  /** Keys whose string values are secret; `SECRET_KEYS` by default. */
  readonly keys?: RegExp;
  /** Keys whose signed string values are replaced by "present" (empty strings stay empty). */
  readonly signedKeys?: RegExp;
  /** Keys dropped entirely from objects. */
  readonly omitKeys?: ReadonlyArray<string>;
  /** Text transform applied to non-secret string values. */
  readonly string?: (value: string) => string;
}

/** Redacts `value` recursively, never mutating it. */
export const redactSecrets = (value: unknown, options: RedactOptions = {}): unknown => {
  const keys = options.keys ?? SECRET_KEYS;
  const visit = (inner: unknown): unknown => {
    if (Array.isArray(inner)) return inner.map(visit);
    if (inner !== null && typeof inner === "object")
      return Object.fromEntries(
        Object.entries(inner)
          .filter(([key]) => !options.omitKeys?.includes(key))
          .map(([key, child]) => [
            key,
            options.signedKeys?.test(key) && typeof child === "string"
              ? child === ""
                ? ""
                : "present"
              : keys.test(key) && typeof child === "string"
                ? "[redacted]"
                : visit(child),
          ]),
      );
    return typeof inner === "string" && options.string !== undefined ? options.string(inner) : inner;
  };
  return visit(value);
};
