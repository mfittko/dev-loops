# 3936. A human-mode review lists every rejected finding in its collapsed block

## Status

Accepted, 2026-12-10 ([issue 3936](https://github.com/mfittko/dev-loops/issues/3936)).

Amends [ADR 3918](./3918-human-review-severity-labels.md) for decision 6 (the `Rejected` group of the collapsed block) and for the rejected-text sentence of decision 7 ("A review-run finding that arrives anyway and is rejected shows no text", repeated in its Consequences): that sentence now holds for the visible part only, and the collapsed block lists the rejected finding with its text. Every other decision of that record stays in force, and that record changes only inside its `Status` section.

## Context

ADR 3918 decision 6 made the `Rejected` group of the human-mode collapsed block a count with the invisible markers and no line per finding. The reason was size: one body held 21.9 KB with about 1 KB visible, and 10 of its 36 rejected findings were about the review run's own validation evidence. ADR 3918 decision 7 removes that source, because the standalone review no longer dispatches the `gate-evidence` angle.

The count-only group drops context that the PR author needs. A human author who hands the review to a fixer agent gives that agent the review body. Without the rejected findings and their judge reasons, the fixer cannot tell which concerns the review already weighed and set aside, so it may fix them anyway or raise them again. The full list stays only in the local ledger under `tmp/gate-findings/`, which nobody on GitHub can read.

Source: [issue 3936](https://github.com/mfittko/dev-loops/issues/3936).

## Decision

1. In the human mode the `Rejected` group of the collapsed block lists every rejected finding with its summary and its judge reason, as the mechanical body does. `renderVerdictDetailsBlock` has no count-only option.
2. `renderGateReviewCommentBody` still moves every rejected finding of the human mode, including a rejected question, into the collapsed block, so no rejected text reaches the visible part. Its parameter is `foldRejected`.
3. The vocabulary guard still checks only the visible part, so the judge words of the rejected lines inside the collapsed block post without a refusal.
4. The pending-draft lookup, the field parser and the marker suppression read the body as before.

Rejected: one short line per rejected finding without the reason (a fixer needs the reason to know why a concern was set aside), a separate comment with the rejected list (a second surface that the pending-draft lookup and the submit do not know), and a link to the local ledger (nobody on GitHub can read it).

## Consequences

A human author and the author's fixer agent read every rejected finding and its reason inside the collapsed block. The body grows by one line per rejected finding, and no limit applies to the block. Revert by restoring the count-only option of `renderVerdictDetailsBlock`.
