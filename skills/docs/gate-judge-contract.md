# Gate judge rules

The gate judge owns these rules for the Phase 3.5 relevance disposition, and the core [gate review sub-loop contract](gate-review-sub-loop-contract.md) indexes them.

### Phase 3.5 — Judge: relevance disposition (#1525)

<!-- rule: GATE-EXEC-JUDGE-GROUNDED-DISCOVERY -->
`GATE-EXEC-JUDGE-GROUNDED-DISCOVERY`: Optional judge context widening MUST follow these clauses:

1. Name the concrete dependency or ambiguity that requires widening.
2. Open only an exact path supplied by authenticated material or discovered through bounded filename discovery under a known existing root. Never guess filenames or directories.
3. Resolve contract references against the emitting toolchain and application references against the absolute `worktree:` line in the header block of the hash-bound `evidence` read (the key: value lines between the title's blank line and the next blank line, never a line inside a fenced body). The context builder records its reviewed application root there, independently of artifact storage. Use absolute application paths under that root, never native shell cwd: a delegated pull changes only its subprocess cwd. Gate artifact references such as prior-round ledgers resolve against the directories of the hash-bound findings and prior-verdict required reads. If that absolute locator is absent, stop before application widening and report the limitation.
4. Distinguish an empty optional filename search from an attempted file read that fails. When existing evidence suffices, do not read an absent optional candidate. When necessary evidence is unavailable, report that limitation and stop.
5. Preserve every current stop on permission/classifier denial, failed reads, missing required inputs and digest mismatch, plus immutable dispatches, pull receipts, verdict validation and judge ownership of dispositions.

The judge role template (`agents/templates/judge.md`) is the single delivery surface: its Judgment section names this rule, so the template pull inlines these clauses (ADR 2482). This rule adds no tool grant, shell command or write target.

<!-- rule: GATE-EXEC-JUDGE-PHASE -->
`GATE-EXEC-JUDGE-PHASE`: After fan-in (Phase 3) and before the fix pass (Phase 4), the
gate coordinator dispatches the dedicated `judge` agent (`agents/judge.agent.md`). The judge holds
the linked issue's acceptance criteria, definition of done, and non-goals, the PR's declared
scope, and the prior rounds' judge ledgers, and decides — per cluster — whether this PR is
the place to act on it. This is the relevance axis; it is distinct from and complementary
to the ledger `disposition`, which fan-in leaves `unjudged` (the judge is the only
authority for a disposition).

**Second-model findings (ADR 4177):** on `draft_gate`, the emitter pins a completed
`second-model-<headSha>.json` result as a `second-model` read and names one cluster per finding in
`secondModelClusterIds`. The reviewer severity is advisory: the judge sets `severity` on the
disposition of each of these clusters, and a disposition without one fails closed.

**Zero-finding skip (ADR 0302):** when `emit-judge-work-order.mjs` returns `judgeSkipped` (a
well-formed ledger with zero findings, no pinned `copilot-body-feedback` read and no second-model
finding), the round has
nothing to dispose. The gate coordinator dispatches no judge, runs no `judge-pass`, and writes the
durable log with `write-gate-findings-log.mjs` without `--judge-verdict` and without `--ledger-out`.
This is the same rule as `REVIEW-GATE-JUDGE-PHASE` on the review gate. A skipped round has no
`judge-emit-plan.json` and no approvals record.

**Open items across a base merge:** when only base merges (a conflicted one included) follow the latest closed round of the same gate, the gate context lists that round's open act items in `scope.openBeforeMerge`, and `consolidate-fanin` adds each one to the ledger as an `unjudged` finding with `openSince: <head of that round>`. The judge disposes it like any other cluster: it checks the item at the reviewed head and rejects it when that head already fixes it. The round number and a missing repeat are no reason to reject it, and a `high` stays `act`. For an item with `openSince` below `high`, this check of the reviewed head is an exception to `GATE-EXEC-JUDGE-AUTHORITY-SPLIT`.

**Inputs:** the consolidated disposition ledger (`consolidate-fanin`'s `{overallVerdict,
findings}`), the linked issue's AC / DoD / non-goals, the PR's declared scope, the
prior-round judge verdict artifacts for this gate, and — engaged by default on every gate
round (issue 2008 / ADR 0061) — the structured spec plus `specDigest`/`headSha`/`contentDigest`
the conductor derives via `scripts/loop/spec-context.mjs` (see the Dispatch bridge below).

**Dispatch (pull transport, ADR 0106).** The conductor never writes the judge's brief. After
fan-in it runs the deterministic producer over the round's sources:

```sh
dev-loops-run scripts/loop/emit-judge-work-order.mjs --repo <owner/name> --pr <N> --gate <gate> \
  --head-sha <current_head_sha> --findings-file <ledger-path> --spec-file <spec-path> \
  --identity-file <identity-path> [--prior-verdict <prior-judge-verdict-path> ...] \
  [--round <n>] [--operator-focus-file <path>] [--harness <claude|pi|codex>] [--tmp-root <checkout>/tmp]
```

The harness resolves from the environment (`CLAUDECODE`, `CODEX_THREAD_ID`, else `pi`). Pass `--harness` to override it: `claude` or `pi` omits the Codex-only setup paragraph from the work order. A coordinator that dispatches a judge to a harness other than its own must pass `--harness`.

A slice PR's reopen line lives in the PR body Non-goals when the spec comes from the linked issue. The producer reads the PR body from the pinned gate-context `pr-body` read and, when it holds exactly one closing reference, to an issue in this repository, whose number a reopen line names, carries `sliceLinkage` and `sliceLinkageIssues` in the work order. `judge-pass` arms its coercion from those pinned fields only (`SPEC-SLICE-PR-KEEPS-CLOSING-REF`).
When the gate context's `scope.acceptanceCriteria` is exactly `#<n>`, the producer reads the comments of that same-repository issue after the zero-finding skip check and pins the latest `🔬 Grill / refinement results` comment from an OWNER, MEMBER, COLLABORATOR or the viewer as a `grill-results` read, written to `<roundId>/grill-results.md`. A `trust.reviewers` login never sources it (ADR 0290). The read is absent for any other scope value and for an issue with no such comment. Unreadable comments refuse as `grill_results_unreadable`: rerun the producer at the same head once GitHub is reachable, or rebuild the round context with `write-gate-context.mjs` for a deleted, transferred or inaccessible issue, and drop or correct `--acceptance-criteria` when the caller supplied it. A comment posted after the emission changes nothing until the next emission.
Write the `--operator-focus-file` JSON only when the operator supplied round context for the judge (`GATE-EXEC-OPERATOR-FOCUS`).

Without `--prior-verdict`, the producer derives the prior verdicts from the closed prior-round ledgers (ADR 4138). It reads every `clean` or `findings_present` ledger of this gate at a head other than `--head-sha`, retained rounds included, oldest first, as `gate prior-heads` does. For each ledger whose `roundIdentity.judgeExecution` is a `j<ms>-<hex>` id, it pins `<tmp>/gate-judge/<repo-slug>/pr-<N>/<gate>-<ledgerHead>/<judgeExecution>/judge-verdict.json` from the first listed checkout whose `tmp` holds it. A ledger with a `null` `judgeExecution` (an unjudged or `judgeSkipped` round) pins nothing, and the gate's first round pins no prior read and does not refuse. An unreadable prior ledger refuses, names its file and carries an `operator:` `recovery` that names the ledger directory and deletes or edits nothing: the operator runs `scripts/github/quarantine-gate-findings-log.mjs --prev-head <head>` for a live ledger with invalid JSON, or passes `--prior-verdict` as below. For an unreadable ledger that quarantine does not move, the operator passes the first file that exists: a `judge-verdict.json` under `gate-judge/<repo-slug>/pr-<N>/<gate>-<head>/<judgeExecution>/`, the ledger file itself when it is valid JSON, or `gate-fanin/<repo-slug>/pr-<N>/<gate>-<head>/ledger.json`. A named verdict that no listed checkout holds refuses with `prior_verdict_unresolvable`, writes no plan, names the ledger and carries an `operator:` `recovery`: `--prior-verdict` replaces the whole derivation, so the operator passes one per prior ledger that stamps a `judgeExecution`, with `gate-judge/<repo-slug>/pr-<N>/<gate>-<head>/<judgeExecution>/judge-verdict.json` under the `tmp` of the checkout that holds it, or the ledger file itself when that verdict no longer exists. A ledger with no `judgeExecution` needs none. Both `operator:` recoveries end with the carrier: the orchestrator writes the approved `--prior-verdict` paths into the `round` text of the operator focus file together with the `--gate` and `--head-sha` of the refused run, and the gate coordinator passes exactly those paths at step 11 only when both values equal those of its run. The paths apply to that run only: a later head derives the paths again, or refuses and needs a new, complete list. The derivation runs after the zero-finding skip, so a round with no findings and no pinned Copilot body and no second-model finding skips even when a prior ledger or verdict is missing or unreadable. An explicit `--prior-verdict` is validated before the skip. Any `--prior-verdict` replaces the derivation completely. A pinned `judge-verdict.json` also pins the `spec-authority-verdict.json` beside it, as a `prior-spec-authority-verdict` required read, when that file exists.

The work order derives the gate round itself, from this gate's local findings-log ledgers plus the current head (the `resolveGateRound` computation that `close-gate-findings.mjs` uses, without the PR verdict surfaces), because the round must exist before the judge runs. Pass `--round <n>` only to override that derived value. The work order carries it as the judge input for the medium fix window. A value that is not a positive integer without a sign or prefix refuses as `invalid_round`.

If the round's context bundle was relocated with `--tmp-root`, pass that same root here; it
must be a listed checkout's tmp directory. It refuses a missing or inconsistent source, pins the ledger, spec, identity, evidence and
prior verdicts as hash-bound required reads, and prints `{ workOrderRef, workOrderDigest,
executionIdentity, dispatchPrompt, planPath }`. The conductor dispatches the judge with the
compact `dispatchPrompt` only, on the initial, a resumed and a replacement dispatch alike, and
never appends task prose. Changed authority (a new ledger, spec or head) requires a new
emission, which supersedes the prior reference; the pull refuses a superseded, retired or
source-changed reference as `stale_dispatch` and a missing local work order as
`local_materialization_integrity_failure`. Pass the printed `planPath` to `judge-pass` as
`--judge-plan`.

**Output:** the judge writes two verdict artifacts to the work order's `outputRefs` under
`tmp/gate-judge/<repo-slug>/pr-<N>/<gate>-<headSha>/<roundId>/` — its only writes: the relevance verdict
(`judge-verdict.json`) and the spec-authority verdict (`spec-authority-verdict.json`, see
`agents/templates/judge.md` "Immutable spec authority"). The relevance verdict's shape is validated
by `validateJudgeVerdict` (`@dev-loops/core/loop/gate-fanin`). The same `<gate>-<headSha>` directory also holds the
round's judge-pass act list at `act-list.json` (the `judge-pass --out` path), where the `ci_red` recovery finds it:

```json
{
  "headSha": "<sha>",
  "scopeDrift": { "verdict": "within_scope|drift_detected", "rationale": "...", "driftedAreas": ["..."] },
  "dispositions": [{ "index": 0, "disposition": "act|defer|reject", "failOpen": true, "lowException": "unmet_ac|regression|security", "title": "...", "detail": "...", "fix": "...", "reason": "...", "rationale": "...", "criterion": "...", "followUpDraft": { "title": "...", "body": "..." } }]
}
```

- `scopeDrift.driftedAreas` is optional for `within_scope` (including the normalized `none`) and defaults to `[]`. It is required as an array of non-empty strings for `drift_detected`.
- `index` is the cluster's `clusterId` from the consolidated ledger (the finding's 0-based
  position in `findings` only when the ledger carries no `clusterId`). One disposition per cluster.
  `title`, `detail` and `fix` are required on every disposition and `reason` on `defer` and `reject`.
  `failOpen` is an optional boolean, set on a `low` `act` that is a fail-open defect, or on a finding with `openSince` that already carries `failOpen: true` (a `defer` with `failOpen` keeps its disposition and is never floored); `GATE-EXEC-LOW-ROUND-FLOOR` owns its promotion.
  `lowException` is an optional string, one of `unmet_ac`, `regression` or `security`, that keeps a `defer` on a `low` cluster at the judge's disposition from draft round 2 on; `GATE-EXEC-LOW-ROUND-FLOOR` owns its meaning.
