# Keep t3 bumps on GitHub Actions and stop at Track 2

Status: proposed (2026-12-24, pending Owner sign-off; Track 3, #390). Facts:
[`docs/research/in-cloud-t3code-builder-spike.md`](../research/in-cloud-t3code-builder-spike.md). Follows
[ADR-0037](0037-stock-clients-update-buttons-land-a-bump-the-do-dispatches-ci-which-proves-and-fast-forwards-main.md)
(including its `#388` and `#389` Track 2 refinements),
[ADR-0041](0041-a-deployment-follows-one-t3-track-set-as-a-deployment-setting.md),
[ADR-0047](0047-every-container-starts-from-a-base-snapshot-the-builder-makes-from-the-image-setup.md),
[ADR-0053](0053-owner-client-redirect-uris-live-in-environment-do-and-sync-at-deploy-time.md), and
[ADR-0054](0054-cli-updates-run-in-place-via-the-base-snapshot-builder.md).

Track 2 (`#388` and `#389`) eliminated no-op hourly `bump.yml` runners via a Cloudflare Cron Trigger and cut proven
`t3 bump` `deploy-prod.yml` runs to ~2 minutes, while Track 1
([ADR-0054](0054-cli-updates-run-in-place-via-the-base-snapshot-builder.md), `#384`–`#387`) replaces routine CI
**CLI bumps** (23 `cli-bump.yml` runs in the last 30 days; passing runs 8.1–27.5 min end-to-end including concurrency
queueing, `Deploy` step 6.0–10.5 min post-`#332`) with in-place **CLI updates** in the Base snapshot Builder. We ran a
live throwaway-Stage spike (`spike390`, 2026-12-24) to decide whether Track 3 should move `t3 bumps` completely off
GitHub Actions into a two-stage Cloudflare Container builder using Workers Direct Upload. **Recommendation: no-go — stop
at Track 2 and keep `t3 bumps` on GitHub Actions.**

1. **Track 2 already removes the practical CI pain.** In the 30 days before Track 2 (Nov 24 – Dec 24, 2026), 68 of 79
   scheduled `bump.yml` runs (**86%**) were pure no-ops; `#388` reduces those to **0/month**. Only **5 of 116 (4.3%)**
   `deploy-prod.yml` runs were `t3 bumps`, taking **189–264 s (3.2–4.4 min)** each post-`#324` (`Deploy` itself is only
   51–75 s because `WorkspaceContainer` plans `noop`), and **~122 s (~2.0 min)** on `#389`'s fail-closed fast-path.
   Combined across `bump.yml` (5–10 runs/month), `land.yml` (0 standalone runs; ~26–37 s overhead when called), and
   `deploy-prod.yml` (5 runs/month), post-Track-2 `t3 bump` CI totals only **`~10–15` workflow runs/month** and
   **`~23–39` CI minutes/month** on `stable` (plus ~5 `ci.yml` PR checks on human bump PRs).
2. **0% of recent `stable` `t3 bumps` could use an in-cloud auto-land path anyway.** Since switching to the `stable` t3
   track (ADR-0041) and enforcing `upstream-fingerprint.json` (41 watched files, SPI-1011) on 2026-11-20, **0 of 5**
   `stable` `t3code` releases (`v0.1.13`–`v0.1.17`) auto-landed: all 5 failed `bump.yml` on patches, lock/toolchain
   drift, or composition-root/shadow changes **and** changed fingerprinted upstream files. An in-cloud builder cannot
   bypass the Upstream fingerprint or author patch/shadow fixes, so 100% of recent releases would still fall back to a
   PR merged through `ci.yml` and `deploy-prod.yml`.
3. **Workers Direct Upload works, but requires moving high-privilege deploy and git-push credentials into the cloud
   runtime.** The live `spike390` test (run with Alchemy's existing deploy credentials, with `crons: []`) proved that
   Cloudflare's Direct Upload API (`assets-upload-session` with Alchemy's SHA-256 asset hash, `POST /versions` with
   `bindingsInherit: "strict"` + live DO `exports`, and `POST /deployments` with `codeUpdateStrategy: { mode: "immediate" }`)
   updates `t3flare-environment-<stage>` in **6.75 s** (deduplicating 1,110/1,111 static assets, preserving all 28
   bindings, all 4 Alchemy tags, `AdminAccess`, and `SettingsAccess`; non-empty `prod` `crons` preservation is inferred
   from Cloudflare/Alchemy behavior, not live-tested on `spike390`), and that a subsequent
   `apps/environment/scripts/stage.ts deploy` reconciles cleanly in place with zero DO or Access resets. However:
   - Per Cloudflare's official API Reference, while `POST /versions` and `POST /deployments` accept a per-Worker
     `Individual Workers: Editor` Account API token, **`POST /accounts/{account_id}/workers/scripts/{script_name}/assets-upload-session`
     requires account-wide `Workers Scripts Write` or `Workers Admin`** (untested with `Individual Workers: Editor` on
     `spike390`), granting write access to every Worker in the Owner's account.
   - Even if Cloudflare extends per-Worker scoping to `assets-upload-session`, placing a Cloudflare deploy token for
     `t3flare-environment-prod` **plus** a GitHub `contents: write` ruleset-bypass credential (to fast-forward `main`,
     per ADR-0037 §7) inside the cloud runtime breaks t3flare's current invariant of **zero Cloudflare API credentials in
     the cloud runtime** (ADR-0037 Considered Options, ADR-0053 Consequences) and grants arbitrary code deployment over
     `prod`'s front-door Worker (`T3FLARE_CREDENTIALS_KEY`, `T3FLARE_GITHUB_APP_PRIVATE_KEY`, and `EnvironmentDO`
     SQLite).
