import assert from "node:assert/strict";
import { afterAll, beforeAll, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildReviewSubmitCommand } from "../../scripts/github/_review-gate-submit.mts";
import { main, parseUpsertCheckpointVerdictCliArgs } from "../../scripts/github/upsert-checkpoint-verdict.mts";
import { DEFAULT_TEST_PR_BODY, runIdFreeEnv, useGhBridge, withTempDir } from "../_helpers.mjs";

const HEAD = "a".repeat(40);
const SCRIPT = "scripts/github/upsert-checkpoint-verdict.mjs";

let gitStubDir; let originalPath; let repoRoot;
beforeAll(async () => {
  gitStubDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-submit-cmd-gitstub-"));
  await writeFile(path.join(gitStubDir, "git"), "#!/bin/sh\n[ \"$1\" = cat-file ] && exit 1\nexit 0\n", "utf8");
  await chmod(path.join(gitStubDir, "git"), 0o755);
  originalPath = process.env.PATH;
  process.env.PATH = [gitStubDir, process.env.PATH ?? ""].join(path.delimiter);
  repoRoot = await mkdtemp(path.join(os.tmpdir(), "dev-loops-submit-cmd-repo-"));
  const real = await readFile(path.resolve(".devloops"), "utf8");
  await writeFile(path.join(repoRoot, ".devloops"), real.replace("requireFanoutEvidence: true", "requireFanoutEvidence: false"), "utf8");
});
afterAll(async () => {
  process.env.PATH = originalPath;
  await rm(gitStubDir, { recursive: true, force: true });
  await rm(repoRoot, { recursive: true, force: true });
});

// author: an object for the `pr view --json author` read, or "fail" for a failed read.
const makeRunChild = (options) => useGhBridge(stubRunChild(options));
function stubRunChild({ posted = [], calls = [], reviews = [], author, puts = [] }) {
  const prJson = JSON.stringify({
    number: 7, state: "OPEN", isDraft: true, headRefOid: HEAD, body: DEFAULT_TEST_PR_BODY,
    closingIssuesReferences: [], reviews: [], statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS", name: "ci" }],
  }) + "\n";
  return async (cmd, args = [], _env, stdin = "") => {
    if (cmd === "git") return { code: 0, stdout: "", stderr: "" };
    const a = args.join(" ");
    calls.push(a);
    if (a.startsWith("pr view") && a.includes("--json author")) {
      return author === "fail" ? { code: 1, stdout: "", stderr: "boom" } : { code: 0, stdout: JSON.stringify({ author }) + "\n", stderr: "" };
    }
    if (a.includes("pulls/7/reviews/101") && a.includes("-X PUT")) {
      puts.push(String(stdin ?? ""));
      return { code: 0, stdout: '{"id":101,"html_url":"https://github.com/owner/repo/pull/7#pullrequestreview-101"}\n', stderr: "" };
    }
    if (a.includes("pulls/7/reviews") && a.includes("-X POST")) {
      posted.push(String(stdin ?? ""));
      return { code: 0, stdout: '{"id":101,"html_url":"https://github.com/owner/repo/pull/7#pullrequestreview-101"}\n', stderr: "" };
    }
    if (a.includes("requested_reviewers")) return { code: 0, stdout: '{"users":[],"teams":[]}\n', stderr: "" };
    if (a.includes("api") && a.includes("user")) return { code: 0, stdout: '{"login":"gate-bot"}\n', stderr: "" };
    if (a.includes("graphql")) return { code: 0, stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[]}}}}}\n', stderr: "" };
    if (a.includes("issues/7/comments")) return { code: 0, stdout: "[]\n", stderr: "" };
    if (a.includes("pulls/7/reviews")) return { code: 0, stdout: JSON.stringify(reviews) + "\n", stderr: "" };
    if (a.includes("pulls/7/files")) return { code: 0, stdout: JSON.stringify([{ filename: "src/db.mjs", status: "modified", patch: "@@ -1,1 +1,2 @@\n a\n+b" }]) + "\n", stderr: "" };
    if (a.includes("--json") && a.includes("headRefOid") && !a.includes("state") && !a.includes("statusCheckRollup")) return { code: 0, stdout: JSON.stringify({ headRefOid: HEAD }) + "\n", stderr: "" };
    if (a.includes("--json") && a.includes("files") && !a.includes("statusCheckRollup")) return { code: 0, stdout: "src/db.mjs\n", stderr: "" };
    if (a.includes("--json")) return { code: 0, stdout: prJson, stderr: "" };
    return { code: 0, stdout: "{}\n", stderr: "" };
  };
}

