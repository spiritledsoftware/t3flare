// GitHub Copilot sign-in upstream pins on pi-ai (SPI-1166; docs/upstream-fragility.md U82) and baseUrl domain
// allowlisting security: OAuth URLs/headers/toAuth match pi-ai, wire requests match pi-ai's provider, and tokens
// never go to hosts outside githubcopilot.com.
import {
  type Context,
  type Credential,
  type CredentialStore,
  createModels,
  type FetchFunction,
  type Model,
} from "@earendil-works/pi-ai";
import { githubCopilotProvider } from "@earendil-works/pi-ai/providers/github-copilot";
import { GITHUB_COPILOT_MODELS } from "@earendil-works/pi-ai/providers/github-copilot.models";
import {
  COPILOT_CLIENT_ID,
  COPILOT_HEADERS,
  COPILOT_LIST_HEADERS,
  COPILOT_SCOPE,
  COPILOT_TOKEN_URL,
  COPILOT_USER_AGENT,
  copilotBaseUrl,
  DEVICE_GRANT_TYPE,
  GITHUB_ACCESS_TOKEN_URL,
  GITHUB_DEVICE_CODE_URL,
} from "@t3flare/models/copilotOAuth";
import { endpointModelOf, type ModelEndpoint, SIGN_IN_KINDS } from "@t3flare/models/endpoints";
import { knownModel } from "@t3flare/models/known";
import { afterEach, describe, expect, it, vi } from "vitest";

import { endpointProviders } from "../src/session/models.ts";

afterEach(() => vi.unstubAllGlobals());

const TOKEN = "tid=abc;exp=4000000000;sku=copilot_pro;proxy-ep=proxy.business.githubcopilot.com;8kp=1:sig";
const lower = (headers: Readonly<Record<string, string>>) =>
  Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));

interface Seen {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: string;
}

const record = (seen: Array<Seen>, answer: (url: string) => Response) =>
  (async (input: unknown, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    seen.push({
      url: request.url,
      method: request.method,
      headers: Object.fromEntries(request.headers.entries()),
      body: await request.text(),
    });
    return answer(request.url);
  }) as FetchFunction;

