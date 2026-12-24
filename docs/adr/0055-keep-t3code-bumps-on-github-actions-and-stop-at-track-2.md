# Keep t3code bumps on GitHub Actions and stop at Track 2

Status: proposed (pending Owner sign-off). Facts:
[`docs/research/in-cloud-t3code-builder-spike.md`](../research/in-cloud-t3code-builder-spike.md). Follows
[ADR-0037](0037-stock-clients-update-buttons-land-a-bump-the-do-dispatches-ci-which-proves-and-fast-forwards-main.md)
(including its `#388` and `#389` Track 2 refinements),
[ADR-0041](0041-a-deployment-follows-one-t3-track-set-as-a-deployment-setting.md), and
[ADR-0047](0047-every-container-starts-from-a-base-snapshot-the-builder-makes-from-the-image-setup.md).

Track 2 (`#388` and `#389`) eliminated no-op hourly `bump.yml` runners via a Cloudflare Cron Trigger and cut proven
`t3code` `deploy-prod.yml` runs to ~2 minutes, while Track 1 (`#384`–`#387`) moves routine CLI bumps (~18/month,
10–14 min each) into the Base snapshot Builder. We ran a live throwaway-Stage spike (`spike390`, 2026-12-24) to decide
whether Track 3 should move `t3code` bumps completely off GitHub Actions into a two-stage Cloudflare Container builder
using Workers Direct Upload. **Recommendation: no-go — stop at Track 2 and keep `t3code` bumps on GitHub Actions.**

1. **Track 2 already removes the practical CI pain.** In the 30 days before Track 2 (Nov 24 – Dec 24, 2026), 68 of 79
   scheduled `bump.yml` runs (**86%**) were pure no-ops; `#388` reduces those to **0/month**. Only **5 of 116 (4.3%)**
   `deploy-prod.yml` runs were `t3code` bumps, taking **189–264 s (3.2–4.4 min)** each post-`#324` (`Deploy` itself is
   only 51–75 s because `WorkspaceContainer` plans `noop`), and **~122 s (~2.0 min)** on `#389`'s fail-closed fast-path
   — roughly **16–22 GitHub Actions minutes/month** total.
2. **0% of recent `stable` `t3code` bumps could use an in-cloud auto-land path anyway.** Since switching to the `stable`
   t3 track (ADR-0041) and enforcing `upstream-fingerprint.json` (41 watched files, SPI-1011) on 2026-11-20, **0 of 5**
   `stable` `t3code` releases (`v0.1.13`–`v0.1.17`) auto-landed: all 5 failed `bump.yml` on patches, lock/toolchain
   drift, or composition-root/shadow changes **and** changed fingerprinted upstream files. An in-cloud builder cannot
   bypass the Upstream fingerprint or author patch/shadow fixes, so 100% of recent releases would still fall back to a
   PR merged through `ci.yml` and `deploy-prod.yml`.
3. **Workers Direct Upload works, but does not justify putting a production deploy credential in the cloud runtime.**
   The live `spike390` test proved that Cloudflare's Direct Upload API (`assets-upload-session` with Alchemy's SHA-256
   asset hash, `POST /versions` with `bindingsInherit: "strict"` + live DO `exports`, and `POST /deployments` with
   `codeUpdateStrategy: { mode: "immediate" }`) updates `t3flare-environment-<stage>` in **6.75 s** (deduplicating
   1,110/1,111 static assets, preserving all 28 bindings, all 4 Alchemy tags, schedules, `AdminAccess`, and
   `SettingsAccess`), and that a subsequent `stage.ts deploy` reconciles cleanly in place with zero DO or Access resets.
   Cloudflare Account API tokens can scope this to one Worker (`Specified Workers` → `Individual Workers: Editor`).
   Even so, placing an `Individual Workers: Editor` token for `t3flare-environment-prod` inside the cloud runtime breaks
   t3flare's current invariant of **zero Cloudflare API credentials in the cloud runtime** (ADR-0037 §4, ADR-0053) and
   grants arbitrary code deployment over `prod`'s front-door Worker, `T3FLARE_CREDENTIALS_KEY`,
   `T3FLARE_GITHUB_APP_PRIVATE_KEY`, and `EnvironmentDO` SQLite.
