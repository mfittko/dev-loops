# 3852. The fixed-act close accepts an angle carried clean from a later head

## Status

Accepted, 2026-12-06 ([issue 3852](https://github.com/mfittko/dev-loops/issues/3852)).

Amends [ADR 3651](./3651-close-gate-threads-after-a-fix-pass.md) for the fresh-round clause of the fixed-act close only. Every other decision of that record stays in force, and that record changes only inside its `Status` section.

Amended by [ADR 3998](./3998-verify-prior-pre-approval-acts-on-draft.md): prior pre-approval code-act threads can be verified on a draft.

Amended by [ADR 4532](./4532-low-only-draft-round-exits-with-the-converged-post.md): the low-only draft exit closes accepted low and nit threads without a later review round.

Amended by [ADR 4529](./4529-fixed-act-close-needs-a-pr-commit.md): a different head alone is not enough, and the close also reads git for a PR commit after the act head (decision 6).

Amended by [ADR 4802](./4802-inline-round-records-checked-act-threads.md): an inline round closes a thread on its own record for that thread, with no provenance (decisions 1 and 6).

## Context

ADR 3651 keeps the fresh-round condition of the fixed-act close: the current round must have reviewed the thread's angle fresh. A `findings_present` verdict post runs no close. The clean round is the only round whose verdict post runs the close.

On PR 3846 the clean round carried the input-validation angle from an earlier head (`carriedFromHead`, `carriedVerdict: clean`). That angle had run fresh or been carried clean at a head after the act round. The close skipped the thread, `pr ready-for-review` refused, and no agent route led out, because the classifier denies `close-gate-findings.mjs` for agents. The operator resolved the thread by hand.

Source: [issue 3852](https://github.com/mfittko/dev-loops/issues/3852).

## Decision

1. The fixed-act close accepts an angle reviewed fresh in the current round, or carried with `carriedVerdict: clean` from a head other than the act ledger's head.
2. The review head of an angle is the current head for a fresh angle and `carriedFromHead` for a carried angle. The pass runs the existing newest-act-ledger check against the review head and also against the current head.
3. The current-ledger and act-disposition conditions stay. A thread whose fingerprint the current ledger carries, or whose newest ledger carrying it sits at the review head or at the current head, stays open.
4. The close accepts a carried head only in the form of a full 40- or 64-hex SHA. A fresh entry for the same angle wins over a carried entry.
5. The fixed-act reply names the review head as the head whose round did not raise the finding again.
6. The close reads ledger evidence only. It reads no fixer handoff record and checks no fix-commit containment.
7. The `pr ready-for-review` refusal names the close that the next clean gate verdict post runs through the dev-loop gate route, and no manual `close-gate-findings` run.

Rejected: a close keyed on the fixer handoff record (an ephemeral claim of the fixer that adds no evidence beyond a clean review at a later head), a close on `findings_present` posts (it changes the post contract and does not help when the clean round carries the angle), and an agent-runnable `close-gate-findings` command (it routes around the classifier denial and leaves the skip in place).

## Consequences

A clean round that carries a fixed act thread's angle clean from a later head closes the thread without an operator hand-resolve. A carried angle that was not clean, or whose carried head is the act head, still leaves the thread open.