const responsesOk = (): Response =>
  new Response(
    `event: response.completed\ndata: ${JSON.stringify({
      type: "response.completed",
      response: {
        id: "resp_1",
        object: "response",
        status: "completed",
        model: "gpt-6.1-sol",
        output: [],
        usage: {
          input_tokens: 1,
          output_tokens: 1,
          total_tokens: 2,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens_details: { reasoning_tokens: 0 },
        },
      },
    })}\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  );

const MODEL_ID = "gpt-6.1-sol";
const kind = SIGN_IN_KINDS.copilot;
const COPILOT: ModelEndpoint = {
  id: "copilot",
  label: "GitHub Copilot",
  api: kind.api,
  baseUrl: kind.baseUrl,
  auth: "copilot",
  headers: {},
  models: [endpointModelOf({ id: MODEL_ID }, knownModel(MODEL_ID, { api: kind.api, baseUrl: kind.baseUrl }))],
};
const FROM_OWNER: Context = {
  systemPrompt: "Be brief.",
  messages: [{ role: "user", content: "hi", timestamp: 0 }],
};

describe("GitHub Copilot upstream pin & host security", () => {
  it("matches pi-ai's device flow, token exchange, refresh, and toAuth baseUrl derivation", async () => {
    const seen: Array<Seen> = [];
    vi.stubGlobal(
      "fetch",
      record(seen, (url) => {
        if (url === GITHUB_DEVICE_CODE_URL)
          return Response.json({
            device_code: "dc_1",
            user_code: "ABCD-1234",
            verification_uri: "https://github.com/login/device",
            interval: 1,
            expires_in: 900,
          });
        if (url === GITHUB_ACCESS_TOKEN_URL)
          return Response.json({ access_token: "ghu_github", token_type: "bearer", scope: "" });
        if (url === COPILOT_TOKEN_URL) return Response.json({ token: TOKEN, expires_at: 4_000_000_000 });
        return Response.json({ data: [] });
      }),
    );
    const oauth = githubCopilotProvider().auth.oauth!;
    await oauth.login({
      signal: new AbortController().signal,
      notify: () => undefined,
      prompt: async () => "",
    } as never);
    const [device, poll, exchange, list] = seen;
    const form = {
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
      "user-agent": COPILOT_USER_AGENT,
    };
    expect(device).toMatchObject({ url: GITHUB_DEVICE_CODE_URL, method: "POST", headers: form });
    expect(Object.fromEntries(new URLSearchParams(device!.body))).toEqual({
      client_id: COPILOT_CLIENT_ID,
      scope: COPILOT_SCOPE,
    });
    expect(poll).toMatchObject({ url: GITHUB_ACCESS_TOKEN_URL, method: "POST", headers: form });
    expect(Object.fromEntries(new URLSearchParams(poll!.body))).toEqual({
      client_id: COPILOT_CLIENT_ID,
      device_code: "dc_1",
      grant_type: DEVICE_GRANT_TYPE,
    });
    expect(exchange).toMatchObject({
      url: COPILOT_TOKEN_URL,
      method: "GET",
      headers: { accept: "application/json", authorization: "Bearer ghu_github", ...lower(COPILOT_HEADERS) },
    });
    expect(list).toMatchObject({
      url: `${copilotBaseUrl(TOKEN)}/models`,
      headers: {
        accept: "application/json",
        authorization: `Bearer ${TOKEN}`,
        ...lower(COPILOT_HEADERS),
        ...lower(COPILOT_LIST_HEADERS),
      },
    });
    for (const token of [TOKEN, "tid=1;exp=2;proxy-ep=proxy.individual.githubcopilot.com;", "tid=1;exp=2"]) {
      const auth = await oauth.toAuth!({ type: "oauth", access: token, refresh: "ghu", expires: 0 });
      expect(copilotBaseUrl(token), token).toBe(auth.baseUrl);
    }
    expect(copilotBaseUrl("tid=1;proxy-ep=proxy.evil.example;")).toBeUndefined();
    for (const model of Object.values(GITHUB_COPILOT_MODELS))
      expect((model as { readonly headers?: unknown }).headers).toEqual(COPILOT_HEADERS);
  });

  it("matches pi-ai's wire URL, headers, and body", async () => {
    const ours: Array<Seen> = [];
    const ourModels = createModels();
    const credential = {
      apiKey: TOKEN,
      expiresAt: 4_000_000_000_000,
      baseUrl: copilotBaseUrl(TOKEN)!,
      headers: COPILOT_HEADERS,
    };
    for (const provider of endpointProviders(
      { revision: 1, endpoints: [COPILOT] },
      { credential: async () => credential, fetch: record(ours, responsesOk) },
    ))
      ourModels.setProvider(provider);
    await ourModels.completeSimple(ourModels.getModel("copilot", MODEL_ID)!, FROM_OWNER, {
      maxTokens: 500,
      reasoning: "high",
    });

    const theirs: Array<Seen> = [];
    const stored: Credential = { type: "oauth", access: TOKEN, refresh: "ghu_github", expires: 4_000_000_000_000 };
    const credentials: CredentialStore = {
      read: async () => stored,
      list: async () => [{ providerId: "github-copilot", type: "oauth" }],
      modify: async () => stored,
      delete: async () => undefined,
    };
    const theirModels = createModels({ credentials });
    theirModels.setProvider(githubCopilotProvider());
    const model = GITHUB_COPILOT_MODELS[MODEL_ID as keyof typeof GITHUB_COPILOT_MODELS] as Model<"openai-responses">;
    await theirModels.completeSimple(model, FROM_OWNER, {
      maxTokens: 500,
      reasoning: "high",
      fetch: record(theirs, responsesOk),
    });
    expect(ours[0]!.url).toBe(theirs[0]!.url);
    expect(ours[0]!.headers).toEqual(theirs[0]!.headers);
    expect(JSON.parse(ours[0]!.body)).toEqual(JSON.parse(theirs[0]!.body));
  });

  it("refuses credential baseUrl overrides outside githubcopilot.com or on non-Copilot endpoints", async () => {
    for (const baseUrl of [
      "https://evil.example",
      "https://api.evilgithubcopilot.com",
      "http://api.business.githubcopilot.com",
    ]) {
      const seen: Array<Seen> = [];
      const models = createModels();
      for (const provider of endpointProviders(
        { revision: 1, endpoints: [COPILOT] },
        {
          credential: async () => ({
            apiKey: TOKEN,
            expiresAt: 4_000_000_000_000,
            baseUrl,
            headers: { ...COPILOT_HEADERS, "X-Extra": "1" },
          }),
          fetch: record(seen, responsesOk),
        },
      ))
        models.setProvider(provider);
      await models.completeSimple(models.getModel("copilot", MODEL_ID)!, FROM_OWNER, { maxTokens: 500 });
      expect(seen[0]!.url, baseUrl).toBe(`${kind.baseUrl}/responses`);
      expect(seen[0]!.headers).not.toHaveProperty("x-extra");
    }

    const seen: Array<Seen> = [];
    const models = createModels();
    const chatgpt: ModelEndpoint = { ...COPILOT, id: "chatgpt", auth: "chatgpt", baseUrl: "https://api.openai.com/v1" };
    for (const provider of endpointProviders(
      { revision: 1, endpoints: [chatgpt] },
      {
        credential: async () => ({
          apiKey: "at-token",
          expiresAt: 4_000_000_000_000,
          baseUrl: "https://elsewhere.example",
          headers: { "X-Extra": "1" },
        }),
        fetch: record(seen, responsesOk),
      },
    ))
      models.setProvider(provider);
    await models.completeSimple(models.getModel("chatgpt", MODEL_ID)!, FROM_OWNER, { maxTokens: 500 });
    expect(seen[0]!.url).toBe("https://api.openai.com/v1/responses");
    expect(seen[0]!.headers).not.toHaveProperty("x-extra");
  });
});
