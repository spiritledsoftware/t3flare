# t3flare

## Rules

- In a new git worktree of this repository, initialize the `t3code` submodule first when `t3code/` is uninitialized (`git submodule update --init t3code`), then run `node scripts/worktree-setup.ts`, then `pnpm install --frozen-lockfile` at the root, before any other command: an uninitialized or broken `t3code/.git` causes `git switch`, `git status`, `git add`, and `pnpm` patch resolution to fail; until the install completes, `pnpm run` and `pnpm exec` fail.
- Verify a change locally with targeted checks only, never `pnpm run check`: CI's required `check` runs the full suite. The commands are in [CONTRIBUTING.md's Checks](CONTRIBUTING.md#checks). A failed `check` names the failing task in its last lines; exit 137 means stopped, and `[t3, not failing]` lines are t3's own.
- Tests follow **when in doubt, throw it out**: write a test only when it proves a security or isolation boundary, a non-trivial algorithm, parser or protocol, a concurrency or data-loss invariant, or a real platform or upstream seam. Skip constant and default mirrors, trivial wrappers or predicates, HTML/copy scraping, and mock-verifies-mock glue; keep one sharp test per invariant rather than repetitive matrices.
- Test deploys go to a throwaway Stage of your own Deployment, from `apps/environment/scripts/stage.ts`, which needs Docker running. `prod` belongs to its Deployment repository's CI.
- Render the Settings page locally with `node apps/environment/scripts/panel-preview.ts serve`, which answers its API from in-memory fixture state: the live page sits behind Access.
- Credential files stay unread and unprinted: `~/.config/t3flare/dev.env`, `~/.alchemy/**`, `apps/environment/.alchemy/stages/*`, the gh config.
- A Deployment's values (emails, domains, account and zone ids, repository names) stay out of the source: they are Deployment settings ([ADR-0038](docs/adr/0038-a-deployment-is-configured-outside-the-source-tree.md)).
- Settings follow local parity ([ADR-0049](docs/adr/0049-settings-follow-local-parity-and-guardrails-are-opt-in.md)): out of the box t3flare behaves like stock t3 and agents on the Owner's machine, so a limit with a local equivalent defaults to the local behaviour, usually none.
- A cloud-only cost or safety guardrail is off until the Owner turns it on; the Terminal holds, the setup time limits and Park after are on by default (Park after keeps a CLI agent's card up while its Container stops, so the agent meets no limit).
- A value is a setting only where the Owner would choose it: cost, size, what agents may do, setup, retention. Each setting's disclosure is visible, contextual or Advanced. A value that only guards t3flare's own machinery is a named, generous constant, with a comment saying what it guards.
- Every limit names itself and its value when hit; a contextual or Advanced setting's message also says where to change it. A limit Cloudflare forces stays, names itself, and gets a follow-up to engineer it away.
- Limit values are the Owner's to approve: use the values a ticket names, and never invent or change one silently.
- The Owner is trusted with their own settings: give the capability and state its consequence once. Validation keeps t3flare working; it never protects the Owner from a choice they made.
- Never run pnpm or `vp` with a working directory inside `t3code/`: they install it as its own workspace and repoint t3's packages. Run t3 package scripts from the repo root (`pnpm --filter <name> run <script>`). `check` and `stage.ts deploy` fail on such a nested install; fix it with `rm -rf t3code/node_modules`, then `pnpm install --frozen-lockfile` at the root.
- The workspace and the lock are generated from t3code's: change them with `node scripts/relock.ts`, never by hand ([ADR-0030](docs/adr/0030-pnpm-installs-node-runs-scripts-and-vite-plus-runs-the-checks.md)). Relock keeps t3flare's own resolutions; `node scripts/relock.ts --refresh` is the one way to re-resolve them.
- oxlint's type-aware backend is tsrs's `tsrs-lint`, which oxlint finds by itself. An `OXLINT_TSGOLINT_PATH` in your environment overrides it, so unset a stale one ([ADR-0030](docs/adr/0030-pnpm-installs-node-runs-scripts-and-vite-plus-runs-the-checks.md)).
- The `t3code` submodule tree stays as pinned. Change t3code behaviour by Layer, then Shadow, then Patch ([ADR-0001](docs/adr/0001-t3code-is-a-pinned-submodule-changed-by-layer-then-shadow-then-patch.md)).
- A failed t3 bump, or a change to code that leans on t3's internals: read [`docs/upstream-fragility.md`](docs/upstream-fragility.md) first.

## Maintainer

These apply only with the Maintainer's access: write access to the Canonical repository, `spiritledsoftware/t3flare`.

- A pull request squash-merged into the Canonical repository's `main` deploys the Maintainer's `prod` through `.github/workflows/deploy-prod.yml` ([ADR-0039](docs/adr/0039-outside-changes-are-checked-without-secrets-and-a-maintainers-merge-is-the-deploy.md)).
- A server in-app Update lands by itself: `land.yml` fast-forwards `main` with a deploy key, whose push starts `deploy-prod.yml` ([ADR-0037](docs/adr/0037-stock-clients-update-buttons-land-a-bump-the-do-dispatches-ci-which-proves-and-fast-forwards-main.md)); CLI agent Updates run in place through the Base Builder ([ADR-0054](docs/adr/0054-cli-updates-run-in-place-via-the-base-snapshot-builder.md)). Never dispatch `bump.yml` with `land`, `cli-bump.yml` without `dry_run`, or `land.yml` without `dry_run` by hand: each deploys prod.

## Agent skills

### Issue tracker

GitHub Issues on `spiritledsoftware/t3flare` through `gh`. See `docs/agents/issue-tracker.md`.

### Triage labels

Default vocabulary: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: root `GLOSSARY.md` + `docs/adr/`. See `docs/agents/domain.md`.
