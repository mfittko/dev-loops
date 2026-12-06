// One issue-body pair for the stale draft_gate spec digest: the recorded body and a matrix-path-only edit of it (ADR 0301).
// The detector and the waiver writer tests share it, so both readers face the same bodies.
export const SPEC_CONTRACT = "skills/docs/x-contract.md";
export const specBody = (rows) => `## Acceptance criteria\n\n- [ ] The rule is stated.\n\n## Definition of done\n\n- [ ] Merged.\n\n## AC / DoD matrix\n\n| Acceptance criterion | Completion evidence |\n| --- | --- |\n${rows.map(([a, b]) => `| ${a} | ${b} |`).join("\n")}\n\n## Non-goals\n\n- Nothing else.\n`;
export const RECORDED_BODY = specBody([["The rule is stated.", "A test passes."]]);
export const PATH_ONLY_BODY = specBody([["The rule is stated.", `A test passes in \`${SPEC_CONTRACT}\`.`]]);