- `act` — a genuine defect or in-scope gap relevant to this PR's acceptance criteria / definition
  of done (a correctness bug, a fail-open/fail-closed gap, a security regression, or an AC-breaking
  defect), plus the non-defect `act` cases named below (an admitted coverage-expansion request that `VALIDATE-COVERAGE-ADMISSION` does not reject;
  a `nit` cluster member per `GATE-EXEC-LOW-ROUND-FLOOR`); the fixer addresses it. A medium or low finding whose remedy adds a new file, persisted state or a recovery path that no AC row names is never `act`; it takes `defer` (`DESIGN-SIMPLEST-FIRST`). Severity is an INPUT to the judgment, never an auto-gate:
  the judge adjudicates EVERY finding on its merits, and `GATE-EXEC-LOW-ROUND-FLOOR` bounds a cluster of only `low` and `nit` members.
- `defer` — real but belongs in a follow-up, which includes a medium or low finding whose remedy adds a new file, persisted state or a recovery path that no AC row names (`DESIGN-SIMPLEST-FIRST`); MUST carry a `followUpDraft` (soft-cap contract):
  the draft is the durable ledger record, and `judge-pass`'s batched deferral comment on a linked spec issue target (a PR target posts no comment; the verdict body's Details marker in the Deferred group records a folded finding, the visible body entry and its marker a finding without a thread, and the thread marker plus resolving reply a stamped thread)
  records the deferral (`GATE-EXEC-DEFERRAL-RECORD`). The defer bar is high (net-reduction policy): a `nit` MUST NOT get
  a verdict `disposition` of `defer` (merged into the ledger as `judgeDisposition`;
  `GATE-EXEC-LOW-ROUND-FLOOR` decides `act` or `reject` for an all-nit cluster, and the resolved thread note
  is its record; the ledger disposition of a nit stays unjudged), and
  `GATE-EXEC-LOW-ROUND-FLOOR` decides a `low` or `nit` cluster. When the judge's pulled inputs (the covering issue references in
  the pulled spec, or the prior verdicts) name an existing open issue covering the finding's
  territory, the `followUpDraft` MUST be
  titled `Append to issue N: ...`. Beyond that record, the conductor at most appends a comment
  to an existing covering issue (via `comment-issue.mjs`), and it files a new issue from a
  deferred finding only when the finding is a blocker (`MAIN-AGENT-FILING-BLOCKER-ONLY` in the
  [main-agent contract](main-agent-contract.md)).
