// OpenCode Console per-process bridge & handle isolation security boundaries (ADR-0051):
// - ProcessHost refuses requesting BOTH `modelRelay` and `opencodeConsole`, mints `T3FLARE_OPENCODE_CONSOLE_HANDLE`
//   only (never `T3FLARE_MODEL_HANDLE`), rejects cross-type handles, and revokes on process exit.
// - `/t3flare/opencode-console/auth/device/token` enforces 8 KiB body cap (naming `MAX_OPENCODE_TOKEN_BODY_BYTES`),
//   echoes process handle as `refresh_token`, maps `signed_out` -> 400 `invalid_grant` and `transient` -> 503.
// - `/t3flare/opencode-console/auth/oauth/revoke` returns 200 `{ ok: true }` without forwarding upstream.
// - `/t3flare/opencode-console/api/...` blocks traversal/encoding bypasses, allowlists headers, passes `304` cleanly,
//   forwards safe `https:` 3xx redirects (`redirect: "manual"` on Worker) while blocking unsafe redirects, and strips
//   `set-cookie`/hop-by-hop headers.
import { MODEL_HANDLE_ENV, OPENCODE_CONSOLE_HANDLE_ENV, OPENCODE_CONSOLE_PREFIX } from "@t3flare/models/relay";
import { describe, expect, it } from "vitest";

import {
  authorizeOpenCodeConsoleRefresh,
  handleOpenCodeConsole,
  MAX_OPENCODE_TOKEN_BODY_BYTES,
} from "../src/workspace/opencodeConsole.ts";
import { ProcessHost, type CliProcess } from "../src/workspace/processHost.ts";

const makeFakeProcess = () => {
  let resolveExit!: (code: number) => void;
  const exitCode = new Promise<number>((resolve) => {
    resolveExit = resolve;
  });
  const proc: CliProcess = {
    stdin: null,
    stdout: null,
    stderr: null,
    exitCode,
  };
  return { proc, exit: (code = 0) => resolveExit(code) };
};

