# Domain Docs

How the engineering skills should consume this repo's domain documentation when exploring the codebase. This repo is **single-context**.

## Before exploring, read these

- **`GLOSSARY.md`** at the repo root.
- **`docs/adr/`**: read ADRs that touch the area you're about to work in.

If any of these files don't exist, **proceed silently**. Don't flag their absence; don't suggest creating them upfront. The `/domain-modeling` skill (reached via `/grill-with-docs` and `/improve-codebase-architecture`) creates them lazily when terms or decisions actually get resolved.

## File structure

```
/
├── GLOSSARY.md
├── docs/adr/
│   ├── 0001-<decision>.md
│   └── 0002-<decision>.md
├── apps/
├── packages/
├── infra/
└── scripts/
```

## Use the glossary's vocabulary

When your output names a domain concept (in an issue title, a refactor proposal, a hypothesis, a test name), use the term as defined in `GLOSSARY.md`. Don't drift to synonyms the glossary explicitly avoids.

If the concept you need isn't in the glossary yet, that's a signal: either you're inventing language the project doesn't use (reconsider) or there's a real gap (note it for `/domain-modeling`).

## Flag ADR conflicts

If your output contradicts an existing ADR, surface it explicitly rather than silently overriding:

> _Contradicts ADR-0007 (event-sourced orders), but worth reopening because…_

## ADR refinements

ADRs are append-only: a change to a decision is a dated `## Refinement (#<n>, <date>)` section appended at the end (older refinements cite retired Linear `SPI-<n>` ids). After `node scripts/worktree-setup.ts`, the `adr-append` merge driver (`.gitattributes`, `scripts/adr-merge.ts`) joins two branches' appends at one ADR's end by itself; any other change both sides made to an ADR still conflicts as usual. On a rebase the join is in landing order, `main`'s first; a `git merge main` into a branch puts the branch's first, and GitHub's squash-merge never runs the driver. A rebase runs the `scripts/adr-merge.ts` in the working tree at that moment, which the branch's earlier commits can change, so rebasing someone else's branch can run their script, as running its tests would.
