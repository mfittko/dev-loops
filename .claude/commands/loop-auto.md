---
description: "Run an autonomous dev loop on a GitHub issue until the human approval checkpoint."
argument-hint: "[issue]"
---
<!-- GENERATED from commands/loop-auto.command.md by scripts/claude/generate-claude-assets.mjs — do not edit; edit the source and regenerate. -->

Run the `dev-loop` skill with the public intent `auto dev loop on issue $ARGUMENTS`, or (bare) the board's resolved target. Resolve authoritative state first, then continue autonomously through the routed loop until a stop condition or the human approval checkpoint. Do not pick an internal strategy name yourself. The main session dispatches the `dev-loops:dev-loop` coordinator (`dev-loop` inside the dev-loops repo itself) to run it. The main session runs no gate, fixer or reviewer step. Before the initial dispatch the main session runs `dev-loops-run cli/index.mjs gate resolve-role --role dev-loop --harness claude`, emits the coordinator work order with `dev-loops-run scripts/loop/emit-coordinator-work-order.mjs --entry fresh --harness claude --repo <owner/name> --issue <n> --auto` (with an argument) or `... --pr <n> --auto` (bare, when the resolved target is a PR) and dispatches its printed `dispatchPayload` unchanged per `MAIN-CLAUDE-DISPATCH-MODEL` in [Main Agent Contract](../skills/docs/main-agent-contract.md). A prose dispatch is denied.

- With an argument (`$ARGUMENTS` is an issue number): `<n>` is `$ARGUMENTS` unchanged, passed as `--issue <n>`. It does not read the board.

- Bare (no `$ARGUMENTS`): an unattended start pulls assignments from the top of the board, per `QUEUE-LIVE-PICKUP-SOURCE` <!-- rule-ref: QUEUE-LIVE-PICKUP-SOURCE --> (owned by `skills/docs/projects-queue-contract.md`). Run, in order:
  1. `dev-loops-run scripts/projects/reorder-queue-item.mjs by-priority --repo <owner/name>` — sorts Next Up by `QUEUE-NEXT-UP-PRIORITY-ORDER` <!-- rule-ref: QUEUE-NEXT-UP-PRIORITY-ORDER --> so a later label change is restored before pickup.
  2. `dev-loops-run scripts/projects/resolve-active-board-item.mjs --repo <owner/name> --next-up` — ignores In Progress and resolves the Next Up HEAD (claims an unassigned item as today; skips items of other people).
  When either command fails (a non-zero exit, or `{ ok: false, ... }`), print the reason and start nothing — except that in a headless/`--auto` session, before idling on an empty Next Up, run the dev-loop skill's [Headless auto-refine of parked un-refined items](../skills/dev-loop/SKILL.md#headless-auto-refine-of-parked-un-refined-items) sub-loop first. `<n>` is the resolved `target.number`, passed as `--issue <n>` when `target.kind` is `issue` and `--pr <n>` when `target.kind` is `pr`, so the dispatch carries the concrete target instead of re-resolving board state. Start the next lane only after the previous target left Next Up.

An operator who runs lanes unattended schedules a recurring prompt in the harness, about every 60 minutes, that runs the queue status command (`/dev-loops:loop-queue-status`, or `/loop-queue-status` in the dev-loops repo itself) to surface stale lanes. dev-loops ships no watchdog and no scheduler.
