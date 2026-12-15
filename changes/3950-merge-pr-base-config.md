### Fixed
- merge-pr reads the `.devloops` keys it loads itself (`humanMergeOnly`, the Copilot round cap and the merge authorization keys) from the base branch, so a PR cannot relax them; the evidence detector child still reads `.devloops` from the invoking checkout (#3950)
