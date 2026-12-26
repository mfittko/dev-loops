# 4082. A bound retirement, undelivered units that stay pending and a structured ask for operator recoveries

## Status

Accepted — 2026-12-15 (https://github.com/mfittko/dev-loops/pull/4082)

Amends [3909](./3909-same-round-unit-recovery.md): orchestrator recovery and the structured ask for an `operator:` recovery, which that record left to slice 2b, are decided here. Amends [3531](./3531-spec-decision-stop-rejudges-on-the-same-fan-in.md) for a crash re-entry without a findings log.

Amended by [4580](./4580-orchestrator-decides-settled-questions.md): under decision D-N, the refusal for an open spec decision is a `spec_cannot_decide` question and no `destructive_action`.

## Context

Slice 2a of [issue 3884](https://github.com/mfittko/dev-loops/issues/3884) let a gate coordinator repair a blocked, result-less or receipt-less unit inside its own round ([3909](./3909-same-round-unit-recovery.md)). Five cases still needed a person.

- `retire-gate-round.mjs` bound a retirement to the gate and the full head only, so a repeated or stale command could retire a newer round at the same head.
- A repeat of a successful command with `--findings-dir` exited 1, because the first run moved the directory.
- A recovery that names `operator:` reached the orchestrator as a refusal, and no rule turned it into a structured question.
- `--pending` hid a receipt-less or blocked unit after a same-head context rebuild or a full emission, because the context builder leaves an angle out of `fanout.pendingGroups` when a terminal artifact exists at the head.
- Runbook step 7 re-entered a completed round with a full emission, which retired the round and re-ran every reviewer, although [3531](./3531-spec-decision-stop-rejudges-on-the-same-fan-in.md) records a full round for a crash re-entry.

The operator decisions are the [denial boundary](https://github.com/mfittko/dev-loops/issues/3884#issuecomment-7523926406), the [bounded recovery decision](https://github.com/mfittko/dev-loops/issues/3884#issuecomment-7524340728), the [approval decision](https://github.com/mfittko/dev-loops/issues/3884#issuecomment-7524366818) and the [ownership clarification](https://github.com/mfittko/dev-loops/issues/3884#issuecomment-7524684146). The operator rejects brittle parsing: no step reads shell text, denial text or refusal prose to choose an action.

## Decision

- D-J. `retire-gate-round.mjs --round-id <id>` (with `--repo` and `--pr`) reads the keyed emit plan under `--tmp-root` (the live plan, then its `.prior` sidecar) before any move. Another roundId or no plan refuses with `round_mismatch` and a `recovery` that names `loop gate-coordination`, and moves nothing. A non-partial `retirement.json` of the same gate and roundId makes a repeat a no-op that returns its `retirementDir`, ahead of the `--findings-dir` existence check. `retirement.json` records `roundId`. A newer emission at the same head, `--pending` included, writes a new roundId, so an older command refuses.
- D-K. `buildRetireCommand` adds `--round-id`, `--repo` and `--pr` to the two `operator:` recoveries (the live-sentinel and the posted-verdict recovery) when the plan holds a readable roundId under the command's own `--tmp-root`. With no readable roundId, or a plan root that differs from that `--tmp-root`, the command stays unbound, so a bound command never refuses `round_mismatch` in a loop. The bare all-finished command of the context builder stays unbound.
- D-L. Under `--pending`, `emit-fanout-dispatch.mjs` re-adds each prior keyed-plan entry of the same gate and head that the context no longer lists as pending and that is undelivered: an angle of the entry has no clean or findings artifact at the head (a blocked artifact is no delivery), or the pull receipt or post-pull result check fails. The added unit keeps the entry's name, scope and angles minus the carried angles, is deduplicated by scope against `fanout.pendingGroups` and bypasses the 3909 drop rule, so `--retry-pending` and `--retry-crashed` reach it.
- D-M. A round with a keyed emit plan and no findings log at the head resumes through `--pending` and fan-in and never through a full emission, so a coordinator that crashed after its reviewers finished pays no full re-run. A head with a findings log keeps the full emission, its posted-verdict refusal and the `GATE-COMMENT-BLOCKED-BY` exception.
- D-N. A gate-script recovery that names `operator:` is a `destructive_action` decision. The coordinator carries it as one `openQuestions` entry with the recovery text verbatim, the orchestrator asks one structured question, and on an exact yes the dev-loop coordinator runs the bound command once and checks the retirement record. The `--round-id` check is the identity recheck. No, skip, timeout or a missing ask tool changes nothing.

## Consequences

A stale or repeated retirement command can no longer retire a newer round or fail on a moved directory, and an approved recovery runs once with a verifiable record. A receipt-less or blocked unit stays reachable by `--retry-pending` after a rebuild or a full emission. A crash re-entry without a findings log resumes through `--pending` and fan-in, where 3531 records a full round. The `--pending` emission can now re-emit a unit whose reviewer from the exited coordinator still runs; both reviewers write the same per-angle path at the same head and prefix bytes, so either result is valid for the round. The hook sources, the Pi read-only guard and the permissions of every harness are unchanged.
