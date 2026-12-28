# 4089. A card that enters Next Up lands by its priority label

## Status

Accepted, 2026-12-15 ([issue 4089](https://github.com/mfittko/dev-loops/issues/4089)).

Amends [3380](./3380-grill-clean-prio-label-promotes-to-next-up.md) for decision 1, where a `prio:0` card moves to the top of Next Up, and for the consequence that the order among `prio:1` items stays manual. Every other decision of 3380 stays in force.

Amended by [3710](./3710-priority-levels-config.md): the label names in decision 1 come from the `.devloops` `priorities` key, which replaces the rejected alternative of a config key for the priority labels; the default levels keep the behavior.

Amended by [4484](./4484-queue-reorder-by-priority.md) for decision 6: a relabeled card keeps its place only until the next `queue reorder by-priority`, which restores the order.

## Context

ADR 3380 moved a grill-clean `prio:0` card to the top of Next Up and left the order of `prio:1` cards manual. Cards with `prio:2`, `prio:3` or no label entered Next Up in arrival order, and the queue driver picks Next Up by position. The priority labels the operator sets therefore did not order the queue, and a newly promoted `prio:0` card pushed an older `prio:0` card down. Source: [issue 4089](https://github.com/mfittko/dev-loops/issues/4089).

## Decision

1. Every write that sets a card's Status to Next Up places the card by its priority label. The ranks are `prio:0`, `prio:1`, `prio:2`, `prio:3`, then no priority label. A card with several priority labels takes the highest.
2. The card lands after the last other same-repository Next Up card of the same or a higher rank. When no such card exists it goes to the top. Arrival order therefore holds inside a priority.
3. The placement lives in one helper, `packages/core/src/projects/next-up-placement.mjs`. `queue add` and the core move call it after the Status write. The grill results comment, `queue sync-status`, `queue reconcile` and the tracker adapter reach it through those two sites, and the comment makes no separate `move-to-top` call.
4. A write that leaves the Status unchanged, and a write into any other column, makes no position mutation.
5. The placement is best effort. A board read or position failure keeps the Status write, does not fail the command and reports `placement: { ok: false, reason, recovery }` on the `queue add` result and the core move result. The grill results comment reports the reason on stderr. `queue reconcile` and the tracker adapter do not surface it. The `recovery` value is an `operator:` action that names `queue reorder`, and the reason names `queue reorder` as the manual fix.
6. A label change after promotion does not reposition a card, and `queue reconcile` does not repair a misordered Next Up.

The rule is `QUEUE-NEXT-UP-PRIORITY-ORDER` in `skills/docs/projects-queue-contract.md`.

## Rejected alternatives

- A config key for the priority labels or their order. Nothing asks for a per-repo value.
- Repositioning on a label change. The labels are the operator's input at promotion time, and a later move would surprise the queue order.
- A check for misordered cards in `queue reconcile` or the queue driver. A wrong order is a position fix, and `queue reorder` already does it.

## Consequences

A grill-clean `prio:0` card lands below the existing `prio:0` cards, so the queue order follows priority and then arrival. A placement failure leaves the card at its previous board position until the operator runs `queue reorder`. The placement adds one board read and one position mutation to each write into Next Up.
