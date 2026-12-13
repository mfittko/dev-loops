# 3969. The pre_approval verdict poster derives its size evidence, and the size waiver object is removed

## Status

Accepted, 2026-12-11 ([PR 3969](https://github.com/mfittko/dev-loops/pull/3969)).

Amends [3783](./3783-logical-decomposition-size-escalation.md): adds slice C, the single computed size-evidence carrier. It ends the interim state of decision 2 there, in which the `waiver` output object stayed with both fields false. Every other decision of that record stays in force.

## Context

The pre_approval verdict poster took its size evidence from two carriers: its own derive from the PR diff, and a lane-supplied file passed with `--size-budget-json`. ADR 3783 removed the size waiver, which was the one unique use of the file. The earlier comparison on issue 3783 matched the derived and the lane-supplied outcome in 30 of 30 PRs. The `waiver` object of `gate size-budget` and the `**Size-budget waiver:**` verdict line carried no decision after ADR 3783.

Source: [issue 3783](https://github.com/mfittko/dev-loops/issues/3783), slice C, PR 3969.

## Decision

1. `upsert-checkpoint-verdict.mjs` always derives the size evidence of a `pre_approval_gate` verdict from the PR base and head. `--size-budget-json` is removed. The argument parse refuses it before any GitHub call, and the refusal's recovery is to omit the flag.
2. When the derive cannot read the diff, the poster refuses before it publishes. The refusal's `recovery` names `git fetch origin <baseRefName>` and a re-post. When the base ref read itself fails, the recovery is a re-post. The poster adds no base fetch: `refuseStaleBase` already covers a clean pre_approval verdict.
3. `computeSizeBudget` emits no `waiver` object. `applySizeBudgetFields` validates the outcome and the T1 slice LOC only. A new verdict renders no `**Size-budget waiver:**` line, and an `escalate` or `block` outcome always names `size_budget` in the blocked-by list.
4. The verdict parser keeps reading the waiver line, so a verdict posted before this change still parses. No decision reads the parsed waiver fields.

## Rejected alternatives

- An extra base fetch in the poster: the stale-base refusal already covers the case.
- A network fetch inside `evaluatePrSizeBudget`: it is a shared function with no I/O.

## Consequences

A lane that still passes `--size-budget-json` reruns the post without it. One producer computes the size outcome that the verdict, the ready flip and the merge gate read. Reverting PR 3969 restores the second carrier.
