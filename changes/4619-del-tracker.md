### Changed

- `@dev-loops/core/tracker` drops `REQUIRED_METHODS`, `BOARD_METHODS`, `isTrackerAdapter`, `hasBoardCapability` and `createNoopTrackerAdapter` (#4619)
- Tracker adapters keep only `getIssue`; `parseRef`, `createIssue`, `editIssue`, `commentIssue`, `listIssues` and `detectLinkedPr` are removed (#4619)
- Tracker adapters no longer have `ensureBoard`, `listQueueItems`, `addQueueItem`, `setItemStatus`, `reorderItem` or `archiveItems` (#4619)
