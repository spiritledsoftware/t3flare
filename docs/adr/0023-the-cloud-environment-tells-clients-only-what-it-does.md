# The Cloud Environment tells clients only what it does: classified capabilities and a built-in managed policy

The stock clients decide what to offer from two things the server sends: the descriptor's capability flags, and the settings, which a managed policy can lock. A laptop's t3 advertises what that laptop can do. Left as is, the Cloud Environment advertised the same, so clients offered features that fail in the cloud: scratch threads, an npm update, guest links whose link 404s, the device panel, cloud voice and custom text generators (the parity audit's G2). Two mechanisms now close this, both t3's own, so no Patch is needed (ADR-0001):

- **Every capability flag is classified** in `apps/environment/src/t3/capabilities.ts`, as kept or stripped, with a one-line reason for each strip. `composition.ts` serves t3's descriptor through `cloudCapabilities`. Every key of t3's `ExecutionEnvironmentCapabilities` must be in the list, so a flag a nightly adds fails typecheck and `test/capabilities.test.ts` until someone classifies it (fragility U4).
- **t3flare ships a managed policy.** This is t3's administrator policy (`ManagedPolicyDocument`), which is normally a machine-wide file. Here it is built in: `t3/managedPolicy.ts` provides t3's `ManagedPolicy` service from `fromDocument` instead of `ManagedPolicy.layer`, which reads the host. It locks the settings of features that have no capability flag, and clients show them as "Managed by t3flare". Writes to a locked setting are refused ("… is managed by t3flare and cannot be changed"). It locks `guestSharingEnabled`, the device settings (`enableDeviceSupport`, `enableAgentDeviceAccess`, `simlockDeviceHostsEnabled`) and `idleCompaction` (ADR-0015's step 4b refinement; the SPI-1367 refinement below replaces its reason), and sets two limits: product analytics off (see Consequences) and the preview tunnel off (2026-11-20 refinement).

Stripped today:

- Host-bound: `serverBrowser`, `voiceTranscription`, `localServerStop`, `fastWorktreeCheckout`, `triage`.
- Self-update: `serverSelfUpdate`, `serverSelfUpdateProgress`, `serverUpdateThreadContinuation`, `serverInstallation`, `npmReleaseLookup`, `desktopAppUpdate`, `desktopAppChannelSwitch` (ADR-0017).
- Not built: `threadProjectFromScratch` (parity G4).

## Considered options

- **Pinning settings off at each boot** (as `layerPinFastWorktreeCheckoutOff` does). It is invisible to the owner, and a client can turn the setting back on until the next boot. A lock is visible and enforced. The existing boot pins stay as they are; new ones should be locks.
- **Refusing the RPCs in the Environment DO.** That leaves every client offering a control that then fails, which is what this ADR removes.
- **A managed-policy limit `connect: false`**, which would hide guest links through t3's own Connect denial. Rejected: it also turns off T3 Connect, which step 3+ (the publish-only link) needs.

## Consequences

- Clients show "Managed by t3flare" with the repo as its support URL. A setting the owner wants back is a change to `managedPolicy.ts`, not a toggle.
- t3 validates the document at boot. A schema change upstream that refuses it fails the boot, and `test/capabilities.test.ts` fails first on the bump.
- **Product analytics is off** (owner decision D1, SPI-995). The policy's first limit is `telemetry: false` (a second came with the preview tunnel, below). t3's `AnalyticsService` then sends nothing: not its own events, and not those clients relay through it. Clients show usage data as turned off by the policy. A managed policy can only turn analytics off, never on. `test/analytics.test.ts` runs t3's own service with telemetry enabled, as t3 defaults it, and sees no send under this policy (and a send without it).

## Refinement (back to stock, owner 2026-11-12): D5 lifted

`textGenerators` is no longer locked, and `cloudVoiceTranscription` is kept (ADR-0012's back-to-stock refinement):
clients offer custom text generators and cloud voice as stock t3 does. Until then the policy locked `textGenerators`
empty and the capability was stripped as "refused for now (owner decision D5)".

## Refinement (G11, 2026-11-13): `serverBrowser` and `localServerStop` are advertised

t3's server browser runs in Browser Run and a listed server is stopped by its process group in its Container (ADR-0031), so both capabilities are kept.

## Refinement (in-app updates, ADR-0037, 2026-11-17): a third classification, advertised by t3flare

Some capabilities t3 never sends from the DO, because the feature they describe is a launcher's or a desktop app's, and
t3flare does the feature itself. These are **advertised by t3flare**: classified `advertise` in `capabilities.ts`, with
t3's own value dropped and t3flare's value set by `cloudCapabilities(capabilities, advertised)` where its feature is
configured. Today there is one: `serverSelfUpdate: "respawn"` on a stage with an update target (prod), whose server
Update dispatches CI. `respawn` and not `boot-service`, so the client takes no accepting-`ready` baseline and an idle
reset during the update does not read as its failure. Still stripped: `serverSelfUpdateProgress`,
`serverUpdateStaging`, `serverUpdateThreadContinuation`, `serverInstallation`, `npmReleaseLookup`, `desktopAppUpdate`,
`desktopAppChannelSwitch`.

## Refinement (2026-11-19): a new flag is stripped until classified

A flag a nightly adds no longer fails typecheck and `test/capabilities.test.ts`. `cloudCapabilities` strips any flag
`capabilities.ts` does not classify, so the clients hide the feature as they would for an older server. t3 added more
than thirty flags in seven weeks, and a missing classification blocked the bump each time (two nightlies in a row on
11-18). The bump lists each unclassified flag in its report, the pin's commit message and its pull request's body
(`scripts/capabilities-unclassified.ts`), so it still gets classified, after the pin lands rather than before. A removed
or misspelt key still fails typecheck. The cost: a new feature that works in the cloud stays hidden until classified, and
a flag the clients need present for an old behaviour would be stripped too (none has been).

## Refinement (2026-11-20): the preview tunnel is off by policy

t3's preview tunnel (`/api/preview/tunnel`, a client's webview into the server's loopback ports) is not mounted: it
would dial the DO's loopback, where nothing listens. From `v0.1.11-nightly.20261120.4979` t3 gates it by a setting,
`enablePreviewTunnel`, which defaults on, and a policy limit, `previewTunnel`; the clients read both
(`allowsPreviewTunnel`) before routing a loopback link through the tunnel. Stripping the new `previewTunnelSetting` flag
only hides the switch, so the policy also locks the setting off and sets the limit `previewTunnel: false`: the policy's
second limit.

## Refinement (SPI-1367, 2026-11-23): git's automatic fetch is the Owner's; idle compaction stays locked, for a named reason

Git's automatic fetch is no longer forced off. It only starts a Workspace's Container the Owner may not want, which is
a cost and the Owner's to choose (ADR-0048). The policy keeps today's behaviour as an unlocked default
(`locked: false`: it replaces t3's built-in default, and the stock clients offer the switch):
`automaticGitFetchInterval: 0`, t3's legacy interval, which t3 reads while its Background activity is untouched. t3
refuses an unlocked default that adds keys to `backgroundActivity`, so the policy cannot default that one (fragility
U104). ADR-0009's SPI-1367 refinement has the consequence.

`idleCompaction` stays locked off and its worker unstarted, but no longer as a cost guard (the step 4b reason this
replaces). It is fixed by a constraint: t3 times a thread's `/compact` from the prompt cache's expiry the latest
provider turn reports (`promptCacheExpiresAt`, `IdleCompaction.ts`), which only t3's native Claude adapter reports.
t3flare runs Claude Code over ACP, which reports none, so an unlocked switch could never fire. Making compaction work
over ACP is a follow-up.

`limits.telemetry: false` stays. It is the Owner's standing decision D1 (SPI-995), a privacy switch rather than a cap,
and the SPI-1367 review left it as is.

## Refinement (2026-12-14): `accessTokenRenewal` is kept; `sessionKeyPairing` is stripped

- **`accessTokenRenewal` moves from `strip` to `keep`.** DPoP pairing, rolling 30-day renewal at `POST /oauth/token`,
  atomic DO-KV replay rejection, and Sweep pruning of expired replay markers are now implemented and proven in both
  automated tests and `scripts/acceptance.ts` ([ADR-0010](0010-the-endpoint-is-public-behind-t3s-own-auth.md)'s 2026-12-14
  refinement).
- **`sessionKeyPairing` is classified `strip`.** Stock clients read it alongside `accessTokenRenewal` for "Pair directly"
  from a T3 Connect session (`supportsDirectPairing`), which cannot apply here because the Cloud Environment's T3 Connect
  link is a Publish-only link ([ADR-0025](0025-mobile-notifications-come-from-t3s-own-publisher-over-a-publish-only-t3-connect-link.md)).
