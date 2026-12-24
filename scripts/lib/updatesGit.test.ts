// @effect-diagnostics nodeBuiltinImport:off globalFetch:off
// `recentBumpReports` and `filterPollBumpRuns` (#388): queries `event=workflow_dispatch` on `bump.yml` and filters to
// runs titled `"t3 bump"` (excluding in-app `"Update <id>"` runs) so `DETERMINISTIC_FAILURES_TO_STOP` stays live.
import * as assert from "node:assert/strict";
import { describe, it } from "node:test";

import { BUMP_POLL_RUN_TITLE, filterPollBumpRuns, recentBumpReports } from "./updatesGit.ts";

void describe("recentBumpReports (#388)", () => {
  void it("filters workflow_dispatch runs to those titled 't3 bump' and excludes Update runs", () => {
    const filtered = filterPollBumpRuns([
      { id: 1, display_title: "Update 1234-5678", name: "t3 bump" },
      { id: 2, display_title: BUMP_POLL_RUN_TITLE, name: "t3 bump" },
      { id: 3, name: BUMP_POLL_RUN_TITLE },
      { id: 4, display_title: "Something else" },
    ]);
    assert.deepEqual(
      filtered.map((run) => run.id),
      [2, 3],
    );
  });

  void it("queries event=workflow_dispatch and only inspects artifacts for 't3 bump' runs", async () => {
    const requestedUrls: Array<string> = [];
    const originalFetch = globalThis.fetch;
    const originalToken = process.env.GITHUB_TOKEN;
    const originalRepo = process.env.GITHUB_REPOSITORY;

    process.env.GITHUB_TOKEN = "test-token";
    process.env.GITHUB_REPOSITORY = "spiritledsoftware/t3flare";
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(url);
      if (url.includes("/actions/workflows/bump.yml/runs?")) {
        return new Response(
          JSON.stringify({
            workflow_runs: [
              { id: 10, display_title: "Update abc", name: "t3 bump" },
              { id: 11, display_title: "t3 bump", name: "t3 bump" },
              { id: 12, display_title: "Update def", name: "t3 bump" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/actions/runs/11/artifacts")) {
        return new Response(JSON.stringify({ artifacts: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    try {
      const reports = await recentBumpReports(2);
      assert.deepEqual(reports, []);
      assert.equal(requestedUrls.length, 2);
      assert.equal(
        requestedUrls[0],
        "https://api.github.com/repos/spiritledsoftware/t3flare/actions/workflows/bump.yml/runs?event=workflow_dispatch&branch=main&status=completed&per_page=30",
      );
      assert.equal(
        requestedUrls[1],
        "https://api.github.com/repos/spiritledsoftware/t3flare/actions/runs/11/artifacts?name=bump",
      );
    } finally {
      globalThis.fetch = originalFetch;
      if (originalToken === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = originalToken;
      if (originalRepo === undefined) delete process.env.GITHUB_REPOSITORY;
      else process.env.GITHUB_REPOSITORY = originalRepo;
    }
  });
});
