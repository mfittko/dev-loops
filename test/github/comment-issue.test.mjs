import assert from "node:assert/strict";
import { test } from "bun:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  parseCommentIssueCliArgs,
  commentIssue,
  runCli,
} from "../../scripts/github/comment-issue.mjs";
import { detectGrillProvenance, detectSpecChangedSinceGrill } from "@dev-loops/core/loop/refinement-grill-state";
import { captureStream, makeGhStub, writeGhStub } from "../_helpers.mjs";
import { boardRunChild } from "../projects/_fixtures.mjs";

const COMMENT_URL = "https://github.com/o/n/issues/7#issuecomment-123";

const stubGh = (responses) => makeGhStub(responses);

const MARKER = "<!-- dev-loops:comment -->";
const GRILL_HEADING = "## 🔬 Grill / refinement results";
// Every test that asserts a posted body passes an explicit env.
const UNNAMED = "*Posted through dev-loops*";
const signed = (body, line = UNNAMED) => `${body.trimEnd()}\n\n${line}`;
const post = async (options, env = {}) => {
  const { run, calls } = stubGh([{ stdout: `${COMMENT_URL}\n` }]);
  await commentIssue({ repo: "o/n", issue: 7, ...options }, { env, run });
  return calls[0][6];
};

for (const [name, env, line] of [
  ["Claude Code", { CLAUDECODE: "1" }, "*Posted by Claude Code through dev-loops*"],
  ["Codex", { CODEX_THREAD_ID: "t1" }, "*Posted by Codex through dev-loops*"],
  ["Pi", { PI_CODING_AGENT: "true" }, "*Posted by Pi through dev-loops*"],
  ["no harness without evidence", {}, UNNAMED],
  ["no harness for a blank CODEX_THREAD_ID", { CODEX_THREAD_ID: "  " }, UNNAMED],
  ["Claude Code ahead of Pi", { CLAUDECODE: "1", PI_CODING_AGENT: "true" }, "*Posted by Claude Code through dev-loops*"],
  ["Codex ahead of Pi", { CODEX_THREAD_ID: "t1", PI_CODING_AGENT: "true" }, "*Posted by Codex through dev-loops*"],
]) {
  test(`commentIssue: the last line names ${name}`, async () => {
    assert.equal(await post({ body: "hello  \n\n" }, env), `${MARKER}\nhello\n\n${line}`);
  });
}

const OWN = "*Posted by Claude Code*";
const STANDARD = "*Posted by Claude Code through dev-loops*";
for (const [name, body, kept = body] of [
  ["a body without a signature", "hello\n\nworld"],
  ["one own signature line", `hello\n\n${OWN}`, "hello"],
  ["two signature lines", `hello\n\n${OWN}\n\n_Posted through my agent_\n\n`, "hello"],
  ["the standard line", `hello\n\n${STANDARD}`, "hello"],
  ["CRLF line ends", `hello\r\n\r\nworld\r\n\r\n   ${OWN}  \r\n${STANDARD}\r\n`, "hello\r\n\r\nworld"],
  ["a signature inside the body", `a\n${OWN}\nb`],
  ["a signature in a quote", `a\n\n> ${OWN}`],
  ["a signature in a fenced code block", `a\n\n\`\`\`\n${OWN}\n\`\`\``],
  ["a signature in an indented code block", `a\n\n    ${OWN}`],
  ["a tab-indented signature", `a\n\n\t${OWN}`],
  ["two italic spans on one line", "a\n\n*Posted by x* and *y*"],
  ["other closing italic text", "a\n\n*posted by x*"],
  ["a bold line", "a\n\n**Posted by x**"],
]) {
  test(`commentIssue: one signature for ${name}`, async () => {
    assert.equal(await post({ body }, { CLAUDECODE: "1" }), `${MARKER}\n${kept}\n\n${STANDARD}`);
  });
}

test("commentIssue: a body of only signature lines is refused as empty, a marker line keeps it", async () => {
  const body = `${OWN}\n\n${STANDARD}\n`;
  await assert.rejects(() => post({ body }), /--body is empty/);
  assert.equal(await post({ body: `${MARKER}\n${body}` }), signed(MARKER));
});

