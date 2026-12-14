# 4022. Collect this repository's retrospectives at release

## Status

Accepted, 2026-12-14 ([issue 3785](https://github.com/mfittko/dev-loops/issues/3785)).

Amends [ADR 3785](./3785-pr-checklists-from-the-issue-matrix.md) for this repository's retrospective policy.

## Context

This repository routinely recorded per-merge retrospective checkpoints as skipped and referred them to the combined release retrospective. That retrospective collects round data, findings logs, and follow-ups from the target issues of every merged PR.

## Decision

Set `workflow.requireRetrospective: false` in this repository's `.devloops` and collect lessons through [`RELEASE-COMBINED-RETRO`](../../skills/docs/release-runbook.md#post-release-recurring-steps). Repositories that enable the setting retain the merge-time precondition defined in [ADR 0125](./0125-retrospective-checkpoint-enforced-at-merge.md).

## Consequences

This repository can merge without recording a per-merge retrospective checkpoint. The combined release retrospective continues to cover every merged PR.
