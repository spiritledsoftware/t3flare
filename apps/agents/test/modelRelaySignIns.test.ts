// Security invariants for sign-in endpoints on the model relay (SPI-1171): only inference POST paths are allowed
// (blocking account/key-minting abuse) and echoed sign-in tokens are redacted from upstream errors.
import type { SignIn } from "@t3flare/models/endpoints";
import type { RelayTarget } from "@t3flare/models/relay";
import type { EndpointFailureRecord } from "@t3flare/session-protocol";
import { describe, expect, it } from "vitest";

import { handleModelRelay, type ModelRelayDeps, type ModelRelayGrant } from "../src/workspace/modelRelay.ts";

const HANDLE = "b".repeat(64);

const target = (auth: SignIn, token: string): RelayTarget => ({
  api: "openai-responses",
  auth,
  baseUrl: auth === "chatgpt" ? "https://api.openai.com/v1" : "https://api.business.githubcopilot.com",
  headers: { authorization: `Bearer ${token}` },
});

const harness = (grant: ModelRelayGrant, upstream?: (request: Request) => Response) => {
  const sent: Array<Request> = [];
  const outcomes: Array<EndpointFailureRecord | null> = [];
  const deps: ModelRelayDeps = {
    limits: () => undefined,
    authorize: async () => grant,
    fetch: async (request) => {
      sent.push(request);
      return upstream?.(request) ?? new Response('{"ok":true}', { status: 200 });
    },
    log: () => undefined,
    now: () => 1_000_000,
    usage: () => undefined,
    outcome: async (_handle, failure) => void outcomes.push(failure),
  };
  return { deps, sent, outcomes };
};

const post = (path: string, body: string) =>
  new Request(`http://computer.internal/t3flare/model/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${HANDLE}` },
    body,
  });

describe("sign-in security on the model relay", () => {
  it("refuses non-inference paths and non-POST methods without forwarding anything", async () => {
    const chatgpt = harness({
      kind: "granted",
      handleId: "proc-7",
      cli: "opencode",
      workspace: "ws-1",
      target: target("chatgpt", "oai-access-1"),
    });
    for (const path of ["chatgpt/models", "chatgpt/files", "chatgpt/chat/completions", "chatgpt/responses/compact"])
      expect((await handleModelRelay(post(path, "{}"), chatgpt.deps)).status, path).toBe(404);
    for (const method of ["GET", "HEAD", "PUT", "DELETE", "PATCH"]) {
      const request = new Request("http://computer.internal/t3flare/model/chatgpt/responses", {
        method,
        headers: { authorization: `Bearer ${HANDLE}` },
        ...(method === "GET" || method === "HEAD" ? {} : { body: "{}" }),
      });
      expect((await handleModelRelay(request, chatgpt.deps)).status, method).toBe(404);
    }
    const copilot = harness({
      kind: "granted",
      handleId: "proc-7",
      cli: "opencode",
      workspace: "ws-1",
      target: target("copilot", "tid=copilot-1"),
    });
    for (const path of ["copilot/chat/completions", "copilot/models", "copilot/v1/messages", "copilot/Responses"])
      expect((await handleModelRelay(post(path, "{}"), copilot.deps)).status, path).toBe(404);
    expect([...chatgpt.sent, ...copilot.sent]).toEqual([]);
  });

  it("redacts echoed sign-in tokens of arbitrary shape from error responses", async () => {
    const plainToken = "Zq7xYw3Rk9Lm2Np5Tv8Bc4Df6Gh1Jk0";
    const h = harness(
      {
        kind: "granted",
        handleId: "proc-7",
        cli: "opencode",
        workspace: "ws-1",
        target: target("chatgpt", plainToken),
      },
      () =>
        Response.json(
          { error: { type: "invalid_request_error", code: "invalid_api_key", message: `bad token ${plainToken}` } },
          { status: 401 },
        ),
    );
    const response = await handleModelRelay(post("chatgpt/responses", '{"model":"m","input":"hi"}'), h.deps);
    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain(plainToken);
    expect(h.outcomes.at(-1)).toMatchObject({ code: "sign_in_refused" });
  });
});
