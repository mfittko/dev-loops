### Changed

- `judge-pass` and the findings log apply a judge verdict through one module. `judge-pass` now drops a `pendingHumanDecision` mark of its input, and the findings log no longer raises a clean verdict for an acted `evidence_only` appended finding (#4624)
