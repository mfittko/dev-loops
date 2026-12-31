### Changed

- `create-label`, `milestone` and the Copilot review request and withdrawal now call the GitHub API directly, not `gh` (#4628)
- A lost answer of a Copilot review request counts as requested only when a read then shows the request or a first Copilot review on the current head (#4628)
