import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { onTestFinished, test } from "bun:test";

import {
  resolveLinkedIssuesFromPr,
  loadRefinementArtifact,
} from "../../scripts/loop/detect-pr-gate-coordination-state.mts";
import { runGhStub } from "../_github-fake-preload.mjs";
import { useGhBridge } from "../_helpers.mjs";

// Matrix body that detectIssueRefinementArtifact recognises as refined.
// #1951: the refinement floor is the authoritative AC→DoD mapping matrix.
const REFINED_BODY = [
  "## Acceptance criteria",
  "- [ ] first",
  "- [ ] second",
  "- [ ] third",
  "",
  "## Definition of done",
  "- [ ] tests pass",
  "",
  "## AC / DoD matrix",
  "| Criterion outcome | Required completion evidence |",
  "|---|---|",
  "| the feature works end to end | a focused test proves the feature works |",
  "",
  "## Non-goals",
  "- none",
].join("\n");

// Umbrella-style body: numbered "Required work" list, no ACs/DoD heading → not refined.
const UNREFINED_BODY = [
  "## Required work",
  "1. do #1019",
  "2. do #1050",
].join("\n");

// Write a fake `gh` on PATH that answers `gh issue view <n> --json body` from a
// number→body map. Missing entries exit non-zero (simulates a fetch failure).
async function writeIssueBodyGhStub(tempDir, bodiesByIssue) {
  const mapPath = path.join(tempDir, "issue-bodies.json");
  await writeFile(mapPath, JSON.stringify(bodiesByIssue), "utf8");
  const ghPath = path.join(tempDir, "gh");
  const script = `#!/usr/bin/env node
const { readFileSync } = require("node:fs");
const map = JSON.parse(readFileSync(process.env.GH_BODIES_PATH, "utf8"));
const args = process.argv.slice(2);
const issue = args[args.indexOf("view") + 1];
if (!(issue in map)) { process.exit(1); }
process.stdout.write(JSON.stringify({ body: map[issue] }) + "\\n");
`;
  await writeFile(ghPath, script, "utf8");
  await chmod(ghPath, 0o755);
  const env = { ...process.env, GH_BODIES_PATH: mapPath };
  useGhBridge(runGhStub(ghPath, env));
  return { env };
}

test("resolveLinkedIssuesFromPr: closingIssuesReferences with 3 entries returns all in order", () => {
  const prData = { closingIssuesReferences: [{ number: 1052 }, { number: 1019 }, { number: 1050 }] };
  assert.deepEqual(resolveLinkedIssuesFromPr(prData), [1052, 1019, 1050]);
});

test("resolveLinkedIssuesFromPr: body-only with 3 Closes lines returns 3 numbers in order", () => {
  const prData = { body: "Closes #1052\nFixes #1019\nResolves #1050" };
  assert.deepEqual(resolveLinkedIssuesFromPr(prData), [1052, 1019, 1050]);
});

test("resolveLinkedIssuesFromPr: single ref returns single-element array", () => {
  assert.deepEqual(resolveLinkedIssuesFromPr({ closingIssuesReferences: [{ number: 42 }] }), [42]);
  assert.deepEqual(resolveLinkedIssuesFromPr({ body: "Closes #42" }), [42]);
});

test("resolveLinkedIssuesFromPr: no refs returns empty array", () => {
  assert.deepEqual(resolveLinkedIssuesFromPr({ body: "no refs here" }), []);
  assert.deepEqual(resolveLinkedIssuesFromPr({}), []);
  assert.deepEqual(resolveLinkedIssuesFromPr(null), []);
});

test("resolveLinkedIssuesFromPr: duplicates collapsed, first-appearance order preserved", () => {
  assert.deepEqual(
    resolveLinkedIssuesFromPr({ closingIssuesReferences: [{ number: 5 }, { number: 5 }, { number: 7 }] }),
    [5, 7],
  );
  assert.deepEqual(
    resolveLinkedIssuesFromPr({ body: "Closes #5\nFixes #5\nResolves #7" }),
    [5, 7],
  );
});

