### Fixed

- CI shard 3 no longer fails at random with an unhandled error between tests, and a failed shard keeps its Bun output as an artifact (#3831)
- The test runner failure digest prints the whole unhandled-error block, including the code frame and stack (#3831)
