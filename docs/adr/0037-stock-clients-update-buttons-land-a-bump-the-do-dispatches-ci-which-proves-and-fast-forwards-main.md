# Stock clients' Update buttons land a bump: the DO dispatches CI, which proves and fast-forwards main

Status: accepted (owner, 2026-11-17, after a four-round design interview). Plan:
[`docs-archive-1:docs/steps/in-app-updates-plan.md`](https://github.com/spiritledsoftware/t3flare/blob/docs-archive-1/docs/steps/in-app-updates-plan.md) (D1–D23). Facts:
[`docs/research/github-actions-dispatch-and-do-deploy.md`](../research/github-actions-dispatch-and-do-deploy.md). Refines
[ADR-0017](0017-upstream-is-tracked-by-nightly-tag-with-an-automated-bump.md) (the bump can land),
[ADR-0023](0023-the-cloud-environment-tells-clients-only-what-it-does.md) (a third classification),
[ADR-0024](0024-host-bound-features-are-refused.md) (provider update is no longer refused on prod) and
[ADR-0013](0013-github-access-through-a-github-app-with-per-repo-tokens.md) (a fourth permission list). Refined by
[ADR-0041](0041-a-deployment-follows-one-t3-track-set-as-a-deployment-setting.md): the server Update's target is an
exact release on the Deployment's t3 track, stable or nightly, where this record says "an exact nightly".

The owner's stock clients run t3's nightly track; the Cloud Environment is pinned. Until now the clients said the cloud
was out of date even when it was not (our build never stamped t3's version: the manifest said `0.1.10`), offered only a
manual update, and the provider cards' update button was refused. Now the stock buttons work, and they do it by asking
CI, never by updating the Environment in place:

1. **The Server version is stamped.** The build reads `git -C t3code describe --tags --exact-match HEAD` and serves
   t3's server manifest with that version (`apps/environment/build.ts`, `serverVersion.ts`), so every reader of
   `packageJson.version` reports the pin; the web client gets it as `APP_VERSION`. Prod deploys only an exact tag.
2. **An Update** is a bump and land requested from a stock client's button, of either kind:
   - the **server Update** (`serverSelfUpdate: "respawn"`, advertised by t3flare, prod only): our `ServerSelfUpdate`
     (`apps/environment/src/updates/selfUpdate.ts`, a Layer in place of t3's) checks the target (an exact nightly,
     strictly newer, no track switch, no staging) and dispatches `bump.yml` with `tag`, `land`, `gate: update` and
     `update_id`;
   - a **CLI update** (the pi CLI, Codex, Claude Code; prod only): the drivers' maintenance capabilities carry a real
     `update`, the command `t3flare-cli-update <cli>`, which t3's `ProviderMaintenanceRunner` runs through the process
     router; the router dispatches `cli-bump.yml` and blocks while it follows the run.
     Pi Durable has no update; it is ours. OpenCode stays manual (its 2.x line is not on npm).
3. **Two gates.** The **Full gate** is the nightly bump's whole suite. The **Update gate** (`bump.ts --gate update`,
   about 5 minutes) keeps relock, the lock check, `pnpm run check`, the `bump` stage deploy and the acceptance test's
   core with one Durable agent turn; a CLI bump's gate is the check, the stage deploy with the new image, and the core
   plus that CLI's sub-test.
4. **Trust: upstream code never holds a writing token, or writes anything a trusted job reads back.** Only the job that
   runs the bump (`bump.yml`'s and `cli-bump.yml`'s `bump`) runs upstream and dependency code, and its token reads
   contents and nothing else. It saves no dependency cache: `setup-vp` (`cache: true`) saves the pnpm store in its post
   step under `vite-plus-<os>-<arch>-pnpm-<hash of the lock>` whenever the job passed and missed that key, with restore
   keys down to `vite-plus-<os>-<arch>-`, and `deploy-prod.yml` restores that cache with prod's secrets in the job; the
   bump jobs therefore set the setup action's `cache: "false"` (review B4). `deploy-prod.yml` itself builds only main's
   code: a `checked_sha` that is not main's tip is refused on every stage, and only a prod deploy uses the store cache
   (a `bump` stage deploy neither restores nor saves it), so no job writes a main-scoped cache from code that is not on
   main (review cycle 3). It hands its one commit to the next job as
   an artifact: a git bundle and its report. The trusted jobs (`plan`, `publish`, `verify-issue`, `land.yml`) run on
   fresh runners with plain Node and main's own scripts (`scripts/updates-ci.ts`, `scripts/land-check.ts`), install
   nothing but `yaml` at main's locked version for a t3 bump, and read the report as untrusted input: every field
   against a strict pattern, a t3 report's tag equal to the requested one, and its gate equal to the gate the run was
   asked for, which is the one recorded (review A8). The check runs in a step with no token in its environment (review
   A9); only after it passes does the next step push the commit as `bump/*`, mark it proven, or open its pull request.
5. **What the land check proves** (`land-check.ts`), with the pin taken from the caller's inputs, never the report:
   - the shape: one commit on `origin/main`, only its kind's files (a t3 bump: `t3code`, `package.json`,
     `pnpm-workspace.yaml`, `pnpm-lock.yaml`, `mise.toml`; a CLI bump: the image's pinned files and `clis.ts`), and a
     t3 gitlink equal to the requested tag's commit on t3code's origin. Every other file, the check's own scripts
     included, is therefore main's own;
   - a CLI bump's content: only that CLI's Dockerfile ARG defaults, its `clis.ts` fields and its own package.json
     dependency moved, with values of their shape; then the pin is made again from main's files (the release tarballs
     downloaded and hashed, the npm lock resolved with `--package-lock-only --ignore-scripts`, which runs no package
     code) and the proposal must equal it byte for byte;
   - a t3 bump's content: `package.json` moves only `packageManager` and `engines.node`; in a worktree of the candidate
     with t3code at the tag (data: none of it runs), `gen-workspace.ts --check` regenerates `pnpm-workspace.yaml`,
     those two fields and `mise.toml` from t3code and requires them equal, and `verify-lock.ts` holds the lock's t3
     closures to t3's own lock (with its one `effect` and the patches);
   - a t3 bump's lock against main's (`t3LockRefusal`, review B2): its header is t3's (settings, used catalog entries)
     and the workspace's (overrides with `catalog:` resolved, patches with their files' hashes), pnpm's own document is
     t3's, and outside what t3 moved it is main's. What t3 moved, derived from the t3 side only: its own importers' graph,
     the names its catalog, overrides and patches changed, and the names whose versions changed inside its graph.
     t3flare's importers keep main's entries (and their other fields) except a peer suffix, or a dependency of a moved
     name now at a version of the same package that t3's graph or main's or t3's lock already holds (a `catalog:`
     specifier may follow the catalog). Nothing such an entry reaches is taken on trust (review cycle 3): every snapshot
     outside t3's graph is main's, or a variant of a snapshot of the same package and version in main's or t3's lock
     that differs only in a peer suffix, or in a moved dependency still naming the same package; every package outside
     it is main's or t3's exactly. Inside it, every package entry is one main's
     or t3's lock holds exactly, or a plain registry entry (`resolution: {integrity}` alone) whose integrity the npm
     registry confirms for that name@version. The lock is not regenerated here: `pnpm install` resolves against the
     live registry and is not reproducible later (the fast path lands hours after the proof). For the bump job's lock
     to meet this, relock keeps t3flare's own resolutions (ADR-0030's refinement).
