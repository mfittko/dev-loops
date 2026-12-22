# 3380. A grill-clean issue with a prio:0 or prio:1 label moves to Next Up

## Status

Accepted, 2026-12-12 ([issue 3380](https://github.com/mfittko/dev-loops/issues/3380)).

Amends [0023](./0023-board-queue-next-up-fail-closed-pickup.md) for its clause that promoting an item into Next Up is the deliberate prioritization step. Every other decision of 0023 stays in force, including the refinement gate at enqueue.

Amended by [4089](./4089-next-up-priority-order.md): a card that enters Next Up lands by its priority label, which replaces the `prio:0` move to the top in decision 1 and the manual `prio:1` order in the consequences.

Amended by [3710](./3710-priority-levels-config.md): the label names in decision 1 come from the `.devloops` `priorities` key; the default levels keep the behavior.

## Context

On 2026-12-12 Next Up was empty while four issues were grill-clean. No code path moved a grill-clean issue to Next Up, and no status read reported a short Next Up. Cards with no Status also existed, because `add-queue-item.mjs` adds a card and sets its Status in two separate mutations, and a card added in the GitHub UI has no Status. Source: [issue 3380](https://github.com/mfittko/dev-loops/issues/3380) (slice `queue`).

ADR 0023 names the move into Next Up the deliberate prioritization step. In practice the orchestrator did that step by hand and missed it.

## Decision

1. The operator's `prio:0` or `prio:1` label plus a grill-clean state is the prioritization step into Next Up. After `comment-issue.mjs` posts a grill results comment, it moves a grill-clean `prio:0` or `prio:1` issue to Next Up, and adds the card when it is missing. A card in In Progress, Done or On hold does not move. A `prio:0` card then moves to the top of Next Up. An issue with `prio:2`, `prio:3` or no priority stays where it is.
2. The step is best effort. A board failure writes one stderr line and never fails the comment post.
3. The refinement gate (`QUEUE-ENQUEUE-REFINEMENT-GATE`) and the spec-change check of ADR 0281 still apply, because the step goes through `add-queue-item` and `move-queue-item`.
4. Every card carries a Status. `add-queue-item` sets the requested Status on an already-present card that has none, and `planReconcile` moves an open card with no Status to the park column.
5. Next Up is refilled to 6 items when it holds 2 or fewer. `loop-queue-status` prints the refill line.

## Rejected alternatives

- A new `queue promote` command. `comment-issue.mjs` already sees the results comment, so one call there covers every grill that posts one.
- Config keys for the low-water mark and the refill target. Nothing asks for a per-repo value.

## Consequences

A grill-clean `prio:0` or `prio:1` issue reaches Next Up without a manual step, so the queue driver sees it. An issue that is already grill-clean and posts no results comment still needs the conductor to run `queue add --next-up` or `queue move`. The order among `prio:1` items stays manual.
