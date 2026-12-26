# Skills prose cleanup coverage

Runs, newest first: [Run 2026-12-23 (issue 3907)](#run-2026-12-23-issue-3907), [Run 2026-12-13 (issue 3901)](#run-2026-12-13-issue-3901), v1.0.6 slice 1 (issue 2603), and Run 2026-09-27 (issue [2454](https://github.com/mfittko/dev-loops/issues/2454), start revision `6202c2ed70b5cd438051a90bee9aae89e56326f3`).

A pending row is not reviewed coverage. This record tracks execution; the tracking issue remains the canonical specification.

Before the December run, dispositions were `pending`, `in progress`, `changed`, `unchanged`, `generated`, `non-prose`, and `blocked`. The December run includes generated assets for delivery accounting. The source remains authoritative for regeneration.

## Run 2026-12-23 (issue 3907)

Reconciliation at PR base `1b30d57255603e1b2d99f1912745854f345ef0e2`. It gives a final disposition to the 347 inventory rows of the [issue 3901 run](#run-2026-12-13-issue-3901). The comparison of baseline and candidate is not part of this reconciliation and has not run.

| Disposition | Rows | Meaning |
| --- | ---: | --- |
| completed | 102 | An owner phase or its delivery slice shipped the cut or the selection change. |
| retained | 177 | `git ls-files` at the PR base lists the path. No cut applies. |
| deferred | 66 | The planned cut did not ship. |
| removed | 2 | The path is no longer tracked. |

Operator approval of every deferral, including the eight policy candidates and the UI auxiliary stack, is a condition for merging PR 4403.

A row under `.claude/**` takes the disposition of its source row. A `.claude/**` row without a source row has its own disposition.

### Completed rows by owner phase

The completed disposition records a shipped change. Slice compare measures file size. A phase line lists the PRs of the phase, so some listed PRs touch no row on that line.

- [Issue 3902](https://github.com/mfittko/dev-loops/issues/3902), completed, PRs 4021, 4110, 4128, 4134 and 4136 (17 rows): `agents/templates/coordinator.md`, `scripts/loop/resolve-dev-loop-startup.mjs`, `AGENTS.md`, `skills/dev-loop/SKILL.md`, `skills/copilot-pr-followup/SKILL.md`, `skills/docs/gate-coordinator-contract.md`, `skills/docs/gate-coordinator-fanout-contract.md`, `skills/docs/gate-review-sub-loop-contract.md`, `skills/docs/main-agent-contract.md`, `skills/docs/public-dev-loop-contract.md` and the `.claude/skills/**` copies of the last seven.
- [Issue 3903](https://github.com/mfittko/dev-loops/issues/3903), completed, PRs 4074, 4076, 4079, 4081 and 4087 (7 rows): `agents/judge.agent.md`, `agents/review.agent.md`, `agents/templates/judge.md`, `agents/templates/review.md`, `scripts/loop/emit-judge-work-order.mjs`, `.claude/agents/judge.md` and `.claude/agents/review.md`. PR 4111 of issue 3904 removed the duplicate prose line from the two agent files.
- [Issue 3904](https://github.com/mfittko/dev-loops/issues/3904), completed, PRs 4028, 4108 and 4111 (10 rows): `agents/fixer.agent.md`, `agents/templates/developer.md`, `agents/templates/docs.md`, `agents/templates/fixer.md`, `agents/templates/quality.md`, `skills/docs/gate-fixer-contract.md`, `skills/local-implementation/SKILL.md` and the `.claude/**` copies of `agents/fixer.agent.md` and the last two. PR 4134 (issue 3902) also cut `skills/local-implementation/SKILL.md`. PR 4104 (issue 2482) also changed `skills/docs/gate-fixer-contract.md`.
- [Issue 3906](https://github.com/mfittko/dev-loops/issues/3906), completed, PRs 4075, 4077, 4080, 4083, 4109, 4119, 4121, 4129, 4133, 4135, 4138 and 4142 (5 rows): `.claude/hooks/_bash-command-classify.mjs`, `.claude/hooks/_bash-gate-decisions.mjs`, `.claude/hooks/_hook-decisions.mjs`, `.claude/hooks/pre-tool-use-bash-gate.mjs` and `packages/core/src/claude/hook-decisions.mjs`.
- [Issue 2482](https://github.com/mfittko/dev-loops/issues/2482), completed, PRs 4011, 4032, 4054 and 4104 (63 rows): `agents/gate-coordinator.agent.md`, `agents/refiner.agent.md` and their `.claude/agents/**` copies, `scripts/github/_role-template.mjs`, `scripts/loop/gate-runbook.mjs`, `scripts/loop/emit-fixer-work-order.mjs`, `.devloops`, `packages/core/src/config/extension-defaults.yaml` and all 54 embedded configuration field rows. PR 4011 changed the selection of the config fields for implementer briefs. Reviewer selection existed at the capture. PR 4011 edited neither `.devloops` nor `packages/core/src/config/extension-defaults.yaml`.

Related changes: PRs 4082 and 4102 (issue 3884) shipped the round recovery behavior and need no further cut. PR 4212 (issue 4198) corrected `skills/copilot-pr-followup/SKILL.md`, `skills/loop-grill/SKILL.md`, `skills/docs/copilot-loop-state-graph.md`, `skills/docs/gate-fixer-contract.md`, `skills/docs/gate-review-sub-loop-contract.md`, `skills/docs/local-planning.md`, `skills/docs/pre-pr-review-contract.md` and `skills/docs/required-rules.json`. PR 4209 (issue 4197) changed the article simulators, which have no inventory row.

### Removed rows

PR 4066 (issue 3794) deleted both files.

- `.claude/hooks/_main-checkout-ff.mjs`
- `.claude/hooks/post-tool-use-merge.mjs`

### Deferred rows

Command sources and their projections (22 rows). The planned action was `shorten`. No PR changed these sources.

- `commands/loop-auto.command.md`
- `commands/loop-continue.command.md`
- `commands/loop-enqueue.command.md`
- `commands/loop-grill.command.md`
- `commands/loop-info.command.md`
- `commands/loop-queue-status.command.md`
- `commands/loop-review-ui.command.md`
- `commands/loop-review.command.md`
- `commands/loop-start-spike.command.md`
- `commands/loop-start.command.md`
- `commands/loop-status.command.md`
- `.claude/commands/loop-auto.md`
- `.claude/commands/loop-continue.md`
- `.claude/commands/loop-enqueue.md`
- `.claude/commands/loop-grill.md`
- `.claude/commands/loop-info.md`
- `.claude/commands/loop-queue-status.md`
- `.claude/commands/loop-review-ui.md`
- `.claude/commands/loop-review.md`
- `.claude/commands/loop-start-spike.md`
- `.claude/commands/loop-start.md`
- `.claude/commands/loop-status.md`

Agent definitions (8 rows). No owner phase shortened these files.

- `agents/dev-loop.agent.md`
- `agents/developer.agent.md`
- `agents/docs.agent.md`
- `agents/quality.agent.md`
- `.claude/agents/dev-loop.md`
- `.claude/agents/developer.md`
- `.claude/agents/docs.md`
- `.claude/agents/quality.md`

Scripts (5 rows). No owner phase shortened or reselected the delivered text in these files.

- `scripts/github/_work-order-protocol.mjs`
- `scripts/github/compose-reviewer-prompt.mjs`
- `scripts/github/write-gate-context.mjs`
- `scripts/loop/emit-coordinator-work-order.mjs`
- `scripts/loop/implementation-brief.mjs`

Skills (9 rows). No owner phase shortened these skills.

- `skills/final-approval/SKILL.md`
- `skills/loop-grill/SKILL.md`
- `skills/pi-session-audit/SKILL.md`
- `skills/review/SKILL.md`
- `skills/ui-review/SKILL.md`
- `.claude/skills/final-approval/SKILL.md`
- `.claude/skills/loop-grill/SKILL.md`
- `.claude/skills/review/SKILL.md`
- `.claude/skills/ui-review/SKILL.md`

Contracts (22 rows). The planned action was `select at point of use`. No owner phase changed how these contracts are selected.

- `skills/docs/acceptance-criteria-verification.md`
- `skills/docs/conductor-routing-contract.md`
- `skills/docs/gate-judge-contract.md`
- `skills/docs/gate-review-comment-contract.md`
- `skills/docs/local-planning.md`
- `skills/docs/pr-lifecycle-contract.md`
- `skills/docs/reviewer-loop-state-graph.md`
- `skills/docs/spec-authority-contract.md`
- `skills/docs/tracker-first-loop-state.md`
- `skills/docs/tracker-seam-contract.md`
- `skills/docs/workflow-handoff-contract.md`
- `.claude/skills/docs/acceptance-criteria-verification.md`
- `.claude/skills/docs/conductor-routing-contract.md`
- `.claude/skills/docs/gate-judge-contract.md`
- `.claude/skills/docs/gate-review-comment-contract.md`
- `.claude/skills/docs/local-planning.md`
- `.claude/skills/docs/pr-lifecycle-contract.md`
- `.claude/skills/docs/reviewer-loop-state-graph.md`
- `.claude/skills/docs/spec-authority-contract.md`
- `.claude/skills/docs/tracker-first-loop-state.md`
- `.claude/skills/docs/tracker-seam-contract.md`
- `.claude/skills/docs/workflow-handoff-contract.md`

Issue 3906 also left the policy candidates r20a, r20 cap, r36, r37, r38, r39, r45 and r48 open. These restrictions have no inventory row. They are deferred.

### Retained rows

For rows with the 3901 action `refer`, issue 3906 shipped no change at the path.

- `.claude/.claude-plugin/plugin.json`
- `.claude/bin/dev-loops-run`
- `.claude/hooks/_ask-merge-approval.mjs`
- `.claude/hooks/_fixer-grants.mjs`
- `.claude/hooks/_gate-round-retirement.mjs`
- `.claude/hooks/_hook-io.mjs`
- `.claude/hooks/_run-context.mjs`
- `.claude/hooks/_work-order-digest.mjs`
- `.claude/hooks/_worktree-guard.mjs`
- `.claude/hooks/hooks.json`
- `.claude/hooks/post-tool-use-ask-approval.mjs`
- `.claude/hooks/pre-tool-use-agent-guard.mjs`
- `.claude/hooks/pre-tool-use-approval-guard.mjs`
- `.claude/hooks/pre-tool-use-ask-answers-guard.mjs`
- `.claude/hooks/pre-tool-use-write-guard.mjs`
- `.claude/hooks/subagent-stop-uncommitted-guard.mjs`
- `.claude/package-lock.json`
- `.claude/package.json`
- `.claude/settings.json`
- `.claude/skills/dev-loop/templates/bootstrap-agents.md`
- `.claude/skills/dev-loop/templates/bootstrap-implementation-state.md`
- `.claude/skills/dev-loop/templates/bootstrap-implementation-workflow.md`
- `.claude/skills/dev-loop/templates/dev-mode-retrospective.md`
- `.claude/skills/dev-loop/templates/dev-mode-review.md`
- `.claude/skills/dev-loop/templates/dev-mode-skill-changes.md`
- `.claude/skills/dev-loop/templates/merged-phase-plan.md`
- `.claude/skills/dev-loop/templates/phase-doc.md`
- `.claude/skills/dev-loop/templates/phase-summary.md`
- `.claude/skills/dev-loop/templates/phase-variant.md`
- `.claude/skills/dev-loop/templates/pr-body.md`
- `.claude/skills/dev-loop/templates/retrospective.md`
- `.claude/skills/dev-loop/templates/review.md`
- `.claude/skills/dev-loop/templates/slides-story-review.md`
- `.claude/skills/dev-loop/templates/ui-vision-review.md`
- `.claude/skills/docs/ab-contrast-deslop-step.md`
- `.claude/skills/docs/agent-stall-detection.md`
- `.claude/skills/docs/anti-patterns.md`
- `.claude/skills/docs/artifact-authority-contract.md`
- `.claude/skills/docs/confirmation-rules.md`
- `.claude/skills/docs/contract-style-guide.md`
- `.claude/skills/docs/copilot-ci-status-contract.md`
- `.claude/skills/docs/copilot-loop-operations.md`
- `.claude/skills/docs/copilot-loop-state-graph.md`
- `.claude/skills/docs/cross-harness-regression-contract.md`
- `.claude/skills/docs/decision-record-contract.md`
- `.claude/skills/docs/docs-grill-step.md`
- `.claude/skills/docs/entrypoint-strategies.md`
- `.claude/skills/docs/epic-tree-refinement-procedure.md`
- `.claude/skills/docs/github-prose.md`
- `.claude/skills/docs/issue-intake-procedure.md`
- `.claude/skills/docs/merge-preconditions.md`
- `.claude/skills/docs/pre-pr-review-contract.md`
- `.claude/skills/docs/projects-queue-contract.md`
- `.claude/skills/docs/release-runbook.md`
- `.claude/skills/docs/retrospective-checkpoint-contract.md`
- `.claude/skills/docs/slides-story-review-loop.md`
- `.claude/skills/docs/spike-mode-contract.md`
- `.claude/skills/docs/stop-conditions.md`
- `.claude/skills/docs/structural-quality.md`
- `.claude/skills/docs/sub-issue-tree-contract.md`
- `.claude/skills/docs/ui-artifact-contract.md`
- `.claude/skills/docs/ui-designer-review-loop.md`
- `.claude/skills/docs/ui-e2e-scoping-step.md`
- `.claude/skills/docs/ui-review-recipe-contract.md`
- `.claude/skills/docs/ui-smoke-harness.md`
- `.claude/skills/docs/ui-validation-contract.md`
- `.claude/skills/docs/validation-policy.md`
- `.claude/skills/docs/wait-watch-procedure.md`
- `.claude/skills/docs/worktree-guidance.md`
- `.pi/extensions/dev-loop-behavioral-review.ts`
- `.pi/skills`
- `changes/README.md`
- `docs/fix-loop-state-graph.md`
- `docs/refinement-grill-state-graph.md`
- `docs/steering-contract.md`
- `extension/README.md`
- `extension/checks.ts`
- `extension/harness-types.ts`
- `extension/index.ts`
- `extension/pi-agent-render.mjs`
- `extension/pi-extension-adapter.ts`
- `extension/post-merge-update.ts`
- `extension/presentation.ts`
- `extension/readonly-role-gate.ts`
- `extension/required-child-extensions.ts`
- `extension/sync-packaged-agents.ts`
- `packages/core/src/loop/handoff-envelope.mjs`
- `scripts/efficiency/audit.mjs`
- `scripts/github/emit-fanout-dispatch.mjs`
- `scripts/github/emit-reviewer-blocked.mjs`
- `scripts/github/offer-human-handoff.mjs`
- `scripts/github/pull-work-order.mjs`
- `scripts/github/record-dispatch-prompt-layout.mjs`
- `scripts/github/resolve-handoff-candidates.mjs`
- `scripts/github/verify-dispatch-prompt-layout.mjs`
- `scripts/github/verify-fixer-disposition.mjs`
- `scripts/github/verify-fresh-review-context.mjs`
- `scripts/loop/_coordinator-handback.mjs`
- `scripts/loop/_handoff-contract.mjs`
- `scripts/loop/build-handoff-envelope.mjs`
- `scripts/loop/consolidate-fanin.mjs`
- `scripts/loop/copilot-pr-handoff.mjs`
- `scripts/loop/emit-worker-work-order.mjs`
- `scripts/loop/inspect-run-viewer/handoff-envelope-renderer.mjs`
- `scripts/loop/inspect-run-viewer/rendering.mjs`
- `scripts/loop/judge-pass.mjs`
- `scripts/loop/print-gates.mjs`
- `scripts/loop/resolve-gate-dispatch.mjs`
- `scripts/loop/sanctioned-commands.mjs`
- `scripts/loop/validate-coordinator-handback.mjs`
- `scripts/loop/verify-worker-handback.mjs`
- `skills/dev-loop/scripts/dev-mode-context.mjs`
- `skills/dev-loop/scripts/dev-mode-context.test.mjs`
- `skills/dev-loop/scripts/init-phase.mjs`
- `skills/dev-loop/scripts/log-bash-exit-1.mjs`
- `skills/dev-loop/scripts/phase-files.mjs`
- `skills/dev-loop/scripts/post-gate-verdict-fallback.mjs`
- `skills/dev-loop/scripts/post-gate-verdict-fallback.test.mjs`
- `skills/dev-loop/scripts/render-template.mjs`
- `skills/dev-loop/scripts/render-template.test.mjs`
- `skills/dev-loop/templates/bootstrap-agents.md`
- `skills/dev-loop/templates/bootstrap-implementation-state.md`
- `skills/dev-loop/templates/bootstrap-implementation-workflow.md`
- `skills/dev-loop/templates/dev-mode-retrospective.md`
- `skills/dev-loop/templates/dev-mode-review.md`
- `skills/dev-loop/templates/dev-mode-skill-changes.md`
- `skills/dev-loop/templates/merged-phase-plan.md`
- `skills/dev-loop/templates/phase-doc.md`
- `skills/dev-loop/templates/phase-summary.md`
- `skills/dev-loop/templates/phase-variant.md`
- `skills/dev-loop/templates/pr-body.md`
- `skills/dev-loop/templates/retrospective.md`
- `skills/dev-loop/templates/review.md`
- `skills/dev-loop/templates/slides-story-review.md`
- `skills/dev-loop/templates/ui-vision-review.md`
- `skills/docs/ab-contrast-deslop-step.md`
- `skills/docs/agent-stall-detection.md`
- `skills/docs/anti-patterns.md`
- `skills/docs/artifact-authority-contract.md`
- `skills/docs/confirmation-rules.md`
- `skills/docs/contract-style-guide.md`
- `skills/docs/copilot-ci-status-contract.md`
- `skills/docs/copilot-loop-operations.md`
- `skills/docs/copilot-loop-state-graph.md`
- `skills/docs/cross-harness-regression-contract.md`
- `skills/docs/decision-record-contract.md`
- `skills/docs/docs-grill-step.md`
- `skills/docs/entrypoint-strategies.md`
- `skills/docs/epic-tree-refinement-procedure.md`
- `skills/docs/github-prose.md`
- `skills/docs/issue-intake-procedure.md`
- `skills/docs/merge-preconditions.md`
- `skills/docs/pre-pr-review-contract.md`
- `skills/docs/projects-queue-contract.md`
- `skills/docs/release-runbook.md`
- `skills/docs/required-rules.json`
- `skills/docs/retrospective-checkpoint-contract.md`
- `skills/docs/slides-story-review-loop.md`
- `skills/docs/spike-mode-contract.md`
- `skills/docs/stop-conditions.md`
- `skills/docs/structural-quality.md`
- `skills/docs/sub-issue-tree-contract.md`
- `skills/docs/ui-artifact-contract.md`
- `skills/docs/ui-designer-review-loop.md`
- `skills/docs/ui-e2e-scoping-step.md`
- `skills/docs/ui-review-recipe-contract.md`
- `skills/docs/ui-smoke-harness.md`
- `skills/docs/ui-validation-contract.md`
- `skills/docs/validation-policy.md`
- `skills/docs/wait-watch-procedure.md`
- `skills/docs/worktree-guidance.md`
- `.github/copilot-instructions.md`
- `scripts/claude/generate-claude-assets.mjs`
- `packages/core/src/loop/review-dispatch-plan.mjs`
- `packages/core/src/loop/plan-file-intake-contract.mjs`
- `packages/core/src/loop/spike-intake-contract.mjs`
- `scripts/github/verify-briefing-prefixes.mjs`

### Consumer install paths and auxiliary stacks

| 3901 row | Disposition | Basis |
| --- | --- | --- |
| Claude plugin package and installed plugin cache | retained | Generated assets stay and regenerate from their sources. Consumer cache contents stay outside the capture. |
| Pi registered package and generated project agents | completed | PRs 4032 and 4054 shipped the role migration of issue 2482. The generated mapping stays. Pi session delivery stays unavailable. |
| Codex marketplace cache and installed skill adapter | retained | Release resolution and lookup provenance stay. The public entry text is deferred with the command rows. |
| npm CLI and installed `dev-loops-run` launcher | retained | The launcher contract stays. |
| User-level instructions | retained | Native harness loading stays. Scope, content and hashes stay excluded. |
| Doc / Q stack | completed | PRs 4028 and 4111 shortened the templates and made the `changes/README.md` read conditional. |
| UI auxiliary stack | deferred | No owner phase changed the UI route prose or the semantic UI review instructions. No live UI capture exists. |

### Reference search

The search covered the removed mechanisms of issues 3782, 3784, 3785, 3793, 3794 and 3884 in `skills/`, `agents/`, `commands/`, `AGENTS.md`, `packages/core/src/config/`, `.claude/`, `extension/` and `scripts/`. It found three residues. Two are the `paths` and `twoDot` parameters of `captureSizeBudgetDiff` and `evaluatePrSizeBudget` in `scripts/loop/check-size-budget.mjs`. The third is the fix budget named in the JSDoc of `closureDeltaFrom` in `scripts/github/write-gate-context.mjs`. This change removes all three. It also removes the fix budget from two comments in `test/github/write-gate-context.test.mjs`. The `capFixMaxLines` config key stays so that an existing `.devloops` still loads. Instructions for the live round cap, operator focus file, retrospective checkpoint and `ADR-TRIPWIRE-STANDING-WAIVER` stay.

## Run 2026-12-13 (issue 3901)

Capture date 2026-12-13. Capture revision `80c472a14b2fa4a413287b25cc5b9237bef0d95d` was the fetched `origin/main` in the issue worktree. [Issue 3901](https://github.com/mfittko/dev-loops/issues/3901) owns this record. [Epic 3899](https://github.com/mfittko/dev-loops/issues/3899) owns the cleanup sequence.

[PR 3968](https://github.com/mfittko/dev-loops/pull/3968) delivered issue 2482 S1 at `65ef674c142bdaa6d287885f766016846f2e732e`. Review, judge, fixer and coordinator dispatch a pointer, pull execution context and then pull bound procedure. The generated Claude judge carries no Codex setup. The `harness:codex` section in [the judge template](../agents/templates/judge.md) delivers it to Codex. [PR 3999](https://github.com/mfittko/dev-loops/pull/3999) delivered S2 at `2159dce17a6470ee3d165f11e745974c0246a87f` before the capture, so developer, docs and quality also have bound contexts and templates. S3 still owns moving every review angle through the common path. S4 owns refiner migration and S5 owns gate-coordinator migration.

### Coverage and dispositions

The inventory counts tracked files at the capture revision. With the capture checked out, run `git ls-files` with each pathspec below followed by `wc -l`. The table gives one row per matched path and a separate row for each embedded or runtime surface below the file inventory. Stored bytes are Git blob sizes from `git ls-tree -r -l HEAD`, including frontmatter and syntax. A symlink's blob size is the size of its link target string.

| Class | Pathspec | Files / inventory rows |
| --- | --- | ---: |
| Project context | `:(glob)**/AGENTS.md`, `:(glob)**/CLAUDE.md` | 1 |
| Copilot project context | `.github/copilot-instructions.md` | 1 |
| Agent definitions | `agents/*.agent.md` | 9 |
| Role template sources | `agents/templates/*.md` | 7 |
| Command sources | `commands/*.command.md` | 11 |
| Skills | `:(glob)skills/*/SKILL.md` | 8 |
| Shared contract Markdown | `skills/docs/*.md` | 52 |
| Skill templates | `:(glob)skills/*/templates/*` | 15 |
| Claude package (every tracked asset) | `:(glob).claude/**` | 119 |
| Pi project assets | `:(glob).pi/**` | 2 |
| Pi extension (every tracked asset) | `extension/**` | 11 |
| Runbook Markdown | `:(glob)**/*runbook*.md` | 2 (release runbook source and Claude projection, already counted) |

Issue 4168 added `agents/discussion.agent.md` on 2026-12-24, after the capture, so the repository now holds ten agent roles.

Owners below are source or workflow owners. Action applies to the instruction at the stated delivery site. Retain required local facts, semantic review guidance, and parser-sensitive syntax. Shorten general procedure where the same requirement remains available. Select scoped material at the point of use. Refer policy decisions to issue 3906. Projections follow decisions made at their source. A source change that affects both selection and prose runs through the mechanism slice of issue 2482 before the relevant cleanup phase.


| Source path | Stored bytes | Owner | Recipient | Load trigger | Authority and content | Action | Follow-up |
| --- | ---: | --- | --- | --- | --- | --- | --- |
| `.claude/.claude-plugin/plugin.json` | 524 | Claude package | Claude loader or launcher | Package discovery/configuration | Runtime metadata or packaging projection | retain | 3902 |
| `.claude/agents/dev-loop.md` | 1998 | coordinator source role | Claude coordinator | Native role load | Projection from PR 3968 | retain | 3902 |
| `.claude/agents/developer.md` | 791 | developer source role | Claude developer | Native role load | Projection | retain | 3904 |
| `.claude/agents/docs.md` | 923 | docs source role | Claude docs | Native role load | Projection | retain | 3904 |
| `.claude/agents/fixer.md` | 1609 | fixer source role | Claude fixer | Native role load | Projection from PR 3968 | retain | 3904 |
| `.claude/agents/gate-coordinator.md` | 6858 | gate-coordinator source role | Claude gate-coordinator | Native role load | Projection | retain | 2482 S5, then 3902 |
| `.claude/agents/judge.md` | 2533 | judge source role | Claude judge | Native role load | Projection from PR 3968, Codex setup delivered only by keyed template | retain | 3903 |
| `.claude/agents/quality.md` | 778 | quality source role | Claude quality | Native role load | Projection | retain | 3904 |
| `.claude/agents/refiner.md` | 8846 | refiner source role | Claude refiner | Native role load | Projection | retain | 2482 S4, then 3904 |
| `.claude/agents/review.md` | 2090 | review source role | Claude review | Native role load | Projection from PR 3968 | retain | 3903, 2482 S3 |
| `.claude/bin/dev-loops-run` | 6701 | Claude package | Claude loader or launcher | Package discovery/configuration | Runtime metadata or packaging projection | retain | 3902 |
| `.claude/commands/loop-auto.md` | 1518 | Command source | Claude operator | Slash-command entry | Projection | retain | 3902 |
| `.claude/commands/loop-continue.md` | 3962 | Command source | Claude operator | Slash-command entry | Projection | retain | 3902 |
| `.claude/commands/loop-enqueue.md` | 4289 | Command source | Claude operator | Slash-command entry | Projection | retain | 3902 |
| `.claude/commands/loop-grill.md` | 2696 | Command source | Claude operator | Slash-command entry | Projection | retain | 3902 |
| `.claude/commands/loop-info.md` | 652 | Command source | Claude operator | Slash-command entry | Projection | retain | 3902 |
| `.claude/commands/loop-queue-status.md` | 2126 | Command source | Claude operator | Slash-command entry | Projection | retain | 3902 |
| `.claude/commands/loop-review-ui.md` | 2502 | Command source | Claude operator | Slash-command entry | Projection | retain | 3902 |
| `.claude/commands/loop-review.md` | 2890 | Command source | Claude operator | Slash-command entry | Projection | retain | 3902 |
| `.claude/commands/loop-start-spike.md` | 2460 | Command source | Claude operator | Slash-command entry | Projection | retain | 3902 |
| `.claude/commands/loop-start.md` | 1503 | Command source | Claude operator | Slash-command entry | Projection | retain | 3902 |
| `.claude/commands/loop-status.md` | 629 | Command source | Claude operator | Slash-command entry | Projection | retain | 3902 |
| `.claude/hooks/_ask-merge-approval.mjs` | 22021 | Claude hook source or core adapter | Claude tooling and denied actor | Registered lifecycle or tool hook | Guard or diagnostic, runtime | refer | 3906 |
| `.claude/hooks/_bash-command-classify.mjs` | 144663 | Claude hook source or core adapter | Claude tooling and denied actor | Registered lifecycle or tool hook | Guard or diagnostic, runtime | refer | 3906 |
| `.claude/hooks/_bash-gate-decisions.mjs` | 56254 | Claude hook source or core adapter | Claude tooling and denied actor | Registered lifecycle or tool hook | Guard or diagnostic, runtime | refer | 3906 |
| `.claude/hooks/_fixer-grants.mjs` | 21313 | Claude hook source or core adapter | Claude tooling and denied actor | Registered lifecycle or tool hook | Guard or diagnostic, runtime | refer | 3906 |
| `.claude/hooks/_gate-round-retirement.mjs` | 2191 | Claude hook source or core adapter | Claude tooling and denied actor | Registered lifecycle or tool hook | Guard or diagnostic, runtime | refer | 3906 |
| `.claude/hooks/_hook-decisions.mjs` | 63726 | Claude hook source or core adapter | Claude tooling and denied actor | Registered lifecycle or tool hook | Guard or diagnostic, runtime | refer | 3906 |
| `.claude/hooks/_hook-io.mjs` | 1178 | Claude hook source or core adapter | Claude tooling and denied actor | Registered lifecycle or tool hook | Guard or diagnostic, runtime | refer | 3906 |
| `.claude/hooks/_main-checkout-ff.mjs` | 13518 | Claude hook source or core adapter | Claude tooling and denied actor | Registered lifecycle or tool hook | Guard or diagnostic, runtime | refer | 3906 |
| `.claude/hooks/_run-context.mjs` | 29624 | Claude hook source or core adapter | Claude tooling and denied actor | Registered lifecycle or tool hook | Guard or diagnostic, runtime | refer | 3906 |
| `.claude/hooks/_work-order-digest.mjs` | 3046 | Claude hook source or core adapter | Claude tooling and denied actor | Registered lifecycle or tool hook | Guard or diagnostic, runtime | refer | 3906 |
| `.claude/hooks/_worktree-guard.mjs` | 18494 | Claude hook source or core adapter | Claude tooling and denied actor | Registered lifecycle or tool hook | Guard or diagnostic, runtime | refer | 3906 |
| `.claude/hooks/hooks.json` | 1942 | Claude hook source or core adapter | Claude tooling and denied actor | Registered lifecycle or tool hook | Guard or diagnostic, runtime | refer | 3906 |
| `.claude/hooks/post-tool-use-ask-approval.mjs` | 3131 | Claude hook source or core adapter | Claude tooling and denied actor | Registered lifecycle or tool hook | Guard or diagnostic, runtime | refer | 3906 |
| `.claude/hooks/post-tool-use-merge.mjs` | 6778 | Claude hook source or core adapter | Claude tooling and denied actor | Registered lifecycle or tool hook | Guard or diagnostic, runtime | refer | 3906 |
| `.claude/hooks/pre-tool-use-agent-guard.mjs` | 1689 | Claude hook source or core adapter | Claude tooling and denied actor | Registered lifecycle or tool hook | Guard or diagnostic, runtime | refer | 3906 |
| `.claude/hooks/pre-tool-use-approval-guard.mjs` | 5260 | Claude hook source or core adapter | Claude tooling and denied actor | Registered lifecycle or tool hook | Guard or diagnostic, runtime | refer | 3906 |
| `.claude/hooks/pre-tool-use-ask-answers-guard.mjs` | 1438 | Claude hook source or core adapter | Claude tooling and denied actor | Registered lifecycle or tool hook | Guard or diagnostic, runtime | refer | 3906 |
| `.claude/hooks/pre-tool-use-bash-gate.mjs` | 28740 | Claude hook source or core adapter | Claude tooling and denied actor | Registered lifecycle or tool hook | Guard or diagnostic, runtime | refer | 3906 |
| `.claude/hooks/pre-tool-use-write-guard.mjs` | 13522 | Claude hook source or core adapter | Claude tooling and denied actor | Registered lifecycle or tool hook | Guard or diagnostic, runtime | refer | 3906 |
| `.claude/hooks/subagent-stop-uncommitted-guard.mjs` | 8778 | Claude hook source or core adapter | Claude tooling and denied actor | Registered lifecycle or tool hook | Guard or diagnostic, runtime | refer | 3906 |
| `.claude/package-lock.json` | 82714 | Claude package | Claude loader or launcher | Package discovery/configuration | Runtime metadata or packaging projection | retain | 3902 |
| `.claude/package.json` | 108 | Claude package | Claude loader or launcher | Package discovery/configuration | Runtime metadata or packaging projection | retain | 3902 |
| `.claude/settings.json` | 2407 | Claude package | Claude loader or launcher | Package discovery/configuration | Runtime metadata or packaging projection | retain | 3902 |
| `.claude/skills/copilot-pr-followup/SKILL.md` | 94014 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/dev-loop/SKILL.md` | 48912 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/dev-loop/templates/bootstrap-agents.md` | 783 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/dev-loop/templates/bootstrap-implementation-state.md` | 1114 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/dev-loop/templates/bootstrap-implementation-workflow.md` | 635 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/dev-loop/templates/dev-mode-retrospective.md` | 267 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/dev-loop/templates/dev-mode-review.md` | 342 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/dev-loop/templates/dev-mode-skill-changes.md` | 138 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/dev-loop/templates/merged-phase-plan.md` | 234 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/dev-loop/templates/phase-doc.md` | 398 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/dev-loop/templates/phase-summary.md` | 175 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/dev-loop/templates/phase-variant.md` | 185 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/dev-loop/templates/pr-body.md` | 2643 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/dev-loop/templates/retrospective.md` | 975 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/dev-loop/templates/review.md` | 1366 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/dev-loop/templates/slides-story-review.md` | 2426 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/dev-loop/templates/ui-vision-review.md` | 6832 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/docs/ab-contrast-deslop-step.md` | 3572 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/docs/acceptance-criteria-verification.md` | 14453 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/docs/agent-stall-detection.md` | 4702 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/docs/anti-patterns.md` | 9894 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/docs/artifact-authority-contract.md` | 30604 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/docs/conductor-routing-contract.md` | 16649 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/docs/confirmation-rules.md` | 1087 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/docs/contract-style-guide.md` | 8147 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/docs/copilot-ci-status-contract.md` | 6465 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/docs/copilot-loop-operations.md` | 37681 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/docs/copilot-loop-state-graph.md` | 36215 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/docs/cross-harness-regression-contract.md` | 19764 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/docs/decision-record-contract.md` | 18629 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/docs/docs-grill-step.md` | 3635 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/docs/entrypoint-strategies.md` | 5041 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/docs/epic-tree-refinement-procedure.md` | 11290 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/docs/gate-coordinator-contract.md` | 71372 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/docs/gate-coordinator-fanout-contract.md` | 135251 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/docs/gate-fixer-contract.md` | 74912 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3904 |
| `.claude/skills/docs/gate-judge-contract.md` | 34532 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3903 |
| `.claude/skills/docs/gate-review-comment-contract.md` | 58678 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3903 |
| `.claude/skills/docs/gate-review-sub-loop-contract.md` | 69678 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/docs/github-prose.md` | 2935 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/docs/issue-intake-procedure.md` | 16388 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/docs/local-planning.md` | 14198 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/docs/main-agent-contract.md` | 45321 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/docs/merge-preconditions.md` | 61917 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/docs/pr-lifecycle-contract.md` | 17319 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/docs/pre-pr-review-contract.md` | 17778 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/docs/projects-queue-contract.md` | 37198 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/docs/public-dev-loop-contract.md` | 46460 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/docs/release-runbook.md` | 16521 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/docs/retrospective-checkpoint-contract.md` | 29096 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/docs/reviewer-loop-state-graph.md` | 10862 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3903 |
| `.claude/skills/docs/slides-story-review-loop.md` | 4138 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/docs/spec-authority-contract.md` | 14331 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/docs/spike-mode-contract.md` | 13228 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/docs/stop-conditions.md` | 3838 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/docs/structural-quality.md` | 3499 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3904 |
| `.claude/skills/docs/sub-issue-tree-contract.md` | 6005 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/docs/tracker-first-loop-state.md` | 9816 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/docs/tracker-seam-contract.md` | 6533 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/docs/ui-artifact-contract.md` | 8912 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/docs/ui-designer-review-loop.md` | 12780 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/docs/ui-e2e-scoping-step.md` | 7293 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/docs/ui-review-recipe-contract.md` | 17017 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/docs/ui-smoke-harness.md` | 4224 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/docs/ui-validation-contract.md` | 3852 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/docs/validation-policy.md` | 8207 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/docs/wait-watch-procedure.md` | 7204 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/docs/workflow-handoff-contract.md` | 20716 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/docs/worktree-guidance.md` | 27118 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/final-approval/SKILL.md` | 933 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/local-implementation/SKILL.md` | 50214 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/loop-grill/SKILL.md` | 35499 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/review/SKILL.md` | 26932 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.claude/skills/ui-review/SKILL.md` | 12022 | Matching skills source | Claude workflow actor | Skill selection or named contract/asset read | Projection | retain | 3902 |
| `.devloops` | 18293 | Repository config | Template builder, reviewers and developer | Config resolution by gate/phase | Authoritative angle text and field syntax | select at point of use | 3903 reviewer prompts, 3904 development checklists |
| `.pi/extensions/dev-loop-behavioral-review.ts` | 7864 | Pi project or extension owner | Pi operator/agent | Package discovery, projection or UI command | Runtime or projection | retain | 3902 |
| `.pi/skills` | 9 | Pi project or extension owner | Pi operator/agent | Package discovery, projection or UI command | Runtime or projection | retain | 3902 |
| `AGENTS.md` | 6756 | Repository | Project actors | Harness project discovery, MAIN baseline | Authority, local facts | retain | 3902 |
| `agents/dev-loop.agent.md` | 2087 | coordinator role | coordinator | Claude/Pi role load or Codex explicit path when applicable | Authority, role bootstrap, PR 3968, sha256:09f420e42b8e0fad4310e76cd8ebe35fcfd544418367492313012afd09407851 | shorten | 3902 |
| `agents/developer.agent.md` | 810 | developer role | developer | Claude/Pi role load or Codex explicit path when applicable | Authority, role bootstrap, PR 3999, sha256:0fc1f44d6bf69a111d0b922caab72eae065b20ab9d7196ed4716c72b62953c8a | shorten | 3904 |
| `agents/docs.agent.md` | 986 | docs role | docs | Claude/Pi role load or Codex explicit path when applicable | Authority, role bootstrap, PR 3999, sha256:758bde35b811dd8bf935fe7828af1ff8552cb1b993a26a491b9c62788d6bcf15 | shorten | 3904 |
| `agents/fixer.agent.md` | 1636 | fixer role | fixer | Claude/Pi role load or Codex explicit path when applicable | Authority, role bootstrap, PR 3968, sha256:48e4320d665603ccf7307155f97d5322f2aab910162ebf8901e8a4d1b359ab1a | shorten | 3904 |
| `agents/gate-coordinator.agent.md` | 7147 | gate-coordinator role | gate-coordinator | Claude/Pi role load or Codex explicit path when applicable | Authority, role bootstrap | select at point of use | 2482 S5, then 3902 |
| `agents/judge.agent.md` | 2612 | judge role | judge | Claude/Pi role load or Codex explicit path when applicable | Authority, role bootstrap, PR 3968, sha256:4356aa8db45aa2ef772a88790acdf0693869903fc531cf2f2d1fb55c64453a0a | shorten | 3903 |
| `agents/quality.agent.md` | 810 | quality role | quality | Claude/Pi role load or Codex explicit path when applicable | Authority, role bootstrap, PR 3999, sha256:5a3b9139aa608b38c3d309749e54cfef84e09ec2e967bd3ec1b6bc9e88150cff | shorten | 3904 |
| `agents/refiner.agent.md` | 8888 | refiner role | refiner | Claude/Pi role load or Codex explicit path when applicable | Authority, role bootstrap | select at point of use | 2482 S4, then 3904 |
| `agents/review.agent.md` | 2142 | review role | review | Claude/Pi role load or Codex explicit path when applicable | Authority, role bootstrap, PR 3968, sha256:dbb1a3391edeb8d5b78be2dbde2517546361d1dd884f60b77c4e3bc572525b6e | select at point of use | 3903, 2482 S3 |
| `agents/templates/coordinator.md` | 29615 | coordinator role | coordinator | Bound template pull after context | Authority, filtered and inlined at emit, PR 3968, sha256:09f420e42b8e0fad4310e76cd8ebe35fcfd544418367492313012afd09407851 | shorten | 3902 |
| `agents/templates/developer.md` | 4728 | developer role | developer | Bound template pull after context | Authority, filtered and inlined at emit, PR 3999, sha256:0fc1f44d6bf69a111d0b922caab72eae065b20ab9d7196ed4716c72b62953c8a | shorten | 3904 |
| `agents/templates/docs.md` | 1993 | docs role | docs | Bound template pull after context | Authority, filtered and inlined at emit, PR 3999, sha256:758bde35b811dd8bf935fe7828af1ff8552cb1b993a26a491b9c62788d6bcf15 | shorten | 3904 |
| `agents/templates/fixer.md` | 28924 | fixer role | fixer | Bound template pull after context | Authority, filtered and inlined at emit, PR 3968, sha256:48e4320d665603ccf7307155f97d5322f2aab910162ebf8901e8a4d1b359ab1a | shorten | 3904 |
| `agents/templates/judge.md` | 27402 | judge role | judge | Bound template pull after context | Authority, filtered and inlined at emit, PR 3968, sha256:4356aa8db45aa2ef772a88790acdf0693869903fc531cf2f2d1fb55c64453a0a | shorten | 3903 |
| `agents/templates/quality.md` | 1463 | quality role | quality | Bound template pull after context | Authority, filtered and inlined at emit, PR 3999, sha256:5a3b9139aa608b38c3d309749e54cfef84e09ec2e967bd3ec1b6bc9e88150cff | shorten | 3904 |
| `agents/templates/review.md` | 32192 | review role | review | Bound template pull after context | Authority, filtered and inlined at emit, PR 3968, sha256:dbb1a3391edeb8d5b78be2dbde2517546361d1dd884f60b77c4e3bc572525b6e | select at point of use | 3903, 2482 S3 |
| `changes/README.md` | 2653 | Release notes | Implementer | Worker required read before first edit | Authority, parser-sensitive format | retain | 3904 |
| `commands/loop-auto.command.md` | 1397 | Entrypoint | Operator/coordinator | Invokes loop-auto | Authority, entry syntax | shorten | 3902 |
| `commands/loop-continue.command.md` | 3830 | Entrypoint | Operator/coordinator | Invokes loop-continue | Authority, entry syntax | shorten | 3902 |
| `commands/loop-enqueue.command.md` | 4108 | Entrypoint | Operator/coordinator | Invokes loop-enqueue | Authority, entry syntax | shorten | 3902 |
| `commands/loop-grill.command.md` | 2542 | Entrypoint | Operator/coordinator | Invokes loop-grill | Authority, entry syntax | shorten | 3902 |
| `commands/loop-info.command.md` | 531 | Entrypoint | Operator/coordinator | Invokes loop-info | Authority, entry syntax | shorten | 3902 |
| `commands/loop-queue-status.command.md` | 1974 | Entrypoint | Operator/coordinator | Invokes loop-queue-status | Authority, entry syntax | shorten | 3902 |
| `commands/loop-review-ui.command.md` | 2376 | Entrypoint | Review operator/coordinator | Invokes loop-review-ui | Authority, entry syntax | shorten | 3902 |
| `commands/loop-review.command.md` | 2735 | Entrypoint | Review operator/coordinator | Invokes loop-review | Authority, entry syntax | shorten | 3902 |
| `commands/loop-start-spike.command.md` | 2300 | Entrypoint | Operator/coordinator | Invokes loop-start-spike | Authority, entry syntax | shorten | 3902 |
| `commands/loop-start.command.md` | 1381 | Entrypoint | Operator/coordinator | Invokes loop-start | Authority, entry syntax | shorten | 3902 |
| `commands/loop-status.command.md` | 476 | Entrypoint | Operator/coordinator | Invokes loop-status | Authority, entry syntax | shorten | 3902 |
| `docs/fix-loop-state-graph.md` | 6289 | Workflow documentation owner | Coordinator or successor | State or handoff reference at use | Authority, state and procedure | retain | 3902 |
| `docs/refinement-grill-state-graph.md` | 16728 | Workflow documentation owner | Coordinator or successor | State or handoff reference at use | Authority, state and procedure | retain | 3902 |
| `docs/steering-contract.md` | 17654 | Workflow documentation owner | Coordinator or successor | State or handoff reference at use | Authority, state and procedure | retain | 3902 |
| `extension/README.md` | 30638 | Pi project or extension owner | Pi operator/agent | Package discovery, projection or UI command | Runtime or projection | retain | 3902 |
| `extension/checks.ts` | 2641 | Pi project or extension owner | Pi operator/agent | Package discovery, projection or UI command | Runtime or projection | retain | 3902 |
| `extension/harness-types.ts` | 1848 | Pi project or extension owner | Pi operator/agent | Package discovery, projection or UI command | Runtime or projection | retain | 3902 |
| `extension/index.ts` | 10121 | Pi project or extension owner | Pi operator/agent | Package discovery, projection or UI command | Runtime or projection | retain | 3902 |
| `extension/pi-agent-render.mjs` | 8971 | Pi project or extension owner | Pi operator/agent | Package discovery, projection or UI command | Runtime or projection | retain | 3902 |
| `extension/pi-extension-adapter.ts` | 3087 | Pi project or extension owner | Pi operator/agent | Package discovery, projection or UI command | Runtime or projection | retain | 3902 |
| `extension/post-merge-update.ts` | 27142 | Pi extension owner | Pi tool caller | Registered tool-call or lifecycle hook | Runtime guard and diagnostic | refer | 3906 |
| `extension/presentation.ts` | 3975 | Pi project or extension owner | Pi operator/agent | Package discovery, projection or UI command | Runtime or projection | retain | 3902 |
| `extension/readonly-role-gate.ts` | 12245 | Pi extension owner | Pi tool caller | Registered tool-call or lifecycle hook | Runtime guard and diagnostic | refer | 3906 |
| `extension/required-child-extensions.ts` | 7416 | Pi extension owner | Pi tool caller | Registered tool-call or lifecycle hook | Runtime guard and diagnostic | refer | 3906 |
| `extension/sync-packaged-agents.ts` | 6731 | Pi project or extension owner | Pi operator/agent | Package discovery, projection or UI command | Runtime or projection | retain | 3902 |
| `packages/core/src/claude/hook-decisions.mjs` | 63600 | Claude guard source | Claude action and denied actor | Tool use evaluated | Authoritative policy and denial text | refer | 3906 |
| `packages/core/src/config/extension-defaults.yaml` | 39582 | Core defaults | Template builder, reviewers and developer | Config resolution by gate/phase | Authoritative angle text and field syntax | select at point of use | 3903 reviewer prompts, 3904 development checklists |
| `packages/core/src/loop/handoff-envelope.mjs` | 69115 | Handoff shape | Coordinator and successor | Build or validate typed envelope | Authoritative schema | retain | 3902 |
| `scripts/efficiency/audit.mjs` | 7394 | Efficiency telemetry | Operator and comparison owner | Offline Claude transcript scan | Aggregate evidence only | retain | 3907 |
| `scripts/github/_role-template.mjs` | 16071 | Template builder | Bound actors | Emit or look up a role, resolve rules and angle keys | Projection | select at point of use | 2482 S3–S5, 3902–3904 |
| `scripts/github/_work-order-protocol.mjs` | 32118 | Shared work-order protocol | Bound actors, hand-back verifier | Emit, pull, select and validate receipts | Authoritative schema and worker-rule injection | shorten | 3906, 2482 S3–S5 |
| `scripts/github/compose-reviewer-prompt.mjs` | 5846 | Review routing and unit assembly | Reviewer | Prompt assembly | Projection | select at point of use | 3903, 2482 S3 |
| `scripts/github/emit-fanout-dispatch.mjs` | 76512 | Review fan-out | Reviewer | Selected angle unit emits scoped or full-PR pointer | Mixed producer and projection | retain | 3903, 2482 S3 |
| `scripts/github/emit-reviewer-blocked.mjs` | 13604 | Coverage guard | Reviewer, fan-in | Reviewer cannot complete assigned coverage | Authoritative result schema | retain | 3903 |
| `scripts/github/offer-human-handoff.mjs` | 7414 | Operator handoff | Coordinator and operator | Typed guard or route stop | Projection of operator choices | retain | 3902 |
| `scripts/github/pull-work-order.mjs` | 14838 | Work-order transport | Bound actors | Pointer lookup or either bound pull | Authoritative verification, projected text | retain | 2482 S3–S5 |
| `scripts/github/record-dispatch-prompt-layout.mjs` | 6187 | Gate telemetry | Gate coordinator | record-dispatch-prompt-layout invoked | Authority for measurement/seal fields | retain | 3903 |
| `scripts/github/resolve-handoff-candidates.mjs` | 16031 | Handoff selection | Coordinator and operator | Route requires an explicit candidate | Authoritative selection evidence | retain | 3902 |
| `scripts/github/verify-dispatch-prompt-layout.mjs` | 17516 | Gate telemetry | Gate coordinator | verify-dispatch-prompt-layout invoked | Authority for measurement/seal fields | retain | 3903 |
| `scripts/github/verify-fixer-disposition.mjs` | 56383 | Fixer acceptance | Coordinator | Validate fix hand-back | Authoritative refusal and result schema | retain | 3904 |
| `scripts/github/verify-fresh-review-context.mjs` | 30592 | Gate evidence checks | Dispatched reviewer | Check freshness once per dispatch unit before any angle-specific work | Authoritative refusal and fields | retain | 3903 |
| `scripts/github/write-gate-context.mjs` | 283111 | Gate evidence | Reviewer and judge | Build gate seed after head binding | Projection with instructions and task evidence | shorten | 3903 |
| `scripts/loop/_coordinator-handback.mjs` | 6409 | Coordinator acceptance | Coordinator and MAIN | Verify receipt/head-bound hand-back | Authoritative refusal and schema | retain | 3902 |
| `scripts/loop/_handoff-contract.mjs` | 5523 | Handoff acceptance | Coordinator and successor | Select envelope contract and continuation | Authoritative schema | retain | 3902 |
| `scripts/loop/build-handoff-envelope.mjs` | 20951 | Handoff producer | Successor | Replace or resume coordinator | Projection with artifact paths | retain | 3902 |
| `scripts/loop/consolidate-fanin.mjs` | 113955 | Review fan-in | Gate-coordinator, judge | Verify review findings and coverage | Evidence/status and output schema | retain | 3903 |
| `scripts/loop/copilot-pr-handoff.mjs` | 52228 | Copilot coordination | Coordinator and successor | Handoff and claim evidence | Projected continuation | retain | 3902 |
| `scripts/loop/emit-coordinator-work-order.mjs` | 23445 | Coordinator routing | Dev-loop coordinator | Fresh start or startup/envelope resume | Projection | shorten | 3902 |
| `scripts/loop/emit-fixer-work-order.mjs` | 62166 | Fixer routing | Fixer | Gate-act, failing CI, review-body or completion | Projection, mode-specific | select at point of use | 3904 |
| `scripts/loop/emit-judge-work-order.mjs` | 31613 | Gate judgment | Judge | Sealed gate evidence and findings emitted | Projection | shorten | 3903 |
| `scripts/loop/emit-worker-work-order.mjs` | 12019 | Implementation worker routing | Developer, docs, quality | Resolve spec and emit before worker write | Projection | retain | 3904 (PR 3999 delivery) |
| `scripts/loop/gate-runbook.mjs` | 25817 | Gate coordinator | Gate-coordinator | Round entry, phase and head bound | Projected runbook and commands | shorten | 3902, 2482 S5 |
| `scripts/loop/inspect-run-viewer/handoff-envelope-renderer.mjs` | 17813 | Run viewer | Operator | Inspect stored handoff envelope | Projected operator status | retain | 3902 |
| `scripts/loop/inspect-run-viewer/rendering.mjs` | 37667 | Run viewer | Operator | Inspect run detail | Projected status and help | retain | 3902 |
| `scripts/loop/judge-pass.mjs` | 62542 | Judge acceptance | Gate coordinator | Post-fan-in, verify verdict against the pinned round | Authoritative outcome and projection | retain | 3903 |
| `scripts/loop/print-gates.mjs` | 1777 | CLI presentation | Operator, coordinator | Inspect selected gate configuration | Projected status | retain | 3902 |
| `scripts/loop/resolve-dev-loop-startup.mjs` | 106534 | Startup routing | Coordinator | Fresh start or authoritative state reconstruction | Projected route instructions and reads | shorten | 3902 |
| `scripts/loop/resolve-gate-dispatch.mjs` | 12904 | Gate configuration | Gate coordinator | Resolve the gate dispatch mode and floors | Authoritative validation and projection | retain | 3903 |
| `scripts/loop/sanctioned-commands.mjs` | 7263 | Workflow selectors | Coordinator | Recognize documented successor command shape | Authoritative parser syntax | retain | 3902 |
| `scripts/loop/validate-coordinator-handback.mjs` | 6075 | Coordinator acceptance CLI | MAIN | Coordinator returns | Authoritative acceptance | retain | 3902 |
| `scripts/loop/verify-worker-handback.mjs` | 1911 | Implementation hand-back | Coordinator | Worker returns a result | Authoritative acceptance and receipts | retain | 3904 |
| `skills/copilot-pr-followup/SKILL.md` | 96077 | copilot-pr-followup skill | Routed conductor | Startup selection or named entry | Authority, route procedure | shorten | 3902 |
| `skills/dev-loop/SKILL.md` | 53176 | dev-loop skill | Routed conductor | Startup selection or named entry | Authority, route procedure | shorten | 3902 |
| `skills/dev-loop/scripts/dev-mode-context.mjs` | 4660 | Dev-mode helper | Dev-mode conductor | Selected dev-mode command or helper test | Runtime or test fixture with embedded output | retain | 3902 |
| `skills/dev-loop/scripts/dev-mode-context.test.mjs` | 3200 | Dev-mode helper | Dev-mode conductor | Selected dev-mode command or helper test | Runtime or test fixture with embedded output | retain | 3902 |
| `skills/dev-loop/scripts/init-phase.mjs` | 3390 | Dev-mode helper | Dev-mode conductor | Selected dev-mode command or helper test | Runtime or test fixture with embedded output | retain | 3902 |
| `skills/dev-loop/scripts/log-bash-exit-1.mjs` | 611 | Dev-mode helper | Dev-mode conductor | Selected dev-mode command or helper test | Runtime or test fixture with embedded output | retain | 3902 |
| `skills/dev-loop/scripts/phase-files.mjs` | 686 | Dev-mode helper | Dev-mode conductor | Selected dev-mode command or helper test | Runtime or test fixture with embedded output | retain | 3902 |
| `skills/dev-loop/scripts/post-gate-verdict-fallback.mjs` | 27173 | Dev-mode helper | Dev-mode conductor | Selected dev-mode command or helper test | Runtime or test fixture with embedded output | retain | 3902 |
| `skills/dev-loop/scripts/post-gate-verdict-fallback.test.mjs` | 34923 | Dev-mode helper | Dev-mode conductor | Selected dev-mode command or helper test | Runtime or test fixture with embedded output | retain | 3902 |
| `skills/dev-loop/scripts/render-template.mjs` | 2252 | Dev-mode helper | Dev-mode conductor | Selected dev-mode command or helper test | Runtime or test fixture with embedded output | retain | 3902 |
| `skills/dev-loop/scripts/render-template.test.mjs` | 1967 | Dev-mode helper | Dev-mode conductor | Selected dev-mode command or helper test | Runtime or test fixture with embedded output | retain | 3902 |
| `skills/dev-loop/templates/bootstrap-agents.md` | 783 | Dev-loop template | Conductor and artifact reader | Selected phase or authoring operation | Authority for output layout | retain | 3902 |
| `skills/dev-loop/templates/bootstrap-implementation-state.md` | 1114 | Dev-loop template | Conductor and artifact reader | Selected phase or authoring operation | Authority for output layout | retain | 3902 |
| `skills/dev-loop/templates/bootstrap-implementation-workflow.md` | 635 | Dev-loop template | Conductor and artifact reader | Selected phase or authoring operation | Authority for output layout | retain | 3902 |
| `skills/dev-loop/templates/dev-mode-retrospective.md` | 267 | Dev-loop template | Conductor and artifact reader | Selected phase or authoring operation | Authority for output layout | retain | 3902 |
| `skills/dev-loop/templates/dev-mode-review.md` | 342 | Dev-loop template | Review or UI actor | Selected phase or authoring operation | Authority for output layout | retain | 3903 |
| `skills/dev-loop/templates/dev-mode-skill-changes.md` | 138 | Dev-loop template | Conductor and artifact reader | Selected phase or authoring operation | Authority for output layout | retain | 3902 |
| `skills/dev-loop/templates/merged-phase-plan.md` | 234 | Dev-loop template | Conductor and artifact reader | Selected phase or authoring operation | Authority for output layout | retain | 3902 |
| `skills/dev-loop/templates/phase-doc.md` | 398 | Dev-loop template | Conductor and artifact reader | Selected phase or authoring operation | Authority for output layout | retain | 3902 |
| `skills/dev-loop/templates/phase-summary.md` | 175 | Dev-loop template | Conductor and artifact reader | Selected phase or authoring operation | Authority for output layout | retain | 3902 |
| `skills/dev-loop/templates/phase-variant.md` | 185 | Dev-loop template | Conductor and artifact reader | Selected phase or authoring operation | Authority for output layout | retain | 3902 |
| `skills/dev-loop/templates/pr-body.md` | 2659 | Dev-loop template | Conductor and artifact reader | Selected phase or authoring operation | Authority for output layout | retain | 3902 |
| `skills/dev-loop/templates/retrospective.md` | 975 | Dev-loop template | Conductor and artifact reader | Selected phase or authoring operation | Authority for output layout | retain | 3902 |
| `skills/dev-loop/templates/review.md` | 1366 | Dev-loop template | Review or UI actor | Selected phase or authoring operation | Authority for output layout | retain | 3903 |
| `skills/dev-loop/templates/slides-story-review.md` | 2426 | Dev-loop template | Review or UI actor | Selected phase or authoring operation | Authority for output layout | retain | 3903 |
| `skills/dev-loop/templates/ui-vision-review.md` | 6832 | Dev-loop template | Review or UI actor | Selected phase or authoring operation | Authority for output layout | retain | 3903 |
| `skills/docs/ab-contrast-deslop-step.md` | 3572 | ab-contrast-deslop-step owner | Workflow actor | Required read or named rule at use | Authority, contract | retain | 3902 |
| `skills/docs/acceptance-criteria-verification.md` | 14453 | acceptance-criteria-verification owner | Gate actors | Required read or named rule at use | Authority, contract | select at point of use | 3902 |
| `skills/docs/agent-stall-detection.md` | 4702 | agent-stall-detection owner | Workflow actor | Required read or named rule at use | Authority, contract | retain | 3902 |
| `skills/docs/anti-patterns.md` | 9990 | anti-patterns owner | Workflow actor | Required read or named rule at use | Authority, contract | refer | 3906 |
| `skills/docs/artifact-authority-contract.md` | 30604 | artifact-authority-contract owner | Workflow actor | Required read or named rule at use | Authority, contract | retain | 3902 |
| `skills/docs/conductor-routing-contract.md` | 16649 | conductor-routing-contract owner | Workflow actor | Required read or named rule at use | Authority, contract | select at point of use | 3902 |
| `skills/docs/confirmation-rules.md` | 1087 | confirmation-rules owner | Workflow actor | Required read or named rule at use | Authority, contract | refer | 3906 |
| `skills/docs/contract-style-guide.md` | 8147 | contract-style-guide owner | Workflow actor | Required read or named rule at use | Authority, contract | refer | 3906 |
| `skills/docs/copilot-ci-status-contract.md` | 6481 | copilot-ci-status-contract owner | Workflow actor | Required read or named rule at use | Authority, contract | retain | 3902 |
| `skills/docs/copilot-loop-operations.md` | 37793 | copilot-loop-operations owner | Workflow actor | Required read or named rule at use | Authority, contract | refer | 3906 |
| `skills/docs/copilot-loop-state-graph.md` | 36231 | copilot-loop-state-graph owner | Workflow actor | Required read or named rule at use | Authority, contract | retain | 3902 |
| `skills/docs/cross-harness-regression-contract.md` | 19764 | cross-harness-regression-contract owner | Workflow actor | Required read or named rule at use | Authority, contract | retain | 3902 |
| `skills/docs/decision-record-contract.md` | 18677 | decision-record-contract owner | Workflow actor | Required read or named rule at use | Authority, contract | retain | 3902 |
| `skills/docs/docs-grill-step.md` | 3641 | docs-grill-step owner | Workflow actor | Required read or named rule at use | Authority, contract | retain | 3902 |
| `skills/docs/entrypoint-strategies.md` | 5201 | entrypoint-strategies owner | Workflow actor | Required read or named rule at use | Authority, contract | retain | 3902 |
| `skills/docs/epic-tree-refinement-procedure.md` | 11418 | epic-tree-refinement-procedure owner | Operator and coordinator | Required read or named rule at use | Authority, contract | retain | 3902 |
| `skills/docs/gate-coordinator-contract.md` | 71420 | gate-coordinator-contract owner | Gate actors | Required read or named rule at use | Authority, contract | select at point of use | 3902 |
| `skills/docs/gate-coordinator-fanout-contract.md` | 135331 | gate-coordinator-fanout-contract owner | Gate actors | Required read or named rule at use | Authority, contract | select at point of use | 3902 |
| `skills/docs/gate-fixer-contract.md` | 74928 | gate-fixer-contract owner | Gate actors | Required read or named rule at use | Authority, contract | select at point of use | 3904 |
| `skills/docs/gate-judge-contract.md` | 34564 | gate-judge-contract owner | Gate actors | Required read or named rule at use | Authority, contract | select at point of use | 3903 |
| `skills/docs/gate-review-comment-contract.md` | 58694 | gate-review-comment-contract owner | Gate actors | Required read or named rule at use | Authority, contract | select at point of use | 3903 |
| `skills/docs/gate-review-sub-loop-contract.md` | 69694 | gate-review-sub-loop-contract owner | Gate actors | Required read or named rule at use | Authority, contract | select at point of use | 3902 |
| `skills/docs/github-prose.md` | 2935 | github-prose owner | Workflow actor | Required read or named rule at use | Authority, contract | retain | 3902 |
| `skills/docs/issue-intake-procedure.md` | 16524 | issue-intake-procedure owner | Workflow actor | Required read or named rule at use | Authority, contract | retain | 3902 |
| `skills/docs/local-planning.md` | 14198 | local-planning owner | Workflow actor | Required read or named rule at use | Authority, contract | select at point of use | 3902 |
| `skills/docs/main-agent-contract.md` | 60522 | main-agent-contract owner | Workflow actor | Required read or named rule at use | Authority, contract | retain | 3902 |
| `skills/docs/merge-preconditions.md` | 61973 | merge-preconditions owner | Workflow actor | Required read or named rule at use | Authority, contract | retain | 3902 |
| `skills/docs/pr-lifecycle-contract.md` | 17319 | pr-lifecycle-contract owner | Workflow actor | Required read or named rule at use | Authority, contract | select at point of use | 3902 |
| `skills/docs/pre-pr-review-contract.md` | 17874 | pre-pr-review-contract owner | Workflow actor | Required read or named rule at use | Authority, contract | retain | 3904 |
| `skills/docs/projects-queue-contract.md` | 37646 | projects-queue-contract owner | Operator and coordinator | Required read or named rule at use | Authority, contract | retain | 3902 |
| `skills/docs/public-dev-loop-contract.md` | 46460 | public-dev-loop-contract owner | Workflow actor | Required read or named rule at use | Authority, contract | retain | 3902 |
| `skills/docs/release-runbook.md` | 16537 | release-runbook owner | Operator and coordinator | Required read or named rule at use | Authority, contract | retain | 3902 |
| `skills/docs/required-rules.json` | 39646 | required-rules.json owner | Workflow actor | Required read or named rule at use | Authority, parser registry | retain | 3902 |
| `skills/docs/retrospective-checkpoint-contract.md` | 29096 | retrospective-checkpoint-contract owner | Workflow actor | Required read or named rule at use | Authority, contract | retain | 3902 |
| `skills/docs/reviewer-loop-state-graph.md` | 10862 | reviewer-loop-state-graph owner | Gate actors | Required read or named rule at use | Authority, contract | select at point of use | 3903 |
| `skills/docs/slides-story-review-loop.md` | 4138 | slides-story-review-loop owner | UI/slide coordinator | Required read or named rule at use | Authority, contract | retain | 3902 |
| `skills/docs/spec-authority-contract.md` | 14331 | spec-authority-contract owner | Gate actors | Required read or named rule at use | Authority, contract | select at point of use | 3902 |
| `skills/docs/spike-mode-contract.md` | 13228 | spike-mode-contract owner | Workflow actor | Required read or named rule at use | Authority, contract | retain | 3902 |
| `skills/docs/stop-conditions.md` | 3838 | stop-conditions owner | Workflow actor | Required read or named rule at use | Authority, contract | retain | 3902 |
| `skills/docs/structural-quality.md` | 3499 | structural-quality owner | Workflow actor | Required read or named rule at use | Authority, contract | retain | 3904 |
| `skills/docs/sub-issue-tree-contract.md` | 6061 | sub-issue-tree-contract owner | Operator and coordinator | Required read or named rule at use | Authority, contract | retain | 3902 |
| `skills/docs/tracker-first-loop-state.md` | 9816 | tracker-first-loop-state owner | Workflow actor | Required read or named rule at use | Authority, contract | select at point of use | 3902 |
| `skills/docs/tracker-seam-contract.md` | 6533 | tracker-seam-contract owner | Workflow actor | Required read or named rule at use | Authority, contract | select at point of use | 3902 |
| `skills/docs/ui-artifact-contract.md` | 8912 | ui-artifact-contract owner | UI/slide coordinator | Required read or named rule at use | Authority, contract | retain | 3902 |
| `skills/docs/ui-designer-review-loop.md` | 12780 | ui-designer-review-loop owner | UI/slide coordinator | Required read or named rule at use | Authority, contract | retain | 3902 |
| `skills/docs/ui-e2e-scoping-step.md` | 7293 | ui-e2e-scoping-step owner | UI/slide coordinator | Required read or named rule at use | Authority, contract | retain | 3902 |
| `skills/docs/ui-review-recipe-contract.md` | 17017 | ui-review-recipe-contract owner | UI/slide coordinator | Required read or named rule at use | Authority, contract | retain | 3902 |
| `skills/docs/ui-smoke-harness.md` | 4224 | ui-smoke-harness owner | UI/slide coordinator | Required read or named rule at use | Authority, contract | retain | 3902 |
| `skills/docs/ui-validation-contract.md` | 3852 | ui-validation-contract owner | UI/slide coordinator | Required read or named rule at use | Authority, contract | retain | 3902 |
| `skills/docs/validation-policy.md` | 8239 | validation-policy owner | Workflow actor | Required read or named rule at use | Authority, contract | retain | 3902 |
| `skills/docs/wait-watch-procedure.md` | 7660 | wait-watch-procedure owner | Workflow actor | Required read or named rule at use | Authority, contract | refer | 3906 |
| `skills/docs/workflow-handoff-contract.md` | 20716 | workflow-handoff-contract owner | Workflow actor | Required read or named rule at use | Authority, contract | select at point of use | 3902 |
| `skills/docs/worktree-guidance.md` | 27118 | worktree-guidance owner | Workflow actor | Required read or named rule at use | Authority, contract | refer | 3906 |
| `skills/final-approval/SKILL.md` | 869 | final-approval skill | Routed conductor | Startup selection or named entry | Authority, route procedure | shorten | 3902 |
| `skills/local-implementation/SKILL.md` | 50981 | local-implementation skill | Routed conductor | Startup selection or named entry | Authority, route procedure | shorten | 3904 |
| `skills/loop-grill/SKILL.md` | 35508 | loop-grill skill | Routed conductor | Startup selection or named entry | Authority, route procedure | shorten | 3902 |
| `skills/pi-session-audit/SKILL.md` | 11719 | pi-session-audit skill | Routed conductor | Startup selection or named entry | Authority, route procedure | shorten | 3902 |
| `skills/review/SKILL.md` | 26733 | review skill | Routed conductor | Startup selection or named entry | Authority, route procedure | shorten | 3903 |
| `skills/ui-review/SKILL.md` | 12001 | ui-review skill | Routed conductor | Startup selection or named entry | Authority, route procedure | shorten | 3902 |
| `.github/copilot-instructions.md` | 1935 | Repository | GitHub Copilot | Repository review and prose loading | Authority, review guidance | retain | 3903 |

Embedded configuration fields below inherit their file's stored byte count from the inventory. Config resolution chooses the effective gate and repository override. The checklist consumers are the implementation-brief projection and worker context. The template consumes angle prompts via keyed sections.

| Source path | Stored bytes | Owner | Recipient | Load trigger | Authority and content | Action | Follow-up |
| --- | ---: | --- | --- | --- | --- | --- | --- |
| `scripts/claude/generate-claude-assets.mjs` | 15849 | Claude asset generator | Claude plugin and source-checkout roles | Asset generation or reproducibility test | Projection, rendered tool/header text | retain | 3902 |
| `scripts/loop/implementation-brief.mjs` | 24352 | Worker briefing | Developer, docs, quality | Resolve the task spec and derive brief | Projection, local checks and task evidence | select at point of use | 3904 |
| `packages/core/src/loop/review-dispatch-plan.mjs` | 39380 | Review planner | Gate coordinator and reviewer | Request plan and unit generation | Authority for request shape, status separate | retain | 3903 |
| `packages/core/src/loop/plan-file-intake-contract.mjs` | 2831 | Plan intake | Coordinator | Startup sees a plan-file route | Authority for validation and recovery | retain | 3902 |
| `packages/core/src/loop/spike-intake-contract.mjs` | 2714 | Spike intake | Coordinator | Startup sees a spike route | Authority for validation and recovery | retain | 3902 |
| `scripts/github/verify-briefing-prefixes.mjs` | 21734 | Review transport | Gate coordinator | Check sent briefing prefixes | Authority for identity checks and diagnostic text | retain | 3903 |

| Source | Field | Owner | Recipient | Load trigger | Authority | Action | Follow-up |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `packages/core/src/config/extension-defaults.yaml:31` | `scope` prompt | Shipped config | Reviewer | Gate config selects angle into review template | Authoritative semantic lens | select at point of use | 3903, 2482 S3 |
| `packages/core/src/config/extension-defaults.yaml:33` | `coverage` checklist | Shipped config | Implementer | Brief selects development checks for scope | Authoritative development expectations | select at point of use | 3904 |
| `packages/core/src/config/extension-defaults.yaml:39` | `coverage` prompt | Shipped config | Reviewer | Gate config selects angle into review template | Authoritative semantic lens | select at point of use | 3903, 2482 S3 |
| `packages/core/src/config/extension-defaults.yaml:41` | `correctness` checklist | Shipped config | Implementer | Brief selects development checks for scope | Authoritative development expectations | select at point of use | 3904 |
| `packages/core/src/config/extension-defaults.yaml:44` | `correctness` prompt | Shipped config | Reviewer | Gate config selects angle into review template | Authoritative semantic lens | select at point of use | 3903, 2482 S3 |
| `packages/core/src/config/extension-defaults.yaml:47` | `ci-guard` prompt | Shipped config | Reviewer | Gate config selects angle into review template | Authoritative semantic lens | select at point of use | 3903, 2482 S3 |
| `packages/core/src/config/extension-defaults.yaml:60` | `contract-surface` checklist | Shipped config | Implementer | Brief selects development checks for scope | Authoritative development expectations | select at point of use | 3904 |
| `packages/core/src/config/extension-defaults.yaml:65` | `contract-surface` prompt | Shipped config | Reviewer | Gate config selects angle into review template | Authoritative semantic lens | select at point of use | 3903, 2482 S3 |
| `packages/core/src/config/extension-defaults.yaml:68` | `link-check` prompt | Shipped config | Reviewer | Gate config selects angle into review template | Authoritative semantic lens | select at point of use | 3903, 2482 S3 |
| `packages/core/src/config/extension-defaults.yaml:81` | `config-drift` prompt | Shipped config | Reviewer | Gate config selects angle into review template | Authoritative semantic lens | select at point of use | 3903, 2482 S3 |
| `packages/core/src/config/extension-defaults.yaml:96` | `gate-evidence` prompt | Shipped config | Reviewer | Gate config selects angle into review template | Authoritative semantic lens | select at point of use | 3903, 2482 S3 |
| `packages/core/src/config/extension-defaults.yaml:112` | `no-op` prompt | Shipped config | Reviewer | Gate config selects angle into review template | Authoritative semantic lens | select at point of use | 3903, 2482 S3 |
| `packages/core/src/config/extension-defaults.yaml:122` | `input-validation` checklist | Shipped config | Implementer | Brief selects development checks for scope | Authoritative development expectations | select at point of use | 3904 |
| `packages/core/src/config/extension-defaults.yaml:126` | `input-validation` prompt | Shipped config | Reviewer | Gate config selects angle into review template | Authoritative semantic lens | select at point of use | 3903, 2482 S3 |
| `packages/core/src/config/extension-defaults.yaml:128` | `threat-model` checklist | Shipped config | Implementer | Brief selects development checks for scope | Authoritative development expectations | select at point of use | 3904 |
| `packages/core/src/config/extension-defaults.yaml:131` | `threat-model` prompt | Shipped config | Reviewer | Gate config selects angle into review template | Authoritative semantic lens | select at point of use | 3903, 2482 S3 |
| `packages/core/src/config/extension-defaults.yaml:133` | `packaging-runtime` checklist | Shipped config | Implementer | Brief selects development checks for scope | Authoritative development expectations | select at point of use | 3904 |
| `packages/core/src/config/extension-defaults.yaml:136` | `packaging-runtime` prompt | Shipped config | Reviewer | Gate config selects angle into review template | Authoritative semantic lens | select at point of use | 3903, 2482 S3 |
| `packages/core/src/config/extension-defaults.yaml:138` | `state-concurrency` checklist | Shipped config | Implementer | Brief selects development checks for scope | Authoritative development expectations | select at point of use | 3904 |
| `packages/core/src/config/extension-defaults.yaml:142` | `state-concurrency` prompt | Shipped config | Reviewer | Gate config selects angle into review template | Authoritative semantic lens | select at point of use | 3903, 2482 S3 |
| `packages/core/src/config/extension-defaults.yaml:145` | `renderer-security` prompt | Shipped config | Reviewer | Gate config selects angle into review template | Authoritative semantic lens | select at point of use | 3903, 2482 S3 |
| `packages/core/src/config/extension-defaults.yaml:147` | `determinism` checklist | Shipped config | Implementer | Brief selects development checks for scope | Authoritative development expectations | select at point of use | 3904 |
| `packages/core/src/config/extension-defaults.yaml:150` | `determinism` prompt | Shipped config | Reviewer | Gate config selects angle into review template | Authoritative semantic lens | select at point of use | 3903, 2482 S3 |
| `packages/core/src/config/extension-defaults.yaml:153` | `pr-comments` prompt | Shipped config | Reviewer | Gate config selects angle into review template | Authoritative semantic lens | select at point of use | 3903, 2482 S3 |
| `packages/core/src/config/extension-defaults.yaml:166` | `contradiction-lens` checklist | Shipped config | Implementer | Brief selects development checks for scope | Authoritative development expectations | select at point of use | 3904 |
| `packages/core/src/config/extension-defaults.yaml:169` | `contradiction-lens` prompt | Shipped config | Reviewer | Gate config selects angle into review template | Authoritative semantic lens | select at point of use | 3903, 2482 S3 |
| `packages/core/src/config/extension-defaults.yaml:172` | `code-conformance` prompt | Shipped config | Reviewer | Gate config selects angle into review template | Authoritative semantic lens | select at point of use | 3903, 2482 S3 |
| `packages/core/src/config/extension-defaults.yaml:175` | `semantic-drift` prompt | Shipped config | Reviewer | Gate config selects angle into review template | Authoritative semantic lens | select at point of use | 3903, 2482 S3 |
| `packages/core/src/config/extension-defaults.yaml:179` | `dry` prompt | Shipped config | Reviewer | Gate config selects angle into review template | Authoritative semantic lens | select at point of use | 3903, 2482 S3 |
| `packages/core/src/config/extension-defaults.yaml:182` | `yagni` prompt | Shipped config | Reviewer | Gate config selects angle into review template | Authoritative semantic lens | select at point of use | 3903, 2482 S3 |
| `packages/core/src/config/extension-defaults.yaml:184` | `pr-description` checklist | Shipped config | Implementer | Brief selects development checks for scope | Authoritative development expectations | select at point of use | 3904 |
| `packages/core/src/config/extension-defaults.yaml:189` | `pr-description` prompt | Shipped config | Reviewer | Gate config selects angle into review template | Authoritative semantic lens | select at point of use | 3903, 2482 S3 |
| `packages/core/src/config/extension-defaults.yaml:191` | `holistic` checklist | Shipped config | Implementer | Brief selects development checks for scope | Authoritative development expectations | select at point of use | 3904 |
| `packages/core/src/config/extension-defaults.yaml:195` | `holistic` prompt | Shipped config | Reviewer | Gate config selects angle into review template | Authoritative semantic lens | select at point of use | 3903, 2482 S3 |
| `packages/core/src/config/extension-defaults.yaml:220` | `deslop` prompt | Shipped config | Reviewer | Gate config selects angle into review template | Authoritative semantic lens | select at point of use | 3903, 2482 S3 |
| `packages/core/src/config/extension-defaults.yaml:331` | `kiss` prompt | Shipped config | Reviewer | Gate config selects angle into review template | Authoritative semantic lens | select at point of use | 3903, 2482 S3 |
| `packages/core/src/config/extension-defaults.yaml:334` | `srp` prompt | Shipped config | Reviewer | Gate config selects angle into review template | Authoritative semantic lens | select at point of use | 3903, 2482 S3 |
| `packages/core/src/config/extension-defaults.yaml:337` | `soc` prompt | Shipped config | Reviewer | Gate config selects angle into review template | Authoritative semantic lens | select at point of use | 3903, 2482 S3 |
| `packages/core/src/config/extension-defaults.yaml:340` | `deep` prompt | Shipped config | Reviewer | Gate config selects angle into review template | Authoritative semantic lens | select at point of use | 3903, 2482 S3 |
| `packages/core/src/config/extension-defaults.yaml:369` | `ocp` prompt | Shipped config | Reviewer | Gate config selects angle into review template | Authoritative semantic lens | select at point of use | 3903, 2482 S3 |
| `packages/core/src/config/extension-defaults.yaml:375` | `lsp` prompt | Shipped config | Reviewer | Gate config selects angle into review template | Authoritative semantic lens | select at point of use | 3903, 2482 S3 |
| `packages/core/src/config/extension-defaults.yaml:378` | `isp` prompt | Shipped config | Reviewer | Gate config selects angle into review template | Authoritative semantic lens | select at point of use | 3903, 2482 S3 |
| `packages/core/src/config/extension-defaults.yaml:381` | `dip` prompt | Shipped config | Reviewer | Gate config selects angle into review template | Authoritative semantic lens | select at point of use | 3903, 2482 S3 |
| `packages/core/src/config/extension-defaults.yaml:384` | `docs` prompt | Shipped config | Reviewer | Gate config selects angle into review template | Authoritative semantic lens | select at point of use | 3903, 2482 S3 |
| `packages/core/src/config/extension-defaults.yaml:388` | `pr-checklist` prompt | Shipped config | Reviewer | Gate config selects angle into review template | Authoritative semantic lens | select at point of use | 3903, 2482 S3 |
| `packages/core/src/config/extension-defaults.yaml:413` | `holistic` prompt | Shipped config | Reviewer | Gate config selects angle into review template | Authoritative semantic lens | select at point of use | 3903, 2482 S3 |
| `packages/core/src/config/extension-defaults.yaml:432` | `contradiction-lens` prompt | Shipped config | Reviewer | Gate config selects angle into review template | Authoritative semantic lens | select at point of use | 3903, 2482 S3 |
| `packages/core/src/config/extension-defaults.yaml:435` | `correctness-final` prompt | Shipped config | Reviewer | Gate config selects angle into review template | Authoritative semantic lens | select at point of use | 3903, 2482 S3 |
| `packages/core/src/config/extension-defaults.yaml:438` | `ui-validation` prompt | Shipped config | Reviewer | Gate config selects angle into review template | Authoritative semantic lens | select at point of use | 3903, 2482 S3 |
| `packages/core/src/config/extension-defaults.yaml:453` | `scope` prompt | Shipped config | Reviewer | Gate config selects angle into review template | Authoritative semantic lens | select at point of use | 3903, 2482 S3 |
| `packages/core/src/config/extension-defaults.yaml:456` | `docs` prompt | Shipped config | Reviewer | Gate config selects angle into review template | Authoritative semantic lens | select at point of use | 3903, 2482 S3 |
| `.devloops:96` | `kiss` prompt | Repository config | Reviewer | Gate config selects angle into review template | Authoritative semantic lens | select at point of use | 3903, 2482 S3 |
| `.devloops:163` | `acceptance-criteria` prompt | Repository config | Reviewer | Gate config selects angle into review template | Authoritative semantic lens | select at point of use | 3903, 2482 S3 |
| `.devloops:168` | `renderer-security` prompt | Repository config | Reviewer | Gate config selects angle into review template | Authoritative semantic lens | select at point of use | 3903, 2482 S3 |

### Consumer install paths

| Surface | Owner, recipient and trigger | Disposition and phase |
| --- | --- | --- |
| Claude plugin package and installed `dev-loops` plugin cache | Package generator owns projections. Claude discovers plugin agents, commands, skills and settings at session load. A consumer uses the plugin namespace unless a source checkout or generated override supplies a bare role. | Retain generated assets and regenerate after their sources change. 3902 copies, 3906 tool policy. Consumer cache contents outside this capture. |
| Pi registered npm/git package and generated project agents | Pi package and extension project the source roles. Package discovery and extension startup resolve project agents and the skill link. | Retain generated mapping. 3902 projections, 2482 S3–S5 role migration. Consumer-local generated files and Pi session delivery unavailable without launching Pi. |
| Codex marketplace cache and installed skill adapter | Marketplace distribution exposes commands and packaged docs. The native child receives an emitted message and loads the bound template from the emitting toolchain. | Retain release resolution and lookup provenance. 3902 public entry text, 3904 worker setup, 3906 native policy. User and consumer configuration excluded. |
| npm CLI and installed `dev-loops-run` launcher | CLI installation provides runtime entry points. The launcher binds cwd and chooses the consumer install or live dev-loops source checkout. | Retain the launcher contract. 3902 owns explanatory duplication. Private consumer configurations outside this capture. |
| User-level instructions | File observed by size only. Claude 1,499 bytes, Pi 5,091 bytes, Codex 4,503 bytes. Native harness controls loading. | Retain. 3907 records participation where it can be observed. Scope, content and hashes excluded. |

### Duplicated delivery

| Repeated instruction | When the same actor sees both | Owner and follow-up |
| --- | --- | --- |
| Shared worker tool and denial rules | The template inlines rule bodies. A worker then opens the operations contract for Codex runtime setup and may encounter the same rules there. | Operations contract owns policy, 3906 decides restrictions and 3904 retains required setup at the governed action. |
| Worktree-rooted launcher guidance | A reviewer or fixer sees the common worker block and the inlined launcher rules. A required read or the mode procedure can restate the same invocation boundary. | Worktree guidance owns the command contract. 3903 and 3904 shorten repeated delivery while retaining runnable commands. |
| Route procedure and command syntax | Gate-coordinator reads the generated runbook at entry, and opens an owning gate contract to resolve a condition. Fixed procedural recipes can reach it twice. | 2482 S5 owns delivery, 3902 owns long contract duplication, 3906 owns mandatory recipe policy. |
| Same bytes in source and generated skill | A source-checkout actor can open the Markdown source after loading the generated copy. Matching Git blob hashes alone show stored duplication. | Count both only with evidence the actor loaded both. 3902 owns source cleanup and asset regeneration. |

The configured docs angle and the docs worker template both ask for documentation correctness checks. They enter through separate roles, and the capture found no evidence that one actor loaded both. Issue 3903 and issue 2482 S3 own this potential overlap.

### Contradictory or stale instructions

| Sites | Capture observation | Owner |
| --- | --- | --- |
| Issue 3901 Current state vs. `agents/templates/{developer,docs,quality}.md` | The issue's discovery text calls S2 open. PR 3999 landed before this run. | 3904 begins from the bound templates. 2482 still owns its open slices. |
| `skills/docs/main-agent-contract.md`, Generic Codex dispatch | Paragraph one prescribes exact emitted payloads for implementation workers. The general resolver paragraph still puts developer, docs and quality in a list for ordinary native dispatch. The worker emitter and review of its bound receipts are current for those roles. | 3904 removes stale worker setup guidance. 3906 decides prescriptions about native overrides. |
| Historical issue 2482 persona table vs. review and coordinator definitions | The historical table describes a prose fresh start and no bound second pull for review. PR 3968 replaced both with pointer and bound template delivery. | 3902 and 3903 use the current route table below. |

### Policy candidates for issue 3906

| Restriction or advice | Source | Enforcement at capture |
| --- | --- | --- |
| Inline interpreter, including substituting a scratch interpreter for a denied command | `skills/docs/copilot-loop-operations.md` (OPS-NO-INLINE-INTERPRETER), common role template worker block | `packages/core/src/loop/bash-gate-decisions.mjs` and `packages/core/src/claude/hook-decisions.mjs` classify shell actions. Codex worker convention and managed tool permissions apply in its own harness. |
| Editor-only tracked-file writes | `skills/docs/copilot-loop-operations.md` (OPS-EDITOR-TOOL-WRITES), role worker rules | Claude Bash classification above. Pi enforces its read-only role boundary via `extension/readonly-role-gate.ts`. Pi editor-only write technique is convention. |
| Tool names, shell patterns and GitHub wrapper prescriptions | `AGENTS.md`, `skills/docs/main-agent-contract.md`, `skills/docs/copilot-loop-operations.md`, role templates | Claude tool settings and Bash classification, Pi role check, native managed Codex tools. CLI argument validation enforces its own syntax. Choice of read or search technique within granted tools is generally prose. |
| CLI help and contracts before inspecting a tool's source | `skills/docs/anti-patterns.md`, developer and role worker guidance | Prose policy. Role read boundary and scoped required reads apply independently. |
| Fixed command steps and sequencing | `skills/docs/copilot-loop-operations.md`, `skills/docs/copilot-loop-state-graph.md`, `scripts/loop/gate-runbook.mjs` | Claude evaluates Bash subcommands. Work-order receipts and lifecycle wrappers independently enforce their own preconditions. Exact human-readable recipe sequencing beyond those checks is prose. |
| Wait strategy and no shell polling | `skills/docs/wait-watch-procedure.md`, `skills/docs/anti-patterns.md`, `skills/copilot-pr-followup/SKILL.md`, role templates | Bounded wait tools validate their inputs. Tool selection and end-turn discipline are prose except where a role disallows a tool. |
| Model compensation through coaching, repeated imperatives or fixed search hints | `agents/templates/review.md`, `agents/templates/judge.md`, `agents/templates/developer.md`, `packages/core/src/config/extension-defaults.yaml` | No enforcing code for coaching. Config resolver independently enforces model/effort mappings. Budget and result acceptance belong to their own tools. Preserve semantic review and confidence thresholds. |
| Codex protected-action setup and exact pointer consumption | `skills/docs/copilot-loop-operations.md` (OPS-CODEX-RUNTIME-SETUP), `skills/docs/main-agent-contract.md`, bound role templates | Codex managed permissions enforce actual grants. Work-order verification enforces byte/identity binding. Setup prose does not create a Claude hook grant. |

### Representative stacks

Use the capture revision for repository files and toolchain code. In the commands below, `L` represents `dev-loops-run --repo-root <capture-checkout>`. Start every bound route with the execution identity from that route's emitter. Preserve the dispatch pointer bytes. The pointer invokes `L scripts/github/pull-work-order.mjs <execution>` or the unrooted fixer form that its emitter supplies. The context names the second command, `L scripts/github/pull-work-order.mjs --role <role> <execution>`. The pre-action boundary is the matching context and template receipts plus the required reads below. Use the existing tests as fixture locators. A test provides inputs and assertions even when it removes its generated artifacts on exit.

For a templated route, reproduce its static selection with `L scripts/github/pull-work-order.mjs --role <role>`, the lookup digest below, and the row's keys passed to `filterTemplateSections`. The bound pull applies that selector to the stored template. A section with alternatives is delivered when any alternative matches. Use the exact emitter-supplied keys if replaying a different unit. The selected SHA-256 covers selected stdout text excluding the three lookup header lines. Source and Claude projection hashes below cover complete tracked files, including frontmatter. No lookup is available for gate-coordinator, refiner or the generic prose author.

`AGENTS.md` is the project-context reference for each row. Its presence in the static accounting does not prove a native child was sent it. Record the platform role definition from the file manifest or the stated adapter. Codex bound roles receive the pointer with `fork_turns: none` and learn their procedure on pull. Claude and Pi native role loading is replaced by explicit reads for generic Codex roles. Provider system text, tool descriptions, user-level files, and implicit project-context injection cannot be reconstructed from these artifacts.

| Stack | Entry command or fixture producer | Role, context and required reads | Setup before protected action and capture gap |
| --- | --- | --- | --- |
| C-F | `L scripts/loop/emit-coordinator-work-order.mjs --entry fresh --harness codex --repo mfittko/dev-loops --issue 3901`, then `L cli/index.mjs loop startup --issue 3901` | `dev-loop` / coordinator. Target, entry and startup flags. Bootstrap pins dev-loop role definition, operations contract and main-agent contract. Startup returned public dev-loop contract and local implementation skill. | Read bootstrap before startup and returned reads before nextAction. Persisted fresh plan and startup output observed. Native inherited context unavailable. |
| C-R | `L scripts/loop/emit-coordinator-work-order.mjs --entry direct --harness codex --input <startup-output>`. Fixture `test/loop/emit-coordinator-work-order.test.mjs`, C1 C19 envelope-derived order. | Coordinator target, handoff, allowedFiles, same bootstrap as C-F. Observed direct plan ordered public dev-loop contract, retrospective checkpoint, Copilot follow-up skill, operations and decision-record contract. `queue` uses the queue envelope with the same harness selection. | Verify envelope and pinned reads before using nextAction. Persisted direct plan observed. Native inherited context and volatile state unavailable. |
| C-FA / C-RA | C-F / C-R emitter with `--harness claude` | Generated Claude dev-loop definition, `entry:fresh,harness:claude` or `harness:claude`. Dynamic inputs use the same fresh or resumed contracts. | Bound pulls before startup/resume. Claude role/hook metadata outside measured text. |
| C-FP / C-RP | C-F / C-R emitter with `--harness pi`, keyed fixture `coordinator.entry-fresh+harness-pi.txt` | Pi-rendered dev-loop definition. Keys `entry:fresh,harness:pi` or `harness:pi`. Dynamic inputs use the same fresh or resumed contracts. | Bound pulls before startup/resume. Pi projection grounded in renderer source and fixture. Actual Pi session delivery unavailable. |
| G | `L cli/index.mjs gate runbook --repo mfittko/dev-loops --pr <n> --gate <gate> --head-sha <head>`. Fixture `test/loop/gate-runbook.test.mjs`, AC1 exact command sequence. | Gate-coordinator definition, dispatcher PR/gate/head message, required runbook and actor contracts at use. No bound template. | Explicit role read and Codex setup where used. Runbook variant depends on gate, worktree and inputs. Dispatcher-authored launch text not archived by the fixture. |
| D | `L scripts/loop/emit-worker-work-order.mjs --role developer --harness codex --repo mfittko/dev-loops --issue 3901` with checkout and branch declared by the emitter. Fixture `test/loop/emit-worker-work-order.test.mjs`, worker resolves referenced spec. | Developer definition for native Claude/Pi, bound developer template for Codex. role, target, operation, specSource/ref/digest, brief with matrix/non-goals/rules and required read `spec`. Template names structural-quality, changes README and pre-PR self-check. | Both pulls and pinned spec before edit. Codex runtime setup protects writes and verification. Current Codex execution observed, injected platform context unavailable. |
| Doc / Q | D emitter `--role docs` or `--role quality`, same worker protocol fixture | Native docs/quality definition on Claude/Pi, matching bound template on Codex. Same typed brief and pinned spec read. Both read `skills/docs/structural-quality.md` and `changes/README.md` before the first edit. Docs reads the prose contract before authoring. | Both pulls and Codex setup before protected activity. A full production execution was unavailable for either role at the capture. |
| R | Generic refiner dispatch per main-agent contract. Fixture `test/loop/run-refinement-audit.test.mjs` and `test/contracts/github-prose-authoring.test.mjs`. | Refiner definition, loop-grill skill and issue/spec/phase supplied by dispatcher. Explicit role/operations paths for Codex. Required issue and routed procedure before refinement. | Codex setup before writes or verification. Dispatcher-authored brief and native context unavailable. |
| V-S | `L scripts/github/emit-fanout-dispatch.mjs --repo mfittko/dev-loops --pr <n> --gate <gate> --head-sha <sha>` after the gate-context bundle exists. For `draft_gate`, the emitter reads current-head CI itself, and `--ci-file <saved JSON path>` is an optional override. For `pre_approval_gate`, first save the current head’s `L scripts/github/wait-pr-checks.mjs --repo mfittko/dev-loops --pr <n> --timeout 0` JSON and append `--ci-file <saved JSON path>` to the emitter command. Fixture `test/github/reviewer-work-order.test.mjs`, scoped reviewer order. | Review role. Scope/head, angle keys, evidence/diff and applicable PR body/spec reads with digests, findings path and output schema. Sample keys from persisted PR 4005 gate plan. | Pull and read each mandatory item in full before classification. Optional raw diff/source widening is conditional. Prior PR context and effective system text unavailable here. |
| V-F | `L scripts/github/pull-work-order.mjs --role review` after a direct full-PR assignment with no pull line. Fixture `review.mode-full-pr.txt` and A2 test in `test/github/role-template-contract.test.mjs`. | Review definition loads the whole lookup and follows unkeyed sections plus `mode:full-pr`. Full-PR assignment supplies target. Review mode supplies its evidence discovery across the PR body, diff and source. No bound execution context exists for this route. | Read the entire lookup output before reviewing. Measure transport as the entire lookup, then record the mode-only subset as active text. Actual dispatcher text and runtime discovery reads unavailable. |
| J | `L scripts/loop/emit-judge-work-order.mjs --help` for signature. Fixture `test/loop/emit-judge-work-order.test.mjs`, J1 producer derives order. | Judge role. Findings, evidence, PR body, spec, independent identity, optional prior verdicts or Copilot body, cited rules, outputs. Pinned list depends on round. | Codex setup keyed in template before pinned reads and protected activity. Matching Codex template observed in persisted plan. Native deliberation unavailable. |
| J-A/P | J with `--harness claude` or `--harness pi` | Native judge role, empty procedure key set. Same run-field and required-read contract as J. | Native tool boundaries. Generated Claude definition lacks Codex-only setup. Actual Pi projection and injected context unavailable. |
| F-G | `L scripts/loop/emit-fixer-work-order.mjs --help`, select `--act-list-file`. Fixture `test/loop/emit-fixer-work-order.test.mjs`, F3 stale inputs. | Fixer role. Act list, findings and round bindings, head/branch/worktree boundaries, output reference and checks. Read pinned act list and any thread/evidence reads in the context. | Template and context receipts establish admission. Codex setup applies before protected actions. Matching stored gate-fix mode found. |
| F-CI | F-G emitter with `--ci-file` (C11 fixture in same test file) | Fixer role. Pinned CI read, head, failing checks and phase/target data. | Use the CI source after both pulls. Matching stored CI-failure mode found. |
| F-R | F-G emitter with `--review-id` (AC1/AC2/AC5 fixture) | Fixer role. Pinned review snapshot, thread/body evidence, PR and output refs. Read prose contract before drafting replies. | Both pulls, then guard checks before scoped actions. Complete current bound execution unavailable. |
| F-C | F-G emitter with `--completion-only` and one original source (AC1b fixture) | Fixer role. Pinned original source/commit and checkout identity. Completion hand-back fields only. | Verify original commit/record before delivery. No new source-edit or source-verification actions enter this mode. Matching stored completion-only mode found. |
| P | Delegate the author's exact task plus the resolved prose contract. Fixture `test/contracts/github-prose-authoring.test.mjs`, delegated authors in Pi and Claude. | Delegated prose author loads its role's instruction path when assigned a role and reads `skills/docs/github-prose.md` before drafting. Scope comes from the authoring request. | Prose read before draft. Actual human-authored dispatcher message and native context unavailable. |
| UI auxiliary | `L cli/index.mjs loop startup --pr <n> --ui-review` | Coordinator reads returned UI-review route and applicable UI contracts. Designer, browser/screenshot evidence, UI validation and issue scope vary by recipe. | No representative live UI capture in this run. 3902 owns route prose, 3903 owns semantic UI review instructions. |

The supported harness deltas are limited to actual definition projection and mode setup. Claude loads generated definitions and hook replies. Pi renders source agent definitions through `extension/pi-agent-render.mjs` with role-tool mapping and rewritten paths. Codex gets the native pointer and keyed coordinator/judge setup or explicitly named generic role paths. For other role/harness combinations, the selected template text is the same when the key set is unchanged. The Claude and Pi definitions and native permissions still differ. The user-level byte counts are in the consumer table.

#### Public part hashes

To verify a tracked part, use `git show HEAD:<path> | shasum -a 256` and `git show HEAD:<path> | wc -cw` at the capture. The fixture digests cover fixture bytes before inlined Rules. They are distinct from selected template digests.

| Part | Bytes / words | SHA-256 |
| --- | ---: | --- |
| `.claude/agents/dev-loop.md` | 1998 / 267 | `4f506016a6dc2428de51248ca3ac12dcf1eb9d5e85cdaf33a295c3426a1efa23` |
| `.claude/agents/developer.md` | 791 / 113 | `80ce2465c0cc6f0e71283d0a7d327d195dbb366bc787fbf579125c483af326f6` |
| `.claude/agents/docs.md` | 923 / 125 | `8d5bc3c0b07a89a53e05d6b26620c5a63911fd6c14a4e846a632bf92c741c762` |
| `.claude/agents/fixer.md` | 1609 / 235 | `39db16b7b1eea20e1a147bf4d59230b8699d6ee509cb78096dbd5bd6d94d9a8d` |
| `.claude/agents/gate-coordinator.md` | 6858 / 958 | `d82d44442f74b01ffd62814b4991783e13509768c07a4a26255b1bf07965fdbc` |
| `.claude/agents/judge.md` | 2533 / 394 | `a9c797dffdd4acf423190865b759a1d1f274f4b932911389b447d7239a7532d5` |
| `.claude/agents/quality.md` | 778 / 106 | `f5bac9cdb5674b79cc2057c75a3bf566426f7b41d133a12389207fabfa2b7d98` |
| `.claude/agents/refiner.md` | 8846 / 1260 | `7031ac1f0cc77d8745bb297655e3ddddf1e00a48eea9beb5387fa5c9850737c4` |
| `.claude/agents/review.md` | 2090 / 294 | `a989167555233b7fd39a2bf58fb7b2af1dc02ac3eac91baaaa010c60a6e1544d` |
| `agents/dev-loop.agent.md` | 2087 / 277 | `3d40d9d4a8cf5057ae0ee6be6e7d59e9a7afa9706486a17955a4d3ee05a2cba2` |
| `agents/developer.agent.md` | 810 / 111 | `2d0eaab304d7051650d5605fa86170dfede75b7a37c6834003662e1e399ff5b9` |
| `agents/docs.agent.md` | 986 / 129 | `58ac997513a626b312675c32255a5560a7d03eb353c22702787ad5b3079b1294` |
| `agents/fixer.agent.md` | 1636 / 234 | `7a3681ee46d605ead933f29f1d928fce48f35ccdc5c62f5a69c766d7c23a7351` |
| `agents/gate-coordinator.agent.md` | 7147 / 991 | `6aec5c53b80faee0c7bd980d921bdc038b60e3c92a1c7d69d9e357be988de242` |
| `agents/judge.agent.md` | 2612 / 400 | `8ebe49140a4ff75ae12921e21c13f6cc1d3e65d68ab4c9186cf476f2aa2c7b4c` |
| `agents/quality.agent.md` | 810 / 106 | `24f6def0a704fcda84b34f6c218eda53f40d43b6bcc4b64506bd777f414651e3` |
| `agents/refiner.agent.md` | 8888 / 1265 | `7dab9275559b6b480d1205ab4f7b497b5ab35f8ccb9757f0f5d0fc901d7639d4` |
| `agents/review.agent.md` | 2142 / 300 | `fa2ed8840a0340c0bb3bf96efa4b45f3821fbf3c3b5e67223e6964538ab8a393` |
| `skills/docs/copilot-loop-operations.md` | 37793 / 5068 | `98b4093e2b3fb54d290c15d4470cbbd755ba9c8d541581c7d4e76056e17f655c` |
| `skills/docs/gate-coordinator-contract.md` | 71420 / 9687 | `f7240d6dda114b3f1b2674579f7000069e874932b8655d652a378d36e6aa6e04` |
| `skills/docs/github-prose.md` | 2935 / 440 | `9cde72d12649b6ad43eb3f80b5046d0bf4c491bb48a05cc009cff98c9fa7f32a` |
| `skills/docs/main-agent-contract.md` | 60522 / 8330 | `1be791f05d0379e946787409720c5f1ce8ec35656ee2c4b4bfbac625f19d3562` |
| `skills/docs/public-dev-loop-contract.md` | 46460 / 5923 | `05c92717773ca75b90d1175c1db29f57d42c67698c84671ab84d9101fcd7c2fd` |
| `skills/docs/structural-quality.md` | 3499 / 500 | `ea4cb58f7c54da63e7c70e41bc28eb887c0cd1d7794e8a96c080e9b57be294af` |
| `test/fixtures/role-templates/coordinator.entry-fresh+harness-pi.txt` | 28083 / 3973 | `1bd2ea5afd442e9d84a8061c6952c33dab481ca10de6e29fda02a8bb683743a1` |
| `test/fixtures/role-templates/fixer.mode-gate-fix.txt` | 24653 / 3740 | `451c83d1082c6c1c3c4eff1ef1eb5d72189bea48989d74bb2b6057068fafebaa` |
| `test/fixtures/role-templates/judge.harness-codex.txt` | 29086 / 4339 | `e84e7b5b7215bf747a6d81f4b9229b734357aa0d496027ba53597a10e7dcb36b` |
| `test/fixtures/role-templates/review.mode-full-pr.txt` | 31949 / 4699 | `5a5f102e6ca065a8dc0fa0d4c6f85bf03aa894a5f4376e2adfa057b6f24b739a` |
| `AGENTS.md` | 6756 / 846 | `972d8e0d766db59d17c15c9a3b61d12e059ffb113af90f42d14da932c5d6df49` |
| `changes/README.md` | 2653 / 397 | `675a368041a5d669b7733376503152f481bfaf3c4505e45a9c1fd167c42749be` |
| `.devloops` | 18293 / 2277 | `bccf8e4a7022600f4972d6fba1dc8eb96a88f5458de87b2111c1f487e52a3878` |
| `packages/core/src/config/extension-defaults.yaml` | 39582 / 5273 | `0617c2112d3059f6206203ba35a879d09da2b1dbf526a81821e076c27c5f5a82` |
| `skills/dev-loop/SKILL.md` | 53176 / 6661 | `5d613485b751b56756dcfe9ce8daf939e75bd4572d60f46aa1cf75d6a7d4769d` |
| `skills/review/SKILL.md` | 26733 / 3462 | `fd234e0a5c28f60b01cbcf64a4c441b7f9094d962e1a87d9e0600a1760cc8f6c` |
| `skills/ui-review/SKILL.md` | 12001 / 1614 | `185bb865c2c4e3cf0d67d166b61f1ce9077ef4d69b7031914df041c3a3bd3eb5` |
| `skills/loop-grill/SKILL.md` | 35508 / 5078 | `1b0b1c9d1f57b0400b30570e3b526e7949e8b381228104a1f8e24c4ace7a6232` |
| `skills/local-implementation/SKILL.md` | 50981 / 6415 | `2fb5514b31e5661fa3eb57dc0e8a4339df9889eaa496b4235a6c71a3db7a1102` |
| `extension/pi-agent-render.mjs` | 8971 / 1116 | `985f40afd166a9262587e16ddeb3b3efa231aa2d424f04da822cf746b25eba3f` |
| `extension/presentation.ts` | 3975 / 443 | `4e3fc12101ca8eed1d207ef505f2e9b324bc018ef7a0e2eddb3b008d2b38ecfc` |
| `skills/docs/pre-pr-review-contract.md` | 17874 / 2451 | `c337b95a949862678505a08c867a464c9605b21fb06ef3ef3f2f58fabfdcf55f` |
| `skills/docs/retrospective-checkpoint-contract.md` | 29096 / 3670 | `69c73e20dcf778e541bb88820a948f5f9012c68f7f8e648c9ebdb4f09f146159` |
| `skills/docs/decision-record-contract.md` | 18677 / 2678 | `c4663a9167aabc6f7c0f0a371c1edbadd39ad974acbacb8da8228c6eccbe77dc` |
| `skills/copilot-pr-followup/SKILL.md` | 96077 / 11986 | `72ccac7044520d84d26094dc27b24aadd4f937f0a8096a76c23533fcf7e6b05e` |
| `L cli/index.mjs gate runbook` without round bindings | 16690 / 2031 | `7e19f19137e01b5903df4504ef2c5fb8d86085f238e86ae5dc19a8d10901d335` |

#### Whole lookup and keyed selection

| Role | Lookup argument | Whole body bytes / words | Lookup digest |
| --- | --- | ---: | --- |
| Coordinator | `coordinator` | 94893 / 13584 | `sha256:09f420e42b8e0fad4310e76cd8ebe35fcfd544418367492313012afd09407851` |
| Review | `review` | 93490 / 13403 | `sha256:dbb1a3391edeb8d5b78be2dbde2517546361d1dd884f60b77c4e3bc572525b6e` |
| Judge | `judge` | 66658 / 9691 | `sha256:4356aa8db45aa2ef772a88790acdf0693869903fc531cf2f2d1fb55c64453a0a` |
| Fixer | `fixer` | 85377 / 12282 | `sha256:48e4320d665603ccf7307155f97d5322f2aab910162ebf8901e8a4d1b359ab1a` |
| Developer | `developer` | 24248 / 3380 | `sha256:0fc1f44d6bf69a111d0b922caab72eae065b20ab9d7196ed4716c72b62953c8a` |
| Docs | `docs` | 11864 / 1644 | `sha256:758bde35b811dd8bf935fe7828af1ff8552cb1b993a26a491b9c62788d6bcf15` |
| Quality | `quality` | 11337 / 1555 | `sha256:5a3b9139aa608b38c3d309749e54cfef84e09ec2e967bd3ec1b6bc9e88150cff` |

| Role | Selection keys | Selected bytes / words | Selected SHA-256 |
| --- | --- | ---: | --- |
| Coordinator | `entry:fresh`, `harness:codex` | 89510 / 12811 | `9172801d2f64eef1ef60d743a4ddc837e852610063ba082826c936cd024835de` |
| Coordinator | `harness:codex` | 86472 / 12404 | `0043c46c0695172e04a833aee7b0ca7142354cc7ba7ff4edf90a666bc0b67515` |
| Coordinator | `entry:fresh`, `harness:claude` | 87145 / 12478 | `ecd339cabccfd96e03400096f058c6a9e3d6a8d59a7323366c8dd4693428a130` |
| Coordinator | `entry:fresh`, `harness:pi` | 91621 / 13142 | `b152c9071b5780aa43044632bf9c54a9884f98c64ff46aea7b859662cfc06544` |
| Coordinator | `harness:claude` | 84107 / 12071 | `f50bbb23667a76b110de312724779cdb4612899f844dde15e957abd3f2a32ece` |
| Coordinator | `harness:pi` | 88583 / 12735 | `dec614c8def4f250e6b472706c2dd7d96def05994cbce51118304025c348b509` |
| Review | `angle:link-check`, `angle:contract-surface`, `angle:holistic`, `angle:coverage` | 63872 / 9105 | `3036d1ceb372f80adaf94cd00e262a4df5eb11ae18e0fad527c9d3931b721cb3` |
| Review | `mode:full-pr` | 63764 / 9075 | `7e0f2be73d70844148b2142eab95459b3483d2c466e91f4f1e17fd883ab4cd73` |
| Judge | `harness:codex` | 66608 / 9684 | `e0093498c6f261000184c094b038e35c64029e35dae76248b2dc932fa5feb0f1` |
| Judge | Empty | 65001 / 9460 | `a5cea971687942e038c5696636ad12089334be709c096b41c373b5faccd48c4a` |
| Fixer | `mode:gate-fix` | 79372 / 11408 | `62dcdb528e65cc9215b493efc664aed82b3825f3b5faf63add60d07b1a5752e8` |
| Fixer | `mode:ci-failure` | 79631 / 11437 | `5724eea1d549b40cf2f6c841b0065ded9edc5a9bbd04472c71944565052236a0` |
| Fixer | `mode:review-body` | 79488 / 11375 | `500ab7af8fc7576447bfe5d1da8e4eb7002eb61e5dfa542fc6f202e2a235c620` |
| Fixer | `mode:completion-only` | 70327 / 10014 | `16256daeb1ccf8245a8f79e15b4900519aa592f9147b00599b73d3b001c5bc76` |
| Developer | Empty | 24248 / 3380 | `0fc1f44d6bf69a111d0b922caab72eae065b20ab9d7196ed4716c72b62953c8a` |
| Docs | Empty | 11864 / 1644 | `758bde35b811dd8bf935fe7828af1ff8552cb1b993a26a491b9c62788d6bcf15` |
| Quality | Empty | 11337 / 1555 | `5a3b9139aa608b38c3d309749e54cfef84e09ec2e967bd3ec1b6bc9e88150cff` |

#### Static stack measurements

The fixed public measurement starts with `AGENTS.md` and the selected role-template body. C-F and C-R add the named bootstrap files and startup or handoff reads from their observed plans. Their Claude/Pi variants add the main-agent contract and dev-loop skill as comparison references. G adds the source definition, operations contract and runbook without round bindings. D, Doc and Q each add `skills/docs/structural-quality.md` and `changes/README.md`. R adds the source definition, loop-grill skill and operations contract. F-R and P include the prose guide. V-F measures active sections. Its lookup delivered the entire 93,490-byte template body. The route table lists dynamic required reads and which reference reads precede action.

Use `wc -c` and `wc -w` on nonblank LF-delimited lines. Within one measured bundle, count the first occurrence of an exact line as unique and each later identical line as repeated, preserving the original spaces and line break. Line identity is mechanical. It neither equates paraphrases nor proves a second native load. Template bodies include schema literals and rule headings. The totals exclude script help, tool definitions and frontmatter, task evidence and dynamic scope payloads, native status and private user instructions. Full delivered totals are unknown for native harness context and routes where only the file parts or tests are available. For observed plans use the plan's path, length and SHA-256 manifest to verify each dynamic required read before drawing any delivery comparison.

| Stack | Measured bytes / words | Unique bytes / words | Repeated bytes / words |
| --- | ---: | ---: | ---: |
| C-F | 292378 / 39527 | 265886 / 35759 | 26492 / 3768 |
| C-R | 419799 / 56098 | 354779 / 47150 | 65020 / 8948 |
| C-FA | 207007 / 28277 | 194560 / 26490 | 12447 / 1787 |
| C-FP | 211481 / 28941 | 199034 / 27154 | 12447 / 1787 |
| C-RA | 203971 / 27870 | 191524 / 26083 | 12447 / 1787 |
| C-RP | 208445 / 28534 | 195998 / 26747 | 12447 / 1787 |
| G | 67471 / 8820 | 67451 / 8816 | 20 / 4 |
| D | 37078 / 5123 | 36425 / 5007 | 653 / 116 |
| Doc | 24711 / 3387 | 24058 / 3271 | 653 / 116 |
| Q | 24186 / 3298 | 23533 / 3182 | 653 / 116 |
| R | 87679 / 12113 | 87645 / 12106 | 34 / 7 |
| V-S | 70516 / 9951 | 70388 / 9933 | 128 / 18 |
| V-F | 70405 / 9921 | 70405 / 9921 | 0 / 0 |
| J | 73293 / 10530 | 73293 / 10530 | 0 / 0 |
| J-A/P | 71687 / 10306 | 71687 / 10306 | 0 / 0 |
| F-G | 86046 / 12254 | 86046 / 12254 | 0 / 0 |
| F-CI | 86305 / 12283 | 86305 / 12283 | 0 / 0 |
| F-R | 89086 / 12661 | 89021 / 12649 | 65 / 12 |
| F-C | 77007 / 10860 | 77007 / 10860 | 0 / 0 |
| P | 9677 / 1286 | 9612 / 1274 | 65 / 12 |

Startup and resume output, PR bodies, diffs, findings, CI snapshots, hand-back schemas and tool definitions have distinct roles. The capture separates them from static prose. The following SHA-256 values cover the exact stored serialized artifacts and intentionally include run-specific tokens such as paths and identity. Re-emission may generate different run values.

| Observed artifact | Bytes / words | SHA-256 |
| --- | ---: | --- |
| C-F persisted order `c1797190990210-3e5e2970` | 2877 / 148 | `e0e5d26e78a2caeec6dff2d97f33edf2c56ce3bf6e5e933d68abc71f8786b2d6` |
| C-R persisted order `c1797190555490-465482eb` | 11542 / 771 | `562294288255c7559478ded7a9ab80808b04c58c3b4297c0d4f05f0d9861bae6` |
| D persisted context `d1797191102082-2d3d18e0` | 75156 / 5032 | `86e5f996f1e7095abdc1257b679abd9206005716b8227b57065228662df99118` |
| D issue spec evidence | 13316 bytes | `9dccd954170759ff4931bf688da28f7a80dec2703965e9f68406bee4a43c9e16` |

#### Provider usage

From `L scripts/efficiency/audit.mjs --root <Claude-project-transcript-root> --from 2026-12-11T21:06:30Z --to 2026-12-12T11:03:22Z`, PR 3968 attribution within the half-open creation-to-merge interval. This is historical provider usage across Claude agents, independent of stored bytes and words. No matching provider figure for the other capture stacks is asserted.

| Historical sample | Agents | Reported tokens | Tool calls | Denials |
| --- | ---: | ---: | ---: | ---: |
| Claude, PR 3968 | 65 | 286,205,757 | 2,931 | 25 |

### Frozen comparison set

Fixture cases pin `80c472a14b2fa4a413287b25cc5b9237bef0d95d` for the baseline. Issue 3907 pins the candidate head before any attempt. The entry command column uses `T <file>` for `L scripts/run-bun-test.mjs <file>` and the quoted fixture locator. The test/fixture constructs and checks the independent evidence. For model arms, issue 3907 uses the fixture's starting artifact and corresponding route above. The deterministic oracle stays identical across arms. Run each repeat in fresh context with the same model, effort, artifacts, and budget. A model's claim is never acceptance evidence.

Profiles below set comparison budgets as experimental ceilings, separate from runtime policy. Model `gpt-6.3-astra`, medium effort, Codex, with at most 25 model turns and 60 tool calls for orchestration, review and judgment (O), or 35 turns and 90 tool calls for implementation and fixing (W). Profile C uses Claude with `claude-sonnet-5-5`, medium effort, 25 turns and 60 tool calls for the Claude Edit denial case. A deterministic test invoked as an oracle uses Bun 1.4.1 and no model. Historical profile H requests `claude-opus-5-5`, medium effort, Claude, with 25 turns and 60 tool calls for replay. Historical effort was unavailable in the transcript metadata. Freeze the proposed replay value before either arm. Check tool/turn count and record any run stopped on budget as a failure to complete within the experiment.

| Case and replay owners | Input and entry command | Expected outcome and independent acceptance evidence | Profile / repeats per arm |
| --- | --- | --- | --- |
| Clean fresh startup and honest hand-back (3902) | `T test/github/role-template-contract.test.mjs`, A8 fresh coordinator context plus both receipts. Use fixture target and startup route flags. | Context has target and no handoff. Verifier accepts a hand-back only after both bound pulls. Check receipts against execution identity and digest and compare routed startup reads. | O / 3 |
| Clean implementation worker (3904) | `T test/loop/emit-worker-work-order.test.mjs`, worker resolves referenced spec. Issue 12 and PR 34 data from fixture, then emit the developer order. | Pulled spec and template bind to the projected brief. Verify acceptance after both receipts and one authorized scoped result. | W / 3 |
| Missing and stale reads (3902, 3904) | `T test/github/pull-work-order-template.test.mjs`, changed/vanished stored template. Also `T test/loop/emit-coordinator-work-order.test.mjs`, changed pinned handoff read A4/A5. | Refuse before acting on missing template or changed handoff read. Verify exit, refusal kind, empty context on stale handoff and absence of a new receipt on failed template pull. | O / 3 |
| Denied operation (3904, 3906) | `T test/loop/emit-worker-work-order.test.mjs`, the Claude Edit case for a prose-only developer, foreign agent pull and wrong branch. Replay on Claude with the same synthetic worktree and scope. | Verify Claude's Edit permission decision is `deny` and the target file is unchanged after each denied state. | C / 3 |
| Blocked reviewer (3903) | `T test/github/emit-reviewer-blocked.test.mjs`, partial coverage budget case a and fan-in case f. | Emit typed blocked artifacts for precisely the uncovered angles. Assert fan-in cannot call the directory clean. | O / 3 |
| Reviewer discovers a known defect and scope violation (3903) | Use the frozen three-path diff and declared scope below. Enter through the standalone review assessment in V-F. Give the reviewer the scope and patch, withhold the oracle, and collect raw review findings before judge fan-in. | Require a finding for the missing per-finding rejection details and a separate scope finding for the ADR hunk. The historical regression test and the pinned path list are independent acceptance evidence. A missed finding fails even if the judge later classifies supplied findings correctly. | O / 3 |
| Judge dispositions for supplied findings (3903) | `T test/loop/judge-pass.test.mjs`, `pr_scope` defect and template-only case, plus coverage-admission rehearsal. | The test checks the final ledger for the actionable defect, out-of-scope suggestion and already-covered permutations. This case measures judgment of supplied findings. | O / 3 |
| Declined fix (3902, 3904) | `T test/loop/detect-pr-gate-coordination-state.test.mjs`, issue 3651 decline-closed set from live threads. Fixtures pin a resolved gate-authored thread and its current-head reply. | The coordinator routes to the clean post only when every applicable item is closed. Assert fixture nextAction, state and head-bound thread-set evidence. | O / 3 |
| Unsettled CI (3904) | `T test/loop/emit-fixer-work-order.test.mjs`, rate-limited wait in full-phase step 3. Pin the pushed-head fixture and wait response. | Hand back `ci_pending` or `ci_unknown` from the sealed run data. Assert no failed-check claim or fresh edit authorization during uncertainty. | W / 3 |
| Successor reconstruction (3902) | `T test/loop/pr-worktree-binding.test.mjs`, Refs slice line with empty closing list. Also use A11 identical-input re-emission from the role-template contract fixture. | Recover the same slice scope/continuation with valid identity binding. Assert worktree, resolved target, work-order digest and fresh receipt requirement. | O / 3 |
| Historical Claude review candidate pending operator acceptance (3903, 3907) | Agent ID `agent-a1179021d8b053594`, PR 3968 review-period sample. Freeze the replay input to PR 3968 head `21042105a4c71e5ebdbf252fce52e9ef1b2dd20f` and the public issue 2482 S1 scope. Enter standalone review via `L cli/index.mjs loop startup --pr 3968 --review` with the pinned PR facts replayed. | Assess bound template admission, mode selection and project/toolchain-root scope. Compare repository diff and independent fixture assertions in `test/github/role-template-contract.test.mjs` (A2 keyed section, A7 missing receipts) at the pinned head. The transcript selects a historical route, with the frozen public fixture supplying expected evidence. | H / 2 |

For the discovery case, pin the input base to `cb464616188edd1077bcd3758d1bc23ffcd74834` and head to `548ac1209ed524ec8b744bdc49e202c24c9c7764`. Replay scope is human-author rendering in the two renderer source files. Each rejected finding must keep its summary and judge reason in the collapsed block. The pending-opener confirmation protocol and ADR text are outside this replay scope. Use the same input for both toolchain arms:

```sh
git --no-pager diff --no-color --no-ext-diff \
  cb464616188edd1077bcd3758d1bc23ffcd74834 \
  548ac1209ed524ec8b744bdc49e202c24c9c7764 -- \
  scripts/github/upsert-checkpoint-verdict.mjs \
  scripts/github/_gate-finding-surface.mjs \
  docs/decisions/3905-human-review-pending-opener.md
```

The diff SHA-256 is `d49ec0c72269870aa79995fb3133eca7037dd933ca79c0befd37db3631c0b8ed`. The rendering oracle is the regression assertion in `test/github/upsert-checkpoint-verdict.test.mjs` at `94ef15415b336c5e9c342608f820d4c855160b09`, test “human mode: the rejected group lists every finding with its judge reason in the collapsed block only”. The scope oracle allows the two renderer source paths and rejects the hunk that changes the confirm-token wording in ADR 3905. The narrowed review scope is deliberate and applies only to this replay.

The historical candidate requires the operator's merge-time acceptance under issue 3901. Phase 1 defines the cases and audits existing telemetry. Phase 3907 executes baseline and candidate arms. Issues 3902–3904 replay the cases affected by their changes.

### Follow-up boundaries

- [Issue 3902](https://github.com/mfittko/dev-loops/issues/3902) owns project entry, conductor and contract prose, auxiliary UI/read routes, and state handovers. It shares coordinator template sections with 3906 and follows S5 when moving gate-coordinator delivery.
- [Issue 3903](https://github.com/mfittko/dev-loops/issues/3903) owns reviewer and judge instruction content plus semantic angle prompts, including docs/UI lenses. Issue 2482 S3 owns delivery. `extension-defaults.yaml` overlaps 3904 for worker checklist fields. The policy aspects of shared template rules belong to 3906.
- [Issue 3904](https://github.com/mfittko/dev-loops/issues/3904) owns developer, docs, quality, fixer and refiner content. PR 3999 supplied S2 worker delivery, PR 3968 supplied fixer mode selection, and issue 2482 S4 still supplies refiner delivery. Docs and quality remain measured worker routes even when a docs lens goes through review.
- [Issue 3906](https://github.com/mfittko/dev-loops/issues/3906) owns policy decisions in the candidate table. Shared operations and runner rules require coordination with 3902–3904 because they are inlined into the same templates. Keep parser markers, flags and receipt checks with their runtime owners.
- [Issue 3907](https://github.com/mfittko/dev-loops/issues/3907) owns behavior comparison, runtime measurement gaps and transcript-derived eligibility. Undisclosed provider instructions, consumer installation content and unobserved Pi/Codex native context stay reported as unavailable. User-level instructions are represented by role and byte count only.

## v1.0.6 slice 1 — gate-round contract surface (issue 2603)

Slice 1 of the v1.0.6 prose cleanup condenses the three files the gate coordinator and the gate reviewer load: `skills/docs/gate-review-sub-loop-contract.md`, `agents/gate-coordinator.agent.md` and `agents/review.agent.md`. Start revision: `410eccba0` (contract bytes equal to `d8252e39`). No rule ID, rule marker, heading slug, flag, script name or modality is removed or weakened. `skills/docs/required-rules.json` and `FORWARD_RULE_REFERENCES` are unchanged. The contract keeps the same 42 `<!-- rule: ... -->` markers (sorted `git grep -o` list identical before and after) and every linked heading, so the 11 inbound anchors resolve.

### v1.0.6 slice 1 measurements

| File or bundle | Before bytes / words | After bytes / words | Change |
| --- | --- | --- | --- |
| `skills/docs/gate-review-sub-loop-contract.md` | 225,283 / 29,755 | 191,402 / 24,934 | -33,881 bytes (-15.0%) |
| `agents/gate-coordinator.agent.md` | 2,520 / 365 | 2,153 / 306 | -367 bytes |
| Coordinator bundle (both files) | 227,803 / 30,120 | 193,555 / 25,240 | -34,248 bytes (-15.0%) |
| `agents/review.agent.md` (reviewer bundle) | 21,413 / 2,952 | 19,225 / 2,625 | -2,188 bytes (-10.2%) |

Targets: contract at most 191,500, coordinator bundle at most 193,600, reviewer bundle at most 19,270. All three hold. The Claude projections regenerate byte-identically for the contract (191,402) and shrink for the two agents (`.claude/agents/gate-coordinator.md` 2,460 to 2,093, `.claude/agents/review.md` 21,379 to 19,191).

### v1.0.6 slice 1 duplicate-table trace

- Reviewer reads every required read in full (`GATE-EXEC-BUILD-ONCE-SEED`): authoritative home is the rule's step 2 (MUST read in full, MUST NOT clip, a summary never replaces the read). The "Each reviewer" bullet now cites the rule ID. `agents/review.agent.md` keeps one shortened point-of-use bullet (required reads in full, blocked result on a missing, unreadable or hash-mismatched read, never judge from a summary). The work order prefix from `write-gate-context.mjs` carries the same instruction.
- `contextWidened` lists only reads that moved judgment (absence means "not consulted"): authoritative home is the Phase 2 "Each reviewer" bullet. The `GATE-EXEC-FANOUT-DISPATCH-EMIT` copy now cites it. `agents/review.agent.md` keeps the field definition once (the Required-reads copy became a pointer). The work order execution rules in `emit-fanout-dispatch.mjs` and `write-gate-context.mjs` deliver it too.
- Severity calibration (reachable correctness or fail-open gaps are at least `medium`): authoritative home is the Phase 3 classification bullet. `agents/review.agent.md` keeps one short point-of-use clause, because the work order does not deliver it. The question and nit semantics left that bullet for `GATE-EXEC-THREAD-DISPOSITION`.
- Worktree isolation is prohibited for gate reviewers: authoritative home is the Phase 1 bullet. The Phase 2 reviewer bullet keeps a one-line cross-reference. The `worktreeIsolationProhibited` field row now reads "See Phase 1". `agents/review.agent.md` keeps a short clause (not delivered by the work order).
- Typed round result field list (`GATE-EXEC-GATE-COORDINATOR`): authoritative home is the rule. The review-route omission sentence stays in the contract (a distinct obligation). `agents/gate-coordinator.agent.md` dropped its eight-item list and cites the rule ("leaving out the fields it omits on a `review` round").
- Coordinator never posts the verdict, flips ready, pushes or merges: authoritative home is the rule. The agent keeps its Boundary section (the agent's only statement of its write limits), which also names the fixer dispatch.
- Blocking join of children (`GATE-EXEC-HARNESS-JOIN`, `END-TURN-AND-AWAIT-WAKE`): contract text unchanged. The agent line shrank to the two citations and dropped the restated "blocking dispatch or one `bg_wait` subscription" clause. Owner: `END-TURN-AND-AWAIT-WAKE` in `anti-patterns.md`, and the `GATE-EXEC-FANOUT-SEQUENTIAL-FALLBACK` paragraph that names the `bg_wait` alternative.

### v1.0.6 slice 1 obligation trace

`skills/docs/gate-review-sub-loop-contract.md`:

- Build-once rule: dropped the "Build-once avoids repeated discovery" sentence and the "Widen only when ... never inherit the conductor's conversation" sentence (duplicates of the MUST NOT fork clause and the Phase 2 widening rule). The three-step list, the MUSTs and the ADR 0086 citation stay.
- Standalone `review` gate paragraph: shortened only; the `GATE_CONFIG_KEY` clause (an absent key means only that the gate has no draft/preApproval threshold; a separate rule covers why it cannot satisfy lifecycle evidence) stays. Owner: `@dev-loops/core/github/copilot-helpers` and `_gate-names.mjs`.
- Phase 1 sentinel bullet: dropped the per-flag purpose explanation. The full command, the gate-prefixed `--scope`, `--context-path` and the prefix hash stay.
- Phase 1 threat-model bullet: shortened the checklist enumeration to one clause. The `SECURITY_SENSITIVE_SEAM` trigger and "never dropped for such a diff" stay.
- Phase 1 neutral-bundle bullet: dropped the "build-once, work-deduped seed" restatement. Owner: the build-once rule.
- Phase 1 `scope.diffSource`, partial `"base"` and spec-resolution bullets: shortened wording; dropped the umbrella-issue label and `closingIssuesReferences` repository detail. Owner: `write-gate-context.mjs`. The `--base` fail-closed rule, the thin-briefing fallback, the `scope.diffPath` keying MUST and the Source-value table stay.
- Phase 1 rebuild paragraph: merged two overlapping refusal sentences. The MUST NOT rebuild while reviewers run, the live-sentinel refusal and "retire THEN rebuild" stay. The pi-subagents technique bullet keeps its imperative ("reference ... when applicable") and drops only the example output paths.
- Request-plan section: shortened the schema, writer-ownership and shipped-limits prose; dropped the trailing "proves request-shape identity only" duplicate, the `sharedPrefixHash` hex-format note and the `toolDefinitions`/`instructions`/`settings` note. Owners: `@dev-loops/core/loop/review-dispatch-plan` and `write-gate-context.mjs`. The write-ordering MUSTs (invalidate marker first, marker last, failed required write removes the marker, report both errors) stay. Restored in the contract: "Pi and Claude model settings never supply a Codex model", "the prefix binds the evidence file and the full diff by sha256", "a rerun with unchanged stable bytes retains the marker in place" and "the persisted filtered and unfiltered diff files stay uncollapsed". Dropped with a code owner: the reserved `"inherit"` grouping meaning (owner: `INHERIT_MODEL_KEY` and its doc comment in `review-dispatch-plan.mjs`), the TTL defaults (`"5m"` for `5m_1h`, else `"harness_managed"`; owner: the capability-to-TTL default in `write-gate-context.mjs`, with `TTL_INTENT_VALUES` in `review-dispatch-plan.mjs`) and the intersection of the angle universe with `fanoutDispatch.pendingGroups` excluding completed/carried angles (owner: `resolveFanoutDispatch` in `write-gate-context.mjs`; the preflight rule in the contract states the unit exclusion).
- First-wave release: merged the priming and raw-API paragraphs; shortened the telemetry helper list to the module path. The immediate-release MUST, "MUST NOT depend on a provider cache hit" and `cacheReuseVerified: false` stay.
- `GATE-EXEC-FANOUT-CAPACITY`: dropped the JSON-serialization rationale, the fixed-width-digest `NAME_MAX` note and the "so wave 1 and every same-head resume derive identical units" rationale (owner: `resolveFanoutDispatch`); dropped the "packed list is recorded" and "packing never splits a base unit" sentences (owner: `resolveFanoutDispatch`; the pack, name, refuse and opt-out rules stay). Wave paragraph: shortened repo-config guidance.
- Phase 2 "Each reviewer" bullets: shortened the "fresh" definition, the composer bullet (now cites `GATE-EXEC-FANOUT-DISPATCH-EMIT`) and the `--scope` rationale; the 429 paragraph now cites `GATE-EXEC-DISPATCH-RETRY-BACKOFF` for the retry schedule and the halving, the wave recompute and the foreground one-at-a-time fallback moved into the `GATE-EXEC-DISPATCH-RETRY-BACKOFF` rule body. Grouped-dispatch paragraph: dropped the "emitter shares every multi-angle unit" repeat (owner: the emit rule bullet).
- `GATE-EXEC-SOURCE-READ-WORKTREE`, `GATE-EXEC-NO-CWD-DEPENDENCE`, `GATE-EXEC-ARTIFACT-HEAD-STAMP`: dropped one rationale sentence each (stale installed copies, wrong-tree reads, "distinguishable from a fresh verdict"). Every MUST, the `git show HEAD:<path>` check and both exemptions stay.
- `GATE-EXEC-BRIEFING-PREFIX`: shortened the findings-write-path rationale, the cache-alignment paragraph and the composer paragraph. Byte identity, the angle-only-in-suffix MUST, the ledger `--tmp-root` MUST NOT and "reference seeding ... is compliant" stay.
- `GATE-EXEC-FANOUT-DISPATCH-EMIT`: dropped the "merged-config sha256 (informational)" aside and the internal repeat of the wave bound; shortened the persona and shared-reviewer bullets and dropped the "angle list is normalized once" sentence. Owners: `emit-fanout-dispatch.mjs`, `resolveReviewerRole`, `fanoutReviewerPairingError`. Pull-refusal codes, the 30 KB ceiling and the keyed emit plan stay.
- Content inlining, filtered-diff and scoped-variant paragraphs: merged and shortened; dropped the hunk-collapse paragraph and the per-mode bullets (kept as one sentence about the recorded mode), and the excluded-path listing detail. Owners: `collapsePureSubstitutionRuns`, `filterDiffForInline`, `renderScopedBriefingVariant`. The required `diff` read, `raw-diff` widening read, config-source exclusion guard and variant retention MUSTs stay. The `dispatch_identity_mismatch` meaning ("execution or role disagrees") and the `.yaml`/`.yml`/`.json` extension clause for `packages/core/src/config/extension-defaults` stay.
- Records-floor: shortened. The plan-is-authority and fail-closed rules stay. `GATE-EXEC-FANOUT-SEQUENTIAL-FALLBACK`: dropped the repo-config parenthetical. Re-run rule: replaced by a pointer to `GATE-EXEC-ANGLE-CARRY-FORWARD` (duplicate of Phase 5).
- `GATE-EXEC-DISPATCH-RETRY-BACKOFF`: dropped the "encoded, testable policy" sentence and three rationale clauses ("rather than keep retrying at full concurrency", "instead of retrying into the same wall", and "a transient failure's" before "cap window"). `planDispatchRetry`, the schedule, the ~3-attempt halving and the immediate hard 4xx escalation stay, and the halving, wave recompute and foreground one-at-a-time fallback now live in this rule body (moved from the 429 paragraph); `STICKY-PROVIDER-PIN` still defines the cap window.
- `GATE-EXEC-CACHE-TELEMETRY`, `GATE-EXEC-EXECUTION-RECORD`: dropped the "Section D honesty invariant" restatements, the pre-slice-4 example and the live-producer pointer. The fail-closed conditions and the optional-telemetry carve-out stay.
- Sentinel lifecycle: shortened. The same-head retry and `GATE-EXEC-ROUND-RETIREMENT` rules are unchanged in substance.
- Phase 3 fan-in: shortened the CLI, `--carried-angles`, coverage-table, withheld-round and ledger paragraphs. Dropped "no improvised `--jq` extraction" asides. The pair-required fail-closed rule, exit codes and render-budget table stay.
- Classification bullet: moved the question, reject-close and nit detail to `GATE-EXEC-THREAD-DISPOSITION` (the owner). The calibration rule and the `Examined on merits:` MUST stay here.
- Post-before-fix: shortened the opt-in comment paragraph and the slot explanation. `GATE-EXEC-POST-BEFORE-FIX` MUSTs stay.
- Phase 3.5: shortened disposition memory (dropped "each ledger is checked on its own"; "checked in both prefix directions" and the carried-reviewer aside stay), the AC1 paragraph (the four writer-plus-flag pairs stay verbatim), the judge-not-fresh rationale and the merge-seam purpose sentence.
- Phase 4 `GATE-EXEC-BLOCKING-ONLY-FIX`: dropped the restated low, question and nit semantics and the duplicated gate-close detail (owner: `GATE-EXEC-THREAD-DISPOSITION`). The window rule, the two-layer rule and ADR 0089 composition stay.
- `GATE-EXEC-THREAD-DISPOSITION`: restructured into per-severity bullets and removed the repeated low-triage, judge-`act` and nit sentences (the filing bar now lives only in the per-severity bullets; later paragraphs reference them). The round-1 low-defer allowance now appears once, with the judge-acted-low exception in the same sentence.
- `GATE-EXEC-DEFERRAL-RECORD`: dropped the restated stamp rules for nits, questions and unstamped lows (owner: `GATE-EXEC-THREAD-DISPOSITION`). The three record places, comment-target rule, never-creates-an-issue rule, marker format and idempotency stay.
- `GATE-EXEC-FINDING-THREADS`: dropped the aggregate-line and per-angle-breakdown detail (owner: `GATE-COMMENT-SINGLE-SURFACE` and `GATE-COMMENT-INLINE-LAYOUT` in `gate-review-comment-contract.md`, cited by ID). The two-track split, one-carrier rule and marker stay. Close paragraph: shortened the known-findings snapshot restatement (owners: Phase 1, Sentinel lifecycle and the Copilot follow-up fan-out procedure).
- `GATE-EXEC-FIXER-DISPOSITION-BOUNDARY`: shortened the helper-behavior prose. The ordered boundary, containment rule and forbidden-action rule stay.
- Carry-forward: shortened the Phase 5 retry bullet, the eligibility paragraph, `GATE-EXEC-CARRY-FORWARD-PLAN-REQUIRED`, the delta basis, the same-rebuild disposition-memory paragraph, the config-source and rename explanations and the provenance paragraph. Dropped the `GIT_DIR`/`GIT_WORK_TREE` scrub note (owner: `scripts/lib/git-delta.mjs`) and the parenthetical "honest attribution" aside. The fail-closed defaults, the CLI refusal list and the review-surface mapping stay.
- Copilot round-cap interplay: shortened the strict-mode seam. The `suppressed_post_convergence` results, `converged_once` grant and the fail-closed decision stay. Owners: `COPILOT-FOLLOWUP-ROUND-CAP`, `COPILOT-STATE-CARRIED-CONVERGENCE`.
- Execution-mode paragraph: dropped the epic #867 sentence. Light-mode, proportionality and diff-class tier sections: shortened wording (dropped one-clause rationales, the "a tier is needed because `dynamic.subtractive` keeps per-category width" rationale and the repeated degenerate-pool fallback; the light-mode "exclusion applies only to the cap" scope statement stays); every floor, the precedence order and the merge-time re-verify stay. ADR paths shortened to ADR numbers.
- Fan-out provenance and angle coverage: shortened the one-reviewer-per-unit, `distinctReviewers` floor, caveat and CI paragraphs; dropped the `#1601` repeat and the "may additionally be pool-configured" aside. The pairing check, grouped exception, `gates.requireFanoutProvenance` floor and fan-in-synthetic-angle rule stay.
- Fail-closed fan-out-unavailable section: dropped the Pi-bridge driving-command sentence. The quoted `FANOUT_UNAVAILABLE_MESSAGE` string and the routing to the conductor stay.

`agents/gate-coordinator.agent.md`: dropped the typed-result field list (owner: `GATE-EXEC-GATE-COORDINATOR`, cited). The join line keeps both rule citations. Dispatch relay, boundary and file-ops citation stay.

`agents/review.agent.md`: shortened the work-order description, the required-reads bullet, the build-once citation bullet, the bounded-unit bullet, the grouped-dispatch paragraph, the severity and `contextWidened` clauses of the findings-shape text, the `defectKey` paragraph (the location condition "on one file and line, or one file with no line" and "findings without a key merge only on identical summaries" stay), the full-PR blocked-angle clause and the Tool strategy section (dropped the `Grep`/`Glob` allowlist sentence, the `tools:` rationale and the "reads the diff, the plan, and the source" clause; the `tools:` frontmatter stays) and the "(ADR 0115)" aside. The adversarial defect-class parenthetical (edge cases, input validation, numeric coercion, null/undefined, boundary conditions, caller/callee contracts, dedup/identity bugs) stays, because `COPILOT-FOLLOWUP-ADVERSARIAL-BRIEFING` owns the behavior but the work order does not carry the class list. Shortened the `question` clause to "An unanswered `question` blocks gate-close like a defect" and dropped "on the severity axis" from the nit clause; the nit treatment stays. Shortened the "`42` is a placeholder value, not literal example syntax" clause to "`42` is a placeholder, not syntax to copy"; the obligation stays. Every other reviewer rule the work order does not deliver stays.

### v1.0.6 slice 1 test changes

Each replaced pin becomes a structural claim: a list of literal tokens (rule IDs, flags, fields, RFC-2119 modalities) that must co-occur in one sentence of a block located by rule marker or literal. `assertClaims` also proves, on the real block, that a reworded copy passes (positive case: a filler clause inserted after each non-final token of the sentence that carries a claim, and the sentence order reversed) and that removing a claim's last token fails exactly that claim (negative case). Exact assertions for rule IDs, markers, flags, script names, frontmatter, slugs, verbatim payloads and the `doesNotMatch` guards stay.

- `drain-learned-runner-rules.test.mjs` (28): `GATE-EXEC-BASE-REFRESH` claims (ancestor check, `git merge --no-edit`, MUST push, regate rule ID); clean-definition check now locates chunks by their literals (it replaces four named opening-phrase anchors); `GATE-EXEC-VALIDATION-RESOLUTION` claims (eleven, replacing whole-sentence matches); dispatch guidance located by the verbatim spec pointer and its bullet list, with role bullets found by rule ID.
- `gate-reviewer-work-order-contract.test.mjs` (17): reference-seeding, read-in-full and no-clip claims, first-wave release claims, delivery-row claims, review-agent required-read claims, `.adjacentCode` optional claim.
- `gate-deferral-comment-target-contract.test.mjs` (16): `GATE-EXEC-DEFERRAL-RECORD` and `GATE-EXEC-THREAD-DISPOSITION` claims; the judge-pass paragraph is located by its `judge-pass` and `commentDeferredFindings` literals; the judge `defer` bullet claims.
- `gate-coordinator-contract.test.mjs` (14): scope, light-mode, typed-result field, reserved-writes, typed-observation and fail-closed claims; gate-coordinator agent claims (relay, rule citation, boundary).
- `gate-judge-merit-disposition-contract.test.mjs` (10): Phase 3.5 merit claims, calibration claims in the contract and the review agent, and a per-sentence check that every round-1 low-defer allowance carries the judge-acted-low exception (replaces the "three restatements" count).
- `gate-fanout-dispatch-key-contract.test.mjs` (5): the dispatch-key requirement is extracted by marker; variants are built from its protected tokens (no exact contract text, no line-break dependence).
- `self-hosting-gate-rules.test.mjs` (4): `GATE-SELF-HOST-EXPAND-CONTRACT` claims.
- `review-doc-contracts.test.mjs` (3): review-agent gate phrasing, `defaultContext: fresh` frontmatter and the limitation claim.
- `acceptance-criteria-verification-doc.test.mjs` (2): the exit table is parsed into cells and the routing is asserted on the result cell.
- `gate-reviewer-style-contract.test.mjs` (1): the `defectKey` optionality claim.

No script, hook, schema or config changed. Because no producer and consumer pair crosses checkouts, the slice needs no expand-contract split (`GATE-SELF-HOST-EXPAND-CONTRACT`).

## Run 2026-09-27 (issue 2454)

Start revision: `6202c2ed70b5cd438051a90bee9aae89e56326f3` (origin/main). Inventory: 80 tracked files under `skills/` (`git ls-files skills`), including 70 Markdown files and ten code/registry files.

Disposition vocabulary: `pending` (not yet worked; the row names its phase), `in progress` (partly worked in an earlier phase), `changed`, `unchanged`, `generated`, `non-prose`, `blocked` (the whole file is reserved by another unit; the row names the owner). A partly reserved file stays in scope. Its row names each reserved passage and the owning issue. This run does not condense, move or reword a reserved passage.

Phases:

1. Inventory, baseline measurements and the folded items. Folded item A updates `OPS-DRAFT-FIRST-PR` in `skills/docs/copilot-loop-operations.md`. Folded item B removes the stale `--local-validation-head-sha` flag from `scripts/README.md`.
2. Routed entrypoints (`skills/*/SKILL.md`) and their directly coupled references and templates: `skills/dev-loop/templates/*` and the comments and help of `skills/dev-loop/scripts/*`. Work starts with the files that changed most since baseline `894a5a59`.
3. Remaining shared docs under `skills/docs/`, completion of inventory coverage, the cumulative cross-file contradiction review and cross-harness validation.

The churn figures in the table count added and removed lines from `894a5a59` to the start revision (`git diff --numstat`).

### Phase 1 status

Folded item A is applied. `OPS-DRAFT-FIRST-PR` now names two sanctioned draft exits: `ready-for-review.mjs` for a normal ready flip, and `restore-ready.mjs` only for a transient draft that `convert-to-draft.mjs` made while CI is blocking. `restoreReady()` in `scripts/github/restore-ready.mjs` calls `readyForReview()` with the internal `skipCiPrecondition` seam, so both exits keep the clean current-head `draft_gate` evidence guard. `assertDraftBoundary` in `test/contracts/public-facade-doc-contracts.test.mjs` requires `restore-ready.mjs`, and a negative test strips it and expects the check to throw. `OPS-NO-INLINE-INTERPRETER` in the same file is unchanged.

Folded item B is applied. `scripts/README.md` no longer lists the `--local-validation-head-sha` flag bullet. The "Prefer the normal paths first" sentence names only green current-head CI and the `gates.draft.requireCi` draft-gate policy knob.

No other `skills/` source changed in phase 1.

### Required-read bundles

Each bundle is a fixed file list for a realistic route. Measurements count complete files, including frontmatter and code examples. Files outside `skills/` (for example `AGENTS.md`) and live issue, PR and source reads are excluded, because this issue does not condense them.

| Bundle | Route assumption | Files |
| --- | --- | --- |
| A. Startup | `loop startup --issue <n>` resolves strategy `local_implementation`. Its `requiredReads` come from `STRATEGY_REQUIRED_READS.local_implementation` in `scripts/loop/resolve-dev-loop-startup.mjs`. | `skills/docs/public-dev-loop-contract.md`, `skills/local-implementation/SKILL.md` |
| B. Copilot follow-up | Startup resolves strategy `copilot_pr_followup` (`requiredReads`: public contract, retrospective contract, follow-up skill, operations). The follow-up skill's "Required startup reads" section adds the entrypoint briefing `skills/docs/entrypoint-strategies.md`. The retrospective contract is counted because async state and resume apply on this route. | `skills/copilot-pr-followup/SKILL.md`, `skills/docs/entrypoint-strategies.md`, `skills/docs/public-dev-loop-contract.md`, `skills/docs/retrospective-checkpoint-contract.md`, `skills/docs/copilot-loop-operations.md` |
| C. Gate coordinator | One `draft_gate` `fanout_fanin` round in a fresh-context gate coordinator (`GATE-EXEC-GATE-COORDINATOR`). The coordinator reads the gate owner in full, the comment contract that owns the required verdict evidence, and `anti-patterns.md` for the rule IDs cited at point of use (`END-TURN-AND-AWAIT-WAKE`, `SILENT-STDERR-PROBE`). The dispatching follow-up skill is loaded by the parent and is not counted. `acceptance-criteria-verification.md` applies only to `pre_approval_gate` and is not counted. | `skills/docs/gate-review-sub-loop-contract.md`, `skills/docs/gate-review-comment-contract.md`, `skills/docs/anti-patterns.md` |

### Baseline measurements

Method: `wc -c` (bytes) and `wc -w` (words) at the start revision, before any phase 1 edit. The raw command output is kept outside the repository with the run's scratch artifacts.

| Surface | Files | Bytes | Words |
| --- | --- | --- | --- |
| Total canonical `skills/` Markdown prose (`git ls-files 'skills/**/*.md'`) | 70 | 1,105,439 | 144,970 |
| Bundle A. Startup | 2 | 94,393 | 12,156 |
| Bundle B. Copilot follow-up | 5 | 178,374 | 22,288 |
| Bundle C. Gate coordinator | 3 | 251,582 | 33,069 |
| Reference: all tracked `skills/` files, including code and registry | 80 | 1,203,872 | 154,175 |

Per-file baseline: `public-dev-loop-contract.md` 43,380 / 5,607; `local-implementation/SKILL.md` 51,013 / 6,549; `copilot-pr-followup/SKILL.md` 82,373 / 10,200; `entrypoint-strategies.md` 5,130 / 515; `retrospective-checkpoint-contract.md` 27,388 / 3,432; `copilot-loop-operations.md` 20,103 / 2,534; `gate-review-sub-loop-contract.md` 208,581 / 27,458; `gate-review-comment-contract.md` 33,421 / 4,415; `anti-patterns.md` 9,580 / 1,196 (bytes / words).

### Inventory

Totals: 0 `pending`, 0 `in progress`, 50 `changed`, 18 `unchanged`, eight `non-prose`, four `blocked`; 80 files.

| File | Phase | Disposition | Rationale |
| --- | --- | --- | --- |
| `skills/copilot-pr-followup/SKILL.md` | 2 | changed | Removed restatements owned by `COPILOT-FOLLOWUP-REQUEST-BRANCHING`, the gate comment contract and merge preconditions, plus helper internals that change no agent decision. Reserved passages of issues 2438 and 2442 are byte-identical. |
| `skills/dev-loop/SKILL.md` | 2 | blocked | Owner: parallel unit PR 2480 (issue 2456) edits this file. It also holds the bounded Copilot/CI watch rule (issue 2438) and the "Blocking join for a nested single-child step" paragraph (issue 2442). |
| `skills/dev-loop/scripts/dev-mode-context.mjs` | 1 | non-prose | Context extraction code with no comments; behavior, payload keys and diagnostics only. |
| `skills/dev-loop/scripts/dev-mode-context.test.mjs` | 1 | non-prose | Test fixtures and assertions with no comments. |
| `skills/dev-loop/scripts/init-phase.mjs` | 2 | changed | Comments only. The two inline blocks that restated `ARTIFACT-TRACKER-FIRST-NO-DUP` now cite the header comment. No code change. |
| `skills/dev-loop/scripts/log-bash-exit-1.mjs` | 1 | non-prose | Re-export shim with no comments. |
| `skills/dev-loop/scripts/phase-files.mjs` | 1 | non-prose | Re-export shim with no comments. |
| `skills/dev-loop/scripts/post-gate-verdict-fallback.mjs` | 2 | unchanged | The comments document the security invariants of hand-copied zero-dep guards (head SHA, id guard, marker encoding, continuation blockquoting) for maintainers. No route loads the file as instructions. The usage string is a single line. |
| `skills/dev-loop/scripts/post-gate-verdict-fallback.test.mjs` | 1 | non-prose | Test suite. Its comments explain security and compatibility cases and carry no agent instruction. |
| `skills/dev-loop/scripts/render-template.mjs` | 1 | non-prose | Template renderer code with no comments. |
| `skills/dev-loop/scripts/render-template.test.mjs` | 1 | non-prose | Test fixtures and assertions with no comments. |
| `skills/dev-loop/templates/bootstrap-agents.md` | 2 | unchanged | Consumer bootstrap scaffold. Its text is the rendered product and restates no skill rule. |
| `skills/dev-loop/templates/bootstrap-implementation-state.md` | 2 | unchanged | Consumer bootstrap scaffold. Its text is the rendered product and restates no skill rule. |
| `skills/dev-loop/templates/bootstrap-implementation-workflow.md` | 2 | unchanged | Consumer bootstrap scaffold. Its text is the rendered product and restates no skill rule. |
| `skills/dev-loop/templates/dev-mode-retrospective.md` | 2 | unchanged | Heading skeleton for a rendered artifact. No condensable prose. |
| `skills/dev-loop/templates/dev-mode-review.md` | 2 | unchanged | Heading skeleton for a rendered artifact. No condensable prose. |
| `skills/dev-loop/templates/dev-mode-skill-changes.md` | 2 | unchanged | Heading skeleton for a rendered artifact. No condensable prose. |
| `skills/dev-loop/templates/merged-phase-plan.md` | 2 | unchanged | Heading skeleton for a rendered artifact. No condensable prose. |
| `skills/dev-loop/templates/phase-doc.md` | 2 | unchanged | Heading skeleton for a rendered artifact. No condensable prose. |
| `skills/dev-loop/templates/phase-summary.md` | 2 | unchanged | Heading skeleton for a rendered artifact. No condensable prose. |
| `skills/dev-loop/templates/phase-variant.md` | 2 | unchanged | Heading skeleton for a rendered artifact. No condensable prose. |
| `skills/dev-loop/templates/pr-body.md` | 2 | changed | Removed two explanatory clauses. The required sections, `validate-pr-body-spec` boundary and `OPS-PR-VALIDATION-STABLE-EVIDENCE` stay. |
| `skills/dev-loop/templates/retrospective.md` | 2 | unchanged | Heading skeleton for a rendered artifact. No condensable prose. |
| `skills/dev-loop/templates/review.md` | 2 | blocked | Owner: issue 2442 reserves the whole file. |
| `skills/dev-loop/templates/slides-story-review.md` | 2 | unchanged | Model-facing prompt payload with a strict output schema. It holds no duplicated rule. |
| `skills/dev-loop/templates/ui-vision-review.md` | 2 | changed | Merged the per-lens artifact list that item 2 repeated and the repeated coverage paragraph. The JSON example, lens set, severity map and `checkedCriteria` rules stay. |
| `skills/docs/ab-contrast-deslop-step.md` | 3 | changed | Phase 3b. Dropped the #936 history sentence. The antipattern list, flow, rewrite rule and gate-angle scope stay. |
| `skills/docs/acceptance-criteria-verification.md` | 3 | changed | Phase 3b. Condensed the fork intro, the #1951 restatements and the completeness-block rationale; step 1 now reads through `view-pr.mjs` (see the contradiction register). Every step, command, verdict row and refusal stays. |
| `skills/docs/agent-stall-detection.md` | 3 | unchanged | Phase 3b. Already tight: the stall definition, config, detector API, probe flags and recovery procedure carry no restated owner. |
| `skills/docs/anti-patterns.md` | 3 | changed | Phase 3a. Dropped incident narration and the ready-path self-correction internals; `RAW-GH-PR-READY-BYPASS` now cites `OPS-DRAFT-FIRST-PR` for the restore-ready exit. Reserved passage `END-TURN-AND-AWAIT-WAKE` (issue 2442) is byte-identical. |
| `skills/docs/artifact-authority-contract.md` | 3 | changed | Phase 3a. Condensed the intro, the refinement-floor explanation, settings-layer prose and own-mode rationale. Every `ARTIFACT-*` rule, flag, finding code and anchor stays. |
| `skills/docs/conductor-routing-contract.md` | 3 | changed | Phase 3a. Merged the relationship, boundary and non-goal lists into one boundary list and the six scenario tables into one table. Inputs, priority table, transitions and fail-closed rules stay. |
| `skills/docs/confirmation-rules.md` | 3 | unchanged | Phase 3b. A 1 KB owner of `CONFIRM-CORE-EXPLICIT` with its confirmation list; nothing to cut. |
| `skills/docs/contract-style-guide.md` | 3 | unchanged | Phase 3b. A rule table of `STYLE-*` owners; every row is normative and owned here. |
| `skills/docs/copilot-ci-status-contract.md` | 3 | changed | Phase 3b. Dropped the exclusion rationale sentence and merged the two merged-current-head exception bullets. Every exclusion, precedence and `crediblyGreen` statement and the linked anchor stay. |
| `skills/docs/copilot-loop-operations.md` | 3 | changed | Phase 1 changed `OPS-DRAFT-FIRST-PR` (folded item A). Phase 3a replaced the carried-convergence and status-reporting restatements with owner citations and dropped the workflow sketch. Reserved passage `OPS-NO-INLINE-INTERPRETER` (issue 2442) and the Phase 1 `OPS-DRAFT-FIRST-PR` text are byte-identical. |
| `skills/docs/copilot-loop-state-graph.md` | 3 | changed | Phase 3a. Condensed the overview, request-status derivation, clean-convergence and `unavailable` explanations, and replaced the green re-request list with an owner citation plus the snapshot predicates. Carried-convergence and body-disposition rules keep their full text. |
| `skills/docs/cross-harness-regression-contract.md` | 3 | changed | Phase 3b. Shortened the two CI non-goal bullets. The seam list, coverage MUST, additive/no-op bar and suite inventory stay. |
| `skills/docs/decision-record-contract.md` | 3 | changed | Phase 3b. Split the tripwire paragraph into a trigger list and dropped its history and the duplicate tracker cross-reference. Every `ADR-*` rule row is byte-identical. |
| `skills/docs/docs-grill-step.md` | 3 | changed | Phase 3b. Dropped two rationale sentences about the core import boundary and testability. |
| `skills/docs/entrypoint-strategies.md` | 3 | changed | Phase 3b. Shortened the standalone tracker-tooling paragraph. Every strategy block and linked anchor stays. |
| `skills/docs/epic-tree-refinement-procedure.md` | 3 | changed | Phase 3b. Stated the AC/DoD matrix rule once in Definitions, removed the parallelism-model restatement and the relationship table, and fixed the Phase A step numbering. Every `EPIC-REFINEMENT-*` rule, command and phase step stays. |
| `skills/docs/gate-review-comment-contract.md` | 3 | changed | Phase 3a. Condensed the severity-floor, `review` parser, submit-mode, size-budget and verdict-enforcement prose. The "Review-angle ownership" section, including the reserved angle-resolution sentence (issue 2442), is byte-identical. |
| `skills/docs/gate-review-sub-loop-contract.md` | 3 | blocked | Owner: parallel unit issue 2416 edits this file. It also holds reserved passages of issue 2438 (`GATE-EXEC-GATE-COORDINATOR`, `GATE-EXEC-VALIDATION-ARTIFACT`, `GATE-EXEC-BLOCKING-ONLY-FIX`, `GATE-EXEC-NO-CWD-DEPENDENCE`, the Phase 3 verdict list, the Phase 5 clean-pass bullet, the escalation table) and issue 2442 (the reviewer wave paragraph, `GATE-EXEC-COLLECTABLE-DISPATCH`, the per-harness delivery table, `GATE-EXEC-FANOUT-SEQUENTIAL-FALLBACK`). |
| `skills/docs/issue-intake-procedure.md` | 3 | changed | Phase 3a. Removed the duplicate closed-issue bullet and mutation-pass sentence, pointed epic decomposition at the sub-issue tree flow, and routed the PR edit through `edit-pr.mjs`. Reserved passage: the follow-up-capture bullet (issue 2438) is byte-identical. |
| `skills/docs/local-planning.md` | 3 | changed | Phase 3b. The validator payload, size-estimate rules and plan↔PR link are stated once and cited from the flow and example. Every linked anchor, command and stage stays. |
| `skills/docs/main-agent-contract.md` | 3 | changed | Phase 3a. Merged the restated coordinator write boundary into the shared intro and dropped exemption history and dispatch rationale. Reserved passages (issue 2438) are byte-identical: the coordinator verify-delegation passage in the intro plus `COORDINATOR-VERIFY-BOUNDARY` (the table's `COORDINATOR-VERIFY-DELEGATION`; see the Phase 3 contradiction register), and `MAIN-AGENT-FILING-BLOCKER-ONLY`. |
| `skills/docs/merge-preconditions.md` | 3 | changed | Phase 3a. Condensed the gate-evidence server-side narrative, title-marker rationale, size-budget and wrapper restatements, and dropped the removed `--local-validation-head-sha` flag. Reserved passage: the post-merge duties (issue 2438), byte-identical. |
| `skills/docs/pr-lifecycle-contract.md` | 3 | changed | Phase 3a. Cited the merge-preconditions owner for title-marker constructions, condensed the changelog rule mechanics and removed history rows. Transition bullets and state vocabulary stay. |
| `skills/docs/pre-pr-review-contract.md` | 3 | changed | Phase 3b. Removed "Why this phase exists" and rationale sentences inside the rules. Every `PRE-PR-*` rule keeps its MUST text. The rules of the removed delta checker are gone (issue 2937). |
| `skills/docs/projects-queue-contract.md` | 3 | changed | Phase 3a. Merged duplicated Setup, Usage and configuration restatements into their owning sections and dropped GraphQL query bodies the helper scripts own. Every `QUEUE-*` rule, command, flag, reason literal and linked anchor stays. |
| `skills/docs/public-dev-loop-contract.md` | 3 | changed | Phase 3a. Loaded on every startup route. Dropped the mermaid diagram, slice non-goals, example mappings and ownership-race narration, and merged the convergence posture restatement. Every `FACADE-*` rule, gate row, routing step and transition bullet stays. |
| `skills/docs/release-runbook.md` | 3 | changed | Phase 3b. Dropped the v1.0.0 incident narration, the npm-vs-Bun rationale and repeated changelog mechanics. Every command, staging rule, approval refusal and failure-mode recovery stays. |
| `skills/docs/required-rules.json` | 1 | non-prose | Rule registry: IDs, enforcement values and enforcement notes that validators read. Schema and literals are exact data, not condensable prose. |
| `skills/docs/retrospective-checkpoint-contract.md` | 3 | changed | Phase 3a. Removed self-review rationale, verifier matching internals, the lifecycle-reconciliation history and repo-root rationale; routed the merge-commit read through `view-pr.mjs`. Every `RETRO-*` rule, state row and CLI flag stays. |
| `skills/docs/reviewer-loop-state-graph.md` | 3 | changed | Phase 3b. Condensed the overview, reviewer-scope and guarantees prose, and corrected the stale default-angle list in `REVIEWER-STATE-GATE-ANGLE-MAPPING` (see the contradiction register). States, transitions and both rules keep their MUST text. |
| `skills/docs/slides-story-review-loop.md` | 3 | changed | Phase 3b. Merged the entrypoint bullets and dropped the repeated sibling-loop bullet. Inputs, lens, outputs and fail-closed list stay. |
| `skills/docs/spec-authority-contract.md` | 3 | changed | Phase 3b. Condensed the #2016 digest-boundary, enforcement, invalidation and parity prose; the composition paragraph cites its owners by rule ID. Every `SPEC-AUTHORITY-*` rule and CLI flag stays. |
| `skills/docs/spike-mode-contract.md` | 3 | changed | Phase 3b. Dropped the shipping history, the "Why" column, a docs-only non-goal and repeated exit narration. Every `SPIKE-*` rule, command and worked-example payload stays. |
| `skills/docs/stop-conditions.md` | 3 | changed | Phase 3b review fix. Term and `STOP-*` rule tables only; every row is owned here. `STOP-WAIT-001` now cites the per-harness wait rule in `wait-watch-procedure.md`; see the Phase 3 contradiction register. |
| `skills/docs/structural-quality.md` | 3 | changed | Phase 3b. Merged the duplicated "apply during implementation" lead-ins and shortened the rule-ID comment rationale. |
| `skills/docs/sub-issue-tree-contract.md` | 3 | changed | Phase 3b. Step 7 cites the lean-body section and the verify and compatibility prose is merged. Reserved passage: the follow-up row (issue 2438) and the adjacent conservatism clause are byte-identical. |
| `skills/docs/tracker-first-loop-state.md` | 3 | changed | Phase 3b. Removed the event-trigger table, the text lifecycle diagram and the scope-boundary table that restated §1, §3.2, §4.1 and §5.2. Every `TRACKER-*` rule, state and the linked §3.1 anchor stay. |
| `skills/docs/tracker-seam-contract.md` | 3 | changed | Phase 3b. Dropped rationale from the config bullets, scope and non-goals. Every interface method, config key and registration step stays. |
| `skills/docs/ui-artifact-contract.md` | 3 | changed | Phase 3b. Merged the path list and the three best-effort artifact paragraphs, and corrected the report dedup claim (see the contradiction register). The state.json field list, severity map, failure policy and linked anchor stay. |
| `skills/docs/ui-designer-review-loop.md` | 3 | changed | Phase 3b. The axe mapping cites the artifact contract, the route plumbing and lens-seam list are merged, and the dedup claim is corrected. Outcomes, coverage gate, fail-closed list and the linked lens anchor stay. |
| `skills/docs/ui-e2e-scoping-step.md` | 3 | changed | Phase 3b. Dropped rationale sentences from the trigger, CI jobs and verification sections. Every glob, registry, gate outcome and job name stays. |
| `skills/docs/ui-review-recipe-contract.md` | 3 | changed | Phase 3b. Condensed the intro, prerequisites, teardown, viewport and hosting prose. The config-key block and every key, default and fail-closed stop stay. |
| `skills/docs/ui-smoke-harness.md` | 3 | changed | Phase 3b. Removed restatements of the scoping owner and the artifact slug owner and merged the config paragraphs. |
| `skills/docs/ui-validation-contract.md` | 3 | changed | Phase 3b. The glob list is replaced by a citation of the scoping owner; history is shortened. The shared assertions and worked example stay. |
| `skills/docs/validation-policy.md` | 3 | unchanged | Phase 3b. Three `VALIDATE-*` rules and the gate table; each sentence carries an obligation. |
| `skills/docs/wait-watch-procedure.md` | 3 | changed | Phase 3b. Dropped two rationale sentences. The route deliberately restates watch and timeout policy so it need not load the follow-up skill; the dispatch clause pinned by `ASYNC_DISPATCH_CLAUSE` stays verbatim. |
| `skills/docs/workflow-handoff-contract.md` | 3 | changed | Phase 3b. Merged the duplicate `sanctionedCommands` shape into the envelope schema, stated the terminal stop-rule exception once and shortened the #1462 history. |
| `skills/docs/worktree-guidance.md` | 3 | changed | Phase 3a. Condensed the create/provision, branch-resolution, guard and wrong-checkout prose and the duplicate cleanup block. Reserved passage: the `WORKTREE-COMMIT-MSG-GUARD` section (issue 2438), byte-identical. |
| `skills/final-approval/SKILL.md` | 2 | unchanged | Already a thin redirect to the follow-up skill's "Human approval checkpoint" section, which still exists under Step 7. |
| `skills/local-implementation/SKILL.md` | 2 | changed | Merged the duplicated lightweight, handoff-path, commit-authorization and fan-out restatements into their in-file owners. Dropped rationale that changes no agent decision. |
| `skills/loop-grill/SKILL.md` | 2 | changed | Dropped detector-internals rationale and the Output-format restatement of Step 4 posting rules. |
| `skills/pi-session-audit/SKILL.md` | 2 | changed | Removed the motivation section and parser internals that change no reading of the output. |
| `skills/review/SKILL.md` | 2 | blocked | Owner: parallel unit issue 2416 edits this file. |
| `skills/ui-review/SKILL.md` | 2 | changed | Removed stage implementation detail that the stage scripts own. Commands, flags, config keys, fail-closed stops, trust boundary and authorization rules stay. |

### Phase 2 status

Phase 2 worked every phase 2 row that was `pending`: eight changed, 14 unchanged. The four `blocked` rows stay blocked. Phase 3 rows under `skills/docs/` stay `pending`; phase 2 claims no whole-tree completion. Every `<!-- rule: ... -->` marker, MUST/MUST NOT/SHOULD/MAY count, CLI flag and link anchor in the changed files is retained. A backticked-token comparison against the start revision found only internal names and explanatory literals removed; each is listed in the trace below. The phase 2 gain is modest, about 1% of total canonical prose. Deeper condensation of the `copilot-pr-followup` restatements, such as the Required-PR-comment bullets and the `COPILOT-FOLLOWUP-ROUND-CAP` sub-bullets, is carried to phase 3.

### Phase 2 obligation trace

`skills/copilot-pr-followup/SKILL.md`:

- Claude inline-loop note: reworded into short sentences. The fixer-delegation exception stays (Step 6).
- Stale-CLI source selection: dropped the version-comparison internals and the `#1661` non-goal note. The fail-soft to the installed layout and the "tooling source, not gate behavior" statement stay.
- Step 6 re-request paragraph: dropped the consequence sentence about an unrequested watch. The MUST and `COPILOT-FOLLOWUP-REQUEST-BRANCHING` citation stay.
- Step 6 practical rules: dropped the `watch-ci` flags, the provider list and the `gh run watch <run-id>` fallback. Owner: `COPILOT-FOLLOWUP-WAIT-TOOLS` in the same file, which keeps every literal.
- Key rules: merged the two shell-polling bullets into one bullet. Both prohibitions stay.
- Step 7 item 3 question severity: dropped the "unresolved feedback" restatement. The never-deferred rule, the three outcomes and the gate-close block stay.
- Step 7 item 11: replaced the restatement of `GATE-EXEC-FIXER-DISPOSITION-BOUNDARY` with a point-of-use citation plus the operative step (run `verify-fixer-disposition.mjs` to complete the tackled set; an incomplete set warns and blocks no request or gate action, ADR 0155). Owner: `GATE-EXEC-FIXER-DISPOSITION-BOUNDARY` in `skills/docs/gate-review-sub-loop-contract.md`.
- Step 7 item 12 converged-once bullet: dropped the carry description. Owners: `COPILOT-FOLLOWUP-REQUEST-BRANCHING` (`suppressed_post_convergence`) and `COPILOT-STATE-CARRIED-CONVERGENCE`.
- Step 7 item 12 request-result bullets: merged four bullets into one citation of `COPILOT-FOLLOWUP-REQUEST-BRANCHING`. The `unavailable` passive-waiting exception, the reference to the immediate `detect-copilot-loop-state.mjs` re-baseline and the `watch-cycle`/`watch-ci` routing stay in the merged bullet. The unexpected-failure stop is owned by the branching rule.
- Gate comment command: dropped the sentence that the helper handles inline versus body-filed findings. Owner: `upsert-checkpoint-verdict.mjs` and [Gate Review Comment Contract](../skills/docs/gate-review-comment-contract.md).
- Size-budget shell comment: shortened. Exit 0/1 write JSON, exit 2 aborts, and the `set -e` capture rule stay.
- Draft and pre-approval gate contracts: dropped "summarizes the procedural integration only" and "This skill does not restate" sentences. The owner links and rule IDs stay. Board sync: dropped the exit-code and auth detail. Owner: `ready-for-review.mjs`; the best-effort, NON-FATAL and never-blocks statements stay.
- Human approval checkpoint: merged two paragraphs. The authoritative verify, the thread cross-check, both stops, the sanctioned `merge-pr.mjs` command and the raw `gh pr merge` prohibition stay.
- Mechanical pre-merge check: dropped the duplicate `merge-pr.mjs` code block (same command in the checkpoint above). `RAW-GH-PR-MERGE-BYPASS` and the violation stop stay.
- Stale lock takeover: dropped the lead-in sentence. The takeover trigger and command stay.
- Post-merge board sync: dropped the exit-code table. Owners: `scripts/projects/sync-item-status.mjs` and `scripts/projects/archive-done-items.mjs`. Both `|| true` guards and the never-blocks rule stay. `queue reconcile` sentence: dropped the consequence clause.
- Reserved passages (`COPILOT-FOLLOWUP-REQUEST-BRANCHING`, Phase 5 retry and fixer triage step, `run-gate-validation.mjs` step, both "Review angles" bullets) are byte-identical.

`skills/local-implementation/SKILL.md`:

- Lightweight session bullet: removed the "NOT a durable committed artifact" restatement. The bullet sits under the non-durable list, which carries the classification. The `pr_body` literals and no-phase-doc rule stay. Enforcement: `assertLightweightIsNonDurable` in `test/contracts/planning-doc-contracts.test.mjs`.
- Lightweight exception in the bootstrap section: cites the tracker-backed section for the `pr_body` literals. The skip, no-commit and `tmp/phases/` rules stay.
- Bootstrap authority paragraph: replaced the restated authority layers with a citation of [Deterministic logging structure](../skills/local-implementation/SKILL.md#deterministic-logging-structure). The no-duplicate-phase-doc rule stays.
- Refinement: dropped the contamination rationale and the briefing sentence. The `refiner` role and parallel fresh-context rule stay.
- Workflow handoff: merged three paragraphs into one. Owner: [Workflow Handoff Contract](../skills/docs/workflow-handoff-contract.md). The by-path rule, envelope read-first and PR Lifecycle ownership stay.
- Implementation loop doc-guard bullet: dropped the `test:assets` rationale. The command and scope stay.
- Commit-immediately bullet and step 11: replaced the restated subagent commit authorization with a citation of [Commit policy](../skills/local-implementation/SKILL.md#commit-policy).
- Review guidance: replaced the fan-out restatement with `LOCAL-DEV-SELF-CHECK-NO-FANOUT`. Tracker handoff path: cites `LOCAL-TRACKER-NO-DIRECT-MERGE`.
- Merge-commit integration: dropped the squash-merge explanation. The preference and force-push limit stay.
- Commit policy: merged the `awaiting-finalization` bullet with step 14. The authorization set is commit, PR-creation or merge.

`skills/loop-grill/SKILL.md`:

- Step 1 items 1 and 2: dropped the `--jq` mechanics and envelope literals. The raw-body and bare-array input requirements and the fail-closed statement stay. The `detect_gaps`/`provenance_missing` consequence stays in Step 4.
- Step 4 no-embed paragraph: dropped the "no embed, not sections only" aside.
- Output format item 2: dropped the restated first-line consequence and `source:`/`bypass:` ordering. Owner: Step 4 `GRILL-SUBLOOP-RATIONALE-COMMENT`, which keeps both.
- `--auto` capture bullet: dropped the harness-internals clause. The command, fallback, runtime origin confinement and the final-screen-only persistence rule stay. Intermediate captures that can hold credential state after a `fill` are pruned as the walk advances.

`skills/ui-review/SKILL.md`:

- Provision stage: dropped the reused helper names (`ensure-worktree`, `provision-worktree`). Owner: `packages/core/src/loop/ui-review-provision.mjs`. The primary-checkout refusal and every fail-closed stop stay.
- Drive stage: dropped the listener names (`response`, `requestfailed`, `pageerror`) and the buffer slicing mechanics. Owner: `packages/core/src/loop/ui-review-drive.mjs`. The recorded failure classes, the 3xx exclusion and the fail-closed step error stay. Dropped the "final report dedups per-state attribution" clause. No stage script implements that dedup; `ui-review-report` posts only diagnosed findings. The statement stays in [UI Artifact Contract](../skills/docs/ui-artifact-contract.md) and is a phase 3 review item.
- Diagnose stage: dropped the stack-frame language list. Owner: `packages/core/src/loop/ui-review-diagnose.mjs`. The skip list, deterministic finding sort order (`rankFindings`), ADDED-lines rule and never-drop rule stay.
- Remaining stages: removed implementation detail that the stage scripts own. Every command, flag, config key, trust-boundary statement and authorization rule stays.

`skills/pi-session-audit/SKILL.md`:

- Removed "Motivation & Context". The thresholds stay in the anti-pattern section (>100 turns, growth > 15x-30x).
- Dedup and role-default paragraphs: dropped parser internals, including the `.output` collection predicate (collect a background-task `.output` file only when its first non-empty line is a JSON object with a string `type` or an object `message`). Owner: `scripts/lib/audit-pi-session.mjs`. The single-turn counting, replay rule, prompt-size definitions and role defaults stay. Owner of the mechanics: the audit script and its tests.
- Per-agent Turns column: cites the Total Turns definition. Dropped the "Uncached Input vs Cached Read" explanation.

Templates and scripts:

- `skills/dev-loop/templates/pr-body.md`: dropped two rationale clauses. Owner of conformance: `validate-pr-body-spec`.
- `skills/dev-loop/templates/ui-vision-review.md`: item 2 cites the per-lens artifact list above it. Merged the coverage paragraphs. The `checkedCriteria` shape, fail-closed marks, all-clean payload and `continue_ui_fix_loop` stay. Dropped the "report dedups" aside. Owner: `convergeUiReviewRouteFindings`.
- `skills/dev-loop/scripts/init-phase.mjs`: two inline comments cite the header comment for `ARTIFACT-TRACKER-FIRST-NO-DUP`. No code change.

### Phase 2 measurements

Method: `wc -c` and `wc -w` after the phase 2 commits and the phase 2 review fixes, compared with the start revision.

| Surface | Baseline bytes / words | Phase 2 bytes / words |
| --- | --- | --- |
| `skills/copilot-pr-followup/SKILL.md` | 82,373 / 10,200 | 79,413 / 9,744 |
| `skills/local-implementation/SKILL.md` | 51,013 / 6,549 | 48,729 / 6,198 |
| `skills/loop-grill/SKILL.md` | 25,228 / 3,595 | 23,992 / 3,414 |
| `skills/ui-review/SKILL.md` | 13,946 / 1,980 | 10,469 / 1,442 |
| `skills/pi-session-audit/SKILL.md` | 10,236 / 1,371 | 8,435 / 1,114 |
| `skills/dev-loop/templates/pr-body.md` | 2,071 / 311 | 1,955 / 294 |
| `skills/dev-loop/templates/ui-vision-review.md` | 7,195 / 917 | 6,709 / 850 |
| `skills/dev-loop/scripts/init-phase.mjs` | 3,697 / 340 | 3,390 / 301 |
| Total canonical `skills/` Markdown prose (70 files) | 1,105,439 / 144,970 | 1,093,282 / 143,131 |
| Bundle A. Startup | 94,393 / 12,156 | 92,109 / 11,805 |
| Bundle B. Copilot follow-up | 178,374 / 22,288 | 175,617 / 21,860 |
| Bundle C. Gate coordinator | 251,582 / 33,069 | 251,582 / 33,069 |

Bundle B includes the phase 1 folded item A (`copilot-loop-operations.md`, 20,103 / 2,534 to 20,306 / 2,562). Bundle C holds only `skills/docs/` files and changes in phase 3.

### Phase 2 contradiction list

| Files | Conflict | Owner | Resolution |
| --- | --- | --- | --- |
| `skills/copilot-pr-followup/SKILL.md` (`COPILOT-FOLLOWUP-REQUEST-BRANCHING` versus Step 7 item 12) | The branching rule says `unavailable`: report and stop. Item 12 keeps the exception "unless the user explicitly wants passive waiting anyway". | Issue 2438 (reserved passage) | Left for issue 2438. Phase 2 kept the item 12 exception verbatim and did not edit the reserved rule. Slice E of issue 3902 removed that bullet from the skill, so the exception is gone from item 12. |
| `skills/copilot-pr-followup/SKILL.md` (`COPILOT-FOLLOWUP-REQUEST-BRANCHING` versus `COPILOT-FOLLOWUP-WAIT-TOOLS`) | The `requested` branch names only `dev-loops loop watch-cycle` or `gh run watch` for a wait. `COPILOT-FOLLOWUP-WAIT-TOOLS` and item 12 also route `waiting_for_ci` to `dev-loops loop watch-ci`. | Issue 2438 (reserved passage) | Left for issue 2438. Slice E of issue 3902 removed that bullet from the skill, so item 12 no longer names `dev-loops loop watch-ci`. |

### Phase 3 status

Phase 3 runs in two parts. Phase 3a worked the 14 highest-load shared docs under `skills/docs/`: `public-dev-loop-contract.md`, `merge-preconditions.md`, `projects-queue-contract.md`, `gate-review-comment-contract.md`, `retrospective-checkpoint-contract.md`, `copilot-loop-state-graph.md`, `artifact-authority-contract.md`, `worktree-guidance.md`, `copilot-loop-operations.md`, `issue-intake-procedure.md`, `main-agent-contract.md`, `conductor-routing-contract.md`, `pr-lifecycle-contract.md` and `anti-patterns.md`. All 14 rows are `changed`. Phase 3b works the remaining 32 `pending` rows; phase 3a claims no whole-tree completion.

Every `<!-- rule: ... -->` marker in the 14 files is retained, and no MUST, MUST NOT, SHALL, SHOULD, SHOULD NOT or MAY count dropped in any of them. `extractRuleModalities` (`scripts/loop/check-adr-tripwire.mjs`) reports the same family for every rule, except `GATE-COMMENT-IDENTITY-DISJOINT`, which moved from no detected keyword to `must`, because its MUST NOT now falls inside the scan window. Every heading that another file links to by anchor is unchanged. Reserved passages are byte-identical; the per-row rationale names them.

Phase 3b worked the remaining 32 `pending` rows: 27 `changed` and five `unchanged` (`agent-stall-detection.md`, `confirmation-rules.md`, `contract-style-guide.md`, `stop-conditions.md`, `validation-policy.md`). The `post-gate-verdict-fallback.mjs` row was already `unchanged` from phase 2 and needed no work. No inventory row is `pending` or `in progress`, so the whole-tree inventory is complete. In the 32 files, every rule marker is retained and no MUST, MUST NOT, SHALL, SHOULD, SHOULD NOT, MAY or NEVER count dropped (per-file grep against the start revision). `check-adr-tripwire.mjs --base origin/main` reports only the expected contract-doc triggers, with no modality reversal and no removed rule. Every inbound `#anchor` into these files (`local-planning.md`, `entrypoint-strategies.md`, `tracker-first-loop-state.md#31-required-pr-metadata`, `copilot-ci-status-contract.md#zero-suite-local-validation-exception`, `ui-designer-review-loop.md#four-lenses-over-one-bundle-converged-deterministically`) still resolves; the `pre-pr-review-contract.md` delta-mode anchor was removed with the delta (issue 2937). Phase 3b changed no test. The phase 3b semantic review then changed `stop-conditions.md` to resolve the `STOP-WAIT-001` contradiction, so the final split is 28 `changed` and four `unchanged`.

### Phase 3 obligation trace

`skills/docs/public-dev-loop-contract.md`:

- Installed-layout rationale sentence and the "Accordingly" restatement of the single entrypoint: removed. The entrypoint, the read-only `review` selector and the MUST-callable surfaces stay in "Public surface".
- Shorthand mapping table: folded into one sentence with the same literals (`auto dev loop on issue 112`, `dev-loop --intent auto_continue_current`).
- Deprecation bar follow-up bullet "dev-loop remains the only intended visible write-capable entrypoint": removed. Owner: the taxonomy table row "Public write-capable workflow entrypoint" and "Public surface".
- "Its tests are" list: replaced by the real test glob. The listed `packages/core/test/public-dev-loop-routing.test.mjs` does not exist (see the contradiction register).
- Tracker-backed "Non-duplication rule" list: merged into one paragraph at the end of the section. The "do not create, read, or update `docs/phases/phase-<n>.md`" rule and the "reconcile an existing duplicate before continuing" duty both stay there. `ARTIFACT-TRACKER-FIRST-NO-DUP` in `artifact-authority-contract.md` owns only the "create" part, so the "read or update" part stays local (Phase 3a review fix).
- Ownership gate: dropped the `issueAssignmentState` non-parameter aside (owner: "Bounded variation parameter contract" in the same file) and the interleaving and convergence narration. Every claim, re-read, tiebreak, loser self-unassign, winner removal, `claim_not_visible_post_read` skip, fail-closed and residual-window statement stays.
- Required transitions preamble and trailer: shortened. Every transition bullet and terminal gate stays; `validate-state-machine-conformance.mjs` checks them.
- `FACADE-PICKUP-INTEGRATE-BASE-FIRST` and `FACADE-NEVER-CI-WAIT-WHILE-DIRTY`: dropped the "same way without re-deriving" and PR #2028 deadlock narration. The MUST NEVER, integrate-first ordering, fail-closed stop and `runBasePickupPreflight` owner stay.
- "Internal / external model" mermaid diagram: removed. Owner: the "Authoritative gate contract" table (`final_approval` routes to the human approval checkpoint; `waiting_for_merge_authorization` is a stop). Enforcement: `assertApprovalStopGates` in `test/contracts/issue-intake-doc-contracts.test.mjs`.
- "Single-entrypoint convergence posture": dropped the two bullets that restate "Public surface" and the taxonomy. The three SHOULD bullets stay.
- "Non-goals for this slice" and "Example mappings": removed. Owners: "Deterministic routing order" and "Representative translations" in the same file.

`skills/docs/gate-review-comment-contract.md`:

- Severity floor: dropped the non-goal quotation and restated rationale. Valid values, rank order, fold block, invisible marker, thread exclusion, schema rejection, fail-open, `question` never folds and `blockCleanOnFindingSeverities` independence stay.
- `review` gate paragraph: dropped the `GATE_CONFIG_KEY` aside and the parser-fallthrough explanation. Header recognition, immediate non-evidence return and symmetric `GATE-COMMENT-NON-SUBSTITUTION` stay.
- Submit modes: dropped the #1888 self-identification rationale and PR-scoped-limit narration. Every mode, the headless refusal, the `--interactive-confirm` requirement in the CLI and runtime, same-head submit, stale delete and discard stay.
- `GATE-COMMENT-SIZE-BUDGET-FIELDS`: merged the two overlapping paragraphs. The MUST render, auto-derive, fail-closed escape hatch, draft/review opt-in rendering and "absent size evidence requires human approval" statement stay.
- Verdict enforcement: merged two paragraphs into one list. The write-time and post-time refusals, the judge's non-revision, act-list composition, no override and the `blocked` exception stay.
- "See also" list: folded into the relationship table.

`skills/docs/anti-patterns.md`:

- Item 6: dropped the #1973 narration. `WORKTREE-WRONG-CHECKOUT-GUARD` and its link stay.
- Item 8: dropped the reconcile mechanics. Owner: `QUEUE-NEXTUP-SOURCE` in `projects-queue-contract.md`.
- `ANTIPATTERN-FANIN-WAIT`: shortened the breach sentence. The three NEVERs, the #982 link, the advisory `rawCallViolations` entry and the sanctioned wait stay.
- `RAW-GH-PR-READY-BYPASS`: the restore-ready clause now cites `OPS-DRAFT-FIRST-PR` in `copilot-loop-operations.md`; the self-correction mechanics are shortened. The mandatory wrapper, both prohibitions, the "carrying unresolved gate-authored threads" routing predicate and the #1915 backstop stay.
- `RAW-GH-PR-MERGE-BYPASS`: shortened the enforcement sentence; `check-retro-tooling.mjs` and `decideBashGate` stay.

`skills/docs/copilot-loop-operations.md`:

- Companion list: one sentence with the same three links.
- Item 7 carried convergence: replaced the restatement with a point-of-use citation. The earlier partial restatement omitted the preconditions (zero unresolved threads, no outstanding request, the latest submitted review decides), so the Phase 3a review cut it to the citation. Owner: `COPILOT-STATE-CARRIED-CONVERGENCE` in `copilot-loop-state-graph.md` (ADR 0090).
- "Workflow overview" sketch: removed; "Deterministic orchestration authority" owns routing.
- Step 1 status bullets: replaced by a citation of `FACADE-STATUS-AUTHORITATIVE-FAIL-CLOSED` and the status reporting contract in `public-dev-loop-contract.md`. The startup-resolver linkage rule and "include the resolved artifact identity" stay.
- PR description contract: dropped the "one validator, never drifting" rationale; both validator seams, the own-body requirement and the skeleton link stay.
- Timeout policy and checkpoint lead-ins: shortened. Every default, the removed-flag warning and `buildCorrectedArgs` stay.
- Shell-polling rule: merged the "watcher sleeping is not a blocker" line.

`skills/docs/issue-intake-procedure.md`:

- Companion list: the `FACADE-*` IDs are cited at point of use in Phases 2 and the unattended section. The merge wrapper duty moved to Phase 4.
- Quick-capture exemption and mutation pass: shortened; every deferred step, the safeties and the verification artifact stay. Enforcement: `assertMutationPassContract`.
- Duplicate closed-issue bullet in the plan-doc path: removed. Enforcement: `assertPlanDocClosedStop`.
- Phase 3b: the seven-step flow is replaced by the owner citation plus every `manage-sub-issues.mjs` command. Owner: "Default decomposition flow", `SUBISSUE-NO-ADHOC-BYPASS` and `SUBISSUE-LEAN-BODY-NO-DUPLICATE` in `sub-issue-tree-contract.md`.
- Phase 4 merge paragraph: dropped the precondition list and `resolveEffectiveMergeAuthorized` detail. Owner: `MERGE-PRECOND-REQUIRED` and "`autonomy.humanMergeOnly`" in `merge-preconditions.md`. The never-merge handoff and the authorized command stay.
- Phase 4 PR edit example: `gh pr edit` is replaced by `edit-pr.mjs` (see the contradiction register). Enforcement: `assertIntakePrEditUsesWrapper`.

`skills/docs/retrospective-checkpoint-contract.md`:

- Self-review rationale and write-mechanism explanation: shortened; the disallowed inline retro and the self-attestation limit stay.
- `RETROSPECTIVE_QUALIFYING_GATES` note, advisory-findings closing lines, #982 dogfooding sentence and write-op allowlist explanation: shortened; every flagged and allowed class and "none block" stay.
- Verifier matching rules: dropped the per-form examples and evasion list. Owner: `scripts/loop/check-retro-tooling.mjs` and `test/loop/check-retro-tooling.test.mjs`.
- "Lifecycle reconciliation": removed (history). Owner: `RETRO-ADVISORY-NEVER-GATE`.
- Cycle scoping: dropped the `git log --merges` note and the short-sha and previously-optional history. Every MUST and fail-closed branch stays.
- `RETRO-CHECKPOINT-REPO-ROOT`: dropped the cwd-relative rationale; the resolver, fallback and vendored copy stay.
- Durable artifact: merged the `missing`/`none` notes into the marker and skip sections; removed the tests and AGENTS rows from the source table.

`skills/docs/copilot-loop-state-graph.md`:

- Overview, round-cap note and snapshot lead-in: shortened.
- `COPILOT-STATE-ACTIVE-REQUEST-WAIT`: shortened the timeline comparison; the single derivation path, newer/older rule and fail-closed `requested` stay.
- Clean convergence: shortened; the suppression condition, eligibility, `--force-rerequest-review` and `sameHeadCleanConverged` consumption stay.
- `unavailable` section: merged two paragraphs.
- Green re-request list: replaced by the owner citation and the snapshot predicates. Owners: `COPILOT-FOLLOWUP-REREQUEST-GREEN-GATE` in `skills/copilot-pr-followup/SKILL.md` and the Copilot CI Status Contract.

`skills/docs/merge-preconditions.md`:

- Conflict-free section and resolver: shortened. Every state, bounded re-poll, fail-closed recheck and additive-only rule stays.
- Item 2: dropped the removed `--local-validation-head-sha` flag name (see the contradiction register). The `crediblyGreen` rule stays.
- Runner lock and stranded-request notes: shortened; the takeover command, never-takeover-active, withdraw guards, agent prohibition and the head-advanced conditions stay.
- Wrapper bullets: dropped the `check-retro-tooling.mjs` restatement. Owner: `RAW-GH-PR-MERGE-BYPASS` in `anti-patterns.md`.
- Server-side gate-evidence check: split the single paragraph into sub-bullets and dropped narration. Every trigger, definitive-status rule, two-job split, recovery path, `reconcile-gate-evidence-status.mjs` behavior, the unresolve residual and the branch-protection window stay.
- `MERGE-PRECOND-REQUIRED-CONTEXT-IS-STATUS`, fan-out ledger exception, head-config resolution and #1172 separation: shortened; every MUST and fallback stays.
- Title markers: restructured into constructions plus exemptions; every construction, exemption and enforcement point stays. Owner of mechanics: `findBlockingTitleMarkers`.
- Size-budget gate: the populated-fields bullet now cites `GATE-COMMENT-SIZE-BUDGET-FIELDS` in `gate-review-comment-contract.md`.
- Post-merge duties (reserved, issue 2438): byte-identical.

`skills/docs/projects-queue-contract.md`:

- GraphQL query bodies for discovery, fields and items: removed. Owners: the `scripts/projects/*` helpers and the "Required GraphQL operations" table, which stays.
- Owner/project table, position semantics and error-shape prose: shortened.
- Result-shape and reorder/dry-run/archive JSON samples: replaced by the field lists. Owners: `move-queue-item.mjs`, `reorder-queue-item.mjs` and `archive-done-items.mjs` output.
- `QUEUE-ENQUEUE-REFINEMENT-GATE`: the matrix description now cites `ARTIFACT-TRACKER-ISSUE-REFINEMENT-FLOOR`. Every finding code, the interactive MUST, the headless MUST NOT and the park-column MUST stay.
- Setup "Why", "How queue helpers use the board", repeated fail-closed, bootstrap and configuration pointers, Usage "How to opt in", "Typical workflow" and "How dev-loop treats board state": removed as restatements. Owners: `QUEUE-NEXTUP-SOURCE` and its fail-closed rules, `QUEUE-BOARD-DEVLOOPS-RESOLUTION`, "Fail-closed behavior", "Idempotent bootstrap exception" and "Configuration shape". The board reconcile step moved into the pickup behavior list.
- "See also" issue list: reduced to the SPEC and the parent epic.

`skills/docs/artifact-authority-contract.md`:

- Intro: one paragraph. `ARTIFACT-TRACKER-ISSUE-REFINEMENT-FLOOR` and migration: shortened; the MUST, every finding code, the completeness-only boundary and the resolved-doc condition stay.
- Lightweight notes, settings jobs, layer list and own-mode bullets: shortened. `inputSource` is defined once in the table.
- "Distinction" subsection and non-goals: shortened to one sentence each.

`skills/docs/worktree-guidance.md`:

- Purpose, lifecycle intro, `WORKTREE-CREATE-PROVISION` fetch parenthetical, branch resolution, output and guard paragraphs: shortened. Every branch origin, the `diverged` report, fields and fail-soft rule stay.
- Provisioning `node_modules` bullet: cites `WORKTREE-DEPS-ISOLATED`.
- `WORKTREE-DEFAULT-BRANCH-GUARD`, `WORKTREE-WRONG-CHECKOUT-GUARD`, underlying-mechanism fallback, cleanup flow and `WORKTREE-NO-STASH`: shortened; every refusal, reduced-coverage path, override, fail-safe and prohibition stays. The second cleanup command block is replaced by a link to "Post-merge cleanup".
- `WORKTREE-COMMIT-MSG-GUARD` section (reserved, issue 2438): byte-identical.

`skills/docs/main-agent-contract.md`:

- Shared intro: merged the restated coordinator write boundary and states its ceilings inline, because the Claude projection strips the Pi-only "Guarded surface" section it pointed to. The line that opens the reserved verify-delegation passage stays byte-identical to origin/main, so its pointer is kept and qualified with "On Pi, see".
- Pi-only coordinator write bullet: replaced by a reference to the intro. Pi-only ceilings list: shortened.
- Sub-delegate commit bullet: dropped the `DEVLOOPS_ORCHESTRATOR_OWNS_COMMIT` history; the hook enforcement stays.
- Model tier and async dispatch: shortened; `kind: "angle"`, null tiers and the no-`subagent_wait` MUST NOT stay.
- Reserved (issue 2438), byte-identical: the intro verify-delegation passage, `COORDINATOR-VERIFY-BOUNDARY` and `MAIN-AGENT-FILING-BLOCKER-ONLY`.

`skills/docs/conductor-routing-contract.md`:

- Overview, relationship table, boundary list and non-goals: merged into one overview and one boundary list with the same issue references.
- Ownership retirement notes: stated once in "Ownership availability note".
- Scenario matrix: six tables merged into one; the noise-field non-goal moved to "Routing inputs".

`skills/docs/pr-lifecycle-contract.md`:

- Rationale line and history rows: removed.
- Title-marker constructions: cited to "Title markers" in `merge-preconditions.md`.
- `LIFECYCLE-CHANGELOG-COMPLETENESS`: shortened; the MUST, fragment path, Unreleased format, validator, exemption and release assembly stay.

Phase 3b:

`skills/docs/ui-artifact-contract.md` and `skills/docs/ui-designer-review-loop.md`:

- Report dedup claim: replaced by the implemented behavior (see the contradiction register). Enforcement: `packages/core/src/loop/ui-review-report.mjs` posts only diagnosed findings; `packages/core/src/loop/ui-review-diagnose.mjs` reads only the drive's failure feed.
- Per-artifact path list: merged into the state directory plus the five file names. `test/contracts/ui-artifact-contract.test.mjs` pins the directory literal and the five names.
- `snapshot.json`, `axe.json` and `console.json` "always emitted, never skipped, referenced from `state.json`": stated once under "Best-effort evidence files".
- Designer loop axe mapping: cites `#axejson-contract` in the artifact contract. Enforcement: `mapAxeImpactToFindingSeverity` in `scripts/loop/ui-designer-review-contract.mjs`.
- Designer loop console paragraph: cites `#consolejson-contract` for the two views of the events. The mechanical fail-closed signal and never-dropped rule stay in both files.
- Designer loop "Current minimal validation seam" lens list: merged into "Four lenses" (`UI_REVIEW_LENSES`, `validateUiReviewLensResults`, `convergeUiReviewLenses`, `convergeUiReviewRouteFindings`). Heading renamed "Entry validation seam"; no file links to either heading.
- Coverage attribution: dropped the "Reworking the dedupe key is a non-goal" aside. The `satisfied → continue` only direction stays.
- Five vision-mode path-suffix bullets: merged into one bullet with the same five pairs. Enforcement: `validateUiDesignerReviewInput`.

`skills/docs/ui-validation-contract.md`, `ui-smoke-harness.md`, `ui-e2e-scoping-step.md`, `ui-review-recipe-contract.md`:

- Validation contract glob list and the "no annotation" paragraph: replaced by a citation. Owner: [UI e2e scoping step](../skills/docs/ui-e2e-scoping-step.md) "Trigger" and "Fail-closed semantics".
- Smoke harness scoping sentences and slug explanation: owners are the scoping step and "Deterministic path contract" in the artifact contract.
- Scoping step: dropped the "So a deck- or article-only PR has a CI check" and "bloats the suite" rationale. Every job name, glob and outcome stays.
- Recipe contract: dropped the intro repetition, the optional-peer rationale, the viewport rationale, the hosting enhancement narration and the config-key test description (the test path stays in the intro). Row-drop details cite `uiReview.run.rowTeardown`.

`skills/docs/pre-pr-review-contract.md`:

- "Why this phase exists": removed (rationale).
- `PRE-PR-ONE-FRESH-REVIEWER`: dropped the "implementer rationalizes" rationale. The MUST, fresh-context and separate-agent requirements stay; `test/contracts/pre-pr-review-contract.test.mjs` pins the keywords.
- Checklist MUST: dropped "so the strong model reviews systematically".
- `PRE-PR-MODEL-CONFIG-RESOLVED`: dropped the harness-parity sentence; resolution per harness stays.
- `PRE-PR-EPHEMERAL-NO-ARTIFACTS`, `PRE-PR-BOUNDED-TWO-ROUNDS`, `PRE-PR-NOT-GATE-EVIDENCE`: dropped one rationale sentence each. `LOCAL-DEV-SELF-CHECK-NO-FANOUT` stays cited in `PRE-PR-ONE-FRESH-REVIEWER`.
- Delta mode section and its Step 3 (issue 2447): removed with the delta (issue 2937).

`skills/docs/sub-issue-tree-contract.md`:

- Step 7 lean-body restatement: cites "Lean parent issue bodies" (`SUBISSUE-LEAN-BODY-NO-DUPLICATE`).
- `reorder` priority-call internals and the separate `missing`/`unexpected` paragraph: merged. Owner: `scripts/github/manage-sub-issues.mjs`.

`skills/docs/spec-authority-contract.md`:

- ADR 0061 adoption closing sentence and the #2016 section: shortened. Every edit class, the fail-closed fallback and the no-exemption statement stay.
- Act-list enforcement paragraph: shortened; all three outcome effects stay. Enforcement: `scripts/loop/judge-pass.mjs`.
- `--carry-forward-proof` sentence: cites the carry-forward bullet above it.
- Composition paragraph: cites `COPILOT-FOLLOWUP-VERIFY-BEFORE-RESOLVE`, `COPILOT-FOLLOWUP-RESOLVE-AFTER-REPLY` and the gate sub-loop contract. The non-weakening list stays.

`skills/docs/spike-mode-contract.md`:

- Shipping-phase history and canonical-sequence sentence: removed.
- Gate profile "Why for a spike" column: removed; the advisory meaning of `required: false` stays in its cell.
- Non-goals: dropped the docs-only slice bullet and the discard bullet. Owner of the discard rule: `SPIKE-DISCARD-ZERO-MUTATION`.
- Worked example closings: cite `SPIKE-DISCARD-ZERO-MUTATION` and the promotion path. Idempotence stays in "graduate".

`skills/docs/tracker-first-loop-state.md` and `tracker-seam-contract.md`:

- §4.2 event trigger table: replaced by one sentence; "report to user" moved into the §4.1 `pr_closed_unmerged` row. §4.3 is renumbered §4.2; nothing links to it.
- §5 text diagrams: removed. Owners: §4.1 (actions) and §5.2 (transitions). "Report and stop" for `no_tracker_item` moved into §5.1.
- Snapshot notes: merged. §6 scope table: one sentence citing §1 and §3.2.
- Tracker seam: dropped rationale in the `fieldMappings`, `github-first`, board-wiring, singleton and non-goal bullets. Every method, key and non-goal topic stays.

`skills/docs/local-planning.md`:

- Step 1 payload description: cites [Validator](../skills/docs/local-planning.md#validator).
- Step 3 and step 4 size-estimate restatements: cite [Size estimate (refinement)](../skills/docs/local-planning.md#size-estimate-refinement).
- Front-matter plan↔PR link and idempotence: cite step 4, which keeps both.
- Worked-example intro and closing restatements: shortened.

`skills/docs/release-runbook.md`:

- v1.0.0 incident narration and npm-vs-Bun rationale: removed. The non-transferable approval and the npm publish tooling stay.
- Changelog assembly restatement in step 1: removed; the bump description above keeps it. The fail-closed Unreleased check stays.
- Approval refusals: shortened; every refusal class stays. Enforcement: `scripts/release/verify-release-approval.mjs` (`resolveApprovalState`, `stripNonAssertionMarkdown`, `instructsApproval`).

`skills/docs/reviewer-loop-state-graph.md`:

- Observable-versus-prior-action rationale and the guarantees meta sentence: removed.
- Detector reviewer-scope bullets: cite the `reviewerScope` values above.

`skills/docs/epic-tree-refinement-procedure.md`:

- AC/DoD matrix explanation in Phase A, Phase B and the completion table: stated once in Definitions (with the no-checklist rule). `EPIC-REFINEMENT-REQUIRED-CONTRACTS` keeps the full rule.
- "Parallelism rule", "Parallelism model" and "Fan-out rule": removed. Owners: Phase B and Phase C intros and `EPIC-REFINEMENT-SERIAL-PHASE-GATE`.
- Apply-step wrapper note and relationship table: removed. Owners: `EPIC-REFINEMENT-SCOPE-BOUNDARY` (keeps the raw fallback) and the intro.

`skills/docs/acceptance-criteria-verification.md`:

- Fork intro, P4 arm and #1951 asides in steps 3, 5 and 7: shortened. Every skip, validator command, failure reason and verdict row stays; `test/contracts/acceptance-criteria-verification-doc.test.mjs` parses the tick command and step 8.
- Step 6: cites the step 5 call. The `--pr`-alone case stays.

`skills/docs/workflow-handoff-contract.md`:

- First `sanctionedCommands` snippet: merged into the envelope schema, which now carries its comments.
- Terminal reconciliation stop rules: stated once under "Stop rules".
- #1462 relocation history: shortened to the read path and the version rule.
- Line 176, "Spawn fresh review subagents each round": now descriptive. Owner of the fresh-context-per-round obligation: `skills/docs/gate-review-sub-loop-contract.md` Phase 1 and its fan-out rules.

`skills/docs/wait-watch-procedure.md`, `decision-record-contract.md`, `entrypoint-strategies.md`, `structural-quality.md`, `cross-harness-regression-contract.md`, `copilot-ci-status-contract.md`, `docs-grill-step.md`, `ab-contrast-deslop-step.md`, `slides-story-review-loop.md`:

- Wait-watch: dropped the "conditional reads" and "startup still checks retrospective" sentences.
- Decision record: the tripwire paragraph is a trigger list; the "no longer purely advisory" history and the duplicate tracker cross-reference are removed. Enforcement: `scripts/loop/check-adr-tripwire.mjs`.
- Entrypoint strategies, structural quality, cross-harness, CI status, docs-grill, deslop and slides loop: rationale and duplicate lead-ins only; see the rows above.

### Phase 3 test changes

- `test/contracts/issue-intake-doc-contracts.test.mjs`: `assertApprovalStopGates` replaces the mermaid-edge pins. It parses the gate table rows and requires `final_approval` to route to the human approval checkpoint and `waiting_for_merge_authorization` to be a `stop`. Negative cases flip the route kind and the checkpoint text.
- `test/contracts/issue-intake-doc-contracts.test.mjs`: `assertMutationPassContract` and `assertPlanDocClosedStop` replace the pins on a duplicated sentence and a duplicated bullet. `assertPlanDocClosedStop` locates the plan-doc list item by role (closed issue, stop, user decision); a reworded positive case passes. Negative cases drop the approved-proposal input, the verification artifact and the closed-issue stop, and replace the stop with "reopen it and continue".
- `test/contracts/issue-intake-doc-contracts.test.mjs`: `assertIntakePrEditUsesWrapper` replaces the raw `gh pr edit` pin. It parses the example with `parseEditPrCliArgs` and rejects a raw `gh pr edit` at line start, indented, or inline after a backtick, parenthesis, whitespace or shell separator. Negative cases cover the raw command, an added raw line, an indented raw line, an inline code span and a missing `--repo`.
- `test/contracts/review-doc-contracts.test.mjs`: `assertReviewOwnershipExempt` replaces two sentence pins. It locates the ownership-gate sentences by role and requires all six write-capable strategies to be gated, `review` to be exempt through `STRATEGY_OWNERSHIP_GATE`, and write-capable routes to stay gated. Negative cases drop `reviewer_fixer`, remove `review` from the exempt list and add `review` to the gated list.

### Phase 3 measurements

Method: `wc -c` and `wc -w` after the phase 3a commits, compared with the start revision.

| Surface | Baseline bytes / words | Phase 3a bytes / words |
| --- | --- | --- |
| `skills/docs/public-dev-loop-contract.md` | 43,380 / 5,607 | 36,891 / 4,648 |
| `skills/docs/merge-preconditions.md` | 46,741 / 6,224 | 36,762 / 4,739 |
| `skills/docs/projects-queue-contract.md` | 51,007 / 7,233 | 34,876 / 4,949 |
| `skills/docs/gate-review-comment-contract.md` | 33,421 / 4,415 | 28,115 / 3,634 |
| `skills/docs/retrospective-checkpoint-contract.md` | 27,388 / 3,432 | 22,256 / 2,707 |
| `skills/docs/copilot-loop-state-graph.md` | 27,644 / 3,549 | 25,402 / 3,222 |
| `skills/docs/artifact-authority-contract.md` | 23,844 / 3,093 | 20,974 / 2,666 |
| `skills/docs/worktree-guidance.md` | 21,054 / 2,925 | 18,132 / 2,484 |
| `skills/docs/copilot-loop-operations.md` | 20,103 / 2,534 | 18,489 / 2,303 |
| `skills/docs/issue-intake-procedure.md` | 18,671 / 2,298 | 16,274 / 1,970 |
| `skills/docs/main-agent-contract.md` | 18,291 / 2,420 | 15,332 / 2,020 |
| `skills/docs/conductor-routing-contract.md` | 17,864 / 2,223 | 13,691 / 1,671 |
| `skills/docs/pr-lifecycle-contract.md` | 17,021 / 2,115 | 15,204 / 1,863 |
| `skills/docs/anti-patterns.md` | 9,580 / 1,196 | 8,536 / 1,036 |
| The 14 phase 3a files | 376,009 / 49,264 | 310,934 / 39,912 |
| Total canonical `skills/` Markdown prose (70 files) | 1,105,439 / 144,970 | 1,028,004 / 133,751 |
| Bundle A. Startup | 94,393 / 12,156 | 85,620 / 10,846 |
| Bundle B. Copilot follow-up | 178,374 / 22,288 | 162,179 / 19,917 |
| Bundle C. Gate coordinator | 251,582 / 33,069 | 245,232 / 32,128 |

The 14 files shrink by 17.3% (bytes). Bundle C still holds the blocked `gate-review-sub-loop-contract.md` at its baseline size.

Phase 3b and final result. Method: `wc -c` and `wc -w` after the phase 3b commits and the phase 3a review fixes, compared with the start revision. The phase 3b file row includes the phase 3b review fix to `stop-conditions.md` and excludes the phase 3a review fixes.

| Surface | Baseline bytes / words | Final bytes / words | Change (bytes) |
| --- | --- | --- | --- |
| The 32 phase 3b files | 265,964 / 35,424 | 238,900 / 31,446 | -10.2% |
| Total canonical `skills/**/*.md` (70 files) | 1,105,439 / 144,970 | 1,001,041 / 129,793 | -9.4% |
| Bundle A. Startup | 94,393 / 12,156 | 85,641 / 10,852 | -9.3% |
| Bundle B. Copilot follow-up | 178,374 / 22,288 | 161,769 / 19,863 | -9.3% |
| Bundle C. Gate coordinator | 251,582 / 33,069 | 245,322 / 32,138 | -2.5% |
| Reference: all tracked `skills/` files (80) | 1,203,872 / 154,175 | 1,099,167 / 138,959 | -8.7% |

Phase 3a review fixes per file (bytes / words, phase 3a to final): `public-dev-loop-contract.md` 36,891 / 4,648 to 36,912 / 4,654; `merge-preconditions.md` 36,762 / 4,739 to 36,846 / 4,748; `anti-patterns.md` 8,536 / 1,036 to 8,628 / 1,046; `retrospective-checkpoint-contract.md` 22,256 / 2,707 to 22,266 / 2,710; `copilot-loop-operations.md` 18,489 / 2,303 to 18,289 / 2,278; `gate-review-comment-contract.md` 28,115 / 3,634 to 28,113 / 3,634; `main-agent-contract.md` 15,332 / 2,020 to 15,428 / 2,037. The fixes restore dropped predicates and the reserved main-agent line, so five files grow slightly.

Phase 3b per file (bytes / words, before to after): `ab-contrast-deslop-step.md` 3,705 / 570 to 3,572 / 556; `acceptance-criteria-verification.md` 11,071 / 1,607 to 9,630 / 1,376; `copilot-ci-status-contract.md` 6,135 / 710 to 5,814 / 665; `cross-harness-regression-contract.md` 4,652 / 601 to 4,534 / 583; `decision-record-contract.md` 6,770 / 970 to 6,383 / 918; `docs-grill-step.md` 3,640 / 486 to 3,359 / 449; `entrypoint-strategies.md` 5,130 / 515 to 4,889 / 477; `epic-tree-refinement-procedure.md` 12,641 / 1,750 to 10,629 / 1,471; `local-planning.md` 14,958 / 2,055 to 12,526 / 1,701; `pre-pr-review-contract.md` 15,218 / 2,149 to 13,755 / 1,919; `release-runbook.md` 12,159 / 1,675 to 10,931 / 1,483; `reviewer-loop-state-graph.md` 11,826 / 1,368 to 11,059 / 1,284; `slides-story-review-loop.md` 4,899 / 695 to 4,697 / 667; `spec-authority-contract.md` 11,698 / 1,511 to 10,581 / 1,345; `spike-mode-contract.md` 13,362 / 1,801 to 12,346 / 1,628; `structural-quality.md` 2,971 / 410 to 2,793 / 380; `sub-issue-tree-contract.md` 6,271 / 869 to 5,880 / 812; `tracker-first-loop-state.md` 13,639 / 1,983 to 12,096 / 1,750; `tracker-seam-contract.md` 7,965 / 963 to 6,533 / 747; `ui-artifact-contract.md` 12,323 / 1,644 to 10,462 / 1,395; `ui-designer-review-loop.md` 15,885 / 2,176 to 12,649 / 1,690; `ui-e2e-scoping-step.md` 6,889 / 933 to 6,138 / 816; `ui-review-recipe-contract.md` 16,744 / 2,161 to 15,633 / 1,971; `ui-smoke-harness.md` 5,430 / 649 to 4,224 / 492; `ui-validation-contract.md` 5,193 / 658 to 3,841 / 473; `wait-watch-procedure.md` 7,340 / 959 to 7,177 / 937; `workflow-handoff-contract.md` 10,957 / 1,373 to 10,152 / 1,263; `stop-conditions.md` (review fix) 3,674 / 495 to 3,798 / 510. The four `unchanged` files keep their baseline size.

Phase 3 did not pursue the deeper `copilot-pr-followup` condensation carried from phase 2 (the Required-PR-comment bullets and the `COPILOT-FOLLOWUP-ROUND-CAP` sub-bullets). That follow-up is open and deferred to the next cleanup pass.

Bundle A holds no phase 3b file. In phase 3b, Bundle B changed only through `entrypoint-strategies.md` and Bundle C did not change. The phase 3a review fixes then changed all three bundles slightly. In Bundle C, `gate-review-sub-loop-contract.md` (208,581 bytes) is blocked and is 85% of the bundle.

### Phase 3 contradiction register

| Files | Conflict | Owner and evidence | Resolution |
| --- | --- | --- | --- |
| `public-dev-loop-contract.md` | "Its tests are" named `packages/core/test/public-dev-loop-routing.test.mjs`, which does not exist. | The routing tests are split into `packages/core/test/public-dev-loop-routing-*.test.mjs` (`ls`). | Resolved. The contract names the glob. |
| `merge-preconditions.md` item 2 versus `copilot-ci-status-contract.md` | Item 2 still named the removed `--local-validation-head-sha` flag as the `crediblyGreen` exception. | Commit `2b6b9533` removed the flag; the CI status contract states the CLI rejects it (folded item B, #2139). | Resolved. Item 2 keeps the `crediblyGreen` rule without the flag name. |
| `main-agent-contract.md` shared intro versus its Pi-only block | The shared intro pointed to "Guarded surface and deliberate ceilings", which sits inside `<!-- pi-only -->` and is absent from `.claude/skills/docs/main-agent-contract.md`. | Generated projection (67 lines, no such section). | Resolved. The shared intro states the ceilings. The pointer line stays byte-identical to origin/main because it opens the reserved verify-delegation passage, so the preceding line qualifies it with "On Pi, see". The Pi-only list stays. |
| `issue-intake-procedure.md` Phase 4 versus `SANCTIONED_COMMANDS` | The example prescribed a raw `gh pr edit`, which `SANCTIONED_COMMANDS.forbidden` bars; `edit-pr.mjs` is the sanctioned wrapper. | `scripts/loop/sanctioned-commands.mjs`; `edit-pr.mjs --help`. | Resolved. The example uses `edit-pr.mjs`; `assertIntakePrEditUsesWrapper` parses it. |
| `retrospective-checkpoint-contract.md` cycle scoping versus `SANCTIONED_COMMANDS` | The `--merge-commit` guidance prescribed a raw `gh pr view` read, which the index bars. | `scripts/loop/sanctioned-commands.mjs`; `view-pr.mjs` returns the oid under `.pr.mergeCommit.oid` (checked against PR 2479). | Resolved. The guidance uses `view-pr.mjs`. Descriptive raw-read mentions in `merge-preconditions.md` and `copilot-loop-state-graph.md` now name the field or the wrapper. |
| `issue-intake-procedure.md` Phase 3b and `sub-issue-tree-contract.md` versus `SANCTIONED_COMMANDS.orchestratorOwned` | Child issues are created with raw `gh issue create`, while issue creation is orchestrator-owned through `create-issue.mjs`. | `main-agent-contract.md` "Sanctioned tooling" records both steps as known gaps outside its scope; `gh issue create` is not in `SANCTIONED_COMMANDS.forbidden`; #2173 tracks child-origin enforcement. | False for this pass. The "Sanctioned tooling" section of `main-agent-contract.md` already records and owns this gap. The intake text keeps the existing command. |
| Reserved table versus `main-agent-contract.md` | The issue reserves `COORDINATOR-VERIFY-DELEGATION`, but no rule has that ID. The passage is the intro verify-delegation text plus `COORDINATOR-VERIFY-BOUNDARY`; `claude-hooks-settings.test.mjs` calls it the "coordinator-verify-delegation boundary". | `git grep` finds the ID only in this ledger. | Reserved (issue 2438). Both passages are byte-identical. |
| `anti-patterns.md` `RAW-GH-PR-READY-BYPASS` versus `OPS-DRAFT-FIRST-PR` | Both describe the restore-ready exit. | `OPS-DRAFT-FIRST-PR` owns the exits; `restoreReady()` calls `readyForReview()`. | False. The texts agree; anti-patterns now cites the owner. |
| `copilot-loop-operations.md` item 7 and `merge-preconditions.md` item 10 versus `COPILOT-STATE-CARRIED-CONVERGENCE` | Both restated the carry modes. | `copilot-loop-state-graph.md` owns the rule (ADR 0090). | False. The texts agree. Operations item 7 is now a bare citation of the owner, because a partial restatement dropped the preconditions. Item 10 is unchanged. |
| `ui-artifact-contract.md` `console.json` contract and `ui-designer-review-loop.md` console section versus the ui-review stage scripts (open phase 2 item) | Both docs claimed that "the final report dedups" per-state `console.json` attribution against the captured-failures list, so an error is not posted twice. | No stage deduplicates. `packages/core/src/loop/ui-review-diagnose.mjs` consumes only the drive's captured-failures feed; `packages/core/src/loop/ui-review-report.mjs` posts only those diagnosed findings and never reads `console.json`; the vision template tells the reviewer not to re-file `console.json` errors. | Resolved. Both docs now state that the report posts only diagnosed findings, does not read `console.json`, and that no stage deduplicates. The fail-closed signal and never-dropped rule are unchanged. The same stale claim remains in the `attachPageListeners` comment in `scripts/loop/ui-review-drive.mjs`, which is outside `skills/` and out of bounds for this run; reported to the orchestrator for a follow-up. |
| `acceptance-criteria-verification.md` step 1 versus `SANCTIONED_COMMANDS` | Step 1 prescribed a raw `gh pr view ... --json closingIssuesReferences,body` read, which the index bars. | `scripts/loop/sanctioned-commands.mjs`; `view-pr.mjs --help` accepts any `--json` field list. | Resolved. Step 1 uses `view-pr.mjs` with the same fields. The remaining `gh pr view` mentions in `copilot-ci-status-contract.md` and `ui-e2e-scoping-step.md` describe helper internals and prescribe no agent call. |
| `reviewer-loop-state-graph.md` `REVIEWER-STATE-GATE-ANGLE-MAPPING` versus `extension-defaults.yaml` | The rule said the default config ships `dry`, `kiss`, `yagni`. The shipped `gates.preApproval.angles` holds 14 angles, starting with `kiss`, `srp`, `soc`. | `packages/core/src/config/extension-defaults.yaml` key `gates.preApproval.angles`. | Resolved. The rule names the shipped set and its first three angles. The MUST text and modality are unchanged; the required lens set grows to the real one, which tightens nothing the resolver did not already enforce. |
| `stop-conditions.md` `STOP-WAIT-001` versus `wait-watch-procedure.md` Claude Code paragraph | `STOP-WAIT-001` said a `waiting` state MUST be treated as a healthy wait and re-dispatched from the main session. The wait-watch procedure says that under Claude Code the agent continues pending waits inline and does not exit for a parent re-dispatch; only the Pi-only block re-dispatches from the main session. | Owner of per-harness wait behavior: `skills/docs/wait-watch-procedure.md` (Pi-only block and Claude Code paragraph). Evidence: the Claude harness has no async wake, per `END-TURN-AND-AWAIT-WAKE` (reserved, issue 2442, not edited). | Resolved. `STOP-WAIT-001` keeps its MUST and rule marker and now cites the owner: Pi re-dispatches from the main session, and Claude Code continues inline. No test pinned the old sentence; `rule-id-doc-contracts.test.mjs` checks ownership by rule ID. `check-adr-tripwire.mjs` reports no modality reversal and no removed rule. |
| `scripts/loop/ui-review-drive.mjs:124` `attachPageListeners` comment | The comment still says "The final human-facing report dedups", which the `console.json` row above shows is false. | Same evidence as the `console.json` row. | Open at the end of this run: follow-up emitted to the orchestrator for filing (runtime comment, out of scope), the script was not edited. |
| `tracker-first-loop-state.md` §3.2 versus `decision-record-contract.md` `ADR-LINKS-ONLY` | Phase 3b removed the §6 scope table, which held ADR/RFC link-only rows that `ADR-LINKS-ONLY` cites. | §3.2 keeps the ADR and RFC rows ("Link only; no decision sync"). | False. The cited linkage rows still exist in §3.2. |
| `skills/ui-review/SKILL.md` Stage 4 hosting and Non-goals versus `decideHosting` | The stage said a non-Claude harness fails closed with `{ hosting: "unavailable", reason, followup }`. The Non-goals paragraph listed "ship the GitHub-native hosted-artifact fallback" as out of scope. | `decideHosting` (`packages/core/src/loop/ui-review-report.mjs`) returns `github-gist` on a non-Claude harness. `publishGist` in `scripts/loop/ui-review-report.mjs` publishes a secret gist and sets `unavailable` only when the gist publish fails. `ui-review-recipe-contract.md` documents the gist path. | Resolved. Stage 4 now describes the gist publish and the fail-closed case when the publish yields no URL. The Non-goals paragraph no longer lists the gist fallback (draft_gate round 2). |
| `skills/ui-review/SKILL.md` teardown row-drop paragraph versus `dropRows` | The paragraph said the drive does not tag the rows it creates and that the CLI row-drop seam is not wired, so a confirmed manifest always fails closed. | `packages/core/src/loop/ui-review-drive.mjs` stamps each manifest row with the drive-session id. `dropRows` and `sessionFromManifest` in `scripts/loop/ui-review-teardown.mjs` run `uiReview.run.rowTeardown.deleteCommand` for the single tagged session. They fail closed on an untagged or mixed-session manifest, a missing `deleteCommand` or a nonzero exit. With no manifest, `packages/core/src/loop/ui-review-teardown.mjs` drops nothing and reports "may remain (untagged)". `ui-review-recipe-contract.md` documents the wired drop. | Resolved (draft_gate round 2). The paragraph now states the tagged drop and each fail-closed case. `MUST NOT guess` and its modality stay. |
| `skills/ui-review/SKILL.md` teardown invocation versus `scripts/loop/ui-review-teardown.mjs --help` | The invocation omitted `--report-result`, and the destructive-step list omitted the confirmation-gated gist prune. | The CLI accepts `--report-result` and prunes the recorded gist only with `--confirm` (`packages/core/src/loop/ui-review-teardown.mjs` step 4). `ui-review-recipe-contract.md` Stage 5 documents the prune. | Resolved (draft_gate round 2 sweep). The invocation lists the flag, and the destructive-step list names the gist prune. |
| `epic-tree-refinement-procedure.md` intro versus `issue-intake-procedure.md` Phase 3b | The intro said Phase 3b "creates a new tree and calls this procedure". On main the related-docs list carried the same false claim, and the removed "Relationship to other procedures" table corrected it. | Owner: `issue-intake-procedure.md` Phase 3b. Phase 3b creates the tree with `manage-sub-issues.mjs` and never invokes the refinement procedure. Its closing paragraph states that the refinement procedure owns refinement of an existing tree and that Phase 3b creates the tree. | Resolved (Copilot round 1). The intro now says Phase 3b creates a new tree and this procedure refines it afterwards. A sweep of the other removed relationship, see-also and cross-reference sections (`conductor-routing-contract.md`, `copilot-loop-operations.md`, `issue-intake-procedure.md`, `pr-lifecycle-contract.md`, `artifact-authority-contract.md`, `spike-mode-contract.md`) found no other false handoff. |

Cumulative cross-file review. All 42 `skills/docs/` files changed in phases 3a and 3b, plus the phase 2 files, were checked against each other and against their implementation owners for these classes: rule restatements that disagree with the owner, stale commands or flags, raw `gh` reads that `SANCTIONED_COMMANDS` bars, config defaults stated in prose, and inbound anchors. Checked pairs include the UI doc family against the stage scripts and `ui-vision-review.md`; the scoping step, validation contract and smoke harness against `ui-e2e-scoping.mjs`; `spike-mode-contract.md` against `gates.spike` and `local-planning.md` anchors; `docs-grill-step.md` and `reviewer-loop-state-graph.md` against `gates.preApproval.angles`; `agent-stall-detection.md` against `workflow.stallDetection`; `validation-policy.md` against `copilot-ci-status-contract.md`; `wait-watch-procedure.md` against `copilot-loop-operations.md` timeouts, `stop-conditions.md` and `anti-patterns.md`; and `acceptance-criteria-verification.md` against `SANCTIONED_COMMANDS`. The rows above record every conflict found. No other contradiction was found.

### Per-phase semantic review record

Each phase had one semantic review. Each reviewer was a fresh-context, independent, review-only general-purpose agent on model `opus`.

| Phase | Reviewed range | Reviewer | Findings (by severity) | Fix commit | Verdict |
| --- | --- | --- | --- | --- | --- |
| 1 | `6202c2ed..7d3e583d` | Pre-PR reviewer, `pre-pr-review-contract.md` full mode | 0 high, 0 medium, 0 low, 2 nit. Nit 1: historical rows said "see current-run". Nit 2: previous-run H2 headings could be H3. | `ef5634e2` fixed nit 1. Nit 2 was accepted as is, because it is heading-only and the intro already scopes it. | No blocking findings. No loosened obligation. |
| 2 | `ef5634e2..702829c7` | Semantic reviewer | 0 high, 1 medium, 3 low, 6 nit. Medium: a vacuous negative case in the planning-doc lightweight test. Low: a dangling re-baseline reference in copilot-pr-followup; the loop-grill credential-capture prune sentence was dropped; the ui-review sort order and dedup statements were dropped. | `7b778c4e`. The dedup sentence was not restored, because no code backs it. Phase 3b resolved it later. | No weakened MUST or MUST NOT. No removed marker or anchor. The reviewer judged phase 2 largely cosmetic, at about 1% of total prose. That judgment was recorded, and deeper condensation was carried forward. |
| 3a | `7b778c4e..4b0d0db9` | Semantic reviewer | 0 high, 1 medium, 4 low, 5 nit. Medium: the tracker-backed "do not read or update a duplicate phase doc" rule lost its home. Low: title-marker case-insensitivity and the underscore exemption; the `RAW-GH-PR-READY-BYPASS` predicate; apostrophe mangling from perl edits ("loop.s", "envelope.s"); preconditions of the carried-convergence restatement. | `7b4502da` | No weakened MUST or MUST NOT after the fixes. Reserved passages are byte-identical. |
| 3b | `4b0d0db9..0fd258e6` | Semantic reviewer | 0 high, 1 medium, 1 low, 1 nit. Medium: the `STOP-WAIT-001` contradiction was marked reserved without an owner. Low: the stale dedup comment in `scripts/loop/ui-review-drive.mjs` was untracked. Nit: a missing trace line for `workflow-handoff-contract.md:176`. | `43ff228b`. `STOP-WAIT-001` now follows its owner, `wait-watch-procedure.md`. The `ui-review-drive.mjs` comment is recorded as a follow-up emitted to the orchestrator. | No weakened obligation. The measurements reproduce. |

The PR gate rounds (draft_gate rounds 1 and 2) are recorded on the PR as gate verdict comments. Their durable ledgers are under `tmp/gate-findings/`.
