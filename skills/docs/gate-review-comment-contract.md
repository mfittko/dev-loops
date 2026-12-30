# Checkpoint Verdict Comment Contract

Canonical owner for gate-review **verdict field** rules for the two gate boundaries in
the dev-loop workflow: `draft_gate` and `pre_approval_gate`.

## Gate tiers (issue #1913)

A gate's tier depends on one question: does it block a lifecycle transition? The canonical
encoding lives in `scripts/github/_gate-names.mjs` (`LIFECYCLE_GATES` / `REVIEW_GATE`).

| Gate | Tier | Blocks a transition? | Verdict evidence? |
|---|---|---|---|
| `draft_gate` | lifecycle | yes — draft→ready | yes (this contract) |
| `pre_approval_gate` | lifecycle | yes — ready→merge | yes (this contract) |
| `review` | informational | no — gates nothing | no (never satisfies lifecycle-gate evidence) |

A "run through the gates" / "gate this PR" request means the lifecycle gates, never the
informational `review` pass — see the review-intent short-circuit carve-out in
[Dev Loop Skill](../dev-loop/SKILL.md).

## Purpose

Gate-review verdicts expose the gate, reviewed head, result and currency in the PR conversation.

<!-- rule: GATE-COMMENT-SINGLE-SURFACE -->
`GATE-COMMENT-SINGLE-SURFACE`: A gate round produces exactly ONE new visible surface: a single PR
review of type COMMENT, posted by `upsert-checkpoint-verdict.mjs`. Its body carries the required
verdict fields below. With `--findings-ledger`, the same review also carries the round's
findings: the locatable ones that may open a thread (`GATE-COMMENT-INLINE-SEVERITY-FLOOR`) as its inline comments, the rest in the body.
Each finding carries an invisible fingerprint+disposition marker that `GATE-EXEC-FINDING-THREADS`
reads back for cross-round suppression and deferral tracking
([Gate fixer rules](./gate-fixer-contract.md#finding-threads-and-disposition)).
No separate verdict issue comment and no separate findings review is posted. Three exceptions exist:
the opt-in findings comment (`gates.postFindingsComments`, `GATE-COMMENT-IDENTITY-DISJOINT`),
the once-per-head untrusted-comments-skipped note (`<!-- dev-loops:untrusted-comments-skipped head=<sha> -->`,
ADR 0247, `GATE-REVIEW-COMMENT-TRUST`; it names counts and author logins, never comment text) and
the batched deferral comment (`<!-- dev-loops:deferred-summary -->`) that `judge-pass.mjs` and
`close-gate-findings.mjs` post for a round's deferred findings, at most one per tool run, on the
linked spec issue (ADR 0092, `GATE-EXEC-DEFERRAL-RECORD`) on lifecycle gates; the standalone `review` gate posts no deferral comment on any target (`REVIEW-GATE-JUDGE-PHASE`). When the target is the PR itself no
deferral comment is posted: a folded entry is recorded by its marker in the group it renders under in `Details`, a finding without a thread by its visible body entry and marker, a stamped thread by its thread marker plus resolving reply.

<!-- rule: GATE-COMMENT-SUPERSEDE-OUTDATED -->
`GATE-COMMENT-SUPERSEDE-OUTDATED`: When a new `draft_gate` (resp. `pre_approval_gate`) verdict
is created, `upsert-checkpoint-verdict.mjs` folds the SAME gate's prior verdict reviews recorded
at EARLIER heads via GitHub's `minimizeComment(classifier: OUTDATED)`. It runs only when the
poster already holds evidence of a prior same-gate verdict at a different head (never on a
first-ever verdict). It never touches the just-posted current-head verdict or the OTHER gate's
verdicts, skips already-minimized reviews, and is bounded by a cap. It is BEST-EFFORT and
fail-open: a minimize failure logs a `minimizeWarning` on the result and never fails the verdict
post. Minimizing collapses and never deletes.

The body's per-angle breakdown has up to THREE TRACKS, rendered at TOP LEVEL, NEVER as a markdown
table. The third, folded, track is disposition-gated (`GATE-COMMENT-INLINE-SEVERITY-FLOOR` below):
1. **Locatable findings with a thread** (each carried by its own inline PR review comment, or by one merged comment per `GATE-COMMENT-INLINE-LAYOUT`) are never
   enumerated per-finding in the body. The body states only one aggregate `**Inline findings:**`
   line: the count, a severity breakdown (leading emoji per the legend below, with the severity
   word), and the distinct touched angle names, pointing the reader to the inline comments.
2. **Body-only findings** (visible and without a thread) render in full, each as its own plain bulleted list
   item (never a table row), findings-first and severity-ordered, with a leading severity emoji
   marker (🔴 high · 🟠 medium · 🟡 low · ⚪ nit · 🔵 question, alongside the severity word), the
   finding's summary, its `file:line` linked to the blob at the reviewed head SHA when known, and
   its contributing angle(s) in trailing brackets.
   A finding the judge disposed `act` with `remedyKind: evidence_only` renders the label
   `(evidence only, no file change; its criterion stays unproven until the evidence lands)` right after
   its judge disposition, on every findings surface (verdict body, inline thread header and the opt-in
   findings comment).

<!-- rule: GATE-COMMENT-INLINE-SEVERITY-FLOOR -->
`GATE-COMMENT-INLINE-SEVERITY-FLOOR` (#2263, #2722): the judge's verdict decides what the verdict
body shows. A finding is VISIBLE (it takes the inline or body-only track) when the judge disposed
it `act`, whatever its severity, or when its severity is in `gates.<gate>.blockCleanOnFindingSeverities`,
whatever its disposition, because it blocks `clean`. A deferred `medium` is visible, and so is a
rejected finding of the angles `threat-model`, `renderer-security` and `input-validation` at every
severity (ADR 2903; a review for a human author keeps the rules of ADR 3911). A finding with no judge disposition (a round
without a judge) keeps the severity rule: it is visible when it ranks at or above
`gates.<gate>.inlineSeverityFloor`. The floor's valid values are `medium` (default), `low`, `nit`.
The severity rank order is high, question, medium, low, nit. A `question` NEVER folds at any
floor, so the operator sees it; a judge-deferred question closes through a `close-gate-findings` rerun
(`GATE-EXEC-THREAD-DISPOSITION`, ADR 0345). A locatable finding at or above the inline floor, or visible by the rule above, opens an inline thread on a create only when the judge disposed it `act` or did not judge it. One exception applies to `draft_gate` and `pre_approval_gate`: a rejected `high` opens a thread, which stays open until the operator decides. An update cannot add inline comments. A visible finding without a thread is listed in the body. Every other finding without a thread FOLDS into the
verdict body's one `Details` block, grouped by disposition: `Deferred (N)`, `Rejected (N)` and
`Not judged (N)`. Each folded entry renders as a `file:line`-prefixed (when known)
severity/angle/summary bullet plus its own INVISIBLE fingerprint marker (`disposition=deferred` only on a folded entry the judge disposed `defer`; Rejected and Not judged markers carry no `disposition` field, and neither does a folded `high`, possible only when `blockCleanOnFindingSeverities` excludes `high`, like a body-filed `high` marker) at
line start, the same shape a body-filed marker carries, so cross-round fingerprint suppression
still applies and a folded finding renders exactly once. A deferred finding keeps its deferral
comment or `issue=<n>` link, so folding hides no record (a folded Deferred marker carries `issue=<n>` for its deferral target: the recorded follow-up issue (`followUpIssueNumber`), else the PR; a `nit` member of a deferred cluster carries neither the `disposition=deferred` stamp nor `issue=<n>`, per the Nit bullet in the sub-loop contract). An `act` finding never folds and its
marker never carries `disposition=deferred`, on any track: below the floor it takes the normal
track (an inline thread when locatable, a visible body entry otherwise). A folded finding creates
NO gate-authored review thread and never enters `unresolvedGateThreadCount`
(`GATE-EXEC-FINDING-THREADS`,
[Gate fixer rules](./gate-fixer-contract.md#finding-threads-and-disposition)).
Lowering `inlineSeverityFloor` changes the no-disposition visibility rule and which locatable `act` or unjudged findings open an inline thread on a create. The config schema rejects an
out-of-vocabulary value, including `"high"`. An unrecognized severity fails OPEN (visible), whatever the judge disposition.
`blockCleanOnFindingSeverities` semantics are unaffected: the verdict is computed upstream from the
ledger, never from which track a finding renders on.

The verdict body has exactly ONE collapsed `<details><summary>Details</summary>` block, after the
visible findings and before the gate-evidence note. It holds the folded groups and the
`**Clean (N):**` angle roster, and renders only when it has content. No other collapsed block
renders in the verdict body (remaining gate blocker items render as a visible list). The visible
part holds the gate name, `Reviewed head SHA`, the verdict, the findings summary line, the visible
findings and `Next action`. `Next action` derives from the findings that somebody still has to fix: a visible finding that the judge accepted or did not judge, or a visible `high`. All findings of the round count, also those an earlier round posted. Without such a finding, without an open act item and without a gate blocker, `Next action` never reads `stay draft and fix`; it reads
`rerun gate`. The visible-versus-renderer-only split applies to the main verdict renderer and the `--findings-json` path, which hides the renderer-only lines and places its Clean roster in the one Details block; the fallback poster keeps its own layout and renders no `Blocking severities` line. The `Execution mode` and `Blocking severities` lines are renderer-only. They render
inside one HTML comment (`<!--` and `-->` on their own lines, one field per line) so the posted body
carries both values and the reader does not see them.

Every clean (zero-finding) angle is collapsed into one comma-joined `**Clean (N):**`
line inside the `Details` block, never a list/table row. A finding's full text always lives in EXACTLY ONE reader-reachable
carrier — its own inline review comment (a finding with a thread) or its own body-list bullet (every other finding, folded under `Details` or visible) —
never both, never neither, and never only the on-disk disposition ledger. The human mode (`GATE-REVIEW-SUBMIT-MODES`) adds a third exception: its visible list shows one line per cluster for body-only findings whose full text sits in the collapsed block (the first sentence of the cluster's judgeTitle, else of the primary member's summary; a question item shows its whole text), and the cut remainder of a capped inline field lives only in the ledger. The two other exceptions are in `GATE-COMMENT-INLINE-LAYOUT`: a capped field keeps its text in a collapsed details block up to the per-field bound (a further cut is marked, and text past the bound lives in the ledger), and a same-defect merged comment or bullet carries its members together and renders each distinct summary once, so a non-primary member's Failing case and any repeated text live in the ledger. Budget pressure on an
over-long round SHORTENS a body-only finding's rendered text rather than degrading it to an
omitted-count/ledger pointer. Both tracks render at TOP LEVEL, never through the
`--findings-summary`/`--findings-file` blockquoted continuation-line path. Verdict evidence
is read from that review body; a verdict posted as an ISSUE comment still validates and is still
corrected on its own surface (back-compat read).

<!-- rule: GATE-COMMENT-INLINE-LAYOUT -->
`GATE-COMMENT-INLINE-LAYOUT`: an inline finding renders in a fixed layout. The one exception is the human mode of a pending `--gate review --submit` post for a human author or a failed author read, described in the human-mode paragraphs under `GATE-REVIEW-SUBMIT-MODES`. The header line reads
`**<severity>** · <angle>[, <angle>][ · judge: <disposition>]`. A line of `file:line` references in inline code follows the header when the finding has a file. The body lines are `**Problem:**`
and `**Fix:**`, each one short statement. The renderer bounds each at a sentence boundary, never
inside a code span or fence. Supporting reasoning, evidence and the `**Failing case:**` (when the
finding carries `failingCase`) live in one collapsed `<details><summary>Details</summary>` block
in the same comment, together with the remainder of every cut field. A cut field's remainder
renders under a label that names it a continuation (`**Problem (continued):**`), so `Details`
never repeats visible text, and no `Details` block renders when nothing is hidden. The block bounds
each field so the comment stays under GitHub's size limit, and marks a cut. A comment never names a
local artifact. A code-like `**Failing case:**` (multi-line text, a shell prompt or braces) renders in a
fenced block longer than any backtick run in the content, with comment delimiters entity-encoded.
The ledger keeps the full text. Reviewer inline code spans survive into the thread, and every other
backtick outside that fenced block is escaped as an entity. Findings from different angles that describe the
same defect post as one comment. Two findings describe the same defect only when they resolve the
same file, their lines are equal or both absent, both or neither are questions, they carry the same
judge disposition and the same `remedyKind`, and their keys match. Keys match when both findings carry an equal `defectKey`,
or when neither carries one and their normalized summaries are identical. A `defectKey` on only one
of the two findings blocks the merge. A finding with no file never merges. The normalized summary is
the one `fingerprintFinding` uses: lowercase, every non-alphanumeric run collapsed to one space,
trimmed. The `defectKey` never renders and never enters the fingerprint or the marker. One merged
comment holds at most eight findings. That comment lists every angle in the header and keeps one
marker per merged finding, so each fingerprint stays suppressible. It renders the primary member's
Problem and Fix, and its Failing case under `Details`. Each further member whose normalized summary differs from every
earlier rendered member adds one `**Problem (<angle>):**` line and, when it has a recommendation, one
`**Fix (<angle>):**` line, under the same field caps. Non-locatable findings merge by the same rule
into one body-only bullet that lists every angle in its angle suffix and joins each distinct summary
with `; `, and each member keeps its own invisible marker. The bulleted findings comment and
body-filed blocks stay single-line and never render `failingCase`; that field appears only on the
inline surface.

<!-- rule: GATE-COMMENT-REVIEWER-STYLE -->
`GATE-COMMENT-REVIEWER-STYLE`: reviewers MUST write each finding by these rules.

1. Lead with the point.
2. Give one action per recommendation, as one short fix statement. The renderer collapses whitespace, so numbered steps flatten into one line.
3. Write no preamble, recap or closer.
4. Cap every list at five ranked items. The ledger holds the rest.
5. Use a matter-of-fact tone.
6. Before sending, run a pre-send check that deletes every announcing, recapping and hedging
   sentence.
7. Apply the deslop style at write time, per the
   [A/B contrast removal step](./ab-contrast-deslop-step.md).
8. On the `review` gate, a reviewer on an angle other than `gate-evidence` reports no finding about the review run itself: its validation evidence, a stale base or a suite that did not run. The standalone review does not dispatch the `gate-evidence` angle, so no reviewer on this gate reports a gap in the validation record. The `gate-evidence` filter (ADR 3905) stays for a finding that arrives anyway.
9. On the `review` gate, give a fix that replaces only the anchored line as exactly one fenced code block that holds the replacement. For a bot author the mechanical layout shows that block as one code span on the `**Fix:**` line. A recommendation that is only one fenced code block holds the exact replacement text of the anchored line, because the human mode commits it as a one-click suggestion; an illustrative snippet follows a fix sentence.

The renderer bounds each field (`GATE-COMMENT-INLINE-LAYOUT`). A filler-phrase lint flags reviewer
filler and never rewrites it.

<!-- rule: GATE-EVIDENCE-AUDIT-TWO-SURFACES -->
`GATE-EVIDENCE-AUDIT-TWO-SURFACES`: any gate-evidence completeness audit or reporting path MUST
scan BOTH verdict surfaces — the PR-review stream (`pulls/<n>/reviews`, the primary surface per
GATE-COMMENT-SINGLE-SURFACE) and the visible issue-comment stream (`issues/<n>/comments`, the
back-compat read). The deterministic post-drive audit helper is
`scripts/github/audit-gate-evidence.mjs`. It reads both surfaces through
`fetchGateEvidenceComments` and reports each gate's verdict as visible regardless of which
surface carries it. The sanctioned poster never creates an issue-comment verdict. Two documented
exceptions exist: the opt-in findings comment (`gates.postFindingsComments`,
`GATE-COMMENT-IDENTITY-DISJOINT` below), and the zero-dep fallback poster
(`skills/dev-loop/scripts/post-gate-verdict-fallback.mjs`), used only when `@dev-loops/core`
is absent, which posts a verdict issue comment as a degraded audit-trail artifact.

<!-- rule: GATE-COMMENT-IDENTITY-DISJOINT -->
`GATE-COMMENT-IDENTITY-DISJOINT`: The verdict surface and the opt-in findings comment
(`gates.postFindingsComments`, `post-gate-findings.mjs`) identify "their" comment by different
claim keys, and each tool's upsert MUST NOT ever claim the other's comment.
The verdict is claimed through its parsed verdict fields (gate name plus reviewed head); the
findings comment through its own `dev-loops:gate-findings gate=` marker. The claim seam enforces
this: the marker summarizer treats a body carrying a known machine-artifact marker token (owned by
the artifact filter in `gate-verdict-comment.mts`, delimiter-anchored so no suffixed `<token>-<x>`
variant matches) as a non-candidate UNLESS it also carries the producer-owned verdict body
heading. Within its OWN claim key each tool keys identity as it needs (the findings comment's
marker is deliberately gate-only).

This document owns the visible checkpoint verdict evidence contract only.
The relevant workflow skill owns the full PR follow-up procedure, and
[PR Lifecycle Contract](./pr-lifecycle-contract.md) owns the lifecycle that consumes this evidence.

## Scope

This contract covers exactly two gates with distinct lifecycle semantics:

- `draft_gate`: the one-time transition boundary, right before `pr ready-for-review`, per `GATE-COMMENT-DRAFT-REQUIREMENTS`.
- `pre_approval_gate`: the recurring per-head gate, right before final approval / merge readiness; each new head after post-draft changes needs a new pass.

A THIRD gate, `review` (`GATE_NAMES`, `scripts/github/_gate-names.mjs`), is a standalone,
on-demand review pass with no lifecycle obligation ([Review skill](../review/SKILL.md)). It posts
through the same single-surface poster and required-fields shape, but is a NON-EVIDENCE gate.
`review` IS a recognized gate name in the gate-comment header vocabulary
(`@dev-loops/core/github/gate-verdict-comment`). A `review` header makes the parser return
non-evidence immediately, with or without `--findings-ledger` or the gate-findings-review marker.
The parser takes the gate name only from a labeled gate field line and the head SHA only from a
labeled head-SHA field line. It never scans free text for either. A `review` comment
never satisfies `draft_gate` or `pre_approval_gate` evidence, and `GATE-COMMENT-NON-SUBSTITUTION`
applies to it symmetrically.

<!-- rule: GATE-REVIEW-SUBMIT-MODES -->
### `review` gate submit modes (#1840)

`GATE-REVIEW-SUBMIT-MODES`: `upsert-checkpoint-verdict.mjs`'s `--submit
<pending|comment|request-changes|approve|discard>` flag is SCOPED TO `--gate
review` ONLY. Passing it on `draft_gate`/`pre_approval_gate` is rejected with a
named error (never silently ignored); those two gates always submit a `COMMENT`
review per `GATE-COMMENT-SINGLE-SURFACE` and `GATE-COMMENT-NON-SUBSTITUTION`.

| Mode | GitHub review `event` | Effect |
|---|---|---|
| `pending` | omitted | Creates an author-only draft review — invisible to other reviewers until a human submits it |
| `comment` (default when `--submit` is omitted) | `COMMENT` | Submits the review immediately |
| `request-changes` | `REQUEST_CHANGES` | Submits the review; a GitHub-native branch-protection signal that can BLOCK merge until dismissed |
| `approve` | `APPROVE` | Submits the review; a GitHub-native branch-protection signal that SATISFIES a required-approvals rule |
| `discard` | n/a (DELETE) | Deletes the caller's own pending draft review (`DELETE /pulls/<pr>/reviews/<id>`); leaves nothing behind |

A headless/non-interactive review run (`--auto`) is restricted to `pending`/`comment`; `--submit
approve`/`--submit request-changes`/`--submit discard` are REFUSED headless. Since #1888,
`approve`/`request-changes` (and `discard`, #1912) also REQUIRE the explicit
`--interactive-confirm` token, passed only by the [Review skill](../review/SKILL.md)'s interactive
submit step after a human made the choice. Both the CLI parser and the
`upsertCheckpointVerdict()` runtime entry refuse these modes without the token. `--auto` still
refuses those modes even WITH the token. Headless/agent callers may use `--submit pending` or
`--submit comment`.

Submit-existing-pending (#1912, part of `GATE-REVIEW-SUBMIT-MODES`): GitHub allows only ONE
pending review per user per PR, whatever head it sits on. When the caller already has an own
SAME-HEAD PENDING review, a `--submit comment|request-changes|approve` re-run SUBMITS it via
`POST /pulls/<pr>/reviews/<id>/events` (mapped event, preserving the pending review's inline
comments) instead of POSTing a second review; `--submit discard` DELETES it; `--submit pending`
leaves it in place (a noop), except that `--human-opener-file` with `--submit pending` rewrites the
draft body. A `--submit pending` run without `--human-opener-file` replaces a draft of an older round: when the round's ledger `loggedAt` matches `^[0-9T:.+\-Z]+$` and the draft's `dev-loops:review-ledger` line directly after the header marker is absent or names another value, the poster deletes the draft and creates a new pending review from the current round. The exception is a same-head own submitted review without `--new-round`: the existing submitted-review branch then decides the result, which is `noop` or `updated` after the draft delete with no new pending review, or a refusal before the delete when the round adds an inline finding. A call with `--interactive-confirm` previews first in every mode and writes only after
the matching `--confirmed-preview` hash, so a `comment|request-changes|approve` re-run with
`--interactive-confirm` submits no draft before that preview. A STALE own pending review on a DIFFERENT head is DELETED before the
round creates a fresh review at the current head; with `--interactive-confirm` that delete runs only
after the previewed body is confirmed with `--confirmed-preview` (ADR 3905). `--submit discard` deletes the caller's own
pending review regardless of head. The submit path detects the own pending review directly off
the raw reviews list, because the same-head marker scan (`summarizeExistingComment`) cannot see an
author-only review.
The detection reads the draft body with CRLF line endings as LF. When the caller has an own PENDING review that
the poster does not recognize (its body does not carry the `review` gate header, for example a hand-written
draft), every `--submit` mode, `discard` included, refuses with error text that names `own_pending_review_blocks_post` and the
review id, and a `recovery` that names `operator` and asks the operator to submit or delete that review on the pull request and rerun `--submit pending`.
The poster never submits, rewrites or deletes such a draft and sends no create request while it exists.
`--submit discard` over such a draft refuses where it returned `noop` before. A PENDING entry with a non-integer id counts as absent.

The same one-pending-review limit applies to a `draft_gate` or `pre_approval_gate` verdict post. When
its review create fails because the caller has an own PENDING review, the poster reads the reviews list.
A PENDING review whose body starts with `Reviewer-loop draft verdict:` is a tool draft (the UI review's):
the poster submits it with event `COMMENT`, which keeps its inline comments, and posts the verdict. Any
other PENDING review is a human draft, so the post refuses with error text that names `own_pending_review_blocks_post` and
the review id (the CLI prints no `reason` field) and a `recovery` that names the review. A post with no PENDING review makes no extra call.

Human-style review (part of `GATE-REVIEW-SUBMIT-MODES`): `--gate review --submit <comment|approve>
--human-opener-file <path> --interactive-confirm` submits the own same-head pending draft in place
(same review id, no create or discard call) with a body of two parts. This paragraph covers a draft without the `<!-- dev-loops:human-review -->` boundary line; a draft with that line keeps the body from the line on and takes the opener only in front of it (see the human-mode paragraph below). The visible part is the opener
file content with trailing whitespace removed and leading indentation kept. The draft's existing body follows unchanged inside a collapsed
`<details>` block with the summary `dev-loops review details` and a blank line after `</summary>`,
so the gate header, head SHA, verdict, `Next action` line and every marker sit inside the block.
A `review` verdict is never lifecycle evidence, so the kept markers stay safe. On `approve` the
poster rewrites the `Next action` line inside the block to `**Next action:** none; the reviewer approved this PR.`
The line stays because the review parser requires it. For a draft without the boundary line, a body that already carries the wrapper is unwrapped first, so the block never nests.
`--submit pending --human-opener-file <path>` (no `--interactive-confirm`) rewrites the own same-head pending draft the same way, so the operator reads the human-facing draft on GitHub before the submit.
The pending-draft lookup reads the gate header inside the wrapper, so the rewritten draft stays the round's draft.
A `--gate review` call with `--interactive-confirm` and no `--confirmed-preview` makes no GitHub write, whatever the `--submit` mode (`pending`, `comment`, `approve`, `request-changes` or `discard`), except that `--submit discard` with no own pending draft returns `action: "noop"` and writes nothing.
It returns `action: "preview"`, `previewBody` (for `discard`, the body of the draft it would delete) and `previewSha256`, the sha256 of the submit mode, a newline and `previewBody`.
The hash binds the mode, so a hash from a `request-changes` or `discard` preview never confirms an `approve` over the same draft body.
The same call with `--confirmed-preview <previewSha256>` recomputes the mode and the body and writes only when the hash matches.
A mismatch is refused before any write, and its `recovery` names the re-run without `--confirmed-preview`.
A `--submit pending --human-opener-file` call without `--interactive-confirm` still rewrites the draft at once.
`--confirmed-preview` without `--interactive-confirm`, with `--auto`, on another gate or with a value that is not a sha256 is refused.
The poster keeps no preview record, and `--interactive-confirm` stays a token that proves only the documented command shape (ADR 0054).
The mode is refused,
before any GitHub write and with a named `recovery`, with `--auto`, without `--interactive-confirm` (except `--submit pending`),
with any `--submit` other than `pending`, `comment` or `approve`, with an empty or unreadable opener file (the refusal names the error code), with an opener that holds an HTML comment, declaration, processing instruction (`<?`) or block tag (`<details>`, `<summary>`, `<pre>`, `<script>`, `<style>`, `<textarea>`), a gate, head SHA or verdict field line that the gate parser would read as evidence, or an unclosed code fence, with
no own same-head pending draft (post `--submit pending` first), and on a body the issue/PR-id guard
refuses (edit the opener file or repeat the original `--allowed-refs`). On `--gate review` only, a finding takes the inline track when it
counts as `act`: the judge disposed it `act`, or it has no judge disposition (an unjudged finding
counts as `act`). A `defer` or `reject` finding is listed in the report body. For `draft_gate` and
`pre_approval_gate`, `GATE-COMMENT-INLINE-SEVERITY-FLOOR` states which finding takes the inline track.
On `--gate review` only, a finding with the angle `gate-evidence` is left out of the posted review: no inline comment, body list, digest or act count carries it.
On the `review` gate, a `findings_present` round left with no finding after the `gate-evidence` filter posts as `clean`, from a ledger or from `--findings-json`, including when only clean angle sections remain; `blocked` stays; the durable findings log (ADR 0275) is unchanged and keeps its verdict.
The poster returns those findings in the result field `operatorOnly`, and the coordinator reports them to the operator in its hand-back (ADR 3905, narrowing ADR 0138 for this gate).
A `review` post lists each earlier item (the ledger's `priorItems`, not-addressed items first) in an `Earlier items` block with its status (shown as "addressed", "still open" or "not checked"; the ledger and `openEarlierItems` keep `addressed`, `not_addressed` and `not_checked`) and names the previous commit (`followUpFromHead`). The poster returns the items that are not `addressed` in the result field `openEarlierItems`, present only when at least one exists.

The preview of a `--gate review` call also returns `previewComments`, a list of `{ path, line, body }`. When the call would create a review, the list holds the rendered inline comments that the create request sends. When the call would submit or rewrite the caller's own same-head pending draft, the list holds every inline comment of that draft, from the paginated comments read; `line` is absent when GitHub returns none, and a failed read fails the preview. A `discard` preview, and a preview over the caller's own submitted review, have no `previewComments`. `previewSha256` covers the mode and the body only; the body's `dev-loops:review-ledger` line carries the ledger's `loggedAt`, so an amended ledger changes the hash of a review that the call would create.
An operator changes a fact or a word of a finding with `write-gate-findings-log.mjs --gate review --amend-text <path>` (ADR 3157), then reruns `--submit pending`, which replaces the draft. The writer changes the text of the named findings and the judge text of their clusters, keeps the sealed original as `<ledger>.original-<12 hex>`, records the change in `amendments`, sets a new `loggedAt` and reseals. `gate verify-pre-approval-acts` refuses an amended ledger.

A `--gate review --submit pending` result that leaves a pending draft (`created`, `updated` by the pending opener, or the `noop` over an own same-head pending draft) carries `submitCommand`, the ready-to-run Phase 4 re-run, and, for a human PR author, `openerPath`, where the coordinator writes the opener.
`submitCommand` always carries `--require-pending` (`--gate review` only, refused at parse time on any other gate): with it the "no own same-head pending review draft" refusal fires without `--human-opener-file`, so a stale command never creates a second review.
The poster reads the PR author once per `--gate review --submit pending` run, before the body and the inline comments render. When `author.is_bot` is false, or the read fails, `submitCommand` ends with the human-style flags; for a bot author it ends with `--submit comment` and the result has no `openerPath`.
On that same pending run, for a human author or a failed read, the review takes the human mode (ADR 3911). `draft_gate`, `pre_approval_gate`, a bot author and every other submit mode keep the mechanical format and the header-first inline layout, and the Phase 4 submit mode does not change a comment already posted.
Each inline comment of the human mode keeps its agent-facing data in a hidden `<!-- -->` block that holds the header line `**<severity>** · <angles> · judge: <disposition>` (passed through `encodeCommentDelimiters`, with every `>` in it replaced by `&gt;` so the block cannot close early) and in the finding markers. The visible text is paragraph 1, a blank line and paragraph 2. Paragraph 1 opens with a severity label, the severity dot and the bold severity word (`🔴 **High (blocking):**` for `high`, `🟠 **Medium:**` for `medium`, `🟡 **Low:**` for `low`, `⚪ **Nit:**` for `nit`, `🔵 **Question:**` for `question`; a summary that starts with `blocking:`, `suggestion:`, `nit:` or `question:` loses it first), and holds the problem and the failing case as sentences. The dot is the severity emoji of the collapsed block, from one shared map, and the label is the only emoji of the visible part. An unknown severity keeps `**Problem:**` inline and `**note:**` in a list. A comment shows the judge's problem and fix (`judgeDetail` and `judgeFix`) in place of the reviewer's text when every member of the comment carries the same cluster and a judge disposition and no other inline comment of the round holds a finding of that cluster. Such a comment renders the judge's problem once and adds no sentence per further member. In every other case it keeps each reviewer's text. The failing case and a `suggestion` block stay the reviewer's. A failing case that holds a line break is a visible fenced block after paragraph 1; a one-line failing case stays a sentence. Paragraph 2 holds `**Suggested fix:**` and the fix as a plain sentence, or a `suggestion` block when the finding is line-anchored and its recommendation is exactly one fenced code block. A merged comment adds each further member's problem as a plain sentence with no angle label in paragraph 1 and its fix as a plain sentence on the `**Suggested fix:**` line before the primary's `suggestion` block, which still renders. The comment has no `file:line` line, no other emoji, no other bold label and no collapsed content, and a text cut at its field cap is not rendered (the ledger keeps it).
The body of the human mode is the opener (when one exists), the hidden line `<!-- dev-loops:human-review -->`, the list "A few more things" (every finding without an inline comment that the judge disposed `act` or left unjudged), the list "Later, not for this PR" (judge `defer`) and the one collapsed `dev-loops review details` block at the end. Each list holds one item per judge cluster (findings of the same integer `clusterId`; an unclustered finding groups by its fingerprint), and a cluster that has an inline comment has no item. Each list item is one line: the severity label, the first sentence of the cluster's `judgeTitle` (the summary when the cluster has none) and a link to its file and line at the reviewed head when the finding names a file. The item takes its label, text and link from the highest-severity member of the cluster (the first member on a tie). The item of a `question` finding holds its whole text (the `judgeTitle`, else the summary), cut at the problem cap by the sentence cut of the inline comment. A `question` finding that `judge-pass` moved from `act` to `defer` (its `judgeReason` equals the `question_defer` reason that `judge-pass` writes, `QUESTION_DEFER_REASON` in `gate-fanin.mts`) is listed under "A few more things". A `question` finding that the judge deferred itself stays under "Later, not for this PR". A judge-rejected finding renders no text in the visible part. The block holds the mechanical body, with every rejected finding listed with its judge reason in its `Rejected` group (the vocabulary guard reads only the visible part): the gate header, head SHA, verdict, judge spec, the clean-angle roster, every marker and the `Next action` line. A pending opener or a Phase 4 submit keeps the body from the boundary line on and replaces only the opener, so a re-run never repeats it.
The vocabulary guard refuses, before the preview and before any GitHub write, a human-mode inline comment, body or body with an opener whose visible text holds the words `judge`, `act`, `defer`, `reject`, `cluster`, `round`, `floor`, `unjudged`, `ledger` or `gate`, an angle name of the review angle pool in a label form (in parentheses or directly before a colon), or a rule id of `skills/docs/required-rules.json`. It scans the text before the collapsed block, without HTML comments, fenced blocks, code spans and link destinations. The refusal names the matched text. Its `recovery` is to edit the opener file for a hit in the opener, or to run `write-gate-findings-log.mjs --amend-text` and rerun `--submit pending` for a hit in finding text or judge text (`judgeDetail`, `judgeFix`). A refusal of an inline comment names the fingerprint of each finding in that comment. The poster scans only the rendered comment and detects no source. A word in judge text that the comment does not show (a text past the problem cap, or a fix replaced by a `suggestion` block) refuses nothing. For a hit in the kept human part of an existing same-head pending draft, the recovery is to run `--submit discard --interactive-confirm` first (then the same call with `--confirmed-preview` and the returned preview sha256), then rerun `--submit pending` and rerun the opener. When the ledger itself holds the word, that rerun refuses and names `--amend-text`.

A `fanout_fanin` verdict posted with `--findings-json` but NO `--findings-ledger` emits a
one-line advisory warning naming `--findings-ledger` as the missing inline-comment source,
because `--findings-json` alone files ZERO inline comments. The warning never blocks the post.

Every submit mode, including `approve`, stays a NON-evidence `review` verdict for dev-loops
gates: the `review`-header guard reads only the comment body, never the review's
`event`/`state`, so `detect-checkpoint-evidence.mjs`/`detect-pr-gate-coordination-state.mjs`
report no draft/pre-approval evidence from it.

<!-- rule: REVIEW-GATE-JUDGE-PHASE -->
### `review` gate judge phase

`REVIEW-GATE-JUDGE-PHASE`: the standalone `review` gate runs the judge between the Phase 3 fan-in ledger and the verdict post (Phase 3.5, ADR 0179). A ledger with zero findings skips the judge. The same skip applies on the lifecycle gates (`GATE-EXEC-JUDGE-PHASE`, ADR 0302), and any gate post whose `--findings-ledger` holds zero findings and that carries no `--judge-spec-source` renders the line `**Judge:** skipped, the round has no findings to dispose`. The judge takes its spec per the precedence in [Review-gate spec source and the `pr_scope` kind](./spec-authority-contract.md#review-gate-spec-source-and-the-pr_scope-kind-adr-0179); with no spec source (`none`) the judge does not run. `judge-pass.mjs --gate review` posts no deferral comment and takes no `--out`, so the round keeps one visible surface and never feeds a fixer. On a fully judged round the review verdict follows the judge act list alone. The review gate always derives the next action from the act list, and an unjudged round renders "read the findings, none was judged" (`GATE-COMMENT-REQUIRED-FIELDS`, ADR 0183, which amends ADR 0179); the judge-spec line is a new body element. Because the review ledger now carries `judgeDisposition`, the existing disposition-gated rules apply to review findings: `GATE-COMMENT-INLINE-SEVERITY-FLOOR` folds `reject` and `defer` findings below the blocking severities into the Details block, and the verdict follows the judged `act` items. An unjudged post (`none`, `unavailable`) keeps every finding in its normal track.

`upsert-checkpoint-verdict.mjs --gate review` takes `--judge-spec-source <issue|pr_body|pr_scope|none|unavailable>` and `--judge-unavailable-reason <spec_cannot_decide|judge_failed>`. Both flags are refused on `draft_gate` and `pre_approval_gate`. The reason is required with `unavailable` and refused with every other source. When the `--findings-ledger` holds at least one finding, `--judge-spec-source` is required, and `issue`, `pr_body` and `pr_scope` need every finding to carry a `judgeDisposition`, while `none` and `unavailable` need no finding to carry one. A mismatch fails closed. A judge failure (`judge-pass.mjs` exits 1) posts the review unjudged with `unavailable`; the post is never aborted. The body renders one line:

| Source | Line |
|---|---|
| `issue` | `**Judge spec:** linked issue` |
| `pr_body` | `**Judge spec:** PR description` |
| `pr_scope` | `**Judge spec:** PR description scope (no formal acceptance criteria or definition of done; informational)` |
| `none` | `**Judge spec:** none, no usable PR scope, judge not run, every finding shown` |
| `unavailable` with `spec_cannot_decide` | `**Judge:** unavailable, the judge could not decide against the PR scope, every finding shown` |
| `unavailable` with `judge_failed` | `**Judge:** unavailable, judge failed, every finding shown` |

The line is interim. The review body stays non-evidence: `parseGateReviewCommentFields` returns `null` for it.

## Separate chains per gate

Each gate runs its own independent review chain (`GATE-EXEC-SEPARATE-CHAINS`, owned by
[Checkpoint Review Chain Contract](./gate-review-sub-loop-contract.md#separate-chains-per-gate)).
This section owns only the comment-visible ledger path per gate:

| Gate | Own disposition ledger path |
|---|---|
| `draft_gate` | `tmp/gate-findings/.../draft_gate-<sha>.json` |
| `pre_approval_gate` | `tmp/gate-findings/.../pre_approval_gate-<sha>.json` |

## Review-angle ownership and non-substitution rules

Each gate's review angles are defined in the project config (`gates.draft.angles` and `gates.preApproval.angles` in `.pi/dev-loop/defaults.yaml`). A reviewer resolves each angle's authoritative persona, focus prompt, and model from the fully merged config with `node <dev-loops-package-root>/cli/index.mjs gate resolve-role --gate <draft_gate|pre_approval_gate> --angle <name>` — never by reading `packages/core/src/config/extension-defaults.yaml` directly, which carries only the shipped default and misses a consumer repo's `.devloops` override. Use the returned payload only on exit 0; a nonzero exit means stop and treat the angle as blocked. The owning definition of this rule is the Persona mapping bullet under [Pre-approval gate contract](../copilot-pr-followup/SKILL.md#pre-approval-gate-contract) in `skills/copilot-pr-followup/SKILL.md`. Consumer repos may override an angle's persona/prompt via its own `gates.<gate>.angles[]` entry in their config.

A gate round's angle set is the `resolvedAngles` of its gate-context bundle; `scripts/github/write-gate-context.mjs` selects it. Do not hardcode angle names in skill procedures or review prompts.

| Gate | Boundary it governs | Review angles | What a clean comment authorizes | What it does **not** authorize |
|---|---|---|---|---|
| `draft_gate` | Draft → ready for review | Resolved from `gates.draft.angles` in config | `gh pr ready` / leaving draft for the reviewed head SHA | final-approval readiness, merge-ready claims, or satisfaction of `pre_approval_gate` |
| `pre_approval_gate` | Final approval / merge readiness | Resolved from `gates.preApproval.angles` in config | approval-ready / final-human-approval readiness for the reviewed head SHA | draft-stage `gh pr ready` decisions for a different gate run |

<!-- rule: GATE-COMMENT-NON-SUBSTITUTION -->
`GATE-COMMENT-NON-SUBSTITUTION`: A clean `draft_gate` comment does **not** satisfy `pre_approval_gate` requirements.
A clean `pre_approval_gate` comment does **not** retroactively replace the required `draft_gate` evidence for leaving draft.

## Required fields

<!-- rule: GATE-COMMENT-REQUIRED-FIELDS -->
`GATE-COMMENT-REQUIRED-FIELDS`: Every gate-review verdict body MUST include:

| Field | Description |
|---|---|
| **Gate name** | `draft_gate` or `pre_approval_gate` |
| **Head SHA reviewed** | The exact commit SHA that was reviewed |
| **Verdict** | `clean`, `findings_present`, or `blocked` |
| **Blocking severities** | (non-clean verdicts only) Which severity levels must be clean per gate config. Renders inside an HTML comment (`GATE-COMMENT-INLINE-SEVERITY-FLOOR`). |
| **Findings summary** | Short truthful audit summary. Use `no issues found` only when the reviewed head needed no corrective change for that gate pass. |
| **Next action** | One of: `stay draft and fix`, `rerun gate`, `mark ready for review`, `await final human approval`. A clean `draft_gate` derives `mark ready for review` and ignores the caller value. A clean `pre_approval_gate` uses `await final human approval` when the caller passes none. The standalone `review` gate ignores the caller's `--next-action` and derives it from the judge act list: `fix the N item(s) this review lists`, `no change requested`, `the review could not complete; rerun it` (a `blocked` verdict) or `read the findings, none was judged`, each followed by `; this review does not approve or block the PR`. N counts distinct act items (one per cluster). |

## Optional size-budget fields

<!-- rule: GATE-COMMENT-SIZE-BUDGET-FIELDS -->
`GATE-COMMENT-SIZE-BUDGET-FIELDS`: A `pre_approval_gate` verdict MUST render the two size-budget
fields below. The [Size-budget merge gate](./merge-preconditions.md#size-budget-merge-gate-issue-1480)
adds them beyond `GATE-COMMENT-REQUIRED-FIELDS`. The poster derives them in-process
(`evaluatePrSizeBudget` against the PR's base ref) and takes no size input: `--size-budget-json`
is removed and the poster refuses it. The poster refuses before publishing when it cannot read the
diff (the recovery is `git fetch origin <baseRefName>` and a re-post) or the PR base ref (the
recovery is a re-post).
`draft_gate` and `review` verdicts do not derive the fields and render none.

| Field | Rendered line | Values |
|---|---|---|
| **Size-budget outcome** | `**Size-budget outcome:** <outcome>` | The recorded `gates.size` outcome, e.g. `pass`, `escalate`, `block` |
| **Size-budget T1 slice** | `**Size-budget T1 slice:** touched` or `**Size-budget T1 slice:** not touched` | Whether the diff touches the T1 tier |

Both fields are rendered together or not at all, and only when the outcome is supplied. The
parser still reads a `**Size-budget waiver:**` line on a verdict posted before the waiver was
removed and ignores it for every decision. A
body without the fields reads back as `null` (not a parse failure) and stays valid evidence for every
other rule in this document. Both `null` is absent size evidence. The size-budget merge gate,
consulted live by `buildPreMergeGateCheck` (`scripts/github/detect-checkpoint-evidence.mjs`) on
the authoritative pre-merge path in addition to `evaluateMergePreconditions`/the lifecycle state
machine, reads absent size evidence as "human approval required", never as a silent pass.

## Optional converged field

A `draft_gate` comment updated by a converged post of `GATE-EXEC-NO-DEAD-END` (body-only or low-only) renders one more line
beyond `GATE-COMMENT-REQUIRED-FIELDS`: `**Converged:** fixer <sha> delta sha256:<digest>`. The
`<sha>` is the full fixer commit and the digest is the sha256 of the post record.
The line appears only on a `clean` `draft_gate` comment, and it marks the two cases where `clean`
stands over open judge act items: the `GATE-EXEC-NO-DEAD-END` body-only post below (ADR 0271, valid at any `draft_gate` round up to the cap and at cap 0, ADR 0332) and the `GATE-EXEC-NO-DEAD-END` low-only post (ADR 4532, valid at every `draft_gate` round number). A body without the line reads back as absent
(unchanged). A present line that does not match the format reads back as malformed, and
`buildPreMergeGateCheck` fails closed on it. Gate coordination treats a valid line as the
`draft_gate` marker of the fixer commit's head. The marker also carries from the fixer commit to a later base merge that the full base-merge carry classifier accepts (ADR 0294, `GATE-EXEC-BASE-MERGE-VERDICT-CARRY`). The line is not merge evidence: merge still needs a
clean current-head `pre_approval_gate`.

A body-only round (`GATE-EXEC-NO-DEAD-END`, ADR 0271, ADR 0332) renders the same line at the reviewed head with
the fixer commit equal to the PR head, or to a commit that a later base merge carries from under the full base-merge carry classifier (`fixerEmitCarryAccepts`, ADR 0294; see
`GATE-EXEC-BASE-MERGE-VERDICT-CARRY` for the converged carry origin); its digest is the sha256 of the body-only evidence (the reviewed and
live PR-body digests and the act list).

A low-only post (`GATE-EXEC-NO-DEAD-END`, ADR 4532) renders the same line at the reviewed head with the fixer commit of the delivered fix; its digest covers the fixer commit and the accepted findings.

## Verdict definitions

<!-- term: gate:pre_approval_gate --> `pre_approval_gate` is the review gate that runs after Copilot convergence and before final approval or merge claims. It governs only final approval readiness for the reviewed head. The [PR Lifecycle Contract](pr-lifecycle-contract.md#2-pre_approval_gate) owns its boundary rules.

<!-- rule: GATE-COMMENT-VERDICT-VALUES -->
`GATE-COMMENT-VERDICT-VALUES`: The verdict field MUST be one of the following values, each
with the fixed meaning below:

| Verdict | Meaning |
|---|---|
| `clean` | A fully judged round (every finding carries a judge disposition) has an empty judge act list, whatever the severities; a round with an unjudged finding keeps the fan-in verdict, so no finding at a `blockCleanOnFindingSeverities` severity may remain. The `GATE-EXEC-NO-DEAD-END` body-only post (ADR 0271, medium, low or nit PR-body act items that are not fail-open and not from a security angle) is one exception. The low-only draft exit of `GATE-EXEC-NO-DEAD-END` is the other: its `clean` means the draft exit and is no proof that a reviewer checked the fix |
| `findings_present` | A fully judged round has a non-empty judge act list; a round with an unjudged finding has an issue at a blocking severity or a non-empty act list; fixes are required before the gate boundary can be crossed |
| `blocked` | The gate could not complete or a hard blocker prevented a verdict |

<!-- rule: GATE-COMMENT-BLOCKED-BY -->
`GATE-COMMENT-BLOCKED-BY`: A `blocked` verdict composed over a completed ledger names its causes in one `**Blocked by:**` line, a comma-separated list of `findings`, `unticked_checkboxes`, `size_budget` and `ci`. `upsert-checkpoint-verdict.mjs` renders the line only on a `blocked` verdict with at least one cause, and `summarizeGateReviewCommentMarkers` parses it into `blockedBy` and drops an unknown cause. The line is additive: a parser that does not know it ignores it. When `blockedBy` holds no `findings` entry, the derived next action names the next step of each cause: a `pre_approval_gate` rerun at the current head for `unticked_checkboxes`, so the `acceptance-criteria` and `pr-checklist` reviewers assess each unticked row; approving the merge at this head for a size escalate (`MERGE-ASK-APPROVAL`), or fixing the size evidence for a size block; `wait_for_ci` while CI is pending and the `ci_red` fixer route (`fix_ci_failure`) while CI fails. `emit-fixer-work-order.mjs` refuses a fix round with `blocked_without_findings` that names those steps and sets its `recovery` to them. A `--ci-file` order that also carries `--act-list-file`, whose posted verdict is blocked by `ci` alone, is the `ci_red` fixer route and is admitted (ADR 4119); `ci` mixed with another no-findings cause still refuses. The gate coordinator runs the round retirement (`GATE-EXEC-ROUND-RETIREMENT`) that a same-head rerun needs. ADR 3057 (`docs/decisions/3057-blocked-by-next-steps-and-unmet-row-findings.md`) records this rule.

Enforcement at write time and post time:

- The consolidator (`consolidate-fanin.mjs`) computes the severity `overallVerdict`. It threads
  through `--ledger-out`'s `{ overallVerdict, overallVerdictBasis?, findings, verifiedItems?, artifactDigests?, priorItems?, followUpFromHead?, provenance? }` wrapper (`artifactDigests?` and `provenance?` are present only with `--emit-plan`; `priorItems?` and `followUpFromHead?` are present only on `review`) into the durable ledger
  (`write-gate-findings-log.mjs`). `overallVerdictBasis: "severity"` marks that value as the pre-judge verdict. The findings log and the posted verdict are the authoritative verdict records.
- `write-gate-findings-log.mjs` refuses a `--verdict` that contradicts the `overallVerdict` it
  resolves before any ledger is written. With the keyed fan-in ledger present, that is the ledger's
  `overallVerdict` (the wrapper's value is ignored and `--verdict` is optional); otherwise it is the
  `--findings`/`--findings-file` wrapper's `overallVerdict`. The
  check accepts the `overallVerdict` and, on a `--judge-verdict` run with a non-empty judge act
  list, the composed `findings_present` the log persists: the judge only adds
  `act`/`defer`/`reject` dispositions
  ([Gate judge rules](./gate-judge-contract.md#phase-35--judge-relevance-disposition-1525)).
  After a judge pass the log's `overallVerdict` and `verdict` are `findings_present` whenever the
  judge act list is non-empty (`blocked` stays `blocked`), so a verdict derived from the log is
  `findings_present`. The body-only post and the low-only post of `GATE-EXEC-NO-DEAD-END` still post `clean` for a fully judged round; a round with an unjudged finding keeps the ledger `overallVerdict`, which is `findings_present` after a judge pass with open act items. A non-review write without `--judge-verdict` refuses `judge_verdict_required`
  while a `j<id>/judge-verdict.json` exists for the round (a judge emitted before the round's
  fan-out emit plan, or one emitted at or before a judge execution that a live or retained same-head ledger
  already stamps as a completed `roundIdentity.judgeExecution`, belongs to an earlier same-head round and is ignored, ADR 0275).
- `upsert-checkpoint-verdict.mjs` composes the ledger's `overallVerdict` with its open judge act
  items (ADR 0089) for the same head and gate (#1616), so a non-empty act list yields
  `findings_present` (except the `GATE-EXEC-NO-DEAD-END` body-only and low-only posts, for a fully judged round only). A fully judged round takes its verdict from the act list alone, and a round with an unjudged finding keeps the ledger `overallVerdict`. It derives the verdict by default (passing no `--verdict` is valid),
  accepts a matching explicit value, and refuses a contradiction citing this rule. A ledger
  without `overallVerdict` still refuses an explicit `clean` while its act list is not empty, except the `GATE-EXEC-NO-DEAD-END` body-only and low-only posts.
- The act list for a verdict post comes from judge-enriched data: the ledger written with
  `--judge-verdict`, or a judge-enriched `--findings-json` (its open act items also yield
  `findings_present` over a ledger). A durable log written before the judge pass carries no
  dispositions. A fan-out `draft_gate` or `pre_approval_gate` post over such a ledger refuses
  unless a `--findings-json` finding with a `judgeDisposition` covers every unjudged ledger
  finding, where coverage means the same summary text after trimming. Pass the full enriched
  findings (judge-pass `--ledger-out`), not the `--out` act list. The post counts as fan-out when `--execution-mode` or the ledger's own
  `executionMode` is `fanout_fanin`.
- No override flag exists. A round whose verdict genuinely differs from the computed one is a
  consolidator bug to fix.
- A `blocked` verdict may sit over a completed `clean` or `findings_present` ledger only when the
  writer proves a deterministic pre-approval blocker (unchecked AC/DoD), and the comment then
  records the review verdict and the named blockers.

## Disposition ledger

`GATE-EXEC-DISPOSITION-LEDGER` owns durable-ledger sequencing and content
([Gate fixer rules](./gate-fixer-contract.md#disposition-ledger-and-durable-logging)).
The visible PR comment is a summary for auditability; the disposition ledger is the
complete durable record. `GATE-EXEC-FINDING-THREADS` and `GATE-EXEC-THREAD-DISPOSITION`
([Gate fixer rules](./gate-fixer-contract.md#finding-threads-and-disposition))
own finding threads on the round's own review, and `GATE-EXEC-DEFERRAL-RECORD` owns a deferred
finding's record.

## Readable deterministic format

<!-- rule: GATE-COMMENT-VALIDATION-REPORTING -->
`GATE-COMMENT-VALIDATION-REPORTING`: Keep the visible verdict body compact, deterministic, and
slightly human-friendly (labels like `Gate review`, `Reviewed head SHA`, `Verdict`,
`Findings summary`, `Next action`; `Blocking severities` renders inside the hidden HTML comment); gate name and reviewed head SHA
MUST appear on labeled field lines from the recognized label set (`Gate review` / `Gate` / `Gate name`; `Reviewed head SHA` / `Head SHA` / `Head SHA reviewed`). Validation reporting
MUST stay concise by default — command names plus pass/fail status, aggregate counts, and
current-head CI/check status, never raw passing log streams. Any included command output
MUST be truncated to a deterministic retained-prefix length (a short truncation marker
suffix is allowed); a failure MUST show only a focused relevant excerpt, not an unbounded
raw log dump. Detailed logs MAY live in local/session artifacts or linked GitHub logs
instead of the visible audit comment. When a pass reached `clean` only after corrective changes, the findings
summary SHOULD briefly say what gap was found, what changed, and why the current head now
satisfies the gate.

## Behavior requirements

`GATE-EXEC-POST-BEFORE-FIX` owns post-before-fix ordering for both gate boundaries
([Gate coordinator rules](./gate-coordinator-contract.md#phase-3--consolidation-fan-in-synthesis-and-disposition-ledger)).

### Draft gate (`draft_gate`) comment requirements

<!-- rule: GATE-COMMENT-DRAFT-REQUIREMENTS -->
`GATE-COMMENT-DRAFT-REQUIREMENTS`: The PR MUST NOT leave draft unless a visible, current-head
`clean` `draft_gate` checkpoint verdict comment exists, per the rules below. Exception: a `GATE-EXEC-NO-DEAD-END` converged post (body-only or low-only) lets the converged `draft_gate` comment at head A that names the fixer commit stand as the comment for the fixer head, and for a later base merge that the full base-merge carry classifier accepts from it (ADR 0294, `GATE-EXEC-BASE-MERGE-VERDICT-CARRY`).

**One-time transition boundary.** `draft_gate` records exactly one decision point: the
draft → ready-for-review transition. Once a clean `draft_gate` comment exists on the PR and the
PR leaves draft, later head changes MUST NOT trigger new `draft_gate` comments. Post-draft
follow-up relies on normal review/fix loops and the recurring per-head `pre_approval_gate`.

- **Skip rule:** skip the draft gate entirely only when a clean `draft_gate` comment exists on
  the PR (any head) AND the PR has already left draft. Do not re-post it on later heads.
- While the PR is still draft, a checkpoint verdict comment for an older head SHA does not
  satisfy the current head. A new head requires a new current-head `draft_gate` comment, except that the converged comment of a `GATE-EXEC-NO-DEAD-END` converged post (body-only or low-only) at head A satisfies the fixer commit head it names and a later base-merge head carried from it (`GATE-EXEC-BASE-MERGE-VERDICT-CARRY`).
- When the `draft_gate` runs (while the PR is still draft and no clean evidence exists
  for the current head), the PR MUST receive a visible checkpoint verdict comment.
- If the `draft_gate` verdict is `findings_present` or `blocked`, the comment MUST
  state that the PR stays draft and fixes are required before retrying. Exception: when the
  round has no visible finding that is accepted, not judged or `high` (findings an earlier round
  posted count), no open act item and no gate blocker, `Next action` reads `rerun gate` per
  `GATE-COMMENT-INLINE-SEVERITY-FLOOR`.
- After the PR leaves draft, existing clean `draft_gate` evidence remains valid as a
  one-time transition record. Later head changes do not invalidate this record.
- A `draft_gate` body with a round header carries `<!-- dev-loops:round-started <loggedAt> -->`
  on the line directly after the header marker, when the round's gate context is readable. The
  Copilot round reset counts from the earlier of this value and the verdict post, and from the
  post when the line is absent.
- If a PR is already non-draft and no clean `draft_gate` evidence exists at all (no
  valid checkpoint verdict comment was ever posted), automation MUST fail closed and reconcile
  that missing draft-stage evidence before continuing.

### Pre-approval gate (`pre_approval_gate`) comment requirements

<!-- rule: GATE-COMMENT-PREAPPROVAL-REQUIREMENTS -->
`GATE-COMMENT-PREAPPROVAL-REQUIREMENTS`: Final-approval readiness MUST NOT rely only on
local or hidden artifacts; a visible, current-head `pre_approval_gate` checkpoint verdict
comment is the required auditable evidence, per the rules below.

- When the `pre_approval_gate` runs, the PR MUST receive a visible checkpoint verdict comment.
- If the `pre_approval_gate` verdict is `findings_present` or `blocked`, the comment
  MUST state that follow-up fixes are required before final approval.
- A checkpoint verdict comment for an older head SHA does not satisfy this requirement for
  the current head.

## Rerun rules

<!-- rule: GATE-COMMENT-RERUN-RULES -->
`GATE-COMMENT-RERUN-RULES`: A gate rerun MUST follow the same-head vs. new-head handling
defined below, scoped per gate recurrence: this table
governs the **recurring** `pre_approval_gate`; the **one-time** `draft_gate` is exempt from
the new-head row once its one-time transition record exists (`GATE-COMMENT-DRAFT-REQUIREMENTS`)
so the two rules do not conflict.

| Scenario | Rule |
|---|---|
| Same head SHA rerun | Idempotent behavior: do not post a second visible surface for the same gate+head. An identical rerun posts nothing; if correction is needed, update the existing review's body in place (a legacy verdict issue comment is corrected on its own surface). Inline finding comments are never re-posted — a same-head correction body-files any still-unposted finding, since GitHub exposes no endpoint to add inline comments to a submitted review. |
| New head SHA rerun on the recurring `pre_approval_gate` | A new visible checkpoint verdict review MUST be posted for the new head; the older-head surface remains but does not satisfy readiness for the new head |
| New head SHA change on the one-time `draft_gate` after a clean transition record already exists | No new `draft_gate` verdict is triggered for the new head — the one-time transition boundary already closed (`GATE-COMMENT-DRAFT-REQUIREMENTS`) |

## Fail-closed behavior

<!-- rule: GATE-COMMENT-FAIL-CLOSED -->
`GATE-COMMENT-FAIL-CLOSED`: If the required checkpoint verdict review cannot be posted
(for example due to a GitHub API error, permission restriction, or tooling failure), the
workflow MUST NOT cross the gate boundary:

- do not run `gh pr ready` (for `draft_gate`)
- do not declare final-approval readiness (for `pre_approval_gate`)

The gate boundary is not crossed until both the review verdict is `clean` **and** the
required visible PR review is confirmed posted for the current head SHA.

## Relationship to other contracts

| Contract | Relationship |
|---|---|
| `draft_gate` boundary | Governs the draft → ready-for-review transition in [Copilot PR Follow-up](../copilot-pr-followup/SKILL.md) Step 7 |
| `pre_approval_gate` boundary | Governs final-approval readiness in [Copilot PR Follow-up](../copilot-pr-followup/SKILL.md) Step 7 and the narrowed [Final Approval](../final-approval/SKILL.md) route |
| Local/session artifacts | These remain complementary; the visible PR review is the minimum required auditable surface, not a replacement for all local artifacts |
| [Checkpoint Review Chain Contract](./gate-review-sub-loop-contract.md) | Execution shape for gate inspection work |
| [Contract style guide](./contract-style-guide.md) | Rule ID and RFC-2119 conventions |
