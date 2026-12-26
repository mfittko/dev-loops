# 4326. A `ci_pending` fixer writes a pending handoff, and the coordinator waits once

## Status

Accepted, 2026-12-25 ([issue 4326](https://github.com/mfittko/dev-loops/issues/4326)).

Amends [ADR 4025](./4025-fixer-ci-wait-one-budget.md): the coordinator's `--timeout 0` read becomes one wait. Amends [ADR 0235](./0235-ci-failure-source-and-delta-findings-intake.md): a `ci-failure` handoff may be pending. Amends [ADR 0223](./0223-single-child-join-final-on-write-and-notification-fallback.md): a step 3 `ci_pending` exit of a gate-fix or `ci-failure` order writes a pending handoff. The rest of these records stays in force. [0334](./0334-fixer-verifier-ci-pending-publishes-no-report.md) stays in force.

## Context

CI on slow runners takes 30 to 50 minutes. The fixer spent its 540 s wait and handed back `ci_pending` with no handoff file. The coordinator read CI once, found it pending and handed back. Each fix pass then cost one more coordinator dispatch.

## Decision

1. When the fixer's step 3 wait ends in `ci_pending`, a gate-fix, `ci-failure` or completion-only order writes the step 4 handoff with `"ciState": "pending"` and then hands back `ci_pending`. A green handoff has no `ciState`. `ci_failed` and `ci_unknown` write no file.
2. A review-body order writes no pending file. Its join report is published once by the verifier.
3. The coordinator then runs the fixer step 3 command once with `--timeout 1800` and follows each `reissue`. This wait has its own authorization. It does not extend the fixer's 540 s budget. Green ends the fix pass, red is handled as `ci_failed`, and any other end hands back `ci_pending` with no further wait in that run. After a review-body order, green ends only this wait: fixer steps 4 to 6 did not run, so no disposition comment exists. The coordinator reports the review id, the confirmed SHA and the missing disposition comment.

`COORDINATOR-SINGLE-CHILD-JOIN-NOTIFICATION-FALLBACK` holds the coordinator rule.

Rejected alternatives:

- A 540 s coordinator wait. It ends before the reported CI runs do.
- A longer fixer wait. It holds two agents open.
- A separate file for the pending state. It needs a second path, join and recovery.
- An update of the file when CI settles. Every reader checks live CI.

## Consequences

The coordinator stays in its run for up to 30 more minutes. A reader of a handoff must not take `headSha` as proof of green CI. The gate round fan-out refuses pending CI.
