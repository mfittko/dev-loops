### Changed

- A source checkout holds `packages/core`, `lib` and most of `scripts` as `.mts` files. Command names and published packages keep their `.mjs` names. (#4611)
- The type check covers the moved files under `strict` and fails only when the error count of a file rises (#4611)
