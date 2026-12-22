import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { test } from "bun:test";

import {
  applyTick,
  tickVerifiedCheckboxes,
  parseTickVerifiedCliArgs,
  runCli,
} from "../../scripts/github/tick-verified-checkboxes.mjs";
import { captureStream, makeGhStub } from "../_helpers.mjs";

const stubGh = (responses) => makeGhStub(responses);

function bodyJson(body) {
  return { stdout: `${JSON.stringify({ body })}\n` };
}

// --- pure function ---

test("tickVerifiedCheckboxes: flips only exact-matched unchecked items", () => {
  const body = "- [ ] Alpha\n- [ ] Beta\n";
  const out = tickVerifiedCheckboxes(body, ["Alpha"]);
  assert.equal(out.body, "- [x] Alpha\n- [ ] Beta\n");
  assert.deepEqual(out.flipped, ["Alpha"]);
});

test("tickVerifiedCheckboxes (#2898): flips a row ending in U+2028 under the shared row grammar", () => {
  const out = tickVerifiedCheckboxes("- [ ] Docs \n", ["Docs"]);
  assert.deepEqual(out.flipped, ["Docs"]);
  assert.equal(out.body, `- [x] Docs${String.fromCharCode(0x2028)}\n`);
});

test("tickVerifiedCheckboxes: never blanket-checks unverified labels", () => {
  const body = "- [ ] Alpha\n- [ ] Beta\n";
  const out = tickVerifiedCheckboxes(body, ["Gamma"]);
  assert.equal(out.body, body);
  assert.deepEqual(out.flipped, []);
  assert.deepEqual(out.unmatched, ["Gamma"]);
});

test("tickVerifiedCheckboxes: partial label match does not flip", () => {
  const body = "- [ ] Alpha criterion one\n";
  const out = tickVerifiedCheckboxes(body, ["Alpha"]);
  assert.equal(out.body, body);
  assert.deepEqual(out.flipped, []);
});

test("tickVerifiedCheckboxes: never unchecks an already-checked item", () => {
  const body = "- [x] Alpha\n";
  const out = tickVerifiedCheckboxes(body, ["Beta"]);
  assert.equal(out.body, body);
});

test("tickVerifiedCheckboxes: idempotent — already-[x] verified label is not in flipped nor unmatched", () => {
  const body = "- [x] Alpha\n";
  const out = tickVerifiedCheckboxes(body, ["Alpha"]);
  assert.equal(out.body, body);
  assert.deepEqual(out.flipped, []);
  assert.deepEqual(out.unmatched, []);
});

test("tickVerifiedCheckboxes: reports absent verified labels as unmatched", () => {
  const body = "- [ ] Alpha\n";
  const out = tickVerifiedCheckboxes(body, ["Alpha", "Missing"]);
  assert.deepEqual(out.flipped, ["Alpha"]);
  assert.deepEqual(out.unmatched, ["Missing"]);
});

test("tickVerifiedCheckboxes: preserves indentation and */+ bullets", () => {
  const body = "  * [ ] Alpha\n    + [ ] Beta\n";
  const out = tickVerifiedCheckboxes(body, ["Alpha", "Beta"]);
  assert.equal(out.body, "  * [x] Alpha\n    + [x] Beta\n");
});

// #1877 round-1 grammar parity: the extractor (parseChecklistItems in
// packages/core/src/loop/issue-refinement-artifact.mjs) accepts ordered
// `N.`/`N)` and blockquote-nested forms; the tick tool must flip every form
// the extractor surfaces, or a genuinely-verified ordered-form box stays
// unchecked and permanently blocks the deterministic pre-approval check.
test("tickVerifiedCheckboxes: flips ordered N./N) and blockquote-nested forms (extractor grammar parity)", () => {
  const body = "1. [ ] Alpha\n2) [ ] Beta\n> - [ ] Gamma\n> > - [ ] Delta\n";
  const out = tickVerifiedCheckboxes(body, ["Alpha", "Beta", "Gamma", "Delta"]);
  assert.equal(out.body, "1. [x] Alpha\n2) [x] Beta\n> - [x] Gamma\n> > - [x] Delta\n");
  assert.deepEqual(out.flipped, ["Alpha", "Beta", "Gamma", "Delta"]);
  assert.deepEqual(out.unmatched, []);
});

test("tickVerifiedCheckboxes: indented ordered forms flip byte-stably (indent, marker, and CRLF preserved)", () => {
  const body = "  1. [ ] Alpha\r\n";
  const out = tickVerifiedCheckboxes(body, ["Alpha"]);
  assert.equal(out.body, "  1. [x] Alpha\r\n");
});

