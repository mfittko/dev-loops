# 0342. A slice line gives a Refs-only slice PR spec authority

## Status

Accepted — 2026-11-30 ([issue 3694](https://github.com/mfittko/dev-loops/issues/3694)).

Amends [ADR 0228](./0228-slice-pr-keeps-closing-ref.md): the interim rule that a `Refs`-only slice PR has no spec authority ends. The record that introduced it stays unedited.

Amended by [ADR 3892](./3892-gate-deferral-releases-closing-reference.md): the gate deferral case.

## Context

ADR 0228 made a slice PR keep `Closes #<n>` and a Non-goals reopen line, because the gate resolved no spec for a `Refs`-only body. The same `Closes` body made `pr create` refuse a second slice PR for the issue under `FACADE-LINKED-PR-SINGLE-ARTIFACT`.

## Decision

A slice PR may link its issue with one line `Refs #<n> [slice: <id>]`. The gate resolves that line to the linked issue and reports `specSource: linked_issue`. A body with `Refs #<n>` and no slice line stays unresolved, and its reason names the slice line as the recovery.

A body whose single `Closes #<n> [slice: <id>]` line names the target issue skips the sibling-PR check of `FACADE-LINKED-PR-SINGLE-ARTIFACT`. `pr create` still refuses a sibling PR when the line is absent. The slice id is not verified.

The tracker-backed PR-body check treats the Refs slice issue as the linked issue at create and ready, so a Refs slice body must carry Objective, In scope, AC and DoD checklists and Non-goals.

The `Closes #<n>` plus Non-goals reopen line shape from ADR 0228 stays valid, and the judge coercion for it is unchanged.

## Consequences

An epic can carry several open slice PRs without a closing keyword and without losing spec authority. A body that lacks the slice line behaves as before.

The judge coercion still rejects an act that removes the only closing reference, even when the result would be a valid `Refs #<n> [slice: <id>]` line, so the swap goes through the operator.
