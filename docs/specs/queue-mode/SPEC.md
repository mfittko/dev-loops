# SPEC: Outer dev-loop queue mode

**Issue:** [#556](https://github.com/mfittko/dev-loops/issues/556)
**Status:** Retired (ADR 4654) — the board pickup source (Next Up) is the live shipped path; the autonomous queue driver described below is deleted and `queue run` has no effect. This text is a historical record.
**Branch:** `issue/556-queue-mode`

## 1. Overview

Add `dev-loop queue` as a first-class subcommand that drives multiple issues/PRs end-to-end in order. The queue processes items sequentially by default, supports explicit opt-in parallelism, persists durable state, and self-heals on failures.

## 2. Scope

### In scope

1. `dev-loops queue run` is a CLI subcommand that runs the entries of `.pi/dev-loop-queue.json` in order
2. **Sequential execution** — one item at a time through full lifecycle (refine → implement → gates → merge)
3. **Autonomous merge** — when pre-authorized by operator, merge on all-gates-pass without re-prompting
4. **Per-merge retrospectives** — write retrospective checkpoint after each merge
5. Durable queue state: `.pi/dev-loop-queue.json` tracks entries, status, PR links, run IDs
6. Dependency ordering: `dependsOn` in the queue file for chained dependencies; the queue respects topological order
7. The `--parallel` flag opts in to parallel execution with adaptive file-overlap detection
8. Queue self-healing: re-dispatch on acceptance-report parse failures; continue to pre-approval on round-cap hits; pause blocked entries but continue remaining
9. Re-routing: the queue re-dispatches on timeout/blocker; no unattended subagents

### Out of scope

- Queue UI (CLI only)
- Automatic dependency detection (operator specifies `dependsOn` in the queue file)
- Replacing single-issue `dev-loop` workflow
- Queue persistence across machine restarts (the local, untracked `.pi/dev-loop-queue.json` is sufficient)
- Parallel fan-out beyond the `--parallel` flag (no adaptive workload distribution)

## 3. Architecture

### 3.1 CLI surface

```
dev-loops queue run --repo <owner/name> [--merge-authorized] [--parallel] [--redispatch-max-retries <n>]
```

- `--repo`: the repository whose queue entries run
- `--merge-authorized`: allow the queue to merge
- `--parallel`: enable parallel execution (opt-in)
- `--redispatch-max-retries`: cap on re-dispatches per entry
- Entries and their `dependsOn` order come from `.pi/dev-loop-queue.json`

### 3.2 Queue state schema (`.pi/dev-loop-queue.json`)

```json
{
  "version": 1,
  "entries": [
    {
      "target": 556,
      "kind": "issue",
      "status": "queued",
      "dependsOn": [],
      "pr": null,
      "runId": null,
      "retrospectiveWritten": false
    }
  ]
}
```

**Entry states:** `queued` → `running` → `waiting_review` → `gates_passing` → `merging` → `done` | `blocked` | `failed`

### 3.3 Execution loop (per entry)

```
for each entry in order:
  1. Resolve dependencies (block until dependsOn entries are done)
  2. Run dev-loop startup resolver → determine current state
  3. Route to correct strategy (issue_intake, copilot_pr_followup, etc.)
  4. Execute through gates: draft_gate → pre_approval_gate → merge
  5. Write retrospective checkpoint after merge
  6. On failure: classify (recoverable → re-dispatch; blocked → pause entry, continue queue)
  7. Update .pi/dev-loop-queue.json after each state transition
```

### 3.4 Parallel execution (`--parallel`)

When `--parallel` is set:
1. Compute file-touch overlap matrix for all queued items (uses `git diff --stat` projections or issue body file hints)
2. Items with no overlap → dispatch in parallel (up to a configurable concurrency cap)
3. Items with overlapping files → serialize within overlap groups
4. Dependency chains (`dependsOn`) → always serialize within chain
5. Queue state tracks parallel run IDs

### 3.5 Self-healing rules

| Failure mode | Action |
|---|---|
| Acceptance-report parse failure | Re-dispatch entry |
| Round cap reached | Continue to pre-approval gate (don't block queue) |
| PR blocked by human comment | Pause entry, continue remaining entries |
| CI failure (non-fixable) | Pause entry, continue remaining entries |
| Timeout (review wait expired) | Re-dispatch entry once; pause on second timeout |

## 8. Config

```yaml
# .devloops additions
queue:
  maxParallel: 3           # Accepted; no command reads it.
  reDispatchMaxRetries: 1  # Accepted; no command reads it.
```
