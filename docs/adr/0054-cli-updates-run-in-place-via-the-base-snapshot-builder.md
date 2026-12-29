# CLI updates run in place via the Base snapshot Builder

Status: accepted (owner, 2026-12-24; initial record for Track 1, #382 / #384). Refines
[ADR-0037](0037-stock-clients-update-buttons-land-a-bump-the-do-dispatches-ci-which-proves-and-fast-forwards-main.md)
(CLI updates move off GitHub Actions `cli-bump.yml` onto the in-place Builder path; server Updates for `t3code` stay on
CI) and
[ADR-0047](0047-every-container-starts-from-a-base-snapshot-the-builder-makes-from-the-image-setup.md)
(the Base snapshot and Base build key include active CLI overrides; a Base build runs even with no Image setup or Global
mise config when any CLI override is active). Leaves
[ADR-0040](0040-the-workspace-image-is-built-by-each-owner-and-never-published.md) unchanged: every Base snapshot stays
private inside the Owner's own Cloudflare account and is never published.

Previously, updating any of the five CLI agents (Codex, Claude Code, OpenCode, Pi, Antigravity) from a stock client's
Update button dispatched `cli-bump.yml` → `land.yml` → `deploy-prod.yml` (~14–18 minutes). That path rebuilt the
Workspace image on GitHub Actions, ran full `pnpm run check`, redeployed all Workers, force-restarted `EnvironmentDO`
(ending active turns per ADR-0004), invalidated the Base snapshot anyway, and worked only on CI-deployed `prod` stages
with `T3FLARE_UPDATE_REPO`.

Meanwhile, ADR-0047 already runs a dedicated **Builder** Container in the Owner's Cloudflare account to layer per-Stage
customizations onto the Workspace image and commit a **Base snapshot** that new Containers boot from. Moving routine CLI
updates onto the Builder eliminates the git commit, GitHub Actions run, Docker rebuild, and `EnvironmentDO` restart:

1. **Sparse `cliOverrides` in `EnvironmentDO` with monotonic floor resolution (#384).**
   - `EnvironmentDO` stores sparse per-CLI override records in DO KV (`t3flare:cli:overrides`) for `codex`, `opencode`,
     `antigravity`, `pi`, and `claude` (`claude` carries its coupled `{ version, packageVersion, sdkVersion }`, matching
     `apps/sandbox-image/src/clis.ts`).
   - Each CLI agent's effective runtime version resolves to the newer (by semver) of the deployed Workspace image's
     baked-in **CLI pin** (floor from `CLIS`) and any stored **CLI override**.
   - Any stored override at or below the deployed Workspace image floor is ignored and automatically pruned on read/boot,
     so deploying a newer Workspace image never downgrades a CLI and restores a clean floor.
   - All five CLI drivers, provider version advisories, and Claude's bundled model catalog lookup read the effective
     runtime version from `EnvironmentDO` rather than compile-time `CLIS.*.version`. Updating or resetting an override
     refreshes effective versions and provider snapshots live without restarting `EnvironmentDO`.

2. **Fail-closed supply-chain verification in the Builder (#385, #386).**
   - **Binary CLIs (Codex, OpenCode, Antigravity):** the Builder downloads the upstream release artifact and verifies its
     published cryptographic digest (SHA-256 / SHA-512 from the vendor's release metadata / manifest) fail-closed before
     extracting or installing the binary. Missing or mismatched digests abort the update without mutating state.
   - **npm-installed CLIs (Pi, Claude Code):** the Builder resolves exact versions and installs into an isolated staging
     prefix with `npm install --ignore-scripts` (no untrusted lifecycle scripts execute in the Builder), verifying
     installed package/SDK versions before promoting.

3. **Staged atomic commit into the Base snapshot (#385, #386, #387).**
   - A **CLI update** builds and proves the updated **Base snapshot** in the Builder first (including verifying the new
     binary/package and proving a Container start from the snapshot), and commits the updated `cliOverrides` entry in
     `EnvironmentDO` only after the Base snapshot is proven. A failed download, digest check, install, or snapshot proof
     leaves existing overrides and the last good Base snapshot untouched.
   - The Base snapshot cache key (ADR-0047 §3) includes the active `cliOverrides` digest alongside the Workspace image
     digest, Image setup, Global mise config, and Variables.
   - An incremental fast-path (#387) can layer CLI-only updates onto an existing Base snapshot built on the current
     Workspace image without re-running an unchanged Image setup from scratch, falling back cleanly to a full Base build
     when the base is missing or stale.

4. **Stage, UI, and MCP scope (#384–#387).**
   - Because CLI updates run inside the Stage's own Builder with no git commit or GitHub Actions dispatch, they work on
     **every Stage** (CI-deployed `prod`, laptop-deployed `prod`, and throwaway Stages alike), with zero `EnvironmentDO`
     restart.
   - The Owner-only Settings page (`/_t3flare/settings/status`, behind `/_t3flare` Access, `Origin`, `Sec-Fetch-Site`,
     and CSRF) displays each CLI's Workspace image floor vs. active **CLI override** beside Base snapshot status and
     provides **Reset to image floor** (per-CLI and all).
   - `get_status` on the Settings MCP server exposes read-only visibility (`cliOverrides` and status summary). **No
     Settings MCP write tool** is added for CLI overrides: mutating or resetting CLI overrides remains strictly an Owner
     action via the stock client's Update button (`providers:manage`) or the Owner-only Settings page.

5. **Auth runner boots from the Base snapshot (#385+).**
   - The **Auth runner** Container (ADR-0051) boots from the Stage's active Base snapshot when available so CLI sign-in,
     sign-out, and model refresh run the same effective CLI version (for example, an overridden `agy` or `claude`
     binary) as Workspace Containers.

## Considered Options

- **Keep CLI updates on GitHub Actions `cli-bump.yml`.** Rejected as the primary update path: requires ~14–18 minutes
  of CI, restarts `EnvironmentDO` (ending running turns), only works on CI-deployed `prod`, and consumes GitHub Actions
  minutes for every vendor release. Manual `cli-bump.yml` remains available for periodic Workspace image floor bumps.
- **Expose CLI override mutations on the Settings MCP server.** Rejected: changing the binaries executed inside every
  Workspace Container is a supply-chain and runtime boundary that belongs exclusively to the Owner on the Settings page
  or stock Update button, never to an agent tool call.
- **Mutate binaries inside running Workspace Containers.** Rejected: running Containers are ephemeral and isolated per
  Workspace; staging through the Builder and committing a Base snapshot keeps all new Containers consistent and
  verifiable without touching active sessions.

## Consequences

- Routine CLI updates require zero GitHub Actions runs, zero Docker image rebuilds, and zero `EnvironmentDO` restarts.
- Running Workspace Containers keep the CLI version they started with until they restart, matching ADR-0032 §5 and
  ADR-0047 §6.
- Deploying a newer Workspace image whose baked-in **CLI pin** catches up to or passes a **CLI override** automatically
  prunes the override, keeping the Workspace image as the long-term floor.
- ADR-0040's no-redistribution invariant is preserved: all CLI overrides live strictly in the Owner's private DO KV and
  private Base snapshots inside their own Cloudflare account.

## Refinement (#387, 2026-12-24): incremental chained Base snapshots and retirement of automatic `cli-bump.yml` dispatch

Live verification on a throwaway Stage (2026-12-24) confirmed that Cloudflare Containers supports chaining **Base
snapshots** across repeated CLI-only updates (`Workspace image -> A -> B -> C`) with `entrypoint: ["sleep", "infinity"]`
overridden on restore:

- **`entrypoint` override on restore:** starting from `containerSnapshot: { id }` with `entrypoint: ["sleep", "infinity"]`
  ran PID 1 as `sleep infinity` with `computerd` absent on both hop `A -> B` and hop `B -> C`, while restoring snapshot
  `C` with no `entrypoint` override ran the Workspace image's default `/usr/local/bin/t3flare-supervise` with
  `computerd` running (`readyMs: 581 ms`, `totalMs: 804 ms`).
- **Chaining `A -> B -> C` & delta size:** writing a base marker and an 8 MiB payload in `A` (`size: 8,394,776` B,
  `readyMs: 24,615 ms`, `snapshotMs: 2,929 ms`), then overwriting the 8 MiB payload and swapping `/opt/t3flare/bin/codex`
  across `A -> B` (`size: 8,393,384` B, `readyMs: 22,128 ms`, `snapshotMs: 3,406 ms`) and `B -> C` (`size: 8,393,337` B,
  `readyMs: 1,674 ms`, `snapshotMs: 3,625 ms`) succeeded with zero chain-depth errors. Snapshot `size` stayed flat (~8.39
  MB) across overwrites rather than accumulating linearly toward Cloudflare's 20 GB snapshot limit, showing that
  platform snapshots flatten/deduplicate replaced files over the underlying Workspace image while preserving earlier
  Image setup files across the chain.
- **Metadata & TTL:** `snapshotContainer({ name })` returns `{ id, size, name }` with no separate expiry field;
  Cloudflare's 30-day TTL from creation or last restore remains tracked via t3flare's 29-day `GOOD_FOR_MS` window
  (ADR-0047). Each newly created chained snapshot is expected to carry an independent 30-day window (inferred from the
  flattened snapshot delta sizes and Cloudflare's snapshot lifecycle docs, since a same-day spike cannot directly observe
  a 30-day expiry) and is backstopped by automatic refusal fallback to a full rebuild and scheduled full rebuilds.

Based on this evidence, `#387` completes Track 1 with three rules:

1. **Fail-closed incremental fast-path (`baseKey.ts`, `baseBuild.ts`, `builderScripts.ts`).**
   - `BaseSnapshot` records the non-CLI environment fingerprint (`envKey`: `BUILDER_FORMAT`, `imageDigest`,
     `imageSetup`, `globalMiseConfig`, and HMAC'd `variables` — everything except `cliOverrides`) and the canonical
     `cliOverrides` baked into that snapshot.
   - A Base build runs incrementally ONLY when `lastGood` is valid (not gone or expired) on the current `imageDigest`,
     `lastGood.envKey === inputs.envKey`, it is NOT an explicit **Rebuild** (`forced`), NOT a scheduled rebuild, NOT a
     **Test base build**, NO CLI override was removed or downgraded relative to `lastGood` (including any coupled
     `version`/`packageVersion`/`sdkVersion` field of Claude Code), and at least one CLI override was added or advanced
     (`deltaOverrides`).
   - Incremental execution boots the Builder Container from `containerSnapshot: { id: lastGood.id }` with
     `entrypoint: ["sleep", "infinity"]`, runs ONLY `cli-install.sh` for `deltaOverrides` (skipping Global mise lay-down
     and Image setup), takes the new snapshot, and runs `proofScript` verifying `computerd` AND **all** active target
     `cliOverrides` (both newly installed and inherited from `lastGood`).
2. **Reset & explicit Rebuild full-rebuild escape hatch, plus automatic once-only fallback.**
   - Removing or downgrading any CLI override (**Reset to image floor**), changing `envKey`/`imageDigest`, or triggering
     an explicit **Rebuild** (`rebuild_base` / Settings **Rebuild**) always runs a clean **Full rebuild** from the
     Workspace image (re-applying all active CLI overrides, Global mise config, and Image setup).
   - If an incremental build fails due to an incremental-base issue (snapshot start throw or `monitor()` refusal,
     `snapshotContainer()` failure/timeout, or `proofScript` failure/timeout), the Builder destroys the Container and
     automatically falls back ONCE (`incrementalFallback: true`) to a clean **Full rebuild** from the Workspace image
     before failing the build.
   - _Refinement (2026-12-29):_ A `cli-install` non-zero exit or timeout fails fast instead of falling back to a full
     rebuild, because a download, checksum, npm, or version-check error would repeat identically after wasting a full
     Image setup. CLI download/extraction staging and npm caches also run under disk-backed `/var/tmp` (off `/run`
     tmpfs) with an `EXIT` trap so staging files are never baked into the Base snapshot.
3. **Retirement of automatic `cli-bump.yml` dispatch (`cliUpdate.ts`).**
   - Automatic `cli-bump.yml` workflow dispatch is removed from `EnvironmentDO`'s CLI update path: all five CLI agents
     require a **Builder** for in-place CLI updates and refuse cleanly without dispatching CI when no Builder is
     configured. `.github/workflows/cli-bump.yml` and `scripts/cli-bump.ts` remain intact for manual periodic **CLI
     bumps** that advance the Workspace image floor in git.