4. **An in-cloud Container builder offers no practical speed win over Track 2 and adds operational complexity.** On live
   `spike390` (`standard-3`, 2 vCPU / 8 GiB / 16 GB), a warm checkout + `pnpm` store Container snapshot weighed **2.91
   GB** (2.71 GiB, under the 20 GB limit), took **292.8 s (4.9 min)** to build, and took **~101 s (1.7 min)** just to
   restore on a fresh Container start; `prepare:web` took **72.3 s** (vs. 34 s on GitHub Actions) and
   `apps/environment/build.ts` took **15.7 s** (22.42 vCPU-s). Cgroup v2 `memory.peak` reached `7.96 GiB` (which
   includes reclaimable kernel page cache; `memory.stat` `anon` vs `file` was not captured, so `standard-3` working-set
   RAM headroom under parallel `pnpm run check` is unconfirmed, while `standard-4` [4 vCPU, 12 GiB] would still be
   preferred for CPU parity and OOM margin). Adding the **modeled** warm `relock` + full `pnpm run check` (not run
   end-to-end live because `packages/workspace-client/src/skillsLock.test.ts` failed inside the root Workspace image
   Container) yields a **modeled** warm duration of **~4.5–7.0 minutes** (modeled compute cost ≈ $0.015/build, plus
   unannounced post-beta storage pricing for non-deletable 2.91 GB 30-day snapshots) — no faster than Track 2's GitHub
   Actions path (~3.0–4.9 min modeled passing `bump.yml` + ~2.0 min fast-path `deploy-prod.yml`). Track 3 also requires
   a second clean Container for trusted `land-check.ts` (which needs `git` and worktrees, not a Workers isolate),
   creates an Alchemy `Cloudflare.state()` drift window (`diff()` plans `NOOP` on unchanged local hashes after an
   out-of-band Direct Upload), risks `effect: "catalog:"` version skew between `Environment` and `Agents` when `t3code`
   bumps `effect`, and requires `[skip ci]` git-sync coordination.
