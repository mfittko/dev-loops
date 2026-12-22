# 4242. The merge-pr deferral follow-up skips findings the operator rejected

## Status

Accepted, 2026-12-20 ([issue 4242](https://github.com/mfittko/dev-loops/issues/4242)).

Amends [ADR 4122](./4122-last-slice-pr-closes-and-files-deferral-follow-up.md) for decision 4 only: the bullets the follow-up step takes. Every other decision of ADR 4122 stays in force.

Amended by [4271](./4271-merge-check-honors-operator-rejected-act-items.md): the focus file also closes rejected act items at the merge check.

## Context

ADR 4122 decision 4 makes the `deferralFollowUp` step file every trusted deferral bullet of the closing issue. The operator can reject a deferred finding after the gate posted the deferral. Only the operator focus file records that reject. On PR 4239 the step still filed the rejected finding as issue 4240, which the orchestrator closed by hand.

## Decision

1. `merge-pr` takes an optional `--operator-focus-file <path>`. The orchestrator passes the focus file it gave the gate rounds of the PR, to the `--check` run and to the merge.
2. `merge-pr` reads the file with `readOperatorFocusFile` before any GitHub read or write, also under `--check`. A missing, unreadable or malformed file refuses with exit 1 and the recovery `run dev-loops-run --repo-root <checkout> cli/index.mjs gate check-operator-focus --operator-focus-file <path>, fix the file, then run merge-pr again`.
3. The rejected set (`rejectedFingerprints`) rides the post-merge context. The step drops each bullet whose fingerprint is in the set. A `defer` decision keeps the bullet.
4. When the rejected set empties the bullets, the step creates no issue, posts no link comment and skips with the reason that the operator rejected every remaining deferred finding on the closing issue. A later closing PR of the same issue reads those bullets again unless its merge also passes the focus file.
5. A merge without the flag behaves as ADR 4122 decision 4 says.

## Rejected alternatives

- Record the reject in the gate verdict body. The route passes the focus file to the verdict post only when an operator decision closed an open act item, so PR 4239 would record nothing.
- Read the round ledger or the judge work order. A round with no findings writes no judge work order, and both are local files that the worktree cleanup step can remove first.
- Read the gate-close thread reply. It does not tell a defer from a reject.
- Add a reject kind with a fingerprint to the operator decision recorder. It is about three times the change.
- Remove the bullet from the deferral comment at reject time. No step that holds the focus file writes to the closing issue.

## Consequences

The orchestrator must pass the focus file to `merge-pr`. Without it the stray follow-up issue still appears, as before.
