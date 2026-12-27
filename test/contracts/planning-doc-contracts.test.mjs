import {
  assert,
  assertMatchesAll,
  parseFrontmatter,
  readRepo,
  test,
} from "../imported-assets-helpers.mjs";
import { assertRuleOwned, extractOwnedText } from "./_rule-helpers.mjs";

test("refiner agent frontmatter keeps the refinement role explicit", async () => {
  const frontmatter = parseFrontmatter(await readRepo("agents/refiner.agent.md"));
  assert.equal(frontmatter.name, "refiner");
  assert.equal(frontmatter["user-invocable"], false);
});

test("refiner template names the coverage-matrix columns and the merge-conditions line", async () => {
  const content = await readRepo("agents/templates/refiner.md");
  assertMatchesAll(content, [
    /\| Item \| Type \(AC\/DoD\/Non-goal\) \| Status \(Met\/Partial\/Unmet\/Unverified\) \| Evidence \| Notes \|/,
    /Merge conditions, outside the checklist: <conditions>\./,
    /`Slice` column/,
  ], "agents/templates/refiner.md");
  assertRuleOwned("REFINER-DOD-PROPOSED-SUBSECTION", "agents/templates/refiner.md");
  assert.match(extractOwnedText(content, "REFINER-DOD-PROPOSED-SUBSECTION"), /Proposed DoD/);
});

test("planning guidance links the sub-issue tree owner and its helper", async () => {
  const [localImplementationSkill, subIssueTreeContract, docsIndex] = await Promise.all([
    readRepo("skills/local-implementation/SKILL.md"),
    readRepo("skills/docs/sub-issue-tree-contract.md"),
    readRepo("docs/index.md"),
  ]);
  assert.match(localImplementationSkill, /sub-issue-tree-contract\.md/);
  assert.match(subIssueTreeContract, /manage-sub-issues\.mjs/);
  assert.match(docsIndex, /sub-issue-tree-contract\.md/);
});

test("local workflow docs name the tracker-local resolver, its flags and the lightweight spec source", async () => {
  const [localImplSkill, scriptsReadme] = await Promise.all([
    readRepo("skills/local-implementation/SKILL.md"),
    readRepo("scripts/README.md"),
  ]);
  assertMatchesAll(localImplSkill, [
    /ARTIFACT-TRACKER-FIRST-NO-DUP/,
    /canonicalSpecSource: pr_body/,
  ], "skills/local-implementation/SKILL.md");
  assertMatchesAll(scriptsReadme, [
    /resolve-tracker-local-spec\.mjs/,
    /localPhaseDocAllowed: false/,
  ], "scripts/README.md");
});

test("worktree guidance names the worktree commands and is linked", async () => {
  const [worktreeGuidance, agentsDoc, docsIndex] = await Promise.all([
    readRepo("skills/docs/worktree-guidance.md"),
    readRepo("AGENTS.md"),
    readRepo("docs/index.md"),
  ]);
  assertMatchesAll(worktreeGuidance, [
    /tmp\/worktrees\//,
    /git worktree list/,
    /origin\/main/,
    /bun install --frozen-lockfile/,
    /git worktree remove --force/,
    /git worktree prune/,
  ], "skills/docs/worktree-guidance.md");
  assert.match(agentsDoc, /docs\/worktree-guidance\.md/);
  assert.match(docsIndex, /worktree-guidance\.md/);
});

test("AGENTS points to no deleted phase-flow doc", async () => {
  assert.doesNotMatch(await readRepo("AGENTS.md"), /IMPLEMENTATION_STATE|IMPLEMENTATION_WORKFLOW|PLAN\.md|docs\/phases/);
});

test("local-implementation links the consumer bootstrap templates", async () => {
  const skill = await readRepo("skills/local-implementation/SKILL.md");
  assert.match(skill, /\(\.\.\/dev-loop\/templates\/bootstrap-implementation-state\.md\)/);
  assert.match(skill, /\(\.\.\/dev-loop\/templates\/bootstrap-implementation-workflow\.md\)/);
});

test("AGENTS stays compact and resolver-first", async () => {
  const agents = await readRepo("AGENTS.md");
  const lineCount = agents.trimEnd().split(/\r?\n/).length;
  assert.ok(lineCount <= 30, `AGENTS.md should stay at or under 30 lines, got ${lineCount}`);
  assert.match(agents, /dev-loops-run --repo-root <checkout> cli\/index\.mjs loop startup/);
  assert.match(agents, /requiredReads/);
  assert.match(agents, /skills\/docs\//);
});

test("refinement docs name the audit artifact paths and own the no-invented-findings rule", async () => {
  assertRuleOwned("REFINER-NO-INVENT-AUDIT-FINDINGS", "agents/templates/refiner.md");
  assert.match(await readRepo("skills/local-implementation/SKILL.md"), /tmp\/phases\/phase-x\/audit\/refinement-audit-summary\.json/);
  assert.match(await readRepo("skills/docs/issue-intake-procedure.md"), /tmp\/issues\/issue-<number>\/audit\/refinement-audit-summary\.json/);
});

test("coordinator.agent.md does NOT exist as a file", async () => {
  await assert.rejects(
    () => readRepo("agents/coordinator.agent.md"),
    undefined,
    "coordinator.agent.md should not exist"
  );
});

test("ARTIFACT-TRACKER-ISSUE-REFINEMENT-FLOOR: merge conditions go on a prose line and a multi-slice matrix has a Slice column", async () => {
  const floor = await readRepo("skills/docs/artifact-authority-contract.md");
  assert.match(floor, /Merge conditions, outside the checklist:/);
  assert.match(floor, /`Slice` column/);
  const grill = await readRepo("skills/loop-grill/SKILL.md");
  assert.match(grill, /`Slice` column/);
  assert.doesNotMatch(grill, /merge_condition_row/);
});

test("REFINE-STATE-RECOVERY-ROWS: refiner owns the rule; grill, docs-grill, judge and the developer checklist apply it (#3425)", async () => {
  assertRuleOwned("REFINE-STATE-RECOVERY-ROWS", "agents/templates/refiner.md");
  const owned = extractOwnedText(await readRepo("agents/templates/refiner.md"), "REFINE-STATE-RECOVERY-ROWS");
  assertMatchesAll(owned, [/`recovery`/, /--auto/], "REFINE-STATE-RECOVERY-ROWS");
  const grill = await readRepo("skills/loop-grill/SKILL.md");
  assertMatchesAll(grill, [/REFINE-STATE-RECOVERY-ROWS/, /state_recovery_rows_missing/], "skills/loop-grill/SKILL.md");
  assert.match(await readRepo("skills/docs/docs-grill-step.md"), /REFINE-STATE-RECOVERY-ROWS/);
  assert.match(await readRepo("agents/templates/judge.md"), /REFINE-STATE-RECOVERY-ROWS/);
  assert.match(await readRepo("packages/core/src/config/extension-defaults.yaml"), /"C4: [^"]*REFINE-STATE-RECOVERY-ROWS/);
});

test("GRILL-SUBLOOP-HONEST-HANDOFF: an open watchpoint, unconfirmed claim or open question blocks grill-clean (#3530)", async () => {
  const owned = extractOwnedText(await readRepo("docs/refinement-grill-state-graph.md"), "GRILL-SUBLOOP-HONEST-HANDOFF");
  assert.match(owned, /N unresolved items/);
});
