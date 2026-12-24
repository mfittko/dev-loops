# 4125. The ADR tripwire blocks on consumer-listed trigger paths

## Status

Accepted, 2026-12-24 ([issue 4125](https://github.com/mfittko/dev-loops/issues/4125)).

Amends [ADR 0052](./0052-adr-tripwire-fail-closed.md) for the trigger set.

## Context

`ADR-WORTHY-PERSIST` covers any architecture-shaping decision, on a consumer repo too (operator direction of 2026-12-15). The tripwire fired only on dev-loops surfaces. Every other consumer decision depended on the reviewer's RFC-escalation check.

Source: [issue 4125](https://github.com/mfittko/dev-loops/issues/4125).

## Decision

A consumer lists globs under `decisions.triggerPaths` in the `.devloops` family file. The list is empty by default.

1. A changed, renamed or deleted path that matches a glob fires `adr-trigger-path`. A decision record or the `adr-tripwire:allow <reason>` line clears it. The operator decided on 2026-12-15 that a match blocks: listing a glob is the opt-in.
2. The globs come from the effective family file at the PR head. A glob listed at the merge base and missing at head fires `adr-trigger-paths-removed`. The head read is sound because a head list that passes the removal check holds every glob of the merge base, so matching against it is at least as strict as matching against the merge-base list. A PR that adds a glob trips on its own matching paths.
3. A missing list, an unparseable family file and a list that is not an array of non-empty strings read as empty. The strict config schema already refuses a malformed list at the gates.

Rejected alternatives:

- Fail closed on a malformed list. It changes the tripwire for repos that never opted in.
- Compare the list as a proportionality field. The opt-in PR that adds the first glob would trip as a removal or a loosening does.
- An advisory match by default. The operator decided that a match blocks.

## Consequences

A consumer architecture change needs a record or an operator waiver. Each tripwire run reads the head family file once. A records folder key and date-stamped record names are not covered.

A glob added to the base after the branch point applies once the PR contains that commit. A symlinked family file is a limit: the tripwire reads the link target text, so the list reads as empty.
