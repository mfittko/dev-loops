---
name: loop-grill
description: >-
  Standalone pre-loop Socratic Q&A grill for issues (tracker-first), PR bodies,
  or local plan files (local-planning). Detects spec gaps, asks clarifying
  questions (interactive) or self-answers them from codebase context (--auto),
  then synthesizes Acceptance criteria / Definition of done / Non-goals into the
  body while keeping the raw Q&A only in an ephemeral tmp artifact.
allowed-tools: read bash edit write subagent
user-invocable: false
---
# Loop-grill skill

Before drafting or revising GitHub prose, read and apply the [GitHub prose contract](../docs/github-prose.md). When delegating authorship, give the author the contract's resolved path in the assignment.

A standalone, on-demand pre-loop grilling skill. Run it against an issue or a local plan file **before** the dev loop starts to surface underspecified acceptance criteria, fuzzy scope boundaries, unresolved primary actors, and undocumented hard-to-reverse decisions.

It is entirely separate from the in-loop docs-grill (`skills/docs/docs-grill-step.md`), which audits code/doc drift while the loop runs. This skill operates on the *spec* before any implementation begins.

`DESIGN-SIMPLEST-FIRST` binds the grill ([Structural quality](../docs/structural-quality.md)). Under `--auto`, the grill fills a gap only inside the approach the target already states. It lists a new mechanism in the results comment for the operator and does not write it into the body.

## State machine

This grill is the bounded, closed sub-loop modeled by `packages/core/src/loop/refinement-grill-state.mts` (detector `scripts/loop/detect-refinement-grill-state.mjs`), rendered on the State atlas; see `docs/refinement-grill-state-graph.md`. It obeys `GRILL-SUBLOOP-STATE-MACHINE`, `GRILL-SUBLOOP-ITERATE-TO-CLEAN`, `GRILL-SUBLOOP-NO-EMBED-SYNTHESIS`, `GRILL-SUBLOOP-HONEST-HANDOFF`, `GRILL-SUBLOOP-FULL-REWRITE`, `GRILL-SUBLOOP-RATIONALE-COMMENT`, `GRILL-SUBLOOP-NO-BARE-HASH`, and `GRILL-SUBLOOP-SPEC-CHANGED-SINCE-GRILL`. Iteration lives in the transition graph; the answer/synthesis is the bounded input consumed at the `await_answers` state.

## Interface

```
/loop-grill <issue-number>             # tracker-first, interactive
/loop-grill <issue-number> --auto      # tracker-first, auto-answer
/loop-grill <pr-url-or-number>         # PR body, interactive
/loop-grill <pr-url-or-number> --auto  # PR body, auto-answer
/loop-grill <path/to/plan.md>          # local-planning, interactive
/loop-grill <path/to/plan.md> --auto   # local-planning, auto-answer
/loop-grill <issue-number> --challenge # tracker-first, challenge mode (also with --auto)
```

In a consumer (plugin) install these run as `/dev-loops:loop-grill …`; the bare `/loop-grill` form is dev-loops-repo-local (repo-local `.claude/commands`).

PR bodies are supported the same way as issues: fetch/edit the PR body via the existing PR wrappers (`scripts/github/view-pr.mjs` / `scripts/github/edit-pr.mjs`); a raw `gh` write is denied.

## Argument validation (fail-closed)

Before doing anything else:

1. Confirm exactly one positional argument is present (issue number, PR URL or number, or path). No argument → error, stop.
2. Confirm the only optional flags are `--auto` and `--challenge` (`GRILL-SECOND-REFINER`). Any other flag → error, stop.
3. **Tracker-first:** verify the issue exists via `scripts/github/view-issue.mjs --json number,url`. Non-existent issue → `Error: issue #<n> not found.`, stop. When the returned `url` ends in `/pull/<n>`, the number is a pull request: handle it as a PR body target (item 3b), the same as the URL form.
3b. **PR body:** verify the PR exists via `scripts/github/view-pr.mjs`. Non-existent PR → `Error: PR #<n> not found.`, stop.
4. **Local-planning:** verify the file exists. Missing file → `Error: plan file not found: <path>`, stop.
5. Never mutate any artifact when argument validation fails.

## Step 1 — Load the target

- **Tracker-first:** fetch the issue body (title + description) via `scripts/github/view-issue.mjs`.
- **PR body:** fetch the PR body via `scripts/github/view-pr.mjs`.
- **Local-planning:** read the plan file from disk.

