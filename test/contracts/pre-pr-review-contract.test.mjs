import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";

import { loadDevLoopConfig, resolveRoleModel } from "@dev-loops/core/config";

import { assertRuleOwned } from "./_rule-helpers.mjs";

// Behavioral/contract pins for the pre-PR review phase (issue #2305): a
// developer-briefed, fresh-context, general-purpose review pass that runs
// before the first push, fixes findings in-tree, is ephemeral (no
// PR/thread/Copilot), bounded to one reviewer / two rounds, and leaves the
// fan-out gate as the authority. The model is config-resolved (never hardcoded).

const repoRoot = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
const readRepo = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");

const CONTRACT = "skills/docs/pre-pr-review-contract.md";
const SKILL = "skills/local-implementation/SKILL.md";

const CONTRACT_RULES = [
  "PRE-PR-BEFORE-FIRST-PUSH",
  "PRE-PR-ONE-FRESH-REVIEWER",
  "PRE-PR-BOUNDED-TWO-ROUNDS",
  "PRE-PR-EPHEMERAL-NO-ARTIFACTS",
  "PRE-PR-MODEL-CONFIG-RESOLVED",
  "PRE-PR-GATE-STILL-AUTHORITY",
  "PRE-PR-NOT-GATE-EVIDENCE",
  "PRE-PR-STALE-SURFACE-SWEEP",
];