test("tickVerifiedCheckboxes: tolerates uppercase [X] as already-checked", () => {
  const body = "- [X] Alpha\n";
  const out = tickVerifiedCheckboxes(body, ["Alpha"]);
  assert.equal(out.body, body);
  assert.deepEqual(out.flipped, []);
});

test("tickVerifiedCheckboxes: does not mutate non-checkbox text", () => {
  const body = "# Heading\nSome prose with [ ] not a checkbox.\n- regular bullet\n- [ ] Alpha\n";
  const out = tickVerifiedCheckboxes(body, ["Alpha"]);
  assert.equal(out.body, "# Heading\nSome prose with [ ] not a checkbox.\n- regular bullet\n- [x] Alpha\n");
});

test("tickVerifiedCheckboxes: matches label ignoring surrounding whitespace on the line", () => {
  const body = "- [ ]   Alpha  \n";
  const out = tickVerifiedCheckboxes(body, ["Alpha"]);
  assert.deepEqual(out.flipped, ["Alpha"]);
});

test("tickVerifiedCheckboxes: preserves CRLF line endings when flipping", () => {
  const body = "- [ ] Alpha\r\n- [ ] Beta\r\n";
  const out = tickVerifiedCheckboxes(body, ["Alpha"]);
  assert.deepEqual(out.flipped, ["Alpha"]);
  assert.ok(out.body.includes("- [x] Alpha\r\n"), `expected CRLF-preserved flip, got: ${JSON.stringify(out.body)}`);
  assert.ok(out.body.includes("- [ ] Beta\r\n"), "Beta should be untouched with its CRLF intact");
});

test("tickVerifiedCheckboxes: duplicate identical labels flip every line but report once", () => {
  const body = "- [ ] Alpha\n- [ ] Alpha\n";
  const out = tickVerifiedCheckboxes(body, ["Alpha"]);
  assert.equal(out.body, "- [x] Alpha\n- [x] Alpha\n");
  assert.deepEqual(out.flipped, ["Alpha"]);
});

// --- CLI parse ---

test("parseTickVerifiedCliArgs: requires --repo and at least one of --pr/--issue", () => {
  assert.throws(() => parseTickVerifiedCliArgs(["--verified", "Alpha"]), /requires --repo/);
  assert.throws(() => parseTickVerifiedCliArgs(["--repo", "o/n", "--verified", "Alpha"]), /at least one of --pr/);
});

test("parseTickVerifiedCliArgs: accepts --issue alone (no --pr)", () => {
  const out = parseTickVerifiedCliArgs(["--repo", "o/n", "--issue", "42", "--verified", "Alpha"]);
  assert.equal(out.issue, 42);
  assert.equal(out.pr, undefined);
});

test("parseTickVerifiedCliArgs: requires at least one --verified", () => {
  assert.throws(() => parseTickVerifiedCliArgs(["--repo", "o/n", "--pr", "1"]), /at least one --verified is required/);
});

test("parseTickVerifiedCliArgs: collects repeated --verified labels", () => {
  const out = parseTickVerifiedCliArgs(["--repo", "o/n", "--pr", "1", "--verified", "Alpha", "--verified", "Beta"]);
  assert.deepEqual(out.verified, ["Alpha", "Beta"]);
  assert.equal(out.dryRun, false);
});

test("parseTickVerifiedCliArgs: rejects empty and whitespace-only --verified labels", () => {
  // Empty string is rejected upstream by requireTokenValue ("Missing value");
  // whitespace-only survives that check and is caught by the non-empty guard.
  assert.throws(
    () => parseTickVerifiedCliArgs(["--repo", "o/n", "--pr", "1", "--verified", ""]),
    /must be a non-empty label|Missing value for --verified/,
  );
  assert.throws(
    () => parseTickVerifiedCliArgs(["--repo", "o/n", "--pr", "1", "--verified", "   "]),
    /must be a non-empty label/,
  );
});

// --- CLI flow (stubbed gh) ---

test("runCli: fetches body then issues one gh pr edit with the flipped body", async () => {
  const { run, calls } = stubGh([
    bodyJson("## Acceptance criteria\n- [ ] Alpha\n- [ ] Beta\n"),
    { stdout: "https://github.com/o/n/pull/17\n" },
  ]);
  const stdout = captureStream();
  const code = await runCli(["--repo", "o/n", "--pr", "17", "--verified", "Alpha"], { run, stdout });
  assert.equal(code, 0);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], ["pr", "view", "17", "--repo", "o/n", "--json", "body"]);
  assert.equal(calls[1][0], "pr");
  assert.equal(calls[1][1], "edit");
  assert.notEqual(calls[1].indexOf("--body"), -1);
  assert.equal(calls[1][calls[1].indexOf("--body") + 1], "## Acceptance criteria\n- [x] Alpha\n- [ ] Beta\n");
  assert.match(stdout.get(), /"edited":true/);
});

