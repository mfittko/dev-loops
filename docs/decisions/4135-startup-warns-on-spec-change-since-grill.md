# 4135. `loop startup` warns on a spec change since the grill and no longer refuses the claim

## Status

Accepted, 2026-12-16 ([issue 3906](https://github.com/mfittko/dev-loops/issues/3906), slice r26).

Amends [ADR 0281](./0281-regrill-on-spec-change.md) for `loop startup` only: startup no longer stops on `spec_changed_since_grill`.

Amends [ADR 0319](./0319-grill-clean-before-issue-pickup.md) for `loop startup` only: startup stops unless the detector returns `grill_clean`, except when `spec_changed_since_grill` is the only thing that keeps it from `grill_clean`.

The record is numbered by its PR, because issue 3906 already owns a record.

## Context

`loop startup` refused the claim on `spec_changed_since_grill` after any counted comment or body edit that followed the latest grill results comment. The rule guards against implementing a spec change that nobody re-grilled.

Observed in the retro records: a body edit cost a re-grill (L148), and 31 fold comments flipped issues 2482 and 3784 to the refusal while lanes were running (L330). The marker half of the fix already shipped: `comment-issue.mjs` prefixes loop comments with `<!-- dev-loops:comment -->` (PR 3962), so those comments no longer count. A human comment still counts. Estimate, not measured: one refiner dispatch per unmarked edit.

Operator decision 2026-12-15 (question tool): r26 changes `loop startup` only. The queue divert stays unchanged.

## Decision

1. `loop startup` reads the grill facts with `specChangedSinceGrill` cleared. Every later check in `interpretRefinementGrillState` (provenance, `## Simplest design`, the `simplicity-review:` line) still stops the claim.
2. When the facts report a spec change, startup adds one `warnings` entry that names `GRILL-SUBLOOP-SPEC-CHANGED-SINCE-GRILL`, the reason `spec_changed_since_grill` and the delta re-grill command. The claim refusal and the warning build that command from one string. A started route carries the `warnings` entry in its result.
3. `spec_change_read_failed` still stops startup. A truncated comment window with no results comment still stops with `provenance_missing`.
4. `interpretRefinementGrillState`, `detectSpecChangedSinceGrill`, the grill detector CLI, `decideEnqueueRefinementGate` and the `queue` commands keep the reason. The detector still returns `detect_gaps` with `spec_changed_since_grill`, and `queue parked-unrefined` still lists the issue.

## Rejected alternatives

- A spec-section digest. It adds persisted state with recovery rows, and the warning already removes the stop.
- Changing `interpretRefinementGrillState`. The detector and the loop-grill skill read the same reason and must keep it.
- A new startup flag. The warning needs no input.

## Consequences

A lane can start implementation against a requirement change that nobody re-grilled. The warning, the grill detector and the queue divert still name the delta re-grill.

Revert: `git revert` of the slice PR. The trigger is a v1.2.0 combined-retro finding that a lane implemented against an un-grilled requirement change.