async function runMain(argv, runChild) {
  const chunks = [];
  const write = process.stdout.write;
  const log = console.log;
  process.stdout.write = (chunk) => { chunks.push(String(chunk)); return true; };
  console.log = (...parts) => { chunks.push(`${parts.join(" ")}\n`); };
  try {
    await main(argv, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot, runChild });
  } finally {
    process.stdout.write = write;
    console.log = log;
  }
  return chunks.join("");
}

async function writeLedger(dir) {
  const ledgerPath = path.join(dir, "ledger.json");
  await writeFile(ledgerPath, JSON.stringify({
    repo: "owner/repo", pr: 7, gate: "review", headSha: HEAD, verdict: "findings_present", overallVerdict: "findings_present",
    loggedAt: "2026-09-23T00:00:00.000Z",
    findings: [{ severity: "medium", angle: "correctness", summary: "a medium finding", judgeDisposition: "act", judgeRationale: "r" }],
  }), "utf8");
  return ledgerPath;
}

const reviewArgs = (ledgerPath, submit) => ["--repo", "owner/repo", "--pr", "7", "--gate", "review", "--head-sha", HEAD, "--submit", submit, "--inline-reason", "ledger-only", "--judge-spec-source", "pr_body", "--findings-ledger", ledgerPath];
const expectedOpener = () => path.join(repoRoot, "tmp", "gate-findings", "owner-repo", "pr-7", `review-${HEAD}.opener.md`);
const humanTail = (openerPath) => ` --submit comment --human-opener-file ${openerPath} --interactive-confirm`;

test("a pending post for a human author prints submitCommand and openerPath, and a same-head rerun prints the same values", async () => {
  await withTempDir(async (dir) => {
    const ledgerPath = await writeLedger(dir);
    const args = reviewArgs(ledgerPath, "pending");
    const posted = []; const calls = [];
    const created = JSON.parse(await runMain(args, makeRunChild({ posted, calls, author: { login: "alice", is_bot: false } })));
    assert.equal(created.action, "created");
    assert.equal(created.submit, "pending");
    assert.equal(created.openerPath, expectedOpener());
    assert.ok(created.submitCommand.startsWith(`dev-loops-run --repo-root ${repoRoot} ${SCRIPT} --repo owner/repo --pr 7 --gate review`));
    assert.ok(created.submitCommand.endsWith(humanTail(created.openerPath)));
    assert.equal(calls.filter((c) => c.includes("--json author")).length, 1);
    const draftUrl = "https://github.com/owner/repo/pull/7#pullrequestreview-101";
    const noop = JSON.parse(await runMain(args, makeRunChild({ author: { login: "alice", is_bot: false }, reviews: [{ id: 101, user: { login: "gate-bot" }, commit_id: HEAD, state: "PENDING", html_url: draftUrl, body: JSON.parse(posted[0]).body }] })));
    assert.equal(noop.action, "noop");
    assert.equal(noop.commentUrl, draftUrl);
    assert.equal(noop.submitCommand, created.submitCommand);
    assert.equal(noop.openerPath, created.openerPath);
  }, { prefix: "dev-loops-submit-cmd-human-" });
});

