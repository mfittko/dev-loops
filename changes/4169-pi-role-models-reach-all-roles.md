### Fixed

- On Pi, `fixer`, `gate-coordinator` and `dev-loop` now run on the model that `.devloops` sets, so a Claude alias or unknown id in `models.roles` fails the launch; correct it in `.devloops` (#4169)
