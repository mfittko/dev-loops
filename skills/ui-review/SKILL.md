---
name: ui-review
description: >-
  Internal routed strategy behind `dev-loop` for the UI-review route — the
  "prove it in the running app" review sibling of reviewer/fixer. Drives the PR
  through five CLI stages (provision, drive, diagnose, report, teardown), each
  routed as a `loop ui-review-*` CLI subcommand.
compatibility: Skill for git+GitHub repositories. Requires gh auth.
allowed-tools: read bash
user-invocable: false
---

# UI Review

Before drafting or revising GitHub prose, read and apply the [GitHub prose contract](../docs/github-prose.md). When delegating authorship, give the author the contract's resolved path in the assignment.

`node <dev-loops-package-root>/cli/index.mjs loop startup --pr <n> --ui-review` selects `ui_review` to review the
running app from an isolated PR worktree. Orchestrate the five CLI stages below
in order, threading each result JSON into the next; there is no chaining helper.

The two browser-driving stages (`ui-review-drive`, and the `visual-grill-capture`
stage the loop-grill uses) launch headless WebKit through Playwright, an
optional peer dependency. Both stages load `@playwright/test` from the reviewed
worktree (`--repo-root`), never from the dev-loops install. Install it in that
worktree: `npm install --save-dev @playwright/test`, then
`npx playwright install webkit`. When the package or the browser binary is
missing, both stages stop with those instructions as the stop reason and carry no
failure entries. Thread `failures` onward, even on stopped results: runner-unavailable has none, while a missing recipe carries a `must-fix`. Diagnose never drops a failure; a setup gap must not become a PR defect. A drive that ran 0 steps (a stop, or a recipe that selects no flow) is incomplete: diagnose emits `driveIncomplete` with `ok: false`, and the report writes `UI drive incomplete: <reason>` as the first summary line with verdict `COMMENT`, never a clean `APPROVE`.

`@axe-core/playwright` is a separate opt-in
(`npm install --save-dev @axe-core/playwright`) for the computed-a11y artifact.
It is resolved from the reviewed worktree first, then from dev-loops. When
neither has it, `axe.json` holds a stated `{ skipped: true, reason }` (never a bare
`null`) and a11y findings lose their grounding. The drive also logs one stderr line `[ui-review-drive] <reason>` per run when axe is skipped.

The route's handoff envelope carries its stop rules and acceptance
self-validation (defined in `handoff-envelope.mts`): no product-code writes,
worktree-only, outward review stays pending/draft, and destructive migrations
must be acknowledged before they run.

## Provision + boot

Provision an isolated worktree for the PR head and boot the branch's app via
`node <dev-loops-package-root>/cli/index.mjs loop ui-review-provision --repo-root <p> --pr <n> [--out <p>]`
(source-repo fallback: `node <dev-loops-package-root>/scripts/loop/ui-review-provision.mjs --repo-root <p> --pr <n> [--out <p>]`; pure orchestration in
`packages/core/src/loop/ui-review-provision.mts`). It refuses the primary
checkout, runs the frozen install for the present lockfile (`bun.lock`,
`pnpm-lock.yaml`, `package-lock.json` or `yarn.lock`) when the lock differs or the
worktree has no `node_modules`, runs pending dev-DB migrations,
boots the app (output in `<tmpdir>/dev-loops-ui-review-pr-<n>-XXXXXX/boot.log`) and polls an HTTP
readiness probe. It fails closed to a stated stop
reason on: a primary-checkout target, a failed frozen install (`dependency install failed`, finding kind `dep-install`), a broken settings file on the reviewed branch (`run-recipe-unreadable`), a missing run recipe, a run-recipe `cwd`
that resolves outside the provisioned worktree, a destructive migration lacking
`--ack-destructive-migration`, a boot process that exits early (`boot-exited`,
with exit code and log tail), a `readyUrl` that already answers before boot
(`ready-url-in-use`, an earlier app still holds it), or a readiness probe timeout. Every bounded cap is
logged. The `ready-url-in-use` stop carries a `recovery`: run
`loop ui-review-teardown --repo-root <p> --provision-result <earlier provision --out file>` only while that file still
holds the earlier boot pid, then re-run provision with a new `--out` path. When the refusing run reused the earlier
`--out` path, it overwrote that file with this stop result, which has no boot pid; that case, like no earlier result
file, falls to stopping the process that serves `<readyUrl>`.

