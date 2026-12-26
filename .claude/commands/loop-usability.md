---
description: "Run a usability study of one flow in the running app with persona testers."
argument-hint: "<pr|branch> --flow <name> [--personas N]"
---
<!-- GENERATED from commands/loop-usability.command.md by scripts/claude/generate-claude-assets.mjs — do not edit; edit the source and regenerate. -->

Invoke the `usability` skill with `$ARGUMENTS`. Parse the argument list before acting:

1. **Argument parsing (fail-closed):**
   - The first token is the target. An integer or a PR URL is a PR number. Any other token is a branch name.
   - `--flow <name>` is required. `--personas <N>` is optional and `N` is a positive integer.
   - If the target or `--flow` is missing, print `Error: usage is <pr|branch> --flow <name> [--personas N].` and stop without mutating anything.
   - Any other flag produces `Error: unrecognized flag '<flag>'.` and stops. Any extra word that is not a flag produces `Error: unexpected word '<word>'. Put a flow name with spaces in quotes.` and stops.

2. **Route to the `usability` skill** with the parsed target, flow and persona count. The skill owns the whole study.

**Usage:** `/dev-loops:loop-usability <pr|branch> --flow <name> [--personas N]` (or `/loop-usability <pr|branch> --flow <name> [--personas N]` in the dev-loops repo itself)

**What it does:** persona testers try to reach a goal in the running app with no step instructions. The route writes one schema-valid report per tester, and one judge verifies, ranks and routes the findings. A redesign finding seeds a spike and holds implementation on the linked issue until the spike exits. The study runs on request, blocks no transition and writes no product code.
