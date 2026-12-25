# 3651. Close gate and review threads after a fix pass

## Status

Accepted — 2026-11-30 ([issue 3651](https://github.com/mfittko/dev-loops/issues/3651)).

Amended by [ADR 3852](./3852-fixed-act-close-accepts-carried-clean-angle.md): the fresh-round clause of the fixed-act close.

Amended by [ADR 4529](./4529-fixed-act-close-needs-a-pr-commit.md): a different head alone is not enough, the PR needs a commit of its own after the act head.

Amends [ADR 0291](./0291-fixer-focus-items-carry-reply-disposition-and-thread-binding.md) (the reply disposition, the reply note and the threadId binding are deleted).

Amends [ADR 0088](./0088-answered-judge-rejected-question-reject-close.md). That record says `close-gate-findings.mjs` reject-closes a judge-rejected `question` thread only after the thread carries an answer reply. This record drops the answer condition. The reject close of a medium, low or nit defect thread (ADR 0144) and the question handling of ADR 0345 stay as decided.

## Context

Fix passes left review threads open with no exit, and the operator closed them by hand. Two conditions in code caused it:

- The fixed-act close and the coordinator route to it accepted a prior act ledger only when its head was a strict git ancestor of the current head. After a rebase or force-push the old head is no ancestor, so the close never fired.
- The reject close skipped an unanswered judge-rejected question. A judge `reject` already rules the question out of scope, so an answer adds no evidence, yet the unanswered thread held gate close.

The gate fix order also posted no reply and resolved no thread. A fixed Copilot or human thread, and a gate act thread the fixer declined at an unchanged head, stayed open.

## Decision

- The fixed-act close accepts a prior act ledger whose head differs from the current head. The ancestry test is deleted. The fresh-round, current-ledger and act-disposition conditions stay. The reply says the head moved.
- The reject close resolves every judge-rejected question thread, answered or not, with the judge's rejection rationale. The answer-reply test and its automation-reply exclusions are deleted.
- The fixer handoff gains an optional `declined` array of `{ id, reason }`, with the thread id on a threads source and the fingerprint on an act-list source. No validator checks it.
- After the fixer joins, the coordinator runs `reply-resolve-review-thread.mjs` once per declined thread with `--disposition rejected`, and, on a threads source whose head moved, once per other thread of the captured read with `--disposition fixed`. A fixed gate act thread keeps closing through the fixed-act close.
- The operator focus fields `replyDisposition` and `replyNote`, and the threadId-bound focus item that carried them, are deleted with the verifier pin check that read them. They fed only a check that never ran for a gate fix order.

Rejected: a structured per-thread outcome record with a validator (it rebuilds the verifier that gate fix passes dropped), a fixer that resolves its own gate act threads (a wrong self-resolve could hide a defect from the next round), and a judge rerun at an unchanged head (the context writer refuses a same-head round).

## Consequences

A rebase no longer strands a fixed gate thread, and an unanswered rejected question no longer holds gate close. A thread the fixer declines at an unchanged head is closed by the coordinator reply. The coordinator reads the `declined` array without a check, so a malformed entry leaves a thread open for the operator to close.