- `reject` — out-of-scope against a named non-goal or scope boundary, or below the defer
  bar; this PR is not the place, and a follow-up is not warranted. In a gate round, never in
  thread mode, a same-defect copy of a kept finding is also a valid `reject`; the rule is in the
  judge role template (`agents/templates/judge.md`).
- `rationale` MUST name the criterion, non-goal, scope boundary, or defer-bar test the
  disposition turns on (a below-the-bar reject names the bar it failed, never a fabricated
  non-goal). In a gate round, never in thread mode, the `rationale` of a rejected same-defect copy
  may name the kept finding instead.
- `scopeDrift.verdict` is the PR-as-a-whole scope-drift verdict, distinct from the
  per-finding dispositions.

**Merge seam.** The conductor enriches the consolidated findings with the judge's
dispositions via `applyJudgeDispositions(findings, judgeVerdict)` (`@dev-loops/core/loop/gate-fanin`,
pure, fail-closed on a malformed verdict, an out-of-range index, or dispositions that do not
cover every finding), then `judge-pass --ledger-out` writes the enriched ledger, and the durable log is written from that file via `write-gate-findings-log.mjs --findings-file <ledger-out> --judge-verdict <path> --spec-authority <identity-path>`
(the same identity-stamp artifact the Spec-context seam below produces). The enriched findings carry `judgeDisposition` / `judgeRationale` / `judgeCriterion` / `followUpDraft`, which `GATE-EXEC-POST-BEFORE-FIX`'s single-surface verdict review renders.

