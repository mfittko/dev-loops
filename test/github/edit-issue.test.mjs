import assert from "node:assert/strict";
import { test } from "bun:test";

import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseEditIssueCliArgs, editIssue, runCli as editCommand } from "../../scripts/github/edit-issue.mts";
import { runCli as commentCommand } from "../../scripts/github/comment-issue.mts";
import { BRIDGE_IMPORT, captureStream, exitCodeOf, makeGhStub, useGhBridge } from "../_helpers.mjs";
import { githubAnswer } from "../_github-fake.mjs";

const runCli = exitCodeOf(editCommand);
const commentRunCli = exitCodeOf(commentCommand);

function stubGh({ code = 0, stderr = "" } = {}) {
  const stub = makeGhStub([{ code, stdout: code === 0 ? "https://github.com/o/n/issues/17\n" : "", stderr }], { repeatLastOnOverflow: true });
  // Answer the waiver-baseline `issue view` read without recording it in calls.
  const run = (cmd, args, env) =>
    args[1] === "view" ? Promise.resolve({ code: 0, stdout: JSON.stringify({ body: "", assignees: [] }), stderr: "" }) : stub.run(cmd, args, env);
  return { run: useGhBridge(run), calls: stub.calls };
}

test("editIssue: refuses a body write that adds an adr-tripwire:allow line (PR bodies are issue bodies)", async () => {
  const { run, calls } = stubGh();
  await assert.rejects(
    () => editIssue({ repo: "o/n", issue: 7, body: "x\nadr-tripwire:allow ok", addAssignees: [], removeAssignees: [] }, { run }),
    /ADR-TRIPWIRE-STANDING-WAIVER/,
  );
  assert.equal(calls.length, 0);
});

