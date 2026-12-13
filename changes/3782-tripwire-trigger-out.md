### Changed

- The ADR tripwire no longer triggers on a `skills/docs/*-contract.md` edit: a contract-doc edit needs no waiver and no decision record (#3782)
- Breaking: `standingAuthorizations.adrTripwireWaiver` is removed from the `.devloops` schema. A `.devloops` that still sets it fails config load naming the key. Recovery: delete the key (#3782)
- A leftover `adr-tripwire:allow standing-authorization` PR body line never waives. The recovery is a decision record, or the operator deletes the line in the GitHub UI (#3782)
- The `pr waive-adr-tripwire` command and its merge-time re-issue are deleted. Refusal texts for an `adr-tripwire:allow` line name a decision record and the operator's GitHub UI edit (#3782)
- Gate coordination, spec-lint and the pre-PR scan no longer check that the AC / DoD matrix names each changed contract doc, and a stale spec digest no longer reroutes a draft PR (#3782)
