### Fixed

- The config schema generator passes `reused: "inline"` to `z.toJSONSchema` without a cast, so the strict type check covers the option again (#4757)
