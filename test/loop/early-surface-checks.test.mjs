import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { initSizeBudgetFixtureRepo, runGitFixture } from "../_helpers.mjs";
import { evaluateEarlySurface } from "../../scripts/loop/early-surface-checks.mjs";
import { buildGateCoordinationEvaluatorInput } from "../../scripts/loop/detect-pr-gate-coordination-state.mjs";
import { evaluatePrGateCoordination } from "@dev-loops/core/loop/pr-gate-coordination";

const git = (cwd, ...args) => runGitFixture(cwd, args);

test("a decision-shaped change pushed after PR creation is reported as a tripwire block before any ready flip", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-early-surface-"));
  try {
    await initSizeBudgetFixtureRepo(tempDir);
    const first = await evaluateEarlySurface({ baseRefName: "main", head: "HEAD", repoRoot: tempDir });
    assert.equal(first.adrTripwire.outcome, "pass");

    await mkdir(path.join(tempDir, "skills/docs"), { recursive: true });
    await writeFile(path.join(tempDir, "skills/docs/sample-contract.md"), "# Sample\n", "utf8");
    git(tempDir, "add", ".");
    git(tempDir, "commit", "-q", "-m", "decision-shaped");
    const head = git(tempDir, "rev-parse", "HEAD");

    const earlySurface = await evaluateEarlySurface({ baseRefName: "main", head, prBody: "", repoRoot: tempDir });
    assert.equal(earlySurface.adrTripwire.outcome, "block");
    assert.equal(earlySurface.adrTripwire.remedies.length, 2);

    const input = buildGateCoordinationEvaluatorInput({
      context: {
        repo: "owner/repo", pr: 1, currentHeadSha: head, prData: { isDraft: true, state: "OPEN" },
        interpretation: { state: "pr_draft" }, disposition: { loopDisposition: "action_required" },
        gateEvidence: {}, refinementArtifact: null,
      },
      maxCopilotRounds: 1,
      draftGateConfig: { requireCi: false },
      preApprovalGateConfig: { requireCi: false },
      postConvergenceSignificantChange: false,
      earlySurface,
    });
    const result = evaluatePrGateCoordination(input);
    assert.equal(result.adrTripwire.outcome, "block");
    assert.equal(result.nextAction, "run_draft_gate");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// ADR-TRIPWIRE-EARLY-SURFACE: unnamedContractDocs (#3405)
const DOC_A = "skills/docs/a-contract.md";
const DOC_B = "skills/docs/b-contract.md";
const blockEval = async () => ({ outcome: "block", satisfiedBy: null, reasons: ["r"], triggers: [{ type: "contract-doc", path: DOC_A }, { type: "contract-doc", path: DOC_B }, { type: "gate-config", path: "x.json" }] });
const passEval = async () => ({ outcome: "pass", satisfiedBy: null, reasons: [], triggers: [] });
const sizeEval = async () => ({ outcome: "pass", wholeLogicLoc: 1, thresholds: null, waivable: false, reasons: [] });
const MATRIX_BODY = `## AC / DoD matrix\n\n| Acceptance criterion | Required completion evidence |\n|---|---|\n| Update the rule | The text of \`${DOC_A}\` is in the diff. |\n| Something else | A test. |\n`;
const run = (evaluateAdrTripwireFn, issueBody) => evaluateEarlySurface({ baseRefName: "main", head: "HEAD", issueBody, evaluateAdrTripwireFn, evaluatePrSizeBudgetFn: sizeEval });
const MATRIX_REMEDY = "name each unnamedContractDocs path in backticks in a row of the linked issue's AC / DoD matrix, or revert the edit";

test("a block with a matrix that names one of two contract docs lists the other in unnamedContractDocs", async () => {
  const { adrTripwire } = await run(blockEval, MATRIX_BODY);
  assert.deepEqual(adrTripwire.unnamedContractDocs, [DOC_B]);
  assert.equal(adrTripwire.remedies.at(-1), MATRIX_REMEDY);
  assert.equal(adrTripwire.remedies.length, 3);
});

test("a block with a matrix that names every contract doc carries an empty list and no extra remedy", async () => {
  const body = MATRIX_BODY.replace("A test.", `\`${DOC_B}\``);
  const { adrTripwire } = await run(blockEval, body);
  assert.deepEqual(adrTripwire.unnamedContractDocs, []);
  assert.equal(adrTripwire.remedies.length, 2);
});

test("no issueBody leaves the field without unnamedContractDocs", async () => {
  const { adrTripwire } = await run(blockEval, undefined);
  assert.equal("unnamedContractDocs" in adrTripwire, false);
  assert.equal(adrTripwire.remedies.length, 2);
});

test("a pass outcome leaves the field without unnamedContractDocs", async () => {
  const { adrTripwire } = await run(passEval, MATRIX_BODY);
  assert.equal("unnamedContractDocs" in adrTripwire, false);
  assert.deepEqual(adrTripwire.remedies, []);
});

test("an invalid matrix leaves the field without unnamedContractDocs", async () => {
  const { adrTripwire } = await run(blockEval, "## Problem\n\nNo matrix here.\n");
  assert.equal("unnamedContractDocs" in adrTripwire, false);
  assert.equal(adrTripwire.remedies.length, 2);
});

test("an unresolvable base yields unknown outcomes naming git fetch origin", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-early-surface-unknown-"));
  try {
    await initSizeBudgetFixtureRepo(tempDir);
    const result = await evaluateEarlySurface({ baseRefName: "no-such-branch", head: "HEAD", repoRoot: tempDir });
    assert.equal(result.adrTripwire.outcome, "unknown");
    assert.equal(result.sizeBudget.outcome, "unknown");
    assert.match(result.adrTripwire.reasons.join(" "), /git fetch origin/u);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
