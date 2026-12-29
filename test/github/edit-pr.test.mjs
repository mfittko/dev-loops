import assert from "node:assert/strict";
import { test } from "bun:test";

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseEditPrCliArgs, editPr as editPrRaw, runCli } from "../../scripts/github/edit-pr.mts";
import { checklistLineScopes } from "@dev-loops/core/loop/issue-refinement-artifact";
import { tickVerifiedCheckboxes } from "../../scripts/github/tick-verified-checkboxes.mts";
import { BRIDGE_IMPORT, captureStream, makeGhStub } from "../_helpers.mjs";

// A body edit reads the PR's current body (waiver-line baseline) through
// fetchPrContext. Default it to an empty-body PR; a test-supplied context
// without a body gets an empty one.
const PLAIN_PR_CONTEXT = { headRefName: "x", closingIssuesReferences: [], body: "" };
const editPr = (options, runtime = {}) => {
  const fetchPrContext = runtime.fetchPrContext
    ? async (...a) => {
        const ctx = await runtime.fetchPrContext(...a);
        return ctx === null || typeof ctx.body === "string" ? ctx : { ...ctx, body: "" };
      }
    : async () => PLAIN_PR_CONTEXT;
  return editPrRaw(options, { ...runtime, fetchPrContext });
};

function stubGh({ code = 0, stderr = "" } = {}) {
  return makeGhStub([{ code, stdout: code === 0 ? "https://github.com/o/n/pull/17\n" : "", stderr }], { repeatLastOnOverflow: true });
}

test("parseEditPrCliArgs: requires --repo, --pr and at least one edit", () => {
  assert.throws(() => parseEditPrCliArgs(["--repo", "o/n"]), /requires both --repo/);
  assert.throws(() => parseEditPrCliArgs(["--repo", "o/n", "--pr", "1"]), /at least one of/);
});

test("parseEditPrCliArgs: --body and --body-file are mutually exclusive", () => {
  assert.throws(
    () => parseEditPrCliArgs(["--repo", "o/n", "--pr", "1", "--body", "x", "--body-file", "f"]),
    /mutually exclusive/,
  );
});

test("parseEditPrCliArgs: --milestone rejects whitespace-only but allows a real name and empty clear", () => {
  assert.throws(() => parseEditPrCliArgs(["--repo", "o/n", "--pr", "1", "--milestone", "   "]), /whitespace-only is not allowed/);
  assert.equal(parseEditPrCliArgs(["--repo", "o/n", "--pr", "1", "--milestone", "v1.0"]).milestone, "v1.0");
  assert.equal(parseEditPrCliArgs(["--repo", "o/n", "--pr", "1", "--milestone", ""]).milestone, "");
});

test("parseEditPrCliArgs: --milestone with no value is rejected", () => {
  // A bare --milestone (no following token) is a real omission, not an empty clear.
  assert.throws(() => parseEditPrCliArgs(["--repo", "o/n", "--pr", "1", "--milestone"]), /--milestone requires a value/);
});

test("parseEditPrCliArgs: rejects whitespace-only --title / --body", () => {
  assert.throws(() => parseEditPrCliArgs(["--repo", "o/n", "--pr", "1", "--title", "   "]), /--title must not be empty or whitespace/);
  assert.throws(() => parseEditPrCliArgs(["--repo", "o/n", "--pr", "1", "--body", "\t\n"]), /--body must not be empty or whitespace/);
});

test("parseEditPrCliArgs: collects repeated assignees", () => {
  const out = parseEditPrCliArgs(["--repo", "o/n", "--pr", "1", "--add-assignee", "a", "--add-assignee", "b"]);
  assert.deepEqual(out.addAssignees, ["a", "b"]);
});

test("editPr: builds gh pr edit args and reports edited fields", async () => {
  const { run, calls } = stubGh();
  const result = await editPr(
    { repo: "o/n", pr: 17, title: "New", body: "Body", addAssignees: ["me"], removeAssignees: [], milestone: undefined },
    { run },
  );
  assert.equal(result.ok, true);
  assert.deepEqual(result.edited, ["title", "body", "add-assignee"]);
  // GitHub keeps assignees and the milestone on the issue of the pull request.
  assert.deepEqual(calls, [
    ["pr", "edit", "17", "--repo", "o/n", "--title", "New", "--body", "Body"],
    ["issue", "edit", "17", "--repo", "o/n", "--add-assignee", "me"],
  ]);
});

test("editPr: empty --milestone clears (passes empty string through)", async () => {
  const { run, calls } = stubGh();
  await editPr({ repo: "o/n", pr: 1, addAssignees: [], removeAssignees: [], milestone: "" }, { run });
  assert.deepEqual(calls[0], ["issue", "edit", "1", "--repo", "o/n", "--milestone", ""]);
});

test("editPr: throws when gh fails", async () => {
  const { run } = stubGh({ code: 1, stderr: "forbidden" });
  await assert.rejects(
    () => editPr({ repo: "o/n", pr: 1, title: "x", addAssignees: [], removeAssignees: [] }, { run }),
    (error) => /gh pr edit failed: forbidden/.test(error.message) && error.recovery === undefined,
  );
});

const WENT_WRONG = { code: 1, stderr: "GraphQL: Something went wrong while executing your query." };

test("editPr: a 'Something went wrong' error after a landed body edit returns success with readBack", async () => {
  const { run, calls } = makeGhStub([WENT_WRONG, { stdout: JSON.stringify({ body: "Body\r\n\n" }) }]);
  const result = await editPr({ repo: "o/n", pr: 17, body: "Body", addAssignees: [], removeAssignees: [] }, { run });
  assert.deepEqual(result, { ok: true, repo: "o/n", pr: 17, edited: ["body"], readBack: true });
  assert.deepEqual(calls[1], ["pr", "view", "17", "--repo", "o/n", "--json", "body"]);
});

test("editPr: a 'Something went wrong' error after a lost body edit throws with a recovery", async () => {
  const { run } = makeGhStub([WENT_WRONG, { stdout: JSON.stringify({ body: "old" }) }]);
  await assert.rejects(
    () => editPr({ repo: "o/n", pr: 17, body: "Body", addAssignees: [], removeAssignees: [] }, { run }),
    (error) => /Something went wrong/.test(error.message) && /view-pr\.mjs/.test(error.recovery),
  );
});

test("editPr: a 'Something went wrong' error on a title edit reads the title back and returns readBack", async () => {
  const { run, calls } = makeGhStub([WENT_WRONG, { stdout: JSON.stringify({ title: "New" }) }]);
  const result = await editPr({ repo: "o/n", pr: 17, title: "New", addAssignees: [], removeAssignees: [] }, { run });
  assert.equal(result.readBack, true);
  assert.deepEqual(calls[1], ["pr", "view", "17", "--repo", "o/n", "--json", "title"]);
});

