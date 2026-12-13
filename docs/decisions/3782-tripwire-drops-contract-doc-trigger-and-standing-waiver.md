# 3782. The ADR tripwire drops the contract-doc trigger and the standing waiver, scopes the config triggers to decision keys and stops denying data

## Status

Accepted, 2026-12-12 ([issue 3782](https://github.com/mfittko/dev-loops/issues/3782)).

Supersedes [ADR 0121](./0121-standing-adr-tripwire-waiver-authorization-2026-10.md), [ADR 0252](./0252-waiver-reads-the-converged-source-ledger.md), [ADR 0301](./0301-matrix-path-only-spec-change-keeps-waiver-proof.md) and [ADR 3828](./3828-amend-0252-carried-pre-approval-gate-waiver-source.md).

Amends [ADR 0052](./0052-adr-tripwire-fail-closed.md) for the trigger set, [ADR 0119](./0119-standing-authorization-for-adr-tripwire-waivers.md) for decision bullets 2 to 6, [ADR 0132](./0132-merge-pr-enforces-adr-tripwire-and-reissues-stale-waivers.md) for decision bullets 2 and 3 and [ADR 3843](./3843-amend-0123-stale-draft-gate-spec-digest-reroutes-draft-path.md) for decisions 1 to 4.

[ADR 0123](./0123-adr-tripwire-early-surface.md) (the early surface and the `resolve_adr_tripwire` route) stays in force. ADR 3843 decision 5 stays in force.

## Context

The contract-doc trigger costs more than it catches. Every edit of a `skills/docs/*-contract.md` file blocked the ready flip until the orchestrator wrote a head-pinned standing waiver, and every later push made that waiver stale. The waiver writer refused before a clean `draft_gate` existed, refused every issue-less lightweight PR, and a trigger on a contract doc forced an amending record numbered after the PR on PR 3966 and PR 3969.

Measured on the 30 latest merged PRs that edited a contract doc without a decision record (PR 3671 to PR 3960):

- A waiver line cleared the trigger on every one of the 30.
- The trigger forced 0 decision records.
- 5 of the 30 add a rule or an agent obligation: PR 3890, PR 3830, PR 3810, PR 3758 and PR 3711. The other 25 change prose or document a code change of the same PR.

The safety measure M1 allowed at most 1 of 30 hidden behavior changes. The measure missed its threshold. The operator decided on 2026-12-12, through the ask tool, to delete the trigger as drafted and to keep a judge replay on the five rule-adding diffs as the pre-merge check (the judge flags each under `ADR-WORTHY-PERSIST`).

The machinery behind the trigger is about 800 lines of code and 1000 lines of tests. The machinery friction audit of issue 3753 ranks the contract-doc trigger first (friction 5, value 1), the matrix-naming checks sixth and the gate-config trigger on `extension-defaults.yaml` 13th. The v1.1.0 retro adds three findings: the `devloops-proportionality` trigger ignores `.pi/dev-loop/defaults.*` (D41), the raw body-write deny fires on data (L5) and `adr_required_read` over-matches config-source files (L6). The issue 3952 audit row L27 (a backticked path in a sentence can produce `spec_digest_mismatch` under the ADR 0301 tolerance) closes with the deleted tolerance.

Source: [issue 3782](https://github.com/mfittko/dev-loops/issues/3782).

## Decision

Slice `trigger-out`:

1. `check-adr-tripwire.mjs` drops trigger class 1 (`contract-doc`). The remaining classes are gate-config, rule-modality reversal, `devloops-proportionality` and `standingAuthorizations` change.
2. The waiver writer `waive-adr-tripwire.mjs`, its `pr waive-adr-tripwire` route, its tests and the merge-time re-issue in `merge-pr.mjs` are deleted. The `adr_tripwire` merge precondition stays.
3. The standing-line machinery is deleted: `buildStandingWaiverLine`, `replaceStandingWaiverLine`, `withoutStandingWaiverLines`, `classifyWaiverReason`, the `waiverWriter` flag of `edit-pr.mjs`, `readStandingAuthorization` with `evaluateStandingAuthorizationRecord`, the `standingAuthorizations.adrTripwireWaiver` schema key and the record in `.devloops`. `readDefaultBranchConfig`, `defaultFetchOrigin`, `strictIsoDay`, `extractWaiverLines` and `waiverLineChangeRefusal` stay.
4. The schema change is a hard cut. A `.devloops` that still sets `standingAuthorizations.adrTripwireWaiver` fails config load with an error that names the key. The recovery is to delete the key.
5. A leftover `adr-tripwire:allow standing-authorization ...` line in an open PR body is an invalid marker, like a bare marker, and the first marker line still wins. The block reason names the recovery: add a decision record, or the operator deletes the line in the GitHub UI.
6. The matrix-naming checks are deleted: `pathsMissingFromMatrix`, the ADR 0301 edit tolerance (`isMatrixPathOnlySpecChange`, `specDigestCurrency`, `defaultFetchIssueBodyHistory`), the `adrTripwire.unnamedContractDocs` advisory, the `issue-body/issue-matrix:<path>` stale-surface hit, both `contract_doc_not_in_matrix` lints and the stale `draft_gate` digest reroute of ADR 3843 decisions 1 to 4 (`detectDraftGateSpecStale` and the `draftGateSpecStale` input). ADR 3843 decision 5 stays.
7. The operator `adr-tripwire:allow <reason>` line, the waiver-line set equality of `edit-pr.mjs` and `create-pr.mjs`, the comment-wrapper refusal of `OPERATOR-OWNED-LINE`, `ADR-WORTHY-PERSIST` as a judge duty and `ADR-SUPERSEDE-NOT-REWRITE` stay. Their refusal texts and the reason text of the body-write deny name the operator's GitHub UI edit and a decision record in place of the deleted command. The `ADR-TRIPWIRE-STANDING-WAIVER` row keeps only these line-ownership rules, and the rule ID is not renamed.

Slice `config-key-scope`:

1. The gate-config trigger compares the parsed base and head of `extension-defaults.yaml` with the `prompt` and `developer-checklist` values of every entry under `gates.<gate>.angles` removed. Any other difference fires. A comment-only change does not fire. A side that does not parse fires the `gate-config` trigger.
2. The `devloops-proportionality` scan also reads `.pi/dev-loop/defaults.yaml`, `.pi/dev-loop/defaults.yml` and `.pi/dev-loop/defaults.json` (D41), with the field list of ADR 3210 unchanged. The `standingAuthorizations` comparison keeps reading the `.devloops` family only.
3. `lintAdrRequiredReads` builds no path matcher for a config-source path in a forecast `files=` list (L6). Rule-ID matching is unchanged. Spec-lint gets no key-path grammar.

Slice `body-write-data`:

1. Both raw body-write matchers (the Claude hook token rule `segmentWriteKind` and the shared predicates `commandContainsRawPrBodyEdit` and `commandContainsRawPrBodyApiWrite`) read the command with data heredoc bodies and quoted literals blanked, through the precise view of `stripQuotedLiterals` and `blankDataHeredocs`. The view keeps a quoted payload of `-c`, `--command` and `eval` as executable text. This relaxes the false-positive stance of PR 3244.
2. Three guards keep the matchers fail-closed: a command with an unquoted shell interpreter, `eval`, `xargs`, `source` or `.` outside data keeps the raw view; an unterminated heredoc leaves the raw text (ADR 0202); the `gh api` branch of the hook token rule fires on a non-literal endpoint.
3. The `gh api` branch of the hook token rule fires only on a literal `pulls/<n>` or `issues/<n>` path or a sub-path of one, on a `graphql` call, or on a non-literal endpoint. The sub-path keeps the hook refusal of a raw pending-review edit that ADR 3905 relies on. The endpoint rule of `commandContainsRawPrBodyApiWrite` is unchanged.

Rejected alternatives:

- Keep the standing waiver and fix its friction. It keeps about 800 lines of code for a trigger that forced no decision record in the 30-PR sample.
- The M1 fallback: a changed contract-doc line that carries a rule ID and a modality word still fires. It fires on 21 of the 30 sampled PRs, and each such PR would need a record or an operator line without the writer.
- A trigger on a newly added rule marker. It fires on 3 of 30 and catches 3 of the 5 rule-adding PRs, and it is a new mechanism.
- Classify every `extension-defaults.yaml` key into a decision list and a prose list. Two prose keys are enough, and every unlisted key fires by default.
- Rename `ADR-TRIPWIRE-STANDING-WAIVER` to `OPERATOR-OWNED-LINE`. It changes no behavior and touches about 30 files.
- Widen `commandContainsRawPrBodyApiWrite` to sub-paths and every `graphql` body write. The ruleset PUT already passes it.
- A new `unresolvable-gate-config-scan` trigger type. The existing `gate-config` trigger already fails closed.
- Key-path matching for config-source files in spec-lint. It needs a new grammar in the body, and the operator declined it.
- Keep `standingAuthorizations.adrTripwireWaiver` as an inert optional key. The operator chose the hard cut.
- Drop the body-write deny. It stays defense in depth for the operator-owned line while the agent and the operator share one GitHub credential (ADR 0119 decision bullet 8).

## Consequences

A contract-doc edit needs no waiver and no decision record. The orchestrator no longer writes a waiver, and `merge-pr` no longer re-issues one. A rule-adding contract edit relies on the judge duty `ADR-WORTHY-PERSIST`, and the pre-merge judge replay on the five rule-adding diffs of the M1 sample checks that the judge flags each one.

A `.devloops` that still sets `standingAuthorizations.adrTripwireWaiver` fails config load until the key is deleted. A PR body that still carries a standing-authorization line stays blocked on a remaining trigger until a decision record is added or the operator deletes the line.

Slice `trigger-out` changes the `.devloops` `standingAuthorizations` block, so its ready flip needs the repo owner's approval at the current head. The hand-written hook `.claude/hooks/pre-tool-use-bash-gate.mjs` of slice `body-write-data` goes through one operator commit round. The three slices land in the order `trigger-out`, then `config-key-scope` and `body-write-data`, and this record, numbered with the issue, lands with the first.
