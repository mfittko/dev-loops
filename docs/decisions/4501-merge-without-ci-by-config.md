# 4501. A base branch config lets a local validation artifact replace CI at merge

## Status

Accepted, 2026-12-26 ([issue 4501](https://github.com/mfittko/dev-loops/issues/4501)).

Amends [ADR 0186](./0186-carried-verdict-consumption.md): CI green at the current head is no longer required for a base with `merge.requireCi: false`.

## Context

A repo can turn the gate CI preconditions off and validate locally (`validation.mode: local`). `merge-pr.mjs` still required green CI at the head, so each merge of such a repo waited for one full CI run.

## Decision

`merge.requireCi` (boolean, default `true`) is read from the `.devloops` of the PR base branch. When it is `false`, a passing `pre_approval_gate` validation artifact for the current head satisfies `ci_green` for absent, pending and cancelled checks. A failed check still refuses. Item 2 of `MERGE-PRECOND-REQUIRED` in [Merge Preconditions](../../skills/docs/merge-preconditions.md#required-before-merge) holds the full rule.

A carried verdict stays carried. The `gate resolve-validation` command in the refusal supplies the evidence at the new head.

Limit: `gate resolve-validation` refuses a PR that changes its own `validation` block, except in `paths` (ADR 0137, ADR 0192). Such a PR gets no passing artifact, so it merges with green CI.

## Rejected alternatives

- Derive the waiver from `gates.preApproval.requireCi: false`. That key also waives a failed check, and a repo that set it would lose its merge CI precondition without a decision.
- A `--no-ci` flag on `merge-pr.mjs`. An agent could pass it.
- Accept a `draft_gate` artifact too. `gate resolve-validation` already reuses a passing one at the same head on the `package.json` path (ADR 0163).
- Read the head validation record of ADR 0170. The gate does not write it.
- Run the suites inside `merge-pr.mjs`. `gate resolve-validation` owns that (ADR 0105, ADR 0137, ADR 0165).

## Consequences

- The artifact is an unsigned local file, like the gate findings ledger. It does not prove who wrote it.
- Required status checks on GitHub still apply.
- Accepted limit: the read covers every linked checkout. A PR branch that commits a file under `tmp/gate-context` for another PR puts it in that branch's lane worktree, and the merge of the other PR reads it from there. This is the same class as the unsigned artifact.
- Accepted limit: a pending check can fail after the rollup read and before the merge.
