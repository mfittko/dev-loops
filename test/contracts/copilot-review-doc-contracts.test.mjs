import {
  assert,
  fromRepoRoot,
  readRepo,
  readdir,
  stat,
  test,
} from "../imported-assets-helpers.mjs";
import { assertRuleOwned, assertRulePresent } from "./_rule-helpers.mjs";
import { rewriteCliInvocation } from "../../packages/core/src/claude/asset-generation.mts";
import { extractRelativeMarkdownLinks } from "../../scripts/docs/validate-links.mjs";
import { extractRuleReferences } from "../../scripts/docs/validate-rule-ownership.mjs";
import { parseMarkdownSections } from "../../packages/core/src/loop/issue-refinement-artifact.mts";

function assertReference(content, target) {
  const targets = extractRelativeMarkdownLinks(content).map(({ rawTarget }) => rawTarget.split("#")[0]);
  assert.ok(targets.includes(target), `missing required reference: ${target}`);
}

function extractStep(content, number) {
  const lines = content.split("\n");
  const start = lines.findIndex((line) => line.startsWith(`## Step ${number}:`));
  assert.ok(start >= 0, `copilot-pr-followup Step ${number} section not found`);
  const end = lines.findIndex((line, index) => index > start && line.startsWith("## "));
  return lines.slice(start, end < 0 ? undefined : end).join("\n");
}

function extractGate(content, gate) {
  const label = { draft_gate: "Draft gate", pre_approval_gate: "Pre-approval gate" }[gate];
  const section = parseMarkdownSections(content).find(({ level, bodyLines }) => level === 3
    && bodyLines.some((line) => line.trim() === `- **Gate name:** ${label}`));
  assert.ok(section, `missing gate contract for ${gate}`);
  return section.bodyLines.join("\n");
}

// Gate evidence rule: the async dispatch payload is kept as one literal check.
const ASYNC_DISPATCH_CLAUSE = "Before reporting merge-ready or stopping at the human approval checkpoint, you must complete the pre_approval_gate procedure and verify that a visible clean checkpoint verdict comment exists on the PR for the current head SHA. Do not stop or report completion without this evidence.";

test("copilot review gates keep phase-specific angle ownership in one canonical internal skill", async () => {
  const copilotPrFollowupSkill = await readRepo("skills/copilot-pr-followup/SKILL.md");
  const devLoopStep7 = extractStep(copilotPrFollowupSkill, 7);
  const devLoopDraftGate = extractGate(devLoopStep7, "draft_gate");
  const devLoopPreApproval = extractGate(devLoopStep7, "pre_approval_gate");

  assert.match(copilotPrFollowupSkill, /^name: copilot-pr-followup$/m);
  for (const [label, section] of [["draft gate", devLoopDraftGate], ["pre-approval gate", devLoopPreApproval]]) {
    for (const field of [/Gate name:/, /Trigger \/ boundary:/, /Review angles:/, /Pass criteria:/, /Next step after passing:/]) {
      assert.match(section, field, `copilot-pr-followup ${label} should include contract field ${field}`);
    }
    assert.doesNotMatch(section, /Gate role:/i, `${label} should not introduce extra template-only fields that drift across gates`);
    const angles = section.match(/Review angles:[\s\S]*?(?=\n- \*\*Pass criteria)/i)?.[0] ?? "";
    assert.match(angles, /`resolvedAngles` of the gate-context bundle/);
  }
  const draftAngles = devLoopDraftGate.match(/Review angles:[\s\S]*?(?=\n- \*\*Pass criteria)/i)?.[0] ?? "";
  for (const pattern of [/\bDRY\b/, /\bKISS\b/, /\bYAGNI\b/]) {
    assert.doesNotMatch(draftAngles, pattern);
  }
});

test("reviewer and judge reference the canonical PR validation reporting policy", async () => {
  for (const [path, minimum] of [["agents/templates/review.md", 2], ["agents/templates/judge.md", 1]]) {
    const references = (await readRepo(path)).match(/OPS-PR-VALIDATION-STABLE-EVIDENCE/g) ?? [];
    assert.ok(references.length >= minimum,
      `${path} must reference the validation reporting policy at each review boundary`);
  }
});

function assertValidationPolicyReference(template) {
  const section = parseMarkdownSections(template).find(({ level, name }) => level === 2 && name.toLowerCase() === "validation");
  assert.ok(section, "PR template must contain a Validation section");
  const references = extractRuleReferences(section.bodyLines.join("\n"), ".github/pull_request_template.md");
  assert.ok(references.some(({ id }) => id === "OPS-PR-VALIDATION-STABLE-EVIDENCE"), "Validation must reference its reporting-policy owner");
}

