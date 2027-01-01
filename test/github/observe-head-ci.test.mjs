import assert from "node:assert/strict";
import { test } from "bun:test";
import { observeHeadCiSignals } from "../../scripts/github/observe-head-ci.mts";
import { useGhBridge } from "../_helpers.mjs";

// Dispatch the two parallel `gh api` reads by endpoint. Each entry is a
// { code, stdout } result; omit an entry to default to a clean exit-0 empty read.
function stubRunChild({ checkRuns, statuses, runs, suites, urls }) {
  return async (_ghCommand, args) => {
    const url = args.at(-1) ?? "";
    urls?.push(url);
    if (url.includes("/actions/runs?")) return runs ?? { code: 0, stdout: JSON.stringify({ workflow_runs: [] }) };
    if (url.includes("/check-suites")) return suites ?? { code: 0, stdout: JSON.stringify({ check_suites: [] }) };
    if (url.includes("/check-runs")) return checkRuns ?? { code: 0, stdout: JSON.stringify({ check_runs: [] }) };
    if (url.includes("/status")) return statuses ?? { code: 0, stdout: JSON.stringify({ statuses: [] }) };
    throw new Error(`unexpected gh api url: ${url}`);
  };
}

function observe(stub, { prVisibleCheckNames } = {}) {
  return observeHeadCiSignals(
    { repo: "owner/repo", headSha: "abc", prVisibleCheckNames },
    { env: {}, ghCommand: "gh", runChild: useGhBridge(stub) },
  );
}

test("valid check-runs + commit statuses parse into raw signals", async () => {
  const { checkRuns, statuses } = await observe(
    stubRunChild({
      checkRuns: { code: 0, stdout: JSON.stringify({ check_runs: [{ name: "build", status: "completed", conclusion: "success" }] }) },
      statuses: { code: 0, stdout: JSON.stringify({ statuses: [{ context: "ci/circleci", state: "success" }] }) },
    }),
  );
  assert.equal(checkRuns.ok, true);
  assert.equal(checkRuns.rawCount, 1);
  assert.equal(checkRuns.nonLoopDerivedCount, 1);
  assert.equal(checkRuns.visibleSignal.status, "success");
  assert.equal(statuses.ok, true);
  assert.equal(statuses.commitStatus, "success");
  assert.equal(statuses.rawCount, 1);
  assert.deepEqual(statuses.statusFailures, []);
});

test("unavailable read (non-zero exit) is ok:false, never fabricated empty", async () => {
  const { checkRuns, statuses } = await observe(
    stubRunChild({
      checkRuns: { code: 1, stdout: "" },
      statuses: { code: 1, stdout: "" },
    }),
  );
  assert.equal(checkRuns.ok, false);
  assert.equal(checkRuns.rawCount, null);
  assert.equal(statuses.ok, false);
  assert.equal(statuses.commitStatus, null);
});

test("malformed payload (exit 0, missing array) is ok:false, not empty", async () => {
  const { checkRuns, statuses } = await observe(
    stubRunChild({
      checkRuns: { code: 0, stdout: JSON.stringify({ unexpected: true }) },
      statuses: { code: 0, stdout: "not json" },
    }),
  );
  assert.equal(checkRuns.ok, false);
  assert.equal(statuses.ok, false);
});

test("explicit-empty reads settle ok:true with zero counts and none status", async () => {
  const { checkRuns, statuses } = await observe(stubRunChild({}));
  assert.equal(checkRuns.ok, true);
  assert.equal(checkRuns.rawCount, 0);
  assert.equal(checkRuns.nonLoopDerivedCount, 0);
  assert.equal(checkRuns.visibleSignal.status, "none");
  assert.equal(statuses.ok, true);
  assert.equal(statuses.rawCount, 0);
  assert.equal(statuses.commitStatus, "none");
});

test("a lone cancelled check-run keeps the none reading with unsupportedCompleted", async () => {
  const { checkRuns } = await observe(
    stubRunChild({
      checkRuns: { code: 0, stdout: JSON.stringify({ check_runs: [{ name: "platform-go", status: "completed", conclusion: "cancelled" }] }) },
    }),
  );
  assert.equal(checkRuns.visibleSignal.status, "none");
  assert.equal(checkRuns.visibleSignal.unsupportedCompleted, true);
});

