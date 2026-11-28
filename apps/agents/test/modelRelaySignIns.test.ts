// A sign-in endpoint on the model relay (SPI-1171): the CLI's request goes with the Credential broker's token of that
// request as a bearer, shaped by the sign-in's rules (the Session's own table, `SIGN_IN_REQUESTS`), and a sign-in that
// gives no token answers the CLI naming the sign-in, in its API's shape, and is the process's last answer for t3.
import { LEGACY_CLAUDE_NOTICE, type SignIn } from "@t3flare/models/endpoints";
import type { RelaySignInRefusal, RelayTarget } from "@t3flare/models/relay";
import type { UsageEntry } from "@t3flare/models/usage";
import type { EndpointFailureRecord } from "@t3flare/session-protocol";
import { describe, expect, it } from "vitest";

import { credentialFailure } from "../src/session/credentialFailure.ts";
import { planUsagePayload } from "../src/session/planUsage.ts";
import {
  handleModelRelay,
  MAX_ROUTED_BODY_BYTES,
  type ModelRelayDeps,
  type ModelRelayGrant,
} from "../src/workspace/modelRelay.ts";

const HANDLE = "b".repeat(64);

const target = (auth: SignIn, token: string, extra: Partial<RelayTarget> = {}): RelayTarget => ({
  api: "openai-responses",
  auth,
  baseUrl: auth === "chatgpt" ? "https://api.openai.com/v1" : "https://api.business.githubcopilot.com",
  headers: { authorization: `Bearer ${token}` },
  ...extra,
});
const granted = (relayTarget: RelayTarget): ModelRelayGrant => ({
  kind: "granted",
  handleId: "proc-7",
  cli: "opencode",
  workspace: "ws-1",
  target: relayTarget,
});
const refused = (signIn: RelaySignInRefusal, status: number): ModelRelayGrant => ({
  kind: "refused",
  status,
  message: "no token",
  handleId: "proc-7",
  workspace: "ws-1",
  signIn,
});

interface Sent {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly text: string;
}

const harness = (grants: ReadonlyArray<ModelRelayGrant>, upstream?: (request: Request) => Response) => {
  const sent: Array<Sent> = [];
  const logs: Array<Record<string, unknown>> = [];
  const outcomes: Array<EndpointFailureRecord | null> = [];
  const usage: Array<UsageEntry> = [];
  let asked = 0;
  let now = 1_000_000;
  const deps: ModelRelayDeps = {
    limits: () => undefined,
    authorize: async (input) =>
      input.endpointId === null
        ? { kind: "known", handleId: "proc-7", cli: "claude", workspace: "ws-1" }
        : grants[Math.min(asked++, grants.length - 1)]!,
    fetch: async (request) => {
      sent.push({
        url: request.url,
        headers: Object.fromEntries(request.headers.entries()),
        text: await request.text(),
      });
      return (
        upstream?.(request) ??
        new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } })
      );
    },
    log: (event) => void logs.push(event),
    now: () => (now += 5),
    usage: (entry) => void usage.push(entry),
    outcome: async (_handle, failure) => void outcomes.push(failure),
  };
  return { deps, sent, logs, outcomes, usage };
};

const post = (path: string, body: string, headers: Record<string, string> = {}) =>
  new Request(`http://computer.internal/t3flare/model/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${HANDLE}`, ...headers },
    body,
  });

