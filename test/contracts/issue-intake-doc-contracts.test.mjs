import {
  assert,
  readRepo,
  test,
} from "../imported-assets-helpers.mjs";
import { assertRuleOwned } from "./_rule-helpers.mjs";
import { extractRelativeMarkdownLinks } from "../../scripts/docs/validate-links.mts";
import { parseReadyForReviewCliArgs } from "../../scripts/github/ready-for-review.mts";
import { parseEditPrCliArgs } from "../../scripts/github/edit-pr.mts";

// The intake PR edit example must run the sanctioned edit-pr.mjs wrapper with the
// resolved repo and PR identity, and must not fall back to a raw `gh pr edit`.
function assertIntakePrEditUsesWrapper(intake) {
  const line = intake.match(/^node <dev-loops-package-root>\/scripts\/github\/edit-pr\.mjs (.+)$/m);
  assert.ok(line, "intake must edit the PR through the edit-pr.mjs wrapper");
  const args = line[1].replaceAll("<resolved-repo>", "owner/repo").replaceAll("<pr-number>", "42").split(/\s+/);
  const parsed = parseEditPrCliArgs(args);
  assert.equal(parsed.repo, "owner/repo", "edit-pr example must carry the resolved repo");
  assert.equal(String(parsed.pr), "42", "edit-pr example must carry the PR number");
  assert.doesNotMatch(intake, /(?:^|[\s`(;&|])gh pr edit\b/m, "intake must not prescribe a raw gh pr edit");
}

const PUBLIC_CONTRACT_PATH = "skills/docs/public-dev-loop-contract.md";
const INTAKE_PATH = "skills/docs/issue-intake-procedure.md";

// The gate table must route approval to the human checkpoint and stop for merge
// authorization. Row cells are parsed; surrounding prose may change.
function assertApprovalStopGates(content) {
  const rows = new Map(content.split("\n")
    .map((line) => line.match(/^\|\s*`([^`]+)`\s*\|\s*`([^`]+)`\s*\|\s*([^|]*)\|\s*([^|]*)\|/))
    .filter(Boolean)
    .map(([, gate, routeKind, strategy, meaning]) => [gate, { routeKind, strategy: strategy.trim(), meaning }]));
  const approval = rows.get("final_approval");
  assert.ok(approval?.routeKind === "route" && /human approval checkpoint/i.test(approval.meaning),
    "gate table must route final_approval to the human approval checkpoint");
  assert.equal(rows.get("waiting_for_merge_authorization")?.routeKind, "stop",
    "gate table must stop at waiting_for_merge_authorization");
}

// Guard: the plan-doc path stops on a closed matching issue.
function assertPlanDocClosedStop(doc) {
  const section = doc.split("### From a plan-doc path")[1]?.split("\n### ")[0] ?? "";
  const stopItem = section.split("\n").find((line) => /^\s*-\s/.test(line)
    && /\bclosed\b/i.test(line) && /\bstop\b/i.test(line) && /\buser\b/i.test(line));
  assert.ok(stopItem, "plan-doc path must stop on a closed matching issue");
}

async function readIssueIntakeSurface() {
  const [skill, intakeDoc, operationsDoc] = await Promise.all([
    readRepo("skills/copilot-pr-followup/SKILL.md"),
    readRepo(INTAKE_PATH),
    readRepo("skills/docs/copilot-loop-operations.md"),
  ]);
  return [skill, intakeDoc, operationsDoc].join("\n\n");
}

test("follow-up links its startup, validation and review owners", async () => {
  const skill = await readRepo("skills/copilot-pr-followup/SKILL.md");
  const links = new Set(extractRelativeMarkdownLinks(skill).map(({ rawTarget }) => rawTarget.split("#")[0]));
  for (const target of [
    "../docs/entrypoint-strategies.md", "../docs/validation-policy.md",
    "../docs/gate-review-sub-loop-contract.md", "../docs/copilot-loop-operations.md",
  ]) assert.ok(links.has(target), `missing owner link: ${target}`);
  assertRuleOwned("ASSET-PATH-SOURCE-NO-REPO-LOCAL", "skills/copilot-pr-followup/SKILL.md");
});

test("issue-intake follow-up uses the request, CI and reply owners", async () => {
  const skill = await readRepo("skills/copilot-pr-followup/SKILL.md");
  for (const id of [
    "COPILOT-FOLLOWUP-ROUND-CAP", "COPILOT-FOLLOWUP-REQUEST-BRANCHING",
    "COPILOT-FOLLOWUP-REREQUEST-GREEN-GATE", "COPILOT-FOLLOWUP-REPLY-RESOLVE-HELPER",
  ]) assertRuleOwned(id, "skills/copilot-pr-followup/SKILL.md");
  const links = extractRelativeMarkdownLinks(skill).map(({ rawTarget }) => rawTarget.split("#")[0]);
  assert.ok(links.includes("../docs/copilot-ci-status-contract.md"));
});

test("issue-intake follow-up has one wait-tools owner and a watch-procedure route", async () => {
  assertRuleOwned("COPILOT-FOLLOWUP-WAIT-TOOLS", "skills/copilot-pr-followup/SKILL.md");
  const skill = await readRepo("skills/copilot-pr-followup/SKILL.md");
  assert.ok(extractRelativeMarkdownLinks(skill).some(({ rawTarget }) =>
    rawTarget === "../docs/wait-watch-procedure.md"));
});

test("procedures name the next step of each situation without a Copilot intake", async () => {
  const [intake, followup, graph, waitWatch] = await Promise.all([
    readRepo(INTAKE_PATH),
    readRepo("skills/copilot-pr-followup/SKILL.md"),
    readRepo("skills/docs/copilot-loop-state-graph.md"),
    readRepo("skills/docs/wait-watch-procedure.md"),
  ]);
  assert.match(intake, /assigned to Copilot and has no linked PR: ask the operator to remove the assignment, or to start again when the PR exists/);
  assert.match(intake, /hasPriorClosedUnmergedPr.*: ask the operator before new work starts/);
  for (const doc of [followup, graph]) {
    assert.match(doc, /--remove-assignee copilot-swe-agent[\s\S]{0,200}`draftStart` for a draft and `readyStart` for a ready PR/);
  }
  assert.match(waitWatch, /`--input`.*Do not wait\. Run .*loop startup --issue <n>` and follow its answer/);
});

test("issue-intake surface names local isolation, the draft wrapper and the merge-authorization stop", async () => {
  const content = await readIssueIntakeSurface();
  assertRuleOwned("FACADE-BOOTSTRAP-ISOLATED-WORKTREE-CONTINUATION", PUBLIC_CONTRACT_PATH);
  assert.match(content, /requiresLocalIsolation=true[\s\S]*FACADE-BOOTSTRAP-ISOLATED-WORKTREE-CONTINUATION/);
  assertRuleOwned("OPS-DRAFT-FIRST-PR", "skills/docs/copilot-loop-operations.md");
  assert.match(content, /OPS-DRAFT-FIRST-PR/);
  assert.match(content, /node <dev-loops-package-root>\/scripts\/github\/create-pr\.mjs --repo <owner\/name> --assignee @me --base <base> --head <head> --title/);
  assert.doesNotMatch(content, /gh pr create --draft --repo <owner\/name> --assignee @me --base <base> --head <head> --title/);
  assert.match(content, /waiting_for_merge_authorization/);
});

test("issue-based auto shorthand routes to auto_continue_current and stops for merge authorization", async () => {
  const [publicContract, devLoopSkill, issueIntakeSkill] = await Promise.all([
    readRepo(PUBLIC_CONTRACT_PATH),
    readRepo("skills/dev-loop/SKILL.md"),
    readIssueIntakeSurface(),
  ]);
  for (const content of [publicContract, devLoopSkill, issueIntakeSkill]) {
    assert.match(content, /auto dev loop on issue/i);
  }
  assert.match(publicContract, /`dev-loop --intent auto_continue_current`/);
  assert.match(devLoopSkill, /`auto_continue_current`/);
  assert.match(issueIntakeSkill, /after approval, report `waiting_for_merge_authorization` and stop again/i);
  assertRuleOwned("FACADE-BOOTSTRAP-ISOLATED-WORKTREE-CONTINUATION", PUBLIC_CONTRACT_PATH);
  assertApprovalStopGates(publicContract);
});

test("watch timing and persistence route to existing operation and state owners", async () => {
  const operations = await readRepo("skills/docs/copilot-loop-operations.md");
  assertRuleOwned("COPILOT-STATE-WATCH-PERSISTENCE", "skills/docs/copilot-loop-state-graph.md");
  assert.ok(extractRelativeMarkdownLinks(operations).some(({ rawTarget }) =>
    rawTarget === "./copilot-loop-state-graph.md"));
});

test("issue-intake commands carry the resolved repo slug and use the guarded wrappers", async () => {
  const skillContent = await readIssueIntakeSurface();
  assert.match(skillContent, /node <dev-loops-package-root>\/scripts\/github\/view-issue\.mjs --repo <owner\/name> --issue <number> --json number,title,body,state,labels,assignees,milestone/);
  assert.match(skillContent, /gh-read\.mjs search-issues --repo <resolved-repo>/);
  assert.match(skillContent, /issue create --repo <resolved-repo> --title <title> --body-file <path> --assignee @me/);
  assert.match(skillContent, /node <dev-loops-package-root>\/cli\/index\.mjs issue edit --repo <resolved-repo> --issue <number> --body-file <updated-body-file>/);
  assert.match(skillContent, /node <dev-loops-package-root>\/scripts\/github\/manage-sub-issues\.mjs add/);
  const claudeIntake = await readRepo(`.claude/${INTAKE_PATH}`);
  assert.match(claudeIntake, /dev-loops-run scripts\/github\/manage-sub-issues\.mjs add/);
  assert.doesNotMatch(claudeIntake, /node <dev-loops-package-root>\/scripts\/github\/manage-sub-issues\.mjs/);
  assert.match(skillContent, /loop startup --issue <number> --claim/);
  assert.match(skillContent, /local-implementation\/SKILL\.md#tracker-backed-local-implementation/);
  const intake = await readRepo(INTAKE_PATH);
  assertIntakePrEditUsesWrapper(intake);
  const ready = intake.match(/^node <dev-loops-package-root>\/scripts\/github\/ready-for-review\.mjs (.+)$/m);
  assert.ok(ready, "intake must use the guarded ready wrapper");
  const args = ready[1].replaceAll("<resolved-repo>", "owner/repo").replaceAll("<pr-number>", "42").split(/\s+/);
  const parsed = parseReadyForReviewCliArgs(args);
  assert.equal(parsed.repo, "owner/repo");
  assert.equal(parsed.pr, 42);
  assert.doesNotMatch(intake, /^gh pr (?:ready|review .*--approve)\b/m);
  assert.match(skillContent, /detect-checkpoint-evidence\.mjs --repo <resolved-repo> --pr <pr-number>/);
  assert.doesNotMatch(skillContent, /--require-before-merge/, "the removed opt-in flag must not appear in the docs");
  assert.match(skillContent, /merge-pr\.mjs --repo <resolved-repo> --pr <pr-number> --human-approved-by <login>/);
});

test("residual raw-script refs are migrated to dev-loops subcommands (subcommand named first, raw kept only as fallback)", async () => {
  const [localImpl, grill, epic] = await Promise.all([
    readRepo("skills/local-implementation/SKILL.md"),
    readRepo("skills/loop-grill/SKILL.md"),
    readRepo("skills/docs/epic-tree-refinement-procedure.md"),
  ]);
  assert.match(localImpl, /node <dev-loops-package-root>\/cli\/index\.mjs loop pre-flight-gate /);
  assert.match(localImpl, /node <dev-loops-package-root>\/cli\/index\.mjs loop ensure-worktree /);
  assert.match(grill, /node <dev-loops-package-root>\/cli\/index\.mjs issue edit /);
  assert.match(epic, /node <dev-loops-package-root>\/cli\/index\.mjs issue edit /);
});

test("issue-intake docs stop on a closed issue and keep discovery on the resolved repo", async () => {
  const skillContent = await readIssueIntakeSurface();
  assert.match(skillContent, /If the issue is closed, stop for a user decision before proceeding/i);
  assertPlanDocClosedStop(await readRepo(INTAKE_PATH));
  assert.match(skillContent, /copilot-pr-handoff\.mjs --repo <resolved-repo> --pr <number>/);
  assert.match(skillContent, /detect-linked-issue-pr\.mjs --repo <resolved-repo> --issue <number>/);
  assert.doesNotMatch(skillContent, /gh pr list --repo <resolved-repo> --state open --search "copilot\/ <issue-number>"/);
});

test("issue-intake overlay names its owned rules", async () => {
  const skillContent = await readIssueIntakeSurface();
  for (const id of ["INTAKE-LINKED-PR-HELPER-DELEGATION", "INTAKE-REPO-SLUG-RESOLVE-FIRST"]) {
    assertRuleOwned(id, INTAKE_PATH);
    assert.ok(skillContent.includes(id), `missing ${id}`);
  }
});

test("issue-intake safety layer gates mutations on the approved proposal and names its stop states", async () => {
  const intakeDoc = await readRepo(INTAKE_PATH);
  assertRuleOwned("INTAKE-NEW-IDEA-SAFETY", INTAKE_PATH);
  assertRuleOwned("INTAKE-STOP-STATES", INTAKE_PATH);
  const stopStatesMarkdownBlock = intakeDoc.match(/stop states:\s*\n((?:-\s+.+\n)+)/i)?.[1] ?? "";
  const stopStates = stopStatesMarkdownBlock
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => line.replace(/^-\s+/, "").trim())
    .sort();
  assert.deepEqual(stopStates, [
    "stopped_explicit_reject",
    "stopped_low_confidence",
    "stopped_overlap_needs_decision",
  ]);
  const stopStatesRuleBlock = intakeDoc.split("<!-- rule: INTAKE-STOP-STATES -->")[1]?.split(/\r?\n\r?\n/)[0] ?? "";
  for (const token of ["pause_for_clarification", "stopped_overlap_needs_decision", "stopped_low_confidence", "stopped_explicit_reject", "MUST stop", "MUST NOT mutate GitHub"]) {
    assert.ok(stopStatesRuleBlock.includes(token), `INTAKE-STOP-STATES rule block must cover ${token}`);
  }
  // Mutation approval: one literal check.
  const section = intakeDoc.split("## New-idea safety layer")[1]?.split("\n## ")[0] ?? "";
  assert.match(section, /mutation pass[^.]*approved proposal/i, "mutation pass must consume the approved proposal");
  assert.match(intakeDoc, /tmp\/new-idea-intake\/<run-id>\/proposal\.md/);
  assert.match(intakeDoc, /tmp\/new-idea-intake\/<run-id>\/proposal\.json/);
});

test("intake PR edit check rejects a raw gh pr edit or a wrapper call without repo identity", async () => {
  const intake = await readRepo(INTAKE_PATH);
  const wrapper = "node <dev-loops-package-root>/scripts/github/edit-pr.mjs --repo <resolved-repo> --pr <pr-number>";
  assertIntakePrEditUsesWrapper(intake.replace(`${wrapper} --title "..."`, `${wrapper} --title Refined`));
  assert.throws(() => assertIntakePrEditUsesWrapper(intake.replace(wrapper, "gh pr edit <pr-number> --repo <resolved-repo>")),
    /must edit the PR through the edit-pr\.mjs wrapper/);
  assert.throws(() => assertIntakePrEditUsesWrapper(`${intake}\ngh pr edit <pr-number> --repo <resolved-repo> --title x\n`),
    /must not prescribe a raw gh pr edit/);
  assert.throws(() => assertIntakePrEditUsesWrapper(`${intake}\n  gh pr edit <pr-number> --repo <resolved-repo> --title x\n`),
    /must not prescribe a raw gh pr edit/);
  assert.throws(() => assertIntakePrEditUsesWrapper(`${intake}\nThen run \`gh pr edit <pr-number> --title x\` to rename it.\n`),
    /must not prescribe a raw gh pr edit/);
  assert.throws(() => assertIntakePrEditUsesWrapper(intake.replace(`${wrapper} --title`, "node <dev-loops-package-root>/scripts/github/edit-pr.mjs --pr <pr-number> --title")),
    /requires both --repo <owner\/name> and --pr <number>/);
});
