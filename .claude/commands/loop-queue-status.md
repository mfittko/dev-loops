---
description: "Show the dev-loop queue board grouped by column."
argument-hint: ""
---
<!-- GENERATED from commands/loop-queue-status.command.md by scripts/claude/generate-claude-assets.mjs — do not edit; edit the source and regenerate. -->

Show the dev-loop queue board. Takes no arguments; if `$ARGUMENTS` is non-empty, ignore it. `<owner/repo>` resolves from the git remote at invocation, same as the other loop commands, and the project is auto-resolved from `.devloops` — never pass `--project`.

1. Run `dev-loops-run scripts/projects/list-queue-items.mjs --repo <owner/repo> --summary`. This is the sanctioned grouped-by-column path: it emits `{ ok, groups: { "<Status>": { count, items } } }` in board column order. Do not re-implement client-side grouping and do not pipe flat output through inline parsers.

2. Render the result human-readably (not raw JSON). Walk `groups` in the order they are returned (board column order — Backlog, Next Up, In Progress, Done). For each column, print the column name with its count, then one line per item as `#<number> <title>`. Example:

   ```
   Backlog (2)
     #1035 Add loop-enqueue and loop-queue-status commands
     #1042 Fix article layout
   Next Up (0)
   In Progress (1)
     #1041 Align nav/wrap/prose widths
   Done (3)
     ...
   ```

3. For each item in the In Progress column, run `dev-loops-run cli/index.mjs loop info --issue <issueNumber> --json --jq '.lane'` (use `--pr <prNumber>` when the item has no issue) and, when `stale` is true, print `  Stale lane: no activity for <ageMinutes> min. Resume: <resume>` under the item. For each item in the On hold column (the `.devloops` `queue.statusColumns.on_hold` value, else `On hold`), run `dev-loops-run cli/index.mjs loop info --issue <issueNumber> --json` (use `--pr <prNumber>` when the item has no issue) and print `  Next: <nextAction>. Last activity: <ageMinutes> min ago` under the item. `<nextAction>` is `.gate.nextAction` for a PR item. For an issue item whose result has a non-null `.linkedPr`, also run `dev-loops-run cli/index.mjs loop info --pr <.linkedPr.number> --json` and use its `.gate.nextAction`. Use `.startup.nextAction` only for an issue with no open PR. `<ageMinutes>` is `.lane.ageMinutes` of the item's first `loop info` result. Print `unknown` for a missing value. Do not check items in other columns. This check reports only: it never resumes a lane.

4. Next Up refill. The low-water mark is 2 and the refill target is 6. When a board is configured and the Next Up count is 2 or fewer, print one line: `Refill due: Next Up holds <n> items (low-water mark 2). Grill and promote Backlog items until Next Up holds 6.` Print no such line at 3 or more items, and none when no board is configured.

5. If every column is empty (all counts `0`), print `Queue is empty.` instead of a list.