describe("a ChatGPT sign-in on the model relay", () => {
  it("sends the CLI's body by plan usage's rules (the Session's), with the token as a bearer and no handle", async () => {
    const h = harness([granted(target("chatgpt", "oai-access-1"))]);
    const body = {
      model: "gpt-6.1-sol",
      store: true,
      stream: true,
      max_output_tokens: 4096,
      metadata: { a: "b" },
      previous_response_id: "resp_1",
      input: [
        { role: "system", content: "Be brief." },
        { role: "user", content: "hi" },
      ],
      tools: [{ type: "tool_search" }, { type: "function", name: "shell", parameters: {} }],
    };
    expect((await handleModelRelay(post("chatgpt/responses", JSON.stringify(body)), h.deps)).status).toBe(200);
    const sent = h.sent[0]!;
    expect(sent.url).toBe("https://api.openai.com/v1/responses");
    expect(sent.headers.authorization).toBe("Bearer oai-access-1");
    expect(JSON.parse(sent.text)).toEqual(planUsagePayload(body));
    expect(JSON.parse(sent.text)).toMatchObject({
      store: false,
      stream: true,
      input: [{ role: "developer" }, { role: "user" }],
      tools: [{ type: "function" }],
    });
    expect(JSON.stringify(sent)).not.toContain(HANDLE);
    // The token's short id is logged, never the token.
    expect(h.logs.at(-1)).toMatchObject({
      status: 200,
      signIn: "chatgpt",
      credential: expect.stringMatching(/^[0-9a-f]{8}$/),
    });
    expect(JSON.stringify(h.logs)).not.toContain("oai-access-1");
  });

  it("takes each request's token from that request's grant: a token renewed mid-thread is the next request's", async () => {
    const h = harness([granted(target("chatgpt", "oai-access-1")), granted(target("chatgpt", "oai-access-2"))]);
    for (let turn = 0; turn < 2; turn++)
      await handleModelRelay(
        post("chatgpt/responses", '{"model":"gpt-6.1-sol","input":"hi","store":false,"stream":true}'),
        h.deps,
      );
    expect(h.sent.map((sent) => sent.headers.authorization)).toEqual(["Bearer oai-access-1", "Bearer oai-access-2"]);
    const ids = h.logs.map((log) => log.credential);
    expect(ids[0]).not.toBe(ids[1]);
  });

  it("passes a body plan usage takes as it is, byte for byte", async () => {
    const h = harness([granted(target("chatgpt", "oai-access-1"))]);
    const body = '{ "model":"gpt-6.1-sol", "input":"hi", "store":false, "stream":true, "n": 9007199254740993 }';
    await handleModelRelay(post("chatgpt/responses", body), h.deps);
    expect(h.sent[0]!.text).toBe(body);
  });

  it("does not make a CLI's non-streaming call a streamed one (plan usage's rule forces `stream: true`)", async () => {
    const h = harness([granted(target("chatgpt", "oai-access-1"))]);
    await handleModelRelay(
      post("chatgpt/responses", JSON.stringify({ model: "gpt-6.1-sol", input: "hi", temperature: 0 })),
      h.deps,
    );
    await handleModelRelay(
      post("chatgpt/responses", JSON.stringify({ model: "gpt-6.1-sol", input: "hi", stream: false, temperature: 0 })),
      h.deps,
    );
    const [absent, off] = h.sent.map((sent) => JSON.parse(sent.text) as Record<string, unknown>);
    expect(absent).not.toHaveProperty("stream");
    expect(off).toMatchObject({ stream: false, store: false });
    // The rest of plan usage's rules still apply.
    expect(absent).not.toHaveProperty("temperature");
  });

  it("records the usage of a relayed sign-in request, as SPI-1173 records any", async () => {
    const events = [
      { type: "response.created", response: { id: "r1", model: "gpt-6.1-sol", usage: null } },
      {
        type: "response.completed",
        response: {
          id: "r1",
          model: "gpt-6.1-sol",
          output: [],
          usage: {
            input_tokens: 100,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens: 7,
            output_tokens_details: { reasoning_tokens: 0 },
            total_tokens: 107,
          },
        },
      },
    ];
    const sse = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
    const h = harness(
      [granted(target("chatgpt", "oai-access-1"))],
      () => new Response(sse, { headers: { "content-type": "text/event-stream" } }),
    );
    const response = await handleModelRelay(
      post("chatgpt/responses", '{"model":"gpt-6.1-sol","input":"hi","stream":true}'),
      h.deps,
    );
    await response.text();
    expect(h.usage).toMatchObject([{ endpointId: "chatgpt", modelId: "gpt-6.1-sol", input: 100, output: 7 }]);
  });

  it("refuses a body over the cap before sending anything", async () => {
    const h = harness([granted(target("chatgpt", "oai-access-1"))]);
    const response = await handleModelRelay(post("chatgpt/responses", "x".repeat(MAX_ROUTED_BODY_BYTES + 1)), h.deps);
    expect(response.status).toBe(413);
    expect(h.sent).toEqual([]);
  });
});