test("editIssue (#2898): refuses to untick a checked row unless --allow-untick", async () => {
  const live = "## AC\n- [x] Tests pass\n- [x] Docs";
  const attempt = (body, extra = {}) => {
    const stub = makeGhStub([{ code: 0, stdout: "u\n", stderr: "" }], { repeatLastOnOverflow: true });
    const run = (cmd, args, env) =>
      args[1] === "view" ? Promise.resolve({ code: 0, stdout: JSON.stringify({ body: live, assignees: [] }), stderr: "" }) : stub.run(cmd, args, env);
    return editIssue({ repo: "o/n", issue: 7, body, addAssignees: [], removeAssignees: [], ...extra }, { run: useGhBridge(run) }).then(() => stub.calls);
  };
  await assert.rejects(() => attempt("## AC\n- [ ] Tests pass\n- [x] Docs"), /CHECKLIST-SCOPE-ONE-MODEL.*1 checked row.*#7.*"Tests pass"/s);
  assert.equal((await attempt("## AC\n- [x] Tests pass\n- [x] Docs\n- [ ] New")).length, 1);
  assert.equal((await attempt("## AC\n- [ ] Tests pass\n- [x] Docs", { allowUntick: true })).length, 1);
  assert.equal(parseEditIssueCliArgs(["--repo", "o/n", "--issue", "1", "--body", "x", "--allow-untick"]).allowUntick, true);
  assert.equal(parseEditIssueCliArgs(["--repo", "o/n", "--issue", "1", "--body", "x", "--allow-untick=true"]).allowUntick, true);
  assert.equal(parseEditIssueCliArgs(["--repo", "o/n", "--issue", "1", "--body", "x", "--allow-untick=false"]).allowUntick, false);
});

test("editIssue: a body that drops the spike no-merge marker line is accepted (the marker rule is PR-only)", async () => {
  const live = "text\n\n<!-- dev-loops:spike-pr no-merge -->\n";
  const stub = makeGhStub([{ code: 0, stdout: "u\n", stderr: "" }], { repeatLastOnOverflow: true });
  const run = (cmd, args, env) =>
    args[1] === "view" ? Promise.resolve({ code: 0, stdout: JSON.stringify({ body: live, assignees: [] }), stderr: "" }) : stub.run(cmd, args, env);
  await editIssue({ repo: "o/n", issue: 7, body: "text", addAssignees: [], removeAssignees: [] }, { run: useGhBridge(run) });
  assert.equal(stub.calls.length, 1);
});

test("parseEditIssueCliArgs: --enforce-grill reads =false as false", () => {
  const args = ["--repo", "o/n", "--issue", "1", "--title", "x"];
  assert.equal(parseEditIssueCliArgs([...args, "--enforce-grill"]).enforceGrill, true);
  assert.equal(parseEditIssueCliArgs([...args, "--enforce-grill=false"]).enforceGrill, false);
});

test("parseEditIssueCliArgs: requires --repo, --issue and at least one edit", () => {
  assert.throws(() => parseEditIssueCliArgs(["--repo", "o/n"]), /requires both --repo/);
  assert.throws(() => parseEditIssueCliArgs(["--repo", "o/n", "--issue", "1"]), /at least one of/);
});

test("parseEditIssueCliArgs: --body and --body-file are mutually exclusive", () => {
  assert.throws(
    () => parseEditIssueCliArgs(["--repo", "o/n", "--issue", "1", "--body", "x", "--body-file", "f"]),
    /mutually exclusive/,
  );
});

test("parseEditIssueCliArgs: --milestone '' parses (empty clears; not rejected as missing)", () => {
  const out = parseEditIssueCliArgs(["--repo", "o/n", "--issue", "1", "--milestone", ""]);
  assert.equal(out.milestone, "");
});

test("parseEditIssueCliArgs: --milestone rejects whitespace-only but allows a real name and empty clear", () => {
  assert.throws(() => parseEditIssueCliArgs(["--repo", "o/n", "--issue", "1", "--milestone", "   "]), /whitespace-only is not allowed/);
  assert.equal(parseEditIssueCliArgs(["--repo", "o/n", "--issue", "1", "--milestone", "v1.0"]).milestone, "v1.0");
  assert.equal(parseEditIssueCliArgs(["--repo", "o/n", "--issue", "1", "--milestone", ""]).milestone, "");
});

test("parseEditIssueCliArgs: --milestone with no value is rejected", () => {
  // A bare --milestone (no following token) is a real omission, not an empty clear.
  assert.throws(() => parseEditIssueCliArgs(["--repo", "o/n", "--issue", "1", "--milestone"]), /--milestone requires a value/);
});

test("parseEditIssueCliArgs: rejects whitespace-only --title / --body", () => {
  assert.throws(() => parseEditIssueCliArgs(["--repo", "o/n", "--issue", "1", "--title", "   "]), /--title must not be empty or whitespace/);
  assert.throws(() => parseEditIssueCliArgs(["--repo", "o/n", "--issue", "1", "--body", "\t\n"]), /--body must not be empty or whitespace/);
});

test("parseEditIssueCliArgs: collects repeated assignees", () => {
  const out = parseEditIssueCliArgs(["--repo", "o/n", "--issue", "1", "--add-assignee", "a", "--add-assignee", "b"]);
  assert.deepEqual(out.addAssignees, ["a", "b"]);
});

test("editIssue: builds gh issue edit args and reports edited fields", async () => {
  const { run, calls } = stubGh();
  const result = await editIssue(
    { repo: "o/n", issue: 17, title: "New", body: "Body", addAssignees: ["me"], removeAssignees: [], milestone: undefined },
    { run },
  );
  assert.equal(result.ok, true);
  assert.deepEqual(result.edited, ["title", "body", "add-assignee"]);
  assert.deepEqual(calls, [
    ["issue", "edit", "17", "--repo", "o/n", "--title", "New", "--body", "Body"],
    ["issue", "edit", "17", "--repo", "o/n", "--add-assignee", "me"],
  ]);
});

test("editIssue: empty --milestone clears (passes empty string through)", async () => {
  const { run, calls } = stubGh();
  await editIssue({ repo: "o/n", issue: 1, addAssignees: [], removeAssignees: [], milestone: "" }, { run });
  assert.deepEqual(calls[0], ["issue", "edit", "1", "--repo", "o/n", "--milestone", ""]);
});

test("editIssue: throws when gh fails", async () => {
  const { run } = stubGh({ code: 1, stderr: "forbidden" });
  await assert.rejects(
    () => editIssue({ repo: "o/n", issue: 1, title: "x", addAssignees: [], removeAssignees: [] }, { run }),
    /gh issue edit failed: forbidden/,
  );
});

test("runCli: --jq extracts an edited field; --silent maps to exit code", async () => {
  const { run } = stubGh();
  const stdout = captureStream();
  const code = await runCli(["--repo", "o/n", "--issue", "1", "--title", "T", "--jq", ".edited[0]"], { run, stdout });
  assert.equal(code, 0);
  assert.equal(stdout.get().trim(), "title");

  const { run: run2 } = stubGh();
  const code2 = await runCli(["--repo", "o/n", "--issue", "1", "--title", "T", "--silent"], { run: run2, stdout: captureStream() });
  assert.equal(code2, 0);
});

test("editIssue: --body-file fails closed on an empty/whitespace-only file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "edit-issue-"));
  const emptyPath = join(dir, "empty.md");
  writeFileSync(emptyPath, "   \n  ");
  const { run } = stubGh();
  await assert.rejects(
    () => editIssue({ repo: "o/n", issue: 5, bodyFile: emptyPath, addAssignees: [], removeAssignees: [] }, { run }),
    /is empty/,
  );
});

