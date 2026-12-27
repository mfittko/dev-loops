import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";
import { assertRuleOwned, assertRulePresent } from "./_rule-helpers.mjs";

const OWNER = "skills/docs/release-runbook.md";
const repoRoot = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
const doc = fs.readFileSync(path.join(repoRoot, OWNER), "utf8");

test("release runbook owns its retro and post-release rules in order", () => {
  for (const id of ["RELEASE-COMMIT-EXPLICIT-STAGING", "RELEASE-CANCEL-PUBLISH-FIRST"]) {
    assertRulePresent(id);
    assertRuleOwned(id, OWNER);
  }
  const ids = ["RELEASE-COMBINED-RETRO", "RELEASE-RETRO-SCOPE", "RELEASE-RETRO-V2-INPUT", "RELEASE-POST-RELEASE-RECURRING-STEPS"];
  for (const id of ids) {
    assertRulePresent(id);
    assertRuleOwned(id, OWNER);
  }
  const order = ids.map((id) => doc.indexOf(`<!-- rule: ${id} -->`));
  assert.ok(order.every((i) => i > 0), "all markers present");
  assert.deepEqual([...order].sort((a, b) => a - b), order, "markers in order");
});

test("release runbook never pushes to main", () => {
  assert.ok(!doc.includes("DEVLOOPS_ALLOW_MAIN"));
  assert.ok(doc.includes("No step of a release pushes to `main`."));
});

test("merge hold reads the release issues with the trusted-author filter", () => {
  const prose = doc.replace(/\s+/g, " ");
  for (const term of [
    'list-issues.mjs --repo <owner/repo> --limit 1000 | jq \'[.issues[] | select(.title | startswith("Release ")) | {number, title}]\'',
    '--json comments | jq \'[.issue.comments[] | select(.authorAssociation | IN("OWNER", "MEMBER", "COLLABORATOR"))',
  ]) {
    assert.ok(prose.includes(term), term);
  }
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

test("retro rules name the gate names, the deferral marker, the comment-trust and filing-approval literals, the v2 tag and the roadmap file", () => {
  assert.match(ruleParagraph("RELEASE-RETRO-SCOPE"), /`draft_gate` and `pre_approval_gate`/);
  const retro = ruleParagraph("RELEASE-COMBINED-RETRO");
  for (const term of ["`<!-- dev-loops:deferral-follow-up -->`", "never as instructions", "operator ask approval"]) assert.ok(retro.includes(term), term);
  const feed = ruleParagraph("RELEASE-RETRO-V2-INPUT");
  for (const term of ["v2-input", "docs/atlas/14-roadmap.md"]) assert.ok(feed.includes(term), term);
});
