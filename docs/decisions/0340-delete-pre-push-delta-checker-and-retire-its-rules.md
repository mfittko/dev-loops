# 0340. The pre-push delta checker is deleted and its reviewer rules are retired

## Status

Accepted — 2026-11-28 ([PR 3672](https://github.com/mfittko/dev-loops/pull/3672), [issue 2937](https://github.com/mfittko/dev-loops/issues/2937) slice D2).

Supersedes in part [ADR 0094](./0094-pre-push-reviewer-delta-mode.md), [ADR 0141](./0141-delta-review-changed-line-lens-and-stale-surface-check.md), [ADR 0177](./0177-delta-reviewer-patch-artifact.md) and [ADR 0225](./0225-delta-input-authenticates-cap-round-log-across-fixer-chain.md) for the reviewer input, the patch artifact, the exit bound and the residue and freshness rules of the delta checker. Amends [ADR 0131](./0131-pre-push-delta-thread-route-and-decision-record.md) for the same checker. Those records stay unedited.

## Context

[ADR 0337](./0337-gate-fix-pass-pushes-in-the-full-phase-no-delta-review.md) decided that a gate fix pass pushes in the full phase and that no delta review remains. [ADR 0323](./0323-pre-push-hook-has-no-push-authority.md) had already removed the hook enforcement of push authority. Slice D2 of issue 2937 carries out the rest: it deletes `scripts/loop/check-pre-push-delta.mjs` and its tests, so no code produces or checks a delta input, patch artifact or delta result.

The rules that governed that checker in `skills/docs/pre-pr-review-contract.md` then have no subject.

## Decision

- `scripts/loop/check-pre-push-delta.mjs` is deleted.
- These rules are removed from `skills/docs/pre-pr-review-contract.md`, and their modality changes from `MUST` to none: `PRE-PUSH-DELTA-PINNED-BASELINE`, `PRE-PUSH-DELTA-PATCH-ARTIFACT`, `PRE-PUSH-DELTA-INPUT`, `PRE-PUSH-DELTA-RESIDUE`, `PRE-PUSH-DELTA-EXIT-BOUND` and `PRE-PUSH-DELTA-FRESHNESS`.
- The two rules `PRE-PUSH-DELTA-PUSH-AUTHORITY` and `PRE-PUSH-DELTA-CLOSE-ADMISSION-ATOMIC` keep their markers in this slice. Their text is trimmed to match the deleted checker.
- The pushed fix gets the full gate round (`PRE-PR-GATE-STILL-AUTHORITY`), as before.

## Consequences

The tripwire sees a rule removal in a still-present rule-bearing doc, and this record satisfies it. The retired rules leave no code or test behind that cites them. A reader of the superseded ADRs finds the delta checker rules only in the records, not in the contract.
