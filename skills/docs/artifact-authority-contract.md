# Artifact authority contract

Canonical owner for the artifact-selection model: whether a work item originates from a GitHub issue (tracker-first), a persisted markdown plan file (local-planning), or the sanctioned lightweight PR-body-as-spec path. Installed layouts read the same contract via [Artifact Authority Contract](../docs/artifact-authority-contract.md) from the installed skill directory. Other repo docs may summarize or link this contract, but they should not redefine it.

## Three-origin model

<!-- rule: ARTIFACT-TWO-TIER-EXCLUSIVE -->
<!-- The rule ID predates the three-origin wording below (it was written when the
     model was two-tier); retained as-is for ID stability, not renamed. -->
dev-loops supports three mutually exclusive artifact authority origins. Every work item MUST originate from exactly one authoritative artifact: a GitHub issue, a persisted markdown plan file, or — on the sanctioned lightweight path — the PR description itself as the spec-of-record (no committed plan artifact). Work MUST NOT originate from a PR (other than the sanctioned lightweight PR-body-as-spec path) or a direct local change unless explicitly requested.

The shipped extension default selects local-planning; see [Shipped default posture](#shipped-default-posture) below.
### Tracker-first

**GitHub issues are the authoritative artifact store.** Work originates from a GitHub issue. A linked PR is the execution artifact. GitHub is the canonical source of truth for issue identity, acceptance criteria, scope, and lifecycle state.

Artifacts:
- **Planning artifact:** GitHub issue (title, body, labels, assignees, acceptance criteria)
- **Execution artifact:** GitHub PR (linked to issue; created during implementation)
- <!-- rule: ARTIFACT-TRACKER-FIRST-NO-DUP --> **No local duplicate:** A tracker-first session MUST NOT create `docs/phases/phase-<n>.md` for the same session when a GitHub issue is the canonical spec
- <!-- rule: ARTIFACT-TRACKER-ISSUE-REFINEMENT-FLOOR --> A refined tracker-backed issue body MUST carry the authoritative semantic AC→DoD mapping **matrix** — a criterion and evidence table, with an optional `Slice` column, mapping each acceptance-criterion outcome to its required completion evidence — plus an explicit, non-empty `## Non-goals` section (#1951, "matrix on the issue, checklist on the PR"). Issue-side Acceptance criteria / Definition of done CHECKLISTS are NOT required for detection. The PR carries the derived self-contained list-form AC/DoD checkboxes (never a matrix/table on the PR, never checkboxes inside table cells). The deterministic predicate `detectIssueRefinementArtifact` (`@dev-loops/core/loop/issue-refinement-artifact`, via `detectAcDodMatrix`) validates the mapping table's PRESENCE and SHAPE fail-closed with distinct findings — `missing_ac_dod_matrix` (AC/DoD content present but no mapping table, including a checklist-only issue), `malformed_ac_dod_matrix` (a table that is empty, or identifier-only/tautological such as `AC1 → D1`), and `missing_explicit_non_goals` (#1866). The predicate checks completeness and shape only; loop-grill authors semantic correctness at refinement and reviewers verify it (the `pr-checklist` angle). A matrix row needs evidence that a reviewer can verify before the `pre_approval_gate` verdict; a condition that only the operator's merge-time approval or the gate's own verdict satisfies, a condition that gate coordination enforces (such as a designer review record, `skills/docs/ui-designer-review-loop.md`) and a condition evidenced only by a comment on an issue or a PR go on one prose line after the matrix, in the form `Merge conditions, outside the checklist: <conditions>.`, and never in a row. A row that holds the phrase "operator's size approval" or "gate evidence at the final head" renders as outcome prose and never as a checkbox. The grill writes a `Slice` column in the matrix of a multi-slice issue, with exactly one slice id in each row and an empty cell for a whole-issue row; a criterion that two slices meet in part becomes two rows. The readers still accept a list of ids in a cell (ADR 4639), so a present issue needs no new grill. `pr create`, `edit-pr --body`, `edit-pr --body-file` and `edit-pr --sync-checklists` render the Acceptance criteria and Definition of done sections and the Merge conditions line of the PR from the matrix: a slice PR gets the rows of its `[slice: <id>]` line, a closing slice PR also gets the empty-cell rows, and a `Refs` slice PR on a matrix with no `Slice` column, and any slice PR whose id no `Slice` cell names, are refused; a `pr-<N>` slice id renders every row. A matrix under a matrix heading may instead use the typed shape, an `Item` column and a `Type (AC/DoD/Non-goal)` column, and an optional `Evidence` column: an `AC` row renders its item as an acceptance criterion and its prose evidence as a Definition of done item, a `DoD` row renders its item as a Definition of done item, and a `Non-goal` row (or any other type) renders in neither checklist. The requirement extends the epic-only AC/DoD matrix contract (epic-tree-refinement-procedure.md) to all tracker-backed issues. A linked `tmp/refinement/*.md` doc satisfies the artifact check only when it actually resolves on disk (enqueue gate and draft-gate linked-issue path) and itself carries the matrix; the issue-less / PR-body spec path is unchanged.
  - **Migration (#1951):** the parser still extracts AC/DoD checklist content from existing issues, but a body carrying only checklists and no mapping matrix fails closed with `missing_ac_dod_matrix` and is re-grilled (loop-grill synthesizes the matrix). No compatibility alias for the obsolete checklist floor is retained. PR-side validation (`validateTrackerBackedPrBodySpec`) and the pre-approval unchecked-box block (`extractPrBodyUncheckedChecklistItems`) keep reading the PR's list-form checklists.

Key contract:
- GitHub issue state is authoritative — not local notes or chat context
- A linked PR is the single canonical follow-up artifact for the issue
- When an open linked PR exists, reuse it rather than opening another
- Follow-ups discovered while working a PR/loop are noted on the originating issue or PR body by default; a standalone issue is filed only when the follow-up is genuinely independent of the PR and outlives it (see [Sub-Issue Tree Contract](./sub-issue-tree-contract.md))
- Implementation may proceed through either the GitHub-first routed path or the local implementation strategy (see [Public Dev Loop Contract](public-dev-loop-contract.md) `targetPreference`)

### Local-planning

**Persisted markdown plan files are the authoritative artifact store.** Work originates from a local markdown plan file in the repo working tree, and no GitHub issue is required. The plan file stays uncommitted through authoring, refinement, and local review; promotion is the step that commits it (the helper sequence commits it as part of opening the PR). GitHub PRs carry review and merge while the plan file stays the canonical spec.

Artifacts:
- **Planning artifact:** Persisted markdown plan file (e.g., `docs/phases/phase-<n>.md`); its format and required base sections are defined in the [Plan-file Contract](local-planning.md#plan-file-contract)
- **Execution artifact:** Local branch and associated GitHub PR (created during implementation)
- **No GitHub issue:** The plan file replaces the issue as the canonical spec

Key contract:
- The markdown plan file is the canonical spec — not a duplicate of a tracker issue
- GitHub issues may still be used for tracking or linking, but the plan file is authoritative for scope and acceptance criteria
- A tracker-backed local implementation session (GitHub issue as canonical spec) is bound by [ARTIFACT-TRACKER-FIRST-NO-DUP](#tracker-first) above — see [Public Dev Loop Contract](public-dev-loop-contract.md) "Tracker-backed local implementation input-source contract"

### Lightweight (PR-body-as-spec)

**The PR description itself is the authoritative artifact store — no committed plan artifact.** This is a lightweight modifier on the local `--issue` path (`resolve-dev-loop-startup.mjs --issue <n> --lightweight`, `canonicalSpecSource: pr_body`), not a settings-level mode. The gate sequence is identical to the phase-doc path (draft → pre-approval fanout → detect-evidence → human merge); only the backing artifact differs.

Artifacts:
- **Planning + execution artifact:** the GitHub PR — its description is the spec, its diff is the execution
- **No committed plan doc:** no `docs/phases/*.md` is created for the session

Key contract:
- <!-- rule: ARTIFACT-LIGHTWEIGHT-BODY-INVARIANTS --> The PR body MUST carry the same invariants a durable spec would: **Objective/why, in-scope + explicit non-goals, testable acceptance criteria, definition of done, open questions/risks** — unconditionally, whether or not the work is tracker-backed. The `Closes #N` linkage (GitHub's other closing keywords count too) is conditional on artifact backing (operator ruling, issue #1210): REQUIRED when the work originates from a GitHub issue (`--issue --lightweight`), ABSENT BY DESIGN when the PR is the sole artifact with no backing issue (`--lightweight` alone, issue-less PR-first) — an issue-less PR body MUST NOT carry a closing reference to an issue that doesn't back it. `scripts/loop/validate-pr-body-spec.mjs` (`validatePrBodySpec` of `@dev-loops/core/loop/pr-body-spec`) validates these and fails closed with a distinct reason per violated invariant — `missing_closing_issue_reference` without the linkage in tracker-backed mode, `closes_wrong_issue` when an `--expected-issue` is given and doesn't match, `unexpected_closing_issue_reference` when a closing reference is present under explicit issue-less mode (`--no-issue`) — so the lightweight path's issue-tracking state never silently diverges from PR state (issue #1181).
- Unlike promotion (P4), where the PR body carries the committed plan-doc **path**, the lightweight PR body **is** the spec.
- The explicit `--lightweight` flag is the only deterministic trigger. A chore/fix commit type with no `--plan-file` and a small change is a manual signal to reach for the flag, not an automatic selector.
- <!-- rule: ARTIFACT-LIGHTWEIGHT-PLAN-FILE-EXCLUSIVE --> `--lightweight` MUST be rejected when combined with `--plan-file` (`--plan-file` commits a durable plan doc as the spec, `--lightweight` makes the PR body the spec). It composes with `--issue` (tracker-backed) or stands alone (issue-less PR-first, #1210 — gated on `localImplementation.lightMode` being enabled and the change staying within its threshold under the shared light-mode cap predicate `lightModeCapState` (weighted logic LOC against `maxLines`, non-doc file count against `maxFiles`), with a missing size outcome, a `block` size outcome or a failed changed-file read (`size_outcome_unavailable`) or a config-source edit failing closed (`config_source_touch`), unless `localImplementation.issueless` (#1349) sanctions issue-less PR-first at any change scope for consumers whose spec of record lives in an external tracker; review depth stays scope-driven — gate dispatch still resolves inline vs full fan-out from the light-mode threshold, and over-threshold PRs keep the full-PR Copilot round cap); it MUST be rejected when combined with any other mode flag (`--pr`, `--input`, `--spike`).
- Pre-approval acceptance-criteria verification reads the AC/DoD/invariants directly from the PR body rather than a linked issue body; see [Acceptance Criteria Verification](acceptance-criteria-verification.md).

### Mode selection table

| Mode | Canonical artifact | GitHub issue required | Settings value |
|---|---|---|---|
| Tracker-first | GitHub issue | Yes | `strategy: tracker-first` (`github-first` is a deprecated accepted alias) |
| Local-planning (shipped default) | Markdown plan file | No | `strategy: local-first` |
| Lightweight (PR-body-as-spec) | GitHub PR description | Conditional — `--issue` when tracker-backed; absent for issue-less PR-first (#1210), gated on `localImplementation.lightMode` + the shared light-mode cap predicate, or any-scope with `localImplementation.issueless` (#1349) | modifier: `--lightweight` (`canonicalSpecSource: pr_body`) |

`inputSource` further disambiguates local-first startup:
| inputSource | Meaning |
|---|---|
| `tracker` (default) | Local agent implements from the GitHub issue body; no phase doc created |
| `phase-docs` | Local agent implements from persisted phase docs (e.g., `docs/phases/phase-<n>.md`) |

## Settings mechanism

The repo's default artifact-authority posture is declared by `strategy`, set in `.devloops` at repo root and resolved against the layered config defaults:

```yaml
# .devloops
strategy: local-first     # local-planning (markdown plan file)
# strategy: tracker-first # tracker-first (GitHub issue required; "github-first" is a deprecated accepted alias)
inputSource: tracker      # spec source for local-first: tracker (issue body) or phase-docs
```

The `strategy` key declares the repo's default artifact-authority posture and sets the startup routing preference (`targetPreference`): `prefer_local` under `local-first`, `prefer_github_first` under `tracker-first`. The explicit startup input selects the authoritative artifact for a run: `scripts/loop/resolve-dev-loop-startup.mjs` takes `--issue` / `--pr` / `--input` / `--plan-file` (mutually exclusive); `strategy` does not force the artifact per invocation. `inputSource` is defined in the table above.

### Shipped default posture

The effective default for a consumer comes from the config-merge layering in `packages/core/src/config/config.mts`. Precedence, low to high:

1. `BUILT_IN_DEFAULTS` (frozen in `config.mts`) — `strategy: local-first`, the code-level fallback.
2. Extension-packaged defaults (`packages/core/src/config/extension-defaults.yaml`, loaded as the `extensionDefaults` layer) — `strategy: local-first`.
3. Repo-local legacy `.pi/dev-loop/defaults.*` — applied when present (the package no longer ships one).
4. Repo `.devloops` at repo root — the per-repo override, highest precedence.

The shipped default posture is therefore local-planning (epic #947, decision #7). A repo opts into tracker-first by setting `strategy: tracker-first` in its own `.devloops` (`github-first` is a deprecated accepted alias, normalized with a load-time warning). The old `.pi/dev-loop/settings.*` / `overrides.*` layers were removed at the v1.0.0 cut (ADR 0017) and are ignored.

### Explicit non-knobs

<!-- rule: ARTIFACT-STRATEGY-ENUM-FAIL-CLOSED -->
`ARTIFACT-STRATEGY-ENUM-FAIL-CLOSED`: The strategy enum MUST accept only `tracker-first` or `local-first` (plus the deprecated accepted alias `github-first`, normalized to `tracker-first` with a warning) and MUST fail closed on any other value (`packages/core/src/config/config.mts`). These are not valid artifact authority mode selectors:
- `strategy: copilot` — not a valid mode
- Free-form string values — MUST fail closed
- Omitting `strategy` from every layer — resolves to `local-first` from `BUILT_IN_DEFAULTS`

### Config load failure

<!-- rule: CONFIG-LOAD-FAIL-CLOSED -->
`CONFIG-LOAD-FAIL-CLOSED`: A config load error MUST NOT relax a gate decision. `loadDevLoopConfig` never throws. On an unknown key it drops the whole `.devloops` layer and returns `errors`. The loader error text names each unknown key and the running dev-loops version, and, for a key without a rename record, states that the key needs a newer dev-loops. Inside a dev-loops source checkout it also names the checkout `package.json` version. A key that a later release renamed also names the new key and the renaming release. A removed raw `gates.<gate>.mandatoryAngles` or `excludeAngles` key gets the angle-entry migration hint instead of the newer-dev-loops text. `configLoadFailure` in `@dev-loops/core/config` builds the shared outcome `{ reason: "config_load_failed", errors, unknownKeys, runningVersion, checkoutVersion }`. Startup returns it as `bundle.configError` inside the existing `needs_reconcile` kind. A CLI script row whose decision is `Fail closed: config_load_failed` exits non-zero with a CLI payload `{ ok: false, error, code: "config_load_failed", configError, recovery }`. Every other fail-closed row keeps the refusal shape its row names. A `config_load_failed` startup stops at its `nextAction`, and `loop build-envelope` refuses it with `config_load_failed`. Every script under `scripts/` and `cli/` that calls `loadDevLoopConfig` has exactly one row below. A conformance test fails on a caller without a row.

| Script | Decision on a config error |
|---|---|
| `scripts/loop/resolve-dev-loop-startup.mjs` | Fail closed: `needs_reconcile` with `configError` |
| `scripts/loop/detect-pr-gate-coordination-state.mjs` | Fail closed: `config_load_failed` |
| `scripts/loop/detect-copilot-loop-state.mjs` | Fail closed: `config_load_failed` |
| `scripts/loop/copilot-pr-handoff.mjs` | Fail closed: `config_load_failed` |
| `scripts/github/request-copilot-review.mjs` | Fail closed: `config_load_failed` |
| `scripts/github/report-head-declared-keys.mjs` | Fail closed: loads the PR head's own schema in the credential-less job on purpose, and a load error yields the empty key set |
| `scripts/github/write-gate-context.mjs` | Fail closed: `config_load_failed` |
| `scripts/github/_gate-round-cap.mjs` | Fail closed: `loadDevLoopConfigStrict` throws `config_load_failed` to its caller, so a broken `.devloops` cannot drop the round cap |
| `scripts/github/write-gate-findings-log.mjs` | Fail closed: `config_load_failed` |
| `scripts/github/resolve-angle-carry-forward.mjs` | Fail closed: `config_load_failed` |
| `scripts/loop/resolve-gate-dispatch.mjs` | Fail closed: `config_load_failed` |
| `scripts/loop/run-second-model-review.mjs` | Fail closed: no model call, `status: failed` with `internal_error`, stderr names the file and the repair, and the gate continues |
| `scripts/loop/ask-second-refiner.mjs` | Fail closed: no model call, `status: failed` with `config_load_failed`, stderr names the file and the repair, and the grill continues |
| `scripts/github/detect-checkpoint-evidence.mjs` | Fail closed: `config_load_failed`. Sole exception (ADR 0234): a head-only unknown key listed in `--head-declared-keys` is stripped and the head config reloaded, and only when `--head-declared-keys-sha` equals the evaluated head SHA (any other value yields the empty set); every other error still fails with `config_load_failed` |
| `scripts/github/emit-fanout-dispatch.mjs` | Fail closed: `config_load_failed` |
| `scripts/github/reconcile-draft-gate.mjs` | Fail closed: `config_load_failed` |
| `scripts/loop/emit-judge-work-order.mjs` | Fail closed: `config_load_failed` |
| `scripts/loop/build-handoff-envelope.mjs` | Fail closed: `config_load_failed` |
| `scripts/github/_ready-checks.mjs` | Fail closed: `config_load_failed` in the readiness list that `ready-for-review` and `pre-pr-ready-gate` run, plus the size budget block |
| `scripts/loop/judge-pass.mjs` | Fail closed: throws |
| `scripts/loop/spec-lint.mjs` | Fail closed: throws, so a broken `.devloops` cannot relax the size forecast bound |
| `scripts/loop/info.mjs` | Report read (`loadSettingsForReport`): the lane check reports only and makes no gate decision |
| `scripts/loop/consolidate-fanin.mjs` | Fail closed: throws with `--gate` |
| `scripts/github/upsert-checkpoint-verdict.mjs` | Fail closed: throws |
| `scripts/github/merge-pr.mjs` | Fail closed: refuses with `configError` |
| `scripts/lib/changelog-completeness.mjs` | Fail closed: throws |
| `scripts/github/withdraw-copilot-review-request.mjs` | Fail closed: throws |
| `scripts/github/probe-ci-status.mjs` | Fail closed: `loadDevLoopConfigStrict` throws, so a broken `.devloops` cannot settle a check-less head as success. The key is read from the checkout the watcher runs in and applies to any watched repository, so a malformed `.devloops` fails the watcher for every repository, not only opted-in ones |
| `scripts/github/verify-fixer-disposition.mjs` | Fail closed: `loadDevLoopConfigStrict` throws, so a broken `.devloops` cannot settle a check-less head as success |
| `scripts/github/pull-work-order.mjs` | Fail closed: throws on the role template lookup |
| `scripts/loop/check-size-budget.mjs` | Fail closed: outcome `block`, no waiver |
| `scripts/loop/emit-fixer-work-order.mjs` | Fail closed: refusal |
| `scripts/loop/claude-launch.mjs` | Fail closed: `fail()` |
| `scripts/claude/headless-dev-loop.mjs` | Fail closed: `ok: false` |
| `scripts/controller/coordinator-run.mjs` | Fail closed: no coordinator starts (`coordinator_not_started`) |
| `scripts/controller/commands.mjs` | Fail closed: `loadDevLoopConfigStrict` throws before a lane worktree is created for the target, so no coordinator starts and no merge step runs there |
| `scripts/loop/resolve-reviewer-role.mjs` | Fail closed: `ok: false`, and stderr names the file and the repair |
| `scripts/loop/emit-coordinator-work-order.mjs` | Fail closed: `ok: false` before materialization |
| `scripts/loop/detect-change-scope.mjs` | Fail closed: `config_load_failed` |
| `scripts/github/post-gate-findings.mjs` | Fail closed: `config_load_failed` |
| `scripts/github/close-gate-findings.mjs` | Fail closed: `config_load_failed` |
| `scripts/loop/provision-worktree.mjs` | Fail closed: `config_load_failed` before any copy or link. A broken file in the provisioned worktree goes on, because the lane that repairs it needs the worktree: a warning names the file and `.pi/agents` pins no model |
| `scripts/loop/ensure-worktree.mjs` | Fail closed: `config_load_failed` before the worktree exists |
| `scripts/loop/outer-loop.mjs` | Fail closed: `config_load_failed` |
| `scripts/loop/resolve-human-merge-only.mjs` | Report read (`loadSettingsForReport`): the Bash gate hook needs an answer, so a load error prints `true` and STOP-HUMAN-MERGE-001 holds |
| `scripts/github/create-pr.mjs` | Fail closed: `config_load_failed` before the create |
| `scripts/github/create-issue.mjs` | Fail closed: `config_load_failed` before the create |
| `scripts/github/comment-issue.mjs` | Fail closed: `config_load_failed` before a grill results post; a plain comment reads no settings |
| `scripts/loop/record-pre-pr-review.mjs` | Fail closed: `config_load_failed` |
| `scripts/loop/refresh-pr-base.mjs` | Fail closed: refuses before the merge and the push |
| `scripts/github/offer-human-handoff.mjs` | Fail closed: `config_load_failed` |
| `scripts/github/resolve-handoff-candidates.mjs` | Fail closed: `config_load_failed` |
| `scripts/github/resolve-tracker-local-spec.mjs` | Fail closed: `config_load_failed` |
| `scripts/loop/_loop-evidence.mjs` | Fail closed: library module that throws `ConfigLoadFailedError` to its caller |
| `scripts/loop/_pre-pr-review-record.mjs` | Fail closed: uses `loadDevLoopConfigStrict`, so a malformed `.devloops` makes the pre-PR review guard refuse |
| `scripts/loop/_internal-only.mjs` | Fail closed: uses `loadDevLoopConfigStrict` from the resolved repo root and throws `config_load_failed`, so no `internalOnly` verdict is produced from a broken `.devloops` |
| `scripts/loop/emit-worker-work-order.mjs` | Fail closed: `loadDevLoopConfigStrict` rejects invalid checkout configuration before the emitter pins the worker template or dispatches work |
| `scripts/loop/emit-gate-coordinator-work-order.mjs` | Fail closed: `loadDevLoopConfigStrict` rejects invalid checkout configuration before the emitter pins the gate-coordinator template or dispatches the round |
| `scripts/loop/conductor-monitor.mjs` | Report read (`loadSettingsForReport`): read-only monitor report |
| `scripts/loop/detect-agent-stall.mjs` | Report read (`loadSettingsForReport`): stall detection setting |
| `scripts/loop/inspect-run-viewer/server.mjs` | Report read (`loadSettingsForReport`): read-only viewer |
| `scripts/loop/loop-board.mjs` | Not a gate decision: display only; a config that does not load counts as `humanMergeOnly=true`, so the board shows the merge approval as the operator's decision |
| `scripts/loop/print-gates.mjs` | Report read (`loadSettingsForReport`): prints gate settings |
| `scripts/loop/round-causes.mjs` | Fail closed: `config_load_failed`, loaded with `loadDevLoopConfigStrict` from the repository root; not a gate decision, the checklist angle set only splits the retrospective report |
| `scripts/loop/run-post-merge-actions.mjs` | Fail closed: `config_load_failed`, no action runs |
| `scripts/loop/spec-context.mjs` | Fail closed: `config_load_failed` |
| `scripts/loop/ui-review-drive.mjs` | Fail closed: `config_load_failed` |
| `scripts/loop/ui-review-provision.mjs` | Fail closed: stop with `run-recipe-unreadable` before the dependency install |
| `scripts/loop/usability-report.mjs` | Not a gate decision: usability study personas and rules; a load error stops `brief` |
| `scripts/loop/ui-review-teardown.mjs` | Report read (`loadSettingsForReport`): cleanup must run while the reviewed branch's settings are broken |
| `scripts/loop/usability-driver.mjs` | Fail closed: `config_load_failed` |
| `scripts/loop/visual-grill-capture.mjs` | Fail closed: stop reason names the broken file and the repair, no browser starts |
| `scripts/refine/promote-plan.mjs` | Fail closed: `config_load_failed` before the first write |

The queue commands load the settings through `requireDevloopsSettings`: a load error ends them with `CONFIG_ERROR` and exit 2, and `sync-item-status` skips without a write. Two other callers go on: the board move after a merge skips each target with the error as its reason and the merge stays reported as merged, and the coordinator hand-back parks no card and writes one failure line.

Other reads of the settings files:

- `create-issue`, `create-label` and `edit-issue` read the label allowlist through `loadLabelAllowlist`, which refuses with `config_load_failed` before a label write.
- `resolve-validation` reads the `validation` block of the checkout file and of the default-branch file, and ends `incomplete` with a reason that names the file and the repair.
- `emit-worker-work-order` reads `validation.paths` through `readValidationPaths`, which refuses a broken file.
- Each command that loads the comment trust config reads the default-branch file and refuses with exit 3, naming the file and the repair.
- `inspect-run` is a report: it drops the Copilot evidence with the reason `config_load_failed`.
- `check-adr-tripwire` is a diff scan and loads no settings. It reads `decisions.triggerPaths` through the shared parser. Its change scans parse base and head text as YAML, and text that YAML rejects blocks with the path and asks for a decision record.
- `resolve-pr-conflicts` reads the `validation` block of the default-branch file after it resolves conflicts. A broken file refuses the verification and rolls the merge back, and the reason names the file and the repair.
- `detect-internal-only-pr`, `pre-pr-ready-gate` and `usability-provision` read the settings through a reader that has a row above, and give its answer.
- The internal-only checks of `merge-pr` and `request-copilot-review` treat a load error as not internal-only, so Copilot review stays required. A `merge-pr` refusal for `copilot_convergence` adds the load error. `request-copilot-review` loads the settings first and refuses a broken file.
- The board readers (`loadBoardConfig`, `loadStateColumnMap`) give the loader message, with the file and the repair, as their reason. `nonSuccessBoardColumn` gives its fallback, because each caller loads the settings first.
- Startup reads the `strategy` preference without the schema and ignores a broken file there, because its settings load refuses that file.
<!-- pi-only -->
- The Pi session start (`extension/index.ts`) is a report read: with a broken file, `.pi/agents` pins no model.
<!-- /pi-only -->
- The `gh` throttle interval (`packages/core/src/config/gh-settings.mts`) is a report read, because the throttle also runs inside the `gh` calls that repair a broken file.

The loader, the queue reader, startup and `readValidationPaths` choose one settings file for each base name: the first of the bare name, `.yaml`, `.yml` and `.json` that exists. A broken chosen file is refused and no later variant replaces it.

### CLI checkout delegation

<!-- rule: CLI-CHECKOUT-DELEGATION -->
`CLI-CHECKOUT-DELEGATION`: An installed `dev-loops` CLI MUST run the source checkout's CLI for the `gate`, `loop` and `pr` categories, so an older installed CLI cannot drop a newer `.devloops` key or decide a gate with stale code. `cli/index.mjs` walks up from the working directory to the nearest directory whose `package.json` is named `dev-loops` and that has `cli/index.mjs`. When that directory is not the running CLI's root, the CLI spawns `<root>/cli/index.mjs` with the same argv and working directory, sets `DEVLOOPS_CHECKOUT_DELEGATED=1`, forwards stdout and stderr, and returns the child exit status. A non-empty `DEVLOOPS_CHECKOUT_DELEGATED` disables delegation, so the checkout CLI never delegates again. The main worktree decides which tree is trusted (ADR 3920). The CLI and the `dev-loops-run` launcher apply one rule to each candidate directory of their walk-up. A candidate whose `.git` is a directory is a main worktree and is honored. A candidate whose `.git` is a regular file is a linked worktree. It is honored only when the main worktree of its repository has a `package.json` named `dev-loops` and a `scripts/` directory. The main worktree is the parent of the common git directory that the `commondir` file names inside `<gitdir>`, the git directory that the `gitdir:` line of the linked worktree's `.git` file points to, and the real path of its `.git` must equal that common directory. Every other candidate is skipped, for example a subdirectory of a worktree, a linked worktree of another repository, a tree outside git and a submodule. A skipped candidate gets one stderr line that names it, and the walk continues upward. The rule reads files only, and PR content cannot add or change a `.git` entry, so a PR of another repository cannot select the toolchain. A `gate`, `loop` or `pr` command inside an honored tree executes that tree's `cli/index.mjs` with the caller's environment, so the operator treats an honored tree as trusted code, the same trust `dev-loops-run` applies. The `dev-loops-run` launcher selects the nearest `dev-loops` checkout by its own entry criterion (a sibling `scripts/` directory, real path), so the two resolvers can pick different roots. The guard is removed from the process environment at CLI start, so grandchildren never inherit it. Other categories never delegate. When the installed and checkout versions differ, the CLI writes `[dev-loops] version skew: installed X, checkout Y; running <root>/cli/index.mjs (CLI-CHECKOUT-DELEGATION).` to stderr. When the checkout CLI does not start, the CLI writes `cli_version_skew: installed X, checkout Y; the checkout CLI did not start (<code>). CLI-CHECKOUT-DELEGATION refused to continue. Rerun: dev-loops-run --repo-root <root> cli/index.mjs <argv>` and exits 1. The `cli_version_skew` token names a start failure of the checkout CLI. It also appears when the installed and checkout versions are equal and only the roots differ. When the piped child output exceeds the wrapper buffer, the CLI writes `child_output_too_large` and exits 1.

## Priority levels

<!-- rule: ARTIFACT-PRIORITY-LEVELS -->
`ARTIFACT-PRIORITY-LEVELS`: An issue priority has one of four levels, and a level's meaning is the same in every repository:

- P0: a security defect, or a dead end with no solution. A solution is any sanctioned route that moves the work forward, including an operator decision, marker or command. A silent stall (a dead end nobody reports) is P0. A P0 issue takes the next free lane first, within `MAIN-AGENT-LANE-LIMIT` in the [main-agent contract](main-agent-contract.md).
- P1: a dead end with a solution, or an efficiency defect or lever as `RELEASE-MILESTONE-SAVINGS-FIRST` in the [release runbook](release-runbook.md) ranks it. It is fast-tracked ahead of feature work.
- P2: a normal defect or feature.
- P3: nice to have. It is a candidate for closing at triage.

Both P0 and P1 outrank feature work, within the order of `ARTIFACT-TRIAGE-START-ORDER`. A level does not decide milestone membership; the milestone rules `RELEASE-MILESTONE-SAVINGS-FIRST` and, for the 1.x line, `RELEASE-PATCH-LINE-SCOPE` in the [release runbook](release-runbook.md) own it. The top-level `.devloops` `priorities` key maps each level to a GitHub label name (default `prio:0` to `prio:3`). Readers resolve a label to a level only through `labelToLevel` with `resolvePriorities` in `packages/core/src/config/config.mts`; the model never infers a level. An independent judge sets the level in the triage verdict of `ARTIFACT-TRIAGE-START-ORDER`. A label that already exists stays, and the grill checks that the issue text supports its level.

## Triage and start order

<!-- rule: ARTIFACT-TRIAGE-START-ORDER -->
`ARTIFACT-TRIAGE-START-ORDER`: Work follows one order, from the filing of an issue to its start (operator, 2027-01-01). This section owns the order, and other contracts link it.

1. Check whether an issue exists.
2. When none exists, a judge decides whether the finding is severe enough to file.
3. A filed issue has a priority level, and an independent judge sets it. An issue that the operator asks for is filed at once, and the judge sets its level before the first automatic start.
4. No P3 issue starts automatically.
5. P0 is first. It takes the next free lane, gets one additional lane when none is free (`MAIN-AGENT-LANE-LIMIT`) and stops the merges of all other lanes. The reserved P1 lane of `RELEASE-MILESTONE-SAVINGS-FIRST` stays.
6. Then the earlier milestone goes first. Open milestones are ordered by their due date, milestones without a date follow and are equal to each other, and issues without a milestone come last.
7. Inside the same milestone, or between equal ones, the higher level goes first. Issues of the same rank follow the order on the board.

**The start check.** `loop startup --issue <n>` refuses an issue without an open closing PR before it writes anything, unless the issue may start. A `Refs` slice PR is no closing PR. A start by `--pr` continues existing work and `--ux-refine` is read-only, so neither is checked. The first matching row counts:

| Facts | Answer | Recovery |
|---|---|---|
| A start confirmation of the operator exists | eligible | none |
| A priority label or the verdict says P3 | `priority_p3` | Ask the start question and run `issue triage --confirm`. Without a `Yes` the issue waits in `Backlog`. |
| No verdict | `triage_needed` | Triage the issue. No operator step is needed. |
| The verdict says `refuse` or `duplicate` | `triage_refused` | Ask the start question and run `issue triage --confirm`. Without a `Yes` the issue waits in `Backlog`. |
| Every other case | eligible | none |

A failed read refuses with `triage_read_failed`, and a retry is the recovery. The offline `phase-docs` start warns instead. The conductor moves a `Next Up` card that is refused with `priority_p3` or `triage_refused` to `Backlog`.

**The verdict.** `emit-judge-work-order.mjs --triage-issue <n>` emits the judge order. It pins the title, the body and the level definitions, and leaves out the labels and the milestone. `issue triage --record --plan <planPath>` posts the verdict as one comment whose first line is its marker, and adds the label of the level to an issue without a priority label. An issue gets one verdict, and the oldest verdict of a trusted author (`GATE-REVIEW-COMMENT-TRUST`) counts. A later body edit does not void it. Triage an issue before its grill reads the comments, or after the grill posts its results comment. The checks prevent mistakes. They are no authentication.

**The operator yes.** Exactly two questions exist: `Approve start of <owner/name> issue #<n>?` and `Approve filing for <owner/name> of tmp/issue-drafts/<64-hex>.md?`. Each is single select with exactly the options `Yes` (description `Approve this action`) and `No` (description `Do not approve`) and no other option field. Ask one question in each call of the ask tool. On Claude Code the ask hook writes a signed record from an exact `Yes` and posts nothing. It records the filing question only while the named file of the main checkout hashes to its name. When the operator answered `Yes` and the hook reported nothing, update the main checkout or the plugin. Do not ask a question a second time before the ask hook is current. On Pi and Codex the session that received the answer writes the answer file `{ question, option, answer }` with the filled question, the option `Yes` and the operator's words. The words come from the question, or from a message that names the action and the issue. A session that cannot ask hands the printed question back, and a coordinator uses an `openQuestions` entry with the scope `operator_owned_line`.

**The start confirmation.** `issue triage --confirm --repo <owner/name> --issue <n> [--operator-answer-file <path>]` posts one comment whose first line is `<!-- dev-loops:operator-confirmation target=issue-<n> action=start -->`. On Claude Code it reads the signed record, and an answer file alone is refused. On Pi and Codex it reads the answer file. Only a comment of a trusted author (`GATE-REVIEW-COMMENT-TRUST`) counts. The confirmation stays valid for its issue, also beside a later verdict or P3 label, and covers the refill and the grill of that issue. Never write a confirmation marker by hand.

An operator instruction to start an eligible issue needs no question. When the issue has no verdict, or its level is P3, the start question replaces the judge, and the `Yes` is enough. Inside a queue run that the operator authorized, an eligible P2 issue needs no question and follows the order above.

The filing steps 1 to 3 and the P0 merge stop of step 5 are agent duties: no command checks them yet. The triage order for a draft comes with the slice `filing`. Until then the operator question of `MAIN-AGENT-FILING-BLOCKER-ONLY` in the [main-agent contract](main-agent-contract.md) decides whether an issue is filed, and the triage of the filed issue sets its level before its first automatic start. Steps 5 to 7 order the eligible issues. The command check of this order comes with the slice `order-check`, and until then the order is an agent duty: a pickup from `Next Up` follows the board position (`QUEUE-NEXTUP-SOURCE` and `QUEUE-LIVE-PICKUP-SOURCE` in the [projects queue contract](projects-queue-contract.md#queue-pickup-ordering)), and steps 5 to 7 govern which issues the orchestrator promotes to `Next Up`.

## Local-first plan-file flow

Under local-planning, one plan file moves through four stages: author and validate, start (intake), refine in place with the `local_human_review` stop, and promote to one draft PR. [Local-Planning](local-planning.md) owns the plan-file contract, the intake states, the refine and promote steps, and a worked example.

### Local-first noise profile (#953)

The shipped extension layer pairs local-first with a low-noise posture, in `packages/core/src/config/extension-defaults.yaml`:

| Key | Shipped value | Why |
|---|---|---|
| `strategy` | `local-first` | The shipped default posture (decision #7) |
| `autonomy.humanMergeOnly` | `true` | Local-first never auto-merges; a human always merges |
| `gates.postFindingsComments` | `false` | Gate findings already live on the PR as the round's verdict review; a second consolidated comment would only duplicate them |

`BUILT_IN_DEFAULTS` keeps the tracker-first value (`humanMergeOnly: false`); the extension layer sets the local-first values above. A repo `.devloops` can override any of them.

<!-- rule: SPEC-SLICE-PR-KEEPS-CLOSING-REF -->
`SPEC-SLICE-PR-KEEPS-CLOSING-REF`: A slice PR links its issue with the line `Refs #<n> [slice: <id>]` and has spec authority through the linked issue (the gate resolves `specSource: linked_issue`), or it keeps its closing reference (`Closes #N`) and carries a Non-goals line that reopens the issue after the merge. A `Refs #<n>` line without the slice line has no spec authority. See ADR 0342 (`docs/decisions/0342-slice-ref-spec-authority.md`). The spec context states this rule (`sliceLinkage`) when the extracted spec Non-goals hold a reopen line. The judge work order reads the PR body from the pinned gate-context `pr-body` read. It carries `sliceLinkage` and `sliceLinkageIssues` in its pinned work order only when that PR body holds exactly one closing reference, to an issue in this repository, and its number is named by a reopen line in the body or `--spec-file` Non-goals. `judge-pass.mjs` arms its coercion from the pinned `sliceLinkageIssues` alone: it coerces an `act` disposition whose `judgeFix` removes the PR's only closing reference to the issue a Non-goals reopen line names (a removal naming another issue number stays act) to `reject` and leads `judgeReason` with `closing_ref_kept`. Changing `Closes` to `Refs` is no judge remedy. The gate deferral release is the one tool path that turns a closing reference to the deferral target into a `Refs #N [slice: <id>]` line, and it applies to a non-last slice only, a PR whose body holds a Non-goals reopen line naming issue N: after the deferral comment on issue N is listed, `commentDeferredFindings` rewrites the PR body so it no longer closes issue N (ADR 3892). A PR that closes issue N with no such reopen line is the last slice and keeps its closing reference; `merge-pr` records its deferred findings on the milestone's release issue after the merge (ADR 4122, ADR 4362, `GATE-EXEC-DEFERRAL-RECORD` in `gate-fixer-contract.md`).

## dev-loops own mode

dev-loops runs **local-planning**: its repo-root `.devloops` sets `strategy: local-first` and `inputSource: tracker`. With `inputSource: tracker`, a local-first session implements from a supplied GitHub issue body (the issue is the spec source for that run); `phase-docs` switches the source to a committed plan file.

## Relationship to other docs

| Doc | Relationship |
|---|---|
| [Public Dev Loop Contract](public-dev-loop-contract.md) | This contract is the canonical entrypoint; artifact authority contract defines the artifact model it assumes |
| [Local Planning](local-planning.md) | Plan-file format (phase-doc format) and required base sections; operator sequence for the local-first flow (validate → start → refine → promote); and a worked example of one plan file evolving through every stage |
| [Spike-mode Contract](spike-mode-contract.md) | Time-boxed exploratory runs; a graduated spike emits a plan file that enters this local-planning tier |
| [Tracker-First Loop State](tracker-first-loop-state.md) | Defines the PR-level state machine for tracker-first PR workflows; that is execution state, separate from artifact authority |
| [Tracker Seam Contract](tracker-seam-contract.md) | Defines the `Tracker` provider interface/registry (issue #1408) — which provider backs "GitHub issue"; orthogonal to this doc's artifact-authority model |
| [Main Agent Contract](main-agent-contract.md) | Defines the delegation boundary; artifact authority defines which artifacts govern work |
| AGENTS.md | Repo constitution; cites the work-origin rule and points to this contract |
| [Dev Loop Skill](../dev-loop/SKILL.md) | Public entrypoint skill; cites the work-origin rule and points to this contract |

"Tracker-first" in `tracker-first-loop-state.md` means tracker-driven PR state transitions (a PR-level workflow contract), a separate concern from this artifact-authority model.

## Non-goals

- The `Tracker` provider interface/registry or multi-tracker support ([Tracker Seam Contract](tracker-seam-contract.md), issue #1408)
- Detailed PR-to-issue mapping ([Public Dev Loop Contract](public-dev-loop-contract.md))
- Changing the dev-loop startup resolver behavior
