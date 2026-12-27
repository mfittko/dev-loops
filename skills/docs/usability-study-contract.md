# Usability study contract

Canonical owner of the prose of the usability study rule catalog, of its provision, drive, tester, report and judge stages, and of the redesign spike hold point.

## Provision

`dev-loops-run --repo-root <checkout> scripts/loop/usability-provision.mjs --repo-root <checkout> (--pr <n> | --branch <name>)` provisions one tester. Each run creates a new worktree `tmp/worktrees/dev-loops/usability-<id>`, pins it to the PR head or to the branch head on origin, and boots the app with the `uiReview.run` recipe. A branch that origin does not have is refused. Push it first.

Testers share no data set. The recipe must keep the review database inside the worktree and set `uiReview.run.rowTeardown.withWorktree: true`. Without it the run stops before migration and boot, and its `recovery` names the fix. Testers run one after another.

Pass `--out <file>` to each run, with a new file every time. The driver and the teardown read it. Remove each tester before the next one starts:

`dev-loops-run --repo-root <checkout> scripts/loop/ui-review-teardown.mjs --repo-root <checkout> --provision-result <file> --confirm`

A stopped run also leaves a worktree. It needs the same teardown.

## Drive

The library `scripts/loop/usability-driver.mjs` exports `openUsabilityTester`. Before a browser opens, it checks that the start URL has the origin of the provisioned ready URL. A mismatch stops the drive and names the provisioned URL as the recovery. Redirects that the app starts are allowed. `login()` stops when `uiReview.login.loginUrl` does not have the origin of the provisioned ready URL. A login page on that origin may redirect to another origin.

Each tester has a persistent WebKit profile in `<worktree>/tmp/usability-profile`. A storage preflight writes and reads a 5 MiB IndexedDB Blob. A refused write or a full quota stops the drive with a clear message.

Each captured state is a viewport screenshot, never a full-page shot. Visibility claims rest on these screenshots. Each state also holds the `ui-review` artifacts, with the axe result in `axe.json`, and an accessibility snapshot in `aria.txt`. `aria.txt` and `snapshot.json` hold typed input values in plain text, passwords included, so testers and the `uiReview.login` recipe use synthetic credentials only. When axe does not run, `axe.json` holds the reason, and the entry of that state in the `captures` list of `close()` holds it as `axeSkipReason`. `capture(name, tab)` shoots a second tab that the tester opened with `page.context().newPage()`.

## Testers and reports

`/dev-loops:loop-usability <pr|branch> --flow <name> [--personas N]` runs a flow study. The [usability skill](../usability/SKILL.md) holds the procedure.

`dev-loops-run --repo-root <checkout> scripts/loop/usability-report.mjs brief --repo-root <checkout> --flow <name> --goal <text>` creates a new run directory under `<checkout>/tmp/usability/`. It holds `run-summary.json` and one tester input per persona. A tester input holds the persona, the goals, the rule catalog, the action words, the declared stubs and the report shape. It never holds the steps of a flow recipe.

The study runs every `refinement.personas` entry, `first-time-user` first and the others in list order. When the list has no `first-time-user`, the study adds the shipped entry. The persona id `judge` is reserved, and `brief` refuses a selection that holds it until the entry is renamed. `--personas N` only lowers the count, and `personasNotRun` in the run summary names the rest. A `phone` persona uses a 390x844 viewport and a `desktop` persona 1280x800. The first selected `desktop` persona also runs the zoom and root font size checks.

The action words are `reload`, `new tab`, `relaunch` and `fresh profile`. Each tester runs the goals on the candidate build and on the baseline build, the base branch. A tester at an even position in the run order of the study (second, fourth and so on) runs the baseline build first. Every other tester runs the candidate build first. The tester input names the order, so that learning in the first pass does not always favor the same build.

The tester returns its report, and `scripts/loop/usability-report.mjs write --run-dir <p> --persona <id> --input <p>` validates it and writes `reports/<id>.json`. A report holds:

