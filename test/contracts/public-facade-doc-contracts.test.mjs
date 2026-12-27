import {
  assert,
  fromRepoRoot,
  parseFrontmatter,
  readRepo,
  readdir,
  test,
  USER_FACING_AGENT_SURFACE,
} from "../imported-assets-helpers.mjs";

import { fileURLToPath } from "node:url";
import { collectGeneratedAssets } from "../../scripts/claude/generate-claude-assets.mjs";
import { extractRelativeMarkdownLinks } from "../../scripts/docs/validate-links.mjs";
import { parseMarkdownSections } from "../../packages/core/src/loop/issue-refinement-artifact.mjs";
import { assertNotRestated, assertRuleOwned } from "./_rule-helpers.mjs";

const PUBLIC_CONTRACT_PATH = "skills/docs/public-dev-loop-contract.md";

async function readCopilotFollowupSurface() {
  const [skill, operationsDoc, intakeDoc] = await Promise.all([
    readRepo("skills/copilot-pr-followup/SKILL.md"),
    readRepo("skills/docs/copilot-loop-operations.md"),
    readRepo("skills/docs/issue-intake-procedure.md"),
  ]);
  return [skill, operationsDoc, intakeDoc].join("\n\n");
}

function assertBundledContractLinks(content, requiredDocs, targets) {
  const links = new Set(extractRelativeMarkdownLinks(content).map(({ rawTarget }) => rawTarget.split("#")[0]));
  for (const doc of requiredDocs) {
    assert.ok(links.has(`../docs/${doc}`), `missing installed contract link: ${doc}`);
    assert.ok(targets.has(`.claude/skills/docs/${doc}`), `missing bundled contract: ${doc}`);
  }
}

test("installed skills reference bundled contracts and own asset-path rules", async () => {
  const [devLoopSkill, copilotFollowupSkill, packageJson] = await Promise.all([
    readRepo("skills/dev-loop/SKILL.md"),
    readRepo("skills/copilot-pr-followup/SKILL.md"),
    readRepo("package.json"),
  ]);
  const pkg = JSON.parse(packageJson);
  assert.ok(pkg.files.includes("skills/"), "npm must ship the canonical skills subtree");
  assert.ok(pkg.files.includes(".claude/skills/"), "npm must ship the Claude skills subtree");
  assert.ok(pkg.pi.skills.includes("skills"), "Pi must discover the shipped skills subtree");
  const assets = collectGeneratedAssets({ repoRoot: fileURLToPath(fromRepoRoot("")) });
  const targets = new Set(assets.map(({ target }) => target));
  const requiredDocs = [
    "public-dev-loop-contract.md",
    "retrospective-checkpoint-contract.md",
    "issue-intake-procedure.md",
    "copilot-loop-operations.md",
  ];
  for (const [name, source] of [["dev-loop", devLoopSkill], ["copilot-pr-followup", copilotFollowupSkill]]) {
    const generated = assets.find(({ target }) => target === `.claude/skills/${name}/SKILL.md`);
    assert.ok(generated, `missing generated skill: ${name}`);
    const docs = name === "dev-loop" ? ["public-dev-loop-contract.md"] : requiredDocs;
    for (const content of [source, generated.content]) assertBundledContractLinks(content, docs, targets);
  }
  for (const id of ["ASSET-PATH-INSTALLED-NO-ASSUME", "ASSET-PATH-SOURCE-NO-REPO-LOCAL"]) {
    assertRuleOwned(id, "skills/copilot-pr-followup/SKILL.md");
    assertNotRestated(id, [PUBLIC_CONTRACT_PATH, "skills/docs/retrospective-checkpoint-contract.md"]);
  }
});

test("root docs path only points at the public dev-loop contract", async () => {
  const rootContract = await readRepo("docs/public-dev-loop-contract.md").catch(() => null);
  if (rootContract === null) return;
  assert.match(rootContract, /skills\/docs\/public-dev-loop-contract\.md/);
});

