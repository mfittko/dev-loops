# 3893. A Refs slice line binds the target issue

## Status

Accepted, 2026-12-08 ([issue 3893](https://github.com/mfittko/dev-loops/issues/3893)).

Amends [ADR 3181](./3181-loop-target-model-edge-cases.md) for decision item 2 and extends [ADR 0342](./0342-slice-ref-spec-authority.md). Every other decision of both records stays in force.

## Context

ADR 0342 gives a `Refs #N [slice: <id>]` PR spec authority from issue N, and the draft gate reads that line through `resolveLinkedIssuesFromPr`. ADR 3181 item 2 states that such a PR binds no target issue at startup. A coordinator that hands back and releases its claim on such a PR cannot be resumed: emission carries no issue number on a `linked_issue` unit, and `changesFragmentGlob` refuses it. ADR 0342 already takes spec authority from this exact line, the emission recheck stops a body edit from silently retargeting a saved order, and the recovery startup runs the ownership guard again.

Source: [issue 3893](https://github.com/mfittko/dev-loops/issues/3893).

## Decision

1. When the same-repository closing list is empty, `selectPrClosingIssue` returns N for a body with exactly one `Refs #N [slice: <id>]` line and no closing keyword. It returns null for a bare `Refs #N`, two slice lines, any closing keyword or no body. A non-empty closing list keeps its behavior and ignores the body.
2. Startup binds N as `target.issue`. The foreign-ownership guard and the sub-issue parent read run for N.
3. Emission rechecks the binding with the same selector. A removed slice line or one that now names another issue refuses with "PR closing issue changed since startup". Recovery is a fresh `loop startup --pr <n>`.
4. A body closing keyword that GitHub does not link keeps the `closing_reference_disagreement` refusal of ADR 3181 item 5.

## Rejected alternatives

- Accept a `linked_issue` spec source in `changesFragmentGlob` with no target issue. Emission would have no recheck of the slice link.
- A slice object or slice id on the target. ADR 3181 rejected it and only the issue number is needed.
- `Closes #N` on slice PRs. It changes the slice protocol of ADR 0342.

## Consequences

A successor coordinator resumes a Refs slice PR. A slice line edit after startup refuses emission until a fresh startup. During a self-host overlap, a startup and an emission from different checkouts refuse fail closed, and a startup from the emitting checkout recovers.
