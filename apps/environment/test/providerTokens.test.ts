// @effect-diagnostics effectFnOpportunity:off globalDate:off nodeBuiltinImport:off
// Multi-owner GitHub App token scoping and fingerprint isolation across t3's own GitHub providers.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { ENVIRONMENT_GITHUB_PERMISSIONS } from "@t3flare/github-app/permissions";
import type * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { ChildProcessSpawner } from "effect/process";
import { HttpClient, HttpClientResponse } from "effect/http";
import { afterAll, describe, expect, it } from "vitest";

import * as GitHubAppAccess from "../../../t3code/packages/source-control-github/src/server/GitHubAppAccess.ts";
import * as GitHubAppSignIn from "../../../t3code/packages/source-control-github/src/server/GitHubAppSignIn.ts";
import * as GitHubCredentials from "../../../t3code/packages/source-control-github/src/server/GitHubCredentials.ts";
import * as GitHubPullRequestApi from "../../../t3code/packages/source-control-github/src/server/GitHubPullRequestApi.ts";
import * as GitHubPullRequestProvider from "../../../t3code/packages/source-control-github/src/server/GitHubPullRequestProvider.ts";
import * as GitHubQuota from "../../../t3code/packages/source-control-github/src/server/GitHubQuota.ts";
import { PinnedGitHubCredential } from "../../../t3code/packages/source-control-github/src/server/GitHubRequestPolicy.ts";
import * as GitHubRest from "../../../t3code/packages/source-control-github/src/server/GitHubRest.ts";
import * as GitHubSourceControlProvider from "../../../t3code/packages/source-control-github/src/server/GitHubSourceControlProvider.ts";
import * as TestSourceControlHost from "../../../t3code/packages/source-control-testing/src/TestSourceControlHost.ts";

import type { MintRequest } from "../src/agents/github.ts";
import { withProviderTokens, type GitHubRepo, type ProviderPins } from "../src/t3/providerTokens.ts";

const WORKSPACES: Readonly<Record<string, GitHubRepo>> = {
  "acme-web": { owner: "acme", name: "web" },
  "acme-api": { owner: "acme", name: "api" },
  "other-app": { owner: "other", name: "app" },
};

const repoAt = (cwd: string): GitHubRepo | undefined => WORKSPACES[/^\/w\/([^/]+)/.exec(cwd)?.[1] ?? ""];
const tokenFor = (request: MintRequest) => `token:${request.owner}:${[...request.repositories].sort().join(",")}`;
const GH_TOKEN = "token:acme:api,web";

const pinsOf = (mints: Array<MintRequest>): (() => ProviderPins) => {
  const pins: ProviderPins = {
    mint: async (request) => {
      mints.push(request);
      return { token: tokenFor(request), expiresAt: Date.now() + 3_600_000 };
    },
    invalidate: () => undefined,
    repoAt,
    reposOf: (owner) =>
      Object.values(WORKSPACES)
        .filter((repo) => repo.owner === owner)
        .map((repo) => repo.name),
  };
  return () => pins;
};

const covers = (auth: string, owner: string, name: string): boolean => {
  const match = /^Bearer token:([^:]+):(.*)$/.exec(auth);
  return match !== null && match[1] === owner.toLowerCase() && match[2]!.split(",").includes(name.toLowerCase());
};

const fakeGitHub = (seen: Array<string>) =>
  HttpClient.make((request) =>
    Effect.sync(() => {
      const url = new URL(request.url);
      const auth = request.headers.authorization ?? "";
      seen.push(`${request.method} ${url.pathname} ${auth}`);
      const json = (body: unknown, status = 200) =>
        HttpClientResponse.fromWeb(request, Response.json(body, { status }));
      if (url.pathname === "/user")
        return auth.startsWith("Bearer token:")
          ? json({ id: 7, login: "t3flare[bot]" })
          : json({ message: "Bad credentials" }, 401);
      const pulls = /^\/repos\/([^/]+)\/([^/]+)\/pulls$/.exec(url.pathname);
      if (pulls !== null && request.method === "POST") {
        return covers(auth, pulls[1]!, pulls[2]!)
          ? json({ number: 1, html_url: `https://github.com/${pulls[1]}/${pulls[2]}/pull/1` }, 201)
          : json({ message: "Resource not accessible by integration" }, 403);
      }
      return json({ message: "Not Found" }, 404);
    }),
  );

const appSignedOut = Layer.mock(GitHubAppSignIn.GitHubAppSignIn)({
  enabled: false,
  token: () => Effect.succeedNone,
  invalidate: () => Effect.void,
});

const ghAuthToken = Layer.succeed(
  GitHubCredentials.GitHubCredentials,
  GitHubCredentials.GitHubCredentials.of({
    get: (host) =>
      Effect.succeed({ host, token: Redacted.make(GH_TOKEN), source: "gh" as const, fingerprint: `${host}:gh` }),
    saved: () => Effect.succeedNone,
    fingerprint: (host, token) => Effect.succeed(`${host}:${token}`),
    invalidate: () => Effect.void,
  }),
);

