import assert from "node:assert/strict";
import { test } from "bun:test";

import { runCli as command } from "../../scripts/github/milestone.mts";
import { captureStream, exitCodeOf, makeGhStub } from "../_helpers.mjs";

const runCli = exitCodeOf(command);

const MILESTONE = { number: 4, title: "v1.3.0", state: "open", due_on: "2026-12-31T00:00:00Z", description: "d", html_url: "https://github.com/o/n/milestone/4" };
const SHAPED = { number: 4, title: "v1.3.0", state: "open", dueOn: "2026-12-31T00:00:00Z", description: "d", url: "https://github.com/o/n/milestone/4" };

async function run(argv, responses = [{ stdout: JSON.stringify(MILESTONE) }]) {
  const { run: stub, calls } = makeGhStub(responses);
  const stdout = captureStream();
  const stderr = captureStream();
  const code = await runCli(argv, { run: stub, stdout, stderr });
  return { code, calls, out: stdout.get(), err: stderr.get() };
}

test("create: posts the milestone and emits the documented shape", async () => {
  const { code, calls, out } = await run(["create", "--repo", "o/n", "--title", "v1.3.0", "--due-on", "2026-12-31", "--description", "d"]);
  assert.equal(code, 0);
  assert.deepEqual(calls, [["api", "-X", "POST", "repos/o/n/milestones", "-f", "title=v1.3.0", "-f", "due_on=2026-12-31T00:00:00Z", "-f", "description=d"]]);
  assert.deepEqual(JSON.parse(out), { ok: true, action: "created", repo: "o/n", milestone: SHAPED });
});

test("edit: sends each changed field to the milestone number", async () => {
  const cases = [
    [["--title", "v1.2.0"], ["title=v1.2.0"]],
    [["--due-on", "2027-01-15"], ["due_on=2027-01-15T00:00:00Z"]],
    [["--description", "new"], ["description=new"]],
    [["--state", "closed"], ["state=closed"]],
  ];
  for (const [flags, fields] of cases) {
    const { code, calls, out } = await run(["edit", "--repo", "o/n", "--milestone", "4", ...flags]);
    assert.equal(code, 0);
    assert.deepEqual(calls, [["api", "-X", "PATCH", "repos/o/n/milestones/4", ...fields.flatMap((f) => ["-f", f])]]);
    assert.equal(JSON.parse(out).action, "edited");
  }
});

test("edit: refuses an empty edit, an invalid date and a bad state with no gh call", async () => {
  for (const flags of [[], ["--due-on", "2026-02-30"], ["--due-on", "tomorrow"], ["--state", "merged"]]) {
    const { code, calls, err } = await run(["edit", "--repo", "o/n", "--milestone", "4", ...flags]);
    assert.equal(code, 1);
    assert.equal(calls.length, 0);
    assert.ok(JSON.parse(err).recovery);
  }
});

test("create and edit: a 422 already_exists answer becomes a title_exists refusal", async () => {
  const exists = [{ code: 1, stdout: JSON.stringify({ errors: [{ resource: "Milestone", code: "already_exists", field: "title" }] }), stderr: "gh: Validation Failed (HTTP 422)" }];
  for (const argv of [["create", "--repo", "o/n", "--title", "v1.3.0"], ["edit", "--repo", "o/n", "--milestone", "4", "--title", "v1.3.0"]]) {
    const { code, err } = await run(argv, exists);
    assert.equal(code, 1);
    const refusal = JSON.parse(err);
    assert.equal(refusal.ok, false);
    assert.equal(refusal.reason, "title_exists");
    assert.ok(refusal.recovery);
  }
});

test("a gh failure other than 422 exits 1 with a recovery", async () => {
  const { code, err } = await run(["create", "--repo", "o/n", "--title", "t"], [{ code: 1, stderr: "boom" }]);
  assert.equal(code, 1);
  assert.match(JSON.parse(err).error, /boom/);
  assert.ok(JSON.parse(err).recovery);
  assert.doesNotMatch(JSON.parse(err).recovery, /view-issue/);
});

test("--jq projects the result; an invalid --jq exits 2 before any gh call", async () => {
  const ok = await run(["create", "--repo", "o/n", "--title", "v1.3.0", "--jq", ".milestone.number"]);
  assert.equal(ok.code, 0);
  assert.equal(ok.out.trim(), "4");
  const bad = await run(["create", "--repo", "o/n", "--title", "v1.3.0", "--jq", "not!valid"]);
  assert.equal(bad.code, 2);
  assert.equal(bad.calls.length, 0);
});