- `persona` and the overall `outcome` (`pass` or `fail`).
- `tasks`: one entry per goal in goal order, with `task`, `outcome`, `rubric` and `baseline` (`outcome`, `rubric`, `comparison` of `better`, `equal` or `worse`, and `reason`). `comparison` states how the candidate compares with the baseline. A `rubric` rates `snappy`, `selfExplaining`, `noRedundancy`, `grouping` and each consumer-app rule ID, each with `rating` (`pass` or `fail`) and `reason`.
- `friction`: each with `severity` (`blocker`, `major` or `minor`), `description`, `quote` (exact UI text), `screenshot`, `environmentOnly`, and a catalog `rule` ID or a named `heuristic`.
- `hesitations`, `worked` and `environmentNotes`.

`friction`, `hesitations` and `worked` describe the candidate build. A problem of the baseline build goes into the baseline `reason` of its task. When the tester finds no way to a goal on the baseline build, the baseline `outcome` and each baseline rating of that task are `fail` with the reason 'found no way to this goal on the baseline'. Every hesitation, misreading and annoyance goes into `friction` with a severity. `hesitations` only lists the places where the tester stopped to think.

## Judge

One judge fans in. `dev-loops-run --repo-root <checkout> scripts/loop/usability-judge.mjs brief --run-dir <p>` writes `judge-brief.md`. It holds the goals, the rule catalog, the path of each tester report and the output shape. A missing or invalid tester report stops it.

The judge returns one JSON object:

- `findings`: each with `id`, `description`, `severity`, `testers` (persona ids), a catalog `rule` ID or a named `heuristic`, `state` (`confirmed`, `plausible` or `rejected`), `disputed`, `reason`, and `confirmedBy`, `screenshot` and `recheck` where they apply. A confirmed finding says how it was confirmed: `screenshot` or `recheck`. The judge re-checks each disputed blocker or major finding in the running app. Without a `recheck` text the output is refused. A disputed minor finding stays `plausible`.
- `clusters`: each with `id`, `title`, `findings` and one `route`. Every confirmed or plausible finding is in exactly one cluster. The route ranks the clusters by severity, then tester count, then id.
- `tasks`: per goal, `comparison` of `better`, `equal` or `worse` against the baseline, and `reason`.

A `route` has one `kind`: `existing-issue` (`issue`), `extend-issue` (`issue`, `extension`), `new-issue` (`title`, `draft`, `nonGoals`), `redesign-spike` (`reason`) or `deferred` (`reason`). A `redesign-spike` cluster holds a confirmed finding. The study files no issue.

## Run summary

`dev-loops-run --repo-root <checkout> scripts/loop/usability-judge.mjs write --repo-root <checkout> --run-dir <p> --input <p> --costs <p> (--pr <n> | --branch <name>)` validates the judge output, writes `judge.json` with the ranked clusters and completes `run-summary.json`. The costs file holds `tokens` and wall time in `seconds` for each persona and for `judge`. `tokens` is `null` when the harness reports no count. The summary adds `judgePath`, `costs`, `spikePath`, `hold` and `axeSkipped`. `axeSkipped` names each capture under `captures/` whose axe run was skipped, with its reason.

## Redesign spike and hold point

When a cluster routes to `redesign-spike`, `write` seeds `spike.md` in the run directory from the confirmed findings of those clusters, with the `Question`, `Approach` and `Findings` sections of the [spike mode contract](spike-mode-contract.md). A second `write` keeps an existing spike file and refuses one that lacks these sections. A second `write` also keeps the `set: true` entries that an earlier `write` recorded in `hold`. When the file already has a `Recommendation`, `write` adds no line. When a second output routes no cluster to `redesign-spike`, `hold` names the earlier spike and its line.

With `--pr`, `write` then adds the line `Design spike: <spike file path>` to the body of each issue that the PR closes, or that its `Refs #<n> [slice: <id>]` line names, through `edit-issue.mjs`. The path is relative to the checkout. A study without a linked issue writes no line. `edit-issue.mjs` refuses the body of an issue that is assigned to another person. An unclosed code fence in the issue body hides the line, so `write` does not add it. In these cases `hold` in the run summary says that no hold was set, and `spikePath` names the spike. A failed issue read or edit stops `write`; run it again. Both sides ignore a line inside a code fence.

While an issue body holds that line, `loop startup --issue` refuses to start implementation with the reason `open_design_spike`, also while the issue has an open linked PR. `loop startup --pr` and `--ux-refine` do not read the line. A `local-first` start from phase docs works offline: when the issue body cannot be read, it warns and starts.

