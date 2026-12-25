# 2903. Rejected and deferred findings open no thread

## Status

Accepted, 2026-12-25 ([issue 2903](https://github.com/mfittko/dev-loops/issues/2903)). Amends [ADR 0138](./0138-gate-verdict-body-visibility-by-judge-disposition.md) and [ADR 0183](./0183-judge-owns-every-disposition-verdict-and-next-action.md).

## Context

In `draft_gate` and `pre_approval_gate`, a finding that the judge rejected or deferred still opened a review thread when its line was in the diff and its severity was `medium`, `question` or `high`. The gate coordinator had to close such a thread before the PR could go on. Between 2026-12-01 and 2026-12-25, 217 such threads were opened and none was a `high`. ADR 0183 says that the disposition decides what is inline, while ADR 0138 kept the thread of a finding at or above the floor.

## Decision

- A finding opens a thread only when the judge accepted it or did not judge it. This replaces the ADR 0138 sentence that a locatable finding at or above the inline floor keeps its thread whatever the judge decides.
- A rejected `high` keeps its thread in `draft_gate` and `pre_approval_gate`, because only the operator may clear that stop. The `review` gate lists it in the body.
- The verdict body shows a deferred `medium` outside the `Details` block. It also shows there a rejected finding of the angles `threat-model`, `renderer-security` and `input-validation` at every severity, as ADR 0183 promises. A review for a human author keeps the rules of ADR 3911.
- `Next action` reads `stay draft and fix` for the findings of a round only when a visible one is accepted, not judged or `high`.
- ADR 0183's shared message layout and its consistency check are withdrawn. They will not be built.

Rejected: close the threads right after posting. It needs a new close step and still writes one reply per thread that nobody reads.

## Consequences

A rejected or deferred finding below `high` is recorded on the review body, in the findings log and, for a deferral with a linked issue, in the deferral comment. A visible entry without a thread carries no `issue=` pointer in its marker; its text names the follow-up number. The close rules do not change. They apply to threads that were opened while the finding was accepted or not judged, and to threads posted before this record. A second round at the same head rewrites the review body from its own ledger. The body keeps an entry only when the new ledger repeats the finding, and the retained findings log of the earlier round holds the others.
