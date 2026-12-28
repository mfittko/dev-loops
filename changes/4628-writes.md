### Changed

- The shared issue, comment, pull request, reply, thread and rerun writes of `@dev-loops/core` use gh-wire; `pr create` and direct `gh` calls of scripts are unchanged (#4628)
- A failed shared write names a typed reason; a lost answer is read back where possible, else the error names the read to run before a retry (#4628)
- A shared issue or pull request edit sends its parts one by one; a refused part after the first one names the parts that landed and the parts that did not (#4628)
- The shared writes of `@dev-loops/core` no longer execute `run` or `runChild` and ignore `ghCommand`; pass `client` to replace the transport (#4628)
