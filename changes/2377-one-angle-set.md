### Changed

- `resolve-gate-dispatch.mjs` no longer prints `angles` or `groups`; read `resolvedAngles` and `fanout.groups` of the gate context (#2377)
- `resolve-gate-dispatch.mjs` and `detect-change-scope.mjs` drop `rawFilesChanged` and `rawLinesChanged` (#2377)
- With `--base` and `--head`, gate dispatch measures `base...head`, so a moved base no longer changes the mode (#2377)
