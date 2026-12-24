### Changed

- The Bash hook allows `decision record` in a title or body; quoted text after `dev-loops`, `dev-loops-run` or `index.mjs` stays denied outside a plain file command with no nested run (#3300)
- `decision record` refuses `approve-merge`, `adr-allow` and `copilot-disposition` as unknown kinds (#3300)
