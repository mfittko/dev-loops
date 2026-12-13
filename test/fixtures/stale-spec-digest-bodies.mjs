// One issue-body builder and the recorded body for the retirement of a posted round whose recorded spec digest differs (ADR 3843 decision 5).
export const specBody = (rows) => `## Acceptance criteria\n\n- [ ] The rule is stated.\n\n## Definition of done\n\n- [ ] Merged.\n\n## AC / DoD matrix\n\n| Acceptance criterion | Completion evidence |\n| --- | --- |\n${rows.map(([a, b]) => `| ${a} | ${b} |`).join("\n")}\n\n## Non-goals\n\n- Nothing else.\n`;
export const RECORDED_BODY = specBody([["The rule is stated.", "A test passes."]]);
