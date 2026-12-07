/**
 * Era probe security & protocol-downgrade prevention: token refresh, step-up challenges, redirect-with-token refusal,
 * and never downgrading to Legacy on 429/503/HTML.
 */
// @effect-diagnostics asyncFunction:off preferEffectArray:off
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { recordingClock, run, TARGET, testDeps, failedWith } from "./core.fixture.ts";
import { type FakeServer, fetchTo, hostileServer, modernServer, rpcMethods } from "./fakes.fixture.ts";
import { ProtocolViolation, ServerError, SignInRequired, StepUpRequired, Unreachable } from "./types.ts";
import { connect, type McpDeps } from "./index.ts";

const probeAnswered = (answer: () => Response, limit = Number.POSITIVE_INFINITY) => {
  let answered = 0;
  return hostileServer(modernServer(), (_request, rpc) => {
    if (rpc?.method !== "server/discover" || answered >= limit) return undefined;
    answered += 1;
    return answer();
  });
};

const outcome = (deps: McpDeps, clock = recordingClock().clock) =>
  run(
    connect(TARGET, deps).pipe(
      Effect.map((connection) => ({ connected: connection.era })),
      Effect.catch((error) => Effect.succeed({ failed: error })),
    ),
    clock,
  );

const paths = (server: FakeServer) => server.received.map((received) => new URL(received.url).pathname);

describe("probe security & downgrade boundaries", () => {
  it("refreshes a stale token once on 401 before failing SignInRequired, and parses 403 insufficient_scope into StepUpRequired", async () => {
    const server401 = probeAnswered(() => new Response("Unauthorized", { status: 401 }));
    const asked: Array<boolean> = [];
    const deps = testDeps(fetchTo(server401), {
      auth: (stale) =>
        Effect.sync(() => {
          asked.push(stale);
          return stale ? "fresh-token" : "old-token";
        }),
    });

    expect(await outcome(deps)).toEqual(failedWith(SignInRequired, { rejected: true }));
    expect(asked).toEqual([false, true]);

    const server403 = probeAnswered(
      () =>
        new Response("Forbidden", {
          status: 403,
          headers: {
            "www-authenticate":
              'Bearer error="insufficient_scope", scope="files:write", resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource"',
          },
        }),
    );
    expect(await outcome(testDeps(fetchTo(server403)))).toEqual(
      failedWith(StepUpRequired, {
        scope: "files:write",
        challenge: expect.objectContaining({ scope: "files:write", error: "insufficient_scope" }),
      }),
    );
  });

  it("never follows cross-origin redirects, nor same-origin redirects when a bearer token is in play", async () => {
    const cross = probeAnswered(
      () => new Response(null, { status: 302, headers: { location: "https://elsewhere.test/mcp" } }),
    );
    expect(await outcome(testDeps(fetchTo(cross)))).toEqual(failedWith(ServerError, { status: 302 }));
    expect(cross.received).toHaveLength(1);

    const sameOrigin = hostileServer(modernServer(), (request) =>
      new URL(request.url).pathname === "/mcp"
        ? new Response(null, { status: 307, headers: { location: "/mcp/" } })
        : undefined,
    );
    const withToken = testDeps(fetchTo(sameOrigin), { auth: () => Effect.succeed("token") });
    expect(await outcome(withToken)).toEqual(failedWith(ServerError, { status: 307 }));
    expect(new Set(paths(sameOrigin))).toEqual(new Set(["/mcp"]));
  });

  it("never silently downgrades to Legacy on 503, over-budget 429, or HTML 2xx", async () => {
    const s503 = probeAnswered(() => new Response("Down", { status: 503 }));
    expect(await outcome(testDeps(fetchTo(s503)))).toEqual(failedWith(Unreachable, { status: 503 }));
    expect(rpcMethods(s503)).not.toContain("initialize");

    const s429 = probeAnswered(() => new Response(null, { status: 429, headers: { "retry-after": "120" } }));
    const { clock, slept } = recordingClock();
    expect(await outcome(testDeps(fetchTo(s429)), clock)).toEqual(failedWith(Unreachable, { status: 429 }));
    expect(slept).toEqual([]);
    expect(rpcMethods(s429)).not.toContain("initialize");

    const html = probeAnswered(() => new Response("<html></html>", { headers: { "content-type": "text/html" } }));
    expect(await outcome(testDeps(fetchTo(html)))).toEqual(failedWith(ProtocolViolation));
    expect(rpcMethods(html)).not.toContain("initialize");
  });
});
