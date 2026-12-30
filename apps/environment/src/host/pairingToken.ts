// @effect-diagnostics globalConsole:off
// Admin route `POST /_t3flare/pairing-token` (ADR-0010): mints a one-time pairing credential directly through
// `EnvironmentAuth.issuePairingCredential` without arming bootstrap, restarting the runtime, or replacing
// existing client sessions.
import {
  AuthAdministrativeClientScopes,
  AuthCreatePairingCredentialInput,
  type AuthGrantScope,
  type AuthMcpClientAccess,
  mcpClientScopes,
} from "@t3tools/contracts/auth";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as EnvironmentAuth from "t3/src/auth/EnvironmentAuth.ts";

import type { Runtime } from "../runtime.ts";

const decodePairingInput = Schema.decodeUnknownResult(AuthCreatePairingCredentialInput);

export interface PairingTokenResponse {
  readonly id: string;
  readonly credential: string;
  readonly expiresAt: string;
  readonly scopes: ReadonlyArray<AuthGrantScope>;
  readonly label?: string;
  readonly access?: AuthMcpClientAccess;
  readonly purpose?: "peer-link";
  readonly pairUrl?: string;
}

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value, null, 2), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

type ParsedPairingRequest =
  | { readonly ok: false; readonly error: string }
  | {
      readonly ok: true;
      readonly input: AuthCreatePairingCredentialInput;
      readonly effectiveScopes: ReadonlyArray<AuthGrantScope>;
    };

/**
 * Parses and validates the optional JSON body `{ label?, access?, scopes?, purpose? }` for
 * `POST /_t3flare/pairing-token`. Defaults to `AuthAdministrativeClientScopes` (including `relay:configure`)
 * when neither explicit `scopes` nor `access` is passed.
 */
export const parsePairingTokenBody = (rawText: string): ParsedPairingRequest => {
  const trimmed = rawText.trim();
  let parsed: unknown = {};
  if (trimmed !== "") {
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return { ok: false, error: "request body must be valid JSON" };
    }
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, error: "request body must be a JSON object" };
  }
  const record = parsed as Record<string, unknown>;
  if (record.access !== undefined && record.scopes !== undefined) {
    return { ok: false, error: "pass either access or scopes, not both" };
  }
  if (record.purpose === "peer-link" && record.access === undefined) {
    return {
      ok: false,
      error:
        'purpose "peer-link" requires access ("read-only", "approval-required", "auto-accept-edits", "auto", or "full-access")',
    };
  }
  const picked: Record<string, unknown> = {};
  if (record.label !== undefined) picked.label = record.label;
  if (record.access !== undefined) picked.access = record.access;
  if (record.scopes !== undefined) picked.scopes = record.scopes;
  if (record.purpose !== undefined) picked.purpose = record.purpose;

  const decoded = decodePairingInput(picked);
  if (Result.isFailure(decoded)) {
    return { ok: false, error: decoded.failure.message };
  }
  const value = decoded.success;
  if (value.scopes !== undefined) {
    if (value.scopes.length === 0 || new Set(value.scopes).size !== value.scopes.length) {
      return { ok: false, error: "scopes must be a non-empty array of unique grant scopes" };
    }
  }

  if (value.access !== undefined) {
    const effectiveScopes = mcpClientScopes(value.access);
    const input: AuthCreatePairingCredentialInput =
      value.purpose === "peer-link"
        ? {
            ...(value.label !== undefined ? { label: value.label } : {}),
            access: value.access,
            purpose: "peer-link",
          }
        : {
            ...(value.label !== undefined ? { label: value.label } : {}),
            access: value.access,
          };
    return { ok: true, input, effectiveScopes };
  }

  const effectiveScopes: ReadonlyArray<AuthGrantScope> = value.scopes ?? [...AuthAdministrativeClientScopes];
  const input: AuthCreatePairingCredentialInput = {
    ...(value.label !== undefined ? { label: value.label } : {}),
    scopes: effectiveScopes,
  };
  return { ok: true, input, effectiveScopes };
};

export interface PairingTokenDeps {
  readonly boot: (trigger: string, request?: Request) => Promise<Pick<Runtime, "run">>;
  readonly publicOrigin: (request?: Request) => string;
}

/** Handles `POST /_t3flare/pairing-token`. Never arms bootstrap, restarts the runtime, or logs the credential. */
export const handlePairingToken = async (request: Request, deps: PairingTokenDeps): Promise<Response> => {
  const parsed = parsePairingTokenBody(await request.text());
  if (!parsed.ok) return json({ error: parsed.error }, 400);

  const runtime = await deps.boot("admin-pairing-token", request);
  const outcome = await runtime.run(
    Effect.flatMap(EnvironmentAuth.EnvironmentAuth, (auth) => auth.issuePairingCredential(parsed.input)).pipe(
      Effect.map((issued) => ({ kind: "ok" as const, issued })),
      Effect.catchTag("ManagedPolicyRefusedError", (error) =>
        Effect.succeed({ kind: "forbidden" as const, message: error.message }),
      ),
    ),
  );
  if (outcome.kind === "forbidden") {
    return json({ error: outcome.message }, 403);
  }
  const { issued } = outcome;
  const origin = deps.publicOrigin(request);
  console.log(
    JSON.stringify({
      t3flare: "pairing-token-issued",
      id: issued.id,
      purpose: issued.purpose ?? null,
      access: issued.access ?? null,
    }),
  );
  const response: PairingTokenResponse = {
    id: issued.id,
    credential: issued.credential,
    expiresAt: DateTime.formatIso(issued.expiresAt),
    scopes: parsed.effectiveScopes,
    ...(issued.label !== undefined ? { label: issued.label } : {}),
    ...(issued.access !== undefined ? { access: issued.access } : {}),
    ...(issued.purpose !== undefined ? { purpose: issued.purpose } : {}),
    ...(issued.access === undefined
      ? { pairUrl: `${origin}/pair#token=${encodeURIComponent(issued.credential)}` }
      : {}),
  };
  return json(response, 200);
};