test("runCli: --help documents the attribution line", async () => {
  const stdout = captureStream();
  assert.equal(await runCli(["--help"], { stdout }), 0);
  assert.match(stdout.get(), /\*Posted by <harness> through dev-loops\*[^]*Claude Code[^]*Codex[^]*Pi[^]*Claude Code shell[^]*no proof of identity\s+and no approval[^]*proves nothing about its author[^]*Do not add your own signature line\./);
});

test("parseCommentIssueCliArgs: parses repo/issue/body", () => {
  const out = parseCommentIssueCliArgs(["--repo", "o/n", "--issue", "7", "--body", "hi"]);
  assert.equal(out.repo, "o/n");
  assert.equal(out.issue, 7);
  assert.equal(out.body, "hi");
});

test("parseCommentIssueCliArgs: requires repo + issue", () => {
  assert.throws(() => parseCommentIssueCliArgs(["--repo", "o/n"]), /requires both/);
});

test("parseCommentIssueCliArgs: requires a body source", () => {
  assert.throws(() => parseCommentIssueCliArgs(["--repo", "o/n", "--issue", "7"]), /--body <text> or --body-file/);
});

test("parseCommentIssueCliArgs: parses --allowed-refs csv", () => {
  const out = parseCommentIssueCliArgs(["--repo", "o/n", "--issue", "7", "--body", "hi", "--allowed-refs", "1670, 9000"]);
  assert.deepEqual(out.allowedRefs, ["1670", "9000"]);
});

test("parseCommentIssueCliArgs: rejects a non-numeric --allowed-refs entry", () => {
  assert.throws(
    () => parseCommentIssueCliArgs(["--repo", "o/n", "--issue", "7", "--body", "hi", "--allowed-refs", "1670,abc"]),
    /positive integers/,
  );
  assert.throws(
    () => parseCommentIssueCliArgs(["--repo", "o/n", "--issue", "7", "--body", "hi", "--allowed-refs", "0"]),
    /positive integers/,
  );
});

test("commentIssue: an --allowed-refs deliberate cross-ref posts", async () => {
  const { run, calls } = stubGh([{ stdout: `${COMMENT_URL}\n` }]);
  const result = await commentIssue(
    { repo: "o/n", issue: 7, body: "deliberate cross-ref to issue #1670", allowedRefs: ["1670"] },
    { env: {}, run },
  );
  assert.equal(result.ok, true);
  assert.deepEqual(calls[0], ["issue", "comment", "7", "--repo", "o/n", "--body", signed(`${MARKER}\ndeliberate cross-ref to issue #1670`)]);
});

test("commentIssue: a raw unallowlisted id still refuses (guard, #1731)", async () => {
  const { run } = stubGh([]);
  await assert.rejects(
    () => commentIssue({ repo: "o/n", issue: 7, body: "see #1670 but also #999", allowedRefs: ["1670"] }, { run }),
    /#999/,
  );
});

test("commentIssue: a `null` body is refused without naming the unsupported --allow-empty-body", async () => {
  const { run } = stubGh([]);
  await assert.rejects(
    () => commentIssue({ repo: "o/n", issue: 7, body: "null" }, { run }),
    (err) => /only `null`/.test(err.message) && !/allow-empty-body/.test(err.message),
  );
});

test("parseCommentIssueCliArgs: --body and --body-file are mutually exclusive", () => {
  assert.throws(
    () => parseCommentIssueCliArgs(["--repo", "o/n", "--issue", "7", "--body", "x", "--body-file", "f"]),
    /mutually exclusive/,
  );
});

test("commentIssue: posts via gh issue comment and returns the URL", async () => {
  const { run, calls } = stubGh([{ stdout: `${COMMENT_URL}\n` }]);
  const result = await commentIssue(
    { repo: "o/n", issue: 7, body: "hello" },
    { env: {}, run },
  );
  assert.deepEqual(result, { ok: true, repo: "o/n", issue: 7, commentUrl: COMMENT_URL });
  assert.deepEqual(calls[0], ["issue", "comment", "7", "--repo", "o/n", "--body", signed(`${MARKER}\nhello`)]);
});