test("tracker-backed PR validation references its canonical policy and keeps the mirror in parity", async () => {
  const [operationsDoc, claudeMirror, template] = await Promise.all([
    readRepo("skills/docs/copilot-loop-operations.md"),
    readRepo(".claude/skills/docs/copilot-loop-operations.md"),
    readRepo(".github/pull_request_template.md"),
  ]);

  const ruleId = "OPS-PR-VALIDATION-STABLE-EVIDENCE";
  assertRuleOwned(ruleId, "skills/docs/copilot-loop-operations.md");
  assert.equal(claudeMirror, rewriteCliInvocation(operationsDoc), "generated Claude contract mirror must remain the CLI-token-rewritten source");
  assertValidationPolicyReference(template);
});

test("copilot-pr-followup skill routes review requests and wait seams through deterministic helpers", async () => {
  const skillContent = await readRepo("skills/copilot-pr-followup/SKILL.md");
  const requestSection = skillContent.match(/<!-- rule: COPILOT-FOLLOWUP-REQUEST-HELPER-ONLY -->[\s\S]*?(?=\n## Step 6:)/)?.[0] ?? "";
  assert.ok(requestSection.length > 0, "request/wait section not found");
  assert.match(requestSection, /request-copilot-review\.mjs/);
  assert.match(requestSection, /--force-rerequest-review/);
  assertRuleOwned("COPILOT-FOLLOWUP-REQUEST-HELPER-ONLY", "skills/copilot-pr-followup/SKILL.md");
  for (const status of [/`requested`:/, /`already-requested`:/, /`suppressed_same_head_clean`:/, /`unavailable`:/]) {
    assert.match(requestSection, status);
  }

  const step6 = extractStep(skillContent, 6);
  assert.match(step6, /detect-copilot-loop-state\.mjs/);
  assert.match(step6, /node <dev-loops-package-root>\/cli\/index\.mjs loop watch-cycle/);
  assert.match(step6, /gh run watch <run-id> --repo <owner\/name>/);
  assertRuleOwned("COPILOT-FOLLOWUP-WAIT-TOOLS", "skills/copilot-pr-followup/SKILL.md");
});

test("watch policy references make the persistence owner available, without proving agent continuation", async () => {
  const [skillContent, operationsDoc] = await Promise.all([
    readRepo("skills/copilot-pr-followup/SKILL.md"),
    readRepo("skills/docs/copilot-loop-operations.md"),
  ]);
  assertReference(skillContent, "../docs/copilot-loop-operations.md");
  assertReference(skillContent, "../docs/wait-watch-procedure.md");
  assertReference(operationsDoc, "./copilot-loop-state-graph.md");
  assert.ok((await stat(fromRepoRoot("skills/docs/wait-watch-procedure.md"))).isFile());
  assertRuleOwned("COPILOT-STATE-WATCH-PERSISTENCE", "skills/docs/copilot-loop-state-graph.md");
});

test("follow-up routing preserves reply verification order and gate-owner references", async () => {
  const skill = await readRepo("skills/copilot-pr-followup/SKILL.md");
  assert.ok(extractStep(skill, 6).includes(ASYNC_DISPATCH_CLAUSE), "Step 6 must embed the pre-approval dispatch clause verbatim");

  const step7 = extractStep(skill, 7);
  for (const id of [
    "COPILOT-FOLLOWUP-REPLY-RESOLVE-HELPER", "COPILOT-FOLLOWUP-VERIFY-BEFORE-RESOLVE",
    "COPILOT-FOLLOWUP-RESOLVE-AFTER-REPLY", "GATE-SKIP-NOT-RECOVERABLE-BY-CONVERGENCE",
  ]) assertRuleOwned(id, "skills/copilot-pr-followup/SKILL.md");
  assert.ok(step7.includes("GATE-COMMENT-FAIL-CLOSED"));
  assertRuleOwned("GATE-COMMENT-FAIL-CLOSED", "skills/docs/gate-review-comment-contract.md");

  const verifyIndex = step7.indexOf("<!-- rule: COPILOT-FOLLOWUP-VERIFY-BEFORE-RESOLVE -->");
  const resolveIndex = step7.indexOf("<!-- rule: COPILOT-FOLLOWUP-RESOLVE-AFTER-REPLY -->");
  assert.ok(verifyIndex >= 0 && resolveIndex > verifyIndex);

  assertReference(step7, "../docs/merge-preconditions.md");
  assert.ok(extractRelativeMarkdownLinks(step7).some(({ rawTarget }) =>
    rawTarget === "../local-implementation/SKILL.md#branch--review--merge-policy"));
  for (const command of [
    "reply-resolve-review-thread.mjs", "reply-resolve-review-threads.mjs",
    "node <dev-loops-package-root>/cli/index.mjs gate capture-threads", "detect-checkpoint-evidence.mjs", "merge-pr.mjs",
  ]) assert.ok(step7.includes(command), `missing follow-up API: ${command}`);
  assert.doesNotMatch(step7, /--require-before-merge/);
});

test("copilot-pr-followup skill caps Copilot re-review rounds via config and snapshot state", async () => {
  const skillContent = await readRepo("skills/copilot-pr-followup/SKILL.md");
  assert.match(extractStep(skillContent, 7), /resolveRefinementConfig\(config, "maxCopilotRounds"\)/);
  assertRuleOwned("COPILOT-FOLLOWUP-ROUND-CAP", "skills/copilot-pr-followup/SKILL.md");
});

test("copilot-pr-followup skill owns its procedural mechanics by rule ID (#1154)", async () => {
  for (const id of [
    "COPILOT-FOLLOWUP-WAIT-TOOLS",
    "COPILOT-FOLLOWUP-REQUEST-BRANCHING",
    "COPILOT-FOLLOWUP-REPLY-RESOLVE-HELPER",
    "COPILOT-FOLLOWUP-ROUND-CAP",
  ]) {
    assertRulePresent(id);
    assertRuleOwned(id, "skills/copilot-pr-followup/SKILL.md");
  }
  assertRuleOwned("COPILOT-FOLLOWUP-ADVERSARIAL-BRIEFING", "skills/docs/gate-coordinator-fanout-contract.md");
});

test("legacy copilot workflow entrypoint agents are removed from normal executable surfaces", async () => {
  const agentFiles = (await readdir(fromRepoRoot("agents")))
    .filter((name) => name.endsWith(".agent.md"))
    .sort();
  assert.equal(agentFiles.includes("copilot-pr-followup.agent.md"), false);
  assert.equal(agentFiles.includes("copilot-autopilot.agent.md"), false);
});

test("public dev-loop agent is a thin executable entrypoint that defers to the public skill router", async () => {
  const [agentSource, agentContent, skillContent] = await Promise.all([
    readRepo("agents/dev-loop.agent.md"),
    readRepo("agents/templates/coordinator.md"),
    readRepo("skills/dev-loop/SKILL.md"),
  ]);
  assert.match(agentSource, /name:\s*"dev-loop"/);
  assert.match(agentSource, /user-invocable:\s*true/);
  assert.match(agentContent, /skills\/dev-loop\/SKILL\.md/);
  assert.match(skillContent, /`@dev-loops\/core\/loop\/public-dev-loop-routing`/);
  assertRuleOwned("STOP-RECONCILE-001", "skills/docs/stop-conditions.md");
  for (const field of [/nextAction/, /stopRules/, /requiredReads/, /sanctionedCommands/]) {
    assert.match(agentContent, field);
  }
});

test("canonical contract docs route to the tracker owner and its rules", async () => {
  const operationsContent = await readRepo("skills/docs/copilot-loop-operations.md");
  const authority = parseMarkdownSections(operationsContent).find(({ name }) => name === "Deterministic orchestration authority");
  assert.ok(authority);
  assertReference(authority.bodyLines.join("\n"), "./tracker-first-loop-state.md");
  assertRuleOwned("TRACKER-ONE-ACTIVE-PR", "skills/docs/tracker-first-loop-state.md");
  assertRuleOwned("TRACKER-BLOCKED-FAIL-CLOSED", "skills/docs/tracker-first-loop-state.md");
});

test("new See Also markdown links resolve from docs files", async () => {
  const linkTargetsByDoc = {
    "skills/docs/gate-review-comment-contract.md": [
      "../copilot-pr-followup/SKILL.md",
      "../final-approval/SKILL.md",
      "./pr-lifecycle-contract.md",
      "./gate-review-sub-loop-contract.md",
    ],
    "skills/docs/gate-review-sub-loop-contract.md": [
      "gate-review-comment-contract.md",
      "./pr-lifecycle-contract.md",
      "../copilot-pr-followup/SKILL.md",
      "../local-implementation/SKILL.md",
    ],
    "docs/index.md": [
      "../README.md",
      "../extension/README.md",
      "../skills/docs/public-dev-loop-contract.md",
      "../AGENTS.md",
    ],
  };

  for (const [docPath, targets] of Object.entries(linkTargetsByDoc)) {
    const doc = await readRepo(docPath);
    for (const target of targets) {
      assert.match(doc, new RegExp(`\\]\\(${target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\)`));
      const docDir = docPath.slice(0, docPath.lastIndexOf("/") + 1);
      const targetUrl = new URL(target, fromRepoRoot(docDir));
      const targetStat = await stat(targetUrl);
      assert.ok(targetStat.isFile(), `${docPath} should link to existing file ${target}`);
    }
  }
});

test("docs index separates active docs and presentations", async () => {
  const content = await readRepo("docs/index.md");
  assert.doesNotMatch(content, /archive\/phases\/phase-0\.md/);
  assert.doesNotMatch(content, /archive\/workflow-remediation-prep\.md/);
  assert.match(content, /presentations\/state-graph-surface-presentation\.md/);
  assert.match(content, /presentations\/style\.css/);
});

test("checkpoint verdict comment contract owns its comment-field rules by ID (single owner)", () => {
  const ownerPath = "skills/docs/gate-review-comment-contract.md";
  for (const id of [
    "GATE-COMMENT-REQUIRED-FIELDS",
    "GATE-COMMENT-VERDICT-VALUES",
    "GATE-COMMENT-RERUN-RULES",
    "GATE-COMMENT-FAIL-CLOSED",
    "GATE-COMMENT-NON-SUBSTITUTION",
    "GATE-COMMENT-VALIDATION-REPORTING",
    "GATE-COMMENT-DRAFT-REQUIREMENTS",
    "GATE-COMMENT-PREAPPROVAL-REQUIREMENTS",
  ]) {
    assertRuleOwned(id, ownerPath);
  }
});

test("checkpoint verdict comment ownership stays explicit in the canonical internal skill file", async () => {
  const copilotPrFollowupSkill = await readRepo("skills/copilot-pr-followup/SKILL.md");
  assertRuleOwned("GATE-SKIP-NOT-RECOVERABLE-BY-CONVERGENCE", "skills/copilot-pr-followup/SKILL.md");

  const devLoopDraftGate = extractGate(copilotPrFollowupSkill, "draft_gate");
  for (const id of ["GATE-COMMENT-NON-SUBSTITUTION", "GATE-COMMENT-VALIDATION-REPORTING", "GATE-COMMENT-DRAFT-REQUIREMENTS", "GATE-COMMENT-FAIL-CLOSED"]) {
    assert.ok(devLoopDraftGate.includes(id), `draft gate must cite ${id}`);
  }

  const devLoopPreApprovalGate = extractGate(copilotPrFollowupSkill, "pre_approval_gate");
  for (const id of ["GATE-COMMENT-NON-SUBSTITUTION", "GATE-COMMENT-VALIDATION-REPORTING", "GATE-COMMENT-PREAPPROVAL-REQUIREMENTS", "GATE-COMMENT-FAIL-CLOSED"]) {
    assert.ok(devLoopPreApprovalGate.includes(id), `pre-approval gate must cite ${id}`);
  }
});

test("issue-intake skill documents epic decomposition with the sub-issue helper and rules", async () => {
  const skillContent = (await Promise.all([
    readRepo("skills/copilot-pr-followup/SKILL.md"),
    readRepo("skills/docs/copilot-loop-operations.md"),
    readRepo("skills/docs/issue-intake-procedure.md"),
  ])).join("\n\n");
  for (const verb of ["add", "reorder", "verify", "list"]) {
    assert.ok(skillContent.includes(`manage-sub-issues.mjs ${verb}`), `missing manage-sub-issues.mjs ${verb}`);
  }
  for (const id of ["SUBISSUE-NO-ADHOC-BYPASS", "SUBISSUE-LEAN-BODY-NO-DUPLICATE"]) {
    assertRuleOwned(id, "skills/docs/sub-issue-tree-contract.md");
    assert.ok(skillContent.includes(id), `missing ${id}`);
  }
  assert.match(skillContent, /\.\/sub-issue-tree-contract\.md/);
});

test("sub-issue tree contract names the helper and the self-assigned create command", async () => {
  const contractContent = await readRepo("skills/docs/sub-issue-tree-contract.md");
  assert.match(contractContent, /manage-sub-issues\.mjs/);
  assert.match(contractContent, /issue create --repo <resolved-repo>[\s\S]*--assignee @me[\s\S]*verify/);
});

function assertGoverningIssueArgument(content, label) {
  const matches = [...content.matchAll(/close-gate-findings\.mjs --ledger <[^>]+>([^\n`]*)/g)];
  assert.ok(matches.length > 0, `${label} must contain a close-gate-findings invocation`);
  for (const match of matches) {
    const values = [...match[1].matchAll(/(?:^|\s)--allowed-refs\s+(\S+)/g)].map((entry) => entry[1]);
    assert.deepEqual(values, ["<governing-issue>"], `${label}: each invocation must use --allowed-refs <governing-issue>, never a hardcoded issue`);
  }
}

test("sanctioned close-gate-findings invocations pass --allowed-refs <governing-issue> (source + mirror)", async () => {
  const invocationDocs = [
    "skills/copilot-pr-followup/SKILL.md",
    ".claude/skills/copilot-pr-followup/SKILL.md",
    "skills/docs/gate-fixer-contract.md",
    ".claude/skills/docs/gate-fixer-contract.md",
  ];
  for (const relPath of invocationDocs) {
    assertGoverningIssueArgument(await readRepo(relPath), relPath);
  }
});
