# 4048. A promotion into Next Up claims an unassigned issue and refuses another human's issue

## Status

Accepted, 2026-12-14 ([issue 4048](https://github.com/mfittko/dev-loops/issues/4048)).

Amends [0033](./0033-single-contributor-ownership-fail-closed.md) for its clause that claiming is "a deliberate act surfaced in the fail-closed message rather than an implicit side effect". Promotion into Next Up now claims an unassigned issue. Every other decision of 0033 stays in force. This record cites [0042](./0042-ownership-gate-scoped-to-code-changing-strategies.md) and [3380](./3380-grill-clean-prio-label-promotes-to-next-up.md) and amends neither.

## Context

An issue could enter Next Up with no assignee. Its first coordinator then stopped, because `loop startup` fails closed on an unassigned issue and a coordinator may not claim on an agent's word. On 2026-12-14 this stopped one lane, and three Next Up issues were assigned by hand.

The Next Up board moves (`queue add --next-up`, `queue move --to-column "Next Up"` and the grill results comment of ADR 3380) read no assignees, so they also moved an issue that another human owned. The ownership gate of ADR 0033 and ADR 0042 protects the code-changing strategies and not the board. Source: [issue 4048](https://github.com/mfittko/dev-loops/issues/4048).

## Decision

The operator decided on 2026-12-14 in the v1.2.0 orchestration session:

1. Promoting an issue into Next Up assigns the operator (`@me`) in the same step when the issue has no assignee. The assignee write runs before the Status mutation.
2. An issue assigned to another human, alone or alongside the viewer, is never changed by the loop at the promotion seam. The refusal has code `ASSIGNED_TO_OTHER` and, for `queue add` and `queue move`, exit code 4, names every other assignee, and names the read-only review route as the recovery. It makes no assignee, board, label or body write and no park-column divert.
3. The check sits directly after the refinement gate in `add-queue-item.mjs` and in the core move. The grill results comment and `queue reconcile` reach it through those two sites. `queue reconcile` reports a refusal as one `ok: false` row and continues. By the operator decision of 2026-12-15, `queue sync-status` to Next Up is also a covered site. It reports a refusal as a skipped result with code `ASSIGNED_TO_OTHER`, exit code 0 and no board write.
4. The scope is the promotion seam only. Issue 4049 covers grill rewrites and label or body edits.

A `copilot-swe-agent` assignee classifies the issue as Copilot-owned also when a human is co-assigned, because the promotion check reuses the shared classifier of ADR 0033. That issue moves with no assignee write and no viewer login read.

The rule is `QUEUE-NEXT-UP-OWNERSHIP` in `skills/docs/projects-queue-contract.md`. Answers to the three questions of `PURPOSE-GUIDANCE-FIRST` for the refusal:

- Harm: the loop moves or claims another human's board card without notice.
- Recovery: the agent switches to a read-only review route, or asks the assignee.
- Guidance alone: not enough. The later gates stop code work but do not undo a board move, and the operator made this an authorization boundary.

## Rejected alternatives

- A check in each of the three entry points. `comment-issue.mjs` and reconcile both route through the core move, so three copies would drift from the core.
- A post-claim re-read with the tiebreak of `resolve-active-board-item.mjs`. The startup ownership gate already fails closed on a contested issue.
- A new exit code. Exit 4 already means "this issue may not enter the pickup column".
- A park-column divert of a foreign issue under `--auto`. The divert is a board write on a foreign issue.
- `DEVLOOPS_OWNERSHIP_BYPASS` at the promotion sites. The bypass of ADR 0033 covers read-only inspection, and a promotion writes.

## Consequences

An issue in Next Up has an owner, so the first coordinator no longer stops on a missing assignee. The claim and the board write are two calls, so two concurrent promotions of one unassigned issue can co-assign two humans. The startup ownership gate then fails both closed, which is the accepted residual of ADR 0033. An issue that already sits in Next Up is not backfilled.
