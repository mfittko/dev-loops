# UI e2e scoping step

Canonical owner for **when the shared UI/mobile e2e loop is required**. Inclusion is **path-triggered and deterministic**. It does not depend on a human annotating the PR or a phase doc.

## Trigger: a changed page of `uiE2e.pages`

The repository sets the policy in `.devloops` (ADR 4760):

```yaml
uiE2e:
  pages:
    - "docs/articles/*.html"
    - "scripts/loop/inspect-run-viewer.m*s"
  checks: [viewer-smoke, article-smoke]
```

`pages` holds repo-relative patterns in the form of `validation.paths`. `checks` holds CI check names. Both lists are required and hold at least one entry. A changed path that matches `pages` needs a passed browser test for the PR head. A repository without the key has no browser test requirement.

The base branch of the PR owns both lists, so a PR cannot change its own requirement. Without a base branch name, the settings of the checkout apply. The designer review has its own fixed paths and does not depend on this key ([UI designer review loop](./ui-designer-review-loop.md)).

In dev-loops, `uiE2e` lists the deck and article pages, the three Simulator files that those articles load and the inspect-run viewer source.

## Register the page in a suite

The gate holds no page registry. In dev-loops, `test/contracts/ui-e2e-pages-contract.test.mjs` checks that each file that matches `uiE2e.pages` has:

- a browser suite in the first matching rule of `validation.paths`;
- a job in `.github/workflows/ci.yml` that is named in `uiE2e.checks` and runs that suite;
- a change trigger, so that a change of the page alone turns that job on.

The test runs on the PR head, so one PR can add a page and its suite. The suites come from the shared registries:

- decks: `DECK_REGISTRY` in `test/playwright/harness/deck-fit-harness.mjs` (served from `docs/presentations/<deck>`) with a thin spec calling `defineDeckSuite`.
- ordinary prose articles: `ARTICLE_REGISTRY` in `test/playwright/harness/deck-fit-harness.mjs` (served from `docs/articles/<file>`) with a thin spec calling `defineArticleSuite` (shared fit/CSP/no-horizontal-scroll assertions, minus the deck's per-section named captures).
- original Simulator pages (`simulator.html` and `simulator-overview.html`): the same `ARTICLE_REGISTRY`, with thin specs calling `defineSimulatorSuite` in `test/playwright/harness/simulator-harness.mjs` (shared fit/no-horizontal-scroll and interaction assertions on desktop and mobile). These preserved teaching pages intentionally retain their inline runtime rather than being CSP-locked prose articles; their runner does not assert CSP.
- the viewer: `VIEWER_REGISTRY` in `test/playwright/harness/inspect-run-viewer-harness.mjs`.

## Fail-closed semantics

The check is a gate precondition in `evaluatePrGateCoordination` (`packages/core/src/loop/pr-gate-coordination.mts`), separate from the mergeability and retrospective preconditions.

- **Changed page, checks did not pass for this head** (`uiE2ePassed` is `false`/unknown): the gate blocks with `nextAction: run_ui_e2e_suite`. The reason names the changed pages, the check names and `uiE2e`.
- **No matching path, or no `uiE2e` key:** the gate passes through.
- **Base settings that cannot be read or do not load:** for an open PR with changed files, `detect-pr-gate-coordination-state` refuses with `config_load_failed`. Fetch the base branch or repair its settings, then run the command again.

The detect layer reads the changed-file set from the `files` of the pull request read and derives `uiE2ePassed` from the counted checks named in `uiE2e.checks` (see [Replaced workflow runs](copilot-ci-status-contract.md#replaced-workflow-runs)). Every counted one must be `SUCCESS` or `SKIPPED`. If none is counted, the value is unknown and the gate fails closed.

The dev-loops CI jobs are path-conditioned by the `changes` job:

- `viewer-smoke`: inspect-run viewer spec and UI review drive spec (triggered by the viewer source set, the drive spec, the two drive modules, the two viewer harness files and the WebKit action in `.github/actions/playwright-webkit/`).
- `deck-smoke`: every registered deck fit spec (triggered by `docs/presentations/**` and the deck specs/harness/configs).
- `article-smoke`: every registered article fit spec (triggered by `docs/articles/**` and the article specs/harness/configs).

## Verifying a UI change: render and look, but don't persist ad-hoc checks

When you change a rendered artifact's layout, **verify it visually before merging**. Render the built page and inspect real geometry at desktop and mobile widths: `getBoundingClientRect` for edges and widths, and a full-page screenshot to look at it. This intermediary e2e pass is a required *verification strategy*. A layout claim is credible only once it is measured against the rendered page.

Do not persist these checks. The shared suites are the registered coverage: `defineArticleSuite`/`defineDeckSuite` retain fit/CSP assertions for ordinary prose articles and decks; the two original Simulator pages use `defineSimulatorSuite` for shared fit/no-horizontal-scroll and interaction coverage, without CSP assertions. Do not grow these suites with one-off pixel or alignment assertions for a single fix. Use a throwaway script to render, measure and screenshot while iterating, then drop it.

## An assertion must be able to fail on the defect

Before trusting any UI assertion, confirm it **fails on the defect**. Run it against the broken layout, or inject the defect (for example shift one block's left edge) and check that the assertion goes red. An assertion that cannot fail on the bug it names is not coverage. Prefer asserting the invariant that defines "correct" (for example all content blocks share one left edge within tolerance) over a correlated proxy.

## Non-goals

Not always-on screenshot testing; not mandatory multi-browser. The criterion is only the path patterns of `uiE2e` and the passed checks.