async function writeInlineLedger(dir) {
  const ledgerPath = path.join(dir, "inline-ledger.json");
  await writeFile(ledgerPath, JSON.stringify({
    repo: "owner/repo", pr: 7, gate: "review", headSha: HEAD, verdict: "findings_present", overallVerdict: "findings_present",
    loggedAt: "2026-09-23T00:00:00.000Z",
    findings: [{ severity: "medium", angle: "correctness", summary: "an inline finding", file: "src/db.mjs", line: 2, judgeDisposition: "act", judgeRationale: "r" }],
  }), "utf8");
  return ledgerPath;
}
const inlineBodies = (posted) => posted.flatMap((p) => JSON.parse(p).comments ?? []).map((c) => c.body);

test("a pending post posts human-lead inline comments for a human author and for a failed author read, with one author read", async () => {
  for (const author of [{ login: "alice", is_bot: false }, "fail"]) {
    await withTempDir(async (dir) => {
      const posted = []; const calls = [];
      const result = JSON.parse(await runMain(reviewArgs(await writeInlineLedger(dir), "pending"), makeRunChild({ posted, calls, author })));
      const bodies = inlineBodies(posted);
      assert.equal(bodies.length, 1);
      assert.match(bodies[0], /-->\n🟠 \*\*Medium:\*\* an inline finding\.$/);
      assert.equal(calls.filter((c) => c.includes("--json author")).length, 1);
      assert.ok(result.submitCommand.endsWith(humanTail(result.openerPath)));
    }, { prefix: "dev-loops-submit-cmd-lead-" });
  }
});

test("a pending post for a bot author and a comment submit keep the header-first inline layout", async () => {
  await withTempDir(async (dir) => {
    for (const [submit, author, authorReads] of [["pending", { login: "copilot", is_bot: true }, 1], ["comment", { login: "alice", is_bot: false }, 0]]) {
      const posted = []; const calls = [];
      await runMain(reviewArgs(await writeInlineLedger(dir), submit), makeRunChild({ posted, calls, author }));
      assert.equal(calls.filter((c) => c.includes("--json author")).length, authorReads);
      const [body] = inlineBodies(posted);
      assert.match(body, /\n\*\*medium\*\* · correctness · judge: act\n/);
      assert.doesNotMatch(body, /suggestion:/);
    }
  }, { prefix: "dev-loops-submit-cmd-header-first-" });
});

test("a pending post for a bot author ends with --submit comment and has no openerPath", async () => {
  await withTempDir(async (dir) => {
    const result = JSON.parse(await runMain(reviewArgs(await writeLedger(dir), "pending"), makeRunChild({ author: { login: "copilot", is_bot: true } })));
    assert.ok(result.submitCommand.endsWith(" --submit comment"));
    assert.doesNotMatch(result.submitCommand, /--human-opener-file|--interactive-confirm/);
    assert.equal("openerPath" in result, false);
  }, { prefix: "dev-loops-submit-cmd-bot-" });
});

test("a failed author read takes the human-style default", async () => {
  await withTempDir(async (dir) => {
    const result = JSON.parse(await runMain(reviewArgs(await writeLedger(dir), "pending"), makeRunChild({ author: "fail" })));
    assert.equal(result.openerPath, expectedOpener());
    assert.ok(result.submitCommand.endsWith(humanTail(result.openerPath)));
  }, { prefix: "dev-loops-submit-cmd-fail-" });
});

test("other review modes add no submit fields and read no author", async () => {
  await withTempDir(async (dir) => {
    const ledgerPath = await writeLedger(dir);
    const comment = []; const discard = [];
    const commented = JSON.parse(await runMain(reviewArgs(ledgerPath, "comment"), makeRunChild({ calls: comment, author: { is_bot: false } })));
    const discarded = JSON.parse(await runMain([...reviewArgs(ledgerPath, "discard"), "--interactive-confirm"], makeRunChild({ calls: discard, author: { is_bot: false } })));
    for (const [result, calls] of [[commented, comment], [discarded, discard]]) {
      assert.equal("submitCommand" in result, false);
      assert.equal("openerPath" in result, false);
      assert.equal(calls.some((c) => c.includes("--json author")), false);
    }
  }, { prefix: "dev-loops-submit-cmd-other-" });
});

