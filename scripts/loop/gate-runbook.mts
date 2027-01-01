/**
 * The gate docs and the contract pins of the gate-coordinator role template (ADR 2482).
 * The round procedure is `agents/templates/gate-coordinator.md`, a short, ordered, hand-written projection of the five
 * gate docs that `GATE_DOCS` lists: every step names the rule IDs that own it. The shared role-template builder
 * (`buildSourceTemplate` in `scripts/github/_role-template.mjs`) fails closed when a gate doc is missing
 * (`contract_missing`), when a named rule has no marker in the canonical docs (`rule_unresolved`) or when a pinned
 * phrase (CONTRACT_PINS) is gone from the joined text of the gate docs (`contract_drift`).
 * Drift limit: only the pinned phrases and the named rule markers are tracked. A contract edit that touches
 * no pin does not reach the template, so the contract stays canonical and a pin is added with each new
 * load-bearing command argument or stop value.
 */
export const CONTRACT_FILE = "gate-review-sub-loop-contract.md";
/** The five gate docs, the core first; the pins are checked against these only. */
export const GATE_DOCS = [CONTRACT_FILE, "gate-coordinator-contract.md", "gate-coordinator-fanout-contract.md", "gate-judge-contract.md", "gate-fixer-contract.md"];

/** Each load-bearing template value: the contract phrase that owns it and the template phrase that projects it. */
export const CONTRACT_PINS = [
  ["30s/60s/120s", "30s, 60s and 120s"],
  ["each later repeat waits 120s", "after 120s for each later repeat"],
  ["hard 4xx", "hard 4xx"],
  ["dispatch_escalated", "dispatch_escalated"],
  ["--findings-file <judge-pass --ledger-out>", '--findings-file "<F>/enriched-ledger.json"'],
  ["--prior-approvals", "--prior-approvals"],
  ["--approvals-out", "--approvals-out"],
  ["--changed-paths", "--changed-paths"],
  ["tmp/gate-judge/<repo-slug>/pr-<N>/<gate>-<head>/act-list.json", 'A="$W/tmp/gate-judge/$SLUG/pr-$N/$GATE-$H"'],
  ["Omit `--expected-dispatch-units` at zero", "At a `count` of 0 omit `--expected-dispatch-units`"],
  ["wait-for-units --emit-plan <path> [--unit <scope>]", "gate wait-for-units --emit-plan"],
  ["--spec-authority <identity-path>", '--spec-authority "$G/$GATE-$H.spec-identity.json"'],
  ["--timeout 0", "--timeout 0"],
  ["after three failed", "After three failed attempts on a unit"],
  ["derives the prior heads with `gate prior-heads`", "gate prior-heads"],
  ["re-runs the judge at the current head", "rerun steps 11 to 13 once at the same head"],
  ["foreground one-at-a-time dispatch", "foreground one-at-a-time dispatch"],
  ["fallback: true","`fallback` is true"],
  ["resumes through `--pending` and fan-in and never through a full emission", "add `--pending`, never a full emission"],
];
