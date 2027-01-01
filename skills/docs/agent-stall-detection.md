# Agent-level stall detection → auto-fresh-dispatch

Issue: #1669. Owner: `dev-loop` (applies to the `local_implementation` and
routed `dev-loop` subagent dispatch paths under Pi; harness-agnostic core).

## What "stalled" means

A dev-loop child (subagent) is **stalled** when:

- it shows **no turn progress** for N minutes (default 5, `workflow.stallDetection.thresholdMinutes`), AND
- it has **no pending supervisor request** (a blocked child is waiting legitimately), AND
- it is **not** in a sanctioned long watch.

## What is NOT a stall

- A **pending supervisor request** (`contact_supervisor`/`intercom ask` is
  unanswered) — the child is blocked waiting, never stalled.
- A **sanctioned long watch** — an active bash/subagent tool call that
  heartbeats its runner claim (`assertRunnerOwnership` / watch-cycle). Only
  sanctioned long waits refresh the runner-coordination `activeRun.updatedAt`,
  so a fresh heartbeat proves the run is legitimately busy waiting, not stalled.
- Claude Code: a **coordinator whose worker still runs** is not stalled. The
  orchestrator neither bails nor replaces it, and it probes the worker under
  `COORDINATOR-HANDBACK-ONE-REPORT` in [Main Agent Contract](./main-agent-contract.md).

## Config surface

```yaml
# .devloops (repo root)
workflow:
  stallDetection:
    enabled: true            # false restores the old wait behavior
    thresholdMinutes: 5      # no-turn-progress window before a child is stalled
    laneThresholdMinutes: 120  # no-activity window before `loop info` reports a lane stale
```

Defaults: `enabled: true`, `thresholdMinutes: 5`, `laneThresholdMinutes: 120`. Resolved via
`resolveWorkflowConfig(config, "stallDetection")` from `@dev-loops/core/config`.

## Stale-lane report (issue 1963)

`loop info --issue <n>` and `loop info --pr <n>` print `Last activity: <ISO> (<age> min ago)` and a
`lane` object in `--json` output (`lastActivityAt`, `ageMinutes`, `thresholdMinutes`, `stale`, `resume`).
Last activity is the newer of the lane worktree's run-context `lastHeartbeatAt` (else `mintedAt`) and
the PR runner claim `activeRun.updatedAt`. Every `loop startup` run in the lane worktree whose resolved
run id equals the file's `runId` refreshes `lastHeartbeatAt`, except a read-only start
(`--no-reconcile` or `DEVLOOPS_OWNERSHIP_BYPASS=1`, without `--claim`). When no activity is newer than
`laneThresholdMinutes`, `loop info` also prints `Stale lane: ... Resume: loop startup --issue <n>` (or `--pr <n>`).
A lane with no timestamp prints `Last activity: unknown` and is never stale. `enabled: false` prints no lane line, and `--json` output carries `lane: null`.
The lane check reports only: it never refreshes the heartbeat, dispatches or resumes a lane, and dev-loops ships no watchdog.
`/dev-loops:loop-queue-status` (or `/loop-queue-status` in the dev-loops repo itself) runs it for each In Progress item.

## Detector

The deterministic detector is a pure, harness-agnostic function in
`@dev-loops/core/loop/agent-stall`:

- `detectAgentStall({ lastActivityAt, sanctionedWatchAt, pendingRequest, now,
  thresholdMs })` → `{ status, reason, stalled, turnAgeMs, watchAgeMs,
  thresholdMs }`
  - `status`: `stalled` | `not_stalled` | `no_evidence`
  - exempt reasons: `pending_request`, `sanctioned_watch`, `active_turns`
  - `buildAgentStallRecoveryBrief(...)` shapes the recovery brief for a
    fresh-context dispatch (carries the run id, worktree path, and last known
    action).
- `resolveAgentStallThresholdMs(thresholdMinutes)` → ms (default 5 min).

## CLI probe

`node <dev-loops-package-root>/scripts/loop/detect-agent-stall.mjs --repo <owner/name> [--pr <n>]
[--status <path> | --session <path>] [--threshold-min <n>]
[--pending-request] [--pending-marker <path>] [--run-id <id>] [--cwd <path>]
[--last-action <text>]`

- Turn signal: async run `status.json` `lastActivityAt`/`lastUpdate`, else the
  `session.jsonl` mtime.
- Sanctioned-watch heartbeat: runner-coordination `activeRun.updatedAt`
  (only when `--pr` is given).
- Emits a structured verdict plus the recovery brief.

## Auto-fresh-dispatch procedure (parent)

When the parent needs to decide whether a child has stalled:

1. Run the probe. If `status: stalled` and `workflow.stallDetection.enabled`:
2. Bail the current child (record its exit; do not trust the lock heartbeat
   alone — verify the child via status/transcript/process before overriding any
   ownership).
3. Dispatch a fresh-context child carrying `recoveryBrief` (worktree path, run
   id, last known action). The fresh child resumes from the last known action
   rather than restarting from scratch.
4. Log the stall + recovery under `tmp/`.
5. `no_evidence` is no stall. When the harness writes a status or session file, correct the `--status`
   or `--session` path and run the probe again once. If the result is still `no_evidence`, or the harness
   writes no such file, read the native status of the child. When the child completed, read its result
   and continue with the next step. When it failed or ended without a result, dispatch a fresh-context
   child. When it runs, do not replace it: keep waiting, and after five minutes without progress read its
   messages and tell the operator. When no status is available, tell the operator. On Codex, follow
   [Codex active joins](./main-agent-contract.md#codex-active-joins). On Claude Code, run the worker check
   of `COORDINATOR-HANDBACK-ONE-REPORT` in [Main Agent Contract](./main-agent-contract.md) before you
   replace a coordinator.

If a genuine fan-out cannot produce evidence in a child-safe environment, stop
and surface to the operator — do not auto-inline (see the gate sub-loop
contract).

## Non-goals

- Replacing interrupt+resume (that remains the manual fallback).
- Detecting stalls inside a single tool call (bounded by #1650/#1660).
- Detecting stalls at the CI/runner-claim layer (that is #1631/#1633).
