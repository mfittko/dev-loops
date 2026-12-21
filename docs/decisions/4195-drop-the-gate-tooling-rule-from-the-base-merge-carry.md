# 4195. The base-merge verdict carry ignores which paths the base delta touches

## Status

Accepted, 2026-12-21 ([issue 4195](https://github.com/mfittko/dev-loops/issues/4195)).

Amends [0156](./0156-carry-gate-verdict-across-base-only-merge.md), [0282](./0282-fixer-emit-verdict-carry-ignores-gate-tooling.md), [0294](./0294-converged-draft-gate-record-carries-from-its-fixer-commit.md), [0296](./0296-narrow-base-merge-carry-gate-tooling-rule.md) and [0330](./0330-base-only-merge-thread-site-carry.md) for the gate-tooling rule. Records 0156, 0282, 0294, 0296 and 0330 stay unedited except for their `Status` section. The amendments of 0156 by [0294](./0294-converged-draft-gate-record-carries-from-its-fixer-commit.md) and [0303](./0303-same-file-partial-carry-by-hunk-digest.md) stay in force.

## Context

ADR 0156 re-gates a base-only head advance when the base delta touches gate tooling or config. ADR 0296 narrowed that path list to paths that can change a gate outcome. In this repository the repository is the gate tooling, so nearly every merge to main still touches a listed path.

The v1.2.0 window (tag v1.1.0 to tag v1.2.0, combined retrospective on issue 3944, row L1) holds 44 gate rounds with `roundCause` `base_refresh`. A recompute of the carry decision of every round at main `f1aa65abf` gives:

- 25 rounds had a clean origin verdict, identical PR blobs, no path overlap and no conflict-resolution hunks, and re-ran only because of the gate-tooling rule (`full_regate`, "base delta touches gate tooling or config").
- 6 rounds had a gate-tooling path and a PR-path overlap.
- 11 rounds had no clean origin verdict at the same gate.
- 1 round was a same-file line shift (`partial_carry`) and 1 round was a `carry_verdict` that still ran.

The 25 tooling-only rounds ran about 150 angle runs. 21 were `clean`. 4 posted `findings_present` with 5 `act` findings, and each finding is about the PR's own code. None follows from the gate-tooling change in the base delta.

## Decision

`classifyBaseMergeCarry` drops the gate-tooling rule. A head advance carries the clean verdict (`carry_verdict`, reason "PR blobs identical, no overlap") when every PR path has the same mode and blob at both heads, the base delta does not intersect the PR paths and no merge on the PR branch line carries conflict-resolution hunks. Which paths the base delta touches outside the PR paths no longer matters.

The code that served the rule goes: `GATE_TOOLING_RE`, `isGateToolingPath`, the `ignoreGateTooling` option of `classifyBaseMergeCarry`, `computeBaseMergeCarry` and `validateBaseMergeCarryEvidence`, the `gateToolingPaths` evidence field, the `isDevLoopConfigSourcePath` import of the core module and `test/loop/base-merge-carry-import-graph.test.mjs`, which only guarded the path list. `convergedCarryAccepts` and `fixerEmitCarryAccepts` have the same body once the option is gone, so `convergedCarryAccepts` is deleted and its two callers call `fixerEmitCarryAccepts`.

`partial_carry`, `resolution_delta`, `full_regate` for a PR-path change or overlap, and `fallback_full` keep their rules. `GATE-EXEC-BASE-REFRESH` still merges the current base before every `pre_approval_gate` round that runs, so each such round runs on current tooling. ADR 0326 lets a `draft_gate` round run at a stale base, as before.

The replay of the 33 rounds with a clean origin at this change yields `carry_verdict` for at least 15 of them, one third of the 44 counted rounds. The change projects 26.

## Consequences

- `partial_carry` and `resolution_delta` now also apply when the base delta touches a former gate-outcome path.
- A base refresh whose base delta only touches gate tooling carries the clean verdict and runs no round.
- A change to a gate-tooling path that would have changed a review outcome carries the verdict that judged the same PR bytes. The `pre_approval_gate` of a head that changes the PR's own content still runs on the current base.
- A carried-heads entry recorded before this change holds `gateToolingPaths` and the old reason. Its digest differs from the recomputed evidence, so `carryGateMarker` returns the uncarried marker and that head runs one full round. Later heads carry from the new clean verdict.
- The `carry_verdict` round on PR 4088 (an entry exists and a round still ran) and the 11 rounds without a clean origin verdict are out of scope.
