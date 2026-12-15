# 3057. A blocked verdict names a next step each cause can take, and a reviewer reports an unmet row as a finding

## Status

Accepted, 2026-12-14 ([issue 3057](https://github.com/mfittko/dev-loops/issues/3057)); operator scope of 2026-12-14.

Amended by [4119](4119-ci-red-fixer-order-admitted-after-ci-only-blocked-verdict.md): decision 1, the `blocked_without_findings` refusal no longer applies to a `--ci-file` order that also carries `--act-list-file` after a verdict blocked by `ci` alone.

Replaces [ADR 0322](./0322-cap-brakes-and-the-scoped-final-round.md) as the record of `GATE-COMMENT-BLOCKED-BY`. [ADR 3793](./3793-one-round-ceiling-replaces-the-cap-clear-machinery.md) superseded ADR 0322 and keeps no decision for the Blocked-by line.

## Context

A posted `blocked` verdict with `**Blocked by:** unticked_checkboxes` and no `findings` cause named "tick the verified PR-body checkboxes" as its next step. [ADR 4014](./4014-checklist-tick-writers.md) lets only verified writers tick, so the lane stopped at a step nobody could take. The `ci` cause named "wait for CI", which gave no route for a failing CI.

## Decision

1. The `unticked_checkboxes` next step is a `pre_approval_gate` rerun at the current head. The `acceptance-criteria` and `pr-checklist` reviewers assess each unticked row. The round ceiling of ADR 3793 bounds the reruns.
2. The `ci` next step is `wait_for_ci` while CI is pending and the `ci_red` fixer route while CI fails.
3. The `size_budget` next step is unchanged.
4. The derived next action and the `blocked_without_findings` refusal drop the `operator step:` prefix. The refusal sets its `recovery` field to the steps.
5. The gate coordinator runs the round retirement (`GATE-EXEC-ROUND-RETIREMENT`) that a same-head rerun needs.
6. A reviewer lists each met row in `verifiedItems` and reports each unmet row as a finding with `defectKey` set to the row label. The judge acts on it and the fixer receives it ([ADR 0100](./0100-reviewer-verified-items-drive-the-pre-approval-tick.md), [ADR 4019](./4019-pr-body-item-routing.md)).
7. The `pr-description` reviewer of the draft gate asks whether recorded evidence can meet each Acceptance criteria and Definition of done row, and whether every command, script or file the row names exists.

## Rejected alternatives

- A fourth automatic retirement case for a round blocked only by unticked rows. The coordinator already runs the retirement.
- A deterministic token extractor over PR-body rows. The reviewer question covers it.
- A poster tick without reviewer evidence. Ticks stay reviewer-verified.

## Consequences

An unmet row reaches the fixer as a finding. A lane blocked only by unticked rows reruns the pre-approval gate with no operator step.