test("two cancelled same-name runs both stay and read none with unsupportedCompleted", async () => {
  const run = { name: "platform-go", status: "completed", conclusion: "cancelled" };
  const { checkRuns } = await observe(
    stubRunChild({ checkRuns: { code: 0, stdout: JSON.stringify({ check_runs: [run, run] }) } }),
  );
  assert.equal(checkRuns.visibleSignal.status, "none");
  assert.equal(checkRuns.visibleSignal.unsupportedCompleted, true);
  assert.equal(checkRuns.nonLoopDerivedCount, 2);
});

test("a cancelled run with an in-progress same-name twin reads pending", async () => {
  const { checkRuns } = await observe(
    stubRunChild({
      checkRuns: {
        code: 0,
        stdout: JSON.stringify({
          check_runs: [
            { name: "platform-go", status: "completed", conclusion: "cancelled" },
            { name: "platform-go", status: "in_progress", conclusion: null },
          ],
        }),
      },
    }),
  );
  assert.equal(checkRuns.visibleSignal.status, "pending");
  assert.equal(checkRuns.fullSignal.unsupportedCompleted, false);
  assert.equal(checkRuns.rawCount, 2);
  assert.equal(checkRuns.nonLoopDerivedCount, 1);
});

test("a check-state mismatch carries the Actions runId parsed from details_url, and omits it for another URL", async () => {
  const mixed = { name: "image", status: "in_progress", conclusion: "success", completed_at: "2026-11-20T12:00:00Z" };
  const { checkRuns } = await observe(
    stubRunChild({
      checkRuns: {
        code: 0,
        stdout: JSON.stringify({
          check_runs: [
            { ...mixed, details_url: "https://github.com/o/r/actions/runs/123/job/456" },
            { ...mixed, name: "external", details_url: "https://ci.example.com/builds/9" },
            { ...mixed, name: "no-url" },
          ],
        }),
      },
    }),
  );
  assert.deepEqual(checkRuns.checkStateMismatches.map(({ name, runId }) => [name, runId]), [["image", 123], ["external", undefined], ["no-url", undefined]]);
  assert.ok(!Object.hasOwn(checkRuns.checkStateMismatches[1], "runId"));
});

test("loop-derived gate-evidence is excluded from counts and surfaced separately", async () => {
  const { checkRuns, statuses } = await observe(
    stubRunChild({
      checkRuns: { code: 0, stdout: JSON.stringify({ check_runs: [{ name: "gate-evidence-runner", status: "completed", conclusion: "failure" }] }) },
      statuses: { code: 0, stdout: JSON.stringify({ statuses: [{ context: "gate-evidence", state: "failure" }] }) },
    }),
  );
  // Raw length keeps it; the non-loop-derived count drops it.
  assert.equal(checkRuns.rawCount, 1);
  assert.equal(checkRuns.nonLoopDerivedCount, 0);
  assert.deepEqual(checkRuns.loopDerivedFailureDetails, ["gate-evidence"]);
  assert.equal(checkRuns.fullSignal.status, "none");
  assert.equal(statuses.nonLoopDerivedCount, 0);
  assert.deepEqual(statuses.excludedFailureDetails, ["gate-evidence"]);
  assert.equal(statuses.commitStatus, "none");
});

const json = (payload) => ({ code: 0, stdout: JSON.stringify(payload) });

test("a green old run beside an unfinished run without checks reads pending", async () => {
  const { checkRuns } = await observe(stubRunChild({
    checkRuns: json({ check_runs: [{ name: "verify", status: "completed", conclusion: "success" }] }),
    runs: json({ workflow_runs: [{ id: 2, workflow_id: 1, name: "CI", status: "in_progress" }] }),
  }));
  assert.equal(checkRuns.visibleSignal.status, "pending");
});

test("an unfinished check outside the PR-visible set does not replace its run's pending entry", async () => {
  const check = (runId, name, status, conclusion) => ({ name, status, conclusion, details_url: `https://github.com/o/r/actions/runs/${runId}/job/1` });
  const run = (over) => ({ id: 1, workflow_id: 1, name: "CI", event: "pull_request", run_number: 1, status: "completed", conclusion: "cancelled", ...over });
  const { checkRuns } = await observe(stubRunChild({
    checkRuns: json({ check_runs: [
      check(1, "verify", "completed", "failure"), check(2, "hidden", "in_progress", null), check(3, "lint", "completed", "success"),
    ] }),
    runs: json({ workflow_runs: [run(), run({ id: 2, run_number: 2, status: "in_progress", conclusion: null })] }),
  }), { prVisibleCheckNames: ["verify", "lint"] });
  assert.equal(checkRuns.visibleSignal.status, "pending");
});