The dependency install stop also carries a `recovery` (read `depInstall.detail`, fix the cause in the worktree, remove that worktree's own `node_modules` so that the re-run installs again, re-run provision with a new `--out` path, and set `CI=true` on that re-run when the detail holds `ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY`); provision never sets `CI` itself.

Do not start the app in the shell, because provision starts it. A shell start meets the `COPILOT-FOLLOWUP-WAIT-TOOLS` deny or the `ready-url-in-use` stop.

Every stage (provision, drive, diagnose, report, teardown) accepts `--out <p>`. It writes the full result JSON
to `<p>` (creating the parent directory, overwriting an existing file) whatever a valid `--jq` or `--silent` selects. A syntactically invalid `--jq` or `--fields` stops the stage before it runs, so it writes no `<p>`. A filter that fails on the result exits 2 after the stage ran and `<p>` is written. Run a stage with
`--out <file> --silent` and pass `<file>` to the next stage's result flag (`--provision-result`,
`--drive-result`, `--diagnose-result`, `--report-result`). Every provision run, including a re-run on a reused
worktree, writes `--out` to a path no earlier run used. Do not use a shell redirect or a wrapper script.

A project declares the run recipe as `uiReview.run` in `.devloops`: a boot
`command`, an HTTP `readyUrl`, probe `readyTimeoutMs`/`readyIntervalMs`, an
optional worktree-relative `cwd`, and an optional `migrate` sub-recipe
(`statusCommand`/`applyCommand`, plus a `destructivePattern` guard). The guard
matches `destructivePattern` against the migration STATUS OUTPUT. The shipped
default detects only SQL-bearing status output (DROP/TRUNCATE/DELETE FROM). A
project whose status output lists migration identifiers or filenames MUST set a
`destructivePattern` matching its own status format (or emit the destructive
SQL/marker from `statusCommand`); otherwise the guard is inert.

Threat boundary: the run recipe is branch-controlled, and its `command` runs as a
shell command in the worktree. Every later stage treats a run recipe as
trusted-branch input.

## Drive

Drive the changed UI flows against the handed-off app URL via
`node <dev-loops-package-root>/cli/index.mjs loop ui-review-drive --repo-root <p> --app-url <url> --output-dir <p> [--changed-path <p> ...] [--out <p>]`
(source-repo fallback: `node <dev-loops-package-root>/scripts/loop/ui-review-drive.mjs ...`; pure
orchestration in `packages/core/src/loop/ui-review-drive.mts`). It authenticates
as the change's target role through the project's dev-login recipe, dismisses
declared interstitials, walks the selected flows and captures a step
screenshot + sibling `state.json` + `snapshot.json` + `axe.json` + `console.json` per step via `captureNamedUiState`. It fails
closed to a stated stop reason when it cannot authenticate, and drives nothing.

The stage records error responses (status <200 or >=400; 3xx redirects are not
flagged), request failures, page errors, server-log exceptions and step failures,
including errors the UI hides behind a success state. It emits ordered step
screenshots plus a structured captured-failures list that feeds the next stage.
A captured step-scoped error fails the drive closed. Every bounded cap (max
screenshots, screens skipped, the fixed no-retry policy) is logged.

A 401 captured before the success selector confirms the session is logged as a login-window diagnostic, and every later 401 is a must-fix.