**Disposition memory into a re-running reviewer's briefing (issue 2175, issue 2528, ADR 0109).** Every `write-gate-context.mjs` run discovers the closed prior rounds of the same gate on the PR by itself; no caller flag selects them. It reads every `<gate>-<sha>.json` findings-log ledger at a head other than `--head-sha` (checked in both prefix directions) from the main-anchored ledger directory (`--tmp-root` still wins), and every retained round `<gate>-<sha>.round-<n>.json` at a head other than `--head-sha` (a retained round at the current head is read only by the round count), and orders them oldest round first by `loggedAt`. Findings fold by `fingerprintFinding` identity, and the latest disposition of a finding wins: a later `act` removes an earlier `reject`, and a later `reject` replaces an earlier `defer`. The builder seeds every resulting `reject`/`defer`-disposed finding attributed to an angle re-running THIS round (an angle in `--angles` not named in `--carried-angles`; a carried angle's reviewer never re-runs, so it gets no hint) by reference. Earlier gates' rounds are never carried. The full cumulative list (fingerprint, angle, severity, summary, `judgeRationale`, with no entry cap and no truncation, per ADR 0086) goes to the round-bound `<gate>-<headSha>.prior-dispositions.json`, recorded as a hash-bound `prior-dispositions` required read in `requiredReads`. The rendered volatile tail carries only a "Prior-round dispositions" line with the entry count and that read line. An `act` (still-open) disposition is excluded: it is live findings territory, not do-not-re-raise memory. The read FAILS OPEN per ledger: an unreadable or malformed ledger contributes nothing. The identity and verdict checks FAIL CLOSED per ledger: a ledger whose recorded `headSha` differs from its filename SHA, whose recorded repo/PR/gate is absent or differs from this run, or whose verdict is not `clean`/`findings_present` contributes nothing. With no usable ledger (first round included), the builder omits the read and renders the same volatile tail as a round with no prior dispositions; it never blocks the write, suppresses a finding, or converts a `reject` into an approval.

