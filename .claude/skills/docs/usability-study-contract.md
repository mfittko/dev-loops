# Usability study contract

Canonical owner of the prose of the usability study rule catalog.

## Rule catalog

The data module `packages/core/src/loop/usability-rule-catalog.mjs` holds the ID, title and consumer-app flag of each shipped rule. Each rule below has a section under its ID. Every finding names a heuristic or a catalog rule ID.

A repository extends the catalog with the `usabilityRules` key of `.devloops`. The key holds rules only. Each entry has an `id` (lowercase letters, digits and hyphens) and a `title` that states the rule in one sentence. A config load refuses an `id` that the catalog already holds. The recovery is to rename or remove the named entry.

```yaml
usabilityRules:
  - id: shop-one-cart
    title: A user has one cart on all devices.
```

A consumer-app rule describes how the studied app behaves. Testers rate it and judges cite it. The route never writes product code.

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
