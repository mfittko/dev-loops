# 3747. The gate review contract splits by actor

## Status

Accepted, 2026-12-06 ([issue 3747](https://github.com/mfittko/dev-loops/issues/3747)).

## Context

`skills/docs/gate-review-sub-loop-contract.md` grew past the 600-line cap that applies to a doc under `skills/docs/`. Every gate actor read the whole file, so a judge or fixer work order loaded rules that only the gate coordinator uses. The read set of each actor exceeded its budget. The source is [issue 3747](https://github.com/mfittko/dev-loops/issues/3747).

## Decision

The contract splits into a core and four actor docs. Each actor doc has one owner.

- `skills/docs/gate-review-sub-loop-contract.md` is the core. It keeps the shared model, the phase index, the exit conditions and the stub headings.
- `skills/docs/gate-coordinator-rules.md` is owned by the gate coordinator. It holds the round owner, base refresh, Phase 1, the first-wave release and Phase 3.
- `skills/docs/gate-coordinator-fanout-rules.md` is owned by the gate coordinator. It holds Phase 2, the briefing composition, the sentinel lifecycle and the execution-mode enforcement.
- `skills/docs/gate-judge-rules.md` is owned by the judge. It holds Phase 3.5.
- `skills/docs/gate-fixer-rules.md` is owned by the fixer. It holds Phase 4, the disposition ledger and the finding thread rules.

Every file under `skills/docs/*.md` stays at or below 600 lines. The read set of each actor stays within a budget: 200 lines for the gate coordinator work order, 300 for the judge and 750 for the fixer.

A moved rule keeps its rule ID and its body verbatim. Only headings and links change. Each rule ID has one marker across the five docs.

The fixer work order reads only the fixer doc of the gate docs. It reads no other gate doc.

Earlier decision records that name the gate contract as the home of a rule stay unchanged as history. The stub headings in the core keep their anchors resolvable.

## Consequences

An actor loads only the rules it applies. A new gate rule goes into the doc of the actor that owns it. A change to a moved section edits the actor doc, not the core. Links with an anchor into a moved section target the actor doc.
