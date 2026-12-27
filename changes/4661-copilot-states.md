### Changed

- Each Copilot loop state and each mergeability value now has one definition that the loop commands share (#4661)
- The outer loop now hands low-signal, clean round-cap, internal-tooling and unavailable-Copilot PRs to the Copilot loop, and steering applies at once (#4661)
- A spent round cap with open work now stops with `copilot_blocked` instead of `unknown_state`; reviewer, wait and live-owner rules still apply first (#4661)
- Limit: the four states handed to the Copilot loop still yield to an active or waiting reviewer (#4661)
