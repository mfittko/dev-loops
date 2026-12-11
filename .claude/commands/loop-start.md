---
description: "Start a dev loop on a GitHub issue."
argument-hint: "<issue>"
---
<!-- GENERATED from commands/loop-start.command.md by scripts/claude/generate-claude-assets.mjs — do not edit; edit the source and regenerate. -->

Run the `dev-loop` skill with the public intent `start dev loop on issue $ARGUMENTS`. Resolve authoritative state first, then route through the deterministic internal strategy. Do not pick an internal strategy name yourself. The main session dispatches the `dev-loops:dev-loop` coordinator (`dev-loop` inside the dev-loops repo itself) to run it. The main session runs no gate, fixer or reviewer step. Before the initial dispatch the main session runs `dev-loops-run cli/index.mjs gate resolve-role --role dev-loop --harness claude`, emits the coordinator work order with `dev-loops-run scripts/loop/emit-coordinator-work-order.mjs --entry fresh --harness claude --repo <owner/name> --issue <issue>`, with `--lightweight` added when the request names it, and dispatches its printed `dispatchPayload` unchanged per `MAIN-CLAUDE-DISPATCH-MODEL` in [Main Agent Contract](../skills/docs/main-agent-contract.md). A prose dispatch is denied.
