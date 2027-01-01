### Changed

- The `gh` transport modules no longer import dev-loops config, loop or CLI code (#4467)
- A manual release approval check now paces `gh` calls at 500 ms and ignores a configured `queue.ghMinIntervalMs` (#4467)