test("editPr: a 'Something went wrong' error with an unreadable read-back throws with a recovery", async () => {
  const { run, calls } = makeGhStub([WENT_WRONG, { code: 1, stderr: "view failed" }]);
  await assert.rejects(
    () => editPr({ repo: "o/n", pr: 17, body: "Body", addAssignees: [], removeAssignees: [] }, { run }),
    (error) => /Something went wrong/.test(error.message) && /view-pr\.mjs/.test(error.recovery),
  );
  assert.equal(calls.length, 2);
});

test("editPr: a 'Something went wrong' error where only one of body and title landed carries a recovery", async () => {
  const { run, calls } = makeGhStub([WENT_WRONG, { stdout: JSON.stringify({ title: "New", body: "old" }) }]);
  await assert.rejects(
    () => editPr({ repo: "o/n", pr: 17, title: "New", body: "Body", addAssignees: [], removeAssignees: [] }, { run }),
    (error) => /view-pr\.mjs/.test(error.recovery),
  );
  assert.equal(calls.length, 2);
});

test("editPr --sync-checklists: a 'Something went wrong' error reads the rendered body back and returns readBack", async () => {
  let sent;
  const gh = makeGhStub([
    { match: (args) => args[0] === "issue", resp: { stdout: JSON.stringify({ body: SYNC_ISSUE }) } },
    { match: (args) => { if (args[0] === "pr" && args[1] === "edit") sent = args[args.indexOf("--body") + 1]; return args[1] === "edit"; }, resp: WENT_WRONG },
    { match: (args) => args[0] === "pr" && args[1] === "view", resp: { get stdout() { return JSON.stringify({ body: sent }); } } },
  ]);
  const result = await editPr(syncOpts, { run: gh.run, fetchPrContext: syncContext(syncLive("Refs #9 [slice: pack]", "- [ ] x")) });
  assert.equal(result.readBack, true);
  assert.deepEqual(result.edited, ["body"]);
});

test("runCli: a 'Something went wrong' error prints the recovery field", async () => {
  const { run } = makeGhStub([WENT_WRONG]);
  const stderr = captureStream();
  const code = await runCli(["--repo", "o/n", "--pr", "17", "--title", "New"], { run, stdout: captureStream(), stderr });
  assert.equal(code, 1);
  assert.match(JSON.parse(stderr.get()).recovery, /view-pr\.mjs/);
});

test("runCli: --jq extracts an edited field; --silent maps to exit code", async () => {
  const { run } = stubGh();
  const stdout = captureStream();
  const code = await runCli(["--repo", "o/n", "--pr", "1", "--title", "T", "--jq", ".edited[0]"], { run, stdout });
  assert.equal(code, 0);
  assert.equal(stdout.get().trim(), "title");

  const { run: run2 } = stubGh();
  const code2 = await runCli(["--repo", "o/n", "--pr", "1", "--title", "T", "--silent"], { run: run2, stdout: captureStream() });
  assert.equal(code2, 0);
});

test("editPr: --body-file fails closed on an empty/whitespace-only file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "edit-pr-"));
  const emptyPath = join(dir, "empty.md");
  writeFileSync(emptyPath, "   \n  ");
  const { run } = stubGh();
  await assert.rejects(
    () => editPr({ repo: "o/n", pr: 5, bodyFile: emptyPath, addAssignees: [], removeAssignees: [] }, { run }),
    /is empty/,
  );
});

test("editPr: --body-file reads the body from a real file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "edit-pr-"));
  const bodyPath = join(dir, "body.md");
  writeFileSync(bodyPath, "Body from file\nsecond line");
  const { run, calls } = stubGh();
  const result = await editPr(
    { repo: "o/n", pr: 5, bodyFile: bodyPath, addAssignees: [], removeAssignees: [] },
    { run },
  );
  assert.deepEqual(result.edited, ["body"]);
  assert.deepEqual(calls[0], ["pr", "edit", "5", "--repo", "o/n", "--body", "Body from file\nsecond line"]);
});

