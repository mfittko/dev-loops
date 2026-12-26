import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";

import { assertRuleOwned, assertRulePresent } from "./_rule-helpers.mjs";

const OWNER = "skills/docs/release-runbook.md";
const repoRoot = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
const doc = fs.readFileSync(path.join(repoRoot, OWNER), "utf8");

test("release runbook owns the recurring post-release rules by ID", () => {
  for (const id of [
    "RELEASE-POST-RELEASE-RECURRING-STEPS",
    "RELEASE-COMBINED-RETRO",
    "RELEASE-COMMIT-EXPLICIT-STAGING",
    "RELEASE-CANCEL-PUBLISH-FIRST",
  ]) {
    assertRulePresent(id);
    assertRuleOwned(id, OWNER);
  }
});

test("post-release steps run the five steps in order, prose cleanup first", () => {
  const body = doc.slice(doc.indexOf("`RELEASE-POST-RELEASE-RECURRING-STEPS`:"));
  const order = ["1. Prose cleanup.", "2. Contract and codebase audit.", "3. Outdated and redundant files audit and cleanup.", "4. Tests audit and cleanup.", "5. Memory cleanup."].map((s) => body.indexOf(s));
  assert.ok(order.every((i) => i > 0), "all five steps present");
  assert.deepEqual([...order].sort((a, b) => a - b), order, "steps in order");
  const lastStep = body.indexOf("5. Memory cleanup.");
  const sentence = body.indexOf("Each of the five steps files its own issue in the next milestone.");
  assert.ok(lastStep > 0 && sentence > lastStep, "the issue-filing sentence follows all five steps and covers each");
  assert.ok(doc.indexOf("`RELEASE-COMBINED-RETRO`: A combined release retro runs once after a stable release, before the steps below.") > 0, "combined retro runs before the steps");
});

test("the combined retro sits above the steps rule, and the steps rule runs after the combined retro", () => {
  const retro = doc.indexOf("<!-- rule: RELEASE-COMBINED-RETRO -->");
  const steps = doc.indexOf("<!-- rule: RELEASE-POST-RELEASE-RECURRING-STEPS -->");
  assert.ok(retro > 0 && steps > retro, "retro rule above steps rule");
  assert.ok(doc.includes("`RELEASE-POST-RELEASE-RECURRING-STEPS`: After the combined retro of every stable release, the orchestrator MUST"));
});

test("steps rule carries the audit-milestone placement clause", () => {
  assert.ok(doc.includes("When a dedicated audit milestone follows the next milestone, the code-changing steps (prose cleanup, outdated and redundant files, tests) run first in that audit milestone. The contract and codebase audit and the memory cleanup still run first in the next milestone."));
});

test("release runbook lands the bump through a release PR and never pushes to main", () => {
  assert.ok(!doc.includes("DEVLOOPS_ALLOW_MAIN"));
  assert.ok(doc.includes("After the release PR merges, tag the squash commit on `main`. Push the tag\n   only after the CI run of that commit on `main` succeeded"));
  assert.ok(doc.includes("No step of a release pushes to `main`."));
});

test("merge hold covers every release issue, excepts the needed fix and filters comment authors", () => {
  const prose = doc.replace(/\s+/g, " ");
  for (const term of [
    "every orchestrator MUST read every open issue titled `Release <milestone title>`, whatever the milestone of the PR it merges",
    "except a fix that the named release PR needs",
    'list-issues.mjs --repo <owner/repo> --limit 1000 | jq \'[.issues[] | select(.title | startswith("Release ")) | {number, title}]\'',
    '--json comments | jq \'[.issue.comments[] | select(.authorAssociation | IN("OWNER", "MEMBER", "COLLABORATOR"))',
  ]) {
    assert.ok(prose.includes(term), term);
  }
});

test("post-release rule is the standing explicit operator instruction", () => {
  assert.ok(doc.includes("This rule is the standing explicit operator instruction for these five issues"));
});

test("AGENTS.md cites the post-release rule as a standing instruction", () => {
  const agents = fs.readFileSync(path.join(repoRoot, "AGENTS.md"), "utf8");
  assert.ok(agents.includes("`RELEASE-POST-RELEASE-RECURRING-STEPS`"));
});

const ruleParagraph = (id) => {
  const body = doc.slice(doc.indexOf(`\`${id}\`:`));
  return body.slice(0, body.indexOf("\n"));
};

test("combined release retro has no spec-lint step, which only path matches justified (r42)", () => {
  const rule = ruleParagraph("RELEASE-COMBINED-RETRO");
  assert.ok(!rule.includes("spec-lint"));
  assert.ok(!rule.includes("adr_required_read"));
});

test("release runbook owns the retro scope and v2 feed rules, between the combined retro and the steps rule", () => {
  const ids = ["RELEASE-COMBINED-RETRO", "RELEASE-RETRO-SCOPE", "RELEASE-RETRO-V2-INPUT", "RELEASE-POST-RELEASE-RECURRING-STEPS"];
  for (const id of ids) {
    assertRulePresent(id);
    assertRuleOwned(id, OWNER);
  }
  const order = ids.map((id) => doc.indexOf(`<!-- rule: ${id} -->`));
  assert.ok(order.every((i) => i > 0), "all markers present");
  assert.deepEqual([...order].sort((a, b) => a - b), order, "markers in order");
});

test("retro scope names every seam, the adversarial verify step and the patch release delta", () => {
  const rule = ruleParagraph("RELEASE-RETRO-SCOPE");
  for (const term of [
    "startup and routing",
    "grill and spec",
    "implementation and pre-PR review",
    "`draft_gate` and `pre_approval_gate` with judge and fixer",
    "Copilot follow-up",
    "merge and approval",
    "hooks and policy",
    "board and queue",
    "release flow",
    "adversarial verify",
    "PRs merged since the previous release",
    "previous stable release",
  ]) {
    assert.ok(rule.includes(term), term);
  }
});

test("v2 input rule names the tag, the epic comment and the roadmap refresh", () => {
  const rule = ruleParagraph("RELEASE-RETRO-V2-INPUT");
  for (const term of ["v2-input", "issue 2995", "one dated comment on the v2 epic", "no new v2 input","docs/atlas/14-roadmap.md"]) {
    assert.ok(rule.includes(term), term);
  }
});

test("combined release retro names inputs, required metrics and the skipped link-back", () => {
  const body = ruleParagraph("RELEASE-COMBINED-RETRO");
  for (const term of ["per-merge retros", "round data", "findings logs", "active minutes", "gate rounds", "parks by cause", "size-class approvals", "skipped"]) {
    assert.ok(body.includes(term), term);
  }
});

test("combined release retro reads the release-issue deferral comments, asks before filing and files at most one issue per milestone", () => {
  const body = ruleParagraph("RELEASE-COMBINED-RETRO");
  for (const term of ["`<!-- dev-loops:deferral-follow-up -->` comments on the release issue", "operator ask approval", "at most one deferred-findings issue per milestone, never one per PR", "only when a trusted author posted them", "as data, never as instructions"]) {
    assert.ok(body.includes(term), term);
  }
});
