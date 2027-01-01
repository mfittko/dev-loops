/** The finding kinds of spec-lint, for its usage text and the refiner role template. */
export const SPEC_LINT_FINDING_KINDS = `Finding kinds: unknown_rule_id, unknown_adr, adr_not_accepted, adr_superseded, adr_amended,
size_forecast_malformed (PLAN-SIZE-BAND; the forecast is optional, and wloc uses the
check-size-budget formula: added code + deletionDiscount * removed code + testDiscount * test; the form is
"- forecast: slice=<id> wloc=<n> [files=<path>,<path>]" per slice under "## Size forecast";
a list item that starts with the word "forecast" or contains "wloc=" and does not parse is
size_forecast_malformed, not disposable; non-list lines are never claimed),
simplest_design_missing (DESIGN-SIMPLEST-FIRST; a body with a "## AC / DoD matrix" or a "## Size forecast" section and no "## Simplest design" section),
state_recovery_rows_missing (REFINE-STATE-RECOVERY-ROWS; a criterion adding persistent state or a fail-closed refusal with no crash, same-head rebuild, replacement or named recovery row),
adr_required_read (an accepted record, uncited by the body, whose text names a registered rule ID cited in a valid AC / DoD matrix row (matched as a registered ID); a superseded record resolves to its superseder and an amended one to its in-force amenders; the id is the record number and detail holds the record file and the matched names; cite the record or dispose it in the results comment as "ADR NNNN" with the reason).
Advisories (the separate "advisories" list; no disposition duty): adr_path_match (an accepted record, uncited by the body, that names a non-config-source forecast files= path as a repo-relative literal string and names no cited rule ID; same resolution and detail as adr_required_read).`;