describe("a sign-in's paths on the model relay", () => {
  it("refuses every path but the sign-in's inference calls, sending nothing anywhere (no account or key-minting call)", async () => {
    const chatgpt = harness([granted(target("chatgpt", "oai-access-1"))]);
    for (const path of ["chatgpt/models", "chatgpt/files", "chatgpt/chat/completions", "chatgpt/responses/compact"])
      expect((await handleModelRelay(post(path, "{}"), chatgpt.deps)).status, path).toBe(404);
    // Only a POST: no GET, HEAD, PUT or DELETE (review 2).
    for (const method of ["GET", "HEAD", "PUT", "DELETE", "PATCH"]) {
      const request = new Request("http://computer.internal/t3flare/model/chatgpt/responses", {
        method,
        headers: { authorization: `Bearer ${HANDLE}` },
        ...(method === "GET" || method === "HEAD" ? {} : { body: "{}" }),
      });
      expect((await handleModelRelay(request, chatgpt.deps)).status, method).toBe(404);
    }
    const copilot = harness([granted(target("copilot", "tid=copilot-1"))]);
    for (const path of ["copilot/chat/completions", "copilot/models", "copilot/v1/messages", "copilot/Responses"])
      expect((await handleModelRelay(post(path, "{}"), copilot.deps)).status, path).toBe(404);
    expect([...chatgpt.sent, ...copilot.sent]).toEqual([]);
    expect(chatgpt.logs.at(-1)).toMatchObject({ status: 404 });
  });

  it("carries each sign-in's inference calls", async () => {
    const cases: ReadonlyArray<readonly [SignIn, string, string]> = [
      ["chatgpt", "chatgpt/responses", "https://api.openai.com/v1/responses"],
      ["copilot", "copilot/responses", "https://api.business.githubcopilot.com/responses"],
    ];
    for (const [kind, path, url] of cases) {
      const h = harness([granted(target(kind, "tok-1"))]);
      expect(
        (await handleModelRelay(post(path, '{"model":"m","messages":[],"input":"hi"}'), h.deps)).status,
        path,
      ).toBe(200);
      expect(h.sent[0]!.url).toBe(url);
    }
  });

  it("redacts a sign-in token from an error answer that echoes it, whatever its shape", async () => {
    const plainToken = "Zq7xYw3Rk9Lm2Np5Tv8Bc4Df6Gh1Jk0";
    const h = harness([granted(target("chatgpt", plainToken))], () =>
      Response.json(
        { error: { type: "invalid_request_error", code: "invalid_api_key", message: `bad token ${plainToken}` } },
        { status: 401 },
      ),
    );
    const response = await handleModelRelay(post("chatgpt/responses", '{"model":"m","input":"hi"}'), h.deps);
    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain(plainToken);
    expect(h.outcomes.at(-1)).toMatchObject({
      code: "sign_in_refused",
      message: expect.stringContaining("ChatGPT sign-in"),
    });
  });
});