test("editIssue: --body-file reads the body from a real file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "edit-issue-"));
  const bodyPath = join(dir, "body.md");
  writeFileSync(bodyPath, "Body from file\nsecond line");
  const { run, calls } = stubGh();
  const result = await editIssue(
    { repo: "o/n", issue: 5, bodyFile: bodyPath, addAssignees: [], removeAssignees: [] },
    { run },
  );
  assert.deepEqual(result.edited, ["body"]);
  assert.deepEqual(calls[0], ["issue", "edit", "5", "--repo", "o/n", "--body", "Body from file\nsecond line"]);
});

test("editIssue: the --body-file snapshot is a private 0600 file that is removed afterwards", async () => {
  const dir = mkdtempSync(join(tmpdir(), "edit-issue-"));
  const bodyPath = join(dir, "body.md");
  writeFileSync(bodyPath, "Body");
  const snapshotRoot = mkdtempSync(join(tmpdir(), "edit-issue-root-"));
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = snapshotRoot;
  let mode;
  const { run: base } = stubGh();
  const run = (cmd, args, env) => {
    if (args[1] === "edit") mode = statSync(join(snapshotRoot, readdirSync(snapshotRoot)[0], "body.md")).mode & 0o777;
    return base(cmd, args, env);
  };
  try {
    await editIssue({ repo: "o/n", issue: 5, bodyFile: bodyPath, addAssignees: [], removeAssignees: [] }, { run: useGhBridge(run) });
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  }
  assert.equal(mode, 0o600);
  assert.deepEqual(readdirSync(snapshotRoot), []);
});

test("editIssue (#2898): a --body-file changed during the baseline read cannot bypass the guard (checked body is forwarded inline)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "edit-issue-"));
  const bodyPath = join(dir, "body.md");
  writeFileSync(bodyPath, "## AC\n- [x] Docs");
  let sent;
  const run = (cmd, args) => {
    if (args.includes("assignees")) return Promise.resolve({ code: 0, stdout: '{"assignees":[]}', stderr: "" });
    if (args[1] === "view") {
      writeFileSync(bodyPath, "## AC\n- [ ] Docs"); // file mutates after the guard read it
      return Promise.resolve({ code: 0, stdout: JSON.stringify({ body: "## AC\n- [x] Docs" }), stderr: "" });
    }
    sent = args[args.indexOf("--body") + 1];
    return Promise.resolve({ code: 0, stdout: "https://github.com/o/n/issues/5\n", stderr: "" });
  };
  await editIssue({ repo: "o/n", issue: 5, bodyFile: bodyPath, addAssignees: [], removeAssignees: [] }, { run: useGhBridge(run) });
  assert.equal(sent, "## AC\n- [x] Docs");
});

