// t3flare's managed policy (ADR-0023): t3's own administrator policy, built in rather than read from a machine-wide file.
// It locks the settings for features the Cloud Environment does not do, so the stock clients show them as "Managed by
// t3flare" instead of offering a switch that fails, starts git's automatic fetch off as a default the Owner may change
// (each fetch starts a Workspace's Container), and sets two limits: t3's product analytics off, and the preview tunnel off. The
// capability flags are the other half (`./capabilities.ts`).
import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import * as Layer from "effect/Layer";
import * as ManagedPolicy from "t3/src/policy/ManagedPolicy.ts";

const off = { value: false, locked: true } as const;

export const T3FLARE_POLICY = {
  schemaVersion: 1,
  organization: "t3flare",
  supportUrl: "https://github.com/spiritledsoftware/t3flare",
  settings: {
    // Guest links arrive through routes the Environment does not mount (ADR-0010); the share link would 404.
    guestSharingEnabled: off,
    // The device hub and simulators are host-bound and unmounted (parity: Device hub).
    enableDeviceSupport: off,
    enableAgentDeviceAccess: off,
    simlockDeviceHostsEnabled: off,
    // A fixed value (SPI-1367): t3's idle compaction can never fire here. It times a thread's `/compact` from the prompt
    // cache's expiry a provider turn reports (`promptCacheExpiresAt`, IdleCompaction.ts), which only t3's native Claude
    // adapter reports; t3flare runs Claude Code over ACP, which reports none. Locked off so no switch offers it, and its
    // worker is not started (composition.ts).
    idleCompaction: { value: "off", locked: true },
    // SPI-1367: no automatic git fetch by default, unlocked: each fetch starts, or keeps running, the Workspace's
    // Container (billed). t3's own default is its "balanced" profile's 30 s. This is t3's legacy interval, which t3 reads
    // while its Background activity is untouched (`resolveServerBackgroundActivitySettings`); once the Owner picks a
    // profile or an interval there, theirs wins. A default for `backgroundActivity` itself would add keys t3's own default
    // lacks, which t3 refuses in an unlocked default (fragility U104).
    automaticGitFetchInterval: { value: 0, locked: false },
    // The preview tunnel is not mounted (fragility U4, `previewTunnelSetting`).
    enablePreviewTunnel: off,
    // Stock provider auto-updates poll every 30 minutes and install CLIs onto a local host; cloud CLI updates run in
    // place via the Base snapshot Builder (`cliUpdate.ts`, ADR-0054) and `ProviderAutoUpdate.layer` is not mounted
    // (`composition.ts`).
    autoUpdateProviders: off,
    // Stock MCP gateway is on by default, unlocked: agents reach configured HTTP MCP servers through `/mcp/up/*` via
    // the bindings-free `t3flare-mcp` Worker (`t3/mcpGateway.ts`), keeping secrets out of Containers (ADR-0016,
    // ADR-0028). `mcpServers` is unlocked; the built-in `settings` entry is seeded once at boot (`composition.ts`) so
    // the Owner can disable or remove it in Settings → Tools.
    mcpGatewayEnabled: { value: true, locked: false },
  },
  limits: {
    // t3's product analytics (PostHog, `ingest.t3.codes`) is off in the Cloud Environment (owner decision D1, SPI-995).
    // A policy can only turn analytics off; t3's `AnalyticsService` then drops every event before sending.
    telemetry: false,
    // With the setting, makes t3's `allowsPreviewTunnel` false on every client (fragility U4, `previewTunnelSetting`).
    previewTunnel: false,
  },
} as const satisfies ManagedPolicyDocument;

/** Where t3 says the policy came from (its `path`): no file, the build itself. */
export const T3FLARE_POLICY_SOURCE = "t3flare:built-in";

/** t3's `ManagedPolicy` service from t3flare's policy, in place of `ManagedPolicy.layer` (which reads the host). */
export const layerManagedPolicy = Layer.effect(
  ManagedPolicy.ManagedPolicy,
  ManagedPolicy.fromDocument(T3FLARE_POLICY_SOURCE, T3FLARE_POLICY),
);
