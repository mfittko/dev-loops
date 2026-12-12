# 3973. The merge wrapper moves the item to Done and startup claims the board card

## Status

Accepted, 2026-12-12 ([PR 3973](https://github.com/mfittko/dev-loops/pull/3973)).

Amends [0093](./0093-post-merge-steps-in-merge-wrapper.md) with a fourth post-merge step, the board Done move. Every other decision of that record stays in force.

## Context

When `.devloops` `tracker.board` configures a board, the board does not follow the work. A merged item moves to Done only when the orchestrator runs `reconcile-queue.mjs` by hand. `loop startup --claim` adds the assignee and makes no board call. `planReconcile` and the startup self-heal move only items that are already on the board. An issue filed outside `create-issue.mjs` never reaches the board, and `ready-for-review.mjs` moves a card only when the item is already present.

This violates `QUEUE-BOARD-SYNC-CONTINUOUS` in the projects queue contract. Source: [issue 3380](https://github.com/mfittko/dev-loops/issues/3380) (slice `lane`).

## Decision

1. Done move. `merge-pr.mjs` runs one more fail-soft post-merge step of ADR 0093. After a successful merge it moves each same-repo closing issue, or the PR when it closes none, to the Done column. It reports the result under `postMerge`. It never changes `ok`, `merged` or the exit code. The step has one deadline of 60 seconds, with the same shape as the startup claim of item 2: each gh call is killed at the time left, and no call starts after the deadline. A backoff retry runs with the time that was left when its first attempt started, so the merge step can end up to about 30 seconds after its 60 second deadline. This is an accepted residual (operator decision, 2026-12-12). The throttle-slot residual of item 2 applies too.
2. Startup claim. `loop startup` makes a best-effort board claim for a started lane: it adds the item when it is missing and moves it to In Progress. The claim is raced against the startup budget of 20 seconds (`STARTUP_RECONCILE_BUDGET_MS`), so the bundle is never delayed past the budget. A failure writes one stderr line and never blocks the lane (operator decision, 2026-12-12). The claim has one deadline of that budget: each board gh child is killed at the time left, and no call and no backoff retry starts after the deadline. The 30 second backoff wait always passes the 20 second deadline, so the retry is refused and the stderr line names the gh failure. Accepted residual: a gh call that waits for a gh-throttle slot can start after the deadline, and it then runs for at most the time that was left when it was called. A cut-off board write is idempotent, and the next `loop startup` repairs the card.
3. Catch-up with no stored state. The round-boundary `loop startup` of the same lane repeats the claim. The startup self-heal (`reconcileQueue`) or `queue reconcile` repeats the Done move. Both derive the repair from live GitHub state.
4. `ready-for-review.mjs` makes no board move. Startup owns the In Progress move.
5. A repo with no board configured runs every step as before, with no board call.

## Rejected alternatives

- A fail-closed startup claim. A GitHub Projects outage would block every lane start in a board-configured repo. The operator chose best effort with catch-up.
- A pending-sync file that records missed board writes for a later replay. The next round's `loop startup` and the startup self-heal derive the same writes from live GitHub state, so the file would add a second store with no new fact.
- A `planReconcile` move into In Progress. It needs reads that the reconcile does not make today, and the round-boundary `loop startup` already repeats the claim for every running lane.

## Consequences

Every sanctioned merge in a board-configured repo moves the merged item to Done without a manual step, and the manual Done paragraph in `merge-preconditions.md` is removed. Tests that drive the merge wrapper to a successful merge must stub the board move as they stub the other post-merge steps. A board outage can leave a card in the wrong column until the next round-boundary `loop startup` or the next reconcile repairs it. Startup pays the add and move cost once per started lane.