const restLayer = (seen: Array<string>) => {
  const http = Layer.succeed(HttpClient.HttpClient, fakeGitHub(seen));
  return GitHubRest.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(ghAuthToken, http, appSignedOut)),
    Layer.provideMerge(GitHubQuota.layer),
    Layer.provideMerge(SourceControlRateLimit.layer),
  );
};

const gitHost = TestSourceControlHost.layer({
  process: {
    run: (input) => {
      const repo = repoAt(input.cwd ?? "");
      const remotes =
        input.args[0] === "remote" && repo !== undefined
          ? `origin\thttps://github.com/${repo.owner}/${repo.name}.git (fetch)\norigin\thttps://github.com/${repo.owner}/${repo.name}.git (push)\n`
          : "";
      return Effect.succeed({
        exitCode: ChildProcessSpawner.ExitCode(remotes === "" ? 1 : 0),
        stdout: remotes,
        stderr: "",
        stdoutTruncated: false,
        stderrTruncated: false,
      });
    },
  },
});

const stockSourceControl = (seen: Array<string>) =>
  GitHubSourceControlProvider.make.pipe(Effect.provide(Layer.mergeAll(restLayer(seen), gitHost, NodeServices.layer)));

const stockPullRequests = (seen: Array<string>) =>
  GitHubPullRequestProvider.make.pipe(
    Effect.provide(
      GitHubPullRequestApi.layer.pipe(
        Layer.provideMerge(GitHubAppAccess.layer),
        Layer.provideMerge(restLayer(seen)),
        Layer.provide(TestSourceControlHost.layer()),
        Layer.provide(NodeServices.layer),
      ),
    ),
  );

const bodyDir = mkdtempSync(join(tmpdir(), "t3flare-provider-tokens-"));
afterAll(() => rmSync(bodyDir, { recursive: true, force: true }));
const bodyFile = (() => {
  const path = join(bodyDir, "body.md");
  writeFileSync(path, "The change.\n");
  return path;
})();

const createIn = (provider: SourceControlProvider.SourceControlProvider["Service"], cwd: string) =>
  provider.createChangeRequest({ cwd, baseRefName: "main", headSelector: "feature", title: "A change", bodyFile });

describe("t3's GitHub operations in an Environment with Projects under two owners", () => {
  it("opens it with a token minted for the repo's owner, covering that owner's Projects", async () => {
    const seen: Array<string> = [];
    const mints: Array<MintRequest> = [];
    await Effect.runPromise(
      stockSourceControl(seen).pipe(
        Effect.flatMap((stock) => {
          const provider = withProviderTokens(stock, pinsOf(mints));
          return Effect.all([createIn(provider, "/w/other-app"), createIn(provider, "/w/acme-api")]);
        }),
      ),
    );
    expect(mints).toEqual([
      { owner: "other", repositories: ["app"], permissions: ENVIRONMENT_GITHUB_PERMISSIONS },
      { owner: "acme", repositories: ["web", "api"], permissions: ENVIRONMENT_GITHUB_PERMISSIONS },
    ]);
    expect(seen).toEqual([
      "POST /repos/other/app/pulls Bearer token:other:app",
      "POST /repos/acme/api/pulls Bearer token:acme:api,web",
    ]);
  });

  it("verifies pinned pull request credentials per owner and keys extra-repo tokens apart so t3 never batches onto them", async () => {
    const seen: Array<string> = [];
    const mints: Array<MintRequest> = [];
    const identity = await Effect.runPromise(
      stockPullRequests(seen).pipe(
        Effect.flatMap((stock) => {
          const provider = withProviderTokens(stock, pinsOf(mints));
          return provider.withVerifiedCredential!(
            { cwd: "/w/acme-web", host: "github.com", repository: "other/app" },
            (verified) => Effect.map(PinnedGitHubCredential, (pin) => ({ verified, pin })),
          );
        }),
      ),
    );
    expect(identity.verified.credentialFingerprint).toBe("github.com:t3flare-app:other");
    expect(identity.pin === null ? undefined : Redacted.value(identity.pin.token)).toBe("token:other:app");
    expect(seen).toEqual(["GET /user Bearer token:other:app"]);

    const extraMints: Array<MintRequest> = [];
    const extraFingerprint = await Effect.runPromise(
      stockPullRequests([]).pipe(
        Effect.flatMap((stock) =>
          withProviderTokens(stock, pinsOf(extraMints)).withVerifiedCredential!(
            { cwd: "/w/acme-web", host: "github.com", repository: "Other/Elsewhere" },
            (verified) => Effect.succeed(verified.credentialFingerprint),
          ),
        ),
      ),
    );
    expect(extraMints).toEqual([
      { owner: "other", repositories: ["app", "elsewhere"], permissions: ENVIRONMENT_GITHUB_PERMISSIONS },
    ]);
    expect(extraFingerprint).toBe("github.com:t3flare-app:other:elsewhere");
  });
});