test("editPr: --body-file - reads stdin and passes it inline as --body (never re-emits exhausted fd 0)", () => {
  // resolveBody consumes fd 0 to validate the body; re-emitting `--body-file -`
  // would make gh re-read an already-drained stdin and clear the PR body. So the
  // resolved stdin content must be passed inline via --body. Exercised in a child
  // process because resolveBody reads the real fd 0 (stdin).
  const modUrl = new URL("../../scripts/github/edit-pr.mts", import.meta.url).href;
  const dir = mkdtempSync(join(tmpdir(), "edit-pr-stdin-"));
  const driver = join(dir, "driver.mjs");
  writeFileSync(
    driver,
    `import { editPr } from ${JSON.stringify(modUrl)};\n${BRIDGE_IMPORT}` +
      "const calls = [];\n" +
      "await editPr(\n" +
      "  { repo: \"o/n\", pr: 17, bodyFile: \"-\", addAssignees: [], removeAssignees: [] },\n" +
      "  { fetchPrContext: async () => ({ headRefName: \"x\", closingIssuesReferences: [], body: \"\" }), run: useGhBridge(async (_cmd, args) => { calls.push(args); return { code: 0, stdout: \"\", stderr: \"\" }; }) },\n" +
      ");\n" +
      "process.stdout.write(JSON.stringify(calls[0]));\n",
  );
  const res = spawnSync((Bun.which("node") ?? "node"), [driver], { input: "Body from stdin\n", encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
  const args = JSON.parse(res.stdout);
  assert.deepEqual(args, ["pr", "edit", "17", "--repo", "o/n", "--body", "Body from stdin\n"]);
  assert.ok(!args.includes("--body-file"), "must not re-emit --body-file - for an exhausted stdin");
});

test("editPr: --remove-assignee builds gh args and reports the edited field", async () => {
  const { run, calls } = stubGh();
  const result = await editPr(
    { repo: "o/n", pr: 5, addAssignees: ["a"], removeAssignees: ["b", "c"] },
    { run },
  );
  assert.deepEqual(result.edited, ["add-assignee", "remove-assignee"]);
  assert.deepEqual(calls, [
    ["issue", "edit", "5", "--repo", "o/n", "--add-assignee", "a"],
    ["issue", "edit", "5", "--repo", "o/n", "--remove-assignee", "b", "--remove-assignee", "c"],
  ]);
});

test("editPr: GRILL-SUBLOOP-NO-EMBED-SYNTHESIS (#1628) refuses a body embedding grill headings under --enforce-grill", async () => {
  const { run } = stubGh();
  await assert.rejects(
    () => editPr({
      repo: "o/n", pr: 5,
      body: "## Acceptance criteria\n\n- [ ] ac\n\n## Grill findings\n\n- Q: what\n- A: ans\n",
      addAssignees: [], removeAssignees: [],
      enforceGrill: true,
    }, { run }),
    /GRILL-SUBLOOP-NO-EMBED-SYNTHESIS/,
  );
});

test("editPr: --enforce-grill does not refuse a clean body containing no grill embed", async () => {
  const { run, calls } = stubGh();
  const result = await editPr({
    repo: "o/n", pr: 5,
    body: "## Acceptance criteria\n\n- [ ] ac\n\n<!-- loop-grill: 2026-08-14 mode:auto -->",
    addAssignees: [], removeAssignees: [],
    enforceGrill: true,
  }, { run });
  assert.deepEqual(result.edited, ["body"]);
  assert.ok(calls.length === 1);
});

test("parseEditPrCliArgs: --enforce-grill flag is wired", () => {
  const opts = parseEditPrCliArgs(["--repo", "o/n", "--pr", "5", "--title", "x", "--enforce-grill"]);
  assert.equal(opts.enforceGrill, true);
  assert.equal(parseEditPrCliArgs(["--repo", "o/n", "--pr", "5", "--title", "x", "--enforce-grill=false"]).enforceGrill, false);
});

test("editPr: --base retargets the PR (gh pr edit ... --base <branch>) and reports base in the edited set (#2062)", async () => {
  const { run, calls } = stubGh();
  const result = await editPr(
    { repo: "o/n", pr: 17, base: "1.0.2-slim", addAssignees: [], removeAssignees: [] },
    { run },
  );
  assert.equal(result.ok, true);
  assert.deepEqual(result.edited, ["base"]);
  assert.deepEqual(calls[0], ["pr", "edit", "17", "--repo", "o/n", "--base", "1.0.2-slim"]);
});

test("parseEditPrCliArgs: --base alone satisfies the at-least-one-edit requirement and parses the branch (#2062)", () => {
  const out = parseEditPrCliArgs(["--repo", "o/n", "--pr", "1", "--base", "main"]);
  assert.equal(out.base, "main");
});

test("parseEditPrCliArgs: --base refuses an empty or whitespace-only value (#2062)", () => {
  assert.throws(() => parseEditPrCliArgs(["--repo", "o/n", "--pr", "1", "--base", ""]), /--base must not be empty or whitespace/);
  assert.throws(() => parseEditPrCliArgs(["--repo", "o/n", "--pr", "1", "--base", "   "]), /--base must not be empty or whitespace/);
});

test("parseEditPrCliArgs: bare --base with no value is rejected (#2062)", () => {
  assert.throws(() => parseEditPrCliArgs(["--repo", "o/n", "--pr", "1", "--base"]), /--base/);
});

test("editPr: --base combines with other edits and appears once in the forwarded argv (#2062)", async () => {
  const { run, calls } = stubGh();
  const result = await editPr(
    { repo: "o/n", pr: 5, title: "T", base: "main", addAssignees: [], removeAssignees: [] },
    { run },
  );
  assert.deepEqual(result.edited, ["title", "base"]);
  assert.deepEqual(calls[0], ["pr", "edit", "5", "--repo", "o/n", "--title", "T", "--base", "main"]);
});

// --- branch-derived closing-reference guard (CLOSING-REF-BRANCH-MISMATCH) ---

const editOpts = (over) => ({ repo: "o/n", pr: 17, addAssignees: [], removeAssignees: [], allowCrossIssue: false, ...over });

test("editPr: refuses a new body whose closing reference disagrees with the PR's branch-slug issue", async () => {
  const { run } = stubGh();
  const fetchPrContext = async () => ({ headRefName: "dl/issue-2092-body-swap", closingIssuesReferences: [] });
  await assert.rejects(
    () => editPr(editOpts({ body: "Body text. Closes #2071" }), { run, fetchPrContext }),
    /CLOSING-REF-BRANCH-MISMATCH.*#2071.*#2092/s,
  );
});

test("editPr: refuses a wrong SECOND closing reference even when the first matches (GitHub closes every one)", async () => {
  const { run } = stubGh();
  const fetchPrContext = async () => ({ headRefName: "issue-2092", closingIssuesReferences: [] });
  await assert.rejects(
    () => editPr(editOpts({ body: "Closes #2092\n\nCloses #2071" }), { run, fetchPrContext }),
    /CLOSING-REF-BRANCH-MISMATCH.*#2071/s,
  );
});

test("editPr: refuses a mismatch expressed with a non-Closes/Fixes verb (Resolves)", async () => {
  const { run } = stubGh();
  const fetchPrContext = async () => ({ headRefName: "issue-2092", closingIssuesReferences: [] });
  await assert.rejects(
    () => editPr(editOpts({ body: "Resolves #2071" }), { run, fetchPrContext }),
    /CLOSING-REF-BRANCH-MISMATCH.*#2071.*#2092/s,
  );
});

test("editPr: accepts a correct-match body derived from the PR's branch slug", async () => {
  const { run, calls } = stubGh();
  const fetchPrContext = async () => ({ headRefName: "issue-2092", closingIssuesReferences: [] });
  const result = await editPr(editOpts({ body: "Closes #2092" }), { run, fetchPrContext });
  assert.deepEqual(result.edited, ["body"]);
  assert.equal(calls.length, 1);
});

test("editPr: falls back to closingIssuesReferences when the branch encodes no issue, and refuses a mismatch", async () => {
  const { run } = stubGh();
  const fetchPrContext = async () => ({ headRefName: "fix/thing", closingIssuesReferences: [{ number: 2092 }] });
  await assert.rejects(
    () => editPr(editOpts({ body: "Closes #2071" }), { run, fetchPrContext }),
    /CLOSING-REF-BRANCH-MISMATCH.*#2071.*#2092/s,
  );
});

test("editPr: exempts an issue-less PR (no branch issue, no closingIssuesReferences) even with a closing reference", async () => {
  const { run, calls } = stubGh();
  const fetchPrContext = async () => ({ headRefName: "fix/thing", closingIssuesReferences: [] });
  const result = await editPr(editOpts({ body: "Closes #2071" }), { run, fetchPrContext });
  assert.deepEqual(result.edited, ["body"]);
  assert.equal(calls.length, 1);
});

test("editPr: --allow-cross-issue waives the mismatch guard (the context is read once, for the waiver baseline)", async () => {
  const { run, calls } = stubGh();
  let fetches = 0;
  const fetchPrContext = async () => { fetches += 1; return { headRefName: "issue-2092", closingIssuesReferences: [], body: "" }; };
  const result = await editPr(editOpts({ body: "Closes #2071", allowCrossIssue: true }), { run, fetchPrContext });
  assert.deepEqual(result.edited, ["body"]);
  assert.equal(fetches, 1);
  assert.equal(calls.length, 1);
});

test("editPr: fails closed when the PR context cannot be resolved", async () => {
  const { run } = stubGh();
  const fetchPrContext = async () => null;
  await assert.rejects(
    () => editPr(editOpts({ body: "Closes #2071" }), { run, fetchPrContext }),
    /fail closed/s,
  );
});

test("editPr: refuses a waiver-baseline-less edit when the current body cannot be read", async () => {
  const { run, calls } = stubGh();
  const fetchPrContext = async () => null;
  await assert.rejects(
    () => editPr(editOpts({ body: "plain" }), { run, fetchPrContext }),
    /ADR-TRIPWIRE-STANDING-WAIVER.*cannot read the current body/s,
  );
  assert.equal(calls.length, 0);
});

test("editPr: a body with no closing reference edits normally after one context read", async () => {
  const { run, calls } = stubGh();
  let fetches = 0;
  const fetchPrContext = async () => { fetches += 1; return { headRefName: "issue-2092", closingIssuesReferences: [], body: "" }; };
  const result = await editPr(editOpts({ body: "Just a plain body update, no closing keyword" }), { run, fetchPrContext });
  assert.deepEqual(result.edited, ["body"]);
  assert.equal(fetches, 1);
  assert.equal(calls.length, 1);
});

// --- ADR-TRIPWIRE-STANDING-WAIVER: no hand-written waiver line ---

const WAIVER = "adr-tripwire:allow contract doc edit named in the issue matrix";
const withCurrentBody = (body) => async () => ({ headRefName: "x", closingIssuesReferences: [], body });

const WAIVER_REMEDY = /decision record.*GitHub UI/s;

test("editPr: refuses a body that ADDS an adr-tripwire:allow line and names the decision record and the operator's GitHub UI edit", async () => {
  const { run, calls } = stubGh();
  await assert.rejects(
    () => editPr(editOpts({ body: `Body\n\n${WAIVER}\n` }), { run, fetchPrContext: withCurrentBody("Body\n") }),
    /ADR-TRIPWIRE-STANDING-WAIVER.*decision record.*GitHub UI/s,
  );
  assert.equal(calls.length, 0, "refused before gh pr edit runs");
});

test("editPr: refuses a body that CHANGES an existing adr-tripwire:allow line", async () => {
  const { run } = stubGh();
  await assert.rejects(
    () => editPr(editOpts({ body: "Body\n\nadr-tripwire:allow another reason\n" }), { run, fetchPrContext: withCurrentBody(`Body\n\n${WAIVER}\n`) }),
    WAIVER_REMEDY,
  );
});

test("editPr: refuses a body that REMOVES an existing adr-tripwire:allow line", async () => {
  const { run } = stubGh();
  await assert.rejects(
    () => editPr(editOpts({ body: "Body\n" }), { run, fetchPrContext: withCurrentBody(`Body\n\n${WAIVER}\n`) }),
    WAIVER_REMEDY,
  );
});

test("editPr: refuses the same standing-authorization waiver line when written by hand", async () => {
  const { run } = stubGh();
  const line = `adr-tripwire:allow standing-authorization head=${"a".repeat(40)} issue=7 granted-by=op expires=2026-12-01 paths=skills/docs/x-contract.md`;
  await assert.rejects(
    () => editPr(editOpts({ body: `Body\n\n${line}\n` }), { run, fetchPrContext: withCurrentBody("Body\n") }),
    WAIVER_REMEDY,
  );
});

test("editPr: refuses a body edit that removes the spike no-merge marker", async () => {
  const { run, calls } = stubGh();
  await assert.rejects(
    () => editPr(editOpts({ body: "Body\n" }), { run, fetchPrContext: withCurrentBody("Body\n\n<!-- dev-loops:spike-pr no-merge -->\n") }),
    /refusing to remove the spike no-merge marker/,
  );
  assert.equal(calls.length, 0);
});

test("editPr: refuses a body edit that adds the spike no-merge marker to a non-spike PR", async () => {
  const { run, calls } = stubGh();
  for (const marker of ["<!-- dev-loops:spike-pr no-merge -->"]) {
    await assert.rejects(
      () => editPr(editOpts({ body: `Body\n\n${marker}\n` }), { run, fetchPrContext: withCurrentBody("Body\n") }),
      /refusing to add the spike no-merge marker/,
    );
  }
  assert.equal(calls.length, 0);
});

test("editPr: refuses a body edit that moves the spike no-merge marker off the last line", async () => {
  const { run, calls } = stubGh();
  await assert.rejects(
    () => editPr(editOpts({ body: "Body\n\n<!-- dev-loops:spike-pr no-merge -->\n\nTrailing text\n" }), { run, fetchPrContext: withCurrentBody("Body\n\n<!-- dev-loops:spike-pr no-merge -->\n") }),
    /refusing to remove the spike no-merge marker/,
  );
  assert.equal(calls.length, 0);
});

test("editPr: accepts a fenced or inline mention of the spike marker on a non-spike PR", async () => {
  for (const body of ["Body\n\n```\n<!-- dev-loops:spike-pr no-merge -->\n```\n", "Body text <!-- dev-loops:spike-pr no-merge -->\n"]) {
    const { run } = stubGh();
    const result = await editPr(editOpts({ body }), { run, fetchPrContext: withCurrentBody("Body\n") });
    assert.deepEqual(result.edited, ["body"]);
  }
});

test("editPr: accepts an edit that preserves the existing waiver lines", async () => {
  const { run, calls } = stubGh();
  const result = await editPr(editOpts({ body: `New prose\n\n${WAIVER}\n` }), { run, fetchPrContext: withCurrentBody(`Old prose\n\n${WAIVER}\n`) });
  assert.deepEqual(result.edited, ["body"]);
  assert.equal(calls.length, 1);
});

test("editPr: no CLI flag may change the waiver line", async () => {
  const { run, calls } = stubGh();
  await assert.rejects(() => editPrRaw(editOpts({ body: `Body\n\n${WAIVER}\n` }), { run, currentBody: "Body\n" }), WAIVER_REMEDY);
  assert.equal(calls.length, 0);
  assert.throws(() => parseEditPrCliArgs(["--repo", "o/n", "--pr", "1", "--body", "x", "--waiver-writer"]), /Unknown argument/);
});

test("editPr: a title-only edit never reads the body", async () => {
  const { run, calls } = stubGh();
  const result = await editPrRaw(editOpts({ title: "T" }), { run, fetchPrContext: async () => { throw new Error("must not fetch"); } });
  assert.deepEqual(result.edited, ["title"]);
  assert.equal(calls.length, 1);
});

test("parseEditPrCliArgs: --allow-cross-issue flag is wired", () => {
  const opts = parseEditPrCliArgs(["--repo", "o/n", "--pr", "5", "--body", "x", "--allow-cross-issue"]);
  assert.equal(opts.allowCrossIssue, true);
});

test("parseEditPrCliArgs: --allow-cross-issue=false does NOT enable the waiver (no fail-open on the escape hatch)", () => {
  assert.equal(parseEditPrCliArgs(["--repo", "o/n", "--pr", "5", "--body", "x", "--allow-cross-issue=false"]).allowCrossIssue, false);
  assert.equal(parseEditPrCliArgs(["--repo", "o/n", "--pr", "5", "--body", "x", "--allow-cross-issue=0"]).allowCrossIssue, false);
  assert.equal(parseEditPrCliArgs(["--repo", "o/n", "--pr", "5", "--body", "x", "--allow-cross-issue=true"]).allowCrossIssue, true);
});

test("editPr: --allow-cross-issue=false still enforces the mismatch guard (the disable form does not waive)", async () => {
  const { run } = stubGh();
  const fetchPrContext = async () => ({ headRefName: "issue-2092", closingIssuesReferences: [] });
  await assert.rejects(
    () => editPr(editOpts({ body: "Closes #2071", allowCrossIssue: false }), { run, fetchPrContext }),
    /CLOSING-REF-BRANCH-MISMATCH/,
  );
});

test("editPr: --enforce-grill with --body-file - forwards stdin inline (no fd 0 double-read), not --body-file -", () => {
  // Under --enforce-grill the grill check reads std IN first; the fix forwards
  // the resolved text inline so the gh call never re-reads the exhausted fd 0.
  const modUrl = new URL("../../scripts/github/edit-pr.mts", import.meta.url).href;
  const dir = mkdtempSync(join(tmpdir(), "edit-pr-grill-stdin-"));
  const driver = join(dir, "driver.mjs");
  writeFileSync(
    driver,
    `import { editPr } from ${JSON.stringify(modUrl)};\n${BRIDGE_IMPORT}` +
      "const calls = [];\n" +
      "await editPr(\n" +
      "  { repo: \"o/n\", pr: 17, bodyFile: \"-\", enforceGrill: true, addAssignees: [], removeAssignees: [] },\n" +
      "  { fetchPrContext: async () => ({ headRefName: \"x\", closingIssuesReferences: [], body: \"\" }), run: useGhBridge(async (_c, args) => { calls.push(args); return { code: 0, stdout: \"\", stderr: \"\" }; }) },\n" +
      ");\n" +
      "process.stdout.write(JSON.stringify(calls[0]));\n",
  );
  const res = spawnSync((Bun.which("node") ?? "node"), [driver], { input: "## Acceptance criteria\n\n- [ ] ac\n", encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
  const args = JSON.parse(res.stdout);
  assert.deepEqual(args, ["pr", "edit", "17", "--repo", "o/n", "--body", "## Acceptance criteria\n\n- [ ] ac\n"]);
  assert.ok(!args.includes("--body-file"), "must not re-emit --body-file - under --enforce-grill");
});

test("editPr: a caller-supplied currentBody is the waiver baseline and skips the fetch", async () => {
  const { run, calls } = stubGh();
  const fetchPrContext = async () => { throw new Error("must not fetch"); };
  const result = await editPrRaw(editOpts({ body: `Ticked\n\n${WAIVER}\n` }), { run, fetchPrContext, currentBody: `Unticked\n\n${WAIVER}\n` });
  assert.deepEqual(result.edited, ["body"]);
  assert.equal(calls.length, 1);
  await assert.rejects(
    () => editPrRaw(editOpts({ body: "Ticked\n" }), { run, fetchPrContext, currentBody: `Unticked\n\n${WAIVER}\n` }),
    WAIVER_REMEDY,
  );
});

test("editPr: the closing-reference refusal still fails closed when currentBody is supplied and the PR context is null", async () => {
  const { run } = stubGh();
  const fetchPrContext = async () => null;
  await assert.rejects(
    () => editPr(editOpts({ body: "Closes #2071" }), { run, fetchPrContext, currentBody: "" }),
    /CLOSING-REF-BRANCH-MISMATCH.*fail closed/s,
  );
});

test("editPr (#2898): refuses a body that unticks checked rows, naming them; --allow-untick lets it through", async () => {
  const rows = Array.from({ length: 15 }, (_, i) => `row ${i + 1}`);
  const live = rows.map((r) => `- [x] ${r}`).join("\n");
  const next = rows.map((r) => `- [ ] ${r}`).join("\n");
  const fetchPrContext = async () => ({ headRefName: "x", closingIssuesReferences: [], body: live });
  const refused = stubGh();
  await assert.rejects(
    () => editPr({ repo: "o/n", pr: 5, body: next, addAssignees: [], removeAssignees: [] }, { run: refused.run, fetchPrContext }),
    /untick or remove 15 checked row.*"row 1".*"row 15"/s,
  );
  assert.equal(refused.calls.length, 0);
  const allowed = stubGh();
  await editPr({ repo: "o/n", pr: 5, body: next, addAssignees: [], removeAssignees: [], allowUntick: true }, { run: allowed.run, fetchPrContext });
  assert.equal(allowed.calls.length, 1);
  assert.equal(parseEditPrCliArgs(["--repo", "o/n", "--pr", "5", "--body", "x", "--allow-untick"]).allowUntick, true);
});

test("editPr explains how to replace a checked AC row without granting a new tick", async () => {
  const currentBody = "## AC\n- [x] Alpha";
  const body = "## AC\n- [x] Beta";
  const { run, calls } = stubGh();
  await assert.rejects(
    () => editPr(editOpts({ body }), { run, currentBody }),
    /"Alpha".*--allow-untick only.*old tick.*unchecked for verification/,
  );
  await assert.rejects(
    () => editPr(editOpts({ body, allowUntick: true }), { run, currentBody }),
    /refusing to add 1 checked row.*"Beta"/,
  );
  assert.equal(calls.length, 0);
});

test("editPr refuses new AC and DoD ticks and names the authorized recovery", async () => {
  const live = "## AC\n- [x] Tests pass\n- [ ] Tests pass\n### Definition of done\n- [ ] Docs updated";
  const { run, calls } = stubGh();
  await assert.rejects(
    () => editPr(editOpts({ body: live.replaceAll("[ ]", "[x]"), allowTick: true }), { run, currentBody: live }),
    /CHECKLIST-SCOPE-ONE-MODEL.*2 checked row.*"Tests pass".*"Docs updated".*pre_approval verdict poster.*no linked issue.*operator.*tick-verified-checkboxes\.mjs.*Agents never tick/s,
  );
  assert.equal(calls.length, 0);
  assert.throws(() => parseEditPrCliArgs(["--repo", "o/n", "--pr", "5", "--body", "x", "--allow-tick"]), /--allow-tick/);
});

test("editPr allows new ticks outside AC and DoD and matches checked labels within each scope", async () => {
  const live = "## AC\n- [x] Tests pass\n- [ ] Docs updated\n```md\n- [ ] Example\n```\n## Notes\n- [x] Docs updated\n- [ ] Publish";
  const { run, calls } = stubGh();
  await assert.rejects(
    () => editPr(editOpts({ body: live.replace("- [ ] Docs updated", "- [x] Docs updated") }), { run, currentBody: live }),
    /refusing to add 1 checked row.*"Docs updated"/s,
  );
  assert.equal(calls.length, 0);
  const next = live.replace("## AC", "## Acceptance criteria").replace("[ ] Publish", "[x] Publish").replace("[ ] Example", "[x] Example");
  await editPr(editOpts({ body: next }), { run, currentBody: live });
  assert.equal(calls.length, 1);
});

const SYNC_ISSUE = [
  "## AC / DoD matrix", "",
  "| Slice | Acceptance criterion | Completion evidence |",
  "|---|---|---|",
  "| pack | the pack slice packs the units | a pack test proves the units |",
  "| judge | the judge slice drops the track | a judge test proves the drop |",
  "",
].join("\n");
const syncGh = (issueBody) => makeGhStub([
  { match: (args) => args[0] === "issue", resp: { stdout: JSON.stringify({ body: issueBody }) } },
  { match: (args) => args[0] === "pr", resp: { stdout: "https://github.com/o/n/pull/5\n" } },
]);
const syncLive = (ref, ac) => `${ref}\n\n## Acceptance criteria\n\n${ac}\n\n## Definition of done\n\n- [ ] stale\n\n## Non-goals\n\n- none\n`;
const syncOpts = { repo: "o/n", pr: 5, syncChecklists: true, addAssignees: [], removeAssignees: [] };
const syncContext = (body) => async () => ({ headRefName: "x", closingIssuesReferences: [], body });

test("editPr --sync-checklists re-renders the sections from the live body and issue and keeps ticked labels", async () => {
  const gh = syncGh(SYNC_ISSUE);
  await editPr(syncOpts, { run: gh.run, fetchPrContext: syncContext(syncLive("Refs #9 [slice: pack]", "- [x] the pack slice packs the units")) });
  const edit = gh.calls.find((args) => args[0] === "pr");
  const body = edit[edit.indexOf("--body") + 1];
  assert.match(body, /## Acceptance criteria\n\n- \[x\] the pack slice packs the units\n\n## Definition of done\n\n- \[ \] a pack test proves the units\n/u);
  assert.doesNotMatch(body, /judge|stale/u);
  assert.ok(gh.calls.some((args) => args[0] === "issue" && args.includes("9")), "the issue of the slice line is read");
});

test("editPr --sync-checklists reads the closing issue first when the body also has a Refs slice line of another issue", async () => {
  const gh = syncGh(SYNC_ISSUE);
  await editPr(syncOpts, { run: gh.run, fetchPrContext: syncContext(syncLive("Closes #9\nRefs #10 [slice: nobody]", "- [ ] x")) });
  assert.ok(gh.calls.some((args) => args[0] === "issue" && args.includes("9")), "issue 9 is read");
  assert.equal(gh.calls.some((args) => args[0] === "issue" && args.includes("10")), false);
  const edit = gh.calls.find((args) => args[0] === "pr");
  assert.match(edit[edit.indexOf("--body") + 1], /the pack slice packs the units/u);
});

test("editPr --sync-checklists refuses a ticked label the matrix dropped unless --allow-untick", async () => {
  const live = syncLive("Refs #9 [slice: pack]", "- [x] the pack slice packs the units\n- [x] a label the matrix dropped");
  const refused = syncGh(SYNC_ISSUE);
  await assert.rejects(() => editPr(syncOpts, { run: refused.run, fetchPrContext: syncContext(live) }), /untick or remove 1 checked row.*a label the matrix dropped/s);
  assert.equal(refused.calls.some((args) => args[0] === "pr"), false, "no gh pr edit call");
  const allowed = syncGh(SYNC_ISSUE);
  await editPr({ ...syncOpts, allowUntick: true }, { run: allowed.run, fetchPrContext: syncContext(live) });
  assert.equal(allowed.calls.some((args) => args[0] === "pr"), true);
});

test("editPr --sync-checklists refuses a Refs slice no Slice cell names before any gh pr edit, naming the recovery", async () => {
  const gh = syncGh(SYNC_ISSUE);
  await assert.rejects(
    () => editPr(syncOpts, { run: gh.run, fetchPrContext: syncContext(syncLive("Refs #9 [slice: nobody]", "- [ ] x")) }),
    /Recovery: add or fix the Slice cell with `issue edit`, or fix the `\[slice: <id>\]` line with `edit-pr`/u,
  );
  assert.equal(gh.calls.some((args) => args[0] === "pr"), false);
});

test("editPr --sync-checklists refuses an unreadable PR body with no gh call", async () => {
  const gh = syncGh(SYNC_ISSUE);
  await assert.rejects(() => editPr(syncOpts, { run: gh.run, fetchPrContext: async () => null }), /cannot read the body of PR #5/u);
  assert.equal(gh.calls.length, 0);
});

test("editPr --sync-checklists refuses a PR with no resolvable linked issue with no gh call", async () => {
  const gh = syncGh(SYNC_ISSUE);
  await assert.rejects(() => editPr(syncOpts, { run: gh.run, fetchPrContext: syncContext("no reference here\n") }), /cannot resolve the issue PR #5 is linked to/u);
  assert.equal(gh.calls.length, 0);
});

test("editPr --sync-checklists refuses an issue with no valid matrix before any gh pr edit", async () => {
  const gh = syncGh("## Summary\n\nno matrix here\n");
  await assert.rejects(
    () => editPr(syncOpts, { run: gh.run, fetchPrContext: syncContext(syncLive("Refs #9 [slice: pack]", "- [ ] x")) }),
    /Recovery: fix the issue matrix with `issue edit`, then rerun the sync/u,
  );
  assert.equal(gh.calls.some((args) => args[0] === "pr"), false);
});

test("parseEditPrCliArgs: --sync-checklists is an edit and refuses --body and --body-file", () => {
  assert.equal(parseEditPrCliArgs(["--repo", "o/n", "--pr", "5", "--sync-checklists"]).syncChecklists, true);
  assert.throws(() => parseEditPrCliArgs(["--repo", "o/n", "--pr", "5", "--sync-checklists", "--body", "x"]), /neither --body nor --body-file/);
  assert.throws(() => parseEditPrCliArgs(["--repo", "o/n", "--pr", "5", "--sync-checklists", "--body-file", "f"]), /neither --body nor --body-file/);
});

// runCli renders the checklist sections of a linked body from the issue matrix before the guards and the write.
const cliGh = (issueBody, liveBody = "") => makeGhStub([
  { match: (args) => args[0] === "issue", resp: { stdout: JSON.stringify({ body: issueBody }) } },
  { match: (args) => args[0] === "pr" && args[1] === "view", resp: { stdout: JSON.stringify({ headRefName: "x", closingIssuesReferences: [], body: liveBody }) } },
  { match: (args) => args[0] === "pr" && args[1] === "edit", resp: { stdout: "https://github.com/o/n/pull/5\n" } },
]);
const cliEditBody = (gh) => { const edit = gh.calls.find((args) => args[0] === "pr" && args[1] === "edit"); return edit?.[edit.indexOf("--body") + 1]; };
const cliBodyFile = (body) => { const file = join(mkdtempSync(join(tmpdir(), "edit-pr-render-")), "body.md"); writeFileSync(file, body); return file; };
const placeholderBody = (ref) => `${ref}\n\n## Acceptance criteria\n\n- [ ] Placeholder, rendered from the issue matrix.\n\n## Definition of done\n\n- [ ] Placeholder, rendered from the issue matrix.\n\n## Non-goals\n\n- none\n`;

test("runCli: --body-file and --body with a slice line render the matrix rows over the placeholders", async () => {
  for (const flags of [["--body-file", cliBodyFile(placeholderBody("Refs #9 [slice: pack]"))], ["--body", placeholderBody("Refs #9 [slice: pack]")]]) {
    const gh = cliGh(SYNC_ISSUE);
    assert.equal(await runCli(["--repo", "o/n", "--pr", "5", ...flags], { run: gh.run, stdout: captureStream(), stderr: captureStream() }), 0);
    const body = cliEditBody(gh);
    assert.match(body, /- \[ \] the pack slice packs the units/u);
    assert.match(body, /- \[ \] a pack test proves the units/u);
    assert.doesNotMatch(body, /Placeholder|judge/u);
  }
});

const MERGE_LINE = "Merge conditions, outside the checklist: draft_gate passes on the final head.";
const CLOSES_ISSUE = ["## AC / DoD matrix", "", "| Acceptance criterion | Completion evidence |", "|---|---|", "| the whole change works | a test proves it |", "", MERGE_LINE, ""].join("\n");

test("runCli: a Closes body renders the matrix rows and the Merge conditions line over the placeholders", async () => {
  const gh = cliGh(CLOSES_ISSUE);
  assert.equal(await runCli(["--repo", "o/n", "--pr", "5", "--body-file", cliBodyFile(placeholderBody("Closes #9"))], { run: gh.run, stdout: captureStream(), stderr: captureStream() }), 0);
  const body = cliEditBody(gh);
  assert.match(body, /- \[ \] the whole change works/u);
  assert.ok(body.includes(`\n${MERGE_LINE}\n`));
  assert.doesNotMatch(body, /Placeholder/u);
});

test("runCli: --body-file - reads stdin once and writes the rendered body", () => {
  const modUrl = new URL("../../scripts/github/edit-pr.mts", import.meta.url).href;
  const driver = join(mkdtempSync(join(tmpdir(), "edit-pr-render-stdin-")), "driver.mjs");
  writeFileSync(
    driver,
    `import { runCli } from ${JSON.stringify(modUrl)};\n${BRIDGE_IMPORT}` +
      "const calls = [];\n" +
      `const issueBody = ${JSON.stringify(CLOSES_ISSUE)};\n` +
      "const run = async (_cmd, args) => { calls.push(args); const out = args[0] === \"issue\" ? JSON.stringify({ body: issueBody }) : args[1] === \"view\" ? JSON.stringify({ headRefName: \"x\", closingIssuesReferences: [], body: \"\" }) : \"\"; return { code: 0, stdout: out, stderr: \"\" }; };\n" +
      "const sink = { write() {} };\n" +
      "const code = await runCli([\"--repo\", \"o/n\", \"--pr\", \"5\", \"--body-file\", \"-\"], { run: useGhBridge(run), stdout: sink, stderr: sink });\n" +
      "const edits = calls.filter((args) => args[0] === \"pr\" && args[1] === \"edit\");\n" +
      "process.stdout.write(JSON.stringify({ code, edits }));\n",
  );
  const res = spawnSync((Bun.which("node") ?? "node"), [driver], { input: placeholderBody("Closes #9"), encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
  const { code, edits } = JSON.parse(res.stdout);
  assert.equal(code, 0);
  assert.equal(edits.length, 1);
  const body = edits[0][edits[0].indexOf("--body") + 1];
  assert.match(body, /- \[ \] the whole change works/u);
  assert.doesNotMatch(body, /Placeholder/u);
});

test("runCli: a slice id no Slice cell names is refused before any gh pr edit, naming the recovery", async () => {
  const gh = cliGh(SYNC_ISSUE);
  const stderr = captureStream();
  const code = await runCli(["--repo", "o/n", "--pr", "5", "--body-file", cliBodyFile(placeholderBody("Refs #9 [slice: nobody]"))], { run: gh.run, stdout: captureStream(), stderr });
  assert.equal(code, 1);
  assert.equal(gh.calls.some((args) => args[1] === "edit"), false);
  assert.match(JSON.parse(stderr.get()).error, /Recovery: add or fix the Slice cell with `issue edit`, or fix the `\[slice: <id>\]` line with `edit-pr` \(a `pr-<N>` slice id renders every row\)/u);
});

test("runCli: a body with no linked issue is written as given", async () => {
  const gh = cliGh(SYNC_ISSUE);
  const body = placeholderBody("No reference here");
  assert.equal(await runCli(["--repo", "o/n", "--pr", "5", "--body-file", cliBodyFile(body)], { run: gh.run, stdout: captureStream(), stderr: captureStream() }), 0);
  assert.equal(cliEditBody(gh), body);
  assert.equal(gh.calls.some((args) => args[0] === "issue"), false);
});

test("runCli: a body whose issue has no valid matrix is written as given", async () => {
  const gh = cliGh("## Summary\n\nno matrix here\n");
  const body = placeholderBody("Refs #9 [slice: pack]");
  assert.equal(await runCli(["--repo", "o/n", "--pr", "5", "--body-file", cliBodyFile(body)], { run: gh.run, stdout: captureStream(), stderr: captureStream() }), 0);
  assert.equal(cliEditBody(gh), body);
});

test("runCli: the untick guard checks the rendered body", async () => {
  const live = "Refs #9 [slice: pack]\n\n## Acceptance criteria\n\n- [x] the pack slice packs the units\n\n## Definition of done\n\n- [ ] a pack test proves the units\n";
  const gh = cliGh(SYNC_ISSUE, live);
  const stderr = captureStream();
  const code = await runCli(["--repo", "o/n", "--pr", "5", "--body-file", cliBodyFile(placeholderBody("Refs #9 [slice: pack]"))], { run: gh.run, stdout: captureStream(), stderr });
  assert.equal(code, 1);
  assert.equal(gh.calls.some((args) => args[1] === "edit"), false);
  assert.match(JSON.parse(stderr.get()).error, /untick or remove 1 checked row.*the pack slice packs the units/su);
});

const attemptEdit = (live, body) => editPr(
  { repo: "o/n", pr: 5, body, addAssignees: [], removeAssignees: [] },
  { run: stubGh().run, fetchPrContext: async () => ({ headRefName: "x", closingIssuesReferences: [], body: live }) },
);

test("editPr (#2898): the untick guard counts duplicate labels and reports a removed or reworded checked row", async () => {
  const live = ["## AC", "- [x] Tests pass", "## DoD", "- [x] Tests pass", "- [x] Docs updated"].join("\n");
  // both duplicates kept checked: accepted
  await attemptEdit(live, live);
  // one of two identical checked labels unticked: refused
  await assert.rejects(() => attemptEdit(live, live.replace("## DoD\n- [x] Tests pass", "## DoD\n- [ ] Tests pass")), /untick or remove 1 checked row.*"Tests pass"/s);
  // a checked label removed: refused
  await assert.rejects(() => attemptEdit(live, live.replace("\n- [x] Docs updated", "")), /untick or remove 1 checked row.*"Docs updated"/s);
});

test("editPr (#2898): the untick guard ignores fenced rows and scopes labels to their section", async () => {
  const fenced = "```\n- [x] Tests pass\n```";
  // unticking a real row while adding a fenced checked example: refused
  await assert.rejects(() => attemptEdit("## AC\n- [x] Tests pass", `## AC\n- [ ] Tests pass\n${fenced}`), /untick or remove 1 checked row.*"Tests pass"/s);
  // editing a fenced checked example: accepted
  await attemptEdit(`## AC\n- [x] Tests pass\n${fenced}`, `## AC\n- [x] Tests pass\n${fenced.replace("[x]", "[ ]")}`);
  // swapping the tick between sections with the same label: refused
  await assert.rejects(() => attemptEdit("## AC\n- [x] Tests pass\n## Validation\n- [ ] Tests pass", "## AC\n- [ ] Tests pass\n## Validation\n- [x] Tests pass"), /untick or remove 1 checked row.*"Tests pass"/s);
});

test("editPr (#2898): a heading rename inside one scope is accepted; a heading-only edit that leaves the scope is refused", async () => {
  // rename inside the AC scope: accepted
  await attemptEdit("## AC\n- [x] Tests pass", "## Acceptance criteria\n- [x] Tests pass");
  // heading-only edit: the AC heading becomes a plain heading, the checked row leaves the AC scope
  await assert.rejects(() => attemptEdit("## AC\n- [x] Tests pass", "## Criteria\n- [x] Tests pass"), /untick or remove 1 checked row.*moved into or out of its AC\/DoD scope.*"Tests pass"/s);
  const help = captureStream();
  assert.equal(await runCli(["--help"], { stdout: help }), 0);
  assert.match(help.get(),/moves\s+the row out of or into its AC\/DoD scope/);
  // a plain heading nested into the AC scope moves its checked row into AC: its scope key changes, so it is refused
  await assert.rejects(() => attemptEdit("## AC\n- [x] A\n## Notes\n- [x] B", "## AC\n- [x] A\n### Notes\n- [x] B"), /untick or remove 1 checked row.*moved into or out of its AC\/DoD scope.*"B"/s);
});

test("editPr (#2898): unticking a checked row that ends in U+2028 is refused", async () => {
  await assert.rejects(() => attemptEdit("## AC\n- [x] Docs\u2028", "## AC\n- [ ] Docs\u2028"), /untick or remove 1 checked row.*"Docs"/s);
});

test("editPr (#2898): a four-backtick fence holding a three-backtick line hides its checked rows", async () => {
  const fenced = "````\n```\n- [x] Hidden\n````";
  await attemptEdit(`## AC\n- [x] Tests pass\n${fenced}`, `## AC\n- [x] Tests pass\n${fenced.replace("[x]", "[ ]")}`);
  await assert.rejects(() => attemptEdit(`## AC\n- [x] Tests pass\n${fenced}`, `## AC\n- [ ] Tests pass\n${fenced}`), /untick or remove 1 checked row.*"Tests pass"/s);
  // the row after the closed four-backtick fence is a real row
  await assert.rejects(() => attemptEdit(`${fenced}\n- [x] Real`, `${fenced}\n- [ ] Real`), /"Real"/);
});

test("editPr (#2898): a Definition of done nested under Acceptance criteria is its own scope", async () => {
  const body = "## Acceptance criteria\n- [x] A\n### Definition of done\n- [x] A\n### Notes\n- [x] A";
  const scopes = checklistLineScopes(body);
  assert.deepEqual([scopes[1], scopes[3], scopes[5]], ["ac", "dod", "ac"]);
  // unticking the nested DoD copy is a loss of a dod row, not an ac row
  await assert.rejects(() => attemptEdit(body, body.replace("### Definition of done\n- [x] A", "### Definition of done\n- [ ] A")), /untick or remove 1 checked row.*"A"/s);
});

test("editPr (#2898): a heading rename plus a real untick is refused naming the unticked row", async () => {
  await assert.rejects(() => attemptEdit("## AC\n- [x] Tests pass\n- [x] Docs", "## Acceptance criteria\n- [x] Tests pass\n- [ ] Docs"), /untick or remove 1 checked row.*"Docs"/s);
});

test("editPr (#2898): renaming both AC and DoD headings with a swap moves every checked row out of its scope", async () => {
  const live = "## AC\n- [x] A\n## DoD\n- [x] D";
  // the headings swap names, so each row changes scope
  await assert.rejects(() => attemptEdit(live, "## DoD\n- [x] A\n## AC\n- [x] D"), /untick or remove 2 checked row/s);
  // both renamed within their own scope: accepted
  await attemptEdit(live, "## Acceptance criteria\n- [x] A\n## Definition of done\n- [x] D");
});

test("editPr (#2898): the untick guard sees every checkbox row form the gate parser reads", async () => {
  for (const marker of ["-", "*", "+", "1.", "1)", "> -", "> 1."]) {
    await assert.rejects(() => attemptEdit(`${marker} [x] Docs updated`, `${marker} [ ] Docs updated`), /untick or remove 1 checked row.*"Docs updated"/s, marker);
  }
  // Not checkbox rows: unticking them is no refusal.
  for (const line of ["plain text line without a checkbox", "[x] Docs updated"]) {
    await attemptEdit(line, line.replace("[x]", "[ ]"));
  }
});

test("editPr (#2898): tick-verified-checkboxes and the untick guard agree on one checkbox row set", async () => {
  const live = ["## AC", "> - [ ] Quoted", "1) [ ] Ordered", "* [ ] Star"].join("\r\n");
  const ticked = tickVerifiedCheckboxes(live, ["Quoted", "Ordered", "Star"]);
  assert.deepEqual(ticked.flipped, ["Quoted", "Ordered", "Star"]);
  assert.equal(ticked.body, live.replaceAll("[ ]", "[x]"));
  // the guard sees the same three rows: unticking them again is refused for each
  await assert.rejects(() => attemptEdit(ticked.body, live), /untick or remove 3 checked row/);
});

test("editPr: refuses a literal `null` body (also padded) unless --allow-empty-body", async () => {
  for (const body of ["null", "  null\n"]) {
    const { run } = stubGh();
    await assert.rejects(
      () => editPr({ repo: "o/n", pr: 5, body, addAssignees: [], removeAssignees: [] }, { run }),
      /--body is only `null`/,
    );
  }
  assert.equal(parseEditPrCliArgs(["--repo", "o/n", "--pr", "1", "--body", "null", "--allow-empty-body"]).allowEmptyBody, true);
  const { run } = stubGh();
  await editPr({ repo: "o/n", pr: 5, body: "null", allowEmptyBody: true, addAssignees: [], removeAssignees: [] }, { run });
});

test("editPr: refuses a --body-file containing only `null`", async () => {
  const dir = mkdtempSync(join(tmpdir(), "edit-pr-"));
  const nullPath = join(dir, "null.md");
  writeFileSync(nullPath, "null\n");
  const { run } = stubGh();
  await assert.rejects(
    () => editPr({ repo: "o/n", pr: 5, bodyFile: nullPath, addAssignees: [], removeAssignees: [] }, { run }),
    /--body-file .* is only `null`/,
  );
});