Flow selection is a bounded heuristic over an explicit allowlist, never an unbounded crawl. The project declares the drive recipe (`uiReview.login`, `interstitials`, `flows`, `caps`, `serverLogPath`) as described in the [UI-Review Run/Auth Recipe Contract](../docs/ui-review-recipe-contract.md#uireviewlogin--dev-login-recipe).

### Light profile

A PR with a verified light-track grant (ADR 4190) can run the light profile in place of the flow walk:
`node <dev-loops-package-root>/cli/index.mjs loop ui-review-drive --repo-root <p> --app-url <url> --output-dir <p> --profile light --pr <n> [--repo <slug>] [--out <p>]`.
The coordinator or operator passes the flag; a grant never selects the profile. Before it launches a browser, the drive reads the grant (`readLightTrack`, `dispatch` boundary). Without one it stops with `ok: false`, `stopped: true`, the reader's `recovery` and no browser. The recovery is to run the drive without `--profile`. Pi and Codex hold no grant at this boundary and keep the full route.

The matrix is `uiReview.light` in `.devloops`: named `states` (`{ name, path }`), `viewports` and optional `locales` ([contract](../docs/ui-review-recipe-contract.md#uireviewlight--light-profile-matrix)). For each locale the drive opens one context with that `locale`, logs in once and captures every state at every viewport through a `goto` (the `{locale}` token in `path` is replaced). It ignores `uiReview.flows` and `--changed-path` and runs no step but `goto`. The result carries `coverage: { expected, captured, missing }`. A cell that a cap drops, a failed `goto` or a capture without a screenshot is `missing`, and a missing cell makes diagnose emit `driveIncomplete` (report: `UI drive incomplete:`, verdict `COMMENT`). The caps apply to each locale column (states fit `maxFlows`, viewports fit `maxStepsPerFlow`, states times viewports fit `maxScreenshots`). When cells are missing, shrink the matrix (states, viewports or locales) and rerun the drive. A cell dropped inside one locale column clears only when the states or viewports shrink.

Run the [vision template](../dev-loop/templates/ui-vision-review.md) over the captured named states, limited to the `layout-geometry` and `visual` lenses. The `reviewBrief` passed to the template names those two lenses and tells the reviewer to emit no `a11y` or `interaction` finding. The two fixed acceptance criteria are:

1. Every text in each captured state fits its container (no clipping, truncation, overflow or overlap).
2. Each listed state renders the change that the linked issue or PR describes.

Converge the findings with `loop ui-review-converge --input <file>`; the converge seam accepts the two-lens set. Submit with `loop ui-review-submit`. The summary file names the profile `light`, the coverage (captured of expected cells, each missing cell) and the two lenses that ran. A light converge outcome is never designer review evidence (ADR 0041).

## Diagnose + anchor

Map each captured failure to a source line and then to a PR diff anchor via
`node <dev-loops-package-root>/cli/index.mjs loop ui-review-diagnose --pr <n> --drive-result <p> [--repo <slug>] [--out <p>]`
(source-repo fallback: `node <dev-loops-package-root>/scripts/loop/ui-review-diagnose.mjs ...`; pure
mapping in `packages/core/src/loop/ui-review-diagnose.mts`). It reuses PR
state from `loop info --pr`, parses the top in-repo stack frame (skipping
`node_modules`/`gems`/`vendor` frames) and resolves the source `file:line` to a
diff anchor `{ path, line, side: RIGHT }` on the head. Findings sort by severity,
anchorability, kind, then source `file:line`, independent of wall-clock or input
order.

Only ADDED lines are anchor targets. A failure is NEVER silently dropped: one
with no source location, a file outside the changed files, a line off a changed
diff line, or an ambiguous file mapping is retained as a non-anchorable finding
with a stated reason, and the poster body-attaches it. Each finding references
the drive's final captured screenshot/state artifact when one exists (null
otherwise). That reference is one shared object across all findings, so a
Stage-4 consumer null-checks it and must not present it as proof of a specific
finding.

## Report

Produce a head-pinned PENDING PR review and self-contained screenshot artifact via
`node <dev-loops-package-root>/cli/index.mjs loop ui-review-report --pr <n> --diagnose-result <p> --html-output <p> [--repo <slug>] [--out <p>]`
(source-repo fallback: `node <dev-loops-package-root>/scripts/loop/ui-review-report.mjs ...`; pure
decisions in `packages/core/src/loop/ui-review-report.mts`). It reuses the
shared pending-review poster (`scripts/github/stage-reviewer-draft.mjs` +
`buildDraftReviewPayload`). Each anchorable finding becomes an inline comment on
its exact `{path,line,side:RIGHT}` anchor with the reproduced exception and a fix
direction. Non-anchorable findings stay in the review body. When a state has no
accessibility snapshot, the body holds one note with the count, the state
directories and each distinct reason once. The note does not change the verdict. The HTML artifact
embeds one labeled screenshot per named state (also with 0 findings), within the
existing data-URI size cap. The stage fails
closed when the diagnosed head is missing or the live head from `loop info` has
advanced since diagnose. It also refuses when the live head is unknown. Re-run
once `loop info --pr` returns the head.

The review defaults to pending/draft (no `event`); this stage never
auto-submits. A confirmed user-facing server error (a must-fix error-response /
server-log-exception) maps to `REQUEST_CHANGES` only when submit is authorized;
otherwise the review stays pending with the severity recorded. Submitting via the
events endpoint is a separate authorized action outside this stage.

`node <dev-loops-package-root>/cli/index.mjs loop ui-review-submit --pr <n> --head <sha> --review-id <id> --author <login> --summary-file <p> [--repo <slug>] [--confirmed-preview <sha256>] [--out <p>]`
is the sanctioned path to submit the pending review as a Comment, with an adjudicated
summary above the original report. The coordinator runs it without `--confirmed-preview`.
That call writes nothing and prints `previewBody` and `previewSha256`. The coordinator
hands back both and its own command line word for word. Only the main session asks the
operator through the question tool. After the operator approves the Comment event, the
main session reruns that command line with `--confirmed-preview <previewSha256>`
appended (the hand-back split of ADR 3878). The command refuses a changed head, a review
of another author, a review that is not pending and a body that carries an
operator-owned line. It re-reads the review after the submit and exits 1 with
`verification_failed` on a mismatch. It sends only the `COMMENT` event.

Order, for both profiles: submit the pending UI review with `loop ui-review-submit`, or discard it, before the next gate verdict post. A verdict post that meets the one-pending-review limit submits an own tool draft as a `COMMENT` review.

After a submit with `--confirmed-preview`, route the findings to a fixer:

- Inline findings are review threads. The lane re-runs `loop gate-coordination` and follows its `address_review_feedback` thread route, the `--threads-file` bullet of [Copilot PR follow-up, Step 6](../copilot-pr-followup/SKILL.md#step-6-async-watch-behavior), which replies to and resolves each thread after the fix push. On a draft PR, `loop gate-coordination` does not report these threads, so the lane takes the thread route directly.
- When the diagnose result has non-anchorable findings (`counts.nonAnchorable` above 0), or converge returned (vision or designer) findings, which have no inline thread and which the `--summary-file` must state, the lane emits one more fixer order with `emit-fixer-work-order.mjs --review-id <reviewNodeId>` after the thread pass, because gate coordination routes no human review body. `reviewNodeId` is in the `preview` and the `submitted` result.

GitHub calls on the Comment path, for the permissions of an approval step:

- Report: the `loop info` read, a secret gist (created through the GitHub API, off Claude Code only, without `--hosted-url`) and the pending-review POST with no `event`.
- Report with `--dry-run`: the `loop info` read only.
- Submit without `--confirmed-preview`: reads only.
- Submit with `--confirmed-preview`: the same reads, the `COMMENT` event and the read-back.

A Comment-only authorization covers the pending-review POST and the `COMMENT` event, because only the `COMMENT` submit publishes the staged review. A pending review is visible only to its author and approves nothing. Under a Comment-only authorization, run the report without `--submit-authorized`, which only records `REQUEST_CHANGES` guidance.

When staging is refused, hand the operator `htmlPath` and `reviewFile`, and run teardown with the report result file as `--report-result`. Teardown with `--confirm` also drops the drive's rows, removes the worktree and prunes a published gist, so first copy any artifact out of the worktree. When an approval step refuses the report command before it runs, rerun it with `--dry-run --out <p>`: that run writes the artifact and the review file and makes no GitHub write. When the poster fails inside the run, the report exits 1 with `ok: false`, `error` and `recovery`. GitHub may have accepted the POST, so check the PR for an own pending review before you rerun the report. If the result holds `hosting.gist`, rerun with `--hosted-url <gist URL>` and a new `--out` path, and keep the refused result for teardown, because only it names the gist.

The stage always produces a CSP-safe, fully inlined HTML artifact. The hosting path per harness and its fail-closed case are in [Artifact hosting (Stage 4)](../docs/ui-review-recipe-contract.md#artifact-hosting-stage-4). The review body links a hosted artifact when one exists and otherwise states the artifact is unhosted with the reason, so the review never blocks on hosting.

## Teardown + side-effect ledger

Teardown consumes prior-stage results and ALWAYS emits a side-effect ledger. Invoke
`node <dev-loops-package-root>/cli/index.mjs loop ui-review-teardown --repo-root <p> --provision-result <p> [--drive-result <p>] [--report-result <p>] [--row-manifest <p>] [--confirm] [--no-stop-app] [--out <p>]`
(source-repo fallback: `node <dev-loops-package-root>/scripts/loop/ui-review-teardown.mjs ...`; pure
decisions in `packages/core/src/loop/ui-review-teardown.mts`). When Stage 4
published a gist, pass its report result as `--report-result`. The gist id comes
from that file.

The destructive steps (dev-DB row drops, worktree removal, and pruning the
Stage-4 hosting gist named in `--report-result`) run ONLY with an
explicit `--confirm`. Without it, those steps are skipped and the ledger records
what remains. Stopping the app still runs because the loop itself started that
process. A null PID is never a blind kill, and win32 app-stop fails closed; in
both cases the ledger reports the process may still be running. Worktree removal
delegates to `scripts/loop/cleanup-worktree.mjs`, which refuses any path outside
the loop namespace.

The ledger enumerates migrations applied (applied-not-reverted), rows
created/dropped or left behind, the worktree path and whether it was removed, the
hosting gist and whether it was deleted, and the process status. A failed
kill/drop/removal/gist deletion is reported in the ledger and the
result's `errors` list.

Row drops follow the drive-session tagging and fail-closed rules in [The loop, in one pass](../docs/ui-review-recipe-contract.md#the-loop-in-one-pass). This stage MUST NOT guess which rows to drop.

## Non-goals

The teardown stage never rolls back the branch's dev-DB migrations by default and
never tears down a production DB. The stage does not auto-submit a review
without explicit authorization, publish to a production/non-dev posting target,
auto-fix the located defects,
pixel-diff for visual regression, run a cross-browser matrix, or touch a
production DB. It does not replace the product/eng `review` angle or the Copilot
gate.
