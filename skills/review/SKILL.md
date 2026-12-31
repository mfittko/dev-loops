---
name: review
description: >-
  Standalone, on-demand review entrypoint over the shared draft+pre-approval
  fan-out/fan-in gate procedure. Runs ONE `review`-gate round on any PR — draft
  or ready, with no dev-loop lifecycle obligation — and posts the single-surface
  verdict. Never fixes, never flips ready-for-review, never moves a board item,
  and never satisfies draft_gate/pre_approval_gate evidence.
allowed-tools: read bash
user-invocable: false
---

# Review

Before drafting or revising GitHub prose, read and apply the [GitHub prose contract](../docs/github-prose.md). When delegating authorship, give the author the contract's resolved path in the assignment.

`review` is an informational gate on any PR (draft or ready). It never blocks a
lifecycle transition, waits on CI, auto-resolves, or satisfies lifecycle evidence.

**Ownership-exempt (issue #1850).** It makes no branch push, fix commit, merge,
board move, or assignee claim. Enter either from the interactive review-intent
shortcut or deterministically via `loop startup --pr <n> --review`; neither path
consults the single-contributor ownership gate. Read the
[ownership boundary](../docs/public-dev-loop-maintainer-contract.md#single-contributor-ownership-gate-resolve-dev-loop-startup)
when distinguishing this route from write-capable follow-up, which stays gated.

## Interface

```
/loop-review <pr>          # interactive: ends with a submit choice
/loop-review <pr> --auto   # headless: posts a COMMENT review, no prompt
```

`<pr>` is a pull request number or URL, required. `<owner/repo>` resolves from
the git remote at invocation, same as the other loop commands. `--auto`
mirrors `/loop-grill`'s (`/dev-loops:loop-grill` in a consumer install)
headless flag (`skills/loop-grill/SKILL.md`).

In a consumer (plugin) install this runs as `/dev-loops:loop-review <pr>`; the
bare `/loop-review` form is dev-loops-repo-local (repo-local
`.claude/commands`).

## What it runs

Read [Gate-review sub-loop contract](../docs/gate-review-sub-loop-contract.md), [gate coordinator rules](../docs/gate-coordinator-contract.md) and [gate coordinator fan-out rules](../docs/gate-coordinator-fanout-contract.md) before execution. Reuse their context, fan-out and fan-in procedure with `--gate review` through every stage; run the judge phase ([Phase 3.5](../docs/gate-judge-contract.md#phase-35--judge-relevance-disposition-1525)) between fan-in and the verdict post, and stop after verdict-post and the submit choice, before fix or repeat phases.

When the `review` route runs inside a `dev-loop` agent (`loop startup --pr <n> --review`), that
agent dispatches one `gate-coordinator` agent for the round. The `gate-coordinator` agent runs
steps 1 to 3 and step 4 up to the ledger write, dispatches the `review` agents, and returns the
typed round result without the act-list path, the spec-authority identity path and the judge
summary, since the coordinator runs no judge phase (`GATE-EXEC-GATE-COORDINATOR`). The `dev-loop` agent
then runs Phase 3.5 below, rewrites the durable ledger with the judge flags, and runs the
`upsert-checkpoint-verdict.mjs` post, then hands back. The `dev-loop` agent posts `--submit comment --auto` when its execution context has `startup.auto`. Otherwise it posts `--submit pending`. When the result carries `openerPath`, it writes the opener there and reruns the first post's command with `--human-opener-file <openerPath>` added. It then hands back `commentUrl`, `openerPath` and `submitCommand` with `nextAction: phase4_submit_choice`, as the Phase 4 Coordinator hand-back bullet states. The main session asks the interactive submit question as this review flow's own question (`MAIN-AGENT-OPERATOR-QUESTION-SCOPE`). For a mechanical mode on a draft that carries the opener, the main session first runs Discard (preview, then confirm with the returned preview sha256), then creates the review directly through the selected non-pending mode, built from `submitCommand` without `--human-opener-file <openerPath>` or `--require-pending`, keeping that mode's preview and confirmation safeguards.

Follow-up round (ADR 2149, amended by ADR 4162 and ADR 4167): a repeat `review` round at a new head follows the latest closed `review` ledger of another head that was posted (head A). A ledger counts as posted when the authenticated user holds a submitted review with the `dev-loops:gate-findings-review review <head> round=<n>` marker of its head, directly followed by the `dev-loops:review-ledger <loggedAt>` line of that ledger, submitted at or after the `loggedAt` of the ledger; a pending draft does not count, and neither does a review without that line. Only the newest closed ledger of a head can count as posted, so an older ledger of the same head is superseded. The builder skips the ledgers that were not posted, so a round never lists the findings that the author has not seen as earlier items. The context builder scopes the bundle to the PR-own change since A, dispatches only the angles that the dynamic resolution of both lifecycle gates selects for that change, the angles with a finding at A and `pr-comments` when an earlier item exists (the `gate:full` label skips the diff-class tier and keeps the untiered dynamic selection; a rebuild at the same commit after a PR body edit also dispatches the angles that read the PR body), and lists every other angle as carried from A in the context and the ledger. The round is a full round on the full PR diff, with the reason recorded in `scope.fullRoundReason`, when no closed ledger of another head exists (`no_prior_round`), closed ledgers of another head exist and none was posted (`prior_round_not_posted`; the builder reads the reviews and the login of the PR for this, and a failed read stops the build with a rerun as the recovery), the PR-own change since A cannot be computed or is empty (a base-only merge), or a `review` angle is absent from the ledger of A. A rebased PR whose head A is still in the checkout gets a follow-up round. The earlier items of every round are the review threads that the authenticated user opened and submitted (a thread of a pending draft review is left out) and the open findings and not-addressed items of the posted ledger of A that no such thread covers. Only the `pr-comments` angle answers them, and the ledger records `addressed`, `not_addressed` or `not_checked` for each. No answer content refuses a round, and approve stays possible while an item is not addressed.

In the main session this skill runs no context build, fan-out, fan-in, judge or verdict post. It emits the coordinator work order with `dev-loops-run --repo-root <checkout> scripts/loop/emit-coordinator-work-order.mjs --entry fresh --harness <claude|pi|codex> --repo <owner/name> --pr <n> --review` (plus `--auto` when the operator gave it), dispatches the printed `dispatchPayload` unchanged and waits for its hand-back. The coordinator runs `loop startup --pr <n> --review` from that context. The Claude Agent hook denies a main-session `review` or `judge` dispatch that pulls a gate work order (ADR 3876). The coordinator posts `--submit comment --auto` on an `--auto` run. Otherwise it posts `--submit pending`. When the result carries `openerPath`, it writes the human-style opener there and reruns the first post's command with `--human-opener-file <openerPath>` added. It then hands back `commentUrl`, `openerPath` and `submitCommand` as the Phase 4 Coordinator hand-back bullet states. On an interactive run the main session keeps only Phase 4: it asks the submit choice and runs the re-run the hand-back names, with `--interactive-confirm` where Phase 4 requires it. For a mechanical mode on a draft that carries the opener, the main session first runs Discard (preview, then confirm with the returned preview sha256), then creates the review directly through the selected non-pending mode, built from `submitCommand` without `--human-opener-file <openerPath>` or `--require-pending`, keeping that mode's preview and confirmation safeguards.

Every command of this route runs with the round's checkout as the launcher root (`WORKTREE-SCRIPT-LAUNCHER-CWD`), also in a session of another repository.

1. **Phase 1 — context-builder.** `node <dev-loops-package-root>/scripts/github/write-gate-context.mjs
   --repo <owner/repo> --pr <n> --gate review --head-sha <sha> --base <ref>
   [...]` — the SAME build-once neutral bundle (diff + adjacent code) draft/
   pre-approval get. On a first or full round, angle resolution for `review` is NOT dynamic/tiered: it is
   the deterministic UNION of `draft`'s and `preApproval`'s configured angle
   sets (`resolveReviewGateAngles` in `write-gate-context.mjs`); a repeat round follows the follow-up paragraph above. The
   spec-of-record-dependent angles — `acceptance-criteria`, `pr-checklist`,
   and `pr-description` — are each DROPPED (with a recorded
   rationale entry, reason `"no spec-of-record"`) only when the PR closes no
   issue AND its own body carries no AC checklist; all are KEPT when either
   is true. `pr-checklist` is also DROPPED (reason `"no formal spec on the closing
   issue or PR description"`) when neither the single closing issue nor the PR
   description passes `requireSpecFromBody`; an unknown fact keeps every angle.
   The review gate always DROPS `gate-evidence` (reason `"the standalone review
   has no lifecycle gates"`), with or without a spec of record.
2. **First-wave release.** Same `GATE-EXEC-FIRST-WAVE-RELEASE` contract as any
   other gate fan-out: no primer and no lead reviewer; release the first wave
   immediately after emission.
3. **Phase 2 — fan-out.** One independent, fresh-context `review` agent — the
   `dev-loops:review` persona in scoped angle-review mode
   (the role template `agents/templates/review.md`, pulled through the work order),
   spawned via the plain Agent tool, NOT a general-purpose agent — per
   resolved dispatch unit (`resolveFanoutGroups`), each given only its
   compact `dispatchPrompt`: the one-line instruction to run
   the pull CLI with concrete values (the pull line for
   `scripts/github/pull-work-order.mjs` and the `<executionIdentity>`,
   ADR 0115). The reviewer runs the line exactly as dispatched
   and follows the pulled work order, which references the identical neutral
   evidence and names its angles (their prompts are keyed `angle:<name>`
   sections of the pinned review template) — unchanged from draft/
   pre-approval fan-out; no new reviewer angles, no bespoke review agent.
4. **Phase 3 — fan-in + post.** `node <dev-loops-package-root>/scripts/loop/consolidate-fanin.mjs
   --gate review [...] --emit-plan <emit-plan-path> --ledger-out <path>`
   synthesizes the per-angle findings into one disposition ledger and computed
   verdict (`<emit-plan-path>` is the keyed `review-<headSha>.emit-plan.json`
   sibling `emit-fanout-dispatch.mjs` persisted in Phase 2, consumed by the
   fan-in's `GATE-EXEC-EMIT-PLAN-KEY` fail-closed round-key guard — a stale or
   foreign emit plan fails closed instead of being consumed).
   **Phase 3.5 — judge.** Run it on the fan-in ledger after `consolidate-fanin.mjs`
   and before the durable ledger write and the post. The rule and its
   judge-spec line are owned by `REVIEW-GATE-JUDGE-PHASE` in the
   [Checkpoint Verdict Comment Contract](../docs/gate-review-comment-contract.md#review-gate-judge-phase);
   the spec precedence is owned by the
   [Spec Authority Contract](../docs/spec-authority-contract.md). A ledger with zero
   findings skips this phase and posts with no `--judge-spec-source`.
   1. Read the PR description and its closing issues through
      `node <dev-loops-package-root>/scripts/github/view-pr.mjs --repo <owner/repo> --pr <n> --json body,closingIssuesReferences`
      (never raw `gh`). Write the body to `<body-path>` with `--jq '.pr.body'`.
      The closing issues are `closingIssuesReferences`; when that list is empty,
      they are the issues named by a closing keyword (`close`/`closes`/`closed`,
      `fix`/`fixes`/`fixed`, `resolve`/`resolves`/`resolved`, optionally with a colon)
      and a bare `#N` in the PR body outside inline code and fences, the same
      resolution `resolveLinkedIssuesFromPr` applies in Phase 1.
      Each closing issue carries its repository: a `closingIssuesReferences` entry has
      `repository.owner.login` and `repository.name`, a body keyword matches only a bare
      `#N`, which is in the PR repository.
   2. Resolve the spec in this order, with `--head-sha <sha>`, `--content-file
      <reviewed-content-path>`, `--spec-out <spec-path>` and `--identity-out
      <identity-path>` on each call: (a) exactly one closing issue (as resolved in step 1):
      `node <dev-loops-package-root>/scripts/loop/spec-context.mjs --repo <issue-owner/issue-repo> --issue <closing-issue> ...`
      with the closing issue's own repository (`specSource: "issue"`); when that call exits 1 because the issue body has
      no formal spec, or when the PR has zero or several closing issues, go on to
      (b). The no-formal-spec signal is a stderr JSON with no `code` field and an
      `error` starting `spec body has no`; several closing issues are never merged. (b)
      `node <dev-loops-package-root>/scripts/loop/spec-context.mjs --repo <owner/repo> --body-file <body-path> ...`
      returns `specSource: "pr_body"`, `"pr_scope"` or `"none"`. Every other
      `spec-context.mjs` failure in (a) or (b) (a `code: "RATE_LIMITED"` envelope, a
      fetch error, an unreadable `--content-file`) never falls through: post the
      review unjudged with `--judge-spec-source unavailable --judge-unavailable-reason
      judge_failed`, never aborted. A `spec-context.mjs` call waits up to 540 s for a GraphQL
      rate-limit reset in one call, outside the capped waits of `GATE-EXEC-BOUNDED-WAIT-CAP`.
   3. When `specSource` is `none` (no usable PR scope), do not run the judge. Post
      with `--judge-spec-source none`.
   4. Otherwise run the lifecycle judge path with `--gate review`:
      `node <dev-loops-package-root>/scripts/loop/emit-judge-work-order.mjs --gate review --repo <owner/repo> --pr <n> --head-sha <sha>
      --findings-file <ledger-out-path> --spec-file <spec-path> --identity-file <identity-path>`, dispatch the `judge` agent with
      the printed `dispatchPrompt` (pull transport), then `node <dev-loops-package-root>/scripts/loop/judge-pass.mjs --gate
      review --repo <owner/repo> --pr <n> --judge-plan <plan> --findings-file <ledger-out-path> --judge-verdict <path>
      --spec-file <spec-path> --content-digest <digest> --spec-authority-verdict <path>
      --head-sha <sha> > <checkout>/tmp/gate-judge/<repo-slug>/pr-<n>/review-<sha>/judge-pass.json`. Pass no `--out` and no `--ledger-out`: the durable write in
      step 6 reads the pre-judge `<ledger-out-path>` and re-applies the judgment itself. The review
      gate never feeds a fixer, and `judge-pass` posts no deferral comment, so a `defer`
      finding is recorded on the review body and in the findings log only.
   5. When `judge-pass.mjs` exits 1 (the judge failed, or no decidable open act
      cluster remains beside the `spec_cannot_decide` clusters), never abort the post. Post the review unjudged with
      `--judge-spec-source unavailable --judge-unavailable-reason spec_cannot_decide`
      (`jq -r '.humanDecisionRequired' <checkout>/tmp/gate-judge/<repo-slug>/pr-<n>/review-<sha>/judge-pass.json` prints
      `true`) or `judge_failed` (any other failure). Every finding stays visible in its normal track.
   6. When the judge succeeded, write the durable ledger in the paragraph below (it
      reads the pre-judge `--findings-file <ledger-out-path>` and re-applies the judgment
      from the judged-round flags) and post with `--judge-spec-source <issue|pr_body|pr_scope>`. Missing formal
      acceptance criteria or definition of done is never an `act` finding and never
      blocks review completion; it shows only as the informational note on the judge-spec line.

   After Phase 3.5 and before posting,
   write the durable ledger through `node <dev-loops-package-root>/scripts/github/write-gate-findings-log.mjs` with
   `--findings-file <ledger-out-path> --execution-mode fanout_fanin`, plus
   `--judge-verdict <path> --spec-authority <identity-path>` on a judged round.
   The writer takes provenance from the keyed
   fan-in ledger only. Then
   `node <dev-loops-package-root>/scripts/github/upsert-checkpoint-verdict.mjs --repo <owner/repo> --pr <n>
   --gate review --head-sha <sha> --findings-ledger <path> [--judge-spec-source <source> [--judge-unavailable-reason <reason>]] --submit <mode> [--auto]
   [...]` posts the SINGLE visible PR review surface
   (`GATE-COMMENT-SINGLE-SURFACE`) straight from that ledger — no CI wait, no
   coordination-context read, no auto-resolve, no forbidden-action check
   (those are draft/pre-approval-only machinery `review` never touches). On `--gate review`, `--findings-ledger` alone suffices; `--findings-summary`, `--findings-file` and `--findings-json` are not required. `--next-action` is optional on the `review` gate; any value passed is ignored, and the gate derives the next action from the judge act list (`GATE-COMMENT-REQUIRED-FIELDS`). See
   [Checkpoint Verdict Comment Contract](../docs/gate-review-comment-contract.md#review-gate-submit-modes-1840)
   for the `--submit` vocabulary. `approve`/`request-changes`/`discard`
   additionally REQUIRE `--interactive-confirm` (#1888/#1912) — fail closed
   unless provably interactive, so omitting `--auto` is not a license for a
   headless caller. When an own same-head pending review already exists,
   `comment`/`request-changes`/`approve` SUBMIT it via `/reviews/<id>/events`
   (preserving inline comments) rather than creating a second review (which
   422s); `discard` DELETES it (#1912).

   <!-- rule: REVIEW-GATE-VERDICT-CANONICAL -->
   `REVIEW-GATE-VERDICT-CANONICAL`: the `review` verdict MUST be posted through
   `upsert-checkpoint-verdict.mjs --gate review --findings-ledger <path>`
   (above) and MUST NOT be posted with a raw `gh pr review` or `gh api
   .../reviews` call. A raw post skips the `dev-loops:gate-findings-review
   review <sha> round=<n>` marker (`buildReviewHeaderMarker`,
   `_verdict-body.mts`) and every inline finding comment, so a reader
   cannot tell a contract-compliant round from a hand-authored comment that
   merely looks like one. The dev-loop skill's gh-only fallback poster
   ([Fallback gate-comment poster](../dev-loop/SKILL.md#fallback-gate-comment-poster))
   exists ONLY for the missing-`@dev-loops/core` case — it is not a
   convenience substitute for `review` when the full helper is reachable, and
   it does not even accept `--gate review` today.
   `audit-review-marker-presence.mjs` (`scripts/github/`) is a standalone, advisory-only check that
   flags a posted round missing the marker (or, when a `--findings-ledger`
   carries locatable findings, missing inline comments) with a WARNING; it
   never blocks and never becomes gate evidence — running it is optional, not
   part of this skill's own procedure.
5. **Phase 4 — submit choice.**
   - **Interactive:** the coordinator posts `--submit pending` first, then the main session presents `AskUserQuestion`.
     Every submit choice re-runs `upsert-checkpoint-verdict.mjs --gate review` (repeating the Phase 3.5 judge flags of the first post)
     for the SAME round, without another fan-out. It consumes the caller's own
     same-head pending review through `/reviews/<id>/events`, preserving inline
     comments and the review id; never create a second review.
     - **Human-style review (list first; the required default when the PR author's `author.is_bot` is false, the mechanical modes below stay explicit choices). On a bot-authored PR the result has no `openerPath`, so this choice is not offered and the default is Submit as Comment through the printed `submitCommand`:** the coordinator drafted a short, human-readable
       opener from the round's `act` findings (on a judged round also the `defer`
       findings, as one optional follow-up line) and wrote it to the `openerPath` of the `--submit pending` result, which its hand-back names.
       The main session shows that file in the choice. The operator accepts it, edits it, or picks another mode. Then
       run the result's `submitCommand` (it ends with `--submit comment --human-opener-file <openerPath> --interactive-confirm`;
       swap `comment` for `approve` when the operator picks approve).
       When the hand-back states "The pending draft carries the opener.", the main session names `commentUrl` in the submit question as the draft that will be posted. Otherwise the main session shows the handed-back refusal or error text and `previewBody` is the text that will be posted. After an edit of the opener file, `previewBody` is the text that will be posted.
       The first run of `submitCommand` previews: it writes nothing and returns `previewBody` and `previewSha256`.
       Show `previewBody` and `previewComments` in the submit question. When the operator confirms, run the same command again with `--confirmed-preview <previewSha256>`.
       `previewSha256` is the sha256 of the submit mode, a newline and `previewBody`, so a hash from another mode is refused.
       The poster submits the same-head pending draft in place with the opener visible
       and the whole mechanical report inside a collapsed `<details>` block (markers
       kept); on `approve` the block's `Next action` line reads `none; the reviewer approved this PR.`
       For a human author the pending draft already renders in the human mode: inline comments with a severity label (`🔴 **High (blocking):**`, `🟠 **Medium:**`, `🟡 **Low:**`, `⚪ **Nit:**`, `🔵 **Question:**`), the problem and failing case, then `**Suggested fix:**`
       (a `suggestion` block when the fix is one fenced block; the judge's wording replaces the reviewer's text when the comment is the only inline comment of its cluster); a visible body with the opener, "A few more things" and "Later, not for this PR" (one item per judge cluster, with the cluster's `judgeTitle` as its text; each item opens with its label; a question keeps its whole text (the `judgeTitle`, else the summary), and a question that `judge-pass` moved from act to defer is listed under "A few more things"); and the one collapsed block at the end
       with the metadata, where the rejected group lists every rejected finding with its judge reason. A vocabulary guard refuses gate words, angle labels and rule ids in the visible part: for a hit in the opener, edit the opener file; for a hit in finding or judge text,
       amend it with `--amend-text` (next bullet) and rerun `--submit pending`; for a hit in the kept part of an existing same-head pending draft, run `--submit discard --interactive-confirm` first (then the same call with `--confirmed-preview` and the returned preview sha256), then rerun `--submit pending` and rerun the pending opener call as the Coordinator hand-back bullet states. It refuses with a named recovery on `--auto`, a missing
       `--interactive-confirm` (except `--submit pending`), a missing or non-pending/comment/approve `--submit`, a `--confirmed-preview` hash that no longer matches the body (re-run without it), an empty or
       unreadable opener file, an opener that holds an HTML comment, declaration, processing instruction (`<?`) or
       block tag (`<details>`, `<summary>`, `<pre>`, `<script>`, `<style>`, `<textarea>`), a gate, head SHA or verdict field line, or an unclosed code fence (edit the opener file), no same-head pending draft, or an
       issue/PR reference in the body. With `approve`, explain that the event satisfies
       required-approvals branch protection independently of dev-loops gates. On this gate
       only `act` or unjudged findings are inline; `defer` and `reject` findings sit
       in the report body.
     - **Other text:** when the operator wants a fact or a word of a finding changed, amend the ledger. Never edit the ledger or the draft by hand. Run
       `write-gate-findings-log.mjs --repo <owner/name> --pr <n> --gate review --head-sha <sha> --amend-text <path>` with the file
       `{ "amendedBy": "operator <login>", "changes": [{ "fingerprint": "<16 hex>", "from": "<text>", "to": "<text>" }] }`;
       the finding markers of the preview's `previewComments` hold the fingerprint (a finding without an inline comment has its marker in `previewBody`). When no preview exists, a call with an unknown fingerprint lists every finding with its fingerprint and writes nothing. After an amendment, always rerun `--submit pending` before the submit.
       Build that call from `submitCommand`: use `--submit pending` and drop `--human-opener-file <openerPath>`, `--require-pending` (it refuses after a discard) and `--interactive-confirm`.
       Then run it again with `--human-opener-file <openerPath>` when the draft had an opener. Then preview again.
       Never amend after the submit, because the next review round then does not find this round.
       An amendment corrects a fact or a word. It does not change what the finding claims; a finding that is wrong as a whole stays the operator's choice in the submit question.
     - **Leave pending:** print the review URL and how to finish it
       (open the URL or run the result's `submitCommand`). Warn
       that the draft remains invisible to other reviewers.
     - **Submit as Comment:** `--submit comment`, event `COMMENT`.
     - **Submit as Request-changes:** `--submit request-changes --interactive-confirm`,
       event `REQUEST_CHANGES`. Explain that this can BLOCK merge under GitHub
       branch protection until dismissed, independently of dev-loops gates.
     - **Submit as Approve:** `--submit approve --interactive-confirm`, event
       `APPROVE`. Explain that this SATISFIES required-approvals branch protection,
       independently of dev-loops gates; it never supplies lifecycle-gate evidence.
     - **Discard:** `--submit discard --interactive-confirm` deletes the caller's
       own pending draft (`DELETE /pulls/<pr>/reviews/<id>`), leaving no review.
     `--interactive-confirm` records the human's choice in this prompt;
     approve/request-changes/discard fail closed without it and refuse headless
     execution, including `--auto` with the token. With the token and no `--confirmed-preview`, every submit mode only previews (`--submit discard` with no own pending draft returns `noop` and writes nothing):
     show `previewBody` and `previewComments` (for discard, only `previewBody`, the draft that would be deleted) in the question, then re-run the same mode with `--confirmed-preview <previewSha256>` after the operator confirms. Submit leaves one review,
     leave-pending keeps one draft, discard leaves none.
   - **Coordinator hand-back:** a `dev-loop` coordinator cannot ask the operator, so it stops at `--submit pending`.
     On a post result that carries `submitCommand` the hand-back packet sets `nextAction` to `phase4_submit_choice` and carries the result's
     `commentUrl`, `openerPath` and `submitCommand` word for word with the line
     "Pending draft staged. Run Phase 4 in the interactive session: <submitCommand>."
     When the post result carries `operatorOnly` (findings with the angle `gate-evidence`, left out of the posted review), the hand-back also lists them for the operator.
     When the post result carries `openEarlierItems` (the earlier items of a `review` round that are `not_addressed` or `not_checked`), the hand-back names each one with its status, so the operator sees them in the submit question.
     The coordinator writes the opener at `openerPath` (human author only), then reruns the first post's command with `--human-opener-file <openerPath>` added
     (the same repo, PR, gate, head SHA, ledger and Phase 3.5 judge flags, no `--interactive-confirm`), and hands back after that call succeeds.
     `<openerPath>` is the first result's `openerPath` word for word, and the hand-back carries the `submitCommand` of that second call.
     The hand-back states: "The pending draft carries the opener."
     When the poster refuses the opener, the coordinator follows the refusal's `recovery`, reruns the call once, and on a second refusal hands back the refusal text word for word.
     When the recovery names `--interactive-confirm` or the interactive submit choice, the coordinator runs no part of it and hands back the refusal text word for word.
     Any other failure of the rewrite call (for example a moved head) hands back its error text word for word. A failed rewrite hand-back omits the line "The pending draft carries the opener."
     A result without `openerPath` gets no opener and no rewrite.
     The coordinator never proposes pasting the text by hand,
     and never runs `submitCommand` itself. Only the main session runs it, after the operator's choice: swap `comment` for `approve`,
     or drop `--human-opener-file <openerPath>` for a mechanical mode. Approve, request-changes and discard keep `--interactive-confirm`
     (add it to the bot command); only a mechanical comment drops it.
     A draft that carries the pending opener stays human-style: approve and comment keep `--human-opener-file <openerPath>`, and a mechanical mode needs Discard first. For a mechanical mode on a draft that carries the opener, the main session first runs Discard (preview, then confirm with the returned preview sha256), then creates the review directly through the selected non-pending mode, built from `submitCommand` without `--human-opener-file <openerPath>` or `--require-pending`, keeping that mode's preview and confirmation safeguards.
   - **`--auto`/headless:** the coordinator posts `--submit comment --auto`; no prompt runs.

**Stop here.** After the post and the submit choice, never proceed to the fix cycle, a re-gate
round, `pr ready-for-review`, or a board move — a `review` round is a single,
complete, terminal pass. There is no `review` fixer loop and no re-gate path;
if the operator wants findings fixed, that is a SEPARATE, explicit
instruction, not something this skill initiates itself.

## Non-evidence, by construction

A `review` verdict is never `draft_gate`/`pre_approval_gate` evidence, in any
`--submit` mode. `parseGateReviewCommentFields` recognizes the `review` header
and returns `null`, with or without a findings marker. The parser reads the gate
name only from a labeled gate field line, never from free text. Preserve that
header: findings mentioning lifecycle gate names must not become evidence.

GitHub-native `APPROVE` can satisfy required approvals and `REQUEST_CHANGES` can
block merge independently. The interactive choice above owns their confirmation
boundary; omitting `--auto` does not establish human confirmation.

## Non-goals

No fixer loop, no re-gate, no merge path, no new reviewer angles, and no
headless CLI that spawns reviewers itself — fan-out stays agent-orchestrated
exactly like draft/pre-approval fan-out. It does not change draft_gate or
pre_approval_gate semantics in any way. No auto-submit of a pending review on
a later run — the human submits it (or discards it) via the interactive
submit choice.
