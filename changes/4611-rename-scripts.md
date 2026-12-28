### Changed

- A source checkout holds `scripts/github` and `scripts/loop` as `.mts` files, except `merge-pr.mjs` and `scripts/loop/inspect-run-viewer/browser.mjs`. (#4611)
- Command names and published packages keep their `.mjs` names. The type check covers the moved files under `strict`. (#4611)
