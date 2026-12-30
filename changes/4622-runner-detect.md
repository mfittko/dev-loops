### Changed

- Eleven `scripts/loop/detect-*.mjs` commands run on one runner: one `Unknown argument` text, a `-`-leading value reads as missing, and `--help=<value>` is refused (#4622)
- The tracker-first detector and the issue body read call GitHub directly, without the `gh` program (#4622)
