### Fixed

- Codex workers rerun a WebKit launch that aborts in the workspace sandbox once, with an approval request (#3551)
- Codex workers give each `npm view` or `pnpm view` lookup a new npm cache directory (#3550)
- Codex workers collect their test result when the sandbox blocks an optional process listing (#3565)