test("editIssue: --body-file - reads stdin and passes it inline as --body (never re-emits exhausted fd 0)", () => {
  // resolveBody consumes fd 0 to validate the body; re-emitting `--body-file -`
  // would make gh re-read an already-drained stdin and clear the issue body. So the
  // resolved stdin content must be passed inline via --body. Exercised in a child
  // process because resolveBody reads the real fd 0 (stdin).
  const modUrl = new URL("../../scripts/github/edit-issue.mts", import.meta.url).href;
  const dir = mkdtempSync(join(tmpdir(), "edit-issue-stdin-"));
  const driver = join(dir, "driver.mjs");
  writeFileSync(
    driver,
    `import { editIssue } from ${JSON.stringify(modUrl)};\n${BRIDGE_IMPORT}` +
      "const calls = [];\n" +
      "await editIssue(\n" +
      "  { repo: \"o/n\", issue: 17, bodyFile: \"-\", addAssignees: [], removeAssignees: [] },\n" +
      "  { run: useGhBridge(async (_cmd, args) => { if (args[1] === \"view\") return { code: 0, stdout: '{\"body\":\"\",\"assignees\":[]}', stderr: \"\" }; calls.push(args); return { code: 0, stdout: \"\", stderr: \"\" }; }) },\n" +
      ");\n" +
      "process.stdout.write(JSON.stringify(calls[0]));\n",
  );
  const res = spawnSync((Bun.which("node") ?? "node"), [driver], { input: "Body from stdin\n", encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
  const args = JSON.parse(res.stdout);
  assert.deepEqual(args, ["issue", "edit", "17", "--repo", "o/n", "--body", "Body from stdin\n"]);
});

test("editIssue: --remove-assignee builds gh args and reports the edited field", async () => {
  const { run, calls } = stubGh();
  const result = await editIssue(
    { repo: "o/n", issue: 5, addAssignees: ["a"], removeAssignees: ["b", "c"] },
    { run },
  );
  assert.deepEqual(result.edited, ["add-assignee", "remove-assignee"]);
  assert.deepEqual(calls, [
    ["issue", "edit", "5", "--repo", "o/n", "--add-assignee", "a"],
    ["issue", "edit", "5", "--repo", "o/n", "--remove-assignee", "b", "--remove-assignee", "c"],
  ]);
});

test("parseEditIssueCliArgs: --state alone is a valid edit", () => {
  const out = parseEditIssueCliArgs(["--repo", "o/n", "--issue", "1", "--state", "closed"]);
  assert.equal(out.state, "closed");
});

test("parseEditIssueCliArgs: rejects an invalid --state value", () => {
  assert.throws(
    () => parseEditIssueCliArgs(["--repo", "o/n", "--issue", "1", "--state", "archived"]),
    /--state must be "open" or "closed"/,
  );
});

test("parseEditIssueCliArgs: rejects an invalid --reason value", () => {
  assert.throws(
    () => parseEditIssueCliArgs(["--repo", "o/n", "--issue", "1", "--state", "closed", "--reason", "duplicate"]),
    /--reason must be "completed" or "not_planned"/,
  );
});

test("parseEditIssueCliArgs: rejects --reason without --state closed", () => {
  assert.throws(
    () => parseEditIssueCliArgs(["--repo", "o/n", "--issue", "1", "--reason", "completed"]),
    /--reason is only valid together with --state closed/,
  );
  assert.throws(
    () => parseEditIssueCliArgs(["--repo", "o/n", "--issue", "1", "--state", "open", "--reason", "completed"]),
    /--reason is only valid together with --state closed/,
  );
});

test("editIssue: --state closed (no reason) calls gh issue close and reports state", async () => {
  const { run, calls } = stubGh();
  const result = await editIssue({ repo: "o/n", issue: 9, state: "closed" }, { run });
  assert.deepEqual(result.edited, ["state"]);
  assert.deepEqual(calls, [["issue", "close", "9", "--repo", "o/n"]]);
});

test("editIssue: --state closed --reason not_planned maps to gh's space-form \"not planned\"", async () => {
  // gh issue close rejects the underscore form client-side; the CLI-facing flag value
  // stays `not_planned` (stable/shell-friendly) but the gh arg must be the space form.
  const { run, calls } = stubGh();
  const result = await editIssue({ repo: "o/n", issue: 9, state: "closed", reason: "not_planned" }, { run });
  assert.deepEqual(result.edited, ["state"]);
  assert.deepEqual(calls, [["issue", "close", "9", "--repo", "o/n", "--reason", "not planned"]]);
});

test("editIssue: an unexpected state value fails closed instead of degrading to reopen", async () => {
  const { run, calls } = stubGh();
  await assert.rejects(
    () => editIssue({ repo: "o/n", issue: 9, state: "archived" }, { run }),
    /invalid state "archived"/,
  );
  assert.deepEqual(calls, []); // no gh invocation happened
});

test("editIssue: --state open calls gh issue reopen", async () => {
  const { run, calls } = stubGh();
  const result = await editIssue({ repo: "o/n", issue: 9, state: "open" }, { run });
  assert.deepEqual(result.edited, ["state"]);
  assert.deepEqual(calls, [["issue", "reopen", "9", "--repo", "o/n"]]);
});

test("editIssue: --body combined with --state closed runs edit then close, in order", async () => {
  const { run, calls } = stubGh();
  const result = await editIssue({ repo: "o/n", issue: 9, body: "New body", state: "closed", reason: "completed" }, { run });
  assert.deepEqual(result.edited, ["body", "state"]);
  assert.deepEqual(calls, [
    ["issue", "edit", "9", "--repo", "o/n", "--body", "New body"],
    ["issue", "close", "9", "--repo", "o/n", "--reason", "completed"],
  ]);
});

test("editIssue: throws when the gh issue close call fails", async () => {
  const { run } = stubGh({ code: 1, stderr: "already closed" });
  await assert.rejects(
    () => editIssue({ repo: "o/n", issue: 9, state: "closed" }, { run }),
    /gh issue close failed: already closed/,
  );
});

test("editIssue: a close failure after a successful field edit reports the edits that landed", async () => {
  const calls = [];
  const run = async (_cmd, args) => {
    if (args.includes("assignees")) return { code: 0, stdout: '{"assignees":[]}', stderr: "" };
    calls.push(args);
    // First call (the edit) succeeds; second call (the close) fails.
    return calls.length === 1
      ? { code: 0, stdout: "", stderr: "" }
      : { code: 1, stdout: "", stderr: "already closed" };
  };
  await assert.rejects(
    () => editIssue({ repo: "o/n", issue: 9, title: "New", state: "closed" }, { run: useGhBridge(run) }),
    (error) => {
      assert.match(error.message, /state change failed after edits were applied: title — gh issue close failed: already closed.*\. Read issue #9 of o\/n before a retry: the write may have landed\.$/su);
      assert.deepEqual([error.result, error.applied, error.missing, error.recovery], ["partial", ["title"], ["state"], "Read issue #9 of o/n before a retry: the write may have landed."]);
      return true;
    },
  );

  const recovery = "Read issue #9 of o/n before a retry: the write may have landed.";
  const attempt = (answers, extra = {}) => {
    const run = useGhBridge(async (_cmd, args) => (args[1] === "view" ? { code: 0, stdout: '{"body":"","assignees":[]}', stderr: "" } : answers.shift()));
    return editIssue({ repo: "o/n", issue: 9, title: "New", state: "closed", ...extra }, { run });
  };
  const ok = { code: 0, stdout: "", stderr: "" };
  // A lost close stays unknown.
  await assert.rejects(attempt([ok, { code: 1, stdout: "", stderr: "Something went wrong" }]), (error) => {
    assert.deepEqual([error.result, error.applied, error.recovery], ["unknown", ["title"], recovery]);
    return true;
  });
  // A refused field edit leaves the state change unsent.
  await assert.rejects(attempt([ok, { code: 1, stdout: "", stderr: "denied" }], { addLabels: ["bug"] }), (error) => {
    assert.deepEqual([error.result, error.missing], ["partial", ["add-label", "state"]]);
    return true;
  });
  // A state read that fails throws without a result, and still names the recovery.
  const failing = attempt([ok]);
  const bridge = globalThis.fetch;
  globalThis.fetch = Object.assign(async (address, init) => (String(init?.body).includes("query WriteState(")
    ? Object.defineProperty(githubAnswer({ errors: [{ message: "server error" }] }), "url", { value: String(address) })
    : bridge(address, init)), { [Symbol.for("dev-loops.fake-github")]: true });
  await assert.rejects(failing, (error) => {
    assert.match(error.message, /state change failed after edits were applied: title — .*server error.*Read issue #9 of o\/n before a retry: the write may have landed\.$/su);
    assert.equal(error.recovery, recovery);
    return true;
  });
});

test("editIssue: throws when the gh issue reopen call fails", async () => {
  const { run } = stubGh({ code: 1, stderr: "not closed" });
  await assert.rejects(
    () => editIssue({ repo: "o/n", issue: 9, state: "open" }, { run }),
    /gh issue reopen failed: not closed/,
  );
});

test("editIssue: a reopen failure after a successful field edit reports the edits that landed", async () => {
  const calls = [];
  const run = async (_cmd, args) => {
    if (args[1] === "view") return { code: 0, stdout: '{"body":"","assignees":[]}', stderr: "" };
    calls.push(args);
    return calls.length === 1
      ? { code: 0, stdout: "", stderr: "" }
      : { code: 1, stdout: "", stderr: "not closed" };
  };
  await assert.rejects(
    () => editIssue({ repo: "o/n", issue: 9, body: "New body", state: "open" }, { run: useGhBridge(run) }),
    /state change failed after edits were applied: body — gh issue reopen failed: not closed/,
  );
});

test("runCli: --state closed reports state in edited via --jq", async () => {
  const { run } = stubGh();
  const stdout = captureStream();
  const code = await runCli(["--repo", "o/n", "--issue", "9", "--state", "closed", "--jq", ".edited[0]"], { run, stdout });
  assert.equal(code, 0);
  assert.equal(stdout.get().trim(), "state");
});

test("editIssue: GRILL-SUBLOOP-NO-EMBED-SYNTHESIS (#1628) refuses a body embedding grill headings under --enforce-grill", async () => {
  const { run } = stubGh();
  await assert.rejects(
    () => editIssue({
      repo: "o/n", issue: 5,
      body: "## Acceptance criteria\n\n- [ ] ac\n\n## Grill synthesis\n\n- findings here\n",
      addAssignees: [], removeAssignees: [],
      enforceGrill: true,
    }, { run }),
    /GRILL-SUBLOOP-NO-EMBED-SYNTHESIS/,
  );
});

test("editIssue: --enforce-grill does not refuse a clean body containing no grill embed", async () => {
  const { run, calls } = stubGh();
  const result = await editIssue({
    repo: "o/n", issue: 5,
    body: "## Acceptance criteria\n\n- [ ] ac\n\n<!-- loop-grill: 2026-08-14 mode:interactive -->",
    addAssignees: [], removeAssignees: [],
    enforceGrill: true,
  }, { run });
  assert.equal(result.ok, true);
  assert.ok(calls.length === 1);
});

test("parseEditIssueCliArgs: --enforce-grill flag is wired", () => {
  const out = parseEditIssueCliArgs(["--repo", "o/n", "--issue", "5", "--title", "x", "--enforce-grill"]);
  assert.equal(out.enforceGrill, true);
});

test("editIssue: --enforce-grill with --body-file - forwards stdin inline (no fd 0 double-read), not --body-file -", () => {
  // Under --enforce-grill the grill check reads stdin first; the fix forwards
  // the resolved text inline so the gh call never re-reads the exhausted fd 0.
  const modUrl = new URL("../../scripts/github/edit-issue.mts", import.meta.url).href;
  const dir = mkdtempSync(join(tmpdir(), "edit-issue-grill-stdin-"));
  const driver = join(dir, "driver.mjs");
  writeFileSync(
    driver,
    `import { editIssue } from ${JSON.stringify(modUrl)};\n${BRIDGE_IMPORT}` +
      "const calls = [];\n" +
      "await editIssue(\n" +
      "  { repo: \"o/n\", issue: 17, bodyFile: \"-\", enforceGrill: true, addAssignees: [], removeAssignees: [] },\n" +
      "  { run: useGhBridge(async (_c, args) => { if (args[1] === \"view\") return { code: 0, stdout: '{\"body\":\"\",\"assignees\":[]}', stderr: \"\" }; calls.push(args); return { code: 0, stdout: \"\", stderr: \"\" }; }) },\n" +
      ");\n" +
      "process.stdout.write(JSON.stringify(calls[0]));\n",
  );
  const res = spawnSync((Bun.which("node") ?? "node"), [driver], { input: "## Acceptance criteria\n\n- [ ] ac\n", encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
  const args = JSON.parse(res.stdout);
  assert.deepEqual(args, ["issue", "edit", "17", "--repo", "o/n", "--body", "## Acceptance criteria\n\n- [ ] ac\n"]);
});

test("editIssue: --enforce-grill with empty stdin fails closed (blank --body-file - cannot clear the body)", () => {
  const modUrl = new URL("../../scripts/github/edit-issue.mts", import.meta.url).href;
  const dir = mkdtempSync(join(tmpdir(), "edit-issue-grill-empty-"));
  const driver = join(dir, "driver.mjs");
  writeFileSync(
    driver,
    `import { editIssue } from ${JSON.stringify(modUrl)};\n` +
      "try {\n" +
      "  await editIssue({ repo: \"o/n\", issue: 17, bodyFile: \"-\", enforceGrill: true },\n" +
      "    { run: async () => ({ code: 0, stdout: '{\"assignees\":[]}', stderr: \"\" }) });\n" +
      "  process.stdout.write(\"NO_THROW\");\n" +
      "} catch (e) { process.stdout.write(\"THREW:\" + e.message); }\n",
  );
  const res = spawnSync((Bun.which("node") ?? "node"), [driver], { input: "   \n", encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /^THREW:--body-file - is empty/);
});

test("editIssue: refuses a body that is only `null` unless --allow-empty-body (AC3)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "edit-issue-null-"));
  const nullPath = join(dir, "null.md");
  writeFileSync(nullPath, "null\n");
  const { run, calls } = stubGh();
  await assert.rejects(
    () => editIssue({ repo: "o/n", issue: 5, bodyFile: nullPath, addAssignees: [], removeAssignees: [] }, { run }),
    /only `null`/,
  );
  await assert.rejects(
    () => editIssue({ repo: "o/n", issue: 5, body: "null", addAssignees: [], removeAssignees: [] }, { run }),
    /only `null`/,
  );
  assert.equal(calls.some((c) => c[1] === "edit"), false);
});

test("editIssue: --enforce-grill refuses a `null` body-file and makes no edit call (AC3)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "edit-issue-grill-null-"));
  const nullPath = join(dir, "null.md");
  writeFileSync(nullPath, "null\n");
  const { run, calls } = stubGh();
  await assert.rejects(
    () => editIssue({ repo: "o/n", issue: 5, bodyFile: nullPath, enforceGrill: true, addAssignees: [], removeAssignees: [] }, { run }),
    /only `null`/,
  );
  assert.equal(calls.some((c) => c[1] === "edit"), false);
});

test("parseEditIssueCliArgs: --allow-empty-body lets an empty or `null` body through the parser (AC3)", () => {
  const base = ["--repo", "o/n", "--issue", "1"];
  assert.throws(() => parseEditIssueCliArgs([...base, "--body", "null"]), /only `null`/);
  assert.throws(() => parseEditIssueCliArgs([...base, "--body", "  "]), /must not be empty/);
  assert.equal(parseEditIssueCliArgs([...base, "--body", "null", "--allow-empty-body"]).body, "null");
  assert.equal(parseEditIssueCliArgs([...base, "--allow-empty-body", "--body", "  "]).allowEmptyBody, true);
  assert.equal(parseEditIssueCliArgs([...base, "--allow-empty-body", "--body", ""]).body, "");
  assert.throws(() => parseEditIssueCliArgs([...base, "--body", ""]), /must not be empty/);
});

test("editIssue: --allow-empty-body writes a `null` body-file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "edit-issue-allow-"));
  const nullPath = join(dir, "null.md");
  writeFileSync(nullPath, "null\n");
  const { run } = stubGh({ stdout: JSON.stringify({ body: "old" }) });
  const result = await editIssue({ repo: "o/n", issue: 5, bodyFile: nullPath, allowEmptyBody: true, addAssignees: [], removeAssignees: [] }, { run });
  assert.deepEqual(result.edited, ["body"]);
});

// #3796: --add-label / --remove-label and the workflow.labelAllowlist check.
const ALLOW = async () => ["bug", "workflow"];

test("parseEditIssueCliArgs (#3796): collects repeated --add-label and --remove-label and counts them as an edit", () => {
  const out = parseEditIssueCliArgs(["--repo", "o/n", "--issue", "1", "--add-label", "bug", "--add-label", "workflow", "--remove-label", "x"]);
  assert.deepEqual(out.addLabels, ["bug", "workflow"]);
  assert.deepEqual(out.removeLabels, ["x"]);
  assert.throws(() => parseEditIssueCliArgs(["--repo", "o/n", "--issue", "1", "--add-label", " "]), /--add-label must be a non-empty label/);
  assert.throws(() => parseEditIssueCliArgs(["--repo", "o/n", "--issue", "1", "--remove-label", " "]), /--remove-label must be a non-empty label/);
  assert.throws(() => parseEditIssueCliArgs(["--repo", "o/n", "--issue", "1"]), /--add-label\/--remove-label/);
});

test("editIssue (#3796): passes each --add-label and --remove-label to gh issue edit and names them in edited", async () => {
  const { run, calls } = stubGh();
  const result = await editIssue(
    { repo: "o/n", issue: 17, addLabels: ["bug", "workflow"], removeLabels: ["x"] },
    { run, loadAllowlist: ALLOW },
  );
  assert.deepEqual(result.edited, ["add-label", "remove-label"]);
  assert.deepEqual(calls, [
    ["issue", "edit", "17", "--repo", "o/n", "--add-label", "bug", "--add-label", "workflow"],
    ["issue", "edit", "17", "--repo", "o/n", "--remove-label", "x"],
  ]);
});

test("editIssue (#3796): refuses an --add-label outside the allowlist before any gh call, with a recovery", async () => {
  const { run, calls } = stubGh();
  await assert.rejects(
    () => editIssue({ repo: "o/n", issue: 17, addLabels: ["bug", "rogue"] }, { run, loadAllowlist: ALLOW }),
    (error) => /rogue/.test(error.message) && /bug, workflow/.test(error.message) && /workflow\.labelAllowlist/.test(error.message) && /\.devloops/.test(error.recovery),
  );
  assert.equal(calls.length, 0);
});

test("editIssue (#3796): refuses a comma-joined --add-label even when the allowlist holds it", async () => {
  const { run, calls } = stubGh();
  await assert.rejects(
    () => editIssue({ repo: "o/n", issue: 17, addLabels: ["bug,rogue"] }, { run, loadAllowlist: async () => ["bug,rogue"] }),
    /comma or double quote/,
  );
  assert.equal(calls.length, 0);
});

test("editIssue (#3796): passes a --remove-label outside the allowlist unchanged", async () => {
  const { run, calls } = stubGh();
  await editIssue({ repo: "o/n", issue: 17, removeLabels: ["rogue"] }, { run, loadAllowlist: ALLOW });
  assert.deepEqual(calls[0], ["issue", "edit", "17", "--repo", "o/n", "--remove-label", "rogue"]);
});

test("runCli (#3796): a refused --add-label exits 1 with the label, the allowlist key and a recovery on stderr", async () => {
  const { run, calls } = stubGh();
  const stdout = captureStream();
  const stderr = captureStream();
  const code = await runCli(["--repo", "o/n", "--issue", "17", "--add-label", "rogue"], { run, stdout, stderr, loadAllowlist: ALLOW });
  assert.equal(code, 1);
  const err = JSON.parse(stderr.get());
  assert.equal(err.ok, false);
  assert.match(err.error, /rogue.*workflow\.labelAllowlist/s);
  assert.match(err.recovery, /workflow\.labelAllowlist/);
  assert.match(err.recovery, /use an allowed label/);
  assert.equal(calls.length, 0);
});

// A gh stub for the ownership guard: answers the assignees, viewer and body reads and records every write.
function ownershipStub(assignees, { readFails = false, viewerFails = false } = {}) {
  const writes = [];
  const ok = (value) => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });
  const run = async (_cmd, args) => {
    if (args[1] === "view" && args.includes("assignees")) return readFails ? { code: 1, stdout: "", stderr: "read boom" } : ok({ assignees });
    if (args[1] === "view") return ok({ body: "" });
    if (args[0] === "api" && args[1] === "user") return viewerFails ? { code: 1, stdout: "", stderr: "viewer boom" } : ok({ login: "viewerlogin" });
    writes.push(args);
    return { code: 0, stdout: "https://github.com/o/n/issues/17\n", stderr: "" };
  };
  return { run: useGhBridge(run), writes };
}

const FOREIGN_REFUSAL = /is assigned to alice;.*Ask the assignee to unassign the issue, or review its PR with `dev-loops loop startup --pr <pr> --review`\./s;
const bodyFixture = join(mkdtempSync(join(tmpdir(), "edit-issue-owner-")), "body.md");
writeFileSync(bodyFixture, "new body");

for (const [name, cli, argv] of [
  ["a --body edit", runCli, ["--body", "new body"]],
  ["a --body-file edit", runCli, ["--body-file", bodyFixture]],
  ["an --add-label edit", runCli, ["--add-label", "ok"]],
  ["a --remove-label edit", runCli, ["--remove-label", "ok"]],
  ["a --state edit", runCli, ["--state", "closed"]],
  ["a label edit combined with an assignee edit", runCli, ["--remove-label", "ok", "--add-assignee", "@me"]],
  ["a grill results comment", commentRunCli, ["--body", "## 🔬 Grill / refinement results\n\nNo gaps."]],
]) {
  test(`runCli: ${name} on another human's issue is refused with the recovery and no write`, async () => {
    const { run, writes } = ownershipStub([{ login: "alice" }]);
    const stderr = captureStream();
    const code = await cli(["--repo", "o/n", "--issue", "17", ...argv], { run, stderr, stdout: captureStream(), loadAllowlist: async () => ["ok"] });
    assert.equal(code, 1);
    assert.match(JSON.parse(stderr.get()).error, FOREIGN_REFUSAL);
    assert.deepEqual(writes, []);
  });
}

test("editIssue: an issue co-assigned to the viewer and another human is refused", async () => {
  const { run, writes } = ownershipStub([{ login: "viewerlogin" }, { login: "alice" }]);
  await assert.rejects(() => editIssue({ repo: "o/n", issue: 17, body: "x" }, { run }), { code: "ASSIGNED_TO_OTHER", message: FOREIGN_REFUSAL });
  assert.deepEqual(writes, []);
});

test("editIssue: unassigned, own and Copilot issues are edited as before", async () => {
  for (const assignees of [[], [{ login: "viewerlogin" }], [{ login: "copilot-swe-agent" }]]) {
    const { run, writes } = ownershipStub(assignees);
    await editIssue({ repo: "o/n", issue: 17, removeLabels: ["ok"] }, { run });
    assert.equal(writes.length, 1);
  }
});

test("editIssue: a failed assignees or viewer read fails closed with no write", async () => {
  for (const [failure, pattern] of [[{ readFails: true }, /read boom/], [{ viewerFails: true }, /viewer boom/]]) {
    const { run, writes } = ownershipStub([{ login: "alice" }], failure);
    await assert.rejects(() => editIssue({ repo: "o/n", issue: 17, state: "closed" }, { run }), pattern);
    assert.deepEqual(writes, []);
  }
});

test("editIssue: an assignee-only edit reads no ownership", async () => {
  const { run, writes } = ownershipStub([], { readFails: true });
  await editIssue({ repo: "o/n", issue: 17, addAssignees: ["@me"] }, { run });
  assert.equal(writes.length, 1);
});