describe("ProcessHost OpenCode Console handle isolation", () => {
  it("enforces mutual exclusion with modelRelay, isolates handles by type, and revokes on exit", async () => {
    const spawnedEnvs: Array<Record<string, string>> = [];
    const processes: Array<ReturnType<typeof makeFakeProcess>> = [];
    const host = new ProcessHost({
      now: () => 1_700_000_000_000,
      epoch: 1,
      running: () => true,
      startContainer: async () => undefined,
      spawn: async (_argv, env) => {
        spawnedEnvs.push({ ...env });
        const p = makeFakeProcess();
        processes.push(p);
        return p.proc;
      },
      kill: async () => undefined,
      baseEnv: {},
      remember: () => undefined,
      remembered: () => [],
      filesMayHaveChanged: () => undefined,
      allowProbe: false,
    });

    // Mutual exclusion: modelRelay + opencodeConsole MUST be refused.
    const both = await host.start({
      key: "proc-both",
      environmentEpoch: 1,
      cli: "opencode",
      t3Path: "/w/demo",
      cwd: "/w/demo",
      argv: ["/opt/t3flare/bin/opencode", "acp"],
      env: {},
      modelRelay: ["comm"],
      opencodeConsole: { instanceId: "opencode" },
    });
    expect(both.ok).toBe(false);

    // Direct OpenCode launch gets ONLY T3FLARE_OPENCODE_CONSOLE_HANDLE (never T3FLARE_MODEL_HANDLE).
    const direct = await host.start({
      key: "proc-direct",
      environmentEpoch: 1,
      cli: "opencode",
      t3Path: "/w/demo",
      cwd: "/w/demo",
      argv: ["/opt/t3flare/bin/opencode", "acp"],
      env: { [MODEL_HANDLE_ENV]: "f".repeat(64) },
      opencodeConsole: { instanceId: "opencode" },
    });
    expect(direct.ok).toBe(true);
    const consoleHandle = spawnedEnvs[0]![OPENCODE_CONSOLE_HANDLE_ENV];
    expect(consoleHandle).toMatch(/^[0-9a-f]{64}$/);
    expect(spawnedEnvs[0]![MODEL_HANDLE_ENV]).toBeUndefined();

    // Relay launch gets ONLY T3FLARE_MODEL_HANDLE (never T3FLARE_OPENCODE_CONSOLE_HANDLE).
    const relay = await host.start({
      key: "proc-relay",
      environmentEpoch: 1,
      cli: "opencode",
      t3Path: "/w/demo",
      cwd: "/w/demo",
      argv: ["/opt/t3flare/bin/opencode", "acp"],
      env: { [OPENCODE_CONSOLE_HANDLE_ENV]: "e".repeat(64) },
      modelRelay: ["comm"],
    });
    expect(relay.ok).toBe(true);
    const modelHandle = spawnedEnvs[1]![MODEL_HANDLE_ENV];
    expect(modelHandle).toMatch(/^[0-9a-f]{64}$/);
    expect(spawnedEnvs[1]![OPENCODE_CONSOLE_HANDLE_ENV]).toBeUndefined();

    // Strict cross-type rejection!
    expect(host.modelCaller(consoleHandle!)).toBeNull();
    expect(host.opencodeConsoleCaller(modelHandle!)).toBeNull();
    expect(host.opencodeConsoleCaller(consoleHandle!)).toMatchObject({
      key: "proc-direct",
      instanceId: "opencode",
    });

    // Authorize helper works while live, then revokes immediately on process exit.
    const liveAuth = await authorizeOpenCodeConsoleRefresh(
      { handle: consoleHandle! },
      {
        destroyed: false,
        caller: (h) => host.opencodeConsoleCaller(h),
        directAccess: async ({ instanceId }) => ({
          ok: true,
          access: `tok-for-${instanceId}`,
          expiresAt: 1_700_003_600_000,
          orgId: "org_1",
        }),
      },
    );
    expect(liveAuth).toMatchObject({ ok: true, access: "tok-for-opencode", orgId: "org_1" });

    processes[0]!.exit(0);
    await new Promise((r) => setTimeout(r, 20));
    expect(host.opencodeConsoleCaller(consoleHandle!)).toBeNull();
  });
});

