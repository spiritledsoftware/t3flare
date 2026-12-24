// Shared bounded HTTP & npm registry helpers for in-place CLI release resolvers (ADR-0054 #385, #386).
// Every request and body read enforces `OUTSIDE_REQUEST_MS` (or caller override), reports timeouts via
// `outsideRequestTimedOut`, and cancels response bodies on non-OK HTTP responses.
import { isTimeout, outsideRequestTimedOut } from "@t3flare/harness-registry";

export type ReleaseFetch = (url: string, init?: RequestInit) => Promise<Response>;

/** Encodes a scoped or unscoped npm package name as one URL path segment. */
export const registrySegment = (pkg: string): string => pkg.replaceAll("/", "%2F");

export const fetchBounded = async (
  fetchFn: ReleaseFetch,
  label: string,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<{ readonly ok: true; readonly response: Response } | { readonly ok: false; readonly error: string }> => {
  try {
    const response = await fetchFn(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    return { ok: true, response };
  } catch (error) {
    if (isTimeout(error)) return { ok: false, error: `${label} ${outsideRequestTimedOut(timeoutMs)}` };
    return { ok: false, error: `${label} failed: ${error instanceof Error ? error.message : String(error)}` };
  }
};

export const readJsonBounded = async (
  response: Response,
  label: string,
  timeoutMs: number,
): Promise<{ readonly ok: true; readonly json: unknown } | { readonly ok: false; readonly error: string }> => {
  try {
    return { ok: true, json: await response.json() };
  } catch (error) {
    if (isTimeout(error)) return { ok: false, error: `${label} ${outsideRequestTimedOut(timeoutMs)}` };
    return { ok: false, error: `${label} returned invalid JSON (fail-closed)` };
  }
};

export const readTextBounded = async (
  response: Response,
  label: string,
  timeoutMs: number,
): Promise<{ readonly ok: true; readonly text: string } | { readonly ok: false; readonly error: string }> => {
  try {
    return { ok: true, text: await response.text() };
  } catch (error) {
    if (isTimeout(error)) return { ok: false, error: `${label} ${outsideRequestTimedOut(timeoutMs)}` };
    return {
      ok: false,
      error: `${label} failed while reading body: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
};

export const fetchNpmJson = async (
  fetchFn: ReleaseFetch,
  path: string,
  label: string,
  timeoutMs: number,
): Promise<{ readonly ok: true; readonly json: unknown } | { readonly ok: false; readonly error: string }> => {
  const fetched = await fetchBounded(
    fetchFn,
    label,
    `https://registry.npmjs.org/${path}`,
    { headers: { accept: "application/json" } },
    timeoutMs,
  );
  if (!fetched.ok) return fetched;
  if (!fetched.response.ok) {
    await fetched.response.body?.cancel().catch(() => undefined);
    return { ok: false, error: `${label} answered HTTP ${fetched.response.status} (fail-closed)` };
  }
  return readJsonBounded(fetched.response, label, timeoutMs);
};
