# 3981. The fixer preserve step authenticates a plan that pins no role template by its context receipt

## Status

Accepted, 2026-12-12 ([PR 3984](https://github.com/mfittko/dev-loops/pull/3984), [issue 3981](https://github.com/mfittko/dev-loops/issues/3981)).

Amends [ADR 2482](./2482-every-persona-pulls-one-work-order.md) for one exception. The S1 rule "acceptance requires a template pin" does not apply when `preserve` archives a superseded fixer plan that pins no role template. The context receipt alone authenticates that plan. A plan that pins a template keeps every template check. The receipt refusal returns `original_receipt_invalid` with an operator recovery. ADR 2482 changes only inside its `Status` section, and every other decision of that record stays in force.

Amended by [ADR 3983](./3983-fixer-completion-only-authenticates-pinless-plan.md): `--completion-only` re-entry of a pin-less plan authenticates it by its context receipt.

[ADR 0152](./0152-preserve-original-fixer-emissions.md) and [ADR 3417](./3417-fixer-emission-lock-reclaim.md) stay unchanged.

## Context

PR 3968 (issue 2482 slice S1) made `verifyPullReceipt` require a template pin by default. A receipt without `templateDigest` returns `template_not_pinned`.

The full emission path of `scripts/loop/emit-fixer-work-order.mjs` calls `preserve` before it replaces the canonical fixer plan. `preserve` archives the prior plan as `original-fixer-emit-plan.json` (ADR 0152) and first authenticates it through `authenticateOriginalPlan`. That function calls `verifyPullReceipt` with the default. A plan from a toolchain without S1 pins no template, so its receipt fails with `template_not_pinned`. The error carries no `refusal` code and no `recovery`. The CLI exits 2 and names no operator action, so the PR can never emit a fixer again.

PR 3973 and PR 3974 hit this refusal. The plan of PR 3974 was pulled after PR 3968 merged, by a toolchain that predates S1. A merge time or a `pulledAt` value therefore does not identify a pin-less plan.

The ADR 2482 rule "acceptance stops tolerating an order that pins none" governs the acceptance of a hand-back. Archival authentication of a superseded plan accepts nothing. ADR 0152 states that archives never enter pull or grant lookup.

## Decision

`authenticateOriginalPlan` takes a `requireTemplate` parameter that defaults to `true` and passes it to `verifyPullReceipt`. `preserve` passes `requireTemplate: plan.workOrder.roleTemplate !== undefined`. The pin sits inside the work order, so `workOrderDigest` covers it and the receipt binds the same digest. A plan that pins no template is authenticated by its context receipt alone. A plan that pins a template keeps every template check.

The receipt refusal carries `refusal: "original_receipt_invalid"` and an operator `recovery`. The message text stays `fixer emission evidence: original pull receipt failed: <reason>`. `emitPlan` converts a preserve error that carries `refusal` into a `Refusal`, so the CLI prints `{ ok: false, refusal, error, recovery }`.

The recovery tells the operator to confirm that the fixer execution no longer runs, to move the canonical plan to `<canonical-dir>/<executionIdentity>/original-fixer-emit-plan.json` and to re-run the emit command. That move writes the same archive that `preserve` writes.

Rejected alternatives:

- Supersede a pin-less plan without an archive. This skips authentication and loses the ADR 0152 archive of a plan that has a genuine receipt.
- Pass `requireTemplate: false` for every `preserve`. A pinned plan would then pass without its template receipt.
- Decide by the merge time of PR 3968 or by `pulledAt`. PR 3974 shows a pin-less plan pulled after the merge.
- Rewrite or re-pin the historical receipt or plan. ADR 0152 keeps prompt, report, receipt and index bytes unchanged.
- Change `verifyPullReceipt`. It already has the `requireTemplate` switch, and its acceptance callers keep the S1 rule.

## Consequences

A full emission on a PR with a pin-less canonical plan succeeds and archives the prior plan. Every other `preserve` check stays fail-closed: identity, digest, `workOrderRef`, canonical path, materialization hash, Work order JSON suffix, receipt unit, role, execution, digest, subject and receipt materialization hash.

Acceptance of a pin-less hand-back keeps the S1 rule. `verifyPulledResult`, `verifyExecutionReceipts`, `judge-pass` and `scripts/github/verify-fixer-disposition.mjs` are unchanged. `--completion-only` re-entry of a pin-less plan still refuses, and a plain full emission supersedes the plan.

The change touches no `.claude/hooks` file, no hook source, no receipt format and no archive format. The other `preserve` refusals keep their plain errors.
