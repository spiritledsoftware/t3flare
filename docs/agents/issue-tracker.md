# Issue tracker

Issues and specs for this repo live in **GitHub Issues** on `spiritledsoftware/t3flare`, reached through `gh` with `--repo spiritledsoftware/t3flare`.

Without triage/write access on `spiritledsoftware/t3flare` (a contributor), labels, assignees, sub-issues, blocking links and closing are the Maintainer's: suggest a label or a close in a comment instead.

## Conventions

- **Create an issue**: `gh issue create --repo spiritledsoftware/t3flare --title "…" --body-file body.md [--label <name>]`. Give bug reports and feature requests the sections of the matching form in `.github/ISSUE_TEMPLATE/` (`bug.yml`, `feature.yml`). Questions go to Discussions, Q&A, and vulnerabilities to private reporting (`SECURITY.md`), never an issue.
- **Read an issue**: `gh issue view <n> --repo spiritledsoftware/t3flare --comments` (or `--json number,title,body,state,labels,assignees,comments`). Historical `SPI-####` ids cited in code, comments or ADRs are retired Linear ids from before the move to GitHub Issues: read the ADR or code around them, or search `gh issue list --repo spiritledsoftware/t3flare --state all --search "SPI-####"` to find a migrated open issue.
- **List issues**: `gh issue list --repo spiritledsoftware/t3flare [--label <name>] [--state open] [--limit 100]`.
- **Make an issue a sub-issue of a parent**: GitHub native sub-issues, via GraphQL with `GraphQL-Features: sub_issues` (node ids come from `gh issue view <n> --repo spiritledsoftware/t3flare --json id --jq .id`):
  ```sh
  gh api graphql -H "GraphQL-Features: sub_issues" \
    -f query='mutation($parent: ID!, $child: ID!) { addSubIssue(input: { issueId: $parent, subIssueId: $child }) { issue { number } subIssue { number } } }' \
    -f parent="<parent node id>" -f child="<child node id>"
  ```
- **Comment on an issue**: `gh issue comment <n> --repo spiritledsoftware/t3flare --body-file comment.md`.
- **Apply / remove labels**: `gh issue edit <n> --repo spiritledsoftware/t3flare --add-label <name>` / `--remove-label <name>`. Label names are in `docs/agents/triage-labels.md`.
- **Close**: comment first, then `gh issue close <n> --repo spiritledsoftware/t3flare [--reason completed|not_planned]`. For a duplicate, add the `duplicate` label and note `Duplicate of #<n>` in the comment before closing as `not_planned`.

## Pull requests

Code and PRs are on GitHub (`gh`, the `code-host` skill). Put `Fixes #<n>` in the PR body to close the issue when the PR merges.

**PRs as a request surface: no.** _(Set to `yes` if this repo treats external PRs as feature requests; `/triage` reads this flag.)_ When `yes`, read and act on external PRs with `gh` (`gh pr view <n> --comments`, `gh pr diff <n>`, `gh pr comment`, `gh pr edit --add-label`, `gh pr close`), and list them with `gh api --paginate 'repos/{owner}/{repo}/pulls?state=open' --jq '.[] | select(.author_association | IN("OWNER","MEMBER","COLLABORATOR") | not) | {number, title, author: .user.login, labels: [.labels[].name]}'`.

## When a skill says "publish to the issue tracker"

Create a GitHub issue on `spiritledsoftware/t3flare` as above.

## When a skill says "fetch the relevant ticket"

Read the GitHub issue as in **Read an issue** above.

## Wayfinding operations

Used by `/wayfinder`. The **map** is a single issue with native GitHub **sub-issues** as tickets.

- **Map**: an issue labelled `wayfinder:map`, holding the Notes / Decisions-so-far / Fog body.
- **Child ticket**: a sub-issue of the map (**Make an issue a sub-issue of a parent**), labelled `wayfinder:<type>` (`research` / `prototype` / `grilling` / `task`). Once claimed, it is assigned to the driving dev.
- **Blocking**: GitHub native issue dependencies (`addBlockedBy`), from the blocked child to its blocker (both node ids from `gh issue view <n> --json id --jq .id`):
  ```sh
  gh api graphql -H "GraphQL-Features: issue_dependencies" \
    -f query='mutation($child: ID!, $blocker: ID!) { addBlockedBy(input: { issueId: $child, blockingIssueId: $blocker }) { issue { number } blockingIssue { number } } }' \
    -f child="<child node id>" -f blocker="<blocker node id>"
  ```
  A ticket is unblocked when every blocker's state is `CLOSED`.
- **Frontier query**: one query lists every sub-issue with its state, labels, assignees and blockers:
  ```sh
  gh api graphql -H "GraphQL-Features: sub_issues,issue_dependencies" -F number=<map> -f query='
  query($number: Int!) {
    repository(owner: "spiritledsoftware", name: "t3flare") {
      issue(number: $number) {
        subIssues(first: 100) {
          nodes {
            number
            title
            state
            labels(first: 20) { nodes { name } }
            assignees(first: 10) { nodes { login } }
            blockedBy(first: 50) { nodes { number state } }
          }
        }
      }
    }
  }'
  ```
  Keep sub-issues whose `state` is `OPEN`, that have no assignees, and whose `blockedBy` nodes are all `CLOSED`; the first one wins.
- **Claim**, the session's first write: `gh issue edit <n> --repo spiritledsoftware/t3flare --add-assignee @me`.
- **Resolve**: comment the answer, close the sub-issue (`gh issue close <n> --repo spiritledsoftware/t3flare --reason completed`), then append a context pointer (gist + `#<n>`) to the map's Decisions-so-far. Read the map's body first (`gh issue view <map> --repo spiritledsoftware/t3flare --json body --jq .body`), since `gh issue edit --body-file` replaces it whole.
