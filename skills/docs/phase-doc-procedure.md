# Phase doc procedure

A phase-doc-backed local session creates and updates the durable phase doc. A tracker-backed session reads no phase doc and updates the canonical issue instead.

Use durable paths like:
- `docs/phases/phase-0.md`
- `docs/phases/phase-1.md`

Create or update:
- [Phase Plan](../../docs/phases/phase-x.md)

The `tmp/phases/` scaffold stays in [Local implementation](../local-implementation/SKILL.md#1-create-or-update-the-durable-phase-doc-and-tmp-scaffold).
