// @effect-diagnostics globalDate:off globalFetch:off nodeBuiltinImport:off
// End-to-end DPoP pairing, authenticated HTTP + WS-ticket mint, rolling renewal, replay rejection, and cleanup
// against a live Stage (`scripts/acceptance.ts` Step 2d; ADR-0010, ADR-0023). Never prints or returns any token,
// key, pairing code, or proof.
import { computeDpopAccessTokenHash, type DpopPublicJwk } from "@t3tools/shared/dpop";
import * as crypto from "node:crypto";

import { mintPairingCode } from "./peer.ts";

export interface DpopAcceptanceCheck {
  readonly name: string;
  readonly ok: boolean;
  readonly detail?: unknown;
}

export interface DpopAcceptanceResult {
  readonly report: Record<string, unknown>;
  readonly checks: ReadonlyArray<DpopAcceptanceCheck>;
}

const makeEphemeralDpopKey = () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const publicJwk = publicKey.export({ format: "jwk" }) as DpopPublicJwk;
  let count = 0;
  return {
    sign: (method: string, url: URL, accessToken?: string): string => {
      const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
      const htu = `${url.origin}${url.pathname}`;
      const header = encode({ typ: "dpop+jwt", alg: "ES256", jwk: publicJwk });
      const payload = encode({
        htm: method.toUpperCase(),
        htu,
        jti: `acceptance-dpop-${crypto.randomUUID()}-${++count}`,
        iat: Math.floor(Date.now() / 1000),
        ...(accessToken === undefined ? {} : { ath: computeDpopAccessTokenHash(accessToken) }),
      });
      const signature = crypto
        .sign("sha256", Buffer.from(`${header}.${payload}`), { key: privateKey, dsaEncoding: "ieee-p1363" })
        .toString("base64url");
      return `${header}.${payload}.${signature}`;
    },
  };
};

const postOAuthToken = async (
  tokenUrl: URL,
  params: Record<string, string>,
  proof: string,
): Promise<{ readonly status: number; readonly wwwAuthenticate: string | null; readonly json: any }> => {
  const response = await fetch(tokenUrl, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      dpop: proof,
    },
    body: new URLSearchParams(params).toString(),
  });
  const text = await response.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = text.slice(0, 300);
  }
  return { status: response.status, wwwAuthenticate: response.headers.get("www-authenticate"), json };
};

