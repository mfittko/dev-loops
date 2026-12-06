# 3747. The gate review contract splits by actor

## Status

Accepted, 2026-12-06 ([issue 3747](https://github.com/mfittko/dev-loops/issues/3747)).

## Context

`skills/docs/gate-review-sub-loop-contract.md` is one large file that holds the rules of four actors. The fixer work order and the `--review` route read the whole file, so they load rules that only the gate coordinator uses. The judge work order reads no gate doc. No read budget existed for any actor. This record introduces the 600-line cap for a doc under `skills/docs/` and the budgets below. The source is [issue 3747](https://github.com/mfittko/dev-loops/issues/3747).

## Decision

The contract splits into a core and four actor docs. Each actor doc has one owner.

- `skills/docs/gate-review-sub-loop-contract.md` is the core. It keeps the shared model, the phase index, the exit conditions and the stub headings.
- `skills/docs/gate-coordinator-contract.md` is owned by the gate coordinator. It holds the round owner, base refresh, Phase 1, the first-wave release and Phase 3.
- `skills/docs/gate-coordinator-fanout-contract.md` is owned by the gate coordinator. It holds Phase 2, the briefing composition, the sentinel lifecycle and the execution-mode enforcement.
- `skills/docs/gate-judge-contract.md` is owned by the judge. It holds Phase 3.5.
- `skills/docs/gate-fixer-contract.md` is owned by the fixer. It holds Phase 4, the disposition ledger and the finding thread rules.

Every file under `skills/docs/*.md` stays at or below 600 lines. The read set of each actor stays within a budget: 200 lines for the gate coordinator (the agent definition plus the `gate runbook` output), 300 for the judge and 750 for the fixer.

A moved rule keeps its rule ID and its body verbatim. Only headings and links change. Each rule ID has one marker across the five docs.

The fixer work order reads only the fixer doc of the gate docs. It reads no other gate doc.

The actor docs keep `-contract.md` names. The ADR tripwire trigger and the standing-waiver path set stay unchanged and still cover them.

Earlier decision records that name the gate contract as the home of a rule stay unchanged as history. The stub headings in the core keep their anchors resolvable.

## Consequences

An actor loads only the rules it applies. A new gate rule goes into the doc of the actor that owns it. A change to a moved section edits the actor doc, not the core. Links with an anchor into a moved section target the actor doc.