test("a pending re-run over an already-submitted same-head review adds no submit fields", async () => {
  await withTempDir(async (dir) => {
    const ledgerPath = await writeLedger(dir);
    const posted = [];
    // A bot-author review keeps the header-first body that the same-head lookup matches.
    await runMain(reviewArgs(ledgerPath, "pending"), makeRunChild({ posted, author: { login: "copilot", is_bot: true } }));
    const calls = [];
    const result = JSON.parse(await runMain(reviewArgs(ledgerPath, "pending"), makeRunChild({ calls, author: { is_bot: false }, reviews: [{ id: 101, user: { login: "gate-bot" }, commit_id: HEAD, state: "COMMENTED", body: JSON.parse(posted[0]).body }] })));
    assert.equal(result.submit, "pending");
    // The own submitted review keeps its mechanical body: the re-run renders no human body and writes nothing.
    assert.equal(result.action, "noop");
    assert.equal("submitCommand" in result, false);
    assert.equal("openerPath" in result, false);
    assert.equal(calls.filter((c) => c.includes("--json author")).length, 0);
  }, { prefix: "dev-loops-submit-cmd-submitted-" });
});

test("the printed human-style command submits the pending draft in place with the opener", async () => {
  await withTempDir(async (dir) => {
    const ledgerPath = await writeLedger(dir);
    const posted = [];
    const created = JSON.parse(await runMain(reviewArgs(ledgerPath, "pending"), makeRunChild({ posted, author: { login: "alice", is_bot: false } })));
    await mkdir(path.dirname(created.openerPath), { recursive: true });
    await writeFile(created.openerPath, "Thanks for the change. Two small points below.\n", "utf8");
    assert.equal(created.submitCommand.includes("'"), false);
    const argv = created.submitCommand.split(" ").slice(4);
    const draft = { id: 101, user: { login: "gate-bot" }, commit_id: HEAD, state: "PENDING", body: JSON.parse(posted[0]).body };
    // The printed command carries --interactive-confirm, so its first run previews; the previewed hash then submits.
    const before = [];
    const preview = JSON.parse(await runMain(argv, makeRunChild({ posted: before, author: { is_bot: false }, reviews: [draft] })));
    assert.equal(preview.action, "preview");
    assert.equal(before.length, 0);
    const submitted = JSON.parse(await runMain([...argv, "--confirmed-preview", preview.previewSha256], makeRunChild({ author: { is_bot: false }, reviews: [draft] })));
    assert.equal(submitted.action, "submitted");
    assert.equal("submitCommand" in submitted, false);
  }, { prefix: "dev-loops-submit-cmd-roundtrip-" });
});

test("a pending post with --human-opener-file rewrites the draft in place and prints a submitCommand that holds the flag once", async () => {
  await withTempDir(async (dir) => {
    const ledgerPath = await writeLedger(dir);
    const posted = [];
    const created = JSON.parse(await runMain(reviewArgs(ledgerPath, "pending"), makeRunChild({ posted, author: { login: "alice", is_bot: false } })));
    await mkdir(path.dirname(created.openerPath), { recursive: true });
    await writeFile(created.openerPath, "Thanks for the change.\n", "utf8");
    const draft = { id: 101, user: { login: "gate-bot" }, commit_id: HEAD, state: "PENDING", body: JSON.parse(posted[0]).body };
    const puts = [];
    const args = [...reviewArgs(ledgerPath, "pending"), "--human-opener-file", created.openerPath];
    const updated = JSON.parse(await runMain(args, makeRunChild({ puts, author: { login: "alice", is_bot: false }, reviews: [draft] })));
    assert.equal(updated.action, "updated");
    assert.equal(updated.commentId, 101);
    assert.equal(puts.length, 1);
    // The draft is a human-mode body, so only its opener is added in front of the boundary line.
    assert.equal(JSON.parse(puts[0]).body, `Thanks for the change.\n\n${draft.body}`);
    assert.equal(updated.submitCommand.split("--human-opener-file").length - 1, 1);
    assert.ok(updated.submitCommand.endsWith(humanTail(created.openerPath)));
  }, { prefix: "dev-loops-submit-cmd-pending-opener-" });
});

