# 4129. Create-time changelog, comment-discipline and PR-body checks warn; the ready flip refuses

## Status

Accepted, 2026-12-15 ([issue 3906](https://github.com/mfittko/dev-loops/issues/3906), slice r33).

Amends the create-time refusals in `LIFECYCLE-CHANGELOG-COMPLETENESS` (`skills/docs/pr-lifecycle-contract.md`).

Amends [ADR 4045](./4045-worker-instruction-and-coordinator-focus.md): decision item 3 stated that the `LOCAL-COMMENT-DISCIPLINE` refusal of `pr create` names `--instruction-file` as its recovery. `pr create` now warns and the ready flip refuses with that recovery.

The record is numbered by its PR, because issue 3906 already owns a record.

The two recovery texts of decision item 2 now live in `scripts/github/_ready-recoveries.mts` (2026-12-31).

## Context

`pr create` refused three findings before it created the PR: a missing changelog fragment (`changelog_incomplete_before_pr`), a flagged added comment (`LOCAL-COMMENT-DISCIPLINE`) and a tracker-backed PR body that fails `validate-pr-body-spec`. The PR is created as a draft. Each finding is cheap to fix on a draft, but a refusal at create cost a full create round and left no PR to carry the fix.

The ready-flip paths already refuse on comment discipline and on the PR body: `scripts/github/ready-for-review.mjs` and `scripts/loop/pre-pr-ready-gate.mjs`, which the Bash hook runs for a raw `gh pr ready`. The changelog check runs in CI (`test:docs`) on the PR head, and `ready-for-review.mjs` refuses while CI is not green.

Observed: the retro records name these create-time refusals in the incidents the issue lists for slice r33. No count of the refusals exists. Estimate, not measured: one extra create round per occurrence.

Operator decision 2026-12-15: the orchestrator approved slice r33 under the operator's delegation (issue 3906).

## Decision

1. `pr create` reports the three findings as `[create-pr] warning:` lines on stderr and creates the PR. `changelog_incomplete_before_pr` no longer exists.
2. `ready-for-review.mjs` and `pre-pr-ready-gate.mjs` keep their comment-discipline and PR-body refusals. Each refusal now carries a `recovery` that names a runnable fix, in `ready-for-review.mjs` and in the `pre-pr-ready-gate.mjs` JSON result. The raw `gh pr ready` hook path stays fail-closed on exit 1 and does not surface the recovery. The two recovery texts live in `ready-for-review.mjs`, and the gate and `pr create` import them.
3. The changelog stays fail-closed through CI (`test:docs`). The slice adds no ready-flip changelog check.
4. The size, ADR-tripwire and policy-approval refusals at create and at the ready flip are unchanged.

## Rejected alternatives

- A `head` option on the changelog validator for a ready-flip changelog check. It copies a check CI already runs and needs a blob-reading rewrite of the fragment and symlink guards.
- Dropping the checks. The ready flip is the single fail-closed point.
- Warnings in `pre-pr-ready-gate.mjs`. A raw `gh pr ready` would then skip all three checks.
- Requiring the PR head as checkout `HEAD` at the ready flip. The ready paths read the head by SHA today.

## Consequences

A draft PR can exist with a missing fragment, a flagged comment or an incomplete body. The ready flip and CI stop each one before merge. The warning is the only create-time signal, so a caller that ignores stderr learns of the finding at the ready flip.

Revert: `git revert` of the slice PR. The trigger is a v1.2.0 combined-retro finding that a PR reached the ready flip with a finding the warning had named and the refusal cost more than the create-time refusal did.
