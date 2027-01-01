### Changed

- `judge-pass` and the findings log apply a judge verdict to a round through one shared module (#4624)
- `judge-pass` now drops an input `pendingHumanDecision` mark that the new spec verdict does not repeat (#4624)
- The findings log no longer raises a `clean` ledger for an acted appended `evidence_only` finding (#4624)
