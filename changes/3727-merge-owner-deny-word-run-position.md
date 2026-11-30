### Fixed

- The subagent merge-script deny matches the run position on shell words, so a separator in a quoted pattern or a newline before the name no longer denies a read-only command and a quote-split name no longer escapes the deny (#3727)
