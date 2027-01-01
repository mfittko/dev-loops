### Changed

- `loop watch-ci` and the watch cycle wait out a GitHub rate limit; a `changed` result of a CI wait names the command that waits for the new head (#4661)
- A CI or Copilot review wait stops when the caller's own runner claim expired and names the claim command (#4661)
