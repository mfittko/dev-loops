---
description: "Run an autonomous dev loop on a GitHub issue until the human approval checkpoint."
argument-hint: "<issue>"
---
<!-- GENERATED from commands/loop-auto.command.md by scripts/claude/generate-claude-assets.mjs — do not edit; edit the source and regenerate. -->

Run the `dev-loop` skill with the public intent `auto dev loop on issue $ARGUMENTS`. Resolve authoritative state first, then continue autonomously through the routed loop until a stop condition or the human approval checkpoint. Do not pick an internal strategy name yourself. The main session dispatches the `dev-loops:dev-loop` coordinator (`dev-loop` inside the dev-loops repo itself) to run it. The main session runs no gate, fixer or reviewer step. Before the initial dispatch the main session runs `dev-loops-run cli/index.mjs gate resolve-role --role dev-loop --harness claude`, emits the coordinator work order with `node <dev-loops-package-root>/scripts/loop/emit-coordinator-work-order.mjs --entry fresh --harness claude --repo <owner/name> --issue <issue> --auto` and dispatches its printed `dispatchPayload` unchanged per `MAIN-CLAUDE-DISPATCH-MODEL` in [Main Agent Contract](../skills/docs/main-agent-contract.md). A prose dispatch is denied.

An operator who runs lanes unattended schedules a recurring prompt in the harness, about every 60 minutes, that runs the queue status command (`/dev-loops:loop-queue-status`, or `/loop-queue-status` in the dev-loops repo itself) to surface stale lanes. dev-loops ships no watchdog and no scheduler.
