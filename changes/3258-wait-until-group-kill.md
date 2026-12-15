### Fixed

- `loop wait-until` kills the probe's process group when the probe exits, so a descendant the probe leaves running does not outlive the call (#3258)