test("repo docs define dev-loop as the public façade and keep internal routed logic behind it", async () => {
  const [publicContract, extensionReadme, devLoopSkill, copilotFollowupSkill] = await Promise.all([
    readRepo(PUBLIC_CONTRACT_PATH),
    readRepo("extension/README.md"),
    readRepo("skills/dev-loop/SKILL.md"),
    readCopilotFollowupSurface(),
  ]);

  for (const name of [/\/skill:dev-loop/, /issue_intake/, /copilot_pr_followup/, /external_pr_followup/]) {
    assert.match(publicContract, name);
  }
  assert.doesNotMatch(extensionReadme, /\/skill:copilot-dev-loop|\/skill:copilot-autopilot/i, "extension README should not surface internal seam names as readiness choices");
  assert.match(devLoopSkill, /\[Public Dev Loop Contract\]\(\.\.\/docs\/public-dev-loop-contract\.md\)/);
  assert.match(devLoopSkill, /@dev-loops\/core\/loop\/public-dev-loop-routing/);
  assert.equal(parseFrontmatter(copilotFollowupSkill)["user-invocable"], false);
  assert.ok(extractRelativeMarkdownLinks(copilotFollowupSkill).some(({ rawTarget }) =>
    rawTarget === "../dev-loop/SKILL.md#guard-rules"));
});

test("workflow-surface taxonomy stays explicit and guards the entrypoint asset surface", async () => {
  assertRuleOwned("FACADE-TAXONOMY-DRIFT-TEST", PUBLIC_CONTRACT_PATH);

  const agentFiles = (await readdir(fromRepoRoot("agents")))
    .filter((name) => name.endsWith(".agent.md"))
    .sort();
  const agentEntries = await Promise.all(agentFiles.map(async (file) => {
    const content = await readRepo(`agents/${file}`);
    const frontmatter = parseFrontmatter(content);
    return {
      file,
      content,
      name: frontmatter.name,
      userInvocable: frontmatter["user-invocable"] === true,
    };
  }));

  const userFacingAgents = agentEntries
    .filter(({ userInvocable }) => userInvocable)
    .sort((a, b) => a.name.localeCompare(b.name));
  const allowedUserFacingAgentNames = Object.keys(USER_FACING_AGENT_SURFACE).sort();
  assert.deepEqual(
    userFacingAgents.map(({ name }) => name).sort(),
    allowedUserFacingAgentNames,
    "user-facing agent surface should stay explicitly allow-listed by frontmatter name",
  );

  const workflowEntrypointAgents = userFacingAgents
    .filter(({ name }) => USER_FACING_AGENT_SURFACE[name]?.kind === "workflow-entrypoint")
    .map(({ name }) => name)
    .sort();
  const roleAgentFiles = agentEntries
    .filter(({ name }) => USER_FACING_AGENT_SURFACE[name]?.kind !== "workflow-entrypoint")
    .map(({ file }) => file)
    .sort();

  assert.deepEqual(workflowEntrypointAgents, ["dev-loop"]);
  assert.equal(agentFiles.includes("copilot-dev-loop.agent.md"), false);
  assert.equal(agentFiles.includes("copilot-autopilot.agent.md"), false);

  for (const roleAgentFile of roleAgentFiles) {
    const content = await readRepo(`agents/${roleAgentFile}`);
    assert.doesNotMatch(content, /public workflow entrypoint/i, `${roleAgentFile} should stay a reusable role agent`);
  }

  const userInvocableSkillEntrypoints = [];
  for (const skillDir of (await readdir(fromRepoRoot("skills"))).sort().filter((name) => !name.startsWith("."))) {
    if (skillDir === "docs") {
      continue;
    }

    const content = await readRepo(`skills/${skillDir}/SKILL.md`);
    if (/^user-invocable:\s*true\s*$/m.test(content)) {
      userInvocableSkillEntrypoints.push(skillDir);
    }
  }

  assert.deepEqual(userInvocableSkillEntrypoints, ["dev-loop"]);

  for (const internalSkillPath of ["skills/copilot-pr-followup/SKILL.md", "skills/local-implementation/SKILL.md", "skills/final-approval/SKILL.md", "skills/pi-session-audit/SKILL.md"]) {
    assert.match(await readRepo(internalSkillPath), /^user-invocable:\s*false\s*$/m);
  }

  assert.equal((await readdir(fromRepoRoot("skills"))).includes("copilot-autopilot"), false);
});

