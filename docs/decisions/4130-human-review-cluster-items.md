# 4130. A human-mode review lists one item per judge cluster

## Status

Accepted, 2026-12-16 ([issue 4130](https://github.com/mfittko/dev-loops/issues/4130)).

Amends [ADR 3911](./3911-human-review-render.md) for decision 3 (the list item text) and [ADR 3918](./3918-human-review-severity-labels.md) for decision 3 (the list item text). Every other decision of those records stays in force, and those records change only inside their `Status` section. [ADR 3936](./3936-human-review-rejected-list.md) amends ADR 3918 decisions 6 and 7 only, and this record leaves them in force.

## Context

The human-mode body listed one line per body-only finding. Inline comments already collapse to one comment per judge cluster. When several reviewer units reported one defect, the body repeated it once per unit in different words. One round had 14 `act` findings in 4 clusters, and the body listed 12 items.

## Decision

1. `renderHumanReviewPart` groups the findings of each list ("A few more things", "Later, not for this PR") by integer `clusterId`, else by finding fingerprint. The split into the two lists runs first, so the moved-question rule of ADR 3918 stays per member.
2. Each group renders one item. The highest-severity member is primary, and the first member wins a tie. The item text is the primary member's `judgeTitle`, else its summary. A question item keeps that whole text. The label, the question rule, the first-sentence cut and the location link are unchanged.
3. A cluster that has an inline comment in this round renders no item. The caller drops the body-list members whose `clusterId` matches a locatable finding. Fingerprint-keyed findings are not matched to inline comments.

## Consequences

- The visible body lists as many items as the review has judge clusters without an inline comment.
- The collapsed block, its markers, the act count, the verdict, the opener, the inline comments and the non-human body list are unchanged.
- A `judgeTitle` the vocabulary guard refuses is a ledger field, so the existing ledger-rewrite recovery applies.
