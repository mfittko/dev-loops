# Tracker-First Story-to-PR Contract

Canonical owner for the adapter-agnostic MVP contract for the tracker-first
story-to-PR workflow in `dev-loops`, and for the tracker-first loop state
machine (#449).

**MVP invariant: one tracker work item → one GitHub PR.**

Implementation for each:

| Component | File |
|---|---|
| PR-level state machine (story-to-PR) | `packages/core/src/loop/tracker-pr-state.mjs` |
| PR-level CLI detector | `scripts/loop/detect-tracker-pr-state.mjs` |
| Loop state machine (tracker-first) | `packages/core/src/loop/tracker-first-loop-state.mjs` |
| Loop state CLI detector | `scripts/loop/detect-tracker-first-loop-state.mjs` |
| Loop state contract doc | this file |
| Entrypoint briefing | `skills/docs/entrypoint-strategies.md#tracker-first` |

## 1. Artifact Subset and MVP Invariant

| Artifact | Role in this slice |
|---|---|
| One tracker work item (story, task, or bug) | Planning artifact; source of truth for work identity and planning state |
| One GitHub PR | Execution artifact; source of truth for lifecycle, review, CI, and merge facts |
| PR review / CI / merge facts | Observable from GitHub; feed reverse-sync decisions |
| Epic / PRD reference | Optional linked metadata only; no roll-up or automation in this slice |
| ADR / RFC reference | Optional linked metadata only; no decision-sync in this slice |

<!-- rule: TRACKER-ONE-ACTIVE-PR -->
For any single tracker work item in scope, there MUST be at most
one active GitHub PR at a time. Multi-PR workflows and roll-up automation
are out of scope for this slice.

## 2. Source-of-Truth Ownership

| Domain | Owner | Examples |
|---|---|---|
| Work-item identity and planning hierarchy | Tracker | Item ID, title, description, priority, assignee, epic link |
| Tracker-native workflow state | Tracker | In-progress, blocked, done/completed, and any tracker-specific sub-states |
| PR lifecycle facts | GitHub | Draft / ready-for-review, open / merged / closed, branch, head SHA |
| PR review and CI facts | GitHub | Reviewer assignments, review states, check-run results, merge status |
| Decision content | ADR / RFC artifacts (when linked) | Architecture decisions and RFCs referenced from PR body |
| PR projection and reverse-sync logic | `dev-loops` | Title/body/label generation rules, state mapping, sync triggers |

`dev-loops` **does not** become the canonical owner of any business fields.
It provides projection and sync logic only.

## 3. PR Projection Contract

PR creation and the PR body skeleton are owned by `LOCAL-PR-CREATE-CANONICAL` in [Local implementation](../local-implementation/SKILL.md). Epic, PRD, ADR and RFC references appear in the PR body as links only.

## 4. Reverse-Sync Contract

The following table defines the canonical reverse-sync contract. The caller that
applies an action maps its canonical name to tracker-native field updates, outside
the `Tracker` adapter.

### 4.1 Canonical State Table

| Lifecycle state | `reverseSyncAction` | Tracker effect |
|---|---|---|
| `ready_no_pr` — tracker item exists, no PR exists yet | `none` | No automatic mutation. Tracker-native readiness remains tracker-owned and is outside this snapshot-only helper. |
| `draft_pr_open` — draft PR created or open | `set_in_progress` | Tracker moves to in-progress (or nearest equivalent) |
| `pr_reviewable` — PR marked ready for review | `set_reviewable` | Tracker moves to reviewable / in-review (or nearest equivalent) |
| `pr_merged` — PR merged | `set_done` | Tracker moves to done/completed terminal state |
| `pr_closed_unmerged` — PR closed without merge | `none` | No automatic terminal transition; report to user; human decision required |
| `no_tracker_item` | `none` | No tracker item to update |
| <!-- rule: TRACKER-BLOCKED-FAIL-CLOSED --> `blocked_needs_user_decision` | `none` | An unexpected or contradictory snapshot MUST stop and report; the helper MUST NOT apply an automatic tracker update |

Each PR lifecycle event (draft PR creation, ready-for-review conversion, merge, close without merge) maps to the row of the state it enters and applies that row's action.

### 4.2 Action Mapping Guidance

The caller that applies an action maps the four canonical action names to the tracker's native API:

| Canonical action | Caller responsibility |
|---|---|
| `set_in_progress` | Move item to the tracker's in-progress equivalent (e.g. "In Progress" column, status field, or state transition) |
| `set_reviewable` | Move item to the tracker's in-review / reviewable equivalent |
| `set_done` | Move item to the tracker's done/completed terminal state |
| `none` | No tracker mutation |

## 5. State Machine

Tracker-owned selection/readiness is a precondition that this snapshot does not encode. The tracker actions per state are in §4.1.

### 5.1 State Definitions

| State | Meaning |
|---|---|
| `no_tracker_item` | No tracker work item was found; lifecycle cannot proceed; report and stop |
| `ready_no_pr` | Tracker item exists and no PR has been created yet. This helper does not infer tracker-native readiness beyond that no-PR fact. |
| `draft_pr_open` | Draft PR exists; tracker should reflect in-progress |
| `pr_reviewable` | PR is open and not draft; tracker should reflect reviewable / in-review |
| `pr_merged` | PR has been merged; tracker should be moved to done/completed |
| `pr_closed_unmerged` | PR was closed without merge; no automatic tracker transition |
| `blocked_needs_user_decision` | Unexpected or contradictory state; requires explicit user decision |

### 5.2 Transition Graph

```
no_tracker_item
  (no transitions — obtain a valid tracker item first)

ready_no_pr
  -> draft_pr_open         (create a draft PR with required tracker metadata)

draft_pr_open
  -> pr_reviewable         (mark the PR as ready for review)

pr_reviewable
  -> pr_merged             (PR is merged)
  -> pr_closed_unmerged    (PR is closed without merge)
  -> draft_pr_open         (convert back to draft if rework is needed)

pr_merged
  (no transitions — terminal success state)

pr_closed_unmerged
  -> ready_no_pr           (reopen work; create a new PR)
  -> blocked_needs_user_decision  (escalate if context is unclear)

blocked_needs_user_decision
  (no transitions — stop and report; await explicit user authorization)
```

### 5.3 Snapshot Schema

| Field | Type | Description |
|---|---|---|
| `trackerItemExists` | `boolean` | Whether a tracker work item was found |
| `trackerItemId` | `string \| null` | Opaque tracker item identifier (e.g. `"PROJ-123"`) |
| `prExists` | `boolean` | Whether a GitHub PR exists for this tracker item |
| `prNumber` | `number \| null` | PR number if known. Canonical no-PR snapshots should set this to `null`; `prNumber` with `prExists=false` is treated as contradictory and blocked. |
| `prDraft` | `boolean` | Whether the PR is in draft state |
| `prMerged` | `boolean` | Whether the PR has been merged |
| `prClosed` | `boolean` | Whether the PR is closed on GitHub. Merged PRs are also closed, so `pr_closed_unmerged` is derived from `prClosed && !prMerged`. |

Unlike the Copilot/reviewer loop snapshots, `prClosed` is the raw GitHub closed state. The snapshot omits tracker-native workflow fields such as selected/ready, blocked, or done. Higher-level callers must combine tracker-owned readiness/state separately when deciding whether opening a PR is appropriate.

## 6. Scope Boundaries

§1 and §3 fix the artifact and reference scope. This contract also excludes any specific tracker adapter (Jira, Shortcut and others), tracker comment mirroring, full bidirectional field sync, and ownership of the umbrella artifact model (#17, #19).

## 7. Related

- Parent workflow-family epic: [mfittko/dev-loops#17](https://github.com/mfittko/dev-loops/issues/17)
- Umbrella artifact model epic: [mfittko/dev-loops#19](https://github.com/mfittko/dev-loops/issues/19)
- This contract (first implementable slice): [mfittko/dev-loops#21](https://github.com/mfittko/dev-loops/issues/21)
- Copilot loop state graph: [Copilot Loop State Graph](./copilot-loop-state-graph.md)
- Reviewer loop state graph: [Reviewer Loop State Graph](./reviewer-loop-state-graph.md)

---

## State machine integration

This document is also the canonical state-graph doc for the tracker-first loop state machine.

### Loop state machine (distinct from PR-level machine above)

Implementation:
- `packages/core/src/loop/tracker-first-loop-state.mjs` — pure logic layer (`interpretTrackerLoopState`)
- `scripts/loop/detect-tracker-first-loop-state.mjs` — CLI wrapper (same interface as `detect-copilot-loop-state.mjs`)

**Loop state vocabulary:** `drafting`, `needs_triage`, `in_progress`, `in_review`, `merge_ready`, `blocked`, `completed`, `unknown`

**Loop interface contract:** `{ ok, state, snapshot, allowedTransitions, nextAction }`

**Loop snapshot fields:**
| Field | Type | Description |
|---|---|---|
| `trackerState` | `string` | Canonical loop state |
| `rawTrackerState` | `string` | Raw input state string |
| `prLinked` | `boolean` | Whether a linked PR was found |
| `prContext` | `object \| null` | Linked PR context (number, state, headRefName) |

**Loop nextAction mapping:**
| State | nextAction |
|---|---|
| `drafting` | `triage_or_block` |
| `needs_triage` | `start_work` |
| `in_progress` | `review` |
| `in_review` | `merge_or_fix` |
| `merge_ready` | `merge` |
| `blocked` | `resolve_blocker` |
| `completed` | `done` |
| `unknown` | `reconcile` |

**Fail-closed contract:** Unrecognized/empty/garbage tracker state → `needs_triage`. Only explicit `"unknown"` → canonical `unknown` state.

**PR-level state machine** (sections 1-5 above) uses a separate vocabulary (`ready_no_pr`, `draft_pr_open`, `pr_reviewable`, `pr_merged`, `pr_closed_unmerged`, `no_tracker_item`, `blocked_needs_user_decision`) with its own snapshot schema and reverse-sync actions.
