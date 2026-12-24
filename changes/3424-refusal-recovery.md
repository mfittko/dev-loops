### Changed

- Gate, fixer and work-order refusals return a `recovery` field with the next command or operator action (#3424)
- `check-refusal-recovery.mjs` drops `--write-audit` and the refusal audit doc; the baseline is the backlog (#3424)
- `--fields` refuses a key without a value as an unknown field, and `--jq` `keys`, `length` and `.[]` leave such a key out (#3424)
