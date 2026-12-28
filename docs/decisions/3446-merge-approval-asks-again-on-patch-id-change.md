# 3446. The merge approval question repeats only when the patch-id changes

## Status

Accepted — 2026-12-07 ([issue 3446](https://github.com/mfittko/dev-loops/issues/3446)).

Amends [0315](0315-ask-dialog-merge-approval-record.md): it states when the orchestrator asks the approval question again.

## Context

The main-agent contract told the orchestrator to ask again after any head change. The readers (`filterAskApprovalComments` in `packages/core/src/github/ask-merge-approval.mjs` and `verifyFreshHumanApproval` in `packages/core/src/loop/merge-approval.mjs`) already keep a record or marker whose patch-id equals the current patch-id across a head change. A clean base merge therefore needed no new answer.

## Decision

After a head change, the orchestrator asks the question again only when the patch-id also changed, or when the approved question or the current `merge-pr.mjs --check` output carries no patch-id.

## Consequences

A clean base merge keeps the approval and costs no operator question. A record or check without a patch-id still matches by head only. The readers and the hook do not change.
