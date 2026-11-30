# 0346. The stale-lane threshold defaults to 120 minutes

## Status

Accepted — 2026-11-30 ([issue 1963](https://github.com/mfittko/dev-loops/issues/1963)).

## Context

`loop info` reports a lane as stale when it shows no activity for a set time. The stall detector of `workflow.stallDetection.thresholdMinutes` (default 5) measures a single agent turn. A lane spans hours and waits on CI and reviews, so the 5 minute value would flag healthy lanes.

## Decision

`workflow.stallDetection.laneThresholdMinutes` defaults to 120 in `extension-defaults.yaml`. The stale-lane report is report-only: `loop info` and `/dev-loops:loop-queue-status` print the age and the resume command. They never resume a lane.

## Consequences

A lane with no activity for 120 minutes reports `stale`. An operator tunes the value in `.devloops` under `workflow.stallDetection`.
