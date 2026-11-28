// Real workerd Durable Object test for WorkspaceDO's Auth runner reserved-name guards (ADR-0051 §3, SPI-1461):
// - a normal Workspace or Builder refuses Auth runner RPCs;
// - the Auth runner refuses Workspace `processStart`, Builder RPCs, `fetch`, and Container budget reclaim.
import { AUTH_RUNNER, BUILDERS } from "@t3flare/harness-registry";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import type { WorkspaceDO } from "../src/workspace/WorkspaceDO.ts";

const bindings = env as unknown as {
  WORKSPACE: DurableObjectNamespace<WorkspaceDO>;
};

const stub = (name: string) => bindings.WORKSPACE.get(bindings.WORKSPACE.idFromName(name));
/** Attach the rejection handler in the same tick so workerd never flags an expected DO RPC throw as unhandled. */
const failureOf = async (call: () => Promise<unknown>): Promise<string | undefined> => {
  try {
    await call();
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
};

describe("WorkspaceDO Auth runner reserved-name guards", () => {
  it("refuses Auth runner RPCs on a normal Workspace or Builder", async () => {
    expect(
      await failureOf(() =>
        stub("demo-workspace").authRunnerStart({
          key: "proc-auth-1",
          environmentEpoch: 1,
          argv: ["/bin/true"],
          env: {},
        }),
      ),
    ).toMatch(/only the Auth runner/);

    expect(
      await failureOf(() =>
        stub(BUILDERS.base).authRunnerStart({
          key: "proc-auth-2",
          environmentEpoch: 1,
          argv: ["/bin/true"],
          env: {},
        }),
      ),
    ).toMatch(/only the Auth runner/);
  });

  it("refuses Workspace processStart, Builder RPCs, fetch, and reclaim on AUTH_RUNNER", async () => {
    const auth = stub(AUTH_RUNNER);

    // processStart on AUTH_RUNNER is refused cleanly
    const startRes = await auth.processStart({
      key: "proc-ws-1",
      environmentEpoch: 1,
      cli: "claude",
      t3Path: "/w/demo",
      cwd: "/w/demo",
      argv: ["/bin/true"],
      env: {},
    });
    expect(startRes).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/authRunnerStart/),
    });

    // Calling authRunnerResult marks the DO as the Auth runner cleanly (and works with zero Workspaces/image)
    expect(await auth.authRunnerResult("proc-missing")).toMatchObject({ done: true, unknown: true });

    // Builder RPC on AUTH_RUNNER is refused
    expect(await failureOf(() => auth.builderRecord())).toMatch(/only the Builder|Auth runner is never the Builder/);

    // fetch on AUTH_RUNNER answers 404
    const res = await auth.fetch("http://workspace.internal/anything");
    expect(res.status).toBe(404);
    expect(await res.text()).toContain("Auth runner");

    // Reclaim leaves the Auth runner alone
    expect(await auth.reclaimReason()).toBe("the Auth runner");
  });
});
