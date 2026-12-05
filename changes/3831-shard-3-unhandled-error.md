### Fixed

- The interleaved-reclaimers lock test releases every lock handle, removing the reproduced source of the between-tests unhandled error (#3831)
- A failed CI shard keeps its Bun output as an artifact (#3831)
- The test runner failure digest prints the whole unhandled-error block, including the code frame and stack (#3831)