test("runCli: --issue ticks the linked issue body via gh issue edit", async () => {
  const { run, calls } = stubGh([
    bodyJson("- [ ] Alpha\n- [ ] Beta\n"), // gh issue view --json body
    { stdout: '{"assignees":[]}' },          // edit-issue ownership read
    bodyJson("- [ ] Alpha\n- [ ] Beta\n"), // edit-issue guard body read
    { stdout: "" },                          // gh issue edit
  ]);
  let editedBody;
  const runCapturing = async (cmd, args, env) => {
    if (args[0] === "issue" && args[1] === "edit") {
      const idx = args.indexOf("--body-file");
      if (idx !== -1) editedBody = readFileSync(args[idx + 1], "utf8");
    }
    return run(cmd, args, env);
  };
  const stdout = captureStream();
  const code = await runCli(["--repo", "o/n", "--issue", "42", "--verified", "Alpha"], { run: runCapturing, stdout });
  assert.equal(code, 0);
  assert.equal(calls.length, 4);
  assert.deepEqual(calls[0], ["issue", "view", "42", "--repo", "o/n", "--json", "body"]);
  assert.equal(calls[3][0], "issue");
  assert.equal(calls[3][1], "edit");
  assert.equal(editedBody, "- [x] Alpha\n- [ ] Beta\n");
  assert.match(stdout.get(), /"issue":42/);
  assert.match(stdout.get(), /"issueEdited":true/);
});

test("runCli: --pr and --issue together sync both bodies in one call", async () => {
  const { run, calls } = stubGh([
    bodyJson("- [ ] Alpha\n"),   // gh pr view
    bodyJson("- [ ] Alpha\n"),   // gh issue view
    { stdout: '{"assignees":[]}' }, // edit-issue ownership read
    bodyJson("- [ ] Alpha\n"),   // edit-issue guard body read
    { stdout: "" },               // gh issue edit
    bodyJson("- [ ] Alpha\n"),   // gh pr view after the issue tick
    { stdout: "url\n" },          // gh pr edit
  ]);
  const stdout = captureStream();
  const code = await runCli(["--repo", "o/n", "--pr", "17", "--issue", "42", "--verified", "Alpha"], { run, stdout });
  assert.equal(code, 0);
  assert.equal(calls.length, 7);
  assert.deepEqual(calls.map((args) => `${args[0]} ${args[1]}`).filter((c) => c === "pr view" || c.endsWith(" edit")), ["pr view", "issue edit", "pr view", "pr edit"]);
  assert.match(stdout.get(), /"pr":17/);
  assert.match(stdout.get(), /"edited":true/);
  assert.match(stdout.get(), /"issue":42/);
  assert.match(stdout.get(), /"issueEdited":true/);
});

test("runCli: --pr and --issue on an issue assigned to another person edits neither body", async () => {
  const { run, calls } = stubGh([
    bodyJson("- [ ] Alpha\n"),                  // gh pr view
    bodyJson("- [ ] Alpha\n"),                  // gh issue view
    { stdout: '{"assignees":[{"login":"alice"}]}' }, // edit-issue ownership read
    { stdout: '{"login":"bob"}' },               // viewer login
  ]);
  const stderr = captureStream();
  const code = await runCli(["--repo", "o/n", "--pr", "17", "--issue", "42", "--verified", "Alpha"], { run, stderr, env: {} });
  assert.equal(code, 1);
  assert.match(stderr.get(), /alice/);
  assert.equal(calls.filter((args) => args[1] === "edit").length, 0);
});

test("runCli: --pr and --issue with a failing gh pr view edits neither body", async () => {
  const { run, calls } = stubGh([{ code: 1, stderr: "no such PR" }]);
  const stderr = captureStream();
  const code = await runCli(["--repo", "o/n", "--pr", "17", "--issue", "42", "--verified", "Alpha"], { run, stderr, stdout: captureStream() });
  assert.equal(code, 1);
  assert.match(stderr.get(), /gh pr view failed: no such PR/);
  assert.equal(calls.filter((args) => args[1] === "edit").length, 0);
});

const combinedArgs = ["--repo", "o/n", "--pr", "17", "--issue", "42", "--verified", "Alpha"];
// gh responses up to and including the issue edit
const beforeSecondPrRead = () => [
  bodyJson("- [ ] Alpha\n"),
  bodyJson("- [ ] Alpha\n"),
  { stdout: '{"assignees":[]}' },
  bodyJson("- [ ] Alpha\n"),
  { stdout: "" },
];