// The prose paragraph owned by a rule: from its marker to the next rule marker,
// heading, or blank line. Keyword checks run inside this slice so a pin cannot
// pass on text that belongs to a different rule, and stays robust to rewording.
function ruleParagraph(doc, id) {
  const marker = new RegExp(`<!--\\s*rule:\\s*${id}\\s*-->`);
  const lines = doc.split(/\r?\n/);
  const start = lines.findIndex((l) => marker.test(l));
  assert.ok(start !== -1, `rule ${id} marker must be present in ${CONTRACT}`);
  const out = [];
  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    if (i > start && (/^<!--\s*rule:/.test(line) || /^#{1,6}\s/.test(line) || line.trim() === "")) break;
    out.push(line);
  }
  return out.join("\n");
}

test("pre-PR contract rules are present and owned by the contract doc", () => {
  for (const id of CONTRACT_RULES) {
    assertRuleOwned(id, CONTRACT);
  }
});

test("the local-implementation SKILL wires the phase before first push and references the contract", () => {
  assertRuleOwned("LOCAL-PRE-PR-REVIEW-BEFORE-PUSH", SKILL);
  const skill = readRepo(SKILL);
  assert.ok(skill.includes("pre-pr-review-contract.md"), "SKILL must link the pre-PR review contract");
  // The phase step (anchored on its rule marker, not a bold title) sits before
  // PR creation (step 12, the create-PR line).
  const stepIdx = skill.indexOf("<!-- rule: LOCAL-PRE-PR-REVIEW-BEFORE-PUSH -->");
  const prCreateIdx = skill.indexOf("create the PR from the working branch");
  assert.ok(stepIdx !== -1 && prCreateIdx !== -1 && stepIdx < prCreateIdx, "pre-PR review step must precede PR creation");
});

test("each pre-PR rule states its invariant with RFC-2119 modality and the right keywords", () => {
  const doc = readRepo(CONTRACT);
  // [rule, /modal/, [required keywords...]]
  const checks = [
    ["PRE-PR-BEFORE-FIRST-PUSH", /MUST/, ["before the first push", "committed"]],
    ["PRE-PR-ONE-FRESH-REVIEWER", /MUST/, ["exactly ONE", "fresh-context", "general-purpose", "brief", "artifact paths", "read-only evidence rule","file:line or test path:line read", "MUST NOT prescribe `sed`, a pipe to `head`, or test execution"]],
    ["PRE-PR-BOUNDED-TWO-ROUNDS", /MUST NOT/, ["one general-purpose reviewer per round", "two", "reviewer"]],
    ["PRE-PR-EPHEMERAL-NO-ARTIFACTS", /MUST NOT/, ["pull request", "comment", "review thread", "copilot"]],
    ["PRE-PR-MODEL-CONFIG-RESOLVED", /MUST/, ["gate resolve-role --role pre-push-reviewer --harness <claude|pi>", "Only exit 0 permits the dispatch", "non-null"]],
    ["PRE-PR-GATE-STILL-AUTHORITY", /MUST/, ["pre-filter", "draft_gate", "pre_approval_gate", "authority"]],
    ["PRE-PR-NOT-GATE-EVIDENCE", /MUST NOT/, ["gate evidence", "ledger"]],
  ];
  for (const [id, modal, keywords] of checks) {
    const para = ruleParagraph(doc, id);
    assert.match(para, modal, `${id} must carry RFC-2119 modality`);
    for (const kw of keywords) {
      assert.ok(para.toLowerCase().includes(kw.toLowerCase()), `${id} paragraph must mention "${kw}"`);
    }
  }
  // Adversarial-enumeration checklist floor.
  assert.match(doc, /adversarial-enumeration checklist/i);
  for (const item of ["errno", "symlink", "rename", "empty", "malformed", "path normalization"]) {
    assert.ok(doc.toLowerCase().includes(item), `checklist must name "${item}"`);
  }
});

test("no concrete model token is hardcoded in the phase prose or SKILL step (config-resolved only)", async () => {
  // The concrete model is a per-repo .devloops opt-in resolved via
  // resolveRoleModel; it must never be baked into the harness-agnostic phase
  // contract or its lifecycle wiring. The contract MAY name the accepted-token
  // vocabulary in the model-resolution paragraph (documenting the harness enum),
  // so scan every OTHER paragraph for a stray model literal.
  const bareModel = /\b(fable|opus|sonnet|haiku)\b/i;
  const fullId = /claude-[a-z0-9]+-\d/i;

  // A harness opt-in may resolve to a provider-qualified model id
  // (`provider/model`). Assert against the model ids THIS repo actually resolves
  // rather than a guessed id shape: a shape pattern cannot tell a model id from
  // an ordinary `dir/name-with-digit` path reference, so it would both over-match
  // real prose and miss a future id that does not fit the guess.
  const { config, errors } = await loadDevLoopConfig({ repoRoot });
  assert.deepEqual(errors, [], `config load errors: ${JSON.stringify(errors)}`);
  // Non-vacuity: the token set must come from THIS repo's opt-in, not the
  // built-in fallback (`pre-push-reviewer` -> high -> `opus`/null), which would
  // satisfy the floor below while leaving the opted-in Pi token unguarded.
  assert.ok(
    config?.models?.tiers?.["pre-pr-strong"]?.pi,
    "the guard must resolve this repo's .devloops opt-in, not a built-in fallback",
  );
  const resolvedModels = ["claude", "pi"]
    .map((harness) => resolveRoleModel(config, { role: "pre-push-reviewer", harness }))
    .filter((model) => typeof model === "string" && model.length > 0);
  assert.ok(
    resolvedModels.length > 0,
    "this repo must resolve at least one pre-PR reviewer model for this guard to be meaningful",
  );
  const namesResolvedModel = (text) => {
    const haystack = text.toLowerCase();
    return resolvedModels.some((model) => haystack.includes(model.toLowerCase()));
  };

  // Positive control: the predicate must DETECT a hardcoded resolved model id, so
  // a future edit that neuters it cannot pass this pin silently.
  for (const model of resolvedModels) {
    assert.ok(
      namesResolvedModel(`the pre-PR phase runs on ${model}`),
      `predicate must detect the resolved model id ${model}`,
    );
  }

  const contract = readRepo(CONTRACT);
  const modelPara = ruleParagraph(contract, "PRE-PR-MODEL-CONFIG-RESOLVED");
  const contractRest = contract.replace(modelPara, "");
  // The model-resolution paragraph may document the Claude token enum, so it is
  // excluded from the bare-token scan above. Any resolved token OUTSIDE that
  // enum is a hardcode, not documentation, and must not appear there.
  for (const model of resolvedModels.filter((m) => !/^(sonnet|opus|haiku|fable)$/i.test(m))) {
    assert.ok(
      !modelPara.toLowerCase().includes(model.toLowerCase()),
      `model-resolution rule must not name the resolved non-Claude model id ${model}`,
    );
  }
  assert.ok(contractRest.length > 0, "the contract scan surface must be non-empty");
  assert.ok(!bareModel.test(contractRest), "contract must not name a concrete model outside the model-resolution rule");
  assert.ok(!fullId.test(contractRest), "contract must not embed a full model id outside the model-resolution rule");
  assert.ok(!namesResolvedModel(contractRest), "contract must not name a resolved harness model id outside the model-resolution rule");

  // The SKILL's pre-PR step must not name any concrete model at all.
  const skill = readRepo(SKILL);
  const stepStart = skill.indexOf("<!-- rule: LOCAL-PRE-PR-REVIEW-BEFORE-PUSH -->");
  const stepEnd = skill.indexOf("\n12.", stepStart);
  const step = skill.slice(stepStart, stepEnd === -1 ? undefined : stepEnd);
  assert.ok(step.length > 0, "the SKILL pre-PR step scan surface must be non-empty");
  assert.ok(!bareModel.test(step), "SKILL pre-PR step must not name a concrete model");
  assert.ok(!fullId.test(step), "SKILL pre-PR step must not embed a full model id");
  assert.ok(!namesResolvedModel(step), "SKILL pre-PR step must not name a resolved harness model id");
});

// The pre-PR trigger is a session property (pushes and opens a
// PR), not a route property. GitHub-first routes reach the same step at
// OPS-DRAFT-FIRST-PR; the local route keeps step 11b.
const OPS = "skills/docs/copilot-loop-operations.md";

test("PRE-PR-BEFORE-FIRST-PUSH is route-neutral and names the GitHub-first placement", () => {
  const para = ruleParagraph(readRepo(CONTRACT), "PRE-PR-BEFORE-FIRST-PUSH");
  const flat = para.replace(/\s+/g, " ");
  assert.ok(!flat.includes("local-implementation session that pushes"), "scope must not be limited to local-implementation sessions");
  assert.ok(flat.includes("whichever route the startup resolver selected"), "rule must state the scope is route-neutral");
  assert.ok(para.includes("OPS-DRAFT-FIRST-PR"), "rule must name the GitHub-first placement");
  assert.ok(para.includes("copilot-loop-operations.md"), "rule must link Copilot Loop Operations");
  assert.ok(/opens no PR has no pre-PR step/.test(flat), "rule must state that a session opening no PR has no pre-PR step");
});

test("OPS-DRAFT-FIRST-PR references the pre-PR review before the create-pr.mjs MUST-use line", () => {
  const ops = readRepo(OPS);
  const start = ops.indexOf("<!-- rule: OPS-DRAFT-FIRST-PR -->");
  const createIdx = ops.indexOf("MUST use `node <resolved-skill-scripts>/github/create-pr.mjs --repo", start);
  assert.ok(start !== -1 && createIdx !== -1, "OPS-DRAFT-FIRST-PR block and its create-pr.mjs line must exist");
  const block = ops.slice(start, createIdx);
  assert.ok(block.includes("PRE-PR-BEFORE-FIRST-PUSH"), "block must cite PRE-PR-BEFORE-FIRST-PUSH before create-pr.mjs");
  assert.ok(block.includes("pre-pr-review-contract.md"), "block must link the pre-PR review contract before create-pr.mjs");
});

test("every PR-creating route loads Copilot Loop Operations or the local SKILL", () => {
  const skill = readRepo("skills/dev-loop/SKILL.md");
  const row = (route) => {
    const line = skill.split("\n").find((l) => l.startsWith(`| \`${route}\` |`));
    assert.ok(line, `route table must have a ${route} row`);
    return line;
  };
  assert.ok(row("local_implementation").includes("../local-implementation/SKILL.md"));
  assert.ok(readRepo(SKILL).includes("<!-- rule: LOCAL-PRE-PR-REVIEW-BEFORE-PUSH -->"));
  for (const route of ["issue_intake", "copilot_pr_followup"]) {
    assert.ok(row(route).includes("copilot-loop-operations.md"), `${route} must load Copilot Loop Operations`);
  }
  for (const route of ["external_pr_followup", "reviewer_fixer", "final_approval"]) {
    assert.ok(row(route).includes("same as `copilot_pr_followup`"), `${route} must inherit the copilot_pr_followup pack`);
  }
  // Runtime requiredReads: STRATEGY_REQUIRED_READS is not exported, so slice
  // each strategy entry from the resolver source text.
  const resolver = readRepo("scripts/loop/resolve-dev-loop-startup.mjs");
  for (const route of ["issue_intake", "copilot_pr_followup", "external_pr_followup", "reviewer_fixer", "final_approval"]) {
    const start = resolver.indexOf(`  ${route}: [`);
    const end = start === -1 ? -1 : resolver.indexOf("],", start);
    assert.ok(start !== -1 && end !== -1, `STRATEGY_REQUIRED_READS entry for ${route} must exist in the startup resolver`);
    assert.ok(
      resolver.slice(start, end).includes('"skills/docs/copilot-loop-operations.md"'),
      `${route} runtime requiredReads must include skills/docs/copilot-loop-operations.md`,
    );
  }
  // issue_intake is the GitHub-first route that starts with no PR, so it loads the contract.
  const intakeStart = resolver.indexOf("  issue_intake: [");
  assert.ok(
    resolver.slice(intakeStart, resolver.indexOf("],", intakeStart)).includes('"skills/docs/pre-pr-review-contract.md"'),
    "issue_intake runtime requiredReads must include skills/docs/pre-pr-review-contract.md",
  );
});

test("the contract and the fixer state that a gate fix pass pushes in the full phase (ADR 0337)", () => {
  const contract = readRepo(CONTRACT).replace(/\s+/g, " ");
  assert.ok(contract.includes("A gate fix pass emits a full-phase fixer work order from the act list or the unresolved threads (ADR 0337)"), "contract must state the full-phase fix pass");
  assert.ok(contract.includes("the `pre-push-reviewer` role."), "contract must name the one role");
  const fixer = readRepo("agents/templates/fixer.md");
  assert.match(fixer, /## Mode: gate fix/);
  assert.match(fixer, /A gate fix pass pushes in the full phase \(ADR 0337\)/);
});

test("the Copilot follow-up skill emits the thread fix pass in the full phase", () => {
  const skill = readRepo("skills/copilot-pr-followup/SKILL.md");
  assert.match(skill, /--phase full --threads-file/);
  assert.match(skill, /`fixerDispositionWarning` on any status except `suppressed_draft` and `blocked_by_copilot_comment` \(they return before the disposition read\): the fixer disposition is incomplete/);
});

test("every verify-fixer-disposition.mjs invocation under skills/ shows the full required synopsis", () => {
  const out = spawnSync("git", ["grep", "-n", "verify-fixer-disposition\\.mjs\\s\\+-", "--", "skills"], { cwd: repoRoot, encoding: "utf8" });
  assert.equal(out.status, 0, `git grep failed: ${out.stderr}`);
  const invocations = out.stdout.trim().split("\n");
  assert.ok(invocations.length >= 3, "the gate contract, the copilot-pr-followup skill and the pre-PR contract each show an invocation");
  for (const line of invocations) {
    const call = line.slice(line.indexOf("verify-fixer-disposition.mjs"));
    for (const flag of ["--repo", "--pr", "--head-sha", "--fixer-plan"]) {
      assert.ok(call.includes(flag), `${line.split(":").slice(0, 2).join(":")}: invocation lacks ${flag}`);
    }
  }
});

test("no pre-PR-reviewer role key remains in config, code or contract prose (no alias)", () => {
  const oldRole = ["pre", "PR", "reviewer"].join("-");
  const out = spawnSync(
    "git",
    // config.mjs names the old key only in its rename diagnostic.
    ["grep", "-l", oldRole, "--", ".devloops", "packages", "scripts", "cli", "skills", "agents", ".claude", ":(exclude,glob)packages/*/test/**", ":!packages/core/src/config/config.mjs"],
    { cwd: repoRoot, encoding: "utf8" },
  );
  assert.equal(out.stdout.trim(), "", `old role key found in: ${out.stdout}`);
  // git grep exits 1 on no match; any other status (e.g. 128) means the guard did not run.
  assert.equal(out.status, 1, `git grep failed: ${out.stderr}`);
});

test("main-agent contract cites the route-neutral PRE-PR-BEFORE-FIRST-PUSH scope", () => {
  const doc = readRepo("skills/docs/main-agent-contract.md").replace(/\s+/g, " ");
  assert.ok(/that pushes and opens a PR \(the scope `PRE-PR-BEFORE-FIRST-PUSH`/.test(doc), "sub-delegate sentence must cite PRE-PR-BEFORE-FIRST-PUSH");
});

test("PRE-PR-BEFORE-FIRST-PUSH names the pr create guard, its error code and the sanctioned writer", () => {
  const flat = ruleParagraph(readRepo(CONTRACT), "PRE-PR-BEFORE-FIRST-PUSH").replace(/\s+/g, " ");
  assert.ok(flat.includes("pre_pr_review_missing"), "rule must name the typed error code");
  assert.ok(flat.includes("loop pre-pr-review"), "rule must name the sanctioned writer command");
  assert.ok(flat.includes("cli/index.mjs pr create"), "rule must name the guarded command");
  assert.ok(flat.includes("only exempt path is a plan-doc promotion"), "rule must name plan-doc promotion as the only exemption");
  assert.ok(flat.includes("`--head`"), "rule must name the head the record binds to");
  const skill = readRepo(SKILL).replace(/\s+/g, " ");
  assert.ok(skill.includes("`pr create` (lightweight included) refuses without it"), "SKILL step 11b must cover --lightweight");
  assert.ok(skill.includes("gate resolve-role --role pre-push-reviewer --harness <claude|pi>"), "SKILL step 11b must name the role-model resolver for Claude and Pi");
  assert.ok(skill.includes("only exit 0"), "SKILL step 11b must stop the dispatch unless the resolver exits 0");
  assert.ok(!skill.includes("loop pre-pr-review --verdict"), "SKILL must not repeat the full writer command line");
  assert.ok(!readRepo("skills/docs/copilot-loop-operations.md").includes("loop pre-pr-review"), "operations doc must point to the rule, not the writer");
});

test("PRE-PR-STALE-SURFACE-SWEEP is cited in the pulled developer template and local implementation skills", () => {
  for (const rel of ["agents/templates/developer.md", "skills/local-implementation/SKILL.md", ".claude/skills/local-implementation/SKILL.md"]) {
    assert.ok(readRepo(rel).includes("PRE-PR-STALE-SURFACE-SWEEP"), `${rel} must cite PRE-PR-STALE-SURFACE-SWEEP`);
  }
});

test("PRE-PR-STALE-SURFACE-SWEEP compares only In scope and Non-goals, because pr create renders the AC and DoD sections", () => {
  const sweep = readRepo("skills/docs/pre-pr-review-contract.md");
  assert.match(sweep, /compares the PR body's In scope and Non-goals items with the linked issue body/);
  assert.doesNotMatch(sweep, /In scope, Acceptance criteria, Definition of done and Non-goals items/);
});