4. **An in-cloud Container builder is slower than Track 2 and adds operational complexity.** On live `spike390`, a warm
   checkout + `pnpm` store Container snapshot weighed **2.91 GB** (under the 20 GB limit), took **~293 s (4.9 min)** to
   build, and took **~101 s (1.7 min)** just to restore on a fresh Container start. On `standard-3` (2 vCPU, 8 GiB RAM),
   `prepare:web` took **72.3 s** (vs. 34 s on GitHub Actions) and cgroup `memory.peak` hit **7.96 GiB / 8.00 GiB
   (99.5%)** before `pnpm run check` even ran — forcing `standard-4` (4 vCPU, 12 GiB RAM, 20 GB disk). End-to-end warm
   build + check + Direct Upload takes **~4.5–7.0 minutes** (compute cost ≈ $0.015/build, plus unannounced post-beta
   storage pricing for non-deletable 2.91 GB 30-day snapshots), requires a second clean Container for trusted
   `land-check.ts` (which needs `git` and worktrees, not a Workers isolate), hits Container/CI test divergence
   (`packages/workspace-client/src/skillsLock.test.ts` failed inside the root Workspace image Container), and creates an
   Alchemy `Cloudflare.state()` drift window (`diff()` plans `NOOP` on unchanged local hashes after an out-of-band
   Direct Upload) plus `[skip ci]` git-sync coordination.
5. **Revisit triggers.** Re-open Track 3 only if at least one of the following becomes true:
   - t3flare's upstream coupling narrows enough that **>50% of `t3code` bumps** on the Deployment's t3 track pass
     `bump.yml` and `upstream-fingerprint.json` unattended (for example, a Deployment following `nightly` with a much
     smaller watched-file set); or
   - GitHub Actions availability, queue latency, or pricing degrades to the point where ~20 CI minutes/month for `t3code`
     bumps becomes a real operational bottleneck; or
   - Cloudflare Containers snapshot restore drops below ~10 s for multi-GB snapshots and snapshot GA pricing plus
     explicit delete APIs are published.

## Considered Options

- **Build Track 3 (two-stage Cloudflare Container builder + Workers Direct Upload).** Technically feasible — `spike390`
  proved Direct Upload (6.75 s) and clean subsequent Alchemy reconciliation, and Container compute is cheap
  (~$0.015/build). Rejected because post-Track-2 `t3code` CI is only ~5 runs/month (~20 CI min/month) with a 0%
  auto-land rate on `stable`, while Track 3 is slower end-to-end (~4.5–7.0 min due to ~101 s snapshot restore), requires
  `standard-4`, introduces a production Worker deploy token into the cloud runtime, adds out-of-band Alchemy state drift
  and `[skip ci]` git-sync machinery, and depends on unpriced, non-deletable multi-GB beta snapshots.
- **Single-stage in-cloud builder (build and Direct Upload in one Container).** Rejected: places the production
  `Individual Workers: Editor` token in the same Container that executes untrusted upstream `t3code` and dependency
  code, violating ADR-0037 §4's trust boundary.
- **Relax or remove `upstream-fingerprint.json` to raise the auto-land rate.** Rejected: all 5 recent `stable` bumps
  also failed `bump.yml` on real patch, lockfile, or TypeScript/composition-root breakages, so relaxing the fingerprint
  would not have auto-landed any of them and would weaken fragility detection (SPI-1011).

## Consequences

- No implementation tickets are filed for Track 3; parent issue `#382` concludes at Track 1 (in-place CLI updates via
  Base snapshot Builder) + Track 2 (Worker Cron Trigger tag poller + fail-closed `deploy-prod.yml` fast-path).
- `t3code` bumps remain on GitHub Actions (`bump.yml` dispatched on-demand by the Worker Cron Trigger or an Owner's
  in-app Update, `land.yml`, and `deploy-prod.yml`), consuming ~16–22 CI minutes/month on `stable` with zero
  Cloudflare API credentials in the cloud runtime.
- `Cloudflare.state()` stays the single authoritative deploy state for `prod`; no out-of-band Direct Upload drift or
  Alchemy-specific SHA-256 asset-hash mirroring is introduced.
- If a revisit trigger fires later, the live `spike390` recipe in
  [`docs/research/in-cloud-t3code-builder-spike.md`](../research/in-cloud-t3code-builder-spike.md) documents the exact
  Direct Upload calls (`bindingsInherit: "strict"`, live `exports`, Alchemy SHA-256 asset hashing, `Individual Workers:
  Editor` token scope) and Container sizing (`standard-4`) needed to implement Track 3 without re-spiking.
