# In-Cloud `t3` Builder & Workers Direct Upload Spike (Track 3 / #390)

Research and live throwaway-Stage spike conducted 2026-12-24 for
[issue #390](https://github.com/spiritledsoftware/t3flare/issues/390) (child of
[#382](https://github.com/spiritledsoftware/t3flare/issues/382)), informing
[ADR-0055](../adr/0055-keep-t3code-bumps-on-github-actions-and-stop-at-track-2.md).

Conventions:

- Every platform claim cites a primary source (Cloudflare docs and API reference, `@alchemy.run/cloudflare@2.0.0-beta.88`
  source, `@distilled.cloud/cloudflare@1.0.0-rc.23` OpenAPI schemas, or GitHub REST API data from
  `spiritledsoftware/t3flare`).
- Live measurements collected on throwaway Stage `spike390` (deployed from `origin/main` `ab0f0b3b4957`, tested live,
  and destroyed via `node apps/environment/scripts/stage.ts destroy spike390` on 2026-12-24) are explicitly separated
  from **modeled / derived** estimates and **local macOS** measurements.
- Byte units follow IEC/SI conventions consistently: binary `MiB`/`GiB` for RAM, `du`/`df` sizes, and bundle sizes;
  decimal `MB`/`GB` for Cloudflare disk/snapshot quotas (`16 GB` ≈ `14.9 GiB`, `20 GB` ≈ `18.6 GiB`).

---

## 1. Empirical Post-Track-2 GitHub Actions Baseline

Queried from `spiritledsoftware/t3flare` via `gh api` on 2026-12-24 after both Track 2 PRs merged to `main`:

- `#388` / PR `#392` (`3918c9c7`, merged 2026-12-24T16:27Z): Worker Cron Trigger (`17 * * * *`) + Git Protocol v2
  `ls-refs` tag poller replacing `bump.yml`'s `on: schedule`.
- `#389` / PR `#393` (`ab0f0b3b`, merged 2026-12-24T16:51Z): fail-closed `deploy-prod.yml` `pnpm run check` skip for
  `bump.yml`-proven or already-deployed `HEAD`, plus `prod`-only `dist/web` Actions cache.

### 1.1 Workflow Run Counts & Durations (30-Day Pre-Track-2 vs. Post-Track-2)

| Workflow          | Pre-Track-2 actual (Nov 24 – Dec 24, 30 days)                                  | Pre-Track-2 breakdown & measured durations                                                                                                                                                                                                                                                                                                                                                                     | Post-Track-2 projected (`#388` + `#389`, `stable` track)                                                                                                                                        |
| ----------------- | ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bump.yml`        | **85 runs** (79 `schedule`, 6 `workflow_dispatch`)                             | 68/79 scheduled runs (**86%**) were pure no-ops (24–41 s each). Nominal hourly cron (`17 * * * *`) was 720/month, throttled by GitHub Actions to ~2.6/day (4–10 h gaps). Post-`#324` failed runs (`#148`, `#155`, `#156`, `#172`, `#173`): **88–113 s** (`plan` 13–16 s + `bump` 68–84 s). Modeled passing post-`#324` run (`plan` + `bump` + `publish`): **~180–295 s (~3.0–4.9 min)** (see breakdown below). | **~5–10 runs/month** (0 no-op polls; dispatched by Worker Cron Trigger only when `newestOnTrack > serverVersion`, capped at 2 attempts per `(tag, buildCommit)`).                               |
| `land.yml`        | **0 standalone runs** (`total_count=0`)                                        | Invoked only as a reusable `workflow_call` inside `bump.yml` / `cli-bump.yml`. Measured from `cli-bump.yml` runs `#21`–`#24`: `land / check` took **14–21 s** (`land-check` 3–8 s); `land / land` added **~12–16 s** of git/API overhead (`Fast-forward main` 2–6 s, branch delete 1–2 s, checkout/setup ~9 s) around `gh run watch` on `deploy-prod.yml` (`520–806 s` for CLI Docker deploys).                | **0 standalone runs** (`~0` `workflow_call` invocations for `t3 bumps` while auto-land rate is 0%; if a `t3 bump` auto-lands, `land.yml` adds **~26–37 s** overhead around `deploy-prod.yml`).  |
| `deploy-prod.yml` | **116 runs** (`cli`: 18, `t3`: 5, other PR merges: 93; `workflow_dispatch`: 0) | `t3 bumps` accounted for **4.3%** (5/116) of runs; CLI bumps accounted for **15.5%** (18/116). Post-`#324` `t3 bump` deploys (`#263`, `#279`, `#288`): **189–264 s (3.2–4.4 min)** (`Deploy` step 51–75 s).                                                                                                                                                                                                    | **~5 `t3 bump` deploys/month** (3.2–4.4 min for human-merged bump PRs; ~2.0 min on `#389` fast-path). Track 1 retires the ~18/month CLI deploys.                                                |
| `cli-bump.yml`    | **23 runs** (`#2`–`#24`: 16 success, 7 failure; 24 runs all-time)              | Passing runs took **488–1,650 s (8.1–27.5 min)** end-to-end (longer runs include `bump` concurrency-group queueing when two CLIs bumped together); `deploy-prod.yml` `Deploy` step took **209–629 s** (**362–629 s** post-`#332` Container Docker).                                                                                                                                                            | Retired for routine CLI updates by Track 1 ([ADR-0054](../adr/0054-cli-updates-run-in-place-via-the-base-snapshot-builder.md), `#384`–`#387`; `#384`–`#385` landed, `#386`–`#387` in progress). |

**Derived passing post-`#324` `bump.yml` duration (modeled from measured job steps):** Because no `t3 bump` passed
`bump.yml` after `#324` (2026-12-07), a passing run's duration is derived from observed runner timings: `plan`
(13–16 s, measured on `#148`–`#173`) + `bump` (checkout 4 s + `checkout-t3code` 18–24 s + uncached `setup` with
`cache: "false"` 18–25 s + `relock`/`verify-lock` ~20–35 s + full `pnpm run check` 74–123 s on `ubuntu-latest` +
bundle/artifact ~3 s ≈ **140–215 s**) + `publish` (checkout/setup-node 8 s + `install-yaml` + `land-check.ts` shallow
`t3code` fetch + PR/status ≈ **25–65 s**, bounded by `#122`'s 11 s no-change `publish` and pre-`#326` 65–77 s changed
`publish`) = **~180–295 s (~3.0–4.9 min)**.

**Combined post-Track-2 monthly CI budget for `t3 bumps` (`bump.yml` + `land.yml` + `deploy-prod.yml`):**

- **At current 0% auto-land rate on `stable` (~5 releases/month):** `5–10` failed `bump.yml` runs (× 1.4–1.7 min =
  **7–17 min**) + `5` human-merged `deploy-prod.yml` runs (× 3.2–4.4 min = **16–22 min**) = **`~10–15` workflow
  runs/month** and **`~23–39` CI minutes/month** (plus ~5 `ci.yml` PR checks on the human fix PRs).
- **If 100% of `stable` bumps passed and auto-landed under `#389`:** `5` passing `bump.yml` runs (× 3.0–4.9 min =
  15–25 min) + `land.yml` overhead (5 × ~0.6 min = 3 min) + `5` fast-path `deploy-prod.yml` runs (× ~2.0 min = 10 min)
  = **`~10` workflow runs/month** and **`~28–38` CI minutes/month**.

All-time `bump.yml` history (194 runs, 2026-11-11 to 2026-12-24):

- **Post-stable + SPI-1011 era (2026-11-20 16:00Z – 2026-12-24, 34 days):** 97 runs total — 90 scheduled (79 no-ops,
  11 non-no-op failures), 7 dispatches (4 failures, 2 retired `Verify claude` runs `#105`/`#112`, and 1 `Update` `#122`
  that ran while PR `#195` was already merging `v0.1.13` so `changed=false` and `land` skipped).
- **Post-`#324` era (2026-12-07 11:00Z – 2026-12-24, 17 days, after dropping live `bump`-stage deploys):** 49 runs total
  — 44 no-op scheduled runs, 4 scheduled failures (`#148`, `#155`, `#156`, `#172`; 88–113 s each), and 1 `Update`
  dispatch failure (`#173`; `plan` 13 s + `bump` 84 s).

### 1.2 `deploy-prod.yml` Wall-Clock Durations (Including Live Track 2 Runs `#392` and `#393`)

| Run    | Date       | Commit / PR                                        | Total          | `setup` | `Check` (`pnpm run check`) | `Deploy` (`prepare:web` + build + `alchemy deploy`) | `Smoke check` |
| ------ | ---------- | -------------------------------------------------- | -------------- | ------- | -------------------------- | --------------------------------------------------- | ------------- |
| `#241` | 2026-11-27 | `chore: bump t3code to v0.1.13 (#195)`             | 324 s (5.4 m)  | 24 s    | 173 s                      | 49 s                                                | 2 s           |
| `#254` | 2026-12-06 | `chore: bump t3code to v0.1.14 (#321)`             | 792 s (13.2 m) | 26 s    | 190 s                      | 472 s (Docker rebuild)                              | 3 s           |
| `#263` | 2026-12-08 | `chore: bump t3code to v0.1.15 ... (#331)`         | 264 s (4.4 m)  | 36 s    | 111 s                      | 75 s                                                | 5 s           |
| `#279` | 2026-12-13 | `chore: bump t3code to v0.1.16 (#346)`             | 189 s (3.2 m)  | 35 s    | 74 s                       | 51 s                                                | 1 s           |
| `#288` | 2026-12-19 | `chore: bump t3code to v0.1.17 ... (#351)`         | 225 s (3.8 m)  | 37 s    | 79 s                       | 61 s                                                | 4 s           |
| `#306` | 2026-12-24 | `chore: bump antigravity to 1.6.4` (CLI)           | 797 s (13.3 m) | 37 s    | 82 s                       | 629 s (Docker rebuild)                              | 3 s           |
| `#310` | 2026-12-24 | `feat(updates): Worker Cron Trigger (#388) (#392)` | 258 s (4.3 m)  | 32 s    | 123 s                      | 74 s                                                | 1 s           |
| `#311` | 2026-12-24 | `ci: fail-closed fast-path (#389) (#393)`          | 251 s (4.2 m)  | 29 s    | 117 s                      | 73 s                                                | 3 s           |

Sub-step breakdown of live Track 2 run `#311` (`Deploy` step, 73 s total, cold `dist/web` cache miss that populated the
cache in 2 s post-step):

- `prepare:web` (Vite build of `@t3tools/web` + `rsync` excluding `*.map`): **34 s** (`✓ built in 32.67s`)
- `apps/environment/build.ts` (Rolldown, 17.39 MiB): **8.7 s**
- `apps/agents/build.ts` (5.76 MiB): **1.4 s**
- `alchemy deploy` (with `WorkspaceContainer: noop`, `SettingsAccess: noop`, `AdminAccess: noop`, `McpWorker: noop`,
  `CodemodeSandbox: noop`): **23.5 s** (`Environment` updated in 10.1 s with 1.5 s asset dedup; `Agents` in 15.0 s)
- Post-deploy redirect-URI sync + Model endpoint verification: **~4 s**

Projected `deploy-prod.yml` duration under `#389`:

- **Proven auto-landed `t3 bump` (`skip_check=true`, new `t3code` tag so `dist/web` misses cache):** checkout (15 s) +
  setup (30 s) + fast-path check (1 s) + Deploy (73 s) + Smoke (3 s) ≈ **122 s (~2.0 min)**.
- **Settings-page redirect-URI deploy or retry on unchanged `HEAD` (`skip_check=true` + `dist/web` cache hit):**
  checkout (15 s) + setup (30 s) + fast-path check (1 s) + cache restore (2 s) + Deploy without `prepare:web` (~39 s) +
  Smoke (3 s) ≈ **90 s (~1.5 min)**.
- **Human-merged `t3 bump` PR (fingerprint/patch fix, `skip_check=false`):** **189–264 s (~3.2–4.4 min)**.

### 1.3 Auto-Land Rate vs. Upstream Fingerprint & Bump Failures

Since switching the Maintainer's Deployment to the `stable` t3 track (ADR-0041, PR `#83`, 2026-11-20) and adding the
Upstream fingerprint fixture (`apps/environment/test/fixtures/upstream-fingerprint.json`: 41 watched files, 31 regions,
62 literals; SPI-1011, PR `#79`, 2026-11-20), **0 of 5 (0%)** `stable` `t3code` releases auto-landed:

| Release             | Date       | PR     | Auto-landed? | Why automated `bump.yml` stopped                                                                                                               |
| ------------------- | ---------- | ------ | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `v0.1.11 → v0.1.13` | 2026-11-27 | `#195` | No           | Failed in `bump` (install/lock `vitest` vs `vite-plus@1.8.0`, patches 0009/0010, composition root) + Upstream fingerprint changed              |
| `v0.1.13 → v0.1.14` | 2026-12-06 | `#321` | No           | Failed in `bump` (patches 0007/0009, `effect@4.2.0`, `node:fs` shims, `proper-lockfile` shim, composition root) + Upstream fingerprint changed |
| `v0.1.14 → v0.1.15` | 2026-12-08 | `#331` | No           | Failed in `bump` (`pnpm@12.26.0` / `vite-plus@1.9.0`, `t3LockRefusal`, unused patch) + Upstream fingerprint changed                            |
| `v0.1.15 → v0.1.16` | 2026-12-13 | `#346` | No           | Failed in `bump` (patch 0003 rebase, `PeerNameLookup` shadow, composition root, MCP gateway) + Upstream fingerprint changed                    |
| `v0.1.16 → v0.1.17` | 2026-12-19 | `#351` | No           | Failed in `bump` (relock `typescript@7.0.2`, patches 0008/0009, provider V2 renames, composition root) + Upstream fingerprint changed          |

For historical context, during the 3-day `nightly` window immediately before SPI-1011 (2026-11-18 – 2026-11-19), 4
bot-proposed nightly PRs (`#54`, `#55`, `#59`, `#75`) merged cleanly alongside 2 manual fix PRs (`#56`, `#76`), because
individual nightlies touch fewer files than a ~5–9 day `stable` rollup (which spans ~25–35 nightlies). Once SPI-1011
began holding changes to any of the 41 watched t3 files by git blob id, and once the Maintainer moved to `stable`,
**100% of `t3 bumps` required human or agent code edits and a PR**.

---

## 2. Spike Part A: Warm-Snapshot Cloudflare Container `t3` Build

### 2.1 Platform Limits & Pricing (Primary Sources)

- **Instance types & limits**
  ([developers.cloudflare.com/containers/platform/limits/](https://developers.cloudflare.com/containers/platform/limits/),
  updated 2026-12-21):
  - `standard-3`: 2 vCPU, 8 GiB RAM, 16 GB disk (14.9 GiB).
  - `standard-4`: 4 vCPU, 12 GiB RAM, 20 GB disk (18.6 GiB).
  - Custom instance types (`durable_object` scheduling policy): up to 8 vCPU, 24 GiB RAM, 40 GB disk per account
    default.
  - **Container snapshots:** maximum size **20 GB**; retention **30 days** from creation or most recent restore;
    immutable, bound to the Container image digest, cannot be listed or deleted
    ([developers.cloudflare.com/containers/guides/snapshots/](https://developers.cloudflare.com/containers/guides/snapshots/),
    ADR-0047).
  - **Outbound HTTP request body size:** **100 MiB** (104,857,600 bytes) per request body (applies to Container/DO
    egress; relevant because each Cloudflare asset upload bucket is ≤ ~50 MiB base64 and the Environment Worker bundle
    is 17.4 MiB, so both stay safely under 100 MiB).
- **Pricing**
  ([developers.cloudflare.com/containers/platform/pricing/](https://developers.cloudflare.com/containers/platform/pricing/),
  updated 2026-12-07; Workers Paid plan $5/month):
  - Memory (provisioned): `$0.0000025 / GiB-second` (25 GiB-hours/month included).
  - CPU (active usage only): `$0.000020 / vCPU-second` (375 vCPU-minutes = 22,500 vCPU-seconds/month included).
  - Disk (provisioned): `$0.00000007 / GB-second` (200 GB-hours/month included).
  - Snapshots: `$0` during public beta; GA pricing unannounced.

### 2.2 Live Measurements on Throwaway Stage `spike390` (`standard-3`) vs. Modeled Gaps

**Measured live on `spike390` (`standard-3`, 2 vCPU / 8 GiB RAM / 16 GB disk) and compared against local macOS and
GitHub Actions:**

| Metric                                                         | Measured live on `spike390` (`standard-3`)                                                                                                                      | Local macOS (Apple Silicon)                                       | GitHub Actions `ubuntu-latest` (`#311`)       |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | --------------------------------------------- |
| `prepare:web` wall time (Vite + `rsync`)                       | **72.3 s** (Vite `1m 8s`)                                                                                                                                       | 24.7 s (Vite `20.7 s`)                                            | **34 s** (Vite `32.7 s`)                      |
| `apps/environment/build.ts` wall time                          | **15.7 s** (15.3 s inside Rolldown; **22.42 vCPU-s** active)                                                                                                    | 4.7 s (4.5 s Rolldown)                                            | **8.7 s**                                     |
| Memory observation                                             | Container cgroup v2 `memory.peak`: **7.96 GiB** (`8,543,719,424 B` lifetime, **incl. reclaimable page cache**)                                                  | Peak RSS: **3.05 GiB** (`prepare:web`), **2.02 GiB** (`build.ts`) | —                                             |
| Build outputs (`du -sh`, base-1024)                            | `dist/web`: **158 MiB** (1,110 files, `*.map` excluded); `t3code/apps/web/dist`: **287 MiB**; `dist/worker`: **85 MiB** on disk (**17.40 MiB** JS excl. `.map`) | Identical (`158 MiB` / `287 MiB` / `85 MiB`, `17.39 MiB` JS)      | `17.39 MiB` JS                                |
| Root filesystem after full build (`df -h`)                     | **4.9 GiB used / 15 GiB** (`33%`, `9.9 GiB` free on `/dev/vdb`)                                                                                                 | `t3code/`: `552 MiB`, `node_modules/`: `2.6 GiB`                  | —                                             |
| Cold clone + `mise` + `pnpm` install (Builder `running` phase) | **~146 s** (`2m 26s`)                                                                                                                                           | —                                                                 | ~40 s (`checkout` 11 s + cached `setup` 29 s) |
| Real `snapshotContainer()` delta size                          | **2.91 GB** (`2.71 GiB`, `2,908,169,057 B`) — 14.5% of 20 GB limit                                                                                              | —                                                                 | N/A                                           |
| `snapshotContainer()` capture time (`snapshotting` phase)      | **~41 s**                                                                                                                                                       | —                                                                 | N/A                                           |
| Fresh Container start from 2.91 GB snapshot (`proving` phase)  | **~101 s** (`1m 41s`)                                                                                                                                           | —                                                                 | N/A                                           |
| Total warm-snapshot Builder run (`tookMs`)                     | **292.8 s** (`4m 53s`)                                                                                                                                          | —                                                                 | N/A                                           |
| `pnpm run check` inside Workspace image Container              | **Aborted on `packages/workspace-client/src/skillsLock.test.ts`** (11/27 tasks passed before stop)                                                              | Passes                                                            | Passes in **74–123 s**                        |

**Explicitly NOT run live on `spike390` (modeled / unconfirmed):**

- `scripts/bump.ts` (`relock.ts` + `verify-lock.ts`) inside a Container (modeled at ~25–35 s warm).
- The remaining 15 `pnpm run check` tasks that `vp` stopped after `skillsLock.test.ts` failed (modeled at ~140–200 s on
  2 vCPU `standard-3` and ~80–120 s on 4 vCPU `standard-4`, scaled from GitHub Actions' 74–123 s on 4 vCPU).
- Running a build on top of a restored warm snapshot end-to-end (the Builder proved the restore itself in ~101 s, while
  the build benchmark ran in a fresh Container).
- Execution on **`standard-4`** (4 vCPU, 12 GiB, 20 GB) — wall time and active CPU below are modeled from `standard-3`
  and 4-vCPU `ubuntu-latest` measurements.
- `memory.stat` (`anon` vs. `file` breakdown) and `memory.events` (`oom` / `oom_kill`) inside `standard-3`.

Key technical findings:

1. **Disk headroom is ample; `standard-3` working-set RAM headroom is unconfirmed (not proven exhausted):** Total disk
   usage after a full checkout, isolated `pnpm` store, `node_modules`, and all build artifacts was **4.9 GiB** (9.9 GiB
   free on `standard-3`'s 16 GB disk), and the real `snapshotContainer()` delta was **2.91 GB** (14.5% of the 20 GB
   limit). On memory, cgroup v2 `memory.peak` (`7.96 GiB` out of `8.00 GiB`) counts **both** anonymous working memory
   (`anon`) and reclaimable kernel page cache (`file`) accumulated across clone, `pnpm` store, `node_modules`,
   `prepare:web`, and `build.ts` I/O — it does **not** prove OOM pressure on its own (local macOS RSS peaked at 3.05 GiB
   for `prepare:web` and 2.02 GiB for `build.ts`). Because `memory.stat` (`anon` vs `file`) was not captured on
   `spike390`, `standard-3`'s anonymous working-set headroom under parallel `pnpm run check` remains **unconfirmed**; in
   practice, `standard-4` (4 vCPU, 12 GiB) would still be preferred for both CPU parity (`prepare:web` took 72.3 s on 2
   vCPU vs. 34 s on 4 vCPU) and OOM safety margin.
2. **Large-snapshot restore latency erases any warm-cache speedup:** Restoring the 2.91 GB warm snapshot on Cloudflare
   Containers took **~101 s (~1.7 min)** during the Builder's `proving` phase before any build command executed. Adding
   the **modeled** warm `relock` (~25–35 s) and `pnpm run check` (~80–180 s) plus the **measured** `prepare:web`
   (72.3 s on `standard-3`, ~35–45 s modeled on `standard-4`), `build.ts` (15.7 s / ~10 s modeled), and Direct Upload
   (6.75 s) yields a **modeled** warm end-to-end duration of **~4.5–7.0 minutes** (plus **292.8 s = 4.9 min** measured
   whenever the warm snapshot refreshes on image updates or 30-day TTL expiry). That offers no meaningful latency win
   over Track 2's GitHub Actions path (~3.0–4.9 min modeled passing `bump.yml` + ~0.6 min `land.yml` + ~2.0 min
   fast-path `deploy-prod.yml`, or 3.2–4.4 min for human-merged bump PRs).
3. **Container environment parity hazard:** `packages/workspace-client/src/skillsLock.test.ts` failed inside the live
   Workspace image Container because the test asserts that `SKILLS_LOCK_SCRIPT` fails and writes `SKILLS_LOCK_FAILED`,
   whereas inside a real root Workspace Container `/usr/local/bin/t3flare-lock-skills` is installed and succeeds. Running
   t3flare's test suite inside its own runtime image introduces a new class of CI/runtime test coupling.

### 2.3 Modeled Per-Build Container Cost Estimate

Using Cloudflare's published rates above (excluding Workers Paid included allowances). Because `relock`, full
`pnpm run check`, and `standard-4` were not run end-to-end live, the per-build totals below are **modeled** (anchored on
live `spike390` timings: 101 s restore, 72.3 s `prepare:web`, 15.7 s / 22.42 vCPU-s `build.ts`, and 292.8 s snapshot
build):

| Profile (modeled unless noted)                             | Modeled / measured wall time | Modeled active CPU    | Memory cost | Disk cost | CPU cost | Total / build |
| ---------------------------------------------------------- | ---------------------------- | --------------------- | ----------- | --------- | -------- | ------------- |
| `standard-3` warm build+check (modeled)                    | 400 s (~6.7 m)               | 350 vCPU-s            | $0.0080     | $0.00045  | $0.0070  | **≈ $0.015**  |
| `standard-4` warm build+check (modeled)                    | 270 s (~4.5 m)               | 350 vCPU-s            | $0.0081     | $0.00038  | $0.0070  | **≈ $0.015**  |
| Warm snapshot refresh (`standard-3`, **measured 292.8 s**) | 293 s (~4.9 m)               | ~200 vCPU-s (modeled) | $0.0059     | $0.00033  | $0.0040  | **≈ $0.010**  |

Compute cost per build is small (~$0.015/build modeled, ~$0.08/month at 5 stable bumps/month, plus ~35–51 GB-s of
Workspace DO duration). The unpriced cost risk is **Container snapshot storage after beta**: each 2.91 GB snapshot
cannot be deleted and persists for 30 days after last restore.

---

## 3. Spike Part B: Workers Direct Upload API vs. Alchemy State Reconciliation

### 3.1 API Token Scope (Primary Sources & Verification Gap)

Checked directly against Cloudflare's official API Reference markdown (`version: 2027-04-01.air`) and Account API Token
documentation:

| Direct Upload step       | Endpoint                                                                                                                                            | Accepted token permissions per Cloudflare API Reference                                                             |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| 1. Asset upload session  | `POST /accounts/{account_id}/workers/scripts/{script_name}/assets-upload-session`                                                                   | **`Workers Admin`**, **`Workers Scripts Write`** _(account-wide; **`Individual Workers Editor` is NOT listed**)_    |
| 2. Asset bucket upload   | `POST /accounts/{account_id}/workers/assets/upload?base64=true`                                                                                     | Short-lived upload JWT returned by step 1 (no API token)                                                            |
| 3. Create Worker version | `POST /accounts/{account_id}/workers/scripts/{script_name}/versions` (legacy) or `POST /accounts/{account_id}/workers/workers/{worker_id}/versions` | `Workers Scripts Write`, `Workers Admin`, `Workers Editor`, `Individual Workers Admin`, `Individual Workers Editor` |
| 4. Create deployment     | `POST /accounts/{account_id}/workers/scripts/{script_name}/deployments`                                                                             | `Workers Scripts Write`, `Workers Admin`, `Workers Editor`, `Individual Workers Admin`, `Individual Workers Editor` |

Key security findings:

- **Account-wide scope required for static assets:** While Cloudflare Account API tokens support per-Worker scoping
  (`Specified Workers` → `Individual Workers: Editor`) for version creation and deployment
  ([developers.cloudflare.com/fundamentals/api/get-started/account-owned-tokens/](https://developers.cloudflare.com/fundamentals/api/get-started/account-owned-tokens/)),
  Cloudflare's API reference for `assets-upload-session` lists **only account-wide `Workers Scripts Write` or `Workers
  Admin`**. Because a `t3 bump` updates the ~158 MiB web client in `dist/web` on every release, Direct Upload requires
  an **account-wide** Workers Scripts write token (granting write access to every Worker in the account — including
  `t3flare-agents-prod`, `t3flare-mcp-prod`, and unrelated account Workers), unless Cloudflare extends `Individual
  Workers: Editor` to `assets-upload-session`.
- **Verification gap (live test scope):** The live Direct Upload on `spike390` (§3.3) executed using Alchemy's existing
  deploy Cloudflare credentials (`CloudflareApiLive()`), **not** a newly minted `Individual Workers: Editor` token, so
  whether Cloudflare's runtime enforces the documented `assets-upload-session` restriction on `Individual Workers:
  Editor` was not live-tested.
- **Cloud-runtime trust boundary:** Even if Cloudflare later extends `Individual Workers: Editor` to
  `assets-upload-session`, placing any deploy token for `t3flare-environment-prod` inside the cloud runtime breaks
  t3flare's current invariant of **zero Cloudflare API credentials in the cloud runtime** (ADR-0037 Considered Options,
  [ADR-0053](../adr/0053-owner-client-redirect-uris-live-in-environment-do-and-sync-at-deploy-time.md) Consequences) and
  grants arbitrary code deployment over `prod`'s front-door Worker (`T3FLARE_CREDENTIALS_KEY`, `T3FLARE_ADMIN_TOKEN`,
  `T3_BOOTSTRAP_TOKEN`, `T3FLARE_GITHUB_APP_PRIVATE_KEY`, and `EnvironmentDO` SQLite).

### 3.2 `@alchemy.run/cloudflare` Source Analysis (`@alchemy.run/cloudflare@2.0.0-beta.88`)

Inspected directly in `apps/environment/node_modules/@alchemy.run/cloudflare/src/Workers/`:

- **Asset hashing (`Assets.ts:344–350`):** Alchemy hashes each static asset as
  `sha256(fileBytes + ext).slice(0, 32)`. Cloudflare's Direct Upload docs recommend `blake3(base64(bytes) + ext).slice(0, 32)`
  for Wrangler compatibility. Because Cloudflare deduplicates strictly by the submitted 32-hex hash key, an in-cloud
  Direct Upload **must match Alchemy's SHA-256 hash formula**; otherwise the next `alchemy deploy` would treat all 1,110
  web files (~158 MiB) as uncached and re-upload them.
- **Script vs. version upload (`WorkerProvider.ts:4080–4274`):** Normal `alchemy deploy` calls `putWorkerScript`
  (`PUT /accounts/{accountId}/workers/scripts/{scriptName}`), sending full `metadata` (`bindings`, `exports`, `tags`,
  `assets`, `codeUpdateStrategy`) and recording `output.hash = { metadata, bundle, input, assets }`, `output.versionId`,
  and `output.deploymentId` in `Cloudflare.state()`.
- **Durable Object `exports` requirement (`WorkerProvider.ts:2892–2920`, `4044–4055`, `4144–4174`):** Once a Worker
  uses Cloudflare's declarative `exports` map (as Alchemy does for `EnvironmentDO: { type: "durable-object", storage: "sqlite" }`),
  `POST /workers/scripts/{name}/versions` **must re-declare the live `exports` map**; omitting it breaks DO export
  continuity or traffic deployment.
- **Binding inheritance (`@distilled.cloud/cloudflare@1.0.0-rc.23`, `lib/services/workers.d.ts` `CreateScriptVersionRequest`):**
  `POST /versions` accepts `bindings_inherit=strict` together with `{ name, type: "inherit" }` bindings, which fails
  closed (error `10057`) if any inherited binding cannot be resolved from the latest uploaded version, while preserving
  all `secret_text`, `plain_text`, `durable_object_namespace`, `service` (with `entrypoint`), and `browser` bindings
  without the uploader ever reading secret values.
- **Alchemy `read()` & `diff()` behavior (`WorkerProvider.ts:4847–5122`, `5415–5650`):**
  - `read()` checks `hasAlchemyWorkerTags(id, settings.tags ?? [])` (`WorkerProvider.ts:5650`) — script-level `tags`
    (`alchemy:stack:t3flare`, `alchemy:stage:<stage>`, `alchemy:id:Environment`, `alchemy:dos:ENVIRONMENT=EnvironmentDO`),
    `crons`, `domain`, `workersDev`, `SettingsAccess`, and `AdminAccess` are untouched by `POST /versions` and
    `POST /deployments`.
  - `read()` carries forward `output.hash` from `Cloudflare.state()` (_"The bundle hash is computed locally during
    deployment and cannot be reconstructed from Cloudflare's read APIs"_, `WorkerProvider.ts:5626–5628`).
  - **Drift-blindness caveat:** If `alchemy deploy` runs when local `dist/worker` and `dist/web` still hash to
    `Cloudflare.state()`'s pre-Direct-Upload `output.hash` (for example, before git sync or during a rollback to the
    prior commit), `diff()` plans **`NOOP`** and does **not** detect that live Cloudflare code diverged. Conversely,
    once local `dist/worker` or `dist/web` hashes differ (e.g., after git sync or any
    `apps/environment/scripts/stage.ts deploy` rebuild with a fresh `builtAt`), `diff()` plans an in-place **`update`**
    (never `replace`) and reconciles cleanly.

### 3.3 Live Throwaway-Stage Proof (`spike390`)

Executed live against Alchemy-managed `t3flare-environment-spike390` (using Alchemy's existing deploy credentials, not
an `Individual Workers: Editor` token):

1. **Before Direct Upload:** Inspected `t3flare-environment-spike390` via Cloudflare API — **28 bindings** (`4`
   `secret_text`, `15` `plain_text` [`10` app `T3FLARE_*` + `5` `ALCHEMY_*`], `1` `assets` [`ASSETS`], `1` `browser`
   [`BROWSER`], `4` `durable_object_namespace` [`ENVIRONMENT`, `SESSIONS`, `WORKSPACES`, `CONTAINER_BUDGET`], and `3`
   `service` RPC bindings [`MCP_GATEWAY`, `TEXT_GENERATION`, `WORKSPACE_PREVIEWS`]), 4 Alchemy tags,
   `exports: { EnvironmentDO: { storage: "sqlite", type: "durable-object" } }`, `schedules: []`, live version
   `cbc6b3e4-e88b-4584-ba7d-feb39b330758`. `apps/environment/scripts/smoke.ts` passed.
   - _Cron caveat:_ Because `apps/environment/alchemy.run.ts` refuses `T3FLARE_UPDATE_REPO` on non-`prod` stages,
     `spike390` had `crons: []`. Live testing verified empty `schedules: []` preservation only; preservation of `prod`'s
     non-empty `17 * * * *` Cron Trigger is inferred from Cloudflare's script-level schedules model and
     `WorkerProvider.ts`, not live-verified on `spike390`.
2. **Live Direct Upload (`assets-upload-session` + `assets/upload` + `POST /versions` + `POST /deployments`):**
   - Submitted 1,111-file asset manifest (all 1,110 files of `dist/web` hashed with Alchemy's SHA-256 formula + 1 new
     synthetic file `/_spike390.txt`).
   - Cloudflare deduplicated **1,110 / 1,111 files** and requested **1 bucket (1 file)**.
   - Uploaded 414 Worker bundle files (17.39 MiB, modified with marker comment) via `createScriptVersion` with
     `bindingsInherit: "strict"`, 27 `{ type: "inherit" }` bindings + `ASSETS`, and live `exports`.
   - Deployed version `0942792d-ab0f-4563-83b2-577da887ac1a` at 100% via `createScriptDeployment` with
     `codeUpdateStrategy: { mode: "immediate" }`.
   - **Total wall time: 6.75 s** (`hashManifest` 383 ms, `assetSession` 1,010 ms, `assetUpload` 1,338 ms, `createVersion`
     3,291 ms, `createDeployment` 732 ms).
   - **Post-upload verification:**
     - All **28/28 bindings** and all **4/4 Alchemy tags** preserved verbatim; `schedules` (`[]`) and `subdomain`
       preserved.
     - `GET /_spike390.txt` returned `HTTP/2 200 text/plain` with the synthetic marker body.
     - `node apps/environment/scripts/stage.ts run spike390 smoke ab0f0b3b4957 0.1.17` passed (`AdminAccess`,
       `EnvironmentDO` `/_t3flare/health`, root OAuth documents, `serverVersion: "0.1.17"`, `safeMode.on: false`).
3. **Subsequent `alchemy deploy` reconciliation (`node apps/environment/scripts/stage.ts deploy spike390`):**
   - Planned in-place `update` for `Environment` (11.1 s) and `Agents` (14.8 s); planned **`noop`** for `AdminAccess`,
     `AdminServiceToken`, `SettingsAccess`, `CodemodeSandbox`, `McpWorker`, `McpFixture`, `CredentialsKey`, and
     `WorkspaceContainer`.
   - Durable Object reconciliation reported `deletedClasses: []`, `renamedClasses: []`, `transferredClasses: []`,
     `newSqliteClasses: []`.
   - `AdminAccess` and `SettingsAccess` kept identical `aud` values; no Access reset.
   - Asset upload completed in **1.95 s** (1,110 existing files deduplicated to 0 buckets).
   - After ~5–10 s of Cloudflare edge asset propagation, `GET /_spike390.txt` reverted cleanly to SPA `text/html`
     fallback and `apps/environment/scripts/smoke.ts` passed with the new `builtAt`.

---

## 4. Two-Stage In-Cloud Architecture, Git Sync, and Upstream Fingerprint Path

If built, a zero-CI `t3` builder preserving ADR-0037 §4's trust boundary would require:

1. **Stage 1 — Untrusted Build Container (`standard-4`, zero Cloudflare secrets, zero GitHub write tokens):**
   - Restores a warm Container snapshot holding `t3flare` (`main`), `t3code`, `mise` toolchains, and
     `/opt/t3build/pnpm-store` (2.91 GB delta, ~101 s restore measured on `spike390`).
   - Runs `scripts/bump.ts` (`relock`, `verify-lock`, `pnpm run check` with report-only fingerprint), `prepare:web`, and
     `apps/environment/build.ts`, producing a `pin.bundle` git bundle, `bump-report.json`, `dist/worker`, and `dist/web`.
2. **Stage 2 — Trusted Verifier & Direct Uploader (isolated Container holding Cloudflare deploy token + GitHub
   `contents: write` ruleset-bypass credential, never running upstream or dependency code):**
   - Runs `scripts/land-check.ts` against `pin.bundle` and `origin/main` (note: `land-check.ts` needs `git`, `yaml`,
     shallow `t3code` fetch, and npm registry integrity checks — so Stage 2 itself needs a separate clean Container or
     external runner, not a plain Workers isolate, because Workers have no `git` binary or local worktrees).
   - **If Upstream fingerprint changed (or `land-check` holds):** Opens/updates a `bump/<tag>` PR on the Deployment
     repository via GitHub API (identical to `bump.yml`'s `publish` job). No Direct Upload occurs; a person reviews,
     updates `upstream-fingerprint.json`, and merges through `ci.yml` + `deploy-prod.yml`.
   - **If auto-land eligible:**
     1. Performs Workers Direct Upload (`assets-upload-session` with Alchemy's SHA-256 hash → `assets/upload` →
        `POST /versions` with `bindingsInherit: "strict"` and live `exports` → `POST /deployments` with
        `codeUpdateStrategy: { mode: "immediate" }`).
        - **Cross-Worker catalog drift caveat:** `apps/agents/package.json` takes `"effect": "catalog:"` from the shared
          workspace catalog derived from `t3code`. When a `t3 bump` moves `effect` (as `v0.1.14` moved `effect`
          `4.1.5 → 4.2.0`), uploading only `t3flare-environment-prod` leaves `t3flare-agents-prod` on the prior `effect`
          version until the next full deploy, unless Stage 2 also rebuilds and Direct-Uploads `t3flare-agents-prod`
          (which requires write scope on both Workers anyway).
     2. **Git sync without duplicate `deploy-prod.yml`:** Fast-forwards `main` in the Deployment repository (via a
        dedicated `contents: write` App or deploy key with ruleset bypass per ADR-0037 §7) with a commit trailer/marker
        (or `[skip ci]`) recognized by `deploy-prod.yml` so the push does not launch a redundant full deploy.
        - **Trade-off of skipping `deploy-prod.yml`:** Skipping `deploy-prod.yml` leaves `Cloudflare.state()` behind by
          one bump until the next non-bump PR merges to `main`, and skips `apps/environment/scripts/smoke.ts` unless
          Stage 2 also holds `AdminAccess` service-token + `T3FLARE_ADMIN_TOKEN` credentials to run `smoke.ts` itself.
        - **Alternative (let `deploy-prod.yml` run):** Defeats the entire goal of eliminating GitHub Actions for
          `t3 bumps`.

---

## 5. Primary Sources Checked

- GitHub REST API (`spiritledsoftware/t3flare` workflows `bump.yml`, `land.yml`, `deploy-prod.yml`, `cli-bump.yml`, PRs
  `#195`, `#321`, `#331`, `#346`, `#351`, `#392`, `#393`, queried 2026-12-24).
- Cloudflare Workers Static Assets Direct Upload:
  https://developers.cloudflare.com/workers/static-assets/direct-upload/
- Cloudflare Workers Deployment Management:
  https://developers.cloudflare.com/workers/versions-and-deployments/deployment-management/
- Cloudflare API Reference — Create Worker Assets Upload Session (`assets-upload-session`, `version: 2027-04-01.air`):
  https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/assets/subresources/upload/methods/create/
- Cloudflare API Reference — Upload Version (`POST /scripts/{script_name}/versions`) & Create Worker Version
  (`POST /workers/{worker_id}/versions`):
  https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/versions/methods/create/
- Cloudflare API Reference — Create Worker Deployment (`POST /scripts/{script_name}/deployments`):
  https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/deployments/methods/create/
- Cloudflare Account API Tokens (`Specified Workers` / `Individual Workers: Editor`):
  https://developers.cloudflare.com/fundamentals/api/get-started/account-owned-tokens/
- Cloudflare API Token Permissions Reference:
  https://developers.cloudflare.com/fundamentals/api/reference/permissions/
- Cloudflare Containers Limits and Instance Types (updated 2026-12-21):
  https://developers.cloudflare.com/containers/platform/limits/
- Cloudflare Containers Pricing (updated 2026-12-07):
  https://developers.cloudflare.com/containers/platform/pricing/
- Cloudflare Containers Snapshots Guide:
  https://developers.cloudflare.com/containers/guides/snapshots/
- `@alchemy.run/cloudflare@2.0.0-beta.88`:
  - `src/Workers/Assets.ts` (`readAssets` SHA-256 hashing lines 344–350, `uploadAssets` concurrency/retry)
  - `src/Workers/WorkerProvider.ts` (`putWorkerVersion` lines 2892–2920, `putWorker` lines 4044–4274, `diff`/`observe`
    lines 4847–5122, `read` lines 5415–5650)
- `@distilled.cloud/cloudflare@1.0.0-rc.23`:
  - `lib/services/workers.d.ts` (`CreateScriptVersionRequest`, `CreateScriptDeploymentRequest`, `PutScriptMetadata`,
    `CodeUpdateStrategy`)
- Throwaway Stage `spike390` live measurements (deployed via `apps/environment/scripts/stage.ts`, verified via Direct
  Upload + `alchemy deploy` + `standard-3` Container build + `snapshotContainer()`, and destroyed 2026-12-24).
