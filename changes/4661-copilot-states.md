### Changed

- Loop commands now share one definition of each Copilot state and of mergeability; the merge command keeps its own reading of mergeability (#4661)
- The outer loop now hands low-signal, clean round-cap and unavailable-Copilot PRs to the Copilot loop. Steering applies at once in these states and also for internal-tooling PRs (#4661)
- A spent round cap with open work now stops with `copilot_blocked`. An active or waiting reviewer and a wait still come first. A live owner alone does not hold the stop (#4661)
- Limit: the three states handed to the Copilot loop still yield to an active or waiting reviewer (#4661)