test("pi-session-audit skill documents the Claude invocation", async () => {
  assert.match(await readRepo("skills/pi-session-audit/SKILL.md"), /--harness\s+claude/);
});

test("status reporting contract names its resolver, helper and owned fail-closed rules", async () => {
  const [publicContract, copilotFollowupSkill] = await Promise.all([
    readRepo(PUBLIC_CONTRACT_PATH),
    readCopilotFollowupSurface(),
  ]);

  assert.match(publicContract, /resolveAuthoritativeStartupResumeBundle/);
  assert.match(publicContract, /detect-linked-issue-pr\.mjs/);
  for (const id of ["FACADE-STATUS-AUTHORITATIVE-FAIL-CLOSED", "FACADE-LINKED-PR-SINGLE-ARTIFACT"]) {
    assertRuleOwned(id, PUBLIC_CONTRACT_PATH);
    assert.ok(copilotFollowupSkill.includes(id), `missing ${id}`);
  }
});

test("copilot-pr-followup mandates upsert helper command for gate comments", async () => {
  const copilotFollowupSkill = await readRepo("skills/copilot-pr-followup/SKILL.md");

  assertRuleOwned("COPILOT-FOLLOWUP-GATE-COMMENT-CANONICAL", "skills/copilot-pr-followup/SKILL.md");
  assert.match(copilotFollowupSkill, /COPILOT-FOLLOWUP-GATE-COMMENT-CANONICAL/);
  assert.match(copilotFollowupSkill, /node\s+<dev-loops-package-root>\/scripts\/github\/upsert-checkpoint-verdict\.mjs/);
  assert.match(copilotFollowupSkill, /--head-sha\s+<current_head_sha>/);
  assert.match(copilotFollowupSkill, /--findings-ledger\s+<findings-log-path>/);
  assert.match(copilotFollowupSkill, /--gate\s+<draft_gate\|pre_approval_gate>/);
});

test("public dev-loop contract owns the conflict reconciliation rules", async () => {
  const publicContract = await readRepo(PUBLIC_CONTRACT_PATH);

  assert.match(publicContract, /`CONFLICTING` \/ `DIRTY`/);
  assertRuleOwned("FACADE-CONFLICT-CONTEXT-FAIL-CLOSED", PUBLIC_CONTRACT_PATH);
  assertRuleOwned("FACADE-CONFLICT-REVALIDATE-NEW-HEAD", PUBLIC_CONTRACT_PATH);
  assert.match(publicContract, /FACADE-CONFLICT-REVALIDATE-NEW-HEAD/);
});

test("public dev-loop contract keeps tracker-backed local work inside local_implementation", async () => {
  const [publicContract, localImplSkill] = await Promise.all([
    readRepo(PUBLIC_CONTRACT_PATH),
    readRepo("skills/local-implementation/SKILL.md"),
  ]);

  assertRuleOwned("ARTIFACT-TRACKER-FIRST-NO-DUP", "skills/docs/artifact-authority-contract.md");
  assert.match(publicContract, /ARTIFACT-TRACKER-FIRST-NO-DUP/);
  assert.match(publicContract, /resolve-tracker-local-spec\.mjs/);
  assert.match(localImplSkill, /`local_implementation`/);
  assert.match(localImplSkill, /ARTIFACT-TRACKER-FIRST-NO-DUP/);
  assertRuleOwned("LOCAL-TRACKER-NO-DIRECT-MERGE", "skills/local-implementation/SKILL.md");
  assert.match(localImplSkill, /LOCAL-TRACKER-NO-DIRECT-MERGE/);
});

