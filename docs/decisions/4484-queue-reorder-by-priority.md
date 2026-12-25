# 4484. An unattended start sorts Next Up by priority before it picks the top

## Status

Accepted, 2026-12-25 ([issue 4484](https://github.com/mfittko/dev-loops/issues/4484)).

Amends [4089](./4089-next-up-priority-order.md) decision 6: a relabeled card keeps its place only until the next `queue reorder by-priority`, not indefinitely.

## Context

The operator required on 2026-12-24 that an unattended start always pull assignments from the top of the list, and that the top priority always stay on top. `commands/loop-auto.command.md` took an issue number with no rule that an unattended start must take that number from the board: on 2026-12-24 a scheduled assignment check started issue 2526 because it was the newest assignment, although issue 4437 was the one to take first. Separately, `scripts/projects/resolve-active-board-item.mjs` read `In Progress` first and failed closed on more than one item; on 2026-12-25 this repository's board held 15 `In Progress` cards, so the command could not reach Next Up, although its Next Up scan already worked by position and skipped items of other people. ADR 4089 places a card by its priority label only when it enters Next Up; a later label change does not reposition it. Source: [issue 4484](https://github.com/mfittko/dev-loops/issues/4484).

## Decision

1. `queue resolve-active --next-up` ignores `In Progress` and calls the existing `resolveNextUpHead`. An unattended start may still claim an unassigned item.
2. `queue reorder by-priority` sorts the Next Up cards of the `--repo` repository by the ranks of `QUEUE-NEXT-UP-PRIORITY-ORDER`, with the labels from the `.devloops` `priorities` key and the configured Next Up column. Cards of equal rank keep their order. It writes through the existing `executeReorder("order", ...)` path, and only when the column is out of order.
3. `/loop-auto` without a number runs `queue reorder by-priority`, then `queue resolve-active --next-up`, and dispatches the returned issue or PR with `--auto`. A number from the operator still wins, and Pi keeps passing a number.
4. `.devloops` of this repository sets `queue.statusColumns.on_hold: "On hold"`. With the key set, the existing hand-back check moves a lane that waits for an approval or an answer out of `In Progress`, and the next startup of the lane moves it back.
5. This amends ADR 4089 decision 6: a relabeled card keeps its place only until the next `queue reorder by-priority` runs, which restores the order, keeps the order within a priority and undoes a manual order across priorities.

Rejected alternatives:

- Pickup that first counts the viewer's own `In Progress` items. With several lanes at work the viewer owns several such items, so pickup would still fail closed.
- Pickup that tells live, stale and parked lanes apart. Claim records are local to one checkout and exist per PR, so the answer would be a guess.
- The sort inside `queue reconcile`. That command also moves an idle `In Progress` card with an open PR to Next Up, and an unattended start would then take a lane that waits for approval.
- The sort in `loop startup` or on each label write. An unattended start needs the order only right before pickup.
- A sort in memory at pickup, with no board write. The board would then show another order than the one that pickup uses.
- A project view sorted by priority. A view does not change the item position, and pickup reads the position.
- An algorithm with the fewest position writes. Next Up holds about 6 cards.

## Consequences

An unattended start always takes the top-ranked Next Up item it may claim, and a stale `In Progress` column no longer blocks pickup. The conductor runs `queue reorder by-priority` after it changes the priority label of a `Next Up` card, instead of relying on placement-time order alone. A crash or a failed position write during the sort is safely recoverable: re-running `queue reorder by-priority` completes the order, because the sort stores no state.
