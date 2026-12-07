// The model relay's streaming usage parser (SPI-1173): chunk-split SSE parsing without buffering/altering bytes,
// MAX_USAGE_COPY_CHARS memory cap, and upstream cancellation / partial-usage flushing on cancel or error.
import { describe, expect, it } from "vitest";

import type { EndpointApi } from "@t3flare/models/endpoints";
import { modelRoutedRelayUrl } from "@t3flare/models/relay";
import type { UsageEntry } from "@t3flare/models/usage";

import { handleModelRelay, type ModelRelayDeps, type ModelRelayGrant } from "../src/workspace/modelRelay.ts";
import { MAX_USAGE_COPY_CHARS } from "../src/workspace/relayUsage.ts";

const HANDLE = "a".repeat(64);
const KEY = "sk-endpoint-secret-1";

const grantOf = (api: EndpointApi, cli = "codex"): ModelRelayGrant => ({
  kind: "granted",
  handleId: "proc-1",
  cli,
  workspace: "ws-1",
  target: { api, auth: "api-key", baseUrl: "https://api.example.com/v1", headers: { authorization: `Bearer ${KEY}` } },
});

const sse = (events: ReadonlyArray<unknown>, named = false): string =>
  events
    .map(
      (event) =>
        `${named ? `event: ${(event as { type?: string }).type ?? "message"}\n` : ""}data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`,
    )
    .join("");

const pieces = (text: string, size: number): ReadableStream<Uint8Array> => {
  const bytes = new TextEncoder().encode(text);
  let at = 0;
  return new ReadableStream({
    pull(controller) {
      if (at >= bytes.length) return controller.close();
      controller.enqueue(bytes.slice(at, at + size));
      at += size;
    },
  });
};

const relay = async (options: {
  readonly api: EndpointApi;
  readonly cli?: string;
  readonly body: string;
  readonly url?: string;
  readonly request?: string;
  readonly size?: number;
}) => {
  const recorded: Array<UsageEntry> = [];
  const grant = grantOf(options.api, options.cli);
  const deps: ModelRelayDeps = {
    limits: () => undefined,
    authorize: async (input) =>
      input.endpointId === null
        ? { kind: "known", handleId: "proc-1", cli: grant.kind === "granted" ? grant.cli : "codex", workspace: "ws-1" }
        : grant,
    fetch: async () =>
      new Response(pieces(options.body, options.size ?? 3), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
    log: () => undefined,
    now: () => 1_700_000_000_000,
    usage: (entry) => void recorded.push(entry),
  };
  const response = await handleModelRelay(
    new Request(options.url ?? "http://computer.internal/t3flare/model/ep1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${HANDLE}` },
      body: options.request ?? '{"model":"m"}',
    }),
    deps,
  );
  return { recorded, text: await response.text() };
};

describe("relayUsage streaming parser", () => {
  it("parses usage across arbitrary 3-byte SSE splits while relaying the stream byte-for-byte", async () => {
    const body = sse(
      [
        {
          type: "message_start",
          message: {
            id: "msg_1",
            model: "claude-sonnet-4-5-20250929",
            usage: {
              input_tokens: 12,
              cache_creation_input_tokens: 300,
              cache_read_input_tokens: 4000,
              output_tokens: 1,
            },
          },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: 'say "usage": {"output_tokens": 999}' },
        },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 87 } },
        { type: "message_stop" },
      ],
      true,
    );
    const { recorded, text } = await relay({
      api: "anthropic-messages",
      cli: "claude",
      body,
      url: `${modelRoutedRelayUrl}/v1/messages`,
      request: '{"model":"ep1/claude-sonnet-4-5","stream":true}',
    });
    expect(text).toBe(body);
    expect(recorded).toEqual([
      {
        endpointId: "ep1",
        at: 1_700_000_000_000,
        session: "proc-1",
        costUsd: null,
        agent: "claude",
        modelId: "claude-sonnet-4-5",
        input: 12,
        cacheRead: 4000,
        cacheWrite: 300,
        output: 87,
        reasoning: 0,
      },
    ]);
  });

  it("stops copying past MAX_USAGE_COPY_CHARS while still relaying the full answer", async () => {
    const over = sse([
      {
        type: "response.completed",
        response: {
          model: "m",
          output: [{ text: "x".repeat(MAX_USAGE_COPY_CHARS + 10) }],
          usage: { input_tokens: 3, output_tokens: 1 },
        },
      },
    ]);
    const cut = await relay({ api: "openai-responses", body: over, size: 512 * 1024 });
    expect(cut.text.length).toBe(over.length);
    expect(cut.recorded).toEqual([]);
  });

  it("cancels upstream on CLI cancel, records partial usage once, and passes chunks through before line end", async () => {
    const cancelled: Array<unknown> = [];
    let push!: ReadableStreamDefaultController<Uint8Array>;
    const upstream = new ReadableStream<Uint8Array>({
      start: (controller) => void (push = controller),
      cancel: (reason) => void cancelled.push(reason),
    });
    const recorded: Array<UsageEntry> = [];
    const response = await handleModelRelay(
      new Request("http://computer.internal/t3flare/model/ep1/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${HANDLE}` },
        body: "{}",
      }),
      {
        limits: () => undefined,
        authorize: async () => grantOf("anthropic-messages", "claude"),
        fetch: async () => new Response(upstream, { status: 200, headers: { "content-type": "text/event-stream" } }),
        log: () => undefined,
        now: () => 1,
        usage: (entry) => void recorded.push(entry),
      },
    );
    const reader = response.body!.getReader();
    push.enqueue(new TextEncoder().encode('data: {"type":"message_start","message":{"model":"m","usage":{"input_'));
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("message_start");
    push.enqueue(new TextEncoder().encode('tokens":900,"output_tokens":1}}}\n\n'));
    await reader.read();
    await reader.cancel("the CLI hung up");
    expect(cancelled).toEqual(["the CLI hung up"]);
    expect(recorded).toMatchObject([{ agent: "claude", modelId: "m", input: 900, output: 1 }]);
  });
});
