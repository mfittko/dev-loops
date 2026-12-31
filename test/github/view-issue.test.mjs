import assert from "node:assert/strict";
import { test } from "bun:test";

import { parseViewIssueCliArgs, viewIssue, runCli as commandCli } from "../../scripts/github/view-issue.mts";
import { captureStream, exitCodeOf, makeJsonGhStub as stubGh } from "../_helpers.mjs";

const runCli = exitCodeOf(commandCli);

const ISSUE = {
  number: 1354,
  title: "Fact-ground and deslop the intro deck",
  body: "## Summary\nApply the grounding pass to the intro deck.",
  state: "OPEN",
  author: { login: "mfittko" },
  labels: [],
};

test("parseViewIssueCliArgs: defaults include the loop field set", () => {
  const out = parseViewIssueCliArgs(["--repo", "o/n", "--issue", "1354"]);
  assert.equal(out.repo, "o/n");
  assert.equal(out.issue, 1354);
  assert.match(out.ghFields, /body/);
  assert.match(out.ghFields, /state/);
});

test("parseViewIssueCliArgs: requires --repo and --issue", () => {
  assert.throws(() => parseViewIssueCliArgs(["--repo", "o/n"]), /requires both --repo/);
  assert.throws(() => parseViewIssueCliArgs(["--issue", "1"]), /requires both --repo/);
});

test("parseViewIssueCliArgs: --json overrides fields and rejects junk", () => {
  const out = parseViewIssueCliArgs(["--repo", "o/n", "--issue", "1", "--json", "state, body"]);
  assert.equal(out.ghFields, "state,body");
  assert.throws(() => parseViewIssueCliArgs(["--repo", "o/n", "--issue", "1", "--json", "state;drop"]), /field names/);
  assert.throws(() => parseViewIssueCliArgs(["--repo", "o/n", "--issue", "1", "--json", " "]), /at least one field/);
});

test("viewIssue: passes the field list to gh and returns the object", async () => {
  const { run, calls } = stubGh(ISSUE);
  const result = await viewIssue({ repo: "o/n", issue: 1354, fields: "number,state,body" }, { run });
  assert.equal(result.ok, true);
  assert.equal(result.issue.number, 1354);
  assert.deepEqual(calls[0], ["issue", "view", "1354", "--repo", "o/n", "--json", "number,state,body"]);
});

test("viewIssue: throws when gh fails", async () => {
  const { run } = stubGh(null, { code: 1, stderr: "no issue" });
  await assert.rejects(() => viewIssue({ repo: "o/n", issue: 1354, fields: "state" }, { run }), /no issue/);
});

test("viewIssue: throws when gh returns a non-object", async () => {
  const { run } = stubGh([1, 2]);
  await assert.rejects(() => viewIssue({ repo: "o/n", issue: 1354, fields: "state" }, { run }), /The answer of GitHub has no field state/);
});

// Wiring: the command's parser, viewIssue and its `.issue` root key. The shell rules are proved
// once in test/lib/run-read-command-cli.test.mjs.
test("runCli: --json body --jq .body resolves against the requested field (AC1)", async () => {
  const { run } = stubGh({ body: ISSUE.body });
  const stdout = captureStream();
  const code = await runCli(["--repo", "o/n", "--issue", "1354", "--json", "body", "--jq", ".body"], { run, stdout });
  assert.equal(code, 0);
  assert.equal(stdout.get().trim(), ISSUE.body);
});
