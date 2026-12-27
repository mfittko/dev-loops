### Changed

- Loop commands now share one definition of each Copilot state and of mergeability; the merge command keeps its own reading of mergeability (#4661)
- Low-signal, clean round-cap and unavailable-Copilot PRs go to the Copilot loop unless a reviewer is requested, active or waiting. Steering applies at once, also for internal-tooling PRs (#4661)
- A spent round cap with open work stops with `copilot_blocked` unless a reviewer or a wait comes first. A live owner alone does not hold the stop (#4661)
- Limit: without exactly one requested human reviewer, Copilot reviews count too, so live `low_signal_converged`, `round_cap_clean_fallback` and `round_cap_reached` still wait (#4661)
- `@dev-loops/core/loop/lifecycle-state` no longer exports `COPILOT_INNER_STATE_MAP` (#4661)
