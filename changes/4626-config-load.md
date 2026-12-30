### Changed

- A broken bare settings file now refuses the command; a `.yaml`, `.yml` or `.json` file beside it no longer replaces it (#4626)
- Commands that wrote or read with defaults on a broken settings file now refuse and name the file (#4626)
- Queue commands refuse a broken `.devloops`, also with `--project` (#4626)
