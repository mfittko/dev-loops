### Changed

- A card with no Status gets one: `queue add` sets it on a present card, and `queue reconcile` and the startup reconcile park an open card with none in the non-success column (#3380)
- A grill results comment moves a grill-clean `prio:0` or `prio:1` issue to Next Up, and a `prio:0` issue to the top; a board failure never fails the comment (#3380)
- `loop-queue-status` prints a `Refill due` line when Next Up holds 2 or fewer items (#3380)
