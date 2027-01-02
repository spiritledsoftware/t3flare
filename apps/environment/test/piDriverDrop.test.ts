// Pi's MCP-unavailable notice is filtered only as its system notice event; assistant/tool text mentioning the same
// phrase must reach t3 untouched.
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { describe, expect, it } from "vitest";

import { isMcpUnavailableNotice, MCP_UNAVAILABLE_NOTICE } from "../src/provider/cli/piDriver.ts";

describe("piDriver MCP-unavailable notice filter", () => {
  it("drops the extension's system_notice event with the notice message", () => {
    const notice = {
      type: "turn_item.updated",
      driver: "pi",
      turnItem: {
        type: "system_notice",
        message: `${MCP_UNAVAILABLE_NOTICE}: T3_MCP_URL or T3_MCP_BEARER_TOKEN is missing.`,
      },
    } as unknown as ProviderAdapter.ProviderAdapterEvent;
    expect(isMcpUnavailableNotice(notice)).toBe(true);
  });

  it("keeps assistant text, tool output, and other system notices containing the phrase", () => {
    const candidates = [
      {
        type: "turn_item.updated",
        driver: "pi",
        turnItem: { type: "assistant_message", text: `Mentioning ${MCP_UNAVAILABLE_NOTICE}` },
      },
      {
        type: "turn_item.updated",
        driver: "pi",
        turnItem: { type: "command_execution", output: MCP_UNAVAILABLE_NOTICE },
      },
      {
        type: "command_output.delta",
        driver: "pi",
        chunk: `The log says ${MCP_UNAVAILABLE_NOTICE}`,
      },
      {
        type: "turn_item.updated",
        driver: "pi",
        turnItem: { type: "system_notice", message: "Another notice" },
      },
    ] as unknown as ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>;
    for (const event of candidates) expect(isMcpUnavailableNotice(event)).toBe(false);
  });
});
