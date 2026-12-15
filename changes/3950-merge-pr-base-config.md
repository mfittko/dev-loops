### Fixed
- merge-pr reads the `.devloops` keys it loads itself from the base branch, so a PR cannot relax them; the evidence detector child still reads the invoking checkout (#3950)
