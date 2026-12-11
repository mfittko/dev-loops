# 3876. A main-session review round goes through the dev-loop coordinator

## Status

Accepted — 2026-12-07 ([issue 3876](https://github.com/mfittko/dev-loops/issues/3876)).

Amends [0112](0112-gate-coordinator-agent-joins-the-agent-taxonomy.md) for its line "Every other caller, including the main session, is allowed."

Amended by [3878](3878-review-submit-command-and-author-default.md): the coordinator drafts the opener only at the pending result's openerPath, which a human-authored PR alone carries.

Amended by [2482](2482-every-persona-pulls-one-work-order.md): the main session dispatches the coordinator as the pointer of a fresh coordinator work order, and `--auto` travels in its typed `startup` field, not in the dispatch prompt.

This record leaves ADR [0116](0116-dev-loop-keeps-pre-pr-and-delta-review-dispatches.md) (amended by ADR [0179](0179-judge-in-standalone-review.md) and ADR [0267](0267-short-dispatch-pointer-and-launcher-fixer-agent-type.md)), ADR [0179](0179-judge-in-standalone-review.md) (amended by ADR [0183](0183-judge-owns-every-disposition-verdict-and-next-action.md) and ADR [0267](0267-short-dispatch-pointer-and-launcher-fixer-agent-type.md)), ADR [0129](0129-claude-code-gate-join-is-wait-for-units.md) (amended by ADR [0292](0292-run-id-from-worktree-run-context-and-join-heartbeat.md)) and ADR [0054](0054-provable-interactivity-review-submit-modes.md) unchanged.

## Context

Issue 3876 records that `/loop-review` in the main session loaded the `review` skill, which let the main session run the round itself: context build, fan-out, fan-in, judge and post. The round had no coordinator-owned run state. The Agent guard constrained only the `dev-loop` and `gate-coordinator` callers, and ADR 0112 allowed every other caller.

## Decision

- In the main session the `review` skill dispatches the `dev-loop` coordinator for `loop startup --pr <n> --review`, with `--auto` stated in the dispatch prompt when given (`loop startup` takes no `--auto`), and waits for its hand-back.
- The coordinator runs the route as before: one `gate-coordinator` round through the ledger write, Phase 3.5, the durable ledger write and the post. With `--auto` it posts `--submit comment --auto`. Without `--auto` it posts `--submit pending`, drafts the human-style opener file under `tmp/` and, on an interactive run, hands back the pending review URL, the opener path and the exact submit command.
- On an interactive run the main session keeps only Phase 4. It asks the operator the submit choice and runs the one `upsert-checkpoint-verdict.mjs --gate review ... --submit <mode>` re-run that the hand-back names, with `--interactive-confirm` where Phase 4 requires it. The coordinator has no question tool, and a relayed answer is not operator consent.
- `decideAgentDispatch` denies a main-session dispatch (`agent_type` absent, null or empty) to `review` or `judge` whose prompt names `pull-work-order` and carries a work-order ref token or an execution identity token (the ADR 0116 predicate). The target type is compared after `normalizeAgentType`. The rule reads no execution index and carries no ADR 0179 standalone-judge exemption. The deny reuses `GATE_COORDINATOR_REQUIRED` with a main-session reason and the compliant form "dispatch the `dev-loop` coordinator with `loop startup --pr <n> --review`". No new deny id exists.
- A prose-briefed main-session `review` or `judge` dispatch stays allowed. It cannot pull a gate unit, so it cannot produce a gate-round result.

## Consequences

Every standalone review runs with coordinator-owned run state. Pi is unaffected: it has no Agent hook, and its main agent already dispatches the `dev-loop` subagent for all dev-loop work. The deny is a pure decision and writes no file.

The rule assumes Claude Code sends `agent_type` for every subagent dispatch. A payload without it is read as the main session.

Residuals:

- A ref or identity assembled at runtime evades the prompt shape check, as under ADR 0116. The digest-verified pull stays the integrity boundary.
- An `agent_type` made only of whitespace counts as a named caller and is not denied. This is an operator decision of 2026-12-07. Claude Code never sends such a value.
- The rule applies no case or whitespace folding to the target type.
- When `DEVLOOPS_AGENT_OVERRIDES` names `review` or `judge`, a main-session namespaced pull (`dev-loops:review`) is first denied with `AGENT_OVERRIDE_NAMESPACED_DISPATCH`. The bare retry is then denied with `GATE_COORDINATOR_REQUIRED`. This costs one extra dispatch.
- The rule covers only the `review` and `judge` targets. A main-session `general-purpose` dispatch, or an Agent call without `subagent_type`, that carries a pull is allowed, as under the dev-loop rule.
- A prose `review` or `judge` brief that names `pull-work-order` and quotes a ref or identity token is denied like a pull. Rewrite the brief without the token.