To release the hold, complete the Recommendation of the spike, run `exit-spike` with `graduate` or `discard`, remove the line through `edit-issue.mjs` and run startup again. When the spike file is not reachable from the checkout that ran the study or from the one that runs startup, remove the line and record the reason in an issue comment. `exit-spike` makes no GitHub write, so the agent that runs the exit removes the line. The line is a plain agent-written marker and is no operator-owned line.

## Rule catalog

The data module `packages/core/src/loop/usability-rule-catalog.mjs` holds the ID, title and consumer-app flag of each shipped rule. Each rule below has a section under its ID. Every finding names a heuristic or a catalog rule ID.

The product audit of [issue 3131](https://github.com/mfittko/dev-loops/issues/3131) has not shipped yet.

A repository extends the catalog with the `usabilityRules` key of `.devloops`. The key holds rules only. Each entry has an `id` (lowercase letters, digits and hyphens) and a `title` that states the rule in one sentence. A config load refuses an `id` that the catalog already holds. The recovery is to rename or remove the named entry. A `usabilityRules` list in a higher config layer replaces the lower list whole. The shipped rules always stay.

```yaml
usabilityRules:
  - id: shop-finding-names-provider
    title: A finding about checkout names the payment provider on the screen.
```

Findings can cite a repository rule. A repository rule is not a consumer-app rule, and testers do not rate it.

A consumer-app rule describes how the studied app behaves. Testers rate it and judges cite it. Only `ux-instant-ui` and `ux-last-change-wins` are consumer-app rules. The route never writes product code.

### ux-named-heuristics

Full UX practice with named heuristics. Briefs, findings and verdicts apply Nielsen's 10 heuristics, the platform guidelines (Apple HIG for iOS), WCAG 2.2 AA, progressive disclosure, recognition over recall, error prevention, visible system status, and one primary action per state. When the right answer is unclear, the designer researches it. When a wrong guess would be costly, the designer asks the operator, with a recommendation first.

### ux-task-rubric

Rubric per task. Each tester rates each task pass or fail, with a reason, on four points:

- Snappy: no waiting and no unclear progress.
- Self-explaining: the next step is clear without help text.
- No redundancy: no repeated status, duplicate buttons or repeated text.
- Grouping: related functions sit together.

### ux-instant-ui

Instant UI, a consumer-app rule. Every user action shows its result at once from local state. Background jobs only persist and post-process. They never gate what the screen shows.

### ux-last-change-wins

The last change wins, a consumer-app rule. Writes send absolute values, go out one at a time per record in action order, and coalesce queued values to the latest one. On a revision conflict they apply the latest pending value again. The rapid-action test (rapid actions on a delayed network, the stored value equals the last shown value after a reload) becomes a handoff requirement in [issue 3229](https://github.com/mfittko/dev-loops/issues/3229).

### ux-accessible-standard-features

Accessibility without dropping standard features. Gestures, drag, icon buttons, overlays and inline editing stay where they are the standard pattern. Each gets an accessible equivalent: a keyboard and screen reader path, an accessible name and a visible focus. A design that removes a standard feature only for accessibility is a finding.

### ux-honest-baseline

Honest testers and a baseline. Testers report every hesitation, misreading and annoyance with a severity, and never praise or soften. Each tester also runs the same tasks on the current flow as a baseline. The judge reports per task whether the new design is better, equal or worse than the baseline.

### ux-variants

Variants when helpful. When the audit finds more than one sound structure, round 1 mocks 2 or 3 clearly different variants. [Issue 3229](https://github.com/mfittko/dev-loops/issues/3229) enforces this rule.

### ux-stand-in-ready

Ready for a stand-in. A spike's result fits the stand-in delivery mode of [issue 3210](https://github.com/mfittko/dev-loops/issues/3210). [Issue 3229](https://github.com/mfittko/dev-loops/issues/3229) enforces this rule.

### ux-simplicity

Simplicity is rule number one. This rule cites [DESIGN-SIMPLEST-FIRST](structural-quality.md). Complexity needs an explicit operator decision. [Issue 3229](https://github.com/mfittko/dev-loops/issues/3229) enforces the design-loop parts of this rule.