describe("a GitHub Copilot sign-in on the model relay", () => {
  const editor = { "Editor-Version": "vscode/1.107.0", "Copilot-Integration-Id": "vscode-chat" };

  it("goes to the token's base URL with the editor headers and pi-ai's dynamic headers, without a thinking-off reasoning", async () => {
    const h = harness([
      granted(target("copilot", "tid=copilot-1", { headers: { ...editor, authorization: "Bearer tid=copilot-1" } })),
    ]);
    const body = {
      model: "gpt-6.1-sol",
      reasoning: { effort: "none" },
      input: [{ role: "user", content: [{ type: "input_text", text: "hi" }] }],
    };
    await handleModelRelay(post("copilot/responses", JSON.stringify(body)), h.deps);
    const sent = h.sent[0]!;
    expect(sent.url).toBe("https://api.business.githubcopilot.com/responses");
    expect(sent.headers).toMatchObject({
      "editor-version": "vscode/1.107.0",
      "copilot-integration-id": "vscode-chat",
      "x-initiator": "user",
      "openai-intent": "conversation-edits",
      authorization: "Bearer tid=copilot-1",
    });
    expect(sent.headers).not.toHaveProperty("copilot-vision-request");
    expect(JSON.parse(sent.text)).not.toHaveProperty("reasoning");
  });

  it("marks a request after a tool's output as the agent's, and one with an image as vision", async () => {
    const h = harness([granted(target("copilot", "tid=copilot-1"))]);
    const input = [
      { role: "user", content: [{ type: "input_image", image_url: "data:image/png;base64,AAAA" }] },
      { type: "function_call", call_id: "c1", name: "shell", arguments: "{}" },
      { type: "function_call_output", call_id: "c1", output: "ok" },
    ];
    await handleModelRelay(post("copilot/responses", JSON.stringify({ model: "m", input })), h.deps);
    expect(h.sent[0]!.headers).toMatchObject({ "x-initiator": "agent", "copilot-vision-request": "true" });
  });
});

describe("a sign-in that gives no token", () => {
  it("answers the CLI in its API's shape naming the sign-in, and is the process's last answer for t3", async () => {
    const h = harness([
      refused({ api: "openai-responses", kind: "chatgpt", signedOut: true, problem: "it is not signed in" }, 401),
    ]);
    const response = await handleModelRelay(post("chatgpt/responses", "{}"), h.deps);
    expect(response.status).toBe(401);
    const answer = (await response.json()) as { error: { message: string } };
    expect(answer.error.message).toMatch(
      /The Model endpoint "chatgpt" is not signed in to ChatGPT \(it is not signed in\): sign in with ChatGPT again on the Settings page/,
    );
    expect(h.sent).toEqual([]);
    expect(h.outcomes).toEqual([
      {
        class: "permission_error",
        code: "sign_in_refused",
        retryable: false,
        stop: true,
        message: expect.stringContaining("not signed in to ChatGPT"),
        endpointId: "chatgpt",
        at: expect.any(Number),
      },
    ]);
    expect(h.logs.at(-1)).toMatchObject({ status: 401, signIn: "chatgpt", failure: { code: "sign_in_refused" } });
  });

  it("tells a CLI when to retry a passing failure the vendor asked to wait out, so its retries do not spin", async () => {
    const h = harness([
      refused(
        {
          api: "openai-responses",
          kind: "copilot",
          signedOut: false,
          problem: "its sign-in cannot be renewed yet",
          retryAt: 1_000_000 + 90_000,
        },
        503,
      ),
    ]);
    const response = await handleModelRelay(post("copilot/responses", "{}"), h.deps);
    expect(response.status).toBe(503);
    expect(Number(response.headers.get("retry-after"))).toBeGreaterThanOrEqual(89);
    expect(Number(response.headers.get("retry-after"))).toBeLessThanOrEqual(90);
    expect(h.outcomes[0]).toMatchObject({
      class: "provider_error",
      code: "unavailable",
      retryable: true,
      message: expect.stringContaining("could not get a GitHub Copilot token"),
    });
  });

  it("reports an actionable migration failure for a retired legacy auth:'claude' endpoint (SPI-1467)", () => {
    const failure = credentialFailure(
      { id: "claude", auth: "claude" as unknown as "api-key" },
      { apiKey: null, signedOut: true, problem: LEGACY_CLAUDE_NOTICE },
    );
    expect(failure).toEqual({
      endpointId: "claude",
      kind: "signed_out",
      message: `The Model endpoint "claude": ${LEGACY_CLAUDE_NOTICE}`,
      retryable: false,
    });
  });
});
