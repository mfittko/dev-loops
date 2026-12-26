# 3911. A review of a human-authored PR renders its inline comments and its body like a person wrote them

## Status

Accepted, 2026-12-10 ([issue 3911](https://github.com/mfittko/dev-loops/issues/3911)).

Amends [ADR 3905](./3905-human-review-pending-opener.md) for the `--audience human` render mode that record rejected: the human mode below is selected by the author read, not by a flag, and no second poster exists. It also corrects the confirm-token claim of its Consequences: `--confirmed-preview` binds the write to the previewed submit mode and body, and `--interactive-confirm` still proves only the documented command shape (ADR 0054). Every other decision of that record stays in force, and that record changes only inside its `Status` section.

Amends [ADR 0335](./0335-human-style-review-submit.md) for decision 3 and its rejected re-rendering of the report: in the human mode a visible human part sits between the opener and the collapsed wrapper, and the poster renders it. Every other decision of that record stays in force, and that record changes only inside its `Status` section.

Amends [ADR 0138](./0138-gate-verdict-body-visibility-by-judge-disposition.md) for the human mode only: an `act` or unjudged folded finding also renders in the visible list, and the inline `Details` block is dropped. The visible-set rule of every other mode stays in force, and that record changes only inside its `Status` section.

Amended by [ADR 3918](./3918-human-review-severity-labels.md) for decision 2 (the inline labels, the severity emoji and the source of the problem and fix text) and decision 3 (the list item text, the place of a question and the rejected group of the collapsed block). Every other decision of this record stays in force.

Amended by [ADR 3157](./3157-amend-review-ledger-text.md) for decision 4 (the recovery for a hit in finding text). Every other decision of this record stays in force.

Amended by [ADR 4130](./4130-human-review-cluster-items.md) for decision 3 (the list item text: one item per judge cluster). Every other decision of this record stays in force.

Corrected 2026-12-23 ([issue 3917](https://github.com/mfittko/dev-loops/issues/3917)): in decision 2, a further merged member's problem sits in paragraph 1 and only its fix on the `**Suggested fix:**` line.

The author read of [ADR 3878](./3878-review-submit-command-and-author-default.md) and the confirm and preview rules of [ADR 0054](./0054-provable-interactivity-review-submit-modes.md) stay unchanged.

## Context

After ADR 3905 the review body of a human-authored PR opened with the opener, and the inline comments led with a severity word. The rest still used the ledger format. The author saw a `file:line` line that repeats the anchor, `**Fix:**` and a collapsed `Details` block that hid the failing case, body-only findings inside the collapsed block, a rejected list with rule ids and judge reasons, and the verdict and next-action lines of the gate report. The operator decided on 2026-12-09 on an inline layout (decision 1) and on a visible human part with one collapsed dev-loops block (decision 2).

Source: [issue 3911](https://github.com/mfittko/dev-loops/issues/3911).

## Decision

1. The human mode applies on `--gate review --submit pending` when the PR author read reports a human author or fails. This is the read that selects the human-style submit default (ADR 3878). The poster reads the author once, before it renders the body, and reuses the read for the inline layout and the result. A bot author, `draft_gate`, `pre_approval_gate`, `--submit comment --auto` and every other create path keep their format. No flag, second poster or ledger field is added.
2. An inline comment of the human mode is a bold lead label (`**blocking:**` for `high`, `**suggestion:**` for `medium`, `**nit:**` for `low` and `nit`, `**question:**` for `question`), the problem and one failing-case sentence in paragraph 1, a blank line, and `**Suggested fix:**` with the fix in paragraph 2. It has no `file:line` line, no severity emoji and no collapsed content. A text cut at its field cap is not rendered; the ledger keeps it. A failing case that holds a line break is a visible fenced block after paragraph 1; a one-line failing case stays a sentence. A merged comment adds each further member's problem and fix as plain sentences on the `**Suggested fix:**` line; the primary's `suggestion` block still renders after them. A line-anchored finding whose recommendation is exactly one fenced code block renders paragraph 2 as a `suggestion` block. The hidden header block and the finding markers keep the agent-facing data.
3. The body of the human mode is the opener (when one exists), the hidden line `<!-- dev-loops:human-review -->`, the list "A few more things" (every finding without an inline comment that the judge disposed `act` or left unjudged), the list "Later, not for this PR" (judge `defer`) and one collapsed `dev-loops review details` block at the end. A judge-rejected finding renders no text in the visible part and stays in the rejected list inside the block. The block holds today's mechanical body unchanged, so the pending-draft lookup, the field parser, the round read and the marker suppression read it as before. `wrapHumanReviewBody` keeps a body from the boundary line on and replaces only the opener.
4. A vocabulary guard, `assertHumanReviewVocabulary`, runs on every human-mode inline comment, the body and the body with the opener, before the preview and before any GitHub write. It scans the visible part only (the text before the collapsed block, without HTML comments, fenced blocks, code spans and link destinations). It refuses the words `judge`, `act`, `defer`, `reject`, `cluster`, `round`, `floor`, `unjudged`, `ledger` and `gate`, an angle name of the review operation's angle pool in a label form (in parentheses or directly before a colon), and a rule id registered in `skills/docs/required-rules.json`. The refusal names the matched text and carries a `recovery`: edit the opener file for a hit in the opener, or reword the finding, rewrite the ledger through `write-gate-findings-log.mjs` and rerun `--submit pending` for a hit in finding text.

Rejected: a model pass that rewrites finding text (not deterministic), a ledger field for replacement code (a schema change for one rendering rule), moving each metadata line into hidden comments (it changes the pending-draft lookup and hides the rejected list), a collapsed block in each inline comment (the hidden header block carries the data), a configurable vocabulary list (no reader needs it), and matching every angle name as a whole word (built-in names such as `scope` and `docs` are ordinary words).

## Consequences

The author reads a review that looks written by a person, and every body-only finding that needs action is visible without expanding anything. The guard fails closed, so a review of a PR about gates or rounds can be refused until a finding is reworded, and a configured angle name directly before a colon in plain prose is refused. The `suggestion` rule depends on the shape of the recommendation, and the collapsed block repeats the body-only findings that the visible part lists. A same-head dedup of an already submitted human-mode review is not provided: `findOwnSubmittedReview` matches the header at the body start only, as it does not match a review with an opener today. `close-gate-findings.mjs` reads the summary of a human-mode thread from its bold lead line. Revert by removing the human branch of the inline renderer, the human part and the guard.
