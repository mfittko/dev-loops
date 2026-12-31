# Immutable spec-authority contract

Canonical owner for immutable spec authority across the review / judge / fixer / gate / re-entry pipeline. The canonical tracker artifact's Acceptance Criteria, Definition of Done, and Non-goals are the immutable spec authority for a run. Reviewers report evidence and propose remedies; judges decide dispositions; fixers choose and validate implementation. None of those roles may add, remove, weaken, override, silently reinterpret, or replace the canonical spec.

The deterministic enforcement lives in `packages/core/src/loop/spec-authority.mjs`; the judge-pass bridge (`scripts/loop/judge-pass.mjs`) enforces it at the seam between fan-in and the fixer. This document is the normative source; other docs and harness prompts MAY summarize the outcomes and identities for operational guidance, but MUST NOT redefine, weaken, or override the rules defined here.

Adoption: a run engages the enforcement by invoking the judge-pass bridge with `--spec-file` (plus `--content-digest` and the judge's `--spec-authority-verdict`). The live dev-loop conductor passes those on every gate round by default (ADR 0061, `docs/decisions/0061-engage-spec-authority-in-live-conductor.md`): `skills/dev-loop/SKILL.md` Phase 3.5 and `gate-review-sub-loop-contract.md` always run the `scripts/loop/spec-context.mjs` CLI seam to derive the spec/digest identities and always invoke judge-pass with them.

## Two independent revision identities

Every review, judge, fixer, gate, carry-forward, and re-entry record pins two independent identities plus the exact criteria it covered:

- `specDigest` — a deterministic digest of the normalized authoritative AC/DoD/Non-goals (`computeSpecDigest`). It identifies what the work is required and forbidden to do. It is `sha256:<hex>`.
- reviewed implementation revision — `headSha` (bare hex) plus a `contentDigest` (`sha256:<hex>`) of the implementation/prose actually reviewed. It identifies what the reviewer evaluated.

<!-- rule: SPEC-AUTHORITY-REVISION-IDENTITIES -->
`SPEC-AUTHORITY-REVISION-IDENTITIES`: `specDigest`, `contentDigest`, and `headSha` are distinct identities. `specDigest` MUST NOT be derived from `headSha`, and a new `headSha`/`contentDigest` MUST NOT masquerade as a spec change. `buildRevisionIdentity` fails closed when the identities collide or when a spec digest embeds the head SHA.

### `specDigest` is derived from the authoritative matrix, not a redundant checklist projection (#2016)

`extractSpecFromBody`, the canonical `computeSpecDigest` input for a tracker-backed body, sources acceptance-criteria and definition-of-done text from the AUTHORITATIVE AC→DoD mapping matrix (`detectAcDodMatrix`, the #1951 "matrix on the issue" table) whenever the body carries one that parses as valid. The issue-side Acceptance criteria / Definition of done list-form CHECKLISTS are a presentation projection of that matrix (`derivePrChecklistsFromIssueMatrix` derives the PR-side checklist from the same rows). They are NOT part of the hashed identity when a valid matrix exists.

These edit classes leave `specDigest` unchanged, because they never touch the hashed matrix:

- adding, removing, or reformatting a list-form checklist alias (Acceptance criteria / Definition of done checkboxes) that projects an unchanged matrix;
- canonical heading normalization and checklist marker/whitespace normalization of any such alias, or of the matrix heading/cell whitespace itself.

Any change to the matrix content (a criterion's text, its completion-evidence cell, or the row set) changes `matrix.rows` and produces a new `specDigest`, which re-invalidates through `resolveCriterionInvalidation`. A changed Non-goal (read from the Non-goals section at any heading level; the name rank of the next paragraph selects that section, also with a valid matrix) also changes the digest. This equivalence never exempts a genuine acceptance-criterion, completion-evidence, or Non-goal change from review.

Fail-closed default: when the body carries no matrix, or `detectAcDodMatrix` reports `found: false` or `valid: false` (empty, malformed or identifier-only), `extractSpecFromBody` hashes the extracted checklist text directly. The fallback reads the AC, DoD and Non-goals sections at any heading level (`##` first, H1 last), and the heading level decides only between names of the same rank; a selected H1 whose name is not an exact name gives only the lines directly under it, without its sub-sections. The name rank decides first: an exact name (`Acceptance criteria`, `Definition of done`, `DoD`, `Non-goals` or `Non goals`) wins, then a decorated spelled-out name, then an alias, and a heading that names the matrix comes last among the decorated and alias forms below H1. An H1 with a decorated or alias name is selected only when no deeper heading without a matrix name matches. `requireSpecFromBody` refuses an empty AC or DoD with a message that names the expected shape (`EXPECTED_SPEC_SHAPE`). An edit not positively proven equivalent is never narrowed into a weaker or empty digested surface.

## Whole-spec disposition and the four named outcomes

<!-- rule: SPEC-AUTHORITY-WHOLE-SPEC-EVAL -->
`SPEC-AUTHORITY-WHOLE-SPEC-EVAL`: for every finding the judge evaluates the finding AND each proposed remediation against the COMPLETE authoritative AC/DoD/Non-goals identified by `specDigest`. A citation to one supportive criterion is insufficient: a decision's `checkedCriteria` MUST cover every criterion id or it cannot produce a valid disposition (fail closed).

<!-- rule: SPEC-AUTHORITY-CLUSTER-EXPANSION -->
`SPEC-AUTHORITY-CLUSTER-EXPANSION`: the judge keys each decision by `clusterId`. The validator expands that decision to every member finding of the cluster before the coverage check. A finding in no decided cluster refuses with `spec_authority_uncovered_finding`. A member whose own decision has a different outcome from its cluster decision refuses with `spec_authority_cluster_conflict`.

The judge selects exactly one named, machine-readable outcome per finding:

| Outcome | Meaning | Resolution |
|---|---|---|
| `valid_compliant` | finding valid, remediation compliant with the whole spec | authorize the compliant remedy (the fixer may choose among compliant alternatives and must validate the chosen one against the whole spec) |
| `finding_conflicts` | the finding conflicts with an AC/DoD/non-goal | reject the finding autonomously; it cannot trigger a fix, stale an approval, or block a clean verdict merely by existing |
| `remediation_conflicts` | finding valid, but the proposed remediation conflicts with the spec | keep the finding, reject that remedy autonomously, route to a spec-compliant alternative |
| `spec_cannot_decide` | the spec is materially ambiguous, internally contradictory, or progress requires changing/reinterpreting AC/DoD/non-goals | escalate to an explicit human-spec-decision state |

The judge-pass bridge (`judge-pass.mjs`, engaged by `--spec-file`) ENFORCES the outcomes on the fixer act list. It drops every `finding_conflicts` finding from the act list, even when its relevance disposition was `act`. It keeps `remediation_conflicts` findings actionable, and the fixer routes to a compliant alternative. It holds every `spec_cannot_decide` finding off the act list as a pending human decision, and fails the pass closed when no decidable open act cluster remains.

<!-- rule: SPEC-AUTHORITY-CONFLICT-EVIDENCE -->
`SPEC-AUTHORITY-CONFLICT-EVIDENCE`: a `finding_conflicts` or `remediation_conflicts` outcome MUST name a non-empty `conflictingCriteria` set drawn from the spec — autonomous rejection is legitimate only when it names what the finding/remedy conflicts with. A non-conflict outcome MUST NOT carry a conflict list. A `valid_compliant` outcome MUST name an `authorizedRemediation`, the `defectClass` it closes, and a `siteQuery`, unless it sets `remedyKind: "evidence_only"` or `"pr_body"` for a remedy that changes no file (`GATE-EXEC-REMEDIATION-SITE-QUERY` in [Gate Review Sub-Loop Contract](./gate-review-sub-loop-contract.md)).

<!-- rule: SPEC-AUTHORITY-STALE-REVISION-FAIL-CLOSED -->
`SPEC-AUTHORITY-STALE-REVISION-FAIL-CLOSED`: a decision pins its own `specDigest`, `headSha`, and `contentDigest`; any that is stale or mismatched against the run's current identities fails closed. A decision made against a superseded revision never authorizes a fix or a gate transition at the current one.

<!-- rule: JUDGE-OUTPUT-SCHEMA-IN-WORK-ORDER -->
`JUDGE-OUTPUT-SCHEMA-IN-WORK-ORDER`: the judge work order carries `outputSchemas`, keyed by verdict file name, and the spec-authority entry is `SPEC_AUTHORITY_VERDICT_SCHEMA` from `packages/core/src/loop/spec-authority.mjs`, whose value sets derive from the validator constants and whose field list is maintained beside the validators. The pull owns the required-read digest check, so a Pi or Claude judge computes no digest for its required reads. The Codex after-pull setup governs a Codex judge. The judge denial names only `Read` as always available.

## Last-resort human escalation

<!-- rule: SPEC-AUTHORITY-HUMAN-DECISION-LAST-RESORT -->
`SPEC-AUTHORITY-HUMAN-DECISION-LAST-RESORT`: only a `spec_cannot_decide` outcome escalates to the human-spec-decision state. A finding/remediation conflict alone does NOT justify escalation when the judge can reject it or route to a compliant alternative. A finding that needs a human spec decision stays an open act item with `pendingHumanDecision: true` and never reaches the fixer. While a decidable open act cluster remains, the judge-pass bridge exits 0 with `specAuthority.humanDecisionRequired: true`, the fixer gets the decidable clusters, and the round is never clean (ADR 3056). When none remains, the bridge fails closed (exit 1, `humanDecisionRequired: true`, no act list) and stops the loop at that state. After the decision changes the spec, the same-head rerun re-judges on the existing fan-in ledger when the spec digest differs from the one the round's judge plan pinned: the builder keeps the round and reports `rejudge`, and only the judge re-runs against the new spec (`GATE-EXEC-ROUND-RETIREMENT`, ADR 3531, which amends ADR 0333), so no operator retirement is needed and no review unit re-runs. This holds only when the prefix bytes stay unchanged (in practice `pr_body` authority, or a fixed `--prefix-file`). A linked-issue spec edit changes the evidence hash in the prefix, so the round still retires. A `draft_gate` or `pre_approval_gate` round with a `spec_cannot_decide` finding, partial or stopped, also writes an open human-decision record, `gate-human-decisions/<repo slug>/pr-<n>/<gate>-<head>.json` under the ledger root (`--tmp-root`), with the pinned `specDigest` and the fingerprint and rationale of each `spec_cannot_decide` finding (ADR 4171). `write-gate-findings-log.mjs` reads every record of the PR on a `draft_gate` or `pre_approval_gate` write that carries `--spec-authority`, and while a record pins the round's `specDigest`, at any head, refuses with exit 1 and no findings log unless the judged round holds an open act item without `pendingHumanDecision`. While such a record pins the round's `specDigest`, `upsert-checkpoint-verdict.mjs` also refuses a clean `draft_gate` or `pre_approval_gate` post, and no fixer source carries a pending finding. A clean post with no known `specDigest` refuses while the PR has any record, and its `recovery` names `--spec-authority`. A newer round log at another `specDigest` releases a pending mark for the fixer sources, and the detector's `operator_decision` route ends when neither the linked issue nor the PR description yields the round's `specDigest` (ADR 4832). The decision closes when the spec digest changes, in one of two ways, and the round then reruns: the operator answers it in an Acceptance criteria, Definition of done, Non-goals or scope row, or the orchestrator makes a row edit that passes the no-effect test of `SPEC-AUTHORITY-SPEC-CHANGE-RECORD` within the limits of <!-- rule-ref: MAIN-AGENT-OPERATOR-QUESTION-SCOPE --> `MAIN-AGENT-OPERATOR-QUESTION-SCOPE` in [main-agent contract](./main-agent-contract.md). With a known `specDigest`, the refusal `recovery` starts with `operator:` and names no command.

## Human-only spec change

Only explicit human approval recorded on the canonical tracker artifact may authorize a material spec change or reinterpretation. The approved change produces a NEW `specDigest`; every approval, disposition, fixer authorization, carry-forward decision, and gate result derived from the prior `specDigest` becomes stale and must be re-established against the new revision. `resolveCriterionInvalidation` stales the full prior-approved set when the digest changes.

<!-- rule: SPEC-AUTHORITY-SPEC-CHANGE-RECORD -->
`SPEC-AUTHORITY-SPEC-CHANGE-RECORD`: after the first `draft_gate` round, an agent MUST NOT change an acceptance criterion, its completion evidence or a Non-goal in the spec of record unless an operator decision covers the change. The spec of record is the linked issue body, or the PR body when the PR body is the spec.

- Unless the edit needs no decision (see below), the orchestrator asks the operator before the edit. The operator's answer to a `spec_cannot_decide` stop is such a decision.
- The orchestrator records the answer with `decision record --kind accept` on the issue, or on the PR when the PR body is the spec. The comment body quotes each changed row before and after. On Pi and Codex the operator posts the comment by hand, which is the existing fallback of the recorder.
- Four edits need no decision: a format change that keeps every text, a change of numbers only in completion evidence, a restore of the baseline text, and an edit by the orchestrator that passes the no-effect test. While a `spec_cannot_decide` finding is open, the limits of <!-- rule-ref: MAIN-AGENT-OPERATOR-QUESTION-SCOPE --> `MAIN-AGENT-OPERATOR-QUESTION-SCOPE` apply to all four.
- No-effect test: could any implementation or any evidence fail the old text and pass the new text, or pass the old text and fail the new text? Only a clear no passes. On a yes or on doubt, the operator decides. Three limits apply. An alignment of a criterion with verified behavior does not pass the test. A different form of evidence needs no question when the criterion names no form, and it is a changed row when the criterion names one. An external standard settles how a criterion is implemented; when the criterion forbids what the standard requires, the operator decides.
- `upsert-checkpoint-verdict.mjs` reports a changed digest. It compares the digest of each `draft_gate` and `pre_approval_gate` round with the baseline, which is the earliest `draft_gate` findings log of the PR that records a digest. On a difference the verdict body holds one `**Spec change:**` line and the result holds `specChange.baselineHeadSha`. The line changes no verdict, blocker or next action. It stays after an approved change, and the decision comment explains it.
- When a verdict post returns `specChange`, the coordinator compares the current text with the baseline text. It reads the `.spec.json` files of the two rounds (`tmp/gate-context/<repo slug>/pr-<n>/<gate>-<head>.spec.json` in the lane worktree), or the GitHub edit history of the body when a file is missing or both rounds have the same gate and head. Every changed row needs a covering decision comment, and the coordinator names the links of those comments in the hand-back evidence. When no decision comment covers a changed row, and the row is neither an exempt edit nor the operator's answer to a `spec_cannot_decide` stop, the coordinator adds one `openQuestions` entry with the scope `scope_departure` that names the uncovered rows. The lane continues.
- The orchestrator gets the answer before it merges the PR. On a yes it records the decision. On a no it restores the baseline text with `edit-issue.mjs` or `edit-pr.mjs`, and the next gate round runs against the restored spec.

## Criterion-scoped invalidation (fixer push)

A fixer push records the new `headSha`/`contentDigest` and which previously reviewed criteria its change affects. `resolveCriterionInvalidation` (same `specDigest`):

- stales the approval for each affected criterion — a fresh review pinned to the new implementation revision and current `specDigest` is required before another gate/approval transition;
- carries an unaffected criterion forward ONLY when deterministic positive proof shows both its governing spec text is unchanged AND the implementation/content surface it covers is unchanged;
- fails closed to fresh review on unknown, incomplete, or unproven impact.

The judge-pass bridge is the runtime caller. `--prior-approvals` feeds the previous clean round's durable approval record into `resolveCriterionInvalidation`, and `--approvals-out` persists the new record (revision identities + approved criteria + invalidation result). `resolveAffectedCriteria` (`--changed-paths` + `--coverage-map`) maps a fixer push's changed paths to the criteria whose declared coverage they intersect. It fails closed to the full prior-approved set (all-stale) on a changed path that matches no criterion's coverage, or when no coverage map is supplied. The carry-forward proof above is supplied through `--carry-forward-proof`.

After an authorized fixer push, thread reply/resolution and live verification finish before the required fresh review begins. Owners: `COPILOT-FOLLOWUP-VERIFY-BEFORE-RESOLVE` and `COPILOT-FOLLOWUP-RESOLVE-AFTER-REPLY` in `skills/copilot-pr-followup/SKILL.md` Step 7, and the fresh-review-context rules in `gate-review-sub-loop-contract.md`. This contract does not weaken that ordering, current-head gate evidence, CI, review coverage, approval, or merge-authorization requirements.

## Review-gate spec source and the `pr_scope` kind (ADR 0179)

The standalone `review` gate resolves its spec in this order. The first source that applies wins, and the specs of several closing issues are never merged.

1. `issue`: the PR's single closing issue, when its body passes `requireSpecFromBody`.
2. `pr_body`: the PR description, when it passes `requireSpecFromBody`.
3. `pr_scope`: the PR description, when it holds usable text but no formal spec.
4. `none`: the PR description holds no usable text after HTML comments and empty template headings are stripped. The judge does not run and every finding stays visible.

A `pr_scope` spec has `specKind: "pr_scope"` and a `scope` category. Its items are verbatim paragraph and top-level bullet excerpts of the PR description, with criterion ids `scope:<n>`. `computeSpecDigest` covers the scope items. Explicit acceptance criteria, definition of done and non-goals items on the PR description stay verbatim in their own categories, and those lists are empty when the description has none. Nothing is taken from the closing issue, and no criterion, completion evidence or non-goal is fabricated. `normalizeSpec` and `specCriterionIds` accept a spec with no acceptance criteria only when `specKind` is `pr_scope` and `scope` is non-empty. Every other spec keeps the fail-closed rule.

`draft_gate` and `pre_approval_gate` keep the strict spec contract: `judge-pass.mjs` refuses a `pr_scope` spec for them, naming the spec kind. `spec-context.mjs --body-file <path>` resolves sources 2 to 4 from a PR description file, and `--issue` is unchanged.

## Severity and batching never bypass authority

Low and nit findings receive the same whole-spec finding/remediation comparison before they may join an existing fixer pass. Severity and batching are advisory weight and scheduling; they never exempt a finding from `SPEC-AUTHORITY-WHOLE-SPEC-EVAL`.

## Cross-harness parity

The authority comparison, disposition outcomes, revision identities, invalidation, and re-entry enforcement live in `packages/core/src/loop/spec-authority.mjs`, so Pi, Claude Code, and Codex call the same core. Harness prompts are never the sole enforcement. See `cross-harness-regression-contract.md`.

## Durable re-entry

The judge's spec-authority verdict artifact and the `--approvals-out` record are durable JSON: a fresh process reconstructs `specDigest`, `headSha`, `contentDigest`, checked/affected criteria, the per-finding outcome, rejected remediations, any pending human decision, and the stale-approval set without prompt memory.
