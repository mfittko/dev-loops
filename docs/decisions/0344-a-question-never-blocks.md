# 0344. A question-severity gate finding never blocks

## Status

Accepted — 2026-11-30 ([issue 3723](https://github.com/mfittko/dev-loops/issues/3723)).

Amends [ADR 0343](./0343-operator-decision-sticks.md): a question cluster takes an operator defer like any other cluster. Amends [ADR 0251](./0251-soft-round-cap.md), as amended by [ADR 0288](./0288-open-act-list-routes-to-the-fixer.md) and [ADR 0322](./0322-cap-brakes-and-the-scoped-final-round.md): a `question` act item leaves the cap-round blocker list. Amends [ADR 0271](./0271-body-only-cap-round-exit.md), as amended by [ADR 0294](./0294-converged-draft-gate-record-carries-from-its-fixer-commit.md) and [ADR 0332](./0332-body-only-exit-at-any-draft-round.md): a `question` PR-body item leaves the body-only `blocked_item` list. The records stay unedited.

## Context

`pastCapBlockers` treated every open `question` act item as a cap-round blocker. The emitter runs that check before it applies the operator focus decisions, so a `defer:` or `reject:` decision never cleared it. On PR 3720 (issue 1963) a cap round with one question and two `medium` fix items had no emitter route. The same branch blocked the `pre_approval_gate` cap round and the verdict poster, and the judge layer forbade a `defer` on a question. An unanswered question also held gate close.

## Decision

The operator decided on 2026-11-30: a question-severity gate finding never blocks anything. At the cap round and in every other round, on `draft_gate` and on `pre_approval_gate`, the round proceeds with the fix items. A question becomes a decision for the operator in the coordinator hand-back. An operator focus decision (`defer` or `reject:`) closes it. Without one, it stands as `defer`.

`applyJudgeDispositions` turns a judge `act` on a cluster whose members are all `question` into `defer`, with the judge title and detail as the `followUpDraft`. An operator `reject:` repeat (ADR 0343) still takes `reject` first. The ledger, the act list and the verdict treat the question as a deferral, so it never reaches the fixer, and an act list that held only questions is empty and composes `clean`.

The branches that treated `question` as blocking or never deferred are deleted: the `question` term of `pastCapBlockers`, `question` in `neverDeferredSeverity` (which also removes the ADR 0343 guard that kept a question cluster at `act` on a prior operator defer), `question` outside the allowlist of `isBlockedActItem`, the `question` checks in the deferral-violation scan, the deferral close target selection and the fixed-act close of `close-gate-findings.mjs`, and the `question` stamp strip of `buildNonLocatableFindingMarker`.

`judge-pass.mjs` returns the optional `questions[]` (`{ fingerprint, summary }` for each question finding the round disposes `defer`). The gate coordinator returns it in the round result. The dev-loop coordinator reports each entry in its hand-back as an operator decision and does not stop the lane.

## Consequences

A question never stops a lane. The operator sees each question in the hand-back and closes it with a `defer` or `reject:` decision. The judge-rejected question reject-close (ADR 0088), the visibility rule and `GATE-EXEC-CAP-BRAKES` stay as they are. Act lists judged before this change keep their `act` question until a judge-pass rerun applies the coercion.