**RFC issue (tracker-first only).** Read the title and labels with `node <dev-loops-package-root>/scripts/github/view-issue.mjs --repo <owner/repo> --issue <n> --json title,labels`. A title that starts with the standalone token `RFC` (case-insensitive) or any `rfc:*` label marks an RFC issue (`ADR-RFC-LIFECYCLE` in the [Decision record contract](../docs/decision-record-contract.md#rfc-lifecycle)). On an RFC issue, in either mode, this paragraph replaces every body write and `grill-clean` verdict below, including the zero-iteration exit, `GRILL-SUBLOOP-FULL-REWRITE`, the simplicity review and the Step 5 checks on the body:

- The grill writes no body. It runs Steps 2 and 3 and posts its results comment only, in the Step 4 format with its `comments-through` line. The comment has no `simplicity-review:` line.
- Only an open decision or a rule or ADR citation finding is a gap. A missing implementation-spec section (acceptance criteria, AC / DoD matrix, non-goals, size forecast, `## Simplest design`) is not a gap.
- The grill never emits `grill-clean`. The verdict is `N unresolved items` (`0 unresolved items` when none remain). `0 unresolved items` is not `grill-clean`: the issue is not promoted to Next Up and not implemented.
- With `--auto`, the results comment is preparation: the evidence the grill found and an agenda of open decisions. It names the operator decisions the grill hands back.
- An interactive grill on a `rfc:submitted` issue is the closing grill. It reads the submitted body and all comments, treats each open decision as a gap, and posts the confirmed outcomes and the ADRs to write in its results comment. The ADRs go through the ordinary documentation PR path, with the link form of the [RFC lifecycle](../docs/decision-record-contract.md#rfc-lifecycle).

"Is it refined" is decided by `detectIssueRefinementArtifact` (`packages/core/src/loop/issue-refinement-artifact.mts`) — the single source of truth, same as the enqueue gate; do not add a divergent check. A body carrying only AC/DoD checklists and no mapping matrix is NOT refined (`missing_ac_dod_matrix`) and MUST be grilled to synthesize the matrix — a matrix-missing issue can never emit `grill-clean`.

The zero-iteration `grill_clean` exit requires a shape-clean artifact, recorded provenance (ADR 0084, amends ADR 0029; ADR 0154 amends ADR 0084: a `🔬 Grill / refinement results` comment already posted on the target), on an issue also a `## Simplest design` section outside code fences and a balanced `simplicity-review:` line in the latest results comment (`GRILL-SUBLOOP-SIMPLICITY-REVIEW`) AND no `size_forecast_*` spec-lint finding and no undisposed `adr_required_read` finding (item 3 below, `GRILL-SPEC-LINT`). Decide this deterministically — never by agent judgment of the fetched comments:

1. Fetch the body into its own file, extracting past the wrapper's envelope: for **tracker-first**, `node <dev-loops-package-root>/scripts/github/view-issue.mjs --repo <owner/repo> --issue <n> --json body --jq '.issue.body' > <body-path>`; for **PR body**, `node <dev-loops-package-root>/scripts/github/view-pr.mjs --repo <owner/repo> --pr <n> --json body --jq '.pr.body' > <body-path>`. `<body-path>` must hold only the raw markdown body; an unextracted envelope or an added title defeats the matrix detection.
2. Run `node <dev-loops-package-root>/scripts/loop/detect-refinement-grill-state.mjs --body-file <body-path> --surface <issue|pr> --repo <owner/repo> --number <n>`. `--repo`/`--number` read the target's comments (the same window startup reads) and the body's GraphQL `lastEditedAt`; with each comment's `createdAt` they decide `GRILL-SUBLOOP-SPEC-CHANGED-SINCE-GRILL`. On `reason: spec_changed_since_grill`, fetch the comments (for **tracker-first**, `node <dev-loops-package-root>/scripts/github/view-issue.mjs --repo <owner/repo> --issue <n> --json comments --jq '.issue.comments'`; for **PR body**, `node <dev-loops-package-root>/scripts/github/view-pr.mjs --repo <owner/repo> --pr <n> --json comments --jq '.pr.comments'`), read the comments after the `comments-through` timestamp of the latest results comment (or after that comment when it has no such line) and the body edits after it, fold the accepted content into the body and its AC / DoD matrix in Steps 2–4, then post a new results comment.
3. Take the zero-iteration exit ONLY when the detector's output has `state == grill_clean`. Before taking the exit, run the Step 2 spec-lint (`GRILL-SPEC-LINT`) on the body; a `size_forecast_*` finding, or an undisposed `adr_required_read` finding, means the target is NOT a zero-iteration exit, so run Steps 2–4. A stand-in issue that lacks a complete `## Gate plan` (Step 5 check 7) is also NOT a zero-iteration exit, even when it already carries provenance from an earlier pass: run Steps 2–4 and add the missing fields. When spec-lint reports an `adr_required_read` finding, fetch the comments with the same command item 2 names (`view-issue.mjs ... --json comments` or `view-pr.mjs ... --json comments`) and check the latest `🔬 Grill / refinement results` comment for the literal `ADR NNNN` line that disposes the finding (`GRILL-SPEC-LINT`). On `state == grill_clean` with no such finding the run stops here: it does not rewrite the body, posts no new results comment, and emits `grill-clean` — UNLESS the operator explicitly authorizes a re-grill of this already-provenanced target, which is a bypass (Step 4). In that case run Steps 2–4 anyway, and the results comment records the `bypass: operator-authorized by <handle>` line per Step 4. `--challenge` is this authorization on an issue when challenge mode can run (`GRILL-SECOND-REFINER`). Without that explicit authorization, the exit is taken whenever the conditions above hold. Any other state (including `detect_gaps` with `reason: provenance_missing`, `simplest_design_missing` or `simplicity_review_missing`) means the target is NOT a zero-iteration exit — run the full grill (Steps 2–4) anyway; a zero-gap pass still records its own provenance by posting the results comment (Step 4), stating that no gaps were found.

**Local-planning** plan files have no comment surface, so they keep shape-only behavior: a shape-clean plan file is always a zero-iteration `grill_clean`, do not rewrite it.

## Step 1b — Surface external resources

Before detecting gaps, scan the loaded content for external resource references: links, other repo URLs, API endpoints, doc URLs, screenshots, or Playwright navigation descriptors.

- **Interactive mode:** if external resources are present, ask the operator to confirm they are accessible or to provide them before the Q&A starts.
- **`--auto` mode:** attempt to fetch each resource using bounded wrapper commands (e.g. `gh`, API wrapper scripts under `scripts/`). Do not fetch resources inline with raw `curl` or token-heavy calls. Flag any inaccessible resource as `unresolved` in the findings rather than silently skipping it.
- When no external resources are present, skip this step silently.

### Visual resources

Screenshots and Playwright navigation descriptors are visual resources: they let a design/UI gap be answered against the current screen instead of ambiguous prose. Surface them here, before the Q&A, alongside the other external resources.

- **Screenshot (file path or URL):** include the referenced image as context when answering design/UI-related gaps. A local path is loaded directly with the read tool (it renders images); a URL is fetched with a bounded wrapper command, never a raw token-heavy call. An unreadable path or an inaccessible URL is flagged `unresolved` — never describe a screen you could not see.
- **Playwright navigation descriptor** (an ordered path to a screen, e.g. "go to /settings, click Edit Profile"):
  - **`--auto` mode:** invoke the bounded wrapper `node <dev-loops-package-root>/cli/index.mjs loop visual-grill-capture --repo-root <p> --app-url <url> --output-dir <p> --descriptor <json|@file>`<!-- pi-only --> (resolve `<dev-loops-package-root>` per the CLI invocation section of [dev-loop SKILL](../dev-loop/SKILL.md))<!-- /pi-only --> (source-repo fallback: `node <dev-loops-package-root>/scripts/loop/visual-grill-capture.mjs …`) to drive a headless browser and capture that screen's screenshot as context. The wrapper is a thin adapter over the ui_review drive harness; do not run browser code inline. A `@<file>` descriptor reference must be a relative, non-traversing path inside the repo root (an absolute or `..`-escaping path is rejected unread). Navigation is confined to the running app: only http/https `goto` targets on the app's own origin are allowed (a `file:`/`data:` scheme or a cross-origin override is rejected), steps are limited to DOM-interaction actions that reach a screen (`goto`/`click`/`fill`/`select`/`dispatch` — `upload` and unknown actions are rejected so no local file is read), and the descriptor is capped at a bounded step count. The wrapper also fails closed at runtime when navigation leaves the app origin. Only the final screen is persisted. Intermediate captures can hold credential state after a `fill`, and they are pruned as the walk advances. When it returns `ok: false` (the runner is unavailable, login fails, a step cannot be reached, or navigation is rejected), flag the visual gap `unresolved` — never re-describe the screen in prose. Playwright is an optional peer dependency, so an install that never set it up returns `ok: false` with the install instructions in `stopReason` (`npm install --save-dev @playwright/test`, then `npx playwright install webkit`); that is a resolvable setup gap, not a defect in the target.
  - **Interactive mode:** ask the operator to provide the screenshot or confirm the navigation steps before the Q&A starts.
- Any inaccessible screenshot, or a navigation descriptor that cannot be captured, is flagged `unresolved` — the same fail-closed degradation rule as every other external resource.

## Step 2 — Detect gaps

When delegating synthesis, emit the refiner work order from the active issue, PR body or plan file using [Refiner dispatch](../docs/main-agent-contract.md#refiner-dispatch). Dispatch only the emitted payload. The pinned reads and lint findings are the inputs for synthesis. The caller still owns interactive questions, source writeback and the grill verdict.

Scan the loaded content and identify each gap. The minimum required gap detectors are:

| Gap kind | Detection signal |
|---|---|
| Missing acceptance criteria | No `## Acceptance criteria` section, or section is empty / stub |
| Missing scope boundary | No explicit in-scope / out-of-scope statement or non-goals section |
| Unresolved primary actor | No named user, system, or role that is the main beneficiary of the feature |
| Undocumented hard-to-reverse decision | Destructive or irreversible operations described without a rationale or rollback note |
| Shell classifier rule without a ceiling | The spec adds or widens a shell-command classifier rule in a hook or guard that gates Bash commands and does not state its ceiling, the exact command forms the rule covers. Forms outside the ceiling are guidance plus later review (`PURPOSE-DETERMINISTIC-FIT`). |
| Metric row without a measurement command | A matrix criterion compares a measured value with a number, and its evidence cell names no command that the lane can run in its worktree (<!-- rule-ref: LOCAL-DEV-METRIC-LOOP --> `LOCAL-DEV-METRIC-LOOP`). With `--auto`, the grill drafts the command from the codebase, or records the row as unresolved. |

Additional gaps discovered through semantic reading of the spec are also recorded.

For a tracker issue, read the labels with `node <dev-loops-package-root>/scripts/github/view-issue.mjs --repo <owner/repo> --issue <n> --json labels` and map each label to its level through the `.devloops` `priorities` key, or the default labels `prio:0` to `prio:3` without that key. Map as `labelToLevel` does: matching ignores case, and a label shared by two levels takes the higher level. When the issue carries a priority label, check that the issue text supports its level against <!-- rule-ref: ARTIFACT-PRIORITY-LEVELS --> `ARTIFACT-PRIORITY-LEVELS` in [artifact authority](../docs/artifact-authority-contract.md#priority-levels). A mismatch is a gap. An operator ruling on the issue that sets the level is cited evidence that disposes it (`GRILL-SPEC-LINT` disposition).

### Spec-lint of rule and ADR citations

<!-- rule: GRILL-SPEC-LINT -->
`GRILL-SPEC-LINT`: The grill MUST run `node <dev-loops-package-root>/cli/index.mjs loop spec-lint --issue <n>` on a tracker issue (so the issue's own ADR is not reported as `unknown_adr`) and `--body-file <path>` on any other body (a PR body or a plan file), and record each finding as a gap. The lint reads local files; with `--issue` it makes one GitHub read. It reports unregistered rule IDs and cited ADRs that are unknown, not accepted, superseded, or amended by a later accepted record that the body does not cite. The grill resolves a finding in one of two ways. It corrects the citation in the rewritten body, or it records a disposition with cited evidence in the results comment (for example, a rule ID that this issue introduces). A finding the grill cannot resolve with cited evidence is an unresolved item. The size forecast is optional and `files=` is optional in a forecast line. `size_forecast_malformed` (a list item under `## Size forecast` that starts with the word forecast or contains `wloc=` and does not parse) is not disposable; the grill corrects it by fixing the line (`PLAN-SIZE-BAND`). The grill never splits or merges a slice for its line count; it judges the slices by the logical decomposition policy of `PLAN-SIZE-BAND`. `simplest_design_missing` is also not disposable; the grill corrects it only by writing the `## Simplest design` section. `state_recovery_rows_missing` (a matrix that adds a lock, lockfile, sentinel, receipt, cache, marker file or plan file without crash, same-head rebuild and later-step replacement rows, or a fail-closed refusal without a named recovery; `REFINE-STATE-RECOVERY-ROWS`) is a gap; with `--auto` the grill corrects it by drafting the rows, and a finding whose recovery a row already covers in other words is disposable with cited evidence in the results comment. The grill puts a condition that only the operator's merge-time approval or the gate's own verdict satisfies, a condition that gate coordination enforces (such as a designer review record, `skills/docs/ui-designer-review-loop.md`) and a condition evidenced only by a comment on an issue or a PR on the `Merge conditions, outside the checklist: <conditions>.` line after the matrix, and never in a row. The grill writes a `Slice` column in the matrix of a multi-slice issue, with exactly one slice id in each row and an empty cell for a whole-issue row; a criterion that two slices meet in part becomes two rows (`ARTIFACT-TRACKER-ISSUE-REFINEMENT-FLOOR`). When the fetched body has no valid `## AC / DoD matrix` (a checklist-only issue), the lint skips the matrix-dependent checks (the rule-ID match of `adr_required_read` and `state_recovery_rows_missing`), so the grill MUST run the lint again on the synthesized body from Step 4 with `--body-file <path>` and treat its findings as gaps. A check the lint reports as `skipped` produces no finding. `adr_required_read` (an accepted record, not cited in the body, whose text names a registered rule ID cited in a matrix row) is a gap. The grill resolves it by citing the record in the body, or by disposing it in the results comment with a line that names the record as `ADR NNNN` and the reason it does not apply. An `adr_required_read` finding is disposed when the latest `🔬 Grill / refinement results` comment holds a line with the literal `ADR NNNN` for the finding's id. A finding for a record the body cites does not appear at all. A record that names only a forecast `files=` path outside the config sources appears in the separate `advisories` list as `adr_path_match`. The grill reads an advisory, owes it no disposition, and an advisory never blocks `grill-clean`. Semantic contradiction between an AC row and a rule or ADR stays with the semantic reading and the spec-authority judge.

### Count-based acceptance criteria guardrail

<!-- rule: GRILL-COUNT-AC-UNIT-DISPATCH-MODE -->
`GRILL-COUNT-AC-UNIT-DISPATCH-MODE`: An acceptance criterion that names a **count** (sentinel count, angle count, dispatch-unit count) MUST specify which unit the count refers to — `sentinel` vs `angle` vs `dispatch-unit` — and MUST be validated against BOTH per-angle dispatch and the shipped grouped-dispatch default, not just one. Grouped fan-out writes one sentinel per emitted dispatch unit, not per angle; the AC MUST call out that interaction. Detect an omitted unit or dispatch-mode interaction as a gap before synthesis, then record the outcome and validation evidence in the authoritative `## AC / DoD matrix` required by Step 4.

### Recovery rows for new state or refusals

<!-- rule-ref: REFINE-STATE-RECOVERY-ROWS -->
`REFINE-STATE-RECOVERY-ROWS`, owned by the refiner template, `agents/templates/refiner.md`: detect a spec that adds persistent state (a lock, lockfile, sentinel, receipt, cache, marker file or plan) without acceptance rows for recovery after a crash, after a rebuild at the same head and after replacement by a later step. Detect a spec that adds a fail-closed refusal without a named `recovery`. Record each omission as a gap before synthesis. With `--auto`, draft the missing rows into the `## AC / DoD matrix`.

When the change reads persisted state (files, comments, ledgers, config) that an earlier version wrote, ask: "What state from before this change does the new code read, and which matrix row tests it?" An answer that names no matrix row is a gap. With `--auto`, answer the question from the codebase and record a gap for each read with no row; do not draft the row.

### Self-gate path

<!-- rule: GRILL-SELF-HOST-PATH -->
`GRILL-SELF-HOST-PATH`: For a dev-loops PR, the grill MUST ask two questions for each changed producer/consumer pair. First: which checkout runs each side during the PR's own gate? Second: does the main-checkout side accept the output of the PR-head side? A "no" is a gap: split the change per `GATE-SELF-HOST-EXPAND-CONTRACT` in the [Gate Review Sub-Loop Contract](../docs/gate-review-sub-loop-contract.md), or record a hard-cut decision. A hard-cut decision records both answers in the grill results.

For each gap, classify it as either:
- **Bounded choice** — the answer is one of a small discrete set (e.g. yes/no, A/B/C).
- **Open-ended** — the answer requires free-form elaboration.

### UX persona study

<!-- rule: GRILL-UX-PERSONA-STUDY -->
`GRILL-UX-PERSONA-STUDY`: On the issue surface, the grill MUST run the persona study once in each grill run that executes Steps 2 to 4, when a forecast `files=` path or a repo-relative path named in the issue's scope contains a `uiReview.flows[].pathPatterns` substring of the repository's `.devloops` config. A repository without `uiReview` flows or without `pathPatterns` entries has no configured UI paths, and the grill skips the study. A flow without `pathPatterns` counts as no UI path here, unlike in `loop-review-ui`. The zero-iteration `grill_clean` exit of Step 1 does not run the study. An empty `refinement.personas` list skips the study, and the results comment names that reason.

- Personas. The study reads `refinement.personas`. Each entry has an `id`, a `device` (`desktop` or `phone`) and a `brief`. A repository without the key gets four shipped entries: `desktop-user`, `phone-user`, `screen-reader-user` and `first-time-user`. The `screen-reader-user` entry is a `desktop` entry whose `brief` says screen reader or keyboard only. The `first-time-user` entry is a `phone` entry whose `brief` says the user knows only the goal. The grill reads `refinement.personas` and `localImplementation.lightMode` from `.devloops`. A key that `.devloops` does not set comes from the repo-local `.pi/dev-loop/defaults.*` file when that file sets it, else from `packages/core/src/config/extension-defaults.yaml` under the dev-loops package root, in the precedence that the Shipped default posture section of `skills/docs/artifact-authority-contract.md` defines. A key set in a higher layer replaces the lower value whole.
- Scale. The grill gives the study to fresh `review` agents that did not write the spec, one dispatch unit per persona and never grouped. A full-track issue runs every entry of `refinement.personas`. A light-track issue runs one persona: the first entry whose `device` matches the device the issue names, else the first entry. An issue is light-track when `localImplementation.lightMode.enabled` is true (read as the Personas bullet states) and its `## Size forecast` lines fit the light-mode cap (the summed `wloc` is at most `maxLines` and the distinct non-doc `files=` paths number at most `maxFiles`). Every other UI issue is full-track, including an issue without a size forecast. A harness without subagents runs each persona in a separate fresh session.
- Inputs. Each persona agent reads its `brief`, the issue body, the code under the matched paths and the issue's screenshots (Step 1b). Under `--auto`, when `uiReview.run.readyUrl` is declared, the grill runs `loop visual-grill-capture` once per matched flow, with the flow as the descriptor and `--app-url` set to the origin of `readyUrl`, and gives the captures to each persona agent. An interactive run asks the operator for screenshots, as Step 1b does. The grill does not boot the app. A capture that returns `ok: false` leaves the study on the code and the screenshots, and the results comment names the reason.
- Findings. Each finding has a severity (`high`, `medium` or `low`), the persona id, the screen or code path it concerns, and whether it changes the user-visible design the issue body specifies.
- Disposition. The grill disposes each finding in exactly one way. A finding that is in scope, consistent with the operator decisions and keeps the user-visible design the issue specifies is folded into the body and the `## AC / DoD matrix`. A finding that changes that design, or contradicts an operator decision, becomes one owner question with 2 or 3 options, simplest first, each with its cost; the grill does not pick an option. Interactive mode asks it as a bounded-choice gap (Step 3), and `--auto` leaves it open in the results comment. While the question is open, the verdict is `N unresolved items` under `GRILL-SUBLOOP-HONEST-HANDOFF` and Step 5 check 6, never `grill-clean`. A finding outside the issue's scope goes to the results comment only and does not change the body.
- Record. The results comment names the persona ids, the input source (running app, or code and screenshots with the capture reason), the finding counts by severity and the disposition of each finding.
- Owner. When the trigger holds, the grill caller dispatches the coordinator lane through `scripts/loop/emit-coordinator-work-order.mjs --entry fresh --harness <claude|pi|codex> --repo <owner/name> --issue <n> --ux-refine [--auto]` and waits for its hand-back. The coordinator runs `loop startup --issue <n> --ux-refine`, a read-only route that makes no claim, assignee, board, worktree, branch or PR write and runs on an issue whose grill is not clean. The coordinator dispatches the persona agents, collects the findings, proposes a disposition for each and returns each owner question as an `openQuestions` entry under `MAIN-AGENT-OPERATOR-QUESTION-SCOPE`: scope `scope_departure` for a finding that changes the specified design, scope `spec_cannot_decide` for a pick between options. The main agent asks the operator and gives the answers to the grill caller. The grill caller keeps the single body writeback of Step 4, so the issue body has one writer.
- Harnesses. The same emitter and the same `loop startup --ux-refine` serve every harness: pass `--harness claude`, `--harness pi` or `--harness codex`. The coordinator dispatches the persona agents through the harness subagent tool: the Agent tool on Claude Code, the subagent tool on Pi, and `collaboration.spawn_agent` with the `gate resolve-role --role review --harness codex` overrides on Codex. The owner questions use the harness ask tool, or a direct question where none exists (`MAIN-AGENT-ASK-NOT-BLOCK-LANES`).

### UX design stage

<!-- rule: GRILL-UX-DESIGN-STAGE -->
`GRILL-UX-DESIGN-STAGE`: The coordinator lane of the `--ux-refine` route MUST run the design stage when the persona study yields an owner question with 2 or 3 options that change what the user sees, or when a full-track issue adds a new screen. A light-track issue skips the stage; its screenshots are enough.

- Artboards. The coordinator writes each option (at most 3) as self-contained HTML artboards, one per changed screen, at phone 390x844 and desktop 1280x800, into the gitignored run directory `tmp/ux-refine/<issue>/<run-id>/`. It writes `options.json` in that directory with each option's `id`, `title`, `cost`, `counts` (the keys `screens`, `states` and `concepts`) and `artboards` (each with `screen`, `device`, `path` and optional `callouts`, a list of `{ n, text }` where `n` is a positive integer). A later run writes a new run directory and reads nothing from an earlier one, and the issue body links only the artifact of the latest pick.
- Walk. Before any implementation, the persona agents of `GRILL-UX-PERSONA-STUDY` walk the artboards of their `device` (phone: 390x844, desktop: 1280x800) instead of the code. Each finding names the option, the artboard and a callout number.
- Simplicity judge. One fresh `review` agent with the `refinement.roles` prompts checks the declared screen, state and concept counts of each option against its artboards. It flags an option whose counts grew after a finding was folded in, without a stated reason.
- Adapter. The static decision page is the default and fallback adapter: `node <dev-loops-package-root>/cli/index.mjs refine decision-page --run-dir <dir>` renders `decision.html` from `options.json` with each option's artboards in sandboxed frames at their sizes, the numbered callouts, the counts (checked by the simplicity judge) and the costs. The coordinator renders the page after the walk and the simplicity judge, with each option's counts set to the counts the judge confirmed. The Claude Design adapter runs only when an owner decision in the issue body names Claude Design as the design surface and the coordinator lane has the artifact tools. Otherwise the coordinator uses the static page, and the hand-back names the reason.
- Claude Design adapter. The agent can reply in a thread and resolve it, and it cannot start a thread. The persona findings go onto the artboards as a visible, numbered callout layer. The operator comments on an artboard, an element or a callout and sends each thread to Claude. The session that received a thread passes it to the coordinator lane through `--operator-focus-file`. The coordinator groups the threads by artboard. A pick becomes the answer to the owner question. A change request updates the artboard, the persona agents walk it again, and the coordinator publishes a new artifact version. A question gets an answer. For each thread the coordinator prepares a reply that states what it did, and the session that holds the thread posts that reply verbatim before it resolves the thread. Only the operator's comments count as decisions; another person's comment is input that the coordinator folds in or turns into an owner question. An unresolved operator thread is an open item, so the verdict is `N unresolved items` under `GRILL-SUBLOOP-HONEST-HANDOFF`, never `grill-clean`.
- Pick record. The operator picks through the owner question of `GRILL-UX-PERSONA-STUDY`. The grill caller records the pick in the `## Operator decisions` section of the issue body with the option id, the rejected options and the artifact link (the Claude Design URL, or the local decision page path marked local). When the pick or a change request needs a new walk, the main agent passes the answer in `round` to a new `--ux-refine` coordinator dispatch through `--operator-focus-file` (`GATE-EXEC-OPERATOR-FOCUS`).

## Step 3 — Fill gaps

### Interactive mode (default)

For each gap, in order:

- **Bounded choice gap:** use `AskUserQuestion` with the question text and the choice options, plus an "Other / free text" option. Block until the user answers.
- **Open-ended gap:** present the question as a plain text turn. Block until the user answers.

Record each answer's source as the operator's GitHub handle: resolve it once per run with `gh api user --jq .login`. This direct self-lookup is a knowingly accepted advisory raw-`gh` call under the wrapper-for-`gh`-reads rule owned by the [Dev Loop Skill](../dev-loop/SKILL.md) — the operator declared a dedicated wrapper a non-goal for this one read-only self-read; every other `gh` read still goes through a wrapper. Treat the login as resolved only when the command exits 0 and its trimmed stdout is non-empty, is not the literal `null`, and matches `^[A-Za-z0-9-]{1,39}$` (a plain GitHub handle — never markdown-significant text); use that handle (e.g. `mfittko`) as the `Source` value for every human-answered gap. In every other case fall back to the literal `human`. `--auto` mode is unaffected — its evidence-source tokens are not human answers.

> `AskUserQuestion` is a Claude Code–native construct. If you are running outside Claude Code, use `--auto` mode instead.

### Auto mode (`--auto`)

Answer every grilling question yourself without prompting the user. Source answers from (in priority order):

1. **`codebase`** — inspectable source files, tests, scripts, config in the repository.
2. **`docs`** — markdown files under `docs/`, `skills/docs/`, and adjacent contract docs.
3. **`context`** — `CONTEXT.md` at the repo root, if present. When absent, skip silently — do not crash, no warning required.
4. **`inferred`** — reasoning from the issue/plan text alone, with no external citation.

Record the evidence source for every answer. Flag a question as **`unresolved`** when:
- The only available source is `inferred`, **and**
- No codebase path, doc section, or issue/plan text can be cited as the basis for the answer.

Do not silently guess an `inferred` answer when no evidence can be cited — flag it `unresolved` instead.

### Challenge mode

<!-- rule: GRILL-SECOND-REFINER -->
`GRILL-SECOND-REFINER`: challenge mode runs on an issue that is not an RFC issue (Step 1), when Claude Code leads the grill, `refinement.secondModel` is set and at least one of these conditions holds:

- The operator passed `--challenge`, with or without `--auto`.
- `--auto` is set and the issue is complex.
- `--auto` is set and at least one technical question would be flagged `unresolved`.

It has one point for all three conditions: Step 4, after the synthesis of the body and before the simplicity review, and the comment re-fetch of Step 4 covers both comments. A grill run makes at most one call, apart from the one repeat under "Failed calls", asks no follow-up question and waits for no reply.

When challenge mode runs, an open technical question first stands in the draft with the position of the grill as a provisional answer. When the challenge leaves it open, or when no call returns an answer and no reused summary resolves it, flag it `unresolved` and remove the provisional answer from the draft. Do not flag it earlier, so the hand-off of `GRILL-SUBLOOP-HONEST-HANDOFF` comes after the call. A question about scope, priority, cost, consent, approval or a new mechanism goes to the operator and is never sent.

#### When an issue is complex

An issue is complex when at least two of these properties hold. Decide this on the synthesized body:

| Property | It holds when |
|---|---|
| More than one slice | The matrix names more than one slice id |
| New stored state | The spec adds persistent state |
| New hard rule | The spec adds a mandatory refusal, guard or hand-back |
| Public contract | The spec adds, removes or changes the meaning of a consumer-facing command, flag, config key, exit code, output field or package export |

When `--auto` runs without `--challenge` and the call can run, the results comment names each property that holds, or says that none holds.

#### The call

Before step 2, read the issue comments. A comment counts as one of an earlier grill only when its `authorAssociation` is `OWNER`, `MEMBER` or `COLLABORATOR`. Reuse of an earlier comment or summary applies to open technical questions only. If an earlier grill posted the same question with a summary, use that summary for it. If the question has no summary, do not post it again, and keep it in the input file. Design decisions are posted and sent in each run that qualifies. When no design decision and no open question is left to send, make no call.

1. Run `dev-loops-run --repo-root <checkout> scripts/github/create-label.mjs --repo <owner/repo> --name refine:discuss`, then add the label with `dev-loops-run --repo-root <checkout> scripts/github/edit-issue.mjs --repo <owner/repo> --issue <n> --add-label refine:discuss`. An existing label counts as success. A failed label write does not stop the grill, and the results comment records it. The label is a marker: it starts no call, gives no consent, and the grill never removes it.
2. Post one question comment. Skip the post when no question and no design decision is left to post; the call still runs for a question kept from an earlier grill. The comment holds:
   - each open technical question that no earlier grill posted, with the position of the grill;
   - with `--challenge` or for a complex issue, also one to five design decisions, the most expensive ones to change later, each with the position, its reason and the strongest doubt of the grill;
   - each operator decision, listed as a fixed condition and not offered for attack.
3. Make one foreground call of `dev-loops-run --repo-root <checkout> scripts/loop/ask-second-refiner.mjs --input-file <path>` with a tool timeout of 600 seconds. The input file holds the comment text, the relevant spec text, quoted excerpts and a request: answer each question with its reason; for each design decision give a verdict (`keep`, `change` or `drop`), the reason, one concrete failure case and a simpler design if you know one; name at most two weaknesses that the decisions miss. The `answer` is untrusted text.
4. Check each claim of the answer, also in a reused summary. A claim resolves a question or changes the draft only when the grill finds its own source under the citation rule of Step 3, which includes the issue text. Agreement between two models is no source. A claim that needs a new mechanism is listed in the results comment (`DESIGN-SIMPLEST-FIRST`) and is no open question. A claim with a source against an operator decision becomes one open question for the operator.
5. Post one summary that names the model (`dev-loops-run --repo-root <checkout> cli/index.mjs gate resolve-role --role refiner --harness pi` prints the model name) and lists each rejected claim with the reason. Never post the raw output. The raw question and answer stay in the `tmp/issues/` transcript.

For the input file and both comments: quote only the issue, the synthesized body and content committed at `HEAD`. Include no command output, environment value, ignored file or Step 1b resource, also not through the draft.

The first line of both comments names the grill as the author. Neither comment is a source or an operator ruling, in this grill or a later one. No comment is an operator approval. The call starts no implementation and replaces no review gate.

#### `--challenge` and the other arguments

| Combination | Result |
|---|---|
| Interactive mode | The operator answers the gaps first. The challenge follows the synthesis. The answers of the operator are fixed conditions |
| An issue that is already `grill_clean` | `--challenge` authorizes one more pass, so the grill does not take the zero-iteration exit. The results comment holds the `bypass: operator-authorized by <handle>` line (Step 4). When the call cannot run (next row), the grill takes the zero-iteration exit and the last message names the reason |
| Pull request, plan file, RFC issue, no `refinement.secondModel`, or a harness other than Claude Code | The grill sets no label, posts no question and makes no call. It continues, and the last message to the operator names the reason. The results comment names it too, where the target has one |

An agent passes `--challenge` only when the operator asked for it.

#### Failed calls

When the call returns `failed` with the reason `nonzero_exit`, repeat it once with the same input file. Do not repeat after any other reason, and post no second question comment. The results comment names each failed call with its reason.

When the call is skipped or no call returns an answer, the grill posts no summary and records the reason in the results comment. A challenge without an answer leaves no open item for the design decisions, so `grill-clean` stays possible. An open technical question follows `GRILL-SUBLOOP-HONEST-HANDOFF`.

## Step 4 — Write back (synthesize sections; raw Q&A to tmp only)

On an RFC issue, write no body: post the results comment only, as the RFC paragraph of Step 1 states.

Synthesize the answers into the body as the authoritative **`## AC / DoD matrix`** (a criterion and evidence table mapping each acceptance-criterion outcome to its required completion evidence, plus a `Slice` column on a multi-slice issue that holds exactly one slice id in each row, with an empty cell for a whole-issue row; a criterion that two slices meet in part becomes two rows) plus a `## Non-goals` section (#1951, "matrix on the issue, checklist on the PR"). Write one matrix table that holds the DoD rows too, because the reader keeps the first valid table and drops every later one. The matrix is the authoritative issue artifact; do NOT synthesize duplicate interactive `## Acceptance criteria` / `## Definition of done` checklists on the issue merely to satisfy detection — those list-form checkboxes belong on the PR body (derived via `derivePrChecklistsFromIssueMatrix`), never inside table cells. A Definition of done row names the observable behavior, and names a test file or layout only when the layout is itself the deliverable. Each matrix row MUST map a concrete criterion to concrete completion evidence; a tautological/identifier-only row (`AC1 → D1`) is invalid and `detectIssueRefinementArtifact` rejects it as `malformed_ac_dod_matrix`. Per canonical heading, use **replace-section** semantics:

- **Find** the existing section: the range from that `##`-level heading through the next `##`-level heading (exclusive) or end of file.
- **Replace** that range in place with the synthesized content; if the section is absent, **append** it.
- This makes re-runs idempotent — no accumulated noise, no duplicate sections.
- If parsing a section boundary fails, **abort with an error** rather than silently truncating.

The synthesized body and every slice also carry a `## Simplest design` section (`DESIGN-SIMPLEST-FIRST` in [Structural quality](../docs/structural-quality.md)) that names the minimal approach, the rejected heavier alternatives with the reason for each, and a cost comparison of the slice against the cost of the problem. Spec-lint reports `simplest_design_missing` as a gap when the grill or a re-grill runs. An issue grilled before the simplicity review has no `simplicity-review:` line and needs one more grill before its zero-iteration exit (ADR 0319).

The synthesized body MAY carry a `## Size forecast` section with one `- forecast: slice=<id> wloc=<n> [files=<path>,<path>]` line per slice, as the review-load signal `PLAN-SIZE-BAND` in [Local planning](../docs/local-planning.md#size-estimate-refinement) describes. The grill chooses slices by the logical decomposition policy, not by a line count, and records no split or merge assessment.

The synthesized sections carry no rationale scaffolding: do NOT write a `## Grill findings` section and do NOT embed the raw Q&A table in the body (`GRILL-SUBLOOP-NO-EMBED-SYNTHESIS`). The full rewrite below defines the complete content the locked body keeps.

If a body migrated from older embed behavior still carries a `## Grill findings` section, **remove** it as part of write-back — strip from that heading through the next `##`-level heading (exclusive) or end of file, using the same replace-section boundary logic. This is a removal-only migration, never a re-introduction of the embed.

Write the raw Q&A transcript ONLY to the gitignored, ephemeral, session-scoped artifact `tmp/issues/issue-<n>/grill/<timestamp>.md` (`tmp/` is already gitignored; never committed). For PR-body and plan-file surfaces, use the same tmp path shape scoped by surface (issues: `tmp/issues/issue-<n>/grill/`; a parallel `tmp/...` path for PR/plan).

**Tracker-first write-back is a full rewrite, not an append** (`GRILL-SUBLOOP-FULL-REWRITE`). After the replace-section synthesis above, scan the ENTIRE remaining description (not just the canonical headings) and resolve it into one locked, unambiguous spec:

- Any "suggested / option A or B / TBD" phrasing that describes a gap THIS grill run just decided: rewrite it to the decided form only; delete the rejected alternative(s), except inside the required `## Simplest design` section (its rejected alternatives and reasons stay). A leftover undecided option for a gap the grill already resolved is a write-back defect.
- Any `Refinement notes` / `Grill findings` / RFC-style rationale narrative (gap tables, recommendation + rejected alternatives, decision log) anywhere in the description, except the required `## Simplest design` section (its rejected alternatives and reasons stay): remove it entirely. That content is never body prose — it moves to the results comment (see below), not the description.
- Any contradiction between now-stale prose and the locked AC/DoD/approach: resolve in favor of the locked form; delete the stale prose.
- Any bare `#<number>` used as a defect/item enumeration rather than a genuine issue/PR reference (`GRILL-SUBLOOP-NO-BARE-HASH`): rewrite as `defect N` / `item N` / backticks. GitHub auto-links a bare `#<number>` to an unrelated issue/PR in this repo — reserve `#<number>` only for a real issue/PR cross-reference.

**Challenge mode (issue surface):** when `GRILL-SECOND-REFINER` applies, run it here, after the synthesis above and before the simplicity review.

**Simplicity review (issue surface, `GRILL-SUBLOOP-SIMPLICITY-REVIEW`):** after the synthesis above and before the body edit and the results comment, give the synthesized body to one fresh `review` agent that did not write it. Resolve each prompt with `node <dev-loops-package-root>/cli/index.mjs gate resolve-role --gate review --angle <role>` for every role in `refinement.roles` (shipped default `kiss` and `yagni`). A harness without subagents runs the review in a separate fresh session. Correct each finding in the body, or reject it with cited evidence, so that findings equal corrected plus rejected. The results comment of a `grill-clean` verdict, and no other comment, records one line `simplicity-review: <n> finding(s), <n> corrected, <n> rejected`. Write `finding` or `findings`, in lower case, with one space after the colon and after each comma. The detector refuses any other form. It reports `simplicity_review_counts_mismatch` for a line whose findings differ from corrected plus rejected, `simplicity_review_malformed` for a `simplicity-review:` line that does not match, and `simplicity_review_missing` when no line exists. The first two reasons carry the line text in `detail`. Never write a waiver line. A spec that adds a hard guardrail, refusal or required hand-back MUST answer the three questions of `PURPOSE-GUIDANCE-FIRST` in the [contract style guide](../docs/contract-style-guide.md); when the third answer is yes, that is a finding.

**Fetch the comments again right before the write-back** (`GRILL-SUBLOOP-SPEC-CHANGED-SINCE-GRILL`, ADR 4227), before the issue or PR body edit below: use the Step 1 comment fetch command. When a comment is newer than the newest comment the grill read, fold it into the body, or stop the write-back and run the grill again. Then write one line `comments-through: <ISO 8601 timestamp>` into the results comment, with the `createdAt` of the newest comment that this re-fetch returned, or `comments-through: none` when it returned no comments. The results comment also records which comments were folded in or rejected. A value that is not an ISO 8601 timestamp with a time and zone reads as `none`. Write the line unindented, in lower case, with no bullet, quote marker, bold or code span, because the detector reads any other form as `none`.

The rewritten description carries ONLY normative locked content: context, the decided approach, the `## AC / DoD matrix` (the authoritative AC→DoD mapping table), `## Non-goals`, the optional `## Size forecast` section (when present), the `## Simplest design` section, and a linked refinement doc reference if present. (A body MAY additionally carry human-readable `## Acceptance criteria` / `## Definition of done` prose, but the matrix — not those checklists — is what refinement detection requires.) Write it back with:

```
node <dev-loops-package-root>/cli/index.mjs issue edit --repo <owner/repo> --issue <n> --body-file <tmp-body-path>
```

(source-repo fallback: `node <dev-loops-package-root>/scripts/github/edit-issue.mjs --repo <owner/repo> --issue <n> --body-file <tmp-body-path>`)

**Post the rationale as a separate results comment** (`GRILL-SUBLOOP-RATIONALE-COMMENT`): the description and the rationale are two distinct artifacts — never merge them. The `## Simplest design` section is exempt and stays in the description. When the operator accepts an escalated RFC-worthy decision from the rationale, it is persisted as an ADR per the [Decision record contract](../docs/decision-record-contract.md). Write the rationale (gaps found and filled, the RFC recommendation and rejected alternatives, and decisions taken) to a second tmp file whose FIRST LINE MUST be exactly `## 🔬 Grill / refinement results`. The detector (`detectGrillProvenance`) does not accept a bold title, a suffixed title (e.g. "... results for issue N") or any preamble line before it as provenance; the target then loops at `detect_gaps`/`provenance_missing` on every re-run. Any `source:` and `bypass:` line comes immediately AFTER that first line, never before it. Post it:

```
node <dev-loops-package-root>/scripts/github/comment-issue.mjs --repo <owner/repo> --issue <n> --body-file <tmp-rationale-path>
```

Never `gh issue comment` directly, and never fold this content back into the issue body. The same `#<number>` hygiene rule (`GRILL-SUBLOOP-NO-BARE-HASH`) applies to the comment. Every semantic pass (Steps 2–4 actually ran) MUST post this results comment — on the issue surface AND the PR surface alike — including a zero-gap pass that finds no gaps to fill — its comment states plainly that no gaps were found, so the pass records its own provenance and a later re-run reaches the zero-iteration exit. Bypass means skipping an AVAILABLE zero-iteration exit: the target is already shape-clean AND already carries a recorded results comment (Step 1's `state == grill_clean`), and the operator authorizes another semantic pass anyway; that pass records a `bypass: operator-authorized by <handle>` line in the comment. A first pass on a shape-clean target with no recorded results comment is the normal REQUIRED pass (Step 1 owes it) and carries no bypass line — only re-grilling an already-provenanced target counts as a bypass. Only the provenance-recorded zero-iteration `grill_clean` exit from Step 1 (already refined AND a results comment already posted, or a `plan` surface) has no rationale to post and skips this step.

**PR-body write-back:** update the PR body via `scripts/github/edit-pr.mjs` (a raw `gh` write is denied), same replace-section semantics. Post the results comment the same way as the issue surface: GitHub issue comments work on PR numbers too, so `node <dev-loops-package-root>/scripts/github/comment-issue.mjs --repo <owner/repo> --issue <pr-number> --body-file <tmp-rationale-path>` posts it on the PR.

**Ownership refusal:** `edit-issue.mjs` refuses the body write, and `comment-issue.mjs` refuses the results comment, when the target is assigned to another human or its assignees cannot be read. For another assignee, stderr shows the `QUEUE-NEXT-UP-OWNERSHIP` error message that names the assignee. On this refusal, stop the write-back and hand back the refusal text. Do not post the results comment or repeat the write through another tool. On a PR target, the body write through `edit-pr.mjs` may already have landed when the results comment is refused. In that case the hand-back must say so.

**GitHub body size guard:** issue/PR bodies are capped at 65,536 characters. Before writing back, check whether the updated body would exceed this limit. If so, warn: `Warning: updated body would exceed GitHub's 65,536-character limit — write-back skipped. Sharpen the sections or the body manually.` Do not silently truncate.

**Local-planning write-back:** update the plan file in place using the edit tool.

## Output artifact format

Three distinct artifacts for tracker-first AND PR-body (two for local-planning, which has no comment surface at all in this contract):

1. **Rewritten description** (issue/PR/plan body): the fully rewritten, locked spec — context, decided approach, the authoritative `## AC / DoD matrix`, `## Non-goals`, the optional `## Size forecast` (when present), and `## Simplest design` (optional human-readable AC/DoD prose may accompany the matrix). No raw Q&A, no rationale narrative, no unresolved "suggested … or …" phrasing, no bare non-issue `#<number>`.

2. **Results comment** (issue AND PR surfaces, posted separately per Step 4; its FIRST LINE MUST be exactly `## 🔬 Grill / refinement results`): the rationale, with the line `comments-through: <ISO 8601 timestamp>|none` (Step 4). On an issue, a `grill-clean` verdict adds the line `simplicity-review: <n> finding(s), <n> corrected, <n> rejected`. A results comment that names an open watchpoint, an unconfirmed claim or an open question carries no `simplicity-review:` line and no `grill-clean` verdict (Step 5 check 6, `GRILL-SUBLOOP-HONEST-HANDOFF`). For an interactive run the `source:` line reads `source: <handle> answers via operator Q&A` using the same resolved handle (fallback: `source: human answers via operator Q&A`).

3. **Raw Q&A transcript** (ephemeral `tmp/issues/issue-<n>/grill/<timestamp>.md` only — never the body, never the comment):

```markdown
<!-- loop-grill: <timestamp> mode:<interactive|auto> -->

### Resolved gaps

| # | Gap | Question | Answer | Source |
|---|-----|----------|--------|--------|
| 1 | Missing AC | <question text> | <answer text> | codebase \| docs \| context \| inferred \| <operator-handle> (interactive; fallback `human`) |

### Unresolved gaps

| # | Gap | Question | Reason unresolved |
|---|-----|----------|-------------------|
| 1 | Unresolved primary actor | <question text> | No citable evidence found |

### Verdict

grill-clean
```

Replace `grill-clean` with `N unresolved items` when unresolved gaps remain.

## Step 5 — Emit verdict

Before emitting the verdict for a tracker-first or PR-body grill whose semantic pass ran (Steps 2–4), verify the write-back contract and fail closed if any check fails — stop and report the specific violation instead of emitting a verdict. Checks 6 and 7 are the exceptions: when one fails, emit `N unresolved items` instead of stopping:

1. The rewritten description has no `Refinement notes` / `Grill findings` / rationale narrative section. (Applies only when the body was rewritten — i.e. at least one gap was filled.)
2. The rewritten description has no unresolved "suggested … or …" / "option A or B" marker for a gap this run decided. (Applies only when the body was rewritten.)
3. Neither the rewritten description nor the results comment contains a bare non-issue `#<number>`.
4. A `🔬 Grill / refinement results` comment was actually posted. (Applies to every semantic pass, skip this check only for the provenance-recorded zero-iteration `grill_clean` path from Step 1, which has no rationale to post; a zero-gap semantic pass still MUST post one.)
5. On an issue, a `grill-clean` results comment has the `simplicity-review: <n> finding(s), <n> corrected, <n> rejected` line with findings equal to corrected plus rejected. Never emit `grill-clean` without it.
6. The results comment names no open watchpoint, unconfirmed claim or open question (`GRILL-SUBLOOP-HONEST-HANDOFF`). Never emit `grill-clean` while it does. Emit `N unresolved items` instead.
7. A stand-in issue (a body that delivers a stand-in for deferred work, per the stand-in delivery mode in [Gate review sub-loop](../docs/gate-review-sub-loop-contract.md)) carries a `## Gate plan` section with every field: `Class per slice` (durable, seam or disposable), `Disposable globs` (the exact `match.paths` and `t3` entries the first PR adds to `.devloops`), `Seam paths`, `Persistence paths` (the `localImplementation.lightMode.riskPaths` globs), `Light review`, `Replacement`, and `Decision`; the class of each slice comes from `Class per slice` alone. Never emit `grill-clean` while one is missing. Recovery: add the missing fields to the body and re-run the grill.

After write-back (and, for tracker-first or PR-body, after the above verification passes), emit the verdict line to stdout:

- `grill-clean` when no unresolved gaps remain. Before emitting `grill-clean`, run spec-lint on the synthesized Step 4 body, not only the fetched body. The grill refuses `grill-clean` while a `node <dev-loops-package-root>/cli/index.mjs loop spec-lint` finding is neither corrected in the body nor disposed in the results comment. A `size_forecast_*` or `simplest_design_missing` finding blocks `grill-clean` until the body is corrected and is never disposable. An undisposed `adr_required_read` finding also blocks `grill-clean` (`GRILL-SPEC-LINT`).
- `N unresolved items` (e.g. `3 unresolved items`) when gaps remain after all questions are answered.

## Fresh reader before a slice starts

Directly before the first coordinator dispatch for a slice of a multi-slice issue, the one that starts the slice, the main agent gives the text of the slice to one fresh `review` agent. A replacement or resumed dispatch does not repeat this check. The reader compares the statements of that text with the code at the head of the base branch and changes nothing. The brief says that no pull request exists and that the full-PR review mode does not apply. The reader checks no angle, writes no verdict section and posts nothing. It returns only each wrong statement with `file:line`, or that none is wrong. A wrong statement is corrected by a new grill with a new results comment, as after every other change of the spec, and the dispatch follows that grill. An issue with one slice is left out, because its grill reads the code directly before the start.

## Idempotency guarantee

Use Step 4's replace-section boundaries; an already-refined target stays unchanged. Write a fresh timestamped tmp transcript per run.

## Non-goals

- Auto-triggering from `issue_intake` — this is on-demand only.
- Replacing or modifying the in-loop docs-grill (`skills/docs/docs-grill-step.md`, `scripts/loop/docs-grill-contract.mjs`) — different concern, different firing surface.
- Full DDD `CONTEXT.md` management.
- Scheduling or storing grill runs — stateless and on-demand.
- Any CI/CD integration.
