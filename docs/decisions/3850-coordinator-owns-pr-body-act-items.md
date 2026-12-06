# 3850. The coordinator owns the PR-body act items of a mixed act list

## Status

Proposed ([issue 3850](https://github.com/mfittko/dev-loops/issues/3850), [PR 3859](https://github.com/mfittko/dev-loops/pull/3859)). It flips to Accepted before merge.

## Context

The emitted fixer work order (`scripts/loop/emit-fixer-work-order.mjs`) gave PR-body act items no owner in a mixed act list. A PR-body act item is an act item that `isDeltaBodyItem` accepts: `remedyKind: pr_body`, or an act item with no file. An act list made only of such items already refuses with `delta_body_only_act_set`, and the coordinator edits the body. A mixed list reached the fixer with no instruction for its PR-body items. Fixers declined the items and coordinators applied them by hand. On one PR a wrong hand edit turned "pending" into "pass" instead of removing the line, and that cost one more gate round. The source is [issue 3850](https://github.com/mfittko/dev-loops/issues/3850).

## Decision

In a mixed act list the coordinator owns each PR-body act item.

- The mutation rule of the emitted order names the PR-body fingerprints as excluded from the fixer task. The fixer neither fixes nor declines them, and acts on no operator focus decision for them.
- The emitter prints a `prBodyItems` array for the coordinator. Each entry holds the `fingerprint`, the `summary` and, when it is non-empty, the `authorizedRemediation`.
- The coordinator applies the literal `authorizedRemediation` with `scripts/github/edit-pr.mjs` on the live body. For an entry without one, the coordinator makes an edit that resolves the `summary`.
- The PR-body act close in `close-gate-findings.mjs` closes the thread once the body digest changes.
- `renderWorkOrder` text is unchanged. The new text lives in `executionRules` fields that the renderer already prints verbatim.

Rejected:

- The fixer applies the body edit with `edit-pr.mjs`. It needs a writable body file outside the worktree. The fixer write guard limits that path to the outputRef under the main checkout's `tmp/`. It would also split ownership with the all-PR-body exit, which the coordinator already owns.
- A new rendered section in `renderWorkOrder`. The main-checkout pull re-renders the order with its own renderer, so new prose fails the materialization check while the PR gates itself.
- Removing PR-body items from the pinned act-list copy. That changes the pinned source that the completion-only and ledger checks bind to.

No earlier record is amended. [ADR 0332](./0332-body-only-exit-at-any-draft-round.md) governs the all-PR-body list and keeps the `delta_body_only_act_set` refusal as decided. [ADR 3651](./3651-close-gate-threads-after-a-fix-pass.md) keeps the `declined` array and the coordinator reply. [ADR 0337](./0337-gate-fix-pass-pushes-in-the-full-phase-no-delta-review.md) governs the full phase and is not touched.

## Consequences

Every PR-body act item has one owner. The coordinator still spends one edit step, and it applies the judge text literally, so the wrong-edit round no longer arises from free rewording. A fixer `declined` entry no longer appears for these items, so no rejected reply follows for them.