// Issue 3783 slice B1: a loop comment carries the marker that the grill detector exempts.
test("commentIssue: the marker is prepended unless the body already opens as a loop comment", async () => {
  const cases = [
    ["hello", `${MARKER}\nhello`],
    ["\n\nhello", `${MARKER}\n\n\nhello`],
    ["<!-- dev-loops:gate-verdict head=abc -->\nverdict", "<!-- dev-loops:gate-verdict head=abc -->\nverdict"],
    [`${MARKER}\nhello`, `${MARKER}\nhello`],
    ["\n  <!-- dev-loops:x -->\nhello", "\n  <!-- dev-loops:x -->\nhello"],
    [`${GRILL_HEADING}\n\nNo gaps.`, `${GRILL_HEADING}\n\nNo gaps.`],
    [`Re: ${GRILL_HEADING}`, `${MARKER}\nRe: ${GRILL_HEADING}`],
    [`### ${GRILL_HEADING.slice(3)}`, `${MARKER}\n### ${GRILL_HEADING.slice(3)}`],
    ["see <!-- dev-loops:x --> later", `${MARKER}\nsee <!-- dev-loops:x --> later`],
  ];
  for (const [body, posted] of cases) {
    assert.equal(await post({ body }), signed(posted), JSON.stringify(body));
  }
});

// Round trip against the real detector, so a drift in the heading literal fails here.
test("commentIssue: a posted grill results comment is recognised and a posted plain comment is exempt", async () => {
  const results = await post({ body: `${GRILL_HEADING}\n\nNo gaps.` });
  assert.equal(detectGrillProvenance([results]).provenanceRecorded, true);
  const plain = await post({ body: "a follow-up note" });
  const comments = [
    { body: results, createdAt: "2026-12-01T00:00:00Z" },
    { body: plain, createdAt: "2026-12-02T00:00:00Z" },
  ];
  assert.equal(detectSpecChangedSinceGrill({ comments }), false);
});

test("commentIssue: an --operator-input comment is posted unmarked and counts after the latest results comment", async () => {
  const results = await post({ body: `${GRILL_HEADING}\n\nNo gaps.` });
  const relayed = await post({ body: "operator adds: also cover X", operatorInput: true });
  assert.equal(relayed, signed("operator adds: also cover X"));
  const comments = [
    { body: results, createdAt: "2026-12-01T00:00:00Z" },
    { body: relayed, createdAt: "2026-12-02T00:00:00Z" },
  ];
  assert.equal(detectSpecChangedSinceGrill({ comments }), true);
});

for (const [name, body, pattern] of [
  ["a dev-loops marker first line", `\n${MARKER}\nnote`, /--operator-input refused/],
  ["a grill results heading first line", `${GRILL_HEADING}\n\nNo gaps.`, /--operator-input refused/],
  ["an operator-owned line", "note\napprove merge", /^OPERATOR-OWNED-LINE: /],
]) {
  test(`runCli: --operator-input refuses ${name} with no gh call`, async () => {
    const { run, calls } = stubGh([]);
    const stderr = captureStream();
    const code = await runCli(["--repo", "o/n", "--issue", "7", "--operator-input", "--body", body], { run, stderr, stdout: captureStream() });
    assert.equal(code, 1);
    assert.equal(calls.length, 0);
    assert.match(JSON.parse(stderr.get()).error, pattern);
  });
}

test("parseCommentIssueCliArgs: --operator-input is a bare flag, any =value is a parse error", () => {
  const base = ["--repo", "o/n", "--issue", "7", "--body", "hi"];
  assert.equal(parseCommentIssueCliArgs(base).operatorInput, false);
  assert.equal(parseCommentIssueCliArgs([...base, "--operator-input"]).operatorInput, true);
  for (const flag of ["--operator-input=true", "--operator-input=false", "--operator-input="]) {
    assert.throws(() => parseCommentIssueCliArgs([...base, flag]), /--operator-input takes no value/);
  }
});

test("runCli: --operator-input=<value> exits 1 with no gh call", async () => {
  const { run, calls } = stubGh([]);
  const code = await runCli(["--repo", "o/n", "--issue", "7", "--body", "hi", "--operator-input=1"], { run, stderr: captureStream(), stdout: captureStream() });
  assert.equal(code, 1);
  assert.equal(calls.length, 0);
});

test("runCli: --help names the --operator-input marker exception", async () => {
  const stdout = captureStream();
  assert.equal(await runCli(["--help"], { stdout }), 0);
  assert.match(stdout.get(), /Marker: [^]*unless `--operator-input` is set, which posts the body unmarked so that it counts/);
});

