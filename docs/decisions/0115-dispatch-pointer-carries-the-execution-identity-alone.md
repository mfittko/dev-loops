# 0115. The dispatch pointer carries the execution identity alone

## Status

Accepted — 2026-09-29 ([issue 2551](https://github.com/mfittko/dev-loops/issues/2551))

Amends [ADR 0106](./0106-workers-pull-deterministic-work-orders.md): that record puts `workOrderRef`, `workOrderDigest` and `executionIdentity` into the dispatch envelope. This record moves the envelope to the execution identity alone, in two steps. The pull resolves the ref and the digest from the emitter's execution index. The binding keys of [ADR 0107](./0107-fixer-mutation-authority-bound-to-pulled-work-order.md), which amends ADR 0106, stay unchanged.

Amended by [0136](./0136-judge-bash-boundary-allows-decision-check.md): the judge Bash boundary also accepts `check-judge-decision.mjs --file <path>` for a path under `tmp/gate-judge/`.

Amended by [3887](./3887-pull-line-launcher-root.md): the pointer may also carry a launcher root, `--repo-root <root>`, ahead of the script path.

Amended by [2482](./2482-every-persona-pulls-one-work-order.md): the sanctioned pull line has two more forms, `--role <role> <executionIdentity>` and `--role <role>`, and the execution identity has five more prefixes.

## Context

The dispatch pull line carried three values for every role. The long line invited edits. On PR 2546, every fixer appended `; echo "EXIT $?"` to it. The Bash gate records the fixer's agent binding only for the exact pull line, so the pull wrote a receipt with no binding marker. The Write/Edit guard then denied every edit with no hint about the cause.

This repository gates its own PRs under the hooks of the main checkout. A PR whose emitter emits a pointer that the main hooks do not yet accept cannot run its own gate, so the change cannot land as one hard cut.

## Decision

- The target dispatch pointer is ``Run `dev-loops-run scripts/github/pull-work-order.mjs <executionIdentity>`; follow its printed work order exactly. Exit 1: report its JSON verbatim, stop.`` `DISPATCH_POINTER_MAX_BYTES` stays 499.
- Step 1 (issue 2551): the emitters keep emitting the 3-flag pointer and also write the execution index. The pull, the Agent dispatch guard, the judge Bash boundary and the fixer pull-line binding accept both the exact 3-flag line and the exact short line. Anything else stays denied.
- Step 2 (issue 2560): the emitters switch to the short pointer, and the 3-flag form is removed.
- `EXECUTION_IDENTITY_RE` in `packages/core/src/loop/work-order-digest.mjs`, `/^[rjf]\d+-[0-9a-f]{8}(?:-u\d+)?$/`, is the one execution identity pattern. The emitters mint `r<ms>-<8 hex>-u<n>` for a review unit, `j<ms>-<8 hex>` for a judge round and `f<ms>-<8 hex>` for a fixer execution. The pattern does not bind the `-u<n>` suffix to the `r` prefix; the fixer binding accepts only `f` identities without it. `buildDispatchPointer` refuses an identity that does not match the pattern.
- Each emitter writes one execution index entry `{ executionIdentity, workOrderRef, workOrderDigest }` per emitted unit to `<tmp root>/work-order-executions/<executionIdentity>.json`, beside its emit plan, with the `wx` flag. An existing entry with other content refuses the emission. The emit plans are unchanged and stay the authority.
- `pull-work-order.mjs <executionIdentity>` reads the entry from every tmp root it searches. No entry is `dispatch_reference_mismatch` (retryable). A corrupt entry and two different entries are `local_materialization_integrity_failure`. An identity whose prefix role differs from the entry's ref role is `dispatch_identity_mismatch`. The resolved ref and digest then enter the ADR 0106 checks unchanged, and the receipt shape is unchanged.
- One regex in `packages/core/src/claude/hook-decisions.mjs` defines the sanctioned pull line (`parseSanctionedPullLine`), with one alternative per form until step 2. For the short line, the fixer binding resolves the ref and digest from the execution index under the main checkout's `tmp/`. The exact 3-flag line binds its own values, as before. From the `fixer` agent, the Bash gate denies a command that invokes `pull-work-order` with a fixer identity but is not the exact line, and the reason prints the exact line to run alone.

Rejected: accepting a modified pull line by stripping suffixes (the exact-line match stays the security boundary); a hard cut in one PR, which this repository cannot gate under its main checkout's hooks.

## Consequences

After step 2 the pull line is short and has one variable word. From step 1 on, a modified fixer pull line of either form denies at the Bash gate with the recovery, so a fixer no longer pulls without a binding. In step 1 an in-flight round keeps pulling with its 3-flag pointer, so no re-emit is required.
