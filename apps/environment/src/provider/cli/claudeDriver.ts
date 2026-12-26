// Claude Code in the Cloud Environment (step 4b, plan §3; ADR-0051, SPI-1466): t3's `claudeAgent` kind ("Claude")
// over t3's ACP adapter, running `claude-agent-acp` in the Workspace's Container either directly to Anthropic using a
// sealed CLI sign-in (`cli-sign-in/claude/<instanceId>`, signed in via the Auth runner Container) or on Anthropic
// Messages Model endpoints through the model relay (acpDriver.ts, acpFlavor.ts, claudeAuth.ts).
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import type { ProviderDriver } from "@t3tools/provider-core/server/driver";
import * as Schema from "effect/Schema";

import { effectiveCliVersionNow } from "../../agents/bindings.ts";
import { type AcpCliDriverEnv, createAcpCliInstance } from "./acpDriver.ts";

export const CLAUDE_CLI_DRIVER = ProviderDriverKind.make("claudeAgent");

const decodeSettings = Schema.decodeSync(ClaudeSettings);

/** Claude's presentation: the plan toggle (its proposed plan is recovered, review F1), and `auto` as Claude's own auto mode (back to stock, owner 2026-11-12). */
const PRESENTATION = {
  displayName: "Claude",
  showInteractionModeToggle: true,
  supportedRuntimeModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
  supportsConversationRollback: false,
} as const;

export type ClaudeCliDriverEnv = AcpCliDriverEnv;

export const ClaudeCliDriver: ProviderDriver<ClaudeSettings, ClaudeCliDriverEnv> = {
  driverKind: CLAUDE_CLI_DRIVER,
  metadata: { displayName: "Claude", supportsMultipleInstances: false, hasDefaultInstance: true },
  configSchema: ClaudeSettings,
  // Idle compaction is never this instance's: t3's needs a turn's `promptCacheExpiresAt`, which Claude Code over ACP
  // never reports (SPI-1367; `managedPolicy.ts`).
  defaultConfig: () => decodeSettings({ idleCompaction: "off" }),
  create: (input) =>
    createAcpCliInstance(
      {
        cli: "claude",
        driver: CLAUDE_CLI_DRIVER,
        presentation: PRESENTATION,
        version: () => effectiveCliVersionNow("claude"),
      },
      input,
    ),
};
