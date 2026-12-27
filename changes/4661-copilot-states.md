### Changed

- Each Copilot loop state and each mergeability value now has one definition that the loop commands share (#4661)
- The outer loop now hands `low_signal_converged`, `round_cap_clean_fallback`, `internal_tooling_direct_gate` and `copilot_unavailable` to the Copilot loop, and steering applies to them at once; `round_cap_reached` stops with `copilot_blocked` (#4661)
