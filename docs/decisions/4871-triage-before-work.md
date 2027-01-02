# 4871. An issue is triaged before work on it starts

## Status

Accepted, 2027-01-01 ([issue 4871](https://github.com/mfittko/dev-loops/issues/4871)).

Amends [ADR 3717](./3717-thread-mode-judge-pointer-exemption.md) and [ADR 0315](./0315-ask-dialog-merge-approval-record.md).

## Context

An orchestrator could file issues from its own findings and start lanes on them, and no command objected. The filer set the priority, startup read none, and the drift stopped only when the operator noticed it.

## Decision

1. An existing judge sets the verdict of an issue: `accept`, `refuse` or `duplicate`, with a priority level. The order leaves out the labels and the milestone.
2. The verdict is one comment on the issue with a marker line. The oldest verdict of a trusted author counts and is not replaced. A label alone is no verdict, because the filing session can set it.
3. `loop startup --issue` refuses a P3 issue, an issue without a verdict and a refused issue, unless an open closing PR exists.
4. The operator's yes for a refused start or for filing is a separate record. On Claude Code it is the signed record of the ask hook. On Pi and Codex it is the operator answer file with a visible comment. One signed reader serves the start and the filing question, and it accepts a record only when the signed question equals the filled question. For a start, `issue triage --confirm` turns the record or the answer file into one comment, which every later reader uses.
5. The checks prevent mistakes. They are no authentication.
6. A judge pointer whose work-order ref names `issue_triage` is exempt from `GATE_COORDINATOR_REQUIRED`, as one that names `external_threads` is.

The order of filing and starting is owned by `ARTIFACT-TRIAGE-START-ORDER` in [artifact authority](../../skills/docs/artifact-authority-contract.md#triage-and-start-order).

## Consequences

Each issue needs one judge dispatch before its first automatic start, and each refused start costs one coordinator dispatch. An issue from before this change needs one triage and no operator step for P0 to P2. A P3 or refused issue starts through `--issue` only with a start confirmation. Without permission to comment on the repository no verdict can be recorded.

## Rejected

A separate triage role needs a new role in each harness. A replaceable verdict lets a second judge run replace an unwelcome answer. A second check at the work-order emission adds a second place to maintain.