test("commentIssue: reads the body from --body-file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "comment-issue-"));
  try {
    const file = join(dir, "body.md");
    await writeFile(file, "from a file\n");
    const { run, calls } = stubGh([{ stdout: `${COMMENT_URL}\n` }]);
    const result = await commentIssue({ repo: "o/n", issue: 7, bodyFile: file }, { env: {}, run });
    assert.equal(result.ok, true);
    assert.deepEqual(calls[0], ["issue", "comment", "7", "--repo", "o/n", "--body", signed(`${MARKER}\nfrom a file\n`)]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("commentIssue: rejects an empty --body-file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "comment-issue-"));
  try {
    const file = join(dir, "empty.md");
    await writeFile(file, "   \n");
    const { run } = stubGh([{ stdout: `${COMMENT_URL}\n` }]);
    await assert.rejects(() => commentIssue({ repo: "o/n", issue: 7, bodyFile: file }, { run }), /is empty/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("commentIssue: rejects an empty --body", async () => {
  const { run } = stubGh([]);
  await assert.rejects(() => commentIssue({ repo: "o/n", issue: 7, body: "   " }, { run }), /--body is empty/);
});

test("comment-issue --body-file - posts the stdin body under node", async () => {
  const dir = await mkdtemp(join(tmpdir(), "comment-issue-stdin-"));
  try {
    const { env } = await writeGhStub(dir, [{ assertArgs: ["issue", "comment", "7", "--body", signed(`${MARKER}\nfrom stdin`, "*Posted by Claude Code through dev-loops*")], stdout: `${COMMENT_URL}\n` }]);
    const script = fileURLToPath(new URL("../../scripts/github/comment-issue.mjs", import.meta.url));
    const res = spawnSync(Bun.which("node") ?? "node", [script, "--repo", "o/n", "--issue", "7", "--body-file", "-"], { env: { ...env, CLAUDECODE: "1" }, input: "from stdin", encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(JSON.parse(res.stdout).commentUrl, COMMENT_URL);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("commentIssue: throws when gh fails", async () => {
  const { run } = stubGh([{ code: 1, stderr: "no such issue" }]);
  await assert.rejects(() => commentIssue({ repo: "o/n", issue: 7, body: "x" }, { run }), /gh issue comment failed: no such issue/);
});

test("commentIssue: throws when gh returns no URL", async () => {
  const { run } = stubGh([{ stdout: "not a url\n" }]);
  await assert.rejects(() => commentIssue({ repo: "o/n", issue: 7, body: "x" }, { run }), /did not return a comment URL/);
});

test("runCli: --jq extracts the comment URL", async () => {
  const { run } = stubGh([{ stdout: `${COMMENT_URL}\n` }]);
  const stdout = captureStream();
  const code = await runCli(["--repo", "o/n", "--issue", "7", "--body", "x", "--jq", ".commentUrl"], { run, stdout });
  assert.equal(code, 0);
  assert.equal(stdout.get().trim(), COMMENT_URL);
});

// Issue 3380 slice queue: a grill results comment moves a grill-clean prio:0 / prio:1 issue to Next Up.
const GRILL_CLEAN_BODY = "## AC / DoD matrix\n\n| Criterion outcome | Required completion evidence |\n|---|---|\n| the feature works end to end | a focused test proves the feature works |\n\n## Non-goals\n\n- none\n\n## Simplest design\n\nOne predicate.\n";
const GRILL_CLEAN_RESULTS = `${GRILL_HEADING}\n\nVerdict: grill-clean.\n\nsimplicity-review: 1 findings, 1 corrected, 0 rejected`;

async function postGrillResults({ labels = ["prio:1"], pr = false, board = new Map(), withBoard = true, clean = true, failOn = null, failLabels = false, failReorder = false, beforeMove, assignees = [], laterAssignees = assignees, listing = null, extraConfig = "" }) {
  let assigneeReads = 0;
  const dir = await mkdtemp(join(tmpdir(), "comment-issue-board-"));
  try {
    if (withBoard) await writeFile(join(dir, ".devloops"), `version: 1\ntracker:\n  board:\n    number: 7\n${extraConfig}`);
    const calls = [];
    const reordered = [];
    const inner = boardRunChild({ board, failOn, repo: "o/n", labels });
    let lookups = 0;
    const run = async (cmd, args, env) => {
      calls.push(args);
      const query = args.find((arg) => arg.startsWith("query=")) ?? "";
      if (args[0] === "issue" && args[1] === "comment") return { code: 0, stdout: `${COMMENT_URL}\n`, stderr: "" };
      if (args[0] === "issue" && args[1] === "view" && args.includes("assignees")) return { code: 0, stdout: JSON.stringify({ assignees: ++assigneeReads === 1 ? assignees : laterAssignees }), stderr: "" };
      if (args[0] === "api" && args[1] === "user") return { code: 0, stdout: JSON.stringify({ login: "viewerlogin" }), stderr: "" };
      if (args[0] === "issue" && args[1] === "edit") return { code: 0, stdout: "", stderr: "" };
      if (args[0] === "api" && args[1] === "repos/o/n/issues/7" && failLabels) return { code: 1, stdout: "", stderr: "gh: simulated labels failure" };
      if (args[0] === "api" && args[1] === "repos/o/n/issues/7") return { code: 0, stdout: JSON.stringify({ pr, labels }), stderr: "" };
      if (query.includes("lastEditedAt")) {
        const comments = clean ? [{ body: GRILL_CLEAN_RESULTS, createdAt: "2026-12-01T00:00:00Z" }] : [];
        return { code: 0, stdout: JSON.stringify({ body: GRILL_CLEAN_BODY, lastEditedAt: null, comments: { nodes: comments } }), stderr: "" };
      }
      if (query.includes("updateProjectV2ItemPosition")) {
        reordered.push(args);
        if (failReorder) return { code: 1, stdout: "", stderr: "gh: simulated reorder failure" };
        return { code: 0, stdout: JSON.stringify({ data: { updateProjectV2ItemPosition: { clientMutationId: null } } }), stderr: "" };
      }
      if (listing && query.includes("orderBy:{field:POSITION")) {
        return { code: 0, stdout: JSON.stringify({ data: { node: { items: { nodes: listing, pageInfo: { hasNextPage: false, endCursor: null } } } } }), stderr: "" };
      }
      if (query.includes("projectItems(") && ++lookups === 2) beforeMove?.(board);
      return inner(cmd, args, env);
    };
    const stdout = captureStream();
    const stderr = captureStream();
    const code = await runCli(["--repo", "o/n", "--issue", "7", "--body", GRILL_CLEAN_RESULTS], { run, cwd: dir, stdout, stderr });
    return { code, stdout: stdout.get(), stderr: stderr.get(), board, calls, reordered };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const nextUpCard = (number, ...labels) => ({
  id: `PVTI_${number}`,
  fieldValues: { nodes: [{ field: { id: "PVTSSF_status", name: "Status" }, name: "Next Up" }] },
  content: { __typename: "Issue", number, repository: { nameWithOwner: "o/n" }, labels: { nodes: labels.map((name) => ({ name })) } },
});
const hasField = (args, field) => args.includes(field);

test("runCli: a grill-clean prio:1 issue with no card is added to Next Up and placed after the last prio:1 card", async () => {
  const listing = [nextUpCard(1, "prio:0"), nextUpCard(2, "prio:1"), nextUpCard(3, "prio:2")];
  const r = await postGrillResults({ labels: ["prio:1"], listing });
  assert.equal(r.code, 0);
  assert.equal(r.board.get(7), "Next Up");
  assert.equal(r.reordered.length, 1);
  assert.ok(hasField(r.reordered[0], "afterId=PVTI_2"));
  assert.equal(r.stderr, "");
});

test("runCli: a grill-clean prio:0 issue moves from Backlog to Next Up and lands above every prio:1 card with one position call", async () => {
  const listing = [nextUpCard(1, "prio:0"), nextUpCard(2, "prio:1")];
  const r = await postGrillResults({ labels: ["prio:0", "bug"], board: new Map([[7, "Backlog"]]), listing });
  assert.equal(r.board.get(7), "Next Up");
  assert.equal(r.reordered.length, 1);
  assert.ok(hasField(r.reordered[0], "afterId=PVTI_1"));
  // r.reordered.length === 1 above is the check: the single position call is the placement.
});

test("runCli: a grill-clean prio:0 unassigned issue gets @me before the card moves", async () => {
  const r = await postGrillResults({ labels: ["prio:0"], board: new Map([[7, "Backlog"]]) });
  const edit = r.calls.findIndex((args) => args[0] === "issue" && args[1] === "edit");
  assert.ok(edit >= 0, "expected an issue edit");
  assert.deepEqual(r.calls[edit].slice(-2), ["--add-assignee", "@me"]);
  assert.ok(edit < r.calls.findIndex((args) => args.join(" ").includes("updateProjectV2ItemFieldValue")), "the assignee write must precede the board write");
  assert.equal(r.board.get(7), "Next Up");
});

test("runCli: an issue reassigned to another human after the post is not promoted and the post still succeeds", async () => {
  const r = await postGrillResults({ labels: ["prio:0"], board: new Map([[7, "Backlog"]]), laterAssignees: [{ login: "alice" }] });
  assert.equal(r.code, 0);
  assert.equal(JSON.parse(r.stdout).commentUrl, COMMENT_URL);
  assert.equal(r.stderr.trim().split("\n").length, 1);
  assert.match(r.stderr, /board: grill-clean promotion failed: .*QUEUE-NEXT-UP-OWNERSHIP.*alice.*dev-loops loop startup --pr <pr> --review/);
  assert.equal(r.board.get(7), "Backlog");
  assert.equal(r.calls.some((args) => (args[0] === "issue" && args[1] === "edit") || args.join(" ").includes("updateProjectV2ItemFieldValue")), false);
});

for (const column of ["In Progress", "Done", "On hold", "Next Up"]) {
  test(`runCli: a card that leaves Backlog for ${column} before promotion is neither moved nor reordered`, async () => {
    const r = await postGrillResults({ labels: ["prio:0"], board: new Map([[7, "Backlog"]]), beforeMove: (board) => board.set(7, column) });
    assert.equal(r.board.get(7), column);
    assert.equal(r.calls.some((args) => args.join(" ").includes("updateProjectV2ItemFieldValue")), false);
    assert.equal(r.reordered.length, 0);
    assert.equal(r.stderr, "");
  });
}

test("runCli: a prio:0 card already in Next Up keeps its position", async () => {
  const r = await postGrillResults({ labels: ["prio:0"], board: new Map([[7, "Next Up"]]) });
  assert.equal(r.board.get(7), "Next Up");
  assert.equal(r.reordered.length, 0);
});

for (const column of ["In Progress", "Done", "On hold"]) {
  test(`runCli: a grill-clean prio:0 card in ${column} does not move`, async () => {
    const r = await postGrillResults({ labels: ["prio:0"], board: new Map([[7, column]]) });
    assert.equal(r.board.get(7), column);
    assert.equal(r.reordered.length, 0);
    assert.equal(r.stderr, "");
  });
}

test("runCli: with queue.statusColumns.on_hold renamed, a grill-clean prio:0 card in that column does not move", async () => {
  const r = await postGrillResults({ labels: ["prio:0"], board: new Map([[7, "Waiting"]]), extraConfig: "queue:\n  statusColumns:\n    on_hold: Waiting\n" });
  assert.equal(r.board.get(7), "Waiting");
  assert.equal(r.calls.some((args) => args.join(" ").includes("updateProjectV2ItemFieldValue")), false);
  assert.equal(r.stderr, "");
});

for (const [name, opts] of [
  ["prio:2", { labels: ["prio:2"] }],
  ["prio:3", { labels: ["prio:3"] }],
  ["no priority", { labels: ["bug"] }],
  ["a state other than grill_clean", { labels: ["prio:0"], clean: false }],
  ["a PR number", { labels: ["prio:0"], pr: true }],
]) {
  test(`runCli: ${name} makes no board call`, async () => {
    const r = await postGrillResults(opts);
    assert.equal(r.code, 0);
    assert.equal(r.board.size, 0);
    assert.equal(r.reordered.length, 0);
    assert.equal(r.calls.some((args) => args.some((arg) => arg.includes("projectsV2(") || arg.includes("addProjectV2ItemById"))), false);
  });
}

const RENAMED_PRIORITIES = 'priorities: { P0: "now", P1: "soon" }\n';

for (const label of ["now", "soon"]) {
  test(`runCli: with renamed priorities, a grill-clean "${label}" issue moves to Next Up`, async () => {
    const r = await postGrillResults({ labels: [label], extraConfig: RENAMED_PRIORITIES });
    assert.equal(r.board.get(7), "Next Up");
    assert.equal(r.stderr, "");
  });
}

test("runCli: with P1 renamed, a grill-clean prio:1 issue makes no board call", async () => {
  const r = await postGrillResults({ labels: ["prio:1"], extraConfig: RENAMED_PRIORITIES });
  assert.equal(r.board.size, 0);
  assert.equal(r.stderr, "");
});

test("runCli: a malformed priorities key writes the promotion-failed line and exits 0", async () => {
  const r = await postGrillResults({ labels: ["prio:0"], extraConfig: "priorities: prio\n" });
  assert.equal(r.code, 0);
  assert.equal(r.board.size, 0);
  assert.match(r.stderr, /^board: grill-clean promotion failed: invalid \.devloops: priorities:/);
});

test("runCli: a board failure writes one stderr line and the post still exits 0 with its output", async () => {
  const r = await postGrillResults({ labels: ["prio:1"], failOn: "addProjectV2ItemById" });
  assert.equal(r.code, 0);
  assert.equal(JSON.parse(r.stdout).commentUrl, COMMENT_URL);
  assert.equal(r.stderr.trim().split("\n").length, 1);
  assert.match(r.stderr, /board: grill-clean promotion failed: .*simulated board failure/);
});

for (const [name, opts, pattern] of [
  ["a move failure on a present card", { labels: ["prio:1"], board: new Map([[7, "Backlog"]]), failOn: "updateProjectV2ItemFieldValue" }, /simulated board failure/],
  ["a reorder failure after a successful move", { labels: ["prio:0"], board: new Map([[7, "Backlog"]]), failReorder: true }, /simulated reorder failure/],
  ["a placement failure on a missing card (queue reorder)", { labels: ["prio:0"], failReorder: true }, /queue reorder/],
  ["a failed labels read", { labels: ["prio:0"], failLabels: true }, /simulated labels failure/],
]) {
  test(`runCli: ${name} writes one stderr line and exits 0`, async () => {
    const r = await postGrillResults(opts);
    assert.equal(r.code, 0);
    assert.equal(JSON.parse(r.stdout).commentUrl, COMMENT_URL);
    assert.equal(r.stderr.trim().split("\n").length, 1);
    assert.match(r.stderr, new RegExp(`board: grill-clean promotion failed: .*${pattern.source}`));
  });
}

test("runCli: run from a checkout subdirectory, the grill-clean card still moves to Next Up", async () => {
  const dir = await mkdtemp(join(tmpdir(), "comment-issue-subdir-"));
  try {
    await writeFile(join(dir, ".devloops"), "version: 1\ntracker:\n  board:\n    number: 7\n");
    await mkdir(join(dir, "scripts"));
    spawnSync("git", ["init", "-q", dir]);
    const board = new Map();
    const inner = boardRunChild({ board, repo: "o/n" });
    const run = async (cmd, args, env) => {
      const query = args.find((arg) => arg.startsWith("query=")) ?? "";
      if (args[0] === "issue" && args[1] === "comment") return { code: 0, stdout: `${COMMENT_URL}\n`, stderr: "" };
      if (args[0] === "issue" && args[1] === "view" && args.includes("assignees")) return { code: 0, stdout: JSON.stringify({ assignees: [] }), stderr: "" };
      if (args[0] === "issue" && args[1] === "edit") return { code: 0, stdout: "", stderr: "" };
      if (args[0] === "api" && args[1] === "repos/o/n/issues/7") return { code: 0, stdout: JSON.stringify({ pr: false, labels: ["prio:1"] }), stderr: "" };
      if (query.includes("lastEditedAt")) {
        return { code: 0, stdout: JSON.stringify({ body: GRILL_CLEAN_BODY, lastEditedAt: null, comments: { nodes: [{ body: GRILL_CLEAN_RESULTS, createdAt: "2026-12-01T00:00:00Z" }] } }), stderr: "" };
      }
      return inner(cmd, args, env);
    };
    const code = await runCli(["--repo", "o/n", "--issue", "7", "--body", GRILL_CLEAN_RESULTS], { run, cwd: join(dir, "scripts"), stdout: captureStream(), stderr: captureStream() });
    assert.equal(code, 0);
    assert.equal(board.get(7), "Next Up");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runCli: a board call that never answers hits the deadline, exits 0 with its output and one stderr line", async () => {
  const dir = await mkdtemp(join(tmpdir(), "comment-issue-hang-"));
  try {
    await writeFile(join(dir, ".devloops"), "version: 1\ntracker:\n  board:\n    number: 7\n");
    const run = async (cmd, args) => {
      if (args[0] === "issue" && args[1] === "comment") return { code: 0, stdout: `${COMMENT_URL}\n`, stderr: "" };
      if (args.includes("assignees")) return { code: 0, stdout: '{"assignees":[]}', stderr: "" };
      return new Promise(() => {});
    };
    const stdout = captureStream();
    const stderr = captureStream();
    const code = await runCli(["--repo", "o/n", "--issue", "7", "--body", GRILL_CLEAN_RESULTS], { run, cwd: dir, stdout, stderr, boardBudgetMs: 50 });
    assert.equal(code, 0);
    assert.equal(JSON.parse(stdout.get()).commentUrl, COMMENT_URL);
    assert.equal(stderr.get().trim().split("\n").length, 1);
    assert.match(stderr.get(), /board: grill-clean promotion failed: no answer within 50 ms/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runCli: a repo with no board configured makes only the ownership read and the comment call", async () => {
  const r = await postGrillResults({ labels: ["prio:0"], withBoard: false });
  assert.equal(r.code, 0);
  assert.deepEqual(r.calls.map((args) => args[1]), ["view", "comment"]);
  assert.equal(r.stderr, "");
});

test("runCli: invalid --jq filter fails closed with exit 2 BEFORE posting (no mutation)", async () => {
  // Zero stubbed gh responses: if the comment gets posted despite the invalid
  // filter, `run` throws "Unexpected gh call" and this test fails loudly
  // instead of silently passing on a false-positive exit code (issue #1817:
  // a mutation-then-fail ordering caused a caller retry to double-post).
  const { run, calls } = stubGh([]);
  const stderr = captureStream();
  const code = await runCli(["--repo", "o/n", "--issue", "7", "--body", "x", "--jq", "not!valid"], { run, stderr, stdout: captureStream() });
  assert.equal(code, 2);
  assert.match(stderr.get(), /--jq/);
  assert.match(stderr.get(), /BASE-JQ-OUTPUT-GUARANTEE/);
  assert.deepEqual(calls, [], "the comment must never post when --jq is syntactically invalid");
});

// Generic --silent success mapping is owned by emitResult (test/loop/jq-output.test.mjs);
// this wrapper keeps its positive --jq wiring case and the distinct
// invalid-filter-before-post guard above.

test("runCli: gh failure returns exit 1", async () => {
  const { run } = stubGh([{ code: 1, stderr: "boom" }]);
  const stderr = captureStream();
  const code = await runCli(["--repo", "o/n", "--issue", "7", "--body", "x"], { run, stderr, stdout: captureStream() });
  assert.equal(code, 1);
  assert.match(stderr.get(), /boom/);
});

const OWNED_BODIES = [
  `approve merge ${"a".repeat(40)}`, "Approve Merge", "> approve merge x", "- approve merge", "approve merge",
  "adr-tripwire:allow standing-authorization head=x", "adr-tripwire:allow hand written reason",
];
const ALLOWED_BODIES = ["disapprove merge", "not approve merge", "the operator must type approve merge <sha>", "see `adr-tripwire:allow` in docs"];

test("runCli: refuses operator-owned lines via --body and --body-file with no gh call", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ci-owned-"));
  try {
    for (const body of OWNED_BODIES) {
      const file = join(dir, "b.md");
      await writeFile(file, body);
      for (const input of [["--body", body], ["--body-file", file]]) {
        const { run, calls } = stubGh([]);
        const stderr = captureStream();
        const code = await runCli(["--repo", "o/n", "--issue", "7", ...input], { run, stderr, stdout: captureStream() });
        assert.equal(code, 1, body);
        assert.equal(calls.length, 0);
        assert.match(JSON.parse(stderr.get()).error, /^OPERATOR-OWNED-LINE: .*(approve merge|adr-tripwire:allow)/s);
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runCli: mid-line mentions post", async () => {
  for (const body of ALLOWED_BODIES) {
    const { run, calls } = stubGh([{ stdout: `${COMMENT_URL}\n` }]);
    const code = await runCli(["--repo", "o/n", "--issue", "7", "--body", body], { run, stdout: captureStream(), stderr: captureStream() });
    assert.equal(code, 0, body);
    assert.equal(calls.length, 1);
  }
});
