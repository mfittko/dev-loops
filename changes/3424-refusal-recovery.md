### Changed

- Gate, fixer and work-order refusals return a `recovery` field with the next command or operator action (#3424)
- `check-refusal-recovery.mjs` drops `--write-audit` and the refusal audit doc; the baseline is the backlog (#3424)
