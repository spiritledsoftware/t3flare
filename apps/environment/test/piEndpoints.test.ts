// SPI-1170: pi's RPC line rewriter and streaming UTF-8 line mapper (`provider/cli/piEndpoints.ts`).
import { describe, expect, it } from "vitest";

import { lineMapper, piLineFromPi, piLineToPi } from "../src/provider/cli/piEndpoints.ts";

describe("pi's RPC lines on the relay", () => {
  const ids = new Set(["oai", "comm", "t3flare-endpoint-x"]);

  it("names an endpoint's pi provider in a set_model of t3's, by the endpoint's id", () => {
    expect(
      JSON.parse(piLineToPi('{"id":"c3","type":"set_model","provider":"oai","modelId":"org/model:free"}', ids)),
    ).toEqual({ id: "c3", type: "set_model", provider: "t3flare-endpoint-oai", modelId: "org/model:free" });
    // An endpoint whose own id looks like a provider id is still mapped by its id.
    expect(
      JSON.parse(piLineToPi('{"type":"set_model","provider":"t3flare-endpoint-x","modelId":"m"}', ids)).provider,
    ).toBe("t3flare-endpoint-t3flare-endpoint-x");
  });

  it("names the default model in place of an old thread's `anthropic` (an old thread's, SPI-1176)", () => {
    expect(
      JSON.parse(
        piLineToPi(
          '{"id":"c4","type":"set_model","provider":"anthropic","modelId":"claude-sonnet-5-5"}',
          ids,
          "comm/c",
        ),
      ),
    ).toEqual({
      id: "c4",
      type: "set_model",
      provider: "t3flare-endpoint-comm",
      modelId: "c",
    });
    // A default that is no endpoint of the process's names nothing in its place.
    const line = '{"type":"set_model","provider":"anthropic","modelId":"claude-sonnet-5-5"}';
    expect(piLineToPi(line, ids, "gone/m")).toBe(line);
  });

  it("passes every other line as it is: another command, another provider, a prompt naming set_model, not JSON", () => {
    for (const line of [
      '{"type":"prompt","message":"call set_model with provider oai"}',
      '{"type":"set_model","provider":"anthropic","modelId":"claude-sonnet-5-5"}',
      '{"type":"set_model","provider":"t3flare-endpoint-oai","modelId":"gpt-x"}',
      '{"type":"set_model","modelId":"gpt-x"}',
      '"set_model"',
      'not json "set_model"',
      "",
    ]) {
      expect(piLineToPi(line, ids)).toBe(line);
    }
  });

  it("names an endpoint's model by the endpoint's id where pi puts the model's provider: each model command's response and an assistant message's end", () => {
    const models = {
      type: "response",
      id: "c1",
      command: "get_available_models",
      success: true,
      data: {
        models: [
          { provider: "t3flare-endpoint-oai", id: "gpt-x", contextWindow: 5 },
          { provider: "anthropic", id: "claude" },
          { provider: "t3flare-endpoint-gone", id: "m" },
        ],
      },
    };
    expect(
      JSON.parse(piLineFromPi(JSON.stringify(models), ids)).data.models.map(
        (entry: { provider: string }) => entry.provider,
      ),
    ).toEqual(["oai", "anthropic", "t3flare-endpoint-gone"]);
    for (const command of ["get_state", "cycle_model"]) {
      const state = {
        type: "response",
        command,
        success: true,
        data: { model: { provider: "t3flare-endpoint-comm", id: "c" }, sessionFile: "/x" },
      };
      expect(JSON.parse(piLineFromPi(JSON.stringify(state), ids)).data, command).toEqual({
        model: { provider: "comm", id: "c" },
        sessionFile: "/x",
      });
    }
    const set = {
      type: "response",
      command: "set_model",
      success: true,
      data: { provider: "t3flare-endpoint-oai", id: "gpt-x", baseUrl: "http://computer.internal/t3flare/model/oai" },
    };
    expect(JSON.parse(piLineFromPi(JSON.stringify(set), ids)).data).toEqual({ ...set.data, provider: "oai" });
    const end = {
      type: "message_end",
      message: {
        role: "assistant",
        provider: "t3flare-endpoint-t3flare-endpoint-x",
        model: "m",
        content: [{ type: "text", text: 'a "provider":"t3flare-endpoint-oai" in text' }],
      },
    };
    const mapped = JSON.parse(piLineFromPi(JSON.stringify(end), ids));
    expect(mapped.message.provider).toBe("t3flare-endpoint-x");
    expect(mapped.message.content[0].text).toBe('a "provider":"t3flare-endpoint-oai" in text');
  });

  it("changes no other member: a tool call's arguments, another response's data, nested providers", () => {
    const end = {
      type: "message_end",
      message: {
        role: "assistant",
        provider: "t3flare-endpoint-oai",
        model: "m",
        content: [
          {
            type: "toolCall",
            name: "bash",
            arguments: { provider: "t3flare-endpoint-oai", nested: { provider: "t3flare-endpoint-comm" } },
          },
        ],
      },
    };
    expect(JSON.parse(piLineFromPi(JSON.stringify(end), ids)).message.content).toEqual(end.message.content);
    const other = {
      type: "response",
      command: "bash",
      success: true,
      data: { provider: "t3flare-endpoint-oai", output: "x" },
    };
    expect(piLineFromPi(JSON.stringify(other), ids)).toBe(JSON.stringify(other));
    const state = {
      type: "response",
      command: "get_state",
      success: true,
      data: { model: { provider: "t3flare-endpoint-comm" }, extra: { provider: "t3flare-endpoint-comm" } },
    };
    expect(JSON.parse(piLineFromPi(JSON.stringify(state), ids)).data.extra).toEqual({
      provider: "t3flare-endpoint-comm",
    });
  });

  it("leaves other lines unparsed and unchanged", () => {
    for (const line of [
      '{"type":"message_update","message":{"provider":"t3flare-endpoint-oai"}}',
      '{"type":"response","command":"get_state","data":{"model":{"provider":"anthropic"}}}',
      '{"type":"turn_end","note":"\\"type\\":\\"response\\" t3flare-endpoint-oai"}',
      'not json "type":"response" t3flare-endpoint-oai',
    ]) {
      expect(piLineFromPi(line, ids)).toBe(line);
    }
  });

  it("maps whole lines of a byte stream, holding a cut line until its newline or the end", () => {
    const encode = (text: string) => new TextEncoder().encode(text);
    const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
    const mapper = lineMapper((line) => line.toUpperCase());
    expect(decode(mapper.chunk(encode("ab")))).toBe("");
    expect(decode(mapper.chunk(encode("c\nde\nf")))).toBe("ABC\nDE\n");
    // A multi-byte character cut between two chunks.
    const euro = encode("€");
    expect(decode(mapper.chunk(euro.slice(0, 1)))).toBe("");
    expect(decode(mapper.chunk(Uint8Array.of(...euro.slice(1), 10)))).toBe("F€\n");
    expect(decode(mapper.chunk(encode("tail")))).toBe("");
    expect(decode(mapper.flush())).toBe("TAIL");
    expect(decode(mapper.flush())).toBe("");
  });
});
