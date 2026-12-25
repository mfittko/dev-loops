# 4529. The fixed-act close needs a PR commit after the act head

## Status

Accepted, 2026-12-25 ([issue 4529](https://github.com/mfittko/dev-loops/issues/4529)).

Amends [ADR 3651](./3651-close-gate-threads-after-a-fix-pass.md) and [ADR 3852](./3852-fixed-act-close-accepts-carried-clean-angle.md) for the clause that a different head is enough, and decision 6 of ADR 3852, which says that the close reads ledger evidence only. [ADR 3998](./3998-verify-prior-pre-approval-acts-on-draft.md) stays in force.

## Context

The fixed-act close and the coordinator route to it asked only whether the head of the act round differs from the current or review head. A merge of the base branch moves the head without any change by the PR. A posted finding is also suppressed from later rounds. Together the two facts let the close resolve an accepted finding that no commit addressed. On [PR 4515](https://github.com/mfittko/dev-loops/pull/4515), whose base is not `main`, three accepted findings met the old close condition after a base merge alone.

## Decision

1. The close and the coordinator route keep their other conditions and also require at least one commit from `git rev-list --count --no-merges --first-parent <act head>..<head>`. For a carried angle the range ends at the carried head and also at the current head.
2. When git cannot read the range, the thread stays open. The close records an error that names both heads and the recovery: `git fetch origin <act head> <head>`, then the same close again. The route keeps the fixer.

Rejected: `--no-merges` alone (it counts the commits that a base merge brings), an exclusion of `origin/<base>` (it needs the base name, and a stale local base ref gives a wrong count), and a comparison of the files that a finding names (the next gate round judges whether a commit fixes the finding).

## Consequences

A base merge alone leaves the thread open until a PR commit or a decline by the fixer, except in the carried-angle case that follows. Accepted limit: when a clean result at a base merge is carried to a later head, a PR commit after that merge does not close the thread. The thread stays open until the fixer declines the finding because it no longer reproduces, or until the angle is reviewed again at a head after a PR commit. A rebase rewrites the PR commits, so the thread closes as before. A fix that exists only in a merge conflict resolution, or enters as the second parent of a merge, leaves the thread open. Accepted limit: when someone merges the PR branch into the base and pushes the result as the PR branch, the base becomes the first parent and the count is wrong. The dev-loops base refresh merges the base into the PR branch. Accepted limit: in a shallow clone a boundary merge commit shows no parents and can be counted as a PR commit. Accepted limit: a force-push that only drops commits leaves an empty range, so the thread stays open until a new PR commit or a decline by the fixer.
