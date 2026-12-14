# 3884. A Pi reviewer denial carries one recoverable marker, and a blocked unit stops the round as units_stalled

## Status

Accepted — 2026-12-08 (https://github.com/mfittko/dev-loops/pull/3888)

Amended by [3909](./3909-same-round-unit-recovery.md): D-C recovery of a receipt-less, blocked or result-less unit runs in the same round.

## Context

A denied command can stop a reviewer before it records a result and strand a review round. [Issue 3884](https://github.com/mfittko/dev-loops/issues/3884) tracks the problem. [PR 3888](https://github.com/mfittko/dev-loops/pull/3888) has a saved round with two verified dispatch units and one missing unit.

The first attempt on PR 3888 parsed an already denied shell chain to choose a retry hint. The [operator's PR 3888 comment](https://github.com/mfittko/dev-loops/pull/3888#issuecomment-7528451180) asks to separate the permission decision from the recovery decision and not to extend the shell grammar.

The operator decisions are the [denial boundary](https://github.com/mfittko/dev-loops/issues/3884#issuecomment-7523926406), the [bounded recovery decision](https://github.com/mfittko/dev-loops/issues/3884#issuecomment-7524340728), the [approval decision](https://github.com/mfittko/dev-loops/issues/3884#issuecomment-7524366818) and the [ownership clarification](https://github.com/mfittko/dev-loops/issues/3884#issuecomment-7524684146). The operator settled the boundary of this slice through the ask tool on 2026-12-08.

## Decision

- D-A. The Pi read-only guard parses no shell chains. The chain parser and the chain mode of `tokenize` leave `extension/readonly-role-gate.ts`, and the guard keeps its existing allow and deny decisions.
- D-B. Every Pi denial for the reviewer role ends with exactly one `REVIEW_READ_BOUNDARY` marker. The compliant form: the command stays denied; take the next read from the work order's pinned evidence with the native read tool; if no authorized read remains, return a typed blocked result that quotes the denial verbatim. The reviewer never replays or splits shell text. Judge and unresolved-role denials carry no marker. The registry text lives in `PI_POLICY_HOOK_COMPLIANT_FORMS` in `extension/readonly-role-gate.ts`, next to the Pi guard that reads it. Amended by issue 3895: `POLICY_HOOK_COMPLIANT_FORMS` keeps the 29 entries that Claude Code hooks read, and the one Pi-only entry, `REVIEW_READ_BOUNDARY`, moves to the Pi map, so a Pi-only form changes no mirrored `.claude/hooks` file. Every registry that a Claude Code hook reads stays in its mirrored source. `withHookMarker(denyId, reason, form, harnessForms)` looks up the core forms, then `harnessForms`, then `TERMINAL_STOP_REASONS`, stays the only builder of marker lines, and throws for an id in none of them. The consumer inventory is in issue 3895.
- D-C. The gate coordinator records a blocked unit as a missing result. When `consolidate-fanin` refuses because a unit reported a `blocked` artifact or has no result, or has a newer terminal artifact but no matching pull receipt, the coordinator stops the round with the existing typed observation `units_stalled`, with the unit in `missing`. It posts no verdict, writes no fan-in output and keeps every finished sibling result. For a blocked unit or a unit with no result, the recovery is a later round at the same head that resumes only that unit with `emit-fanout-dispatch.mjs --pending --retry-crashed <unit>`. `--pending` drops a unit with a newer terminal artifact but no matching pull receipt, so its recovery belongs to the later slice (v1.2.0) of issue 3884.
- D-D. Reviewer replacement in place, orchestrator recovery, round retirement and structured operator asks belong to a later slice (v1.2.0) of issue 3884.
- D-E. The v1.1.0 stable cut waits for this slice.

## Consequences

A denied reviewer command never runs and gets no retry shape, so disallowed work cannot become retryable. An unrecognized denial takes the blocked path with no parser match. The round stays resumable at the same head, and the operator or orchestrator still decides on recovery until the later slice lands. Claude Code and Codex reviewer behavior is unchanged: no Claude hook emits `REVIEW_READ_BOUNDARY`, and a denial without a marker keeps the existing stop. The change touches the hook source `POLICY_HOOK_COMPLIANT_FORMS`, so the generated Claude hook mirror is regenerated with it.