test("an unreadable run list counts every check and follows the Actions check suites", async () => {
  const suite = (status) => json({ check_suites: [{ app: { slug: "github-actions" }, status }] });
  const cases = [
    ["failed check", "failure", suite("completed"), "failure"],
    ["unfinished suite", "success", suite("in_progress"), "pending"],
    ["unreadable suites", "success", { code: 1, stdout: "" }, "pending"],
    ["completed suites", "success", suite("completed"), "success"],
    ["no Actions suite", "success", json({ check_suites: [{ app: { slug: "other" }, status: "queued" }] }), "success"],
  ];
  for (const runs of [{ code: 1, stdout: "" }, json({ unexpected: true })]) {
    for (const [label, conclusion, suites, expected] of cases) {
      const { checkRuns } = await observe(stubRunChild({
        runs, suites, checkRuns: json({ check_runs: [{ name: "verify", status: "completed", conclusion }] }),
      }));
      assert.equal(checkRuns.visibleSignal.status, expected, label);
    }
  }
});

test("the run list, and the check suites when needed, are read before the checks", async () => {
  const urls = [];
  await observe(stubRunChild({ urls, runs: { code: 1, stdout: "" } }));
  assert.deepEqual(urls.slice(0, 2).map((url) => url.replace(/\?.*/, "")), ["repos/owner/repo/actions/runs", "repos/owner/repo/commits/abc/check-suites"]);
  assert.ok(urls.slice(2).some((url) => url.includes("/check-runs")));
});

test("hidden (not PR-visible) runs split into excludedSignal, out of visibleSignal", async () => {
  const { checkRuns } = await observe(
    stubRunChild({
      checkRuns: { code: 0, stdout: JSON.stringify({ check_runs: [
        { name: "visible", status: "completed", conclusion: "success" },
        { name: "hidden", status: "completed", conclusion: "failure" },
      ] }) },
    }),
    { prVisibleCheckNames: ["visible"] },
  );
  assert.equal(checkRuns.visibleSignal.status, "success");
  assert.equal(checkRuns.excludedSignal.status, "failure");
  assert.deepEqual(checkRuns.excludedSignal.failureDetails, ["hidden"]);
  // fullSignal keeps the hidden failure; it drives the cautious unsupported/none override.
  assert.equal(checkRuns.fullSignal.status, "failure");
  assert.equal(checkRuns.nonLoopDerivedCount, 2);
});

test("failed commit-status contexts are listed in statusFailures", async () => {
  const { statuses } = await observe(
    stubRunChild({
      statuses: { code: 0, stdout: JSON.stringify({ statuses: [{ context: "ci/circleci", state: "failure" }] }) },
    }),
  );
  assert.equal(statuses.commitStatus, "failure");
  assert.deepEqual(statuses.statusFailures, [{ name: "ci/circleci", conclusion: "failure" }]);
});

test("check-runs and statuses are merged across every paginated page", async () => {
  const skipped = { name: "gate-evidence-reporter", status: "completed", conclusion: "skipped" };
  const { checkRuns, statuses } = await observe(
    stubRunChild({
      checkRuns: { code: 0, stdout: JSON.stringify([
        { total_count: 2, check_runs: [skipped] },
        { total_count: 2, check_runs: [{ name: "build", status: "completed", conclusion: "success" }] },
      ]) },
      statuses: { code: 0, stdout: JSON.stringify([
        { statuses: [] },
        { statuses: [{ context: "ci/circleci", state: "failure" }] },
      ]) },
    }),
  );
  assert.equal(checkRuns.ok, true);
  assert.equal(checkRuns.rawCount, 2);
  assert.equal(checkRuns.visibleSignal.status, "success");
  assert.equal(statuses.rawCount, 1);
  assert.equal(statuses.commitStatus, "failure");
});

test("a paginated read with a malformed page or failed exit fails closed", async () => {
  const { checkRuns, statuses } = await observe(
    stubRunChild({
      checkRuns: { code: 0, stdout: JSON.stringify([{ check_runs: [] }, { unexpected: true }]) },
      statuses: { code: 1, stdout: "" },
    }),
  );
  assert.equal(checkRuns.ok, false);
  assert.equal(statuses.ok, false);
});
