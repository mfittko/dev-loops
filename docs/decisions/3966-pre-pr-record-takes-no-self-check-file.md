# 3966. loop pre-pr-review record mode takes no self-check file

## Status

Accepted, 2026-12-11 ([PR 3966](https://github.com/mfittko/dev-loops/pull/3966)).

Amends [3783](./3783-logical-decomposition-size-escalation.md): adds slice B2, the removal of the developer self-check record.

Amends [ADR 0304](./0304-developer-pre-pr-self-check.md) and [ADR 0310](./0310-developer-checklist-gains-refine-state-recovery-rows.md): the record step is removed. Every other decision of these records stays in force.

Amended by [2482](./2482-every-persona-pulls-one-work-order.md): slice S2 removes `loop implementation-brief` and its `selfCheck` object.

## Context

`loop pre-pr-review` record mode required `--self-check-file`, a JSON receipt with one evidence entry per angle id and checklist id. The receipt repeated what the brief and the reviewer prompts already carry, and the audit on issue 3753 recorded it as repeated bookkeeping.

Source: [issue 3783](https://github.com/mfittko/dev-loops/issues/3783), slice B2, PR 3966.

## Decision

`loop pre-pr-review` record mode takes no `--self-check-file`. The strict argument parse refuses the flag before any write, and the refusal's `recovery` names a rerun without the flag. The record stores no `selfCheck` entries. A record written before this change stays valid, because `selfCheck` was never integrity-bound.

The head pin stays: the writer refuses when HEAD differs from the head the stale-surface scan covered.

The `selfCheck` object of `loop implementation-brief` and its checklist `items` stay, and the developer applies them while it writes (`PRE-PR-DEVELOPER-SELF-CHECK`). The reviewer prompts are unchanged. The id derivation for the record (`requiredSelfCheckIds`), the strict resolver mode and the `pre_pr_self_check_missing` code are removed.

## Rejected alternatives

- Keeping the self-check receipt as optional: two ways to record one fact.

## Consequences

A lane that still passes `--self-check-file` reruns without it. If checklist-class `draft_gate` act items rise after this change, restore the record for those checklist lines.