test("loadRefinementArtifact: umbrella draft PR where 2 of 3 issues have ACs → present", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "umbrella-"));
  onTestFinished(() => rm(tempDir, { recursive: true, force: true }));
  const { ghCommand, env } = await writeIssueBodyGhStub(tempDir, {
    1052: UNREFINED_BODY,
    1019: REFINED_BODY,
    1050: REFINED_BODY,
  });
  const prData = { closingIssuesReferences: [{ number: 1052 }, { number: 1019 }, { number: 1050 }] };
  const result = await loadRefinementArtifact(
    { repo: "owner/repo", prData, prDraft: true, prClosed: false, prMerged: false },
    { env, ghCommand },
  );
  assert.equal(result.status, "present");
  assert.equal(result.finding, null);
  assert.deepEqual(result.linkedIssues, [1052, 1019, 1050]);
  assert.deepEqual(result.refinedIssues, [1019, 1050]);
  assert.equal(result.linkedIssue, 1019);
  assert.match(result.reason, /umbrella PR closes #1052, #1019, #1050/);
  assert.equal(result._onlyEnforcedWhenDraft, true);
});

test("loadRefinementArtifact: umbrella draft PR where NONE have ACs → missing", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "umbrella-"));
  onTestFinished(() => rm(tempDir, { recursive: true, force: true }));
  const { ghCommand, env } = await writeIssueBodyGhStub(tempDir, {
    1052: UNREFINED_BODY,
    1019: UNREFINED_BODY,
    1050: UNREFINED_BODY,
  });
  const prData = { closingIssuesReferences: [{ number: 1052 }, { number: 1019 }, { number: 1050 }] };
  const result = await loadRefinementArtifact(
    { repo: "owner/repo", prData, prDraft: true, prClosed: false, prMerged: false },
    { env, ghCommand },
  );
  assert.equal(result.status, "missing");
  assert.equal(result.finding, "missing_refinement_artifact");
  assert.deepEqual(result.refinedIssues, []);
  assert.equal(result._onlyEnforcedWhenDraft, true);
});

test("loadRefinementArtifact: umbrella draft PR where some fetches fail and no fetched issue is refined → missing", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "umbrella-"));
  onTestFinished(() => rm(tempDir, { recursive: true, force: true }));
  // 1052 omitted → fetch fails (body null); 1019/1050 fetch but are unrefined.
  // allFailed is false (not every fetch failed), so this exercises the mixed
  // partial-failure branch, not the allFailed branch.
  const { ghCommand, env } = await writeIssueBodyGhStub(tempDir, {
    1019: UNREFINED_BODY,
    1050: UNREFINED_BODY,
  });
  const prData = { closingIssuesReferences: [{ number: 1052 }, { number: 1019 }, { number: 1050 }] };
  const result = await loadRefinementArtifact(
    { repo: "owner/repo", prData, prDraft: true, prClosed: false, prMerged: false },
    { env, ghCommand },
  );
  assert.equal(result.status, "missing");
  assert.equal(result.finding, "missing_refinement_artifact");
  assert.deepEqual(result.refinedIssues, []);
  assert.match(result.reason, /No linked issue \(#1052, #1019, #1050\) carries a refinement artifact/);
  assert.equal(result._onlyEnforcedWhenDraft, true);
});

test("loadRefinementArtifact: single-issue draft PR unchanged — present when refined", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "single-"));
  onTestFinished(() => rm(tempDir, { recursive: true, force: true }));
  const { ghCommand, env } = await writeIssueBodyGhStub(tempDir, { 42: REFINED_BODY });
  const prData = { closingIssuesReferences: [{ number: 42 }] };
  const result = await loadRefinementArtifact(
    { repo: "owner/repo", prData, prDraft: true, prClosed: false, prMerged: false },
    { env, ghCommand },
  );
  assert.equal(result.status, "present");
  assert.equal(result.linkedIssue, 42);
  assert.deepEqual(result.linkedIssues, [42]);
  // Single-issue reason is the raw artifact reason (no umbrella framing).
  assert.match(result.reason, /AC→DoD mapping matrix/);
});

