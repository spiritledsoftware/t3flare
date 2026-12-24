# In-Cloud `t3code` Builder & Workers Direct Upload Spike (Track 3 / #390)

Research and live throwaway-Stage spike conducted 2026-12-24 for
[issue #390](https://github.com/spiritledsoftware/t3flare/issues/390) (child of
[#382](https://github.com/spiritledsoftware/t3flare/issues/382)), informing
[ADR-0055](../adr/0055-keep-t3code-bumps-on-github-actions-and-stop-at-track-2.md).

Conventions:

- Every platform claim cites a primary source (Cloudflare docs, `@alchemy.run/cloudflare@2.0.0-beta.88` source,
  `@distilled.cloud/cloudflare@1.0.0-rc.23` OpenAPI schemas, or GitHub REST API data from `spiritledsoftware/t3flare`).
- Every live measurement below was collected on throwaway Stage `spike390` (deployed from `origin/main` `ab0f0b3b4957`,
  tested live, and destroyed via `node scripts/stage.ts destroy spike390` on 2026-12-24). Local macOS measurements are
  labelled separately.

---

## 1. Empirical Post-Track-2 GitHub Actions Baseline

Queried from `spiritledsoftware/t3flare` via `gh api` on 2026-12-24 after both Track 2 PRs merged to `main`:

- `#388` / PR `#392` (`3918c9c7`, merged 2026-12-24T16:27Z): Worker Cron Trigger (`17 * * * *`) + Git Protocol v2
  `ls-refs` tag poller replacing `bump.yml`'s `on: schedule`.
- `#389` / PR `#393` (`ab0f0b3b`, merged 2026-12-24T16:51Z): fail-closed `deploy-prod.yml` `pnpm run check` skip for
  `bump.yml`-proven or already-deployed `HEAD`, plus `prod`-only `dist/web` Actions cache.

### 1.1 Workflow Run Counts (30-Day Pre-Track-2 vs. Post-Track-2)

| Workflow          | Pre-Track-2 actual (Nov 24 – Dec 24, 30 days)                                  | Pre-Track-2 nominal / breakdown                                                                                                                                           | Post-Track-2 projected (`#388` + `#389`)                                                                                                                          |
| ----------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bump.yml`        | **85 runs** (79 `schedule`, 6 `workflow_dispatch`)                             | 68/79 scheduled runs (**86%**) were pure no-ops (~24–41 s each). Nominal hourly cron (`17 * * * *`) was 720/month, throttled by GitHub Actions to ~2.6/day (4–10 h gaps). | **~5–10 runs/month** (0 no-op polls; dispatched by Worker Cron Trigger only when `newestOnTrack > serverVersion`, capped at 2 attempts per `(tag, buildCommit)`). |
| `land.yml`        | **0 standalone runs**                                                          | Invoked only as a reusable `workflow_call` inside `bump.yml` / `cli-bump.yml` (`total_count=0` for standalone dispatches).                                                | **0 standalone runs** (~0 `workflow_call` invocations for `t3code` while auto-land rate is 0%; Track 1 `#384`–`#387` retires `cli-bump.yml` dispatch).            |
| `deploy-prod.yml` | **116 runs** (`cli`: 18, `t3`: 5, other PR merges: 93; `workflow_dispatch`: 0) | `t3code` bumps accounted for **4.3%** (5/116) of `deploy-prod.yml` runs; CLI bumps accounted for **15.5%** (18/116).                                                      | **~5 `t3code` deploys/month** (unchanged for human-merged bump PRs; Track 1 removes the 18/month CLI deploys).                                                    |
| `cli-bump.yml`    | **24 runs** all-time (17 success, 7 failure; ~18 in last 30 days)              | Each CLI bump took 504–1,650 s (8.4–27.5 min) end-to-end including Docker rebuild in `deploy-prod.yml` (362–629 s deploy step).                                           | Retired for routine CLI updates by Track 1 (`#384`–`#387`, ADR-0054).                                                                                             |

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

- **Proven auto-landed `t3 bump` (`skip_check=true`, new `t3code` tag so `dist/web` misses cache):**
  checkout (15 s) + setup (30 s) + fast-path check (1 s) + Deploy (73 s) + Smoke (3 s) ≈ **122 s (~2.0 min)**.
- **Settings-page redirect-URI deploy or retry on unchanged `HEAD` (`skip_check=true` + `dist/web` cache hit):**
  checkout (15 s) + setup (30 s) + fast-path check (1 s) + cache restore (2 s) + Deploy without `prepare:web` (~39 s) +
  Smoke (3 s) ≈ **90 s (~1.5 min)**.
- **Human-merged `t3 bump` PR (fingerprint/patch fix, `skip_check=false`):** **189–264 s (~3.2–4.4 min)** (~16–22
  GitHub Actions minutes/month at 5 stable releases/month).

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
**100% of bumps required human or agent code edits and a PR**.

---

## 2. Spike Part A: Warm-Snapshot Cloudflare Container `t3code` Build

### 2.1 Platform Limits & Pricing (Primary Sources)

- **Instance types & limits**
  ([developers.cloudflare.com/containers/platform/limits/](https://developers.cloudflare.com/containers/platform/limits/),
  updated 2026-12-21):
  - `standard-3`: 2 vCPU, 8 GiB RAM, 16 GB disk.
  - `standard-4`: 4 vCPU, 12 GiB RAM, 20 GB disk.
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

### 2.2 Live Measurements on Throwaway Stage `spike390` (`standard-3`) & Local Comparison

Executed inside a live `standard-3` Cloudflare Container on `spike390` (running t3flare's Workspace image) and via
`spike390`'s Base snapshot Builder (`snapshotContainer()`), alongside local macOS measurements:

| Metric                                                    | Live Cloudflare Container (`spike390`, `standard-3`)                                                                                                     | Local macOS (Apple Silicon)                             | GitHub Actions `ubuntu-latest` (`#311`)       |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- | --------------------------------------------- |
| `prepare:web` wall time (Vite + rsync)                    | **72.3 s** (Vite `1m 8s`)                                                                                                                                | 24.7 s (Vite `20.7 s`)                                  | **34 s** (Vite `32.7 s`)                      |
| `prepare:web` peak memory                                 | **7.96 GiB** cgroup peak (8,543,719,424 B / 8.00 GiB = **99.5%**)                                                                                        | 3.05 GiB RSS (`3,277,176,832 B`)                        | —                                             |
| `apps/environment/build.ts` wall time                     | **15.7 s** (15.3 s inside Rolldown; 22.42 vCPU-s active)                                                                                                 | 4.7 s (4.5 s Rolldown; 2.02 GiB RSS)                    | **8.7 s**                                     |
| Output sizes                                              | `dist/web`: **158 MB** (1,110 files, `*.map` excluded); `t3code/apps/web/dist`: **287 MB**; `dist/worker`: **85 MB** on disk (17.40 MiB JS excl. `.map`) | Identical (`158 MB` / `287 MB` / `85 MB`, 17.39 MiB JS) | `17.39 MiB` JS                                |
| Root filesystem usage after full build                    | **4.9 GB used / 15 GiB** (`33%`, 9.9 GB free on `standard-3` `/dev/vdb`)                                                                                 | `t3code/`: 552 MB, `node_modules/`: 2.6 GB              | —                                             |
| Cold clone + `mise` + `pnpm` install (`running` phase)    | **~146 s** (`2m 26s`)                                                                                                                                    | —                                                       | ~40 s (`checkout` 11 s + cached `setup` 29 s) |
| Real `snapshotContainer()` delta size                     | **2.91 GB** (`2,908,169,057 B`) — 14.5% of 20 GB limit                                                                                                   | —                                                       | N/A                                           |
| `snapshotContainer()` capture time (`snapshotting` phase) | **~41 s**                                                                                                                                                | —                                                       | N/A                                           |
| Fresh start from 2.91 GB snapshot (`proving` phase)       | **~101 s** (`1m 41s`)                                                                                                                                    | —                                                       | N/A                                           |
| Total warm-snapshot creation (`tookMs`)                   | **292.8 s** (`4m 53s`)                                                                                                                                   | —                                                       | N/A                                           |
| `pnpm run check` inside Workspace image Container         | **Failed on `packages/workspace-client/src/skillsLock.test.ts`** (11/27 tasks passed before abort)                                                       | Passes                                                  | Passes in **74–123 s**                        |

Key technical findings from the live Container run:

1. **Disk headroom is fine, RAM headroom on `standard-3` is razor-thin:** Total disk usage after a full checkout,
   isolated `pnpm` store, `node_modules`, and all build artifacts was only **4.9 GB** (leaving 9.9 GB free on
   `standard-3`'s 16 GB disk), and the real `snapshotContainer()` delta was **2.91 GB** (14.5% of the 20 GB limit).
   However, `memory.peak` hit **7.96 GiB / 8.00 GiB (99.5%)** during `prepare:web` + `build.ts` before `pnpm run check`
   even launched its parallel Vitest, `tsgo`, and `oxlint` tasks. Reliable in-cloud builds + checks would require
   **`standard-4` (4 vCPU, 12 GiB RAM, 20 GB disk)** rather than `standard-3`.
2. **Large-snapshot restore latency dominates wall time:** Restoring the 2.91 GB warm snapshot on Cloudflare Containers
   took **~101 s (~1.7 min)** during the Builder's `proving` phase — before a single build command ran. Combined with
   warm `relock` (~25–35 s), `pnpm run check` (~90–180 s), `prepare:web` (~45–72 s), `build.ts` (~10–16 s), and Direct
   Upload (~7 s), an end-to-end warm in-cloud build would take **~4.5–7.0 minutes** (on `standard-4` / `standard-3`),
   plus **~4.9 minutes** whenever the warm snapshot itself refreshes (on image updates or 30-day TTL expiry). That is
   **slower** than Track 2's GitHub Actions fast-path (`deploy-prod.yml` ~2.0 min after `bump.yml` ~2.0 min).
3. **Container environment parity hazard:** `packages/workspace-client/src/skillsLock.test.ts` failed inside the live
   Workspace image Container because the test asserts that `SKILLS_LOCK_SCRIPT` fails and writes `SKILLS_LOCK_FAILED`,
   whereas inside a real root Workspace Container `/usr/local/bin/t3flare-lock-skills` is installed and succeeds. Running
   t3flare's test suite inside its own runtime image introduces a new class of CI/runtime test coupling.

### 2.3 Per-Build Container Cost Estimate

Using Cloudflare's published rates above (excluding Workers Paid included allowances):

| Profile                                     | Assumed warm wall time | Assumed active CPU | Memory cost | Disk cost | CPU cost | Total / build |
| ------------------------------------------- | ---------------------- | ------------------ | ----------- | --------- | -------- | ------------- |
| `standard-3` (2 vCPU, 8 GiB, 16 GB)         | 400 s (~6.7 m)         | 350 vCPU-s         | $0.0080     | $0.00045  | $0.0070  | **≈ $0.015**  |
| `standard-4` (4 vCPU, 12 GiB, 20 GB)        | 270 s (~4.5 m)         | 350 vCPU-s         | $0.0081     | $0.00038  | $0.0070  | **≈ $0.015**  |
| Warm snapshot refresh (`standard-3`, 293 s) | 293 s (~4.9 m)         | ~200 vCPU-s        | $0.0059     | $0.00033  | $0.0040  | **≈ $0.010**  |

Compute cost per build is tiny (~$0.015/build, or ~$0.08/month at 5 stable bumps/month, plus ~35–51 GB-s of Workspace DO
duration). The unpriced cost risk is **Container snapshot storage after beta**: each 2.91 GB snapshot cannot be deleted
and persists for 30 days after last restore.

---

## 3. Spike Part B: Workers Direct Upload API vs. Alchemy State Reconciliation

### 3.1 API Token Scope (Primary Sources)

- **Account API tokens support per-Worker scoping**
  ([developers.cloudflare.com/fundamentals/api/get-started/account-owned-tokens/](https://developers.cloudflare.com/fundamentals/api/get-started/account-owned-tokens/)):
  - Scope: **`Specified Workers`** → Permission group: **`Individual Workers`** → Access level: **`Editor`**.
  - Unlike legacy account-wide **`Workers Scripts: Edit`** (which grants write access to every Worker in the account,
    including `t3flare-agents-prod`, `t3flare-mcp-prod`, and any unrelated Workers), **`Individual Workers: Editor`**
    scopes writes to the single existing Worker `t3flare-environment-prod`, cannot create or delete Workers, and grants
    zero access to Cloudflare Access, DNS, Rulesets, R2, or account settings.
  - Because `POST /accounts/{account_id}/workers/assets/upload?base64=true` authenticates with the short-lived upload
    JWT minted by `POST /accounts/{account_id}/workers/scripts/{script_name}/assets-upload-session` (not the API token),
    every step of Direct Upload is scoped to `{script_name}`
    ([developers.cloudflare.com/workers/static-assets/direct-upload/](https://developers.cloudflare.com/workers/static-assets/direct-upload/)).
- **Residual trust boundary impact:** Even scoped to `t3flare-environment-prod` alone, an `Individual Workers: Editor`
  token inside the cloud runtime grants **arbitrary code deployment to `prod`'s front-door Worker**, which holds
  `T3FLARE_CREDENTIALS_KEY`, `T3FLARE_ADMIN_TOKEN`, `T3_BOOTSTRAP_TOKEN`, `T3FLARE_GITHUB_APP_PRIVATE_KEY`, and
  `EnvironmentDO`'s SQLite database. Today, zero Cloudflare API credentials live inside t3flare's cloud runtime
  (ADR-0037 §4, ADR-0053).

### 3.2 `@alchemy.run/cloudflare` Source Analysis (`@alchemy.run/cloudflare@2.0.0-beta.88`)

Inspected directly in `apps/environment/node_modules/@alchemy.run/cloudflare/src/Workers/`:

- **Asset hashing (`Assets.ts:278–283`):** Alchemy hashes each static asset as
  `sha256(fileBytes + ext).slice(0, 32)`. Cloudflare's Direct Upload docs recommend `blake3(base64(bytes) + ext).slice(0, 32)`
  for Wrangler compatibility. Because Cloudflare deduplicates strictly by the submitted 32-hex hash key, an in-cloud
  Direct Upload **must match Alchemy's SHA-256 hash formula**; otherwise the next `alchemy deploy` would treat all 1,110
  web files (~158 MB) as uncached and re-upload them.
- **Script vs. version upload (`WorkerProvider.ts:4077–4268`):** Normal `alchemy deploy` calls `putWorkerScript`
  (`PUT /accounts/{accountId}/workers/scripts/{scriptName}`), sending full `metadata` (`bindings`, `exports`, `tags`,
  `assets`, `codeUpdateStrategy`) and recording `output.hash = { metadata, bundle, input, assets }`, `output.versionId`,
  and `output.deploymentId` in `Cloudflare.state()`.
- **Durable Object `exports` requirement (`WorkerProvider.ts:2892–2920`, `4039–4055`, `4170–4174`):** Once a Worker
  uses Cloudflare's declarative `exports` map (as Alchemy does for `EnvironmentDO: { type: "durable-object", storage: "sqlite" }`),
  `POST /workers/scripts/{name}/versions` **must re-declare the live `exports` map**; omitting it breaks DO export
  continuity or traffic deployment.
- **Binding inheritance (`@distilled.cloud/cloudflare@1.0.0-rc.23`, `lib/services/workers.d.ts` `CreateScriptVersionRequest`):**
  `POST /versions` accepts `bindings_inherit=strict` together with `{ name, type: "inherit" }` bindings, which fails
  closed (error `10057`) if any inherited binding cannot be resolved from the latest uploaded version, while preserving
  all `secret_text`, `plain_text`, `durable_object_namespace`, `service` (with `entrypoint`), and `browser` bindings
  without the uploader ever reading secret values.
- **Alchemy `read()` & `diff()` behavior (`WorkerProvider.ts:4820–5130`, `5556–5675`):**
  - `read()` checks `hasAlchemyWorkerTags(id, settings.tags ?? [])` — script-level `tags` (`alchemy:stack:t3flare`,
    `alchemy:stage:<stage>`, `alchemy:id:Environment`, `alchemy:dos:ENVIRONMENT=EnvironmentDO`), `crons`, `domain`,
    `workersDev`, `SettingsAccess`, and `AdminAccess` are untouched by `POST /versions` and `POST /deployments`.
  - `read()` carries forward `output.hash` from `Cloudflare.state()` (_"The bundle hash is computed locally during
    deployment and cannot be reconstructed from Cloudflare's read APIs"_, `WorkerProvider.ts:5652`).
  - **Drift-blindness caveat:** If `alchemy deploy` runs when local `dist/worker` and `dist/web` still hash to
    `Cloudflare.state()`'s pre-Direct-Upload `output.hash` (for example, before git sync or during a rollback to the
    prior commit), `diff()` plans **`NOOP`** and does **not** detect that live Cloudflare code diverged. Conversely,
    once local `dist/worker` or `dist/web` hashes differ (e.g., after git sync or any `stage.ts deploy` rebuild with a
    fresh `builtAt`), `diff()` plans an in-place **`update`** (never `replace`) and reconciles cleanly.

### 3.3 Live Throwaway-Stage Proof (`spike390`)

Executed live against Alchemy-managed `t3flare-environment-spike390`:

1. **Before Direct Upload:** Inspected `t3flare-environment-spike390` via Cloudflare API — 28 bindings (4 `secret_text`,
   14 `plain_text`, 5 `ALCHEMY_*`, `ASSETS`, `BROWSER`, 4 DO namespaces including `ENVIRONMENT`, 3 RPC `service`
   bindings with entrypoints), 4 Alchemy tags, `exports: { EnvironmentDO: { storage: "sqlite", type: "durable-object" } }`,
   live version `cbc6b3e4-e88b-4584-ba7d-feb39b330758`. `smoke.ts` passed.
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
     - All **28/28 bindings** and all **4/4 Alchemy tags** preserved verbatim; `schedules` and `subdomain` preserved.
     - `GET /_spike390.txt` returned `HTTP/2 200 text/plain` with the synthetic marker body.
     - `node scripts/stage.ts run spike390 smoke ab0f0b3b4957 0.1.17` passed (`AdminAccess`, `EnvironmentDO` `/_t3flare/health`,
       root OAuth documents, `serverVersion: "0.1.17"`, `safeMode.on: false`).
3. **Subsequent `alchemy deploy` reconciliation (`node scripts/stage.ts deploy spike390`):**
   - Planned in-place `update` for `Environment` (11.1 s) and `Agents` (14.8 s); planned **`noop`** for `AdminAccess`,
     `AdminServiceToken`, `SettingsAccess`, `CodemodeSandbox`, `McpWorker`, `McpFixture`, `CredentialsKey`, and
     `WorkspaceContainer`.
   - Durable Object reconciliation reported `deletedClasses: []`, `renamedClasses: []`, `transferredClasses: []`,
     `newSqliteClasses: []`.
   - `AdminAccess` and `SettingsAccess` kept identical `aud` values; no Access reset.
   - Asset upload completed in **1.95 s** (1,110 existing files deduplicated to 0 buckets).
   - After ~5–10 s of Cloudflare edge asset propagation, `GET /_spike390.txt` reverted cleanly to SPA `text/html`
     fallback and `smoke.ts` passed with the new `builtAt`.

---

## 4. Two-Stage In-Cloud Architecture, Git Sync, and Upstream Fingerprint Path

If built, a zero-CI `t3code` builder preserving ADR-0037 §4's trust boundary would require:

1. **Stage 1 — Untrusted Build Container (`standard-4`, zero Cloudflare secrets, zero GitHub write tokens):**
   - Restores a warm Container snapshot holding `t3flare` (`main`), `t3code`, `mise` toolchains, and `/opt/t3build/pnpm-store`
     (~2.91 GB delta, ~101 s restore).
   - Runs `scripts/bump.ts` (`relock`, `verify-lock`, `pnpm run check` with report-only fingerprint), `prepare:web`, and
     `apps/environment/build.ts`, producing a `pin.bundle` git bundle, `bump-report.json`, `dist/worker`, and `dist/web`.
2. **Stage 2 — Trusted Verifier & Direct Uploader (isolated Worker / Container holding narrow `Individual Workers: Editor`
   token + GitHub push/PR App token, never running upstream or dependency code):**
   - Runs `scripts/land-check.ts` against `pin.bundle` and `origin/main` (note: `land-check.ts` needs `git`, `yaml`,
     shallow `t3code` fetch, and npm registry integrity checks — so Stage 2 itself needs a separate clean Container or
     external runner, not a plain Workers isolate, because Workers have no `git` binary or local worktrees!).
   - **If Upstream fingerprint changed (or `land-check` holds):** Opens/updates a `bump/<tag>` PR on the Deployment
     repository via GitHub API (identical to `bump.yml`'s `publish` job). No Direct Upload occurs; a person reviews,
     updates `upstream-fingerprint.json`, and merges through `ci.yml` + `deploy-prod.yml`.
   - **If auto-land eligible:**
     1. Performs Workers Direct Upload (`assets-upload-session` with Alchemy's SHA-256 hash → `assets/upload` →
        `POST /versions` with `bindingsInherit: "strict"` and live `exports` → `POST /deployments` with
        `codeUpdateStrategy: { mode: "immediate" }`).
     2. **Git sync without duplicate `deploy-prod.yml`:** Fast-forwards `main` in the Deployment repository (via a
        dedicated `contents: write` App/deploy key with ruleset bypass) with a commit trailer/marker (or `[skip ci]`)
        recognized by `deploy-prod.yml` so the push does not launch a redundant full deploy.
        - **Trade-off of skipping `deploy-prod.yml`:** Skipping `deploy-prod.yml` leaves `Cloudflare.state()` behind by
          one bump until the next non-bump PR merges to `main`, and skips `scripts/smoke.ts` unless Stage 2 also holds
          `AdminAccess` service-token + `T3FLARE_ADMIN_TOKEN` credentials to run `smoke.ts` itself.
        - **Alternative (let `deploy-prod.yml` run):** Defeats the entire goal of eliminating GitHub Actions for `t3code`
          bumps.

---

## 5. Primary Sources Checked

- GitHub REST API (`spiritledsoftware/t3flare` workflows `bump.yml`, `land.yml`, `deploy-prod.yml`, `cli-bump.yml`, PRs
  `#195`, `#321`, `#331`, `#346`, `#351`, `#392`, `#393`, queried 2026-12-24).
- Cloudflare Workers Static Assets Direct Upload:
  https://developers.cloudflare.com/workers/static-assets/direct-upload/
- Cloudflare Workers Deployment Management:
  https://developers.cloudflare.com/workers/versions-and-deployments/deployment-management/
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
  - `src/Workers/Assets.ts` (`readAssets` SHA-256 hashing, `uploadAssets` concurrency/retry)
  - `src/Workers/WorkerProvider.ts` (`putWorkerVersion`, `putWorker`, `diff`, `read`, `reconcile`)
- `@distilled.cloud/cloudflare@1.0.0-rc.23`:
  - `lib/services/workers.d.ts` (`CreateScriptVersionRequest`, `CreateScriptDeploymentRequest`, `PutScriptMetadata`,
    `CodeUpdateStrategy`)
- Throwaway Stage `spike390` live measurements (deployed, verified via Direct Upload + `alchemy deploy` + `standard-3`
  Container build + `snapshotContainer()`, and destroyed 2026-12-24).
