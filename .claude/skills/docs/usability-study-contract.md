# Usability study contract

Canonical owner of the prose of the usability study rule catalog and of its provision and drive stages.

## Provision

`dev-loops-run --repo-root <checkout> scripts/loop/usability-provision.mjs --repo-root <checkout> (--pr <n> | --branch <name>)` provisions one tester. Each run creates a new worktree `tmp/worktrees/dev-loops/usability-<id>`, pins it to the PR head or to the branch head on origin, and boots the app with the `uiReview.run` recipe. A branch that origin does not have is refused. Push it first.

Testers share no data set. The recipe must keep the review database inside the worktree and set `uiReview.run.rowTeardown.withWorktree: true`. Without it the run stops before migration and boot, and its `recovery` names the fix. Testers run one after another.

Pass `--out <file>` to each run, with a new file every time. The driver and the teardown read it. Remove each tester before the next one starts:

`dev-loops-run --repo-root <checkout> scripts/loop/ui-review-teardown.mjs --repo-root <checkout> --provision-result <file> --confirm`

A stopped run also leaves a worktree. It needs the same teardown.

## Drive

The library `scripts/loop/usability-driver.mjs` exports `openUsabilityTester`. Before a browser opens, it checks that the start URL has the origin of the provisioned ready URL. A mismatch stops the drive and names the provisioned URL as the recovery. Redirects that the app starts are allowed. `login()` stops when `uiReview.login.loginUrl` does not have the origin of the provisioned ready URL. A login page on that origin may redirect to another origin.

Each tester has a persistent WebKit profile in `<worktree>/tmp/usability-profile`. A storage preflight writes and reads a 5 MiB IndexedDB Blob. A refused write or a full quota stops the drive with a clear message.

Each captured state is a viewport screenshot, never a full-page shot. Visibility claims rest on these screenshots. Each state also holds the `ui-review` artifacts, with the axe result in `axe.json`, and an accessibility snapshot in `aria.txt`. `aria.txt` holds typed input values in plain text, passwords included, so testers and the `uiReview.login` recipe use synthetic credentials only. When axe does not run, `axe.json` holds the reason, and the entry of that state in the `captures` list of `close()` holds it as `axeSkipReason`.

## Rule catalog

The data module `packages/core/src/loop/usability-rule-catalog.mjs` holds the ID, title and consumer-app flag of each shipped rule. Each rule below has a section under its ID. Every finding names a heuristic or a catalog rule ID.

The usability study route of [issue 3131](https://github.com/mfittko/dev-loops/issues/3131) has not shipped yet.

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
