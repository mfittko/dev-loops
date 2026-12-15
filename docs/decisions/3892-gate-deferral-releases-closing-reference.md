# 3892. A gate deferral releases the closing reference to its target

## Status

Accepted, 2026-12-09 ([issue 3892](https://github.com/mfittko/dev-loops/issues/3892)).

Amends [ADR 0228](./0228-slice-pr-keeps-closing-ref.md) and [ADR 0342](./0342-slice-ref-spec-authority.md) for the gate deferral case only, and extends [ADR 3893](./3893-refs-slice-line-binds-target-issue.md) to the deferral target. Every other decision of these records stays in force.

Amended by [ADR 4122](./4122-last-slice-pr-closes-and-files-deferral-follow-up.md).

## Context

A lifecycle gate that defers work records it on the PR's linked issue. The PR keeps its closing reference to that issue, so a merge closes the tracker that holds the deferral. ADR 0228 and ADR 0342 say that a Closes-to-Refs swap goes through the operator. A later body edit that makes the swap by hand leaves the PR with a lone `Refs #N [slice: <id>]` line, the target resolver finds no closing reference, and the deferral falls back to the PR.

Source: [issue 3892](https://github.com/mfittko/dev-loops/issues/3892).

## Decision

1. The deferral target resolver keeps its rule of one same-repository closing issue reference on a GitHub tracker. With no closing issue reference, it calls `selectPrClosingIssue` (ADR 3893), so a body with a lone `Refs #N [slice: <id>]` line and no closing keyword names issue N.
2. `commentDeferredFindings` posts the one batched, fingerprint-deduplicated comment on the target, then rereads the target's listed fingerprints. A missing fingerprint fails closed before any body write, with the recovery to run the same gate command again.
3. When the target came from the closing relationship, `commentDeferredFindings` rewrites the PR body read just before the write, through `editPr`. Each closing reference to issue N found by `BODY_CLOSING` outside fenced code and code spans becomes `Refs #N`. A body with no `Refs #N [slice: <id>]` line gains the last line `Refs #N [slice: pr-<PR number>]`. The tool writes nothing when the rewritten body would not resolve to issue N through `selectPrClosingIssue`.
4. The tool rereads `closingIssuesReferences` and returns `closingRelationship` with `issue`, `released`, `reason` and `recovery`. `judge-pass.mjs` and `close-gate-findings.mjs` print it. The standalone review gate posts no deferral comment and makes no body edit.
5. `merge-pr` adds the precondition `deferral_target_closing`. It refuses, also under `--check`, while a same-repository closing issue holds a trusted deferral comment from this PR (trust per ADR 0248). The refusal names the issue, the source and the recovery.
6. The release is the one tool path that turns a closing reference into a slice line. It stays no judge remedy under `SPEC-SLICE-PR-KEEPS-CLOSING-REF`.

## Rejected alternatives

- A new marker or ledger entry that tells `merge-pr` which issue holds the deferral. The deferral comment on the issue already is the durable record.
- Keep the closing keyword and reopen the issue after merge. It depends on a person after the issue has closed.
- Fail the gate while issue N stays linked. A manual issue link would fail every retry. The merge precondition blocks the merge instead.
- A plain `Refs #N` with no slice tag. Startup, the draft-gate spec read and the PR-description check would lose issue N.
- Scan commit messages for closing keywords. `closingIssuesReferences` is the closing relationship the gate and `merge-pr` check.

## Consequences

A deferred finding never rides a PR that closes its tracker. The release edit changes the PR body, so the body-reading angles of ADR 0256 and ADR 0257 rerun once at the next same-head round. A later edit that restores a closing reference is rewritten by the next lifecycle gate round that defers, and `deferral_target_closing` refuses the merge until then. The body-only converged `draft_gate` exit counts the release edit as the body edit it requires. A `pr_body` act thread stays open while the live body equals the deferral release of the recorded body, because the release is the tool's own edit and not the judge's remedy; `close-gate-findings` reads the recorded body from the digest-keyed `pr-body` file, which a same-head context rebuild leaves in place.
