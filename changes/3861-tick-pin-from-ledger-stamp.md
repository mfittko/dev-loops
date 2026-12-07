### Fixed

- A pre_approval_gate post without `--spec-authority` takes the spec pin from the findings ledger's stamp, so an act item naming a `dod:<n>` row holds only that row, not every DoD row (#3861)