test("loadRefinementArtifact: single-issue draft PR unchanged — missing when unrefined", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "single-"));
  onTestFinished(() => rm(tempDir, { recursive: true, force: true }));
  const { ghCommand, env } = await writeIssueBodyGhStub(tempDir, { 42: UNREFINED_BODY });
  const prData = { closingIssuesReferences: [{ number: 42 }] };
  const result = await loadRefinementArtifact(
    { repo: "owner/repo", prData, prDraft: true, prClosed: false, prMerged: false },
    { env, ghCommand },
  );
  assert.equal(result.status, "missing");
  assert.equal(result.finding, "missing_refinement_artifact");
});

test("loadRefinementArtifact: no linked issue on draft PR → missing (unchanged)", async () => {
  const result = await loadRefinementArtifact(
    { repo: "owner/repo", prData: { body: "no refs" }, prDraft: true, prClosed: false, prMerged: false },
    { env: process.env, ghCommand: "gh" },
  );
  assert.equal(result.status, "missing");
  assert.equal(result.finding, "missing_refinement_artifact");
  assert.equal(result.linkedIssue, null);
});

// #1621: a ready (non-draft) open PR is NOT subject to the draft-gate
// refinement ENFORCEMENT (status stays "unknown", finding null), but the linked
// issue's AC data is now fetched so the pre_approval_gate unticked-AC
// precondition has the spec-of-record to read. The refinement check itself
// stays informational only — it does not block a ready PR on a missing artifact.
test("loadRefinementArtifact: non-draft open PR stays informational (unknown) but fetches the spec-of-record AC data (#1621)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "ready-ac-"));
  onTestFinished(() => rm(tempDir, { recursive: true, force: true }));
  const { ghCommand, env } = await writeIssueBodyGhStub(tempDir, {
    1052: UNREFINED_BODY,
    1019: REFINED_BODY,
    1050: REFINED_BODY,
  });
  const result = await loadRefinementArtifact(
    {
      repo: "owner/repo",
      prData: { closingIssuesReferences: [{ number: 1052 }, { number: 1019 }, { number: 1050 }] },
      prDraft: false,
      prClosed: false,
      prMerged: false,
    },
    { env, ghCommand },
  );
  assert.equal(result.status, "unknown");
  assert.equal(result.finding, null);
  assert.equal(result._onlyEnforcedWhenDraft, false);
  assert.deepEqual(result.linkedIssues, [1052, 1019, 1050]);
  assert.deepEqual(result.refinedIssues, [1019, 1050]);
  assert.equal(result.linkedIssue, 1019);
  // The first PRESENT artifact's AC data is surfaced for the pre_approval_gate
  // unticked-AC check; REFINED_BODY's three ACs are all unticked `- [ ]`.
  assert.deepEqual(result.acItems, ["first", "second", "third"]);
  assert.deepEqual(result.uncheckedAcItems, ["first", "second", "third"]);
  assert.match(result.reason, /informational only/);
});

test("loadRefinementArtifact: non-draft open PR with a fetch failure stays unknown with unavailable AC data (#1621)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "ready-ac-fail-"));
  onTestFinished(() => rm(tempDir, { recursive: true, force: true }));
  const { ghCommand, env } = await writeIssueBodyGhStub(tempDir, {});
  const result = await loadRefinementArtifact(
    {
      repo: "owner/repo",
      prData: { closingIssuesReferences: [{ number: 1052 }] },
      prDraft: false,
      prClosed: false,
      prMerged: false,
    },
    { env, ghCommand },
  );
  assert.equal(result.status, "unknown");
  assert.equal(result.finding, undefined);
  assert.deepEqual(result.linkedIssues, [1052]);
  assert.match(result.reason, /Failed to fetch issue bodies/);
});
