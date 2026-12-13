# 4007. Count closed gate rounds by their recorded cause

## Status

Accepted, 2026-12-12 ([issue 3793](https://github.com/mfittko/dev-loops/issues/3793)).

Supersedes [ADR 0189](./0189-draft-round-cap-counts-from-landing.md) as amended by [ADR 0191](./0191-past-cap-judge-disposition-of-a-medium-is-final.md) and [ADR 0208](./0208-draft-cap-round-fixed-goes-ready.md). The carry rules of [ADR 0197](./0197-closure-round-survives-a-base-only-merge.md) as amended by [ADR 0298](./0298-clean-overlapping-merge-is-not-base-only.md) remain unchanged.

## Context

[PR 4007](https://github.com/mfittko/dev-loops/pull/4007) implements the round-count slice of [issue 3793](https://github.com/mfittko/dev-loops/issues/3793). The gate used to inspect each pair of heads again to count a PR's rounds. The writer used a stricter test for the cause. On [PR 3689](https://github.com/mfittko/dev-loops/pull/3689), a conflicted base merge spent no round but received the `developer_findings` stamp. The one-time landing cutoff also made the result depend on ledger dates.

## Decision

Both gates skip a closed round stamped `base_refresh`. Other closed rounds count regardless of date, including rounds without a cause. The existing body-only rerun exemption remains in force. Only the current head needs a Git comparison against the latest closed head. A blocked attempt or retirement at a new head leaves that comparison intact. Both the counter and the writer use `isBaseMergeRound`, so a base advance by merges alone spends no round even if a merge conflicts. Using the stricter verdict carry predicate would spend a round on such a conflict.

## Consequences

The counter no longer needs historical commit pairs. Old stamps stay intact. A historical merge that received a different cause counts when read back, including a conflicted or clean overlapping merge. Only the current comparison can require the missing-base recovery.
