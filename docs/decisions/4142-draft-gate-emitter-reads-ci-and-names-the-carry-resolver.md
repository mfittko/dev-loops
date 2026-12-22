# 4142. The draft_gate fan-out emitter reads current-head CI itself and names the carry resolver command

## Status

Accepted, 2026-12-16 ([issue 3906](https://github.com/mfittko/dev-loops/issues/3906), slice r35).

Amends [ADR 0311](./0311-draft-gate-settles-green-ci-before-fan-out.md): `--ci-file` is no longer required for `--gate draft_gate`.

The record is numbered by its PR, because issue 3906 already owns a record.

Amended by [4241](./4241-inline-prior-round-is-a-carry-forward-fallback.md): decision 4, no refusal when no closed prior round qualifies.

## Context

`emit-fanout-dispatch.mjs` refused a `draft_gate` emission without `--ci-file` (`ci_file_required`), and refused a re-gate without a carry-forward plan with a message that named `--prev-head <A>`. Each refusal sent the caller to run one more command and re-run the emitter. The gate coordinator ran `wait-pr-checks.mjs` in a separate step on every round only to feed the emitter. Seed rows 3414 and 3415 of `docs/refusal-recovery-audit.md` and L104 of the retro records show the cost.

Operator decision 2026-12-15 (question tool): the CI stop stays at `draft_gate`, and the slice adds none at `pre_approval_gate`. Operator decision 2026-12-15 (question tool): the emitter keeps the `GATE-EXEC-CARRY-FORWARD-PLAN-REQUIRED` refusal, names the full resolver command with the derived `--prev-head`, and does not run the resolver.

## Decision

1. On `draft_gate` without `--ci-file`, when the gate's `requireCi` is not false, the emitter runs `wait-pr-checks.mjs --timeout 0` through `runChild` with a timeout and evaluates the result with the existing `preFanoutCiObservation`. The emitter parses stdout at every exit code, because `wait-pr-checks.mjs` exits 1 on red CI and 2 on pending CI with its JSON on stdout. Green CI emits. Pending and red CI refuse with `ci_not_green` and the routes `wait_for_ci` and `fix_ci_failure`.
2. A read that times out or prints no JSON refuses with `ci_not_green`, `ciStatus` `unknown` and `nextAction` `wait_for_ci`. Its `recovery` names the `wait-pr-checks.mjs` command and the `--ci-file` override. The `recovery` of a read that returned JSON routes `nextAction` and re-runs the fan-out. A passed `--ci-file` keeps its current `recovery`.
3. `ci_file_required` is removed. `--ci-file` stays as an override. On `pre_approval_gate` the emitter keeps its behavior: it evaluates `--ci-file` when given and reads no CI otherwise.
4. The carry-plan refusal names `resolve-angle-carry-forward.mjs` with `--prev-head` set to the head of the last closed prior round, in the order of `gate prior-heads`. Blocked heads never qualify, and a closed round written at or before the latest quarantine does not qualify either. When no closed prior round qualifies the message keeps the `<A>` placeholder.
5. The gate-coordinator template drops the CI read (step 6) and the `--ci-file` argument (step 7) for `draft_gate` only. `pre_approval_gate` keeps both, so red or pending CI still stops that fan-out.

## Rejected alternatives

- A combined pre-fan-out script. It adds a step.
- Running `resolve-angle-carry-forward.mjs` inside the emitter. The coordinator rebuilds the gate context with the resolver's carried angles before emission, so an emitter-run resolver would either re-fan every carried angle or rebuild the context inside the emitter.
- A new `ci_read_failed` refusal. The `ci_not_green` observation with `ciStatus` `unknown` already routes a failed read to `wait_for_ci`.
- A CI stop at `pre_approval_gate` (operator decision).

## Consequences

The `draft_gate` round has one fewer coordinator step and no `ci_file_required` round trip. The emitter now spawns one bounded child per `draft_gate` emission. Revert: `git revert` of the PR. Trigger: a `draft_gate` emission that fans out on non-green CI, or an emitter CI read that stalls a round past its timeout. If the L104 cost of the resolver step recurs in the v1.2.0 retro, running the resolver inside the emitter goes to a follow-up candidate.