**Spec-context seam (default-on, issue 2008 / ADR 0061).** Before fan-out dispatch (so its output
is available to every writer for the whole round, including Phase 3's fan-in ledger), the
conductor always runs `scripts/loop/spec-context.mjs` to derive the run's spec/digest identities
so nothing hand-derives them:

Select exactly one source from the routed canonical authority: `--issue` for a tracker
issue, or `--pr` when `canonicalSpecSource`/`specSource` is `pr_body`. The PR path
reads that PR's live body and head together; it never substitutes a linked or umbrella
issue. Any supplied `--head-sha` must equal the full live PR head SHA. Both sources
use the same formal-spec parser, digests, complete criteria and identity stamp.

```sh
content_digest=$(node <dev-loops-package-root>/scripts/loop/spec-context.mjs --repo <owner/name> --issue <linked_issue_number> \
  --content-file <reviewed-content-path> --head-sha <current_head_sha> \
  --spec-out <spec-path> --identity-out <identity-path> --jq '.contentDigest')
```

For the existing PR-body authority, use the same command with `--pr` instead:

```sh
content_digest=$(node <dev-loops-package-root>/scripts/loop/spec-context.mjs --repo <owner/name> --pr <pr_number> \
  --content-file <reviewed-content-path> --head-sha <current_full_head_sha> \
  --spec-out <spec-path> --identity-out <identity-path> --jq '.contentDigest')
```

On a fixer-push re-entry round (a prior clean round's `--approvals-out` record exists), it also
derives the AC7 affected-criteria producer's input:

```sh
node <dev-loops-package-root>/scripts/loop/spec-context.mjs changed-paths --base <prior_approved_head_sha> --head <current_head_sha> \
  --jq '.changedFiles' > <changed-paths-path>
```

**AC1 — one identity stamp, every durable record writer (issue 2008 / ADR 0061).** The SAME `spec-context.mjs` call also writes the round's revision-identity stamp once via `--identity-out <identity-path>` (`{ specDigest, headSha, contentDigest, checkedCriteria }`, `buildRevisionIdentity` + `specCriterionIds`; see `packages/core/src/loop/spec-authority.mts`). The conductor passes `--spec-authority <identity-path>` to every durable record writer this round invokes, by default, on every round: `consolidate-fanin --spec-authority <identity-path>` (Phase 3's fan-in ledger), `write-gate-findings-log.mjs --spec-authority <identity-path>`, `upsert-checkpoint-verdict.mjs --spec-authority <identity-path>` (the posted verdict record), and, on a carry-forward round, `resolve-angle-carry-forward.mjs --spec-authority <identity-path>` (the carry-forward plan). Each writer threads the identity through the ONE shared `stampSpecAuthorityIdentity`/`stampOptionalSpecAuthority` helper (`scripts/lib/spec-authority-stamp.mjs`), never recomputing it, so every gate/fixer/carry-forward record pins both revision identities and the checked criteria (judge-pass's own `--ledger-out`/`--approvals-out` carry the identities natively via its `--spec-file`/`--content-digest`/`--spec-authority-verdict` flags below).

**Dispatch bridge (runtime wiring).** After the judge agent writes its verdict
artifacts, the conductor runs the
deterministic bridge `scripts/loop/judge-pass.mjs` (`node <dev-loops-package-root>/cli/index.mjs gate judge-pass`) to derive
the fixer's **act list** for Phase 4: given `--findings-file` (the consolidated ledger) and
`--judge-verdict` (the judge's relevance-verdict artifact path), `judge-pass` validates the
verdict shape, fails closed unless the verdict's `headSha` matches the current head (a stale
verdict must never feed the fixer), fails closed unless `--judge-plan` names this round's
unretired emitted judge invocation with a matching judge pull receipt, both verdict paths equal
the plan's `outputRefs` and were written after that pull, the plan is the current emission and
reproduces the pulled work order, and the ledger the work order pinned is `--findings-file`
(with `--spec-file`, the spec and content digests must also equal the pinned ones), applies the dispositions via `applyJudgeDispositions`, and
emits the findings the judge marked `act` (`--out`), plus the enriched ledger
(`--ledger-out`). Every invocation ALSO carries the spec-authority flags derived above —
`--spec-file <spec-path> --content-digest "$content_digest" --spec-authority-verdict
<spec-authority-verdict-path>` — plus `--prior-approvals`/`--approvals-out` across re-entry
(the first round on a fresh approval chain has no prior-approvals record to pass yet), and
`--changed-paths`/`--coverage-map` together only when a coverage map exists and this round is
a fixer-push re-entry (`resolveAffectedCriteria`, ADR 0061 AC7; otherwise `judge-pass` keeps its
all-stale fallback):

```sh
node <dev-loops-package-root>/cli/index.mjs gate judge-pass --repo <owner/name> --pr <N> --gate <gate> --head-sha <current_head_sha> \
  --findings-file <ledger-path> --judge-verdict <verdict-path> --judge-plan <judge-plan-path> \
  --out tmp/gate-judge/<repo-slug>/pr-<N>/<gate>-<head>/act-list.json --ledger-out <enriched-ledger-path> \
  --spec-file <spec-path> --content-digest "$content_digest" --spec-authority-verdict <spec-authority-verdict-path> \
  [--prior-approvals <prior-approvals-path> --approvals-out <approvals-out-path>] \
  [--changed-paths <changed-paths-path> --coverage-map <coverage-map-path>] \
  > <checkout>/tmp/gate-judge/<repo-slug>/pr-<N>/<gate>-<head>/judge-pass.json &&
jq -c '{counts, scopeDrift, overridden, questions}' <checkout>/tmp/gate-judge/<repo-slug>/pr-<N>/<gate>-<head>/judge-pass.json
```

On exit 1, run `jq -r '.humanDecisionRequired' <checkout>/tmp/gate-judge/<repo-slug>/pr-<N>/<gate>-<head>/judge-pass.json`; when it prints `true`, stop at the human spec decision instead of re-running the judge.

The gate coordinator writes the durable findings log after `judge-pass`, or directly without `--judge-verdict` on a judge-skipped zero-finding round. After `judge-pass` it runs `dev-loops-run scripts/github/write-gate-findings-log.mjs --repo <owner/name> --pr <n> --gate <gate> --head-sha <current_head_sha> --findings-file <judge-pass --ledger-out> --judge-verdict <verdict-path> --spec-authority <identity-path>`, so the log carries the coerced dispositions and `upsert-checkpoint-verdict.mjs` accepts it without a rewrite. judge-pass seals that file (`<ledger-out>.seal`, ADR 0204) and stamps its `judgeExecution`; the writer refuses changed sealed bytes (`gate_artifact_out_of_band_write`) and a stamp from another execution than the verdict (`ledger_out_execution_mismatch`). Omit `--execution-mode`: the writer derives it from the keyed emit plan. If the context bundle was relocated with `--tmp-root`, also pass that root as `--context-tmp-root` to both `judge-pass` and the writer. A `fanout_fanin` `draft_gate` or `pre_approval_gate` write without `--judge-verdict` refuses `judge_verdict_required` while the round has a judge plan with no verdict yet.

The conductor hands the act list — never the full unfiltered ledger —
to the fixer pass (`GATE-EXEC-JUDGE-AUTHORITY-SPLIT`). If `judge-pass` fails closed (stale
head, malformed verdict, out-of-range index, undisposed finding, mismatched spec-authority
identity, missing or mismatched judge delivery evidence), the conductor re-runs the judge at the current head rather than degrading to
severity-only disposition or silently skipping spec authority for a wired gate. See
`skills/docs/spec-authority-contract.md` for the enforcement rules these flags carry.

`judge-pass` is also where a judge `defer` is recorded (`GATE-EXEC-DEFERRAL-RECORD`): every
`defer`-disposed finding gets a stable `fingerprint`, and the round's defers go as ONE batched
comment on the deferral comment target via `commentDeferredFindings`
(`scripts/github/_gate-finding-surface.mjs`). The target is the PR's linked spec issue when
`tracker.provider` resolves to `github` and the PR has exactly one closing issue reference (with no closing reference, a lone `Refs #N [slice: <id>]` line names issue N);
otherwise it is the PR itself, and a PR target posts no comment (a folded finding is recorded by its Details
marker in the Deferred group, which carries `issue=<pr>`; a finding without a thread by its visible body entry and marker; a stamped thread by its thread marker plus resolving reply). `judge-pass` never creates an issue and never writes a tracker
other than GitHub. The comment goes through the sanctioned `commentIssue` from
`@dev-loops/core/github/issue-ops`, never a raw `gh` call. `close-gate-findings.mjs`'s own
judge-defer pass routes through the SAME `commentDeferredFindings`, so both paths
converge on the same target. Each `defer` finding's ledger entry carries `followUpIssueNumber`,
the target's number (a PR number is a valid deferral target; a PR target gets no comment); a `reject` carries neither a target
link nor a follow-up draft, only its `fingerprint` and rationale (the one-line audit entry).
Re-running `judge-pass` for the same round reads the target's existing comments first and does
not append a fingerprint the target already lists. A thread whose finding the judge disposes
`act` is never defer-closed; it stays open until the fixed-act, evidence-only or PR-body act close,
or the converged close of `GATE-EXEC-NO-DEAD-END`, resolves it or a judge rerun changes the disposition (see `GATE-EXEC-THREAD-DISPOSITION`).

<!-- rule: GATE-EXEC-JUDGE-AUTHORITY-SPLIT -->
`GATE-EXEC-JUDGE-AUTHORITY-SPLIT`: The judge owns **relevance** (is this finding for this
PR?); the fixer owns **reproduction** (does this finding reproduce / is it a real defect?).
The fix pass (Phase 4) consumes **only the `act` list** and retains reproduction-based
rejection — a finding that does not reproduce is dead regardless of what the judge decided —
and the `DESIGN-SIMPLEST-FIRST` limit (an `act` item that needs a new file, persisted state or a
recovery path that no AC row names is a `declined` entry that names the needed addition),
but stops being the actor that decides relevance. The judge does NOT soften `must-fix` on
correctness grounds: a real defect stays a real defect; the judge decides *where* it is
fixed, not *whether* it is real. When no judge verdict is present (a gate that has not yet
wired the judge phase), the findings stay `unjudged`, and the fixer never derives a disposition from severity.

<!-- rule: GATE-EXEC-JUDGE-PRIME-AUTHORITY -->
`GATE-EXEC-JUDGE-PRIME-AUTHORITY` (parent: `PURPOSE-HIGHEST-SAFE-AUTONOMY`): When a gate round yields a finding, a disposition, a verdict or a next action, the judge decides it, except `GATE-EXEC-LOW-ROUND-FLOOR`, and the orchestrator and the operator add no line to it. For gate-round dispositions, the operator decides a point only when neither the judge nor the orchestrator can decide it or the repo requires a human to approve it. `GATE-EXEC-OPERATOR-LINE-APPROVE-MERGE` and `GATE-EXEC-OPERATOR-LINE-RELEASE-PUBLISH` are two such points. Issue #2937 (AC6, slice S5) will own the operator-line inventory of the remaining points. ADR 0188 records this rule.

<!-- rule: GATE-EXEC-LOW-ROUND-FLOOR -->
`GATE-EXEC-LOW-ROUND-FLOOR` (parent: `PURPOSE-HIGHEST-SAFE-AUTONOMY`): When the judge disposes a cluster of `low` and `nit` members, `applyJudgeDispositions` applies the floor to the disposition (ADR 0339, amended by ADR 4083). A judge `act` on a cluster holding a `low` stays `act` in every round and at `pre_approval_gate`, the cap round and the rounds past it included (`gates.draft.maxReviewRounds`, `GATE-EXEC-ROUND-CAP`), so the fixer receives it. The `nit` members ride along under the one cluster disposition. A disposition with `failOpen: true` on a cluster holding a `low` promotes the members to `medium` and stays `act`, and `failOpen` on an all-`nit` cluster is ignored. An all-`nit` cluster stays `act` in draft round 1, so the fixer fixes it, and from round 2 on it becomes `reject`. From `draft_gate` round 2 on a `defer` on a cluster holding a `low` floors at `reject` with the reason `low_floor`, and `pre_approval_gate` keeps that `defer`. A `failOpen` cluster holding a `low` is never floored, so a `failOpen` `defer` on a `low` cluster keeps its disposition (ADR 0339 amended). Three exceptions keep the judged `defer` of a `low` cluster in every round: the judge sets `lowException` on the disposition to `unmet_ac` (the low names an unmet acceptance-criteria row of the linked spec), `regression` (the low names a regression) or `security` (the judge marks the low a security item). A fully judged round with no open `act` item and no `failOpen` disposition whose findings are all `low` or `nit` composes `clean`, and a kept `low` `act` composes `findings_present`. The judge rejects a cosmetic `low` on its merits. When the judge finds a real `low` that is out of this PR's scope, the judge disposes it `defer` only when leaving it unfixed changes an operator-visible outcome (wrong guidance a conductor executes, a fail-closed gap reachable on a sanctioned path, or a demonstrable bug), and otherwise disposes it `reject`. The cap state and the round number come from one resolver, `resolveDraftRoundCap` (`scripts/github/write-gate-context.mjs`, the completed-round count including the round being posted against `isPastRoundCap`), shared by `judge-pass.mjs`, `write-gate-findings-log.mjs` and `emit-fixer-work-order.mjs`. `resolveDraftRoundCap` returns round 0 for every gate except `draft_gate` (`pre_approval_gate` counts its own cap rounds through `countCapRounds`, `GATE-EXEC-ROUND-CAP`), so `pre_approval_gate` is never round 1 and an all-`nit` `act` there is rejected. The resolver also returns `lowFixCapped`: false for `draft_gate` in every round, and true for `pre_approval_gate` in every round. `judge-pass.mjs` and `write-gate-findings-log.mjs` pass it to `applyJudgeDispositions` as `pastCap`, so an all-`nit` cluster becomes `reject` at `pre_approval_gate` and a `defer` on a `low` cluster is not floored there. A `failOpen` cluster holding a `low` still promotes to `medium` and stays `act` (a non-`high` `failOpen` act item reaches the fixer at the cap, `GATE-EXEC-SOFT-CAP`), and `high`, `medium` and `question` are unchanged. `emit-fixer-work-order.mjs` admits an act list that holds a `low` in every round, so a judge `act` or an operator `fix:` decision on a `low` reaches the fixer, and refuses an act list of only `nit` items outside draft round 1 with the typed code `low_floor`. The floor records the same code as the judge reason. `judge-pass.mjs` names each judge `act` or `defer` cluster that it changes in its `overridden` output. A legacy ledger that still holds a floored `act` on a `low` recovers by re-running `judge-pass.mjs`. ADR 0188 records the nit floor, ADR 0339 records the `defer` floor and its three exceptions, and ADR 4083 records that a judge-kept `low` `act` reaches the fixer.

<!-- rule: GATE-EXEC-OPERATOR-LINE-APPROVE-MERGE -->
`GATE-EXEC-OPERATOR-LINE-APPROVE-MERGE` (parent: `PURPOSE-HIGHEST-SAFE-AUTONOMY`): When `merge-pr.mjs` reports `size_budget_human_approval` for a PR of escalated size or one that touches a T1 path, `merge-pr.mjs` refuses until a fresh human APPROVED review or the head-pinned `approve merge <sha>` line written by the operator exists. An `approve merge <sha> patch-id <id>` line whose patch-id matches the current diff also satisfies it (ADR 0279). Under Claude Code the operator's yes answer to the approval question writes that line through the hook (`MERGE-ASK-APPROVAL` in [merge preconditions](./merge-preconditions.md), ADR 0315). On a machine with the hook key only the hook-posted line counts. The judge cannot decide this line because it accepts the review and rollback cost of an oversized change, a repo-required human approval that no code-relevance finding supplies. ADR 0188 records this rule.

<!-- rule: GATE-EXEC-OPERATOR-LINE-RELEASE-PUBLISH -->
`GATE-EXEC-OPERATOR-LINE-RELEASE-PUBLISH` (parent: `PURPOSE-HIGHEST-SAFE-AUTONOMY`): When a stable release tag or an npm publish is due, the operator owns the decision and records it per the release runbook (the `approve release v<version>` record, or `approve release gh-wire v<version>` for gh-wire), and no agent pushes a stable tag or publishes without that record. The judge cannot decide this because a release is an irreversible external act that the release runbook assigns to a human, and the judge reviews a PR head, not a registry state. ADR 0188 records this rule.

<!-- rule: GATE-EXEC-JUDGE-NOT-FRESH -->
`GATE-EXEC-JUDGE-NOT-FRESH`: The judge starts in a fresh context by default on every harness. The ID names its memory, which is not fresh.
The judge is the designated memory: it sees the round history so it can notice accretion, self-renewing churn, or findings-about-a-fix. Its memory is durable and auditable rather
than implicit: `emit-judge-work-order.mjs` derives the prior-round judge verdict artifacts from the closed prior-round ledgers (or takes them as `--prior-verdict`) and pins them as hash-bound required
reads of the work order. A prior `judge-verdict.json` also pins the `spec-authority-verdict.json` beside it when that file exists. A prior-round ledger that is passed as `--prior-verdict` is a pinned required read; every other prior-round ledger is reachable only through the work order's
widening rule.

<!-- rule: GATE-EXEC-REMEDIATION-SITE-QUERY -->
`GATE-EXEC-REMEDIATION-SITE-QUERY`: Each `valid_compliant` act item's `authorizedRemediation`
MUST come with a `defectClass` and a `siteQuery`: a non-empty string, either a `git grep` pattern
or a space-separated symbol list, never an array, that the fixer runs at the head. `validateSpecAuthorityDecision` rejects a `valid_compliant` decision
that lacks either, with a typed error (`code: "spec_authority_decision_invalid"`, `decisionIndex`, `field`).
A `valid_compliant` decision with `remedyKind: "evidence_only"` (the remedy changes no file) needs neither field and never
enters the fixer act list. A `valid_compliant` decision with `remedyKind: "pr_body"` (the only remedy is a PR-body edit) also needs neither field; it stays an open act item, and `isDeltaBodyItem` treats it as a PR-body item even when the item names a file, so `delta_body_only_act_set`, the gate-coordination body-only branch and `composeBodyOnlyConvergedDraftGate` (`body_item_locatable`) all route it. The judge runs `dev-loops-run scripts/loop/check-judge-decision.mjs --file <spec-authority-verdict path>`
before it hands back. For a matcher or guard defect (`defectKind: "matcher"`), the decision also lists
the accepted and rejected input forms (`acceptedForms[]`, `rejectedForms[]`) alongside its
`siteQuery`, and the fix adds one row per form in one test table. For doc, comment or fragment lag (`defectKind: "doc_lag"`), `statedSurfaces[]`
lists every stated surface of the changed rule: PR body scope, changes fragment, JSDoc, hook
header and doc comment. A decision that supplies those lists under another `defectKind` is rejected. Before the judge authorizes a remediation, it checks the remedy against
the repo's registered rules (`skills/docs/required-rules.json`). A clustered act item may carry `siblingRemediations[]`, one entry per sibling with differing remediation text
(`fingerprint` plus its text fields); the fixer runs each sibling `siteQuery` and covers its sites in the item's record,
and the act list carries the entries. The fixer fixes every site the
query returns, or records a skip reason for each skipped site (`returnedSites[]` and `sites[]`).
The full fixer disposition carries `siteCoverage[]` keyed by act-item fingerprint. The verifier checks each site coverage record a handoff carries and refuses no act item for a missing record. CI failure orders report only `{ headSha }` (with `"ciState": "pending"` while CI is pending) after running the same queries and fixing the sites. The following coverage fields apply only to the fixer disposition. A query that returns no site records a
non-empty `noSitesReason` in place of `returnedSites[]`. A doc_lag item needs a fixed or skipped
site for every `statedSurfaces[]` entry. A matcher item needs one
`input_form` site per listed accepted and rejected form. `verify-fixer-disposition.mjs` fails a record that leaves a returned site neither fixed nor skipped with a
reason, and `ruleCitations[]` entries MUST be rule IDs in the dev-loops registry `skills/docs/required-rules.json` (no consumer registry is consulted). A fixer that finds a remedy in conflict
with a registered rule applies the compliant form and cites the rule ID in `ruleCitations[]`.
An `input_form` site is covered when it is `fixed` with a test, or `skipped` with a concrete reason that is not a `FILL:` placeholder. A record that a handoff carries must still account for its query sites and forms.