test("runCli: --pr and --issue write the PR body read after the issue tick", async () => {
  const { run, calls } = stubGh([
    // Beta is checked only in the first read, so a stale currentBody baseline trips the untick guard.
    bodyJson("- [ ] Alpha\n- [x] Beta\n"),
    ...beforeSecondPrRead().slice(1),
    bodyJson("- [ ] Alpha\n- [ ] Beta\nadded meanwhile\n"),
    { stdout: "url\n" },
  ]);
  const code = await runCli(combinedArgs, { run, stdout: captureStream() });
  assert.equal(code, 0);
  const write = calls.at(-1);
  assert.equal(write[write.indexOf("--body") + 1], "- [x] Alpha\n- [ ] Beta\nadded meanwhile\n");
});

test("runCli: --pr and --issue with a failing second gh pr view keeps the issue edit and names the rerun", async () => {
  const { run, calls } = stubGh([...beforeSecondPrRead(), { code: 1, stderr: "rate limited" }]);
  const stderr = captureStream();
  const code = await runCli(combinedArgs, { run, stderr, stdout: captureStream() });
  assert.equal(code, 1);
  assert.match(stderr.get(), /gh pr view failed after the issue 42 tick: rate limited; rerun the same command/);
  assert.deepEqual(calls.filter((args) => args[1] === "edit").map((args) => args[0]), ["issue"]);
});

test("runCli: forwards the ticked body inline, not as --body-file", async () => {
  const { run, calls } = stubGh([
    bodyJson("- [ ] Alpha\n"),
    { stdout: "https://github.com/o/n/pull/17\n" },
  ]);
  const code = await runCli(["--repo", "o/n", "--pr", "17", "--verified", "Alpha"], { run, stdout: captureStream() });
  assert.equal(code, 0);
  assert.equal(calls[1].includes("--body-file"), false);
});

test("applyTick: removes its own temp dir after a successful flip flow", async () => {
  let bodyFile;
  const r = await applyTick("- [ ] Alpha\n", ["Alpha"], false, (f) => {
    bodyFile = f;
    assert.equal(existsSync(f), true);
  });
  assert.equal(r.edited, true);
  assert.equal(existsSync(dirname(bodyFile)), false, "temp dir should be cleaned up after edit");
});

test("runCli: no gh pr edit when nothing flips", async () => {
  const { run, calls } = stubGh([bodyJson("- [ ] Alpha\n")]);
  const stdout = captureStream();
  const code = await runCli(["--repo", "o/n", "--pr", "17", "--verified", "Missing"], { run, stdout });
  assert.equal(code, 0);
  assert.equal(calls.length, 1);
  assert.match(stdout.get(), /"edited":false/);
  assert.match(stdout.get(), /"unmatched":\["Missing"\]/);
});

test("runCli: --dry-run never edits even when items would flip", async () => {
  const { run, calls } = stubGh([bodyJson("- [ ] Alpha\n")]);
  const stdout = captureStream();
  const code = await runCli(["--repo", "o/n", "--pr", "17", "--verified", "Alpha", "--dry-run"], { run, stdout });
  assert.equal(code, 0);
  assert.equal(calls.length, 1);
  assert.match(stdout.get(), /"flipped":\["Alpha"\]/);
  assert.match(stdout.get(), /"edited":false/);
});

test("runCli: parse error exits 1 with stderr JSON", async () => {
  const stderr = captureStream();
  const code = await runCli(["--repo", "o/n", "--pr", "17"], { run: async () => {}, stderr, stdout: captureStream() });
  assert.equal(code, 1);
  assert.match(stderr.get(), /at least one --verified is required/);
});

test("runCli: gh pr view failure returns exit 1", async () => {
  const { run } = stubGh([{ code: 1, stderr: "no such PR" }]);
  const stderr = captureStream();
  const code = await runCli(["--repo", "o/n", "--pr", "17", "--verified", "Alpha"], { run, stderr, stdout: captureStream() });
  assert.equal(code, 1);
  assert.match(stderr.get(), /gh pr view failed: no such PR/);
});

test("runCli: gh pr edit failure returns exit 1 with stderr JSON", async () => {
  const { run } = stubGh([
    bodyJson("- [ ] Alpha\n"),
    { code: 1, stderr: "permission denied" },
  ]);
  const stderr = captureStream();
  const code = await runCli(["--repo", "o/n", "--pr", "17", "--verified", "Alpha"], { run, stderr, stdout: captureStream() });
  assert.equal(code, 1);
  assert.match(stderr.get(), /gh pr edit failed/);
});

test("runCli: --silent maps success to exit 0 with no stdout", async () => {
  const { run } = stubGh([bodyJson("- [ ] Alpha\n"), { stdout: "url\n" }]);
  const stdout = captureStream();
  const code = await runCli(["--repo", "o/n", "--pr", "17", "--verified", "Alpha", "--silent"], { run, stdout });
  assert.equal(code, 0);
  assert.equal(stdout.get(), "");
});