5. **Revisit triggers.** Re-open Track 3 only if at least one of the following demand triggers becomes true (optionally
   made more attractive if Cloudflare Containers snapshot restore drops below ~10 s with published GA snapshot pricing
   and delete APIs, though faster snapshots alone do not justify Track 3 at a 0% auto-land rate):
   - t3flare's upstream coupling narrows enough that **>50% of `t3 bumps`** on the Deployment's t3 track pass
     `bump.yml` and `upstream-fingerprint.json` unattended (for example, a Deployment following `nightly` with a much
     smaller watched-file set); or
   - GitHub Actions availability, queue latency, or pricing degrades to the point where ~23–39 CI minutes/month for
     `t3 bumps` becomes a real operational bottleneck.

## Considered Options

- **Build Track 3 (two-stage Cloudflare Container builder + Workers Direct Upload).** Technically feasible — `spike390`
  proved Direct Upload (6.75 s) and clean subsequent Alchemy reconciliation, and modeled Container compute is cheap
  (~$0.015/build). Rejected because post-Track-2 `t3 bump` CI is only ~10–15 runs/month (~23–39 CI min/month) with a 0%
  auto-land rate on `stable`, while Track 3 offers no speed win (~4.5–7.0 min modeled due to ~101 s snapshot restore),
  puts an account-wide `Workers Scripts Write` token (per Cloudflare's `assets-upload-session` API reference) and a
  GitHub ruleset-bypass push credential into the cloud runtime, adds out-of-band Alchemy state drift, `Agents` `effect`
  catalog skew, and `[skip ci]` git-sync machinery, and depends on unpriced, non-deletable multi-GB beta snapshots.
- **Single-stage in-cloud builder (build and Direct Upload in one Container).** Rejected: places the production
  Cloudflare deploy token in the same Container that executes untrusted upstream `t3code` and dependency code, violating
  ADR-0037 §4's trust boundary.
- **Relax or remove `upstream-fingerprint.json` to raise the auto-land rate.** Rejected: all 5 recent `stable` bumps
  also failed `bump.yml` on real patch, lockfile, or TypeScript/composition-root breakages, so relaxing the fingerprint
  would not have auto-landed any of them and would weaken fragility detection (SPI-1011).

## Consequences

- No implementation tickets are filed for Track 3; parent issue `#382` concludes at Track 1 (in-place CLI updates via
  Base snapshot Builder, [ADR-0054](0054-cli-updates-run-in-place-via-the-base-snapshot-builder.md)) + Track 2 (Worker
  Cron Trigger tag poller + fail-closed `deploy-prod.yml` fast-path, ADR-0037 `#388`/`#389`).
- `t3 bumps` remain on GitHub Actions (`bump.yml` dispatched on-demand by the Worker Cron Trigger or an Owner's in-app
  Update, `land.yml`, and `deploy-prod.yml`), consuming ~23–39 CI minutes/month (~10–15 runs/month) on `stable` with zero
  Cloudflare API credentials in the cloud runtime.
- `Cloudflare.state()` stays the single authoritative deploy state for `prod`; no out-of-band Direct Upload drift or
  Alchemy-specific SHA-256 asset-hash mirroring is introduced.
- If a revisit trigger fires later, the live `spike390` findings in
  [`docs/research/in-cloud-t3code-builder-spike.md`](../research/in-cloud-t3code-builder-spike.md) record the Direct
  Upload contract (`bindingsInherit: "strict"`, live `exports`, Alchemy SHA-256 asset hashing), the remaining open
  verifications (`assets-upload-session` per-Worker token scope, non-empty `crons`, `standard-3` vs `standard-4`
  Container size and working-set RAM under full `pnpm run check`), and the Container snapshot restore overhead.

## Refinement (#390, 2026-12-24): Accepted by Owner

Status: accepted (2026-12-24). The Owner accepted the no-go / stop-at-Track-2 decision: **t3 bumps** stay on GitHub
Actions, and follow-up work focuses on optimizing CI check and build wall-clock speed rather than building Track 3.