test("both lifecycle gates route to the owned review chain", async () => {
  const skill = await readRepo("skills/copilot-pr-followup/SKILL.md");
  for (const gate of ["Draft gate", "Pre-approval gate"]) {
    const section = parseMarkdownSections(skill).find(({ bodyLines }) =>
      bodyLines.includes(`- **Gate name:** ${gate}`));
    assert.ok(section);
    assert.ok(extractRelativeMarkdownLinks(section.bodyLines.join("\n")).some(({ rawTarget }) =>
      rawTarget === "../docs/gate-review-sub-loop-contract.md"));
  }
  for (const id of ["GATE-EXEC-BUILD-ONCE-SEED", "GATE-EXEC-SEPARATE-CHAINS", "GATE-EXEC-NON-SUBSTITUTION"]) {
    assertRuleOwned(id, "skills/docs/gate-review-sub-loop-contract.md");
  }
});

function assertDraftBoundary(content) {
  const section = parseMarkdownSections(content).find(({ bodyLines }) =>
    bodyLines.includes("<!-- rule: OPS-DRAFT-FIRST-PR -->"))?.bodyLines.join("\n");
  assert.ok(section, "draft-first owner section must exist");
  const commands = [...section.matchAll(/`([^`]+)`/g)].map((match) => match[1]);
  for (const command of ["create-pr.mjs", "--ready", "ready-for-review.mjs", "restore-ready.mjs", "convert-to-draft.mjs"]) {
    assert.ok(commands.includes(command), `missing draft-boundary API: ${command}`);
  }
}

test("skill docs enforce self-assignment and draft-first rules for create commands", async () => {
  const [copilotFollowupSkill, localImplementationSkill, agents, workflowHandoffTemplate] = await Promise.all([
    readCopilotFollowupSurface(),
    readRepo("skills/local-implementation/SKILL.md"),
    readRepo("AGENTS.md"),
    readRepo("skills/docs/workflow-handoff-contract.md"),
  ]);

  assert.match(copilotFollowupSkill, /issue create --repo <resolved-repo> --title <title> --body-file <path> --assignee @me/);
  assert.match(copilotFollowupSkill, /node <dev-loops-package-root>\/scripts\/github\/create-pr\.mjs --repo <owner\/name> --assignee @me --base <base> --head <head> --title/);
  assert.doesNotMatch(copilotFollowupSkill, /gh pr create --draft --repo <owner\/name> --assignee @me --base <base> --head <head> --title/);
  assertRuleOwned("OPS-DRAFT-FIRST-PR", "skills/docs/copilot-loop-operations.md");
  assert.match(copilotFollowupSkill, /OPS-DRAFT-FIRST-PR/);
  assertDraftBoundary(await readRepo("skills/docs/copilot-loop-operations.md"));
  assert.match(localImplementationSkill, /workflow\.requireDraftFirst[\s\S]{0,160}node <dev-loops-package-root>\/cli\/index\.mjs pr create --assignee @me/);
  assert.doesNotMatch(localImplementationSkill, /workflow\.requireDraftFirst[\s\S]{0,160}gh pr create --draft --assignee @me/);
  assert.match(localImplementationSkill, /OPS-DRAFT-FIRST-PR/);
  assert.match(await readRepo("skills/docs/main-agent-contract.md"), /`dev-loops-run --repo-root <checkout> scripts\/github\/create-issue\.mjs`, always include `--assignee @me`/);
  assert.match(agents, /dev-loops-run --repo-root <checkout> cli\/index\.mjs pr create \.\.\./);
  assert.doesNotMatch(agents, /gh issue create` or `gh pr create`/);
  assert.match(workflowHandoffTemplate, /buildDevLoopHandoffEnvelope/);
});
