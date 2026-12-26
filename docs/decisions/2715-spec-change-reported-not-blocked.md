# 2715. A spec change after the first draft_gate round is reported and not blocked

## Status

Accepted, 2026-12-24 ([issue 2715](https://github.com/mfittko/dev-loops/issues/2715)).

Extends [ADR 0060](./0060-immutable-spec-authority.md).

Amended by [4580](./4580-orchestrator-decides-settled-questions.md): under decision 3, an edit that passes the no-effect test needs no operator decision.

## Context

An agent can edit the acceptance criteria, the completion evidence or the Non-goals of the spec of record while its own PR is open. The next gate round reads the edited text and reports nothing, so the person who approves the merge does not see that the spec moved. Every closed gate round already records its spec digest in the findings log.

## Decision

1. The verdict post compares the digest of a `draft_gate` or `pre_approval_gate` round with the earliest `draft_gate` findings log that records a digest. On a difference it adds one `**Spec change:**` line to the verdict and `specChange` to the result.
2. The line states a fact. It changes no verdict, blocker or next action.
3. `SPEC-AUTHORITY-SPEC-CHANGE-RECORD` in [spec authority](../../skills/docs/spec-authority-contract.md) names the one way to authorize a change: an operator decision, recorded with `decision record`.

Rejected: a blocking gate check with an approval line in a comment. The harm is recoverable before the merge, because the spec text can be restored and the gate rerun. The operator already approves escalated merges and can read the line first. An agent-readable approval comment also needs authentication ([ADR 0344](./0344-recorder-hook-judges-literal-spellings.md), amended by [ADR 3355](./3355-recorder-hook-nested-run-names-git-subcommands.md)), because the operator and the agents share one GitHub account.

Rejected: sending every digest change to the open human-decision stop of [ADR 4171](./4171-open-human-decision-record.md). That stop closes when the digest changes, so it cannot also open on a digest change.

## Consequences

Findings logs are local to one host. A lane that resumes on another host takes its first round there as the baseline. A same-head rerun replaces an inline `draft_gate` log whose findings have no `judgeDisposition` and keeps no retained copy. When that log held the baseline, the rerun's digest becomes the baseline and an earlier spec change is not reported. The rule relies on the coordinator and the orchestrator, and the merge approver sees the line even when they do not follow it. Revisit the blocking design when a release retrospective finds a merged spec change with the line and without a covering decision.
