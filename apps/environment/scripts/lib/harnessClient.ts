// @effect-diagnostics globalFetch:off nodeBuiltinImport:off
// Shared Settings page/admin JSON fetch client for the stage scripts: the Access service headers and admin bearer token,
// a configurable path prefix, and a text fallback for non-JSON answers.
export const accessHeaders = (): Record<string, string> => ({
  "cf-access-client-id": process.env.T3FLARE_ACCESS_CLIENT_ID ?? "",
  "cf-access-client-secret": process.env.T3FLARE_ACCESS_CLIENT_SECRET ?? "",
});

export const adminHeaders = (): Record<string, string> => ({
  ...accessHeaders(),
  authorization: `Bearer ${process.env.T3FLARE_ADMIN_TOKEN ?? ""}`,
});

export interface HarnessClientOptions {
  /** The Settings page's origin; `T3FLARE_HARNESS_URL` by default. */
  readonly harness?: string;
  /** Prefix prepended to every pathname. */
  readonly prefix?: string;
  /** Headers sent on every request; adminHeaders by default. */
  readonly headers?: () => Readonly<Record<string, string>>;
  /** How a non-JSON answer becomes `json`; a 300-character snippet by default. */
  readonly fallback?: (text: string) => unknown;
  /** Sends string bodies raw instead of JSON-encoding them. */
  readonly bodyAsText?: boolean;
}

export const harnessClient = (options: HarnessClientOptions = {}) => {
  const harness = options.harness ?? process.env.T3FLARE_HARNESS_URL ?? "";
  const headers = options.headers ?? adminHeaders;
  const prefix = options.prefix ?? "";
  const fallback = options.fallback ?? ((text: string) => text.slice(0, 300));
  return async (
    method: string,
    pathname: string,
    body?: unknown,
    extraHeaders: Record<string, string> = {},
  ): Promise<{ status: number; json: any; text: string; headers: Headers }> => {
    const response = await fetch(new URL(`${prefix}${pathname}`, harness), {
      method,
      redirect: "manual",
      headers: {
        ...headers(),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...extraHeaders,
      },
      ...(body === undefined
        ? {}
        : { body: options.bodyAsText === true && typeof body === "string" ? body : JSON.stringify(body) }),
    });
    const text = await response.text();
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      json = fallback(text);
    }
    return { status: response.status, json, text, headers: response.headers };
  };
};
