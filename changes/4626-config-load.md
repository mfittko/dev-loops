### Changed

- A broken, empty or comment-only bare settings file now refuses the command; a `.yaml`, `.yml` or `.json` beside it no longer replaces it, the `pr create` changelog check included (#4626)
- Commands that wrote or read with defaults on a broken settings file now refuse and name the file (#4626)
- Queue commands and `create-issue` refuse every settings file the loader refuses, a schema error included (#4626)
- `queue sync-status` skips and writes nothing when a settings file does not load; the reason names the file (#4626)
- Queue commands run from a subdirectory read the settings of the repository root and refuse a broken one (#4626)
- `queue.nonSuccessStatus` passes the settings check and is in the settings schema (#4626)
- `resolve-human-merge-only` prints `true` when a settings file does not load (#4626)
- `@dev-loops/core`: `resolveTargetedValidation` requires `rules`, and `selectAutoValidation` requires `validationPaths` (#4626)
- `@dev-loops/core`: `readValidationPaths` moved from `loop/validation-classify` to `config` (#4626)
- `@dev-loops/core/config` adds `chooseConfigFile`, `readDevloopsFile` and `loadSettingsForReport` (#4626)
- `@dev-loops/core/projects/resolve-project`: `applyDevloopsBoard` is async and `requireDevloopsSettings` is new (#4626)
