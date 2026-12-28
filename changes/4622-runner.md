### Changed

- `dev-loops queue` commands report an unknown option as `Unknown argument: <flag>` with a `recovery` line; add and move keep their old text (#4622)
- `--help` now ends the option parsing of the converted `queue` commands, so a later wrong option no longer refuses the help call (#4622)
- `dev-loops queue list` and `queue parked-unrefined` refuse a wrong `--jq` or `--fields` with exit code 2 before they read GitHub (#4622)
