# 3983. Fixer `--completion-only` authenticates a plan that pins no role template by its context receipt

## Status

Accepted, 2026-12-15 ([issue 3983](https://github.com/mfittko/dev-loops/issues/3983)).

Amends [ADR 3981](./3981-fixer-preserve-authenticates-pinless-plan.md) for `--completion-only`. ADR 3981 says that `--completion-only` re-entry of a pin-less plan still refuses. This record lifts that refusal. ADR 3981 changes only inside its `Status` section, and every other decision of that record stays in force.

## Context

A fixer that crashed between commit and push under a toolchain without template pinning leaves a pulled full plan that pins no role template. After the toolchain upgrade, `--completion-only` is the delivery re-entry of ADR 0337 and the stale-pull recovery of ADR 3961. `emitCompletionOnly` authenticated the original plan with the default `requireTemplate: true`, so the re-entry refused with `template_not_pinned`. The `catch` dropped the typed `refusal` and the `recovery`. The committed fix had no sanctioned delivery.

## Decision

`emitCompletionOnly` passes `requireTemplate: prior.roleTemplate !== undefined` to `authenticateOriginalPlan` and to the `verifyPulledResult` call that classifies the original report. This is the rule of ADR 3981. The pin sits inside the work order, so `workOrderDigest` covers it and the receipt binds the same digest. A pin-less plan is authenticated by its context receipt alone. A plan that pins a template keeps every template check.

The completion order pins its own template, `mode:completion-only`, through `pinRoleTemplate`. The pin-less plan stays the root execution of `completesExecution`.

The `catch` around `authenticateOriginalPlan` keeps the `refusal` and `recovery` of the authentication error on the `Refusal` it throws. A `--completion-only` receipt refusal returns `original_receipt_invalid` and its operator `recovery`.

That recovery moves the canonical plan aside and tells the operator to re-run the emit command. A `--completion-only` re-run after the plan moves refuses with "no fixer plan exists for this PR". The recovery therefore leads to a plain full emission. Under this decision the recovery fires on `--completion-only` only for a pinned plan with a broken receipt.

Rejected alternatives:

- Keep the refusal and add a recovery that routes to a plain full emission. A fresh fixer would start on a branch whose local HEAD holds the crashed fixer's unpushed commit, and the committed fix stays undelivered.
- Pass `requireTemplate: false` for every re-entry. A pinned plan would then pass without its template receipt.
- Change the `requireTemplate` default in `verifyPullReceipt`. Its acceptance callers keep the S1 rule of ADR 2482.

## Consequences

`--completion-only` delivers a pin-less plan. Every other authentication check stays fail-closed: identity, digest, `workOrderRef`, canonical path, materialization hash, Work order JSON suffix, receipt unit, role, execution, digest and subject.

The other `--completion-only` refusals keep their plain errors. New emissions still pin a template. `verifyPullReceipt`, `verifyExecutionReceipts`, `judge-pass` and `scripts/github/verify-fixer-disposition.mjs` are unchanged. The change touches no receipt format and no archive format.