6. **Proof** (`t3flare/proven`). The trusted publish job sets a commit status on the proven commit naming its gate
   (`gate=update` or `gate=full`), with this run as its target. A proof counts (`updates-ci.ts` `provenGateOf`) only
   when GitHub Actions set it as a success and its target is a run of this repository's `bump.yml` or `cli-bump.yml`, on
   `main`, from a schedule or a dispatch (checked through the API). Container tokens hold no `statuses`, and a pushed
   workflow's own runs are not on `main`. An Update lands a branch only with either gate's proof; the hourly bump treats
   a branch with the Update gate's proof alone as not yet proposed, and puts it through the Full gate.
   **Residual** (review B1): GitHub does not bind a status to the run that set it, and `target_url` is free text. A
   Workspace opted in to changing CI (`CONTAINER_WORKFLOWS_PERMISSIONS`) can push a workflow on a branch of this
   repository whose run sets `t3flare/proven` as GitHub Actions on a commit of its choosing, naming a genuine run of
   `bump.yml` on main. Nothing a workflow can read tells the two apart. What bounds it: the land check runs on every
   land regardless of the proof, so such a commit is still only the exact pin (a CLI pin made again byte for byte; a t3
   bump whose workspace, manifest and lock outside t3's graph are main's or t3's), merely one that skipped the gate's
   tests on the `bump` stage. The proof is the record that the gate ran, not the guard on what lands. And such a
   Workspace is already owner-equivalent: a workflow it pushes can name the `bump` environment and read its secrets (the
   Cloudflare token, the GitHub App's key), so opting a Workspace in to changing CI is trusting it with them.
7. **Land** (`land.yml`, reusable by both kinds) lands exactly the commit `plan` (an Update's fast path) or `publish`
   proved: it refuses unless the pin's branch still points at that commit and the commit's proof counts (review B1),
   then runs the land check (job `check`, no environment), fast-forwards `main` with the deploy key
   `T3FLARE_LAND_DEPLOY_KEY` (job `land`, which runs only main's code), and follows the `deploy-prod.yml` push run that
   push starts: its conclusion is the Update's. The key is the one secret of the `land` environment (none of prod's:
   the job can't reach prod's Cloudflare token or the App key, and deploy-prod's install never shares an environment
   with the key), whose branch policy admits `main` alone, so no branch, by-hand dispatch from another ref or opted-in Workspace's workflow reaches it.
   Ruleset `main` requires pull requests: deploy keys and admins skip it always; the Deployment's GitHub Apps only when
   merging a pull request (set before this, for their PR merges). GitHub Actions can't be a bypass actor on a personal
   account's repo, and the t3flare App also mints agents' Container tokens, so it gets no direct-push skip. The key can
   push any ref, workflow files included, and the skip covers the ruleset's other rules (force push, deletion): the
   push is a plain fast-forward, git's own refusal is its guard, and the land check's file allowlist is what keeps
   workflows out of a landed commit. The repo holds no other deploy key; adding one is trusting it with `main`. The
   ruleset needs no approval, so a Container token on this repo (contents and pull requests write) could likely open and
   merge its own pull request; that predates this and is SPI-1262's. It is
   idempotent: when main already holds the pin (or a newer one), it pushes nothing and dispatches `deploy-prod.yml`
   with `checked_sha` for main's tip (as it does when no push run is listed within 3 minutes), so a press
   after a land whose deploy failed recovers, with or without its branch. The server Update's plan lands (deploy-only) a
   tag main already pins, and refuses one older than main's pin with the reason ("prod is moving to Y, newer than X",
   D6, review A11); a CLI update sends the version prod runs, and a run that finds main's pin newest but prod older
   deploys main. Then it deletes the landed `bump/*` branches (named and parsed in one place, `pins.ts`) and
   dispatches the **verify run**: the Full gate on main, which opens an issue when it does not pass for any reason. No
   automatic revert: migrations only go forward; recovery is Safe mode and a revert by the owner. A **dry run**
   (`dry_run`) of either workflow plans, bumps and runs the publish job's land check, and pushes, marks, proposes,
   lands, deploys and deletes nothing (review B3); `land.yml`'s own dry run, by hand, runs its binding to the proof and
   its land check, and then nothing: no push, no deploy, no branch deleted (review cycle 3).
8. **Pre-proving.** The nightly bump runs hourly, exits before setup when the newest nightly is pinned or proposed, and
   proposes a new one through the Full gate as a pull request (scheduled runs never land; a newer proposal closes the
   older ones). An Update to a tag already proven on top of main skips the bump and only lands.
9. **Queueing.** `bump.yml` and `cli-bump.yml` share the concurrency group `bump` with `queue: max`: runs wait in order,
   none is cancelled for a newer one. Every run checks out the tip of `main` when it starts.
10. **State and outcome.** The Environment DO keeps one record per target (`t3`, one per CLI) in its storage, and finds
    the run by its `run-name` (`Update <id>`, `CLI update <id>`). The same target pressed again joins the run in flight;
    another is refused. A record has failed 110 minutes after the DO first saw its run out of the queue (a run waiting its
    turn in the `bump` group is not counted until then; 3 hours queued, or 15 minutes unlisted, has failed; the 3 hours
    are superseded by SPI-1366's refinement below). A fiber in t3's runtime follows the run while the
    DO is awake (no alarm), and settles lazily at boot and at the next press. Success is the new build booting:
    `prepareTrial` of our `ServiceLauncherClient` reports the update committed when the stored target is the stamped
    version. Failure is `ready` published again with its original `at` and a failed `updateOutcome` naming the failed
    step and the run's URL. Pressing again is the retry.
11. **Credential.** The existing GitHub App, with `actions: write` added to what it asks for, and a fourth permission
    list, `UPDATE_DISPATCH_GITHUB_PERMISSIONS` (`actions: write`, `metadata: read`), minted by the DO for
    `ian-pascoe/t3flare` per dispatch and per poll, then dropped. It never reaches a Container. The update target is set
    on prod only (`T3FLARE_UPDATE_REPO`): a press on any other stage would land on main, which deploys prod.
12. **Authorization** is t3's: `environment:maintain` for the server Update, `providers:manage` for a CLI update. There is
    no MCP tool and no Settings-server door, so Peer links and Durable agents cannot start either. Other t3 paths spawn
    commands a client sets (a custom text generator, setup scripts, the editor), so the process router answers
    `t3flare-cli-update <cli>` only with this isolate's token in the spawn's environment, which only the update
    capability carries and no client sees.

## Considered Options

- **Deploy prod from the bump job.** Rejected: prod's secrets would sit in a job that ran upstream code.
- **Run alchemy inside a DO or a Container.** Rejected: the deploy's credentials and toolchain belong to CI.
- **`boot-service` instead of `respawn`.** Rejected: the client then waits on an accepting `ready` baseline, and an idle
  reset during the update reads as its failure.
- **Override only the descriptor's `serverVersion`.** Rejected: about 20 other readers of the manifest stay wrong.
- **`return_run_details` on the dispatch.** Rejected: the REST reference does not document the request parameter.

## Consequences

- An Update takes about 5 minutes of gate plus the land and prod deploy; a CLI update about 14–18 minutes. Running
  turns are not warned or refused: the restart costs a re-prompt (ADR-0004). A running Container keeps its old CLI until
  it restarts.
- A t3 bump that raises a CLI's minimum fails `check` with "bump the CLI in clis.ts": press that CLI's update first.
- The deploy key `land.yml: fast-forward main (ADR-0037)` (write access), its private half as the `land` environment's
  secret `T3FLARE_LAND_DEPLOY_KEY` (environment `land`: branch policy `main`), and the `DeployKey` bypass on ruleset `main` were set by hand (2026-11-17). Rotate by
  replacing both halves.
- The owner accepts the App's new `actions: write` on its installation, which must include `ian-pascoe/t3flare`, and
  deletes the Actions caches the bump jobs saved before this (`gh cache delete --all`): until now they saved the pnpm
  store under the key deploy-prod restores.
- What leans on t3 internals is in `docs/upstream-fragility.md` (U7, U87–U90, U92).
- **Couplings to GitHub, not t3** (kept here, as the fragility register is about following t3):
  - `queue: max` on `concurrency` (documented; actionlint does not know the key yet);
  - `run-name` from inputs, read back as a run's `display_title` by the DO (`updates/actions.ts`) and by `land.yml`
    (`gh run list … displayTitle`), and `run_started_at` for a record's window;
  - a deploy-key push starts `deploy-prod.yml`'s push run, which `land.yml` finds by commit (`gh run list --commit`);
    deploy keys may skip a ruleset, GitHub Actions may not on a personal account's repo;
  - commit statuses and their `creator`, for the proof;
  - the hourly plan reads t3's tags with `git ls-remote` against `pins.ts`'s tag pattern.
    A change in any of these shows in the trial runs (plan D16) and in an Update that fails to start or report: one whose
    run the DO never finds fails after 15 minutes.

## Refinement (ADR-0038 and ADR-0039, 2026-11-19): the Deployment repository, and the required check

- **§11's repository is the Deployment repository.** The DO mints the dispatch token for the update target,
  `T3FLARE_UPDATE_REPO`, now a Deployment setting with no default
  ([ADR-0038](0038-a-deployment-is-configured-outside-the-source-tree.md)); `ian-pascoe/t3flare` was the Maintainer's
  value. The repository has since moved to the organisation `spiritledsoftware`, as the Canonical repository, which is
  also the Maintainer's Deployment repository. The target is still set on `prod` only, and the Consequences' App
  installation must include the Deployment repository.
- **§7's ruleset gains the required check.** Ruleset `main` now also requires the status check `check` from `ci.yml`,
  and allows squash merges only ([ADR-0039](0039-outside-changes-are-checked-without-secrets-and-a-maintainers-merge-is-the-deploy.md)).
  The deploy key and admins skip the whole ruleset, the check included, so `land.yml`'s push is unchanged; the two Apps'
  pull-request bypass covers their merges.
- **§7's premise was the personal account.** "GitHub Actions can't be a bypass actor on a personal account's repo" (and
  the same line under Consequences) was written when the repository was a personal account's; it is now an
  organisation's. The deploy-key design stays: its push starts `deploy-prod.yml`, which a push with the workflow's own
  token would not, and the key lives in the `land` environment, apart from `prod`'s secrets.

## Refinement (SPI-1011, 2026-11-20): an Update whose upstream fingerprint changed does not land by itself

Some of our files restate or emulate t3 code that typecheck cannot watch (`composition.ts` restates `server.ts`, the
stale reads match t3's git argv, and the rest in [fragility T2](../upstream-fragility.md#gaps-in-detection)). The
upstream fingerprint (GLOSSARY) ties each to a hash of t3's region, or a literal t3 must still contain, and records each
watched file's git blob id (`apps/environment/test/fixtures/upstream-fingerprint.json`). `pnpm run check` fails on a
change to any of them until that file of ours is reviewed and the fixture updated
(`node apps/environment/scripts/upstream-fingerprint.ts --update`). A bump commit may touch only its pin files, so it
can never carry that update, and the watched files change on most nightlies.

- **The bump still runs and proves the pin.** `scripts/bump.ts` runs `pnpm run check` with the fingerprint test in
  report-only mode, then records what changed (`upstreamFingerprint` in the report, the pin's commit message and the
  bump pull request's body, as `unclassifiedCapabilities` is carried): each changed region or missing literal with our
  file to review, and each watched file whose bytes moved outside the watched regions. The bump is pushed, marked proven
  and proposed as before.
- **It does not land by itself.** `scripts/land-check.ts` refuses a t3 candidate in which any t3 file the fingerprint
  watches is not the blob it was reviewed at (`git rev-parse HEAD:<file>` in the candidate's t3code). Blob ids need no
  parser on the trusted runner; they are coarser than the regions, so a change outside the watched regions holds the pin
  too, and the check and the bump's report say so. The publish job's check (`--propose`) only prints the result, so the
  pull request is still opened. An in-app Update of such a pin fails at `land.yml`'s check; the hourly bump proposes it
  through the Full gate as a pull request.
- **A person lands it from a branch of their own.** The trusted planner is unchanged, and it force-pushes `bump/<tag>`
  (an hourly run, an Update press), which would drop a commit pushed there. So the person cuts their own branch from
  it (`git switch -c <name> origin/bump/<tag>`, then `git submodule update --init t3code`), reviews the files the pull request names, runs `--update`, commits,
  opens a pull request from that branch and merges it through the required `check`. The bump's own pull request is then
  superseded and can be closed.

## Refinement (SPI-1366, 2026-11-23): a queued run waits as long as GitHub queues it

Supersedes the 3-hour ceiling on a run waiting its turn (step 10). A queued run stays in flight until it starts, or
until GitHub's own queue limit or the Owner's cancel ends it, whose end is then the outcome: the queue's length is the
Owner's own CI. The cancel is done on GitHub (the run's page, or `gh run cancel`); t3flare has no cancel of its own. Meanwhile the same target pressed again joins it, and another is refused, as before. A dispatch GitHub
never lists still fails after 15 minutes, and `findRun` reads GitHub's largest page of runs (100).

## Refinement (#324, 2026-12-07): bump workflows drop live `bump`-stage deploys, acceptance tests, and post-land verify runs

Supersedes [ADR-0017](0017-upstream-is-tracked-by-nightly-tag-with-an-automated-bump.md)'s live `bump`-stage deploy and
acceptance retry, §3's two-gate live `bump`-stage acceptance runs, and §7's post-land verify run:

- **CLI bumps (`cli-bump.yml`, `scripts/cli-bump.ts`)** resolve the newest version, verify its tarball/npm hashes and
  `t3code` compatibility manifest (`cli-compatibility.ts`), and run `test/cliManifest.test.ts` — with no live `bump`
  stage deploy, no live CLI acceptance test, and no `bump` environment secrets. `deploy-prod.yml` still runs full
  `pnpm run check` and its read-only smoke check after `land.yml` fast-forwards `main`.
- **t3 bumps (`bump.yml`, `scripts/bump.ts`)** move `t3code` forward, relock and verify the lock, run `pnpm run check`,
  and record unclassified capabilities and the upstream fingerprint — with no `test:docker`, no live `bump`-stage deploy
  or acceptance test, no stock npm `peer-laptop` run, and no `bump` environment secrets. The `gate` workflow input stays
  for backward compatibility with deployed Environment DOs; both `update` and `full` run the same check, while hourly
  runs (`gate=full`) still propose a PR if a fingerprint-held Update only pushed `gate=update`.
- **Land (`land.yml`)** no longer dispatches a post-land verify run (and `bump.yml`'s `verify-issue` job is removed).
  The trusted `publish` / `land-check.ts` verification boundary (§4–§7) is unchanged.

## Refinement (2026-12-08): `t3LockRefusal` accepts pnpm 12.26+ lockfile shapes without widening the B2 trust boundary

Refines §5's `t3LockRefusal` rules for `pnpm@12.26.0` (which `t3code` `v0.1.15` adopted alongside `vite-plus@1.9.0`):

- **Workspace-derived importer specifiers and override-rewritten `peerDependencies`:** when a moved workspace override or
  catalog entry applies to a t3flare importer (such as `oxlint`, `tsrs`, or `vitest` following `vite-plus`), pnpm 12
  records the resolved override/catalog version as the importer's `specifier` and rewrites matching `peerDependencies`
  entries on existing non-t3 `packages` entries (e.g. `@cloudflare/vitest-plugin`'s `vitest` peer). `t3LockRefusal`
  accepts those exact workspace-derived strings for moved names only; omitted/non-string specifiers and any other field
  change remain refused.
- **Optional-peer pruning and relocation on snapshots:** pnpm 12.26+ omits optional peers no workspace importer provides
  and places resolved optional peers in `optionalDependencies` rather than `dependencies`. `t3LockRefusal` allows
  pruning or relocating an edge between `dependencies` and `optionalDependencies` only when `pkgKey`'s
  `peerDependenciesMeta` marks it optional, and refuses any key present in both maps.
- **New `t3` package versions instantiated in t3flare's graph:** solely for a `pkgKey` absent from main's `snapshots`
  (whose variants come only from `t3.main.snapshots`, such as a newly bumped `vite-plus-core` or `vitest`),
  `t3LockRefusal` allows `optional: true` (when reached only via optional edges) and declared `peerDependencies`
  resolved to an already-known version of the same package (e.g. t3flare's `typescript@5.9.3` instead of t3's
  `6.0.3`). Existing `base` snapshots keep their original `optional` flag and cannot switch unmoved peers.

## Refinement (#388, 2026-12-24): Worker Cron Trigger + Git Protocol v2 `ls-refs` replaces `bump.yml`'s hourly schedule

Refines §8 (Pre-proving): instead of waking a GitHub Actions runner every hour via `bump.yml`'s `on: schedule`, the
deployed `Environment` Worker runs an hourly Cloudflare Cron Trigger (`17 * * * *`, attached in `alchemy.run.ts` only
when `T3FLARE_UPDATE_REPO` is set, so throwaway and laptop stages run no cron):

- **Tag polling (`apps/environment/src/updates/tagPoll.ts`):** `worker.ts`'s `scheduled()` handler reads the stamped
  `__T3FLARE_BUILD__` (`serverVersion`, `t3Track`, `commit`) and `T3FLARE_UPDATE_REPO`, then queries
  `https://github.com/pingdotgg/t3code.git/git-upload-pack` with Git Protocol v2 `ls-refs` (`peel`,
  `ref-prefix refs/tags/v` — ~119 KB vs 3.85 MB for `/info/refs`, zero GitHub API rate limit). Whenever
  `T3FLARE_UPDATE_REPO` is unset or `newestOnTrack <= serverVersion`, the Worker short-circuits with zero
  `EnvironmentDO` wakeups.
- **DO dedup and `poll` dispatch:** only when `newestOnTrack > serverVersion` does the Worker invoke
  `EnvironmentDO.pollBump(tag, buildCommit)`, which checks and updates a DO KV dedup record keyed by
  `(tag, buildCommit)` (capped at 2 attempts, matching `DETERMINISTIC_FAILURES_TO_STOP`) and dispatches `bump.yml` via
  `workflow_dispatch` with `{ poll: "true", land: "false", gate: "full" }` using existing
  `UPDATE_DISPATCH_GITHUB_PERMISSIONS` (no new GitHub App permissions, and without booting t3's runtime).
- **`bump.yml` `poll` mode:** `bump.yml` drops `on: schedule` and adds a `poll` boolean `workflow_dispatch` input
  (default `false`), keeping `run-name` as `"t3 bump"` when `update_id` is empty. `planT3` enforces the pre-proving
  guards (`atOrAbove`, `branch.gate === "full"`, `DETERMINISTIC_FAILURES_TO_STOP`) on `poll: true` runs while keeping
  manual `workflow_dispatch` (`poll: false`) unchanged, and `recentBumpReports` queries `event=workflow_dispatch`
  filtered to runs titled `"t3 bump"` (excluding `"Update <id>"`).

## Refinement (#389, 2026-12-24): fail-closed `deploy-prod.yml` fast-path for proven t3 bumps and unchanged assets

Refines §4 and the #324 refinement to avoid redundant `pnpm run check` and `prepare:web` runs on `prod` deploys without
weakening the trust boundary:

- **Fail-closed `pnpm run check` skip (`scripts/updates-ci.ts deploy-fast-path`, `apps/environment/scripts/lib/deployFastPath.ts`):**
  `deploy-prod.yml` adds read-only `statuses: read` and `actions: read` permissions and runs the verifier before
  `pnpm run check` with zero `prod` secrets in its environment. It skips `pnpm run check` only when `STAGE == 'prod'` on
  `refs/heads/main` at `origin/main` and `HEAD` satisfies one of two API-verified proofs:
  1. `HEAD` carries a verified `t3flare/proven` commit status set by GitHub Actions pointing to a
     `.github/workflows/bump.yml` run on `main` (completed with `success`, or `in_progress` while `land.yml` watches
     `deploy-prod.yml` with both `bump` and `publish` jobs completed with `success`). **`.github/workflows/cli-bump.yml`
     is explicitly refused** because #324's CLI bump runs only `cliManifest.test.ts`, not full `pnpm run check`.
  2. `HEAD` already has a completed, successful `.github/workflows/deploy-prod.yml` run on `main` (covering ADR-0053
     Settings-page `deploy_id` deploys and retries on an unchanged commit).
     Any API error, missing proof, `cli-bump.yml` proof, squash-merged PR without a prior passing `deploy-prod.yml`,
     non-`main` ref, or `bump` stage fails closed (`skip_check=false`, running full `pnpm run check`).
- **`prod`-only `dist/web` Actions cache (§4):** `deploy-prod.yml` restores and saves `apps/environment/dist/web` only
  when `(inputs.stage || 'prod') == 'prod'` (never on `bump` or untrusted workflows), with an exact key (no
  `restore-keys`) over runner OS/arch, the pinned `t3code` commit SHA, stamped `SERVER_VERSION`, and hashes of all
  `prepare:web` inputs (`pnpm-lock.yaml`, `pnpm-workspace.yaml`, `package.json`, `apps/environment/package.json`,
  `patches/deps/**`). On a cache hit with `dist/web/index.html` present, `deploy-prod.yml` omits `--web` so `stage.ts`
  skips `prepare:web` and Alchemy uploads zero static assets.

## Refinement (#387, 2026-12-24): CLI updates move off `cli-bump.yml` dispatch onto the in-place Base snapshot Builder

Refines §2 and §10 per [ADR-0054](0054-cli-updates-run-in-place-via-the-base-snapshot-builder.md):

- **Automatic `cli-bump.yml` dispatch is retired.** Pressing Update on any of the five CLI agents (`codex`, `opencode`,
  `antigravity`, `pi`, `claude`) now runs in place via the **Base snapshot** **Builder** (`inPlaceCliUpdate.ts`) on
  every Stage with a Builder (independent of `T3FLARE_UPDATE_REPO`), with zero GitHub Actions runs and zero
  `EnvironmentDO` restarts. Stages without a Builder refuse CLI updates cleanly without dispatching CI.
- **Server Updates stay on CI; manual CLI bumps stay intact.** `bump.yml` / `land.yml` / `deploy-prod.yml` remain the
  Update path for `t3code` server Updates (`UpdateKey = "t3"` in `records.ts`), and `.github/workflows/cli-bump.yml` +
  `scripts/cli-bump.ts` remain available for manual periodic **CLI bumps** that advance the Workspace image floor in
  git.

## Refinement (2026-12-24): fail-closed Proof 3 in `deploy-prod.yml` for up-to-date merged PRs

Extends the #389 `deploy-prod.yml` check-skip verifier (`apps/environment/scripts/lib/deployFastPath.ts`,
`scripts/updates-ci.ts`) with a third fail-closed proof so up-to-date merged pull requests (including human-merged
`stable` **t3 bumps** and ordinary feature PRs) do not re-run `pnpm run check` on `main` when `ci.yml` already checked
the exact same tree:

- **Read-only permission & `ci.yml` base scope:** `deploy-prod.yml` adds read-only `pull-requests: read` (the
  `Check fast-path eligibility` step still receives zero `prod` secrets), and `.github/workflows/ci.yml` scopes
  `on: pull_request:` to `branches: [main]` so a PR targeting a non-`main` branch with weakened check scripts can never
  produce a qualifying `ci.yml` run.
- **Check-definition & root manifest guard (`CI_CHECK_DEFINITION_PATHS`, `CI_CHECK_DEFINITION_PREFIXES`):**
  `scripts/updates-ci.ts` reads `HEAD^1..HEAD` with `git diff --no-renames --name-only -z` so rename detection cannot
  hide a modified or deleted check file. Proof 3 fails closed if the diff is unavailable, if `HEAD` is a multi-parent
  merge commit, or if any changed path touches `.github/workflows/ci.yml`, `.github/actions/**`, `scripts/check.ts`,
  `scripts/lib/**`, `vite.config.ts`, `scripts/worktree-setup.ts`, `scripts/workspace-guard.ts`,
  `scripts/gen-workspace.ts`, `scripts/verify-lock.ts`, `scripts/lock.ts`, `scripts/lockGraph.ts`, or
  `apps/environment/build.ts`. When root `package.json` changes, Proof 3 enforces `t3ManifestRefusal` so only
  `packageManager` and `engines.node` may change (preserving human-merged `t3 bump` PRs while blocking `scripts` or
  dependency edits).
- **Unambiguous PR, ancestry, cryptographic tree match & latest `ci.yml` `check` job:** Proof 3 fails closed on
  pagination saturation (`per_page=100`) or when more than one PR shares `merge_commit_sha === HEAD`. It requires a
  unique closed, merged, same-repo PR targeting `main` with `pr.base.sha === HEAD^1` (refusing forks and deleted
  forks), verifies via `/git/commits/{pr.head.sha}` that `commit.sha === pr.head.sha` and `commit.tree.sha === HEAD^{tree}`
  (committing to every file and the `t3code` submodule gitlink), verifies via `/compare/{pr.base.sha}...{pr.head.sha}`
  that `behind_by === 0` (`status` in `ahead`/`identical`) so `ci.yml`'s merge commit matches `HEAD^{tree}`, and
  evaluates only the latest completed same-repo `.github/workflows/ci.yml` `pull_request` run on `pr.head.ref` (failing
  closed if a newer completed run did not succeed, or if its `check` job did not complete with `success`). Any missing
  field or GitHub API error fails closed (`skip_check=false`).
