# 3918. A human-mode review shows severity, keeps a question whole and collapses the rejected group to a count

## Status

Accepted, 2026-12-10 ([issue 3918](https://github.com/mfittko/dev-loops/issues/3918)).

Amends [ADR 3911](./3911-human-review-render.md) for decision 2 (the inline labels, the severity emoji and the source of the problem and fix text) and decision 3 (the list item text, the place of a question and the rejected group of the collapsed block). Every other decision of that record stays in force, and that record changes only inside its `Status` section.

Amended by [ADR 3936](./3936-human-review-rejected-list.md) for decision 6 (the `Rejected` group of the collapsed block lists every rejected finding) and decision 7 (a rejected review-run finding shows no text in the visible part only). Every other decision of this record stays in force.

Amended by [ADR 4130](./4130-human-review-cluster-items.md) for decision 3 (the list item text: one item per judge cluster). Every other decision of this record stays in force.

The author read of [ADR 3878](./3878-review-submit-command-and-author-default.md), the confirm and preview rules of [ADR 0054](./0054-provable-interactivity-review-submit-modes.md) and the `gate-evidence` filter of [ADR 3905](./3905-human-review-pending-opener.md) stay unchanged.

## Context

The first run of the human mode on a human-authored PR in a consumer repo showed six problems. The severity sat only in a hidden comment, so a reproduced bug of severity `medium` read like an optional suggestion. A question lost its question, because a visible list item kept only the first sentence. A question about the PR landed under "Later, not for this PR" after `judge-pass` moved it from `act` to `defer`. Inline comments used the reviewer's raw text, although the judge's wording of the same finding was clean. The collapsed block listed every rejected finding, including findings about the validation evidence of the review run. No fix rendered as a `suggestion` block, because the reviewers wrote prose.

Source: [issue 3918](https://github.com/mfittko/dev-loops/issues/3918).

## Decision

1. The human mode applies only where ADR 3911 decision 1 applies it. The two reviewer rules below apply to the `review` gate for every author, because a reviewer does not know the author.
2. A label opens every inline comment and every item of the two visible lists: the severity dot and the bold severity word (`🔴 **High (blocking):**`, `🟠 **Medium:**`, `🟡 **Low:**`, `⚪ **Nit:**`, `🔵 **Question:**`). The dot is the emoji of the collapsed block, from one shared map, so one map serves both. The renderer adds no other emoji to the visible part. An unknown severity keeps `**Problem:**` inline and `**note:**` in a list. This replaces the labels and the "no severity emoji" rule of ADR 3911 decision 2.
3. A visible list item of a `question` finding holds its whole summary, cut at the problem cap by the sentence cut the inline comment uses. Every other severity keeps the first sentence.
4. A `question` finding whose `judgeReason` equals the exported `QUESTION_DEFER_REASON` of `gate-fanin.mjs` (the reason `judge-pass` writes when it moves an act on a question to defer) is listed under "A few more things". A question that the judge deferred itself stays under "Later, not for this PR". The poster does not detect whether the opener covers a question, and `judge-pass`, the act count and the verdict do not change.
5. An inline comment shows `judgeDetail` as its problem and `judgeFix` as its fix when every member carries the same cluster and a judge disposition and no other inline comment of the round holds a finding of that cluster. It renders the judge's problem once and adds no sentence per further member. In every other case it keeps each reviewer's text, because one judge text would repeat at each line of a cluster with several comments. The failing case and a `suggestion` block stay the reviewer's. The vocabulary guard scans the rendered comment as before.
6. In the human mode the `Rejected` group of the collapsed block is its heading with the finding count and the invisible finding markers. It has no line per finding, so no rejected summary, judge reason or rule id is posted. The pending-draft lookup, the field parser and the marker suppression read the body as before. The full rejected list stays in the local ledger.
7. `GATE-COMMENT-REVIEWER-STYLE` gains two items for the `review` gate: no reviewer reports a finding about the review run itself, and a reviewer gives a fix that replaces only the anchored line as exactly one fenced code block. The standalone review does not dispatch the `gate-evidence` angle, so no reviewer on this gate reports a gap in the validation record. The `gate-evidence` filter stays for a finding that arrives anyway. A review-run finding that arrives anyway and is rejected shows no text; one the judge keeps as `act` still posts.

Rejected: a judge flag or a ledger field for review-run findings (a schema change for a case the count-only group already hides), a text match on finding text (brittle, and it can hide a real finding), keeping `act` on a question in `judge-pass` (it changes the act count, the verdict and the hand-back for one list placement), a flag that leaves an opener-covered question out of the lists, the judge's wording on every inline comment (a cluster with three comments would repeat one text three times), dropping the markers of rejected findings (the marker suppression reads them from the review body), and applying the fenced-block reviewer rule to every gate (the mechanical layout flattens a recommendation into one line).

## Consequences

The author sees how serious each finding is without color, a question keeps its question, and the body shrinks to the visible part plus a short block. A rejected finding about the review run no longer shows its text. A review-run finding that the judge keeps as `act` still posts. `extractFindingSummary` in `close-gate-findings.mjs` reads the new label next to the labels of ADR 3911, so a thread posted by an earlier version stays readable. Revert by restoring the previous labels, the first-sentence item, the per-finding rejected line and the reviewer-text-only inline comment.
