# 3910. close-pr.mjs and milestone.mjs are orchestrator-owned wrappers

## Status

Accepted — 2026-12-09 ([issue 2698](https://github.com/mfittko/dev-loops/issues/2698)).

## Context

Raw `gh` PR close and reopen calls and milestone writes had no wrapper. They bypassed the comment guards and the branch-safety checks.

## Decision

`scripts/github/close-pr.mjs` closes a PR with a reason of `superseded`, `replaced` or `abandoned` and posts one guarded comment through the core `commentIssue`. `--delete-branch` keeps a fork head, the default branch and a branch that backs another open PR. `--reopen` undoes only the viewer's own close.

`scripts/github/milestone.mjs` creates and edits a milestone by number. GitHub's 422 duplicate title answer becomes a `title_exists` refusal.

Both wrappers are orchestrator-owned. They are listed in `SANCTIONED_COMMANDS.orchestratorOwned` and in the orchestrator-owned lists of `skills/docs/main-agent-contract.md`. A wrapper cannot see its caller, so ownership lives in the map, the contract and the dispatch briefs.

## Consequences

The Bash hook has no deny for the raw forms and `RAW_GH_WRAPPERS` has no row for them yet. That work is a separate child of epic 2692. There is no milestone delete and no lookup by title. Reopening a PR to retrigger CI or gate evidence is not a use of `--reopen`; `reconcile-gate-evidence-status.mjs` is the route.