test("a pending opener, a changed opener and an approve submit keep both visible lists and one collapsed block, with one opener", async () => {
  await withTempDir(async (dir) => {
    const ledgerPath = path.join(dir, "two-ledger.json");
    await writeFile(ledgerPath, JSON.stringify({
      repo: "owner/repo", pr: 7, gate: "review", headSha: HEAD, verdict: "findings_present", overallVerdict: "findings_present",
      loggedAt: "2026-09-23T00:00:00.000Z",
      findings: [
        { severity: "medium", angle: "correctness", summary: "Fix the cache key. More detail follows.", judgeDisposition: "act", judgeRationale: "r" },
        { severity: "low", angle: "correctness", summary: "Rename the helper.", judgeDisposition: "defer", judgeRationale: "r" },
      ],
    }), "utf8");
    const posted = [];
    const author = { login: "alice", is_bot: false };
    const created = JSON.parse(await runMain(reviewArgs(ledgerPath, "pending"), makeRunChild({ posted, author })));
    await mkdir(path.dirname(created.openerPath), { recursive: true });
    const draftOf = (body) => ({ id: 101, user: { login: "gate-bot" }, commit_id: HEAD, state: "PENDING", body });
    const assertShape = (body, opener) => {
      assert.ok(body.startsWith(`${opener}\n\n<!-- dev-loops:human-review -->\n`), body);
      assert.equal(body.split(opener).length - 1, 1, "one opener");
      const visible = body.slice(0, body.indexOf("<details>"));
      assert.match(visible, /\*\*A few more things\*\*\n\n- 🟠 \*\*Medium:\*\* Fix the cache key\.\n/);
      assert.match(visible, /\*\*Later, not for this PR\*\*\n\n- 🟡 \*\*Low:\*\* Rename the helper\.\n/);
      assert.equal(body.split("<summary>dev-loops review details</summary>").length - 1, 1);
      assert.ok(body.endsWith("\n\n</details>\n"));
    };
    let draft = draftOf(JSON.parse(posted[0]).body);
    for (const opener of ["First opener.", "Second opener."]) {
      await writeFile(created.openerPath, `${opener}\n`, "utf8");
      const puts = [];
      const updated = JSON.parse(await runMain([...reviewArgs(ledgerPath, "pending"), "--human-opener-file", created.openerPath], makeRunChild({ puts, author, reviews: [draft] })));
      assert.equal(updated.action, "updated");
      const body = JSON.parse(puts[0]).body;
      assertShape(body, opener);
      draft = draftOf(body);
    }
    const approveArgs = [...reviewArgs(ledgerPath, "approve"), "--human-opener-file", created.openerPath, "--interactive-confirm"];
    const preview = JSON.parse(await runMain(approveArgs, makeRunChild({ author, reviews: [draft] })));
    assert.equal(preview.action, "preview");
    assertShape(preview.previewBody, "Second opener.");
    const submits = [];
    await runMain([...approveArgs, "--confirmed-preview", preview.previewSha256], makeRunChild({ posted: submits, author, reviews: [draft] }));
    const submitted = JSON.parse(submits[0]).body;
    assertShape(submitted, "Second opener.");
    assert.match(submitted, /\*\*Next action:\*\* none; the reviewer approved this PR\.\n\n<\/details>\n$/);
  }, { prefix: "dev-loops-submit-cmd-lists-" });
});

test("the command drops an incoming --human-opener-file and --confirmed-preview before the human tail", () => {
  const argv = ["--repo", "owner/repo", "--pr", "7", "--gate", "review", "--submit", "pending", "--human-opener-file", "o.md", "--confirmed-preview=abc"];
  const command = buildReviewSubmitCommand(argv, { cwd: "/work/dir", mainRoot: "/main", openerPath: "/o/opener.md" });
  assert.equal(command, ["dev-loops-run --repo-root /main", SCRIPT, "--repo owner/repo --pr 7 --gate review --require-pending --submit comment --human-opener-file /o/opener.md --interactive-confirm"].join(" "));
});

