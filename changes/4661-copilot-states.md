### Changed

- Loop commands now share one definition of each Copilot state and of mergeability; the merge command keeps its own reading of mergeability (#4661)
- Low-signal, round-cap and unavailable-Copilot PRs go to the Copilot loop unless a reviewer is requested, active or waiting. Steering applies at once, also for internal-tooling PRs (#4661)
- Limit: without exactly one requested human reviewer, each submitted review, also from Copilot, counts as a waiting reviewer, so these PRs still wait after any review (#4661)
- `@dev-loops/core/loop/lifecycle-state` no longer exports `COPILOT_INNER_STATE_MAP` (#4661)
