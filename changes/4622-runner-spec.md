### Changed

- The pre, validate, spec, info and audit loop commands share one command runner and one unknown-option text (#4622)
- The refinement audit and the freshness guard report unquoted git path names (#4622)
- These commands exit 2 on a wrong `--jq` or `--fields` before they do any work, and refuse `--help=<value>` (#4622)
- `resolve-validation` now applies `--fields` and refuses it together with `--jq` or `--silent` (#4622)
