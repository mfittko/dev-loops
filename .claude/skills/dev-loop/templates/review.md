# Phase {{phase}} merged-plan review

## Review verdict

## Scope overreach check

## Default pre-approval gate
<!-- List angles with `dev-loops-run --repo-root <checkout> cli/index.mjs gates`, block under `pre-approval gate:`: skip the `requireCi:` line and take the first word of each line indented by exactly two spaces as an angle name (`(no angles configured)` means none). -->
- configured angle checks: add one bullet per configured pre-approval angle (for example `kiss`, `srp`, `soc`, `deep`, `docs` when defaults apply)
- fallback note: if parallel execution of the configured review angles is impractical, record why and confirm all configured angles were still covered

## Additional design-principle check (SRP, etc.)

## Test and validation check

## Module boundary check

## Pi API / runtime coupling check

## Acceptance criteria clarity check

## Definition-of-done clarity check

## Review-surface completeness check
- review-surface completeness: confirm the merged plan and durable phase doc both carry stable definition-of-done output
- confirm the review surface checks the planned definition of done instead of only acceptance criteria

## RFC-escalation sanity check
- confirm RFC-worthy technical decisions are escalated to the parent session / human operator
- confirm the parent-session receiving boundary and decision ownership remain explicit
- confirm accepted policy-level or architecture-shaping decisions are persisted as ADRs per the [Decision record contract](../../docs/decision-record-contract.md)

## Required revisions