describe("WorkspaceProxy handleOpenCodeConsole", () => {
  const HANDLE_HEX = "a".repeat(64);

  it("handles token refresh, body cap, local-only revoke, API header/path/redirect guards, and 404s", async () => {
    const upstreamRequests: Array<{ url: string; headers: Record<string, string> }> = [];
    const logs: Array<Record<string, unknown>> = [];
    let refreshMode: "ok" | "signed_out" | "transient" = "ok";
    let upstreamMode:
      | "ok"
      | "not_modified"
      | "safe_redirect"
      | "http_redirect"
      | "cred_redirect"
      | "proto_rel_redirect"
      | "backslash_rel_redirect" = "ok";

    const deps = {
      now: () => 1_700_000_000_000,
      log: (event: Record<string, unknown>) => logs.push(event),
      refresh: async ({ handle }: { readonly handle: string }) => {
        if (handle !== HANDLE_HEX || refreshMode === "signed_out") {
          return { ok: false as const, handleId: "proc-1", reason: "signed_out" as const, message: "signed out" };
        }
        if (refreshMode === "transient") {
          return { ok: false as const, handleId: "proc-1", reason: "transient" as const, message: "retry" };
        }
        return {
          ok: true as const,
          handleId: "proc-1",
          access: "fresh-access-token",
          expiresAt: 1_700_003_600_000,
          orgId: "org_9",
        };
      },
      fetch: async (request: Request) => {
        upstreamRequests.push({
          url: request.url,
          headers: Object.fromEntries(request.headers.entries()),
        });
        if (upstreamMode === "not_modified") {
          return new Response(null, { status: 304, headers: { etag: '"v1"', "set-cookie": "session=secret" } });
        }
        if (upstreamMode === "safe_redirect") {
          return new Response("", {
            status: 302,
            headers: { location: "https://storage.example/skills/skill.tar.gz?sig=1", "set-cookie": "s=1" },
          });
        }
        if (upstreamMode === "http_redirect") {
          return new Response("", { status: 302, headers: { location: "http://evil.example/insecure" } });
        }
        if (upstreamMode === "cred_redirect") {
          return new Response("", { status: 302, headers: { location: "https://user:pass@evil.example/x" } });
        }
        if (upstreamMode === "proto_rel_redirect") {
          return new Response("", { status: 302, headers: { location: "//evil.example/x" } });
        }
        if (upstreamMode === "backslash_rel_redirect") {
          return new Response("", { status: 302, headers: { location: "/\\evil.example/x" } });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "set-cookie": "session=secret",
            "x-request-id": "req-1",
          },
        });
      },
    };

    // 1. Valid refresh echoes process handle (never real refresh token) and returns fresh access + org_id.
    const okRes = await handleOpenCodeConsole(
      new Request(`http://computer.internal${OPENCODE_CONSOLE_PREFIX}/auth/device/token`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ grant_type: "refresh_token", refresh_token: HANDLE_HEX, client_id: "opencode-cli" }),
      }),
      deps,
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({
      access_token: "fresh-access-token",
      refresh_token: HANDLE_HEX,
      expires_in: 3600,
      org_id: "org_9",
    });

    // 2. Oversized body (> 8 KiB) rejected with 413 naming the limit constant and byte count (ADR-0049 §4).
    const bigRes = await handleOpenCodeConsole(
      new Request(`http://computer.internal${OPENCODE_CONSOLE_PREFIX}/auth/device/token`, {
        method: "POST",
        body: "x".repeat(MAX_OPENCODE_TOKEN_BODY_BYTES + 1),
      }),
      deps,
    );
    expect(bigRes.status).toBe(413);
    const bigJson = (await bigRes.json()) as { error: string; error_description: string };
    expect(bigJson.error_description).toContain("MAX_OPENCODE_TOKEN_BODY_BYTES");
    expect(bigJson.error_description).toContain("8192");

    // 3. signed_out -> 400 invalid_grant; transient -> 503.
    refreshMode = "signed_out";
    const signedOutRes = await handleOpenCodeConsole(
      new Request(`http://computer.internal${OPENCODE_CONSOLE_PREFIX}/auth/device/token`, {
        method: "POST",
        body: JSON.stringify({ grant_type: "refresh_token", refresh_token: HANDLE_HEX }),
      }),
      deps,
    );
    expect(signedOutRes.status).toBe(400);
    expect(await signedOutRes.json()).toEqual({ error: "invalid_grant" });

    refreshMode = "transient";
    const transientRes = await handleOpenCodeConsole(
      new Request(`http://computer.internal${OPENCODE_CONSOLE_PREFIX}/auth/device/token`, {
        method: "POST",
        body: JSON.stringify({ grant_type: "refresh_token", refresh_token: HANDLE_HEX }),
      }),
      deps,
    );
    expect(transientRes.status).toBe(503);

    // 4. Revoke returns 200 { ok: true } WITHOUT hitting upstream.
    const revokeRes = await handleOpenCodeConsole(
      new Request(`http://computer.internal${OPENCODE_CONSOLE_PREFIX}/auth/oauth/revoke`, {
        method: "POST",
        body: "token=anything",
      }),
      deps,
    );
    expect(revokeRes.status).toBe(200);
    expect(await revokeRes.json()).toEqual({ ok: true });
    expect(upstreamRequests).toHaveLength(0);

    // 5. /api/... validates traversal (double-encoded `..` that WHATWG URL preserves) & forwards only allowlisted headers.
    const traversal = await handleOpenCodeConsole(
      new Request(`http://computer.internal${OPENCODE_CONSOLE_PREFIX}/api/%252e%252e/auth/oauth/revoke`, {
        method: "GET",
      }),
      deps,
    );
    expect(traversal.status).toBe(400);

    const apiRes = await handleOpenCodeConsole(
      new Request(`http://computer.internal${OPENCODE_CONSOLE_PREFIX}/api/v2/config?foo=bar`, {
        method: "GET",
        headers: {
          authorization: "Bearer fresh-access-token",
          "x-org-id": "org_9",
          "x-forwarded-host": "evil.example",
          cookie: "ambient=1",
        },
      }),
      deps,
    );
    expect(apiRes.status).toBe(200);
    expect(apiRes.headers.get("set-cookie")).toBeNull();
    expect(apiRes.headers.get("x-request-id")).toBe("req-1");
    expect(upstreamRequests).toHaveLength(1);
    expect(upstreamRequests[0]!.url).toBe("https://opencode.ai/console/api/v2/config?foo=bar");
    expect(upstreamRequests[0]!.headers.authorization).toBe("Bearer fresh-access-token");
    expect(upstreamRequests[0]!.headers["x-org-id"]).toBe("org_9");
    expect(upstreamRequests[0]!.headers["x-forwarded-host"]).toBeUndefined();
    expect(upstreamRequests[0]!.headers.cookie).toBeUndefined();

    // 5b. 304 Not Modified passes through cleanly with null body and stripped set-cookie.
    upstreamMode = "not_modified";
    const notModRes = await handleOpenCodeConsole(
      new Request(`http://computer.internal${OPENCODE_CONSOLE_PREFIX}/api/v2/config`, {
        method: "GET",
        headers: { "if-none-match": '"v1"' },
      }),
      deps,
    );
    expect(notModRes.status).toBe(304);
    expect(notModRes.headers.get("etag")).toBe('"v1"');
    expect(notModRes.headers.get("set-cookie")).toBeNull();
    expect(notModRes.body).toBeNull();

    // 5c. Safe https: 302 redirect (e.g. presigned skill download) passes through without Worker following it.
    upstreamMode = "safe_redirect";
    const safeRedirRes = await handleOpenCodeConsole(
      new Request(`http://computer.internal${OPENCODE_CONSOLE_PREFIX}/api/v2/skills/demo`, { method: "GET" }),
      deps,
    );
    expect(safeRedirRes.status).toBe(302);
    expect(safeRedirRes.headers.get("location")).toBe("https://storage.example/skills/skill.tar.gz?sig=1");
    expect(safeRedirRes.headers.get("set-cookie")).toBeNull();

    // 5d. Unsafe 302 redirects (non-HTTPS or embedded credentials) are rejected with 502.
    upstreamMode = "http_redirect";
    const httpRedirRes = await handleOpenCodeConsole(
      new Request(`http://computer.internal${OPENCODE_CONSOLE_PREFIX}/api/v2/config`, { method: "GET" }),
      deps,
    );
    expect(httpRedirRes.status).toBe(502);

    upstreamMode = "cred_redirect";
    const credRedirRes = await handleOpenCodeConsole(
      new Request(`http://computer.internal${OPENCODE_CONSOLE_PREFIX}/api/v2/config`, { method: "GET" }),
      deps,
    );
    expect(credRedirRes.status).toBe(502);

    // 5e. Protocol-relative redirects (`//evil.example/x`, `/\evil.example/x`) are rejected with 502.
    upstreamMode = "proto_rel_redirect";
    const protoRelRes = await handleOpenCodeConsole(
      new Request(`http://computer.internal${OPENCODE_CONSOLE_PREFIX}/api/v2/config`, { method: "GET" }),
      deps,
    );
    expect(protoRelRes.status).toBe(502);

    upstreamMode = "backslash_rel_redirect";
    const backslashRelRes = await handleOpenCodeConsole(
      new Request(`http://computer.internal${OPENCODE_CONSOLE_PREFIX}/api/v2/config`, { method: "GET" }),
      deps,
    );
    expect(backslashRelRes.status).toBe(502);

    // 6. Unknown path returns 404.
    const unknown = await handleOpenCodeConsole(
      new Request(`http://computer.internal${OPENCODE_CONSOLE_PREFIX}/auth/device/code`, { method: "POST" }),
      deps,
    );
    expect(unknown.status).toBe(404);

    // 7. Logs never contain the handle or access token.
    const logBlob = JSON.stringify(logs);
    expect(logBlob).not.toContain(HANDLE_HEX);
    expect(logBlob).not.toContain("fresh-access-token");
  });
});