test("the command keeps every flag but the dropped ones and makes the seven path values absolute and quoted", () => {
  const argv = [
    "--repo", "owner/repo", "--pr", "7", "--gate", "review", "--submit", "pending", "--auto", "--jq", ".", "--fields", "ok", "--silent", "-s",
    "--findings-file", "rel dir/f.md", "--findings-json", "fj.json", "--findings-ledger", "l.json", "--operator-focus-file", "of.json",
    "--converged-json", "c.json", "--spec-authority=sa.json", "--context-tmp-root", "tmpx",
  ];
  const command = buildReviewSubmitCommand(argv, { cwd: "/work/dir", mainRoot: "/main", openerPath: undefined });
  assert.equal(command, [
    "dev-loops-run --repo-root /main", SCRIPT, "--repo owner/repo --pr 7 --gate review",
    "--findings-file '/work/dir/rel dir/f.md' --findings-json /work/dir/fj.json --findings-ledger /work/dir/l.json",
    "--operator-focus-file /work/dir/of.json --converged-json /work/dir/c.json",
    "--spec-authority /work/dir/sa.json --context-tmp-root /work/dir/tmpx --require-pending --submit comment",
  ].join(" "));
});

test("the command keeps a flag-shaped value of a string option and resolves --spec-authority against specRoot", () => {
  const argv = ["--repo", "owner/repo", "--pr", "7", "--gate", "review", "--findings-summary", "--auto", "--inline-reason", "manual", "--spec-authority", "sa.json"];
  const command = buildReviewSubmitCommand(argv, { cwd: "/work/dir", specRoot: "/spec/root", mainRoot: "/main", openerPath: undefined });
  assert.equal(command, ["dev-loops-run --repo-root /main", SCRIPT, "--repo owner/repo --pr 7 --gate review --findings-summary --auto --inline-reason manual --spec-authority /spec/root/sa.json --require-pending --submit comment"].join(" "));
});

test("--require-pending refuses before any mutation when no same-head pending draft exists, for a bot author too", async () => {
  await withTempDir(async (dir) => {
    const posted = [];
    const calls = [];
    const argv = [...reviewArgs(await writeLedger(dir), "comment"), "--require-pending"];
    const out = await runMain(argv, makeRunChild({ posted, calls, author: { is_bot: true }, reviews: [{ id: 99, user: { login: "gate-bot" }, commit_id: "b".repeat(40), state: "PENDING", body: "x" }] }));
    assert.equal(process.exitCode, 1);
    process.exitCode = 0;
    assert.equal(out, "");
    assert.equal(posted.length, 0);
    assert.equal(calls.some((c) => c.includes("-X DELETE")), false);
  }, { prefix: "dev-loops-submit-cmd-require-pending-" });
});

test("--require-pending is scoped to --gate review only", () => {
  const base = ["--repo", "owner/repo", "--pr", "7", "--head-sha", HEAD, "--verdict", "clean", "--findings-summary", "x", "--next-action", "y", "--execution-mode", "fanout_fanin"];
  assert.throws(
    () => parseUpsertCheckpointVerdictCliArgs([...base, "--gate", "draft_gate", "--require-pending"]),
    /--require-pending is scoped to --gate review only/i,
  );
});

test("the command drops the inline --flag=value form of the dropped value flags", () => {
  const argv = ["--repo", "owner/repo", "--pr", "7", "--gate", "review", "--submit=pending", "--jq=.", "--fields=ok"];
  const command = buildReviewSubmitCommand(argv, { cwd: "/work/dir", mainRoot: "/main", openerPath: undefined });
  assert.equal(command, ["dev-loops-run --repo-root /main", SCRIPT, "--repo owner/repo --pr 7 --gate review --require-pending --submit comment"].join(" "));
});

test("--help names the spec-authority identity file and the submit result fields", async () => {
  const help = await runMain(["--help"], makeRunChild({}));
  assert.match(help, /--identity-out/);
  assert.match(help, /spec-authority-verdict\.json/);
  assert.match(help, /submitCommand/);
  assert.match(help, /openerPath/);
});
