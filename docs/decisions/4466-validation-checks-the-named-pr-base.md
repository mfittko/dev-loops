# 4466. The validation step checks the PR base when the caller names it

## Status

Accepted — 2026-12-24 ([issue 4466](https://github.com/mfittko/dev-loops/issues/4466)). Amends item 3 of [ADR 0284](./0284-stale-base-preflight-in-validation-and-verdict-seams.md).

## Context

ADR 0284 item 3 makes the validation seams check the default branch and the verdict seams check the PR base. For a PR into another branch the validation step refused a current head and accepted a head that lacked commits of the PR base. An issue also had no way to name its base before a PR exists.

## Decision

1. `gate resolve-validation --base <branch>` uses `origin/<branch>` for the stale-base check and the changed-path diff. The gate coordinator passes the PR base. Outside `draft_gate`, a named base that cannot be checked resolves incomplete with `trusted_base_fetch_failed`. Without the flag the step uses `origin/HEAD`.
2. An issue body line ``Base branch: `<branch>` `` makes `loop startup` print `--base origin/<branch>` for the worktree. `--input` cannot set the value.

[ADR 0299](./0299-stale-base-round-post-and-coordination-guard.md) and [ADR 0326](./0326-draft-gate-runs-at-a-stale-base.md) stay in force: a `draft_gate` run is not refused at a stale head. The validation config still comes only from the default branch (ADR 0137). `loop validation-record` keeps the check against the default branch.

Rejected: a GitHub read of the PR base inside the validation step. The coordinator already holds the value, and a read adds a failure path. A forgotten flag gives an incomplete record in the normal case.

## Consequences

A lane for a non-default base passes both gates without the newest default-branch commits.