export const runDpopAcceptance = async (input: {
  readonly base: URL;
  readonly cookie: string;
  readonly descriptor: Record<string, any>;
}): Promise<DpopAcceptanceResult> => {
  const { base, cookie, descriptor } = input;
  const checks: Array<DpopAcceptanceCheck> = [];
  const record = (name: string, ok: boolean, detail?: unknown) => {
    checks.push(detail === undefined ? { name, ok } : { name, ok, detail });
    return ok;
  };
  const report: Record<string, unknown> = {
    accessTokenRenewal: descriptor.capabilities?.accessTokenRenewal ?? null,
    sessionKeyPairing: descriptor.capabilities?.sessionKeyPairing ?? null,
  };
  record(
    "descriptor advertises accessTokenRenewal and strips sessionKeyPairing",
    descriptor.capabilities?.accessTokenRenewal === true && descriptor.capabilities?.sessionKeyPairing === undefined,
    report,
  );

  const key = makeEphemeralDpopKey();
  const tokenUrl = new URL("/oauth/token", base);
  const sessionUrl = new URL("/api/auth/session", base);
  const ticketUrl = new URL("/api/auth/websocket-ticket/rpc", base);
  let sessionId: string | undefined;
  let latestToken: string | undefined;

  try {
    // 1. Mint a one-time pairing code (only plain one-time pairing links issue renewable DPoP client sessions).
    const { code } = await mintPairingCode(cookie, { label: "acceptance-dpop" }, base);

    // 2. Pair via POST /oauth/token with a DPoP proof (#1).
    const pairProof = key.sign("POST", tokenUrl);
    const paired = await postOAuthToken(
      tokenUrl,
      {
        grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
        subject_token: code,
        subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
        requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
        client_label: "acceptance-dpop",
        client_device_type: "desktop",
        client_os: "macOS",
      },
      pairProof,
    );
    const token1 = typeof paired.json?.access_token === "string" ? (paired.json.access_token as string) : undefined;
    report.pair = { status: paired.status, tokenType: paired.json?.token_type, expiresIn: paired.json?.expires_in };
    if (
      !record(
        "DPoP pairing at /oauth/token issues a 1 h DPoP access token",
        paired.status === 200 &&
          paired.json?.token_type === "DPoP" &&
          token1 !== undefined &&
          typeof paired.json?.expires_in === "number" &&
          paired.json.expires_in <= 3600,
        report.pair,
      ) ||
      token1 === undefined
    ) {
      return { report, checks };
    }
    latestToken = token1;

    // 3. Authenticated HTTP (/api/auth/session) and WS ticket mint (/api/auth/websocket-ticket/rpc).
    const sessionRes1 = await fetch(sessionUrl, {
      headers: { authorization: `DPoP ${token1}`, dpop: key.sign("GET", sessionUrl, token1) },
    });
    const sessionJson1 = (await sessionRes1.json().catch(() => undefined)) as Record<string, any> | undefined;
    sessionId = typeof sessionJson1?.sessionId === "string" ? sessionJson1.sessionId : undefined;
    report.sessionBeforeRenew = {
      status: sessionRes1.status,
      authenticated: sessionJson1?.authenticated,
      sessionMethod: sessionJson1?.sessionMethod,
      hasSessionId: sessionId !== undefined,
    };
    record(
      "DPoP token authenticates GET /api/auth/session",
      sessionRes1.status === 200 &&
        sessionJson1?.authenticated === true &&
        sessionJson1?.sessionMethod === "dpop-access-token" &&
        sessionId !== undefined,
      report.sessionBeforeRenew,
    );

    const ticketProof = key.sign("POST", ticketUrl, token1);
    const ticketRes = await fetch(ticketUrl, {
      method: "POST",
      headers: { authorization: `DPoP ${token1}`, dpop: ticketProof },
    });
    const ticketJson = (await ticketRes.json().catch(() => undefined)) as Record<string, any> | undefined;
    report.wsTicket = {
      status: ticketRes.status,
      hasTicket: typeof ticketJson?.ticket === "string" && ticketJson.ticket.length > 0,
    };
    record(
      "DPoP token mints POST /api/auth/websocket-ticket/rpc",
      ticketRes.status === 200 && typeof ticketJson?.ticket === "string" && ticketJson.ticket.length > 0,
      report.wsTicket,
    );

    // Replaying the authenticated DPoP proof on /api/auth/websocket-ticket/rpc returns 401 replay + WWW-Authenticate: DPoP.
    const replayedTicketRes = await fetch(ticketUrl, {
      method: "POST",
      headers: { authorization: `DPoP ${token1}`, dpop: ticketProof },
    });
    const replayedTicketJson = (await replayedTicketRes.json().catch(() => undefined)) as
      | Record<string, any>
      | undefined;
    const replayedTicketWwwAuth = replayedTicketRes.headers.get("www-authenticate");
    report.wsTicketReplay = {
      status: replayedTicketRes.status,
      code: replayedTicketJson?.code,
      dpopFailureReason: replayedTicketJson?.dpopFailureReason,
      wwwAuthenticate: replayedTicketWwwAuth,
    };
    record(
      "replaying a DPoP proof on an authenticated route is rejected as replay with WWW-Authenticate: DPoP",
      replayedTicketRes.status === 401 &&
        replayedTicketJson?.code === "auth_invalid" &&
        replayedTicketJson?.dpopFailureReason === "replay" &&
        (replayedTicketWwwAuth ?? "").includes("DPoP"),
      report.wsTicketReplay,
    );

    // 4. Renew at POST /oauth/token (#2) and verify same sessionId.
    const renewProof = key.sign("POST", tokenUrl);
    const renewParams = {
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: token1,
      subject_token_type: "urn:ietf:params:oauth:token-type:access_token",
      requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
    };
    const renewed = await postOAuthToken(tokenUrl, renewParams, renewProof);
    const token2 = typeof renewed.json?.access_token === "string" ? (renewed.json.access_token as string) : undefined;
    report.renew = { status: renewed.status, tokenType: renewed.json?.token_type, expiresIn: renewed.json?.expires_in };
    if (
      record(
        "DPoP renewal at /oauth/token issues a fresh DPoP access token",
        renewed.status === 200 && renewed.json?.token_type === "DPoP" && token2 !== undefined,
        report.renew,
      ) &&
      token2 !== undefined
    ) {
      latestToken = token2;
      const sessionRes2 = await fetch(sessionUrl, {
        headers: { authorization: `DPoP ${token2}`, dpop: key.sign("GET", sessionUrl, token2) },
      });
      const sessionJson2 = (await sessionRes2.json().catch(() => undefined)) as Record<string, any> | undefined;
      report.sessionAfterRenew = {
        status: sessionRes2.status,
        authenticated: sessionJson2?.authenticated,
        sameSessionId: sessionId !== undefined && sessionJson2?.sessionId === sessionId,
      };
      record(
        "renewed DPoP token authenticates on the same sessionId",
        sessionRes2.status === 200 && sessionJson2?.authenticated === true && sessionJson2?.sessionId === sessionId,
        report.sessionAfterRenew,
      );
    }

    // 5. Replay the exact renewal proof (#3) -> 401 replay (stock /oauth/token omits WWW-Authenticate on post-consume failures).
    const replayed = await postOAuthToken(tokenUrl, renewParams, renewProof);
    report.replay = {
      status: replayed.status,
      code: replayed.json?.code,
      dpopFailureReason: replayed.json?.dpopFailureReason,
    };
    record(
      "replaying a DPoP proof at /oauth/token is rejected as replay",
      replayed.status === 401 &&
        replayed.json?.code === "auth_invalid" &&
        replayed.json?.dpopFailureReason === "replay",
      report.replay,
    );
  } finally {
    if (sessionId !== undefined) {
      const revokeRes = await fetch(new URL("/api/auth/clients/revoke", base), {
        method: "POST",
        headers: { cookie, origin: base.origin, "content-type": "application/json" },
        body: JSON.stringify({ sessionId }),
      });
      const revokeJson = (await revokeRes.json().catch(() => undefined)) as Record<string, any> | undefined;
      let afterRevokeAuthenticated: unknown;
      if (latestToken !== undefined) {
        const afterRes = await fetch(sessionUrl, {
          headers: { authorization: `DPoP ${latestToken}`, dpop: key.sign("GET", sessionUrl, latestToken) },
        });
        const afterJson = (await afterRes.json().catch(() => undefined)) as Record<string, any> | undefined;
        afterRevokeAuthenticated = afterJson?.authenticated;
      }
      report.cleanup = {
        revokeStatus: revokeRes.status,
        revoked: revokeJson?.revoked,
        afterRevokeAuthenticated,
      };
      record(
        "acceptance DPoP client session revoked and rejected after cleanup",
        revokeRes.status === 200 && revokeJson?.revoked === true && afterRevokeAuthenticated === false,
        report.cleanup,
      );
    }
  }

  return { report, checks };
};
