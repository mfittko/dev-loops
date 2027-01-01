# Local planning

Local-planning mode's [Plan-file Contract](#plan-file-contract), [Local-Planning Flow](#local-planning-flow)
and [Local-Planning Worked Example](#local-planning-worked-example). The
[Artifact Authority Contract](artifact-authority-contract.md) owns the model that selects
local-planning mode and the per-phase contract details.

## Plan-file contract

A plan file is the persisted markdown artifact that drives work in local-planning mode.

### Format

A plan file uses the phase-doc format under `docs/phases/` (for example, `docs/phases/phase-<n>.md`): a markdown document whose sections are level-2 (`##`) headings.

### Base authoring sections

A plan file carries these base sections when it is authored, before refinement adds acceptance criteria and a definition of done:

| Heading | Purpose |
|---|---|
| `## Status` | The current lifecycle state of the plan (for example, in progress, deferred). |
| `## Objective` | What the plan sets out to achieve. |
| `## In scope` | The bounded work this plan covers. |
| `## Explicit non-goals` | What this plan leaves out. |

Each base section has a non-empty body. Refinement is a later phase that adds acceptance criteria, a definition of done, and a per-phase size estimate; those are outside the base authoring contract this section defines.

### Size estimate (refinement)

Refinement (`scripts/refine/refine-plan-file.mjs`, `refinePlanFileInPlace` in `@dev-loops/core/loop/plan-file-refine-contract`) also writes a `## Size estimate` section, using the vocabulary of the PR size budget (`scripts/loop/check-size-budget.mjs`): `logicLoc` and `tier` (`default`|`t1`|`t3`). The refiner MAY supply `payload.sizeEstimate = { logicLoc, sourceFiles?, tier? }`. A missing estimate is unknown. `validatePhaseSizeEstimate` rejects only a present estimate with an invalid `logicLoc` (`invalid_size_estimate_loc`) or `tier` (`invalid_size_estimate_tier`); it never reads an invalid value as zero. A removed input field (`oversizeJustification`, `mergeAssessment`) is ignored.

<!-- rule: PLAN-SIZE-BAND -->
`PLAN-SIZE-BAND`: choose the smallest coherent change that can be reviewed and verified against an observable outcome. Each phase states that outcome, its real prerequisites, the acceptance evidence and how to revert or stop it, in the existing plan or issue. Keep the implementation with the tests, consumers, configuration, canonical instructions and generated assets that the change needs to work. A compatibility migration can be staged when each intermediate state works and has its own evidence. Split on independently valuable behaviors, separate policy decisions, distinct failure or rollback boundaries, or more review context than the reviewers can reliably cover. Keep tightly coupled edits together when a split would leave an invalid intermediate state. A line count never forces a split or a merge. The forecast is a review-load signal: `wloc` uses the `check-size-budget` formula (added code lines in full, removed code lines at `gates.size.deletionDiscount`, test lines at `testDiscount`; comment lines are not counted for code files, test files count all changed lines). A change above `softLoc` is reviewed under the escalated class and is subject to the `size_budget_human_approval` merge precondition that `ADR-TRIPWIRE-EARLY-SURFACE` names as the owner.

The grill and the refiner MAY write one `- forecast: slice=<id> wloc=<n> [files=<path>,<path>]` line per slice under `## Size forecast`; `files=` is optional. `loop spec-lint` flags only a forecast bullet that does not parse (`size_forecast_malformed`, `GRILL-SPEC-LINT`). The growth brake reads the forecast when present and skips with a warning when absent.

`scripts/refine/promote-plan.mjs` carries the `## Size estimate` section verbatim into the promoted PR's body when present.

### Validator

`scripts/refine/validate-plan-file.mjs` checks a plan file against the base sections above. The module `scripts/refine/_plan-file-validator.mts` exports a pure function `validatePlanFile(markdownText)` that returns `{ checker: "validate-plan-file", ok, errors }`, where each absent or empty-body base section contributes one entry with a distinct `missing_*` code. `ok` is `true` when every base section is present with a non-empty body.

The thin CLI accepts `--input <path>`, `--json`, and `--help`. The validation verdict is reported in the JSON payload; the process exits non-zero for argument or path errors (house style — see the [Validation Policy](validation-policy.md)).

### Optional front-matter (plan↔PR link)

A plan file may carry an optional leading YAML front-matter block — a `---` line, `key: value` lines, a closing `---` line — before its first heading. A plan without front-matter is fully valid. The only key the tooling reads or writes is `prNumber:`, the number of the draft PR a plan was promoted into. Promotion (`scripts/refine/promote-plan.mjs`) writes it; see [4. Promote to a single draft PR](#4-promote-to-a-single-draft-pr). The parser/serializer lives in the pure `@dev-loops/core/loop/plan-file-promote-contract` module.

## Local-planning flow

The operator sequence for one plan file, in the order the shipped helper scripts run. The flow applies under local-planning mode (`strategy: local-first`, the shipped default — see the contract's [Shipped default posture](artifact-authority-contract.md#shipped-default-posture)).

### Stages

| Stage | Helper script | Pure logic |
|---|---|---|
| Validate | `scripts/refine/validate-plan-file.mjs` | `validatePlanFile` (in `scripts/refine/_plan-file-validator.mts`; not a `@dev-loops/core` export) |
| Start | `scripts/loop/resolve-dev-loop-startup.mjs --plan-file <path>` | `evaluatePlanFileIntakeState` (`@dev-loops/core/loop/plan-file-intake-contract`) |
| Refine | `scripts/refine/refine-plan-file.mjs` | `refinePlanFileInPlace` (`@dev-loops/core/loop/plan-file-refine-contract`) |
| Promote | `scripts/refine/promote-plan.mjs` | `evaluatePromoteEligibility` / `buildPromotionPrBody` (`@dev-loops/core/loop/plan-file-promote-contract`) |

### 1. Author and validate the plan

Author a plan with the four [base authoring sections](#base-authoring-sections) and check it with the [Validator](#validator):

```
node <dev-loops-package-root>/scripts/refine/validate-plan-file.mjs --input docs/phases/phase-<n>.md --json
```

### 2. Start the local-planning session

Hand the plan to startup with `--plan-file` (mutually exclusive with `--issue`, `--pr`, and `--input`):

```
node <dev-loops-package-root>/scripts/loop/resolve-dev-loop-startup.mjs --plan-file docs/phases/phase-<n>.md
```

A main session starts the plan by emitting the coordinator work order with `scripts/loop/emit-coordinator-work-order.mjs --entry fresh --harness <claude|pi|codex> --repo <owner/name> --plan-file docs/phases/phase-<n>.md` and dispatching its printed `dispatchPayload` unchanged (`MAIN-CLAUDE-DISPATCH-MODEL`). The context carries the resolved path as `startup.planFile`, the unit is keyed by a hash of that path, and the coordinator runs the command above.

Startup validates the plan and threads an intake state onto its output. A plan with valid base sections and no refinement sections is `new_plan_needs_refinement`; the same plan once it also carries `Acceptance criteria` and `Definition of done` is `plan_refined_ready_for_promotion`. A base-valid plan that carries only one of the two refinement sections is reported as `ambiguous_fail_closed` with exit 0 and is not routed forward — the operator completes the missing section first. A plan that is missing/unreadable or fails the base validator makes startup fail closed (exit 1, no readiness bundle).

### 3. Refine in place and stop at the local human-review checkpoint

The refine step writes the refiner output back into the same plan file:

```
node <dev-loops-package-root>/scripts/refine/refine-plan-file.mjs --plan-file docs/phases/phase-<n>.md --payload <payload.json>
```

`refinePlanFileInPlace` appends the `Acceptance criteria`, `Definition of done`, `Size estimate`, `Coverage matrix`, and `Docs-grill findings` sections, then advances the intake state to `plan_refined_ready_for_promotion` and stops at the `local_human_review` checkpoint. The docs-grill runs as a step within refinement: each finding is classified with `classifyDocsGrillFinding` (see the [Docs-Grill Step](./docs-grill-step.md)) and the dispositions are recorded into the plan. The `Size estimate` rules are in [Size estimate (refinement)](#size-estimate-refinement). The step makes no GitHub or network call; the human reviews the refined plan before anything is promoted.

### 4. Promote to a single draft PR

Once the human approves the refined plan, promote it:

```
node <dev-loops-package-root>/scripts/refine/promote-plan.mjs --plan-file docs/phases/phase-<n>.md
```

Promotion is PR-first: it commits the plan doc and opens exactly one draft PR via the canonical PR wrapper, and mints no GitHub issue. It records the plan↔PR link bidirectionally — the PR body references the committed plan-doc path, and the plan's front-matter gains a `prNumber:` entry. When the plan carries a `Size estimate` section, its full body is carried into the PR body verbatim for the post-hoc `gates.size` budget. The committed plan doc is the spec-of-record; the draft PR enters the standard draft → pre-approval → human-merge flow. Promotion is idempotent: re-running on a plan that already carries `prNumber` resolves to `already_promoted` and opens nothing.

## Local-planning worked example

One plan file, `docs/phases/phase-42.md`, carried through every stage of the [Local-Planning Flow](#local-planning-flow) above. Each stage shows the same file's content as it evolves.

### Stage 1 — Authored

The operator writes the four base sections. The file at this point:

```markdown
# phase-42 plan

## Status

draft

## Objective

Add a `--dry-run` flag to the queue dispatcher so an operator can preview the
dispatch order without mutating the board.

## In scope

- Parse `--dry-run` in the queue dispatcher CLI.
- Print the resolved dispatch order and exit 0 without any board mutation.

## Explicit non-goals

- Changing the dispatch ordering algorithm.
- Any change to non-dry-run dispatch behavior.
```

Validation passes:

```
$ node <dev-loops-package-root>/scripts/refine/validate-plan-file.mjs --input docs/phases/phase-42.md --json
{ "checker": "validate-plan-file", "ok": true, "errors": [] }
```

### Stage 2 — Started (intake state)

Startup reads the plan and reports the intake state. With the four base sections present and no refinement sections yet, the state is `new_plan_needs_refinement`:

```
$ node <dev-loops-package-root>/scripts/loop/resolve-dev-loop-startup.mjs --plan-file docs/phases/phase-42.md
# ... startup output carries planFileIntakeState: "new_plan_needs_refinement"
```

### Stage 3 — Refined in place

`refine-plan-file.mjs` appends the refinement sections, the per-phase size estimate, the coverage matrix, and the recorded docs-grill findings to the same file, then stops at the `local_human_review` checkpoint. The file now reads (added sections shown):

```markdown
# phase-42 plan

## Status

draft

## Objective

Add a `--dry-run` flag to the queue dispatcher so an operator can preview the
dispatch order without mutating the board.

## In scope

- Parse `--dry-run` in the queue dispatcher CLI.
- Print the resolved dispatch order and exit 0 without any board mutation.

## Explicit non-goals

- Changing the dispatch ordering algorithm.
- Any change to non-dry-run dispatch behavior.

## Acceptance criteria

- `--dry-run` prints the resolved dispatch order to stdout.
- `--dry-run` performs zero board mutation (no Projects V2 writes).
- Exit code is 0 on a successful dry-run preview.

## Definition of done

- CLI parses `--dry-run`; unit test covers the parse path.
- A test asserts no board-mutation call fires under `--dry-run`.
- The queue docs note the flag.

## Size estimate

- Estimated logic LOC: 90
- Tier: default
- Source files: scripts/loop/run-queue.mjs

## Coverage matrix

| Item | Type | Status | Evidence | Notes |
|---|---|---|---|---|
| `--dry-run` prints dispatch order | AC | Unverified | pending implementation | |
| `--dry-run` performs zero mutation | AC | Unverified | pending implementation | |
| Exit code 0 on preview | AC | Unverified | pending implementation | |
| No-mutation test | DoD | Unverified | pending test | |
| Dispatch algorithm unchanged | Non-goal | Unverified | scope boundary | |

## Docs-grill findings

- [fix_in_place] (stale_reference) Queue docs example omits the new flag; add it on this branch.
```

The intake state for this file is now `plan_refined_ready_for_promotion`. The loop stops here for the operator to review the refined plan before promotion.

### Stage 4 — Local human-review checkpoint

The operator reads the refined plan, confirms the acceptance criteria and coverage matrix, and dispositions the docs-grill findings. No GitHub mutation has happened so far; the plan file is the only artifact. When the operator approves, the flow moves to promotion.

### Stage 5 — Promoted to a draft PR

`promote-plan.mjs` commits the plan doc, opens one draft PR, and writes the PR number back into the plan's front-matter. The file gains a leading front-matter block (the body is unchanged):

```markdown
---
prNumber: 1234
---
# phase-42 plan

## Status

draft

## Objective

Add a `--dry-run` flag to the queue dispatcher so an operator can preview the
dispatch order without mutating the board.

# ... base, refinement, coverage-matrix, and docs-grill sections unchanged ...
```

The PR body references `docs/phases/phase-42.md` as the spec-of-record and carries the plan's `Size estimate` section verbatim. No GitHub issue was minted. Re-running `promote-plan.mjs` on this file resolves to `already_promoted` and opens nothing.

## Relationship to other docs

| Doc | Relationship |
|---|---|
| [Artifact Authority Contract](artifact-authority-contract.md) | Canonical model that selects local-planning mode; owns the per-phase contract details this document's plan-file format, flow, and worked example implement. |
| [Validation Policy](validation-policy.md) | Owns the shared CLI verdict-versus-exit-code convention the plan-file validator follows. |
| [Docs-Grill Step](./docs-grill-step.md) | The in-loop grill that runs as a step within refinement. |
