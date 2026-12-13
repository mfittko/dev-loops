# 3961. A stale fixer pull keeps its output ref

## Status

Accepted, 2026-12-12 ([issue 3961](https://github.com/mfittko/dev-loops/issues/3961)).

Amends [ADR 0107](./0107-fixer-mutation-authority-bound-to-pulled-work-order.md) for one clause. ADR 0107 states that the guard grants authority only from a receipt that "must pass the pull's own staleness checks". Staleness now removes the mutation authority and keeps the derived `outputRef`. The same record states that the deny names each drop reason. The other amendments of ADR 0107 stay in force: [ADR 0233](./0233-fixer-work-order-from-review-body.md) (the `review-body` source), [ADR 0267](./0267-short-dispatch-pointer-and-launcher-fixer-agent-type.md) (the launcher fixer agent type) and [ADR 0235](./0235-ci-failure-source-and-delta-findings-intake.md) (the `ci-failure` source). [ADR 0240](./0240-copilot-reviewer-matched-by-exact-login.md) and [ADR 3887](./3887-pull-line-launcher-root.md) stay in force. [ADR 2482](./2482-every-persona-pulls-one-work-order.md) stays in force: an order that pins a role template grants nothing, the `outputRef` included, until the same agent's template pull.

## Context

A dispatched fixer pushes its fix and then writes `fixer-disposition.json` to its work order's `outputRef` under the main checkout's `tmp/gate-fixer/`. `loadFixerGrants` rebuilds the grants on every call and drops a receipt whose pull is stale: a required read changed, the act-list round was retired, or the branch no longer contains the work order head. After the push, a stale grant left the fixer with no sanctioned write of its handoff. The hook denied it, `gate wait-for-units` timed out and the loop stopped with `fixer_hook_stop_escalate`. [ADR 0166](./0166-liveness-first-fixer-lifecycle-requirements.md) requirement 1 asks for a sanctioned exit from every fail-closed state. The deny text also gave no hint of which check dropped the grant.

## Decision

A receipt that passes the binding, plan, digest, materialization and role template checks but fails `isStale` yields `{ branch, allowedPaths: [], outputRef }`. The empty `allowedPaths` grants no repository path. A current receipt keeps its full `allowedPaths`. The output-only grant applies to every source.

`isStale` returns its reason (`required_read_changed` with the read kind, `round_retired`, `branch_lost_head`) or null. `loadFixerGrants` records one `{ executionIdentity, reason }` entry per drop site for a receipt bound to the calling `agent_id`, and `loadFixerContext` returns them as `dropped`. The hook passes `dropped` to `decideFixerWriteGuard`, which appends one sentence to every deny that lists each entry as `<executionIdentity>: <reason>`. The reasons are `not_bound` (recorded once, naming both causes: no exact pull line was run, or a replacement pull of the same unit took the binding over), `plan_not_canonical`, `plan_superseded`, `plan_digest_mismatch`, `materialization_changed`, `template_pull_missing` and `receipt_unreadable`. When no required read changed, a malformed retirement record still fails closed: the throw reaches the catch-all and the receipt grants nothing, its `outputRef` included. No deny marker is added.

Rejected alternatives:

- Derive the `outputRef` from the receipt alone, so a superseded plan also keeps it. The coordinator joins on the newer unit, so the handoff of a superseded unit has no reader.
- Recover through `--completion-only` re-emission. It refuses on the same drift that stales the grant.
- Let the coordinator write the handoff. The handoff is the fixer's evidence.
- Keep the earlier binding marker to detect a takeover per receipt. A replacement pull overwrites the marker in place, so a second marker per receipt adds state for one more drop reason. The `not_bound` entry names both causes instead.
- Persist the drop reasons in a file under `tmp/`. The deny text reaches the fixer's hand-back and the coordinator's escalation without new state.

## Consequences

A fixer whose pull went stale after its push writes its disposition and `gate wait-for-units` completes. `verify-fixer-disposition.mjs` still checks the plan, the receipt, the `outputRef` location, the mtime and the live PR head. Every other path under the main checkout's `tmp/` stays refused. A stale-pull edit of a repository path now denies with `FIXER_MUTATION_BOUNDARY` (`stop: escalate`) instead of `FIXER_NO_GRANT`. The next incident of a dropped grant names its own cause. Pi is unchanged: it has no tool-gating surface for this boundary.
