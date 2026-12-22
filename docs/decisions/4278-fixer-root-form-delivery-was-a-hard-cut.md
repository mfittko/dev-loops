# 4278. PR 4258 delivered the fixer root form as a hard cut

## Status

Accepted, 2026-12-22 ([issue 4278](https://github.com/mfittko/dev-loops/issues/4278)).

Amends [4182](./4182-fixer-pull-line-root-form.md) for the delivery claim of its last Decision bullet.

Every other decision of ADR 4182 stays in force.

## Context

The last Decision bullet of ADR 4182 cites `GATE-SELF-HOST-EXPAND-CONTRACT` as met: the hook accepts the root form before any emitter on `main` sends it. The rule in the [Gate Review Sub-Loop Contract](../../skills/docs/gate-review-sub-loop-contract.md) requires two steps for a change to a hook-consumed shape. Step 1 makes every consumer accept both shapes, and step 2 switches the producer. [PR 4258](https://github.com/mfittko/dev-loops/pull/4258) delivered both in one commit. [Issue 4278](https://github.com/mfittko/dev-loops/issues/4278) records the contradiction.

## Decision

- PR 4258 landed the hook rule and the emitter switch in one commit on `main`. The delivery skipped the two steps of `GATE-SELF-HOST-EXPAND-CONTRACT`, and its grill recorded no hard cut (`GRILL-SELF-HOST-PATH`). This record states the hard cut and both answers after the merge, and it replaces the claim of ADR 4182 that the delivery met that rule. During the PR's own gate, the emitter ran from the PR worktree and the Bash hook loaded from the main checkout. Before the merge, the main-checkout hook denied every root-form fixer pull with `FIXER_PULL_LINE` (ADR 3887 Decision, ADR 2482 Status). The plain line stays valid and stays the emitter fallback, so the delivery drops no shape.

## Consequences

ADR 4182 is no evidence that a one-step delivery of a hook-consumed shape meets `GATE-SELF-HOST-EXPAND-CONTRACT`.
