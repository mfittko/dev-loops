import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { runCli } from "../../scripts/loop/detect-refinement-grill-state.mts";
import { evaluateJqFilter } from "../../scripts/lib/jq-filter.mts";
import { useGhBridge } from "../_helpers.mjs";

// Minimal writable that accumulates written strings, matching how the detector
// writes JSON to `stdout` / errors to `stderr` via emitResult.
function makeCapture() {
  const chunks = [];
  return { write: (s) => { chunks.push(String(s)); return true; }, text: () => chunks.join("") };
}

async function runDetect(args) {
  const stdout = makeCapture();
  const stderr = makeCapture();
  const previousExitCode = process.exitCode;
  process.exitCode = 0;
  try {
    await runCli(args, { stdout, stderr });
    // A refusal goes to stderr with exit code 1; the cases below read it as a rejection.
    if (process.exitCode === 1) throw new Error(JSON.parse(stderr.text()).error);
    return { stdout: stdout.text(), stderr: stderr.text() };
  } finally {
    process.exitCode = previousExitCode ?? 0;
  }
}

const REFINED_BODY = [
  "## AC / DoD matrix",
  "",
  "| Criterion outcome | Required completion evidence |",
  "|---|---|",
  "| the feature works end to end | a focused test proves the feature works |",
  "",
  "## Non-goals",
  "",
  "- none",
  "",
  "## Simplest design",
  "",
  "One predicate.",
].join("\n");

const PROSE_BODY = [
  "# Title",
  "",
  "Just some prose, no acceptance criteria at all.",
  "",
].join("\n");

const RESULTS_TITLE = "🔬 Grill / refinement results";

const NO_GAPS_COMMENT = [
  `## ${RESULTS_TITLE}`,
  "",
  "source: auto (codebase, docs)",
  "",
  "No gaps were found on this pass. Verdict: grill-clean.",
  "",
  "simplicity-review: 0 findings, 0 corrected, 0 rejected",
].join("\n");

const GAP_FILLING_COMMENT = [
  `## ${RESULTS_TITLE}`,
  "",
  "source: auto (codebase, docs)",
  "",
  "### Gaps found and filled",
  "",
  "1. Missing scope boundary — filled from the codebase.",
  "",
  "Verdict: grill-clean.",
  "",
  "simplicity-review: 1 findings, 1 corrected, 0 rejected",
].join("\n");

test("4825: notice names a missing comments-through line and leaves state and reason unchanged", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "grill-detect-notice-"));
  try {
    const bodyPath = path.join(tempDir, "body.md");
    const commentsPath = path.join(tempDir, "comments.json");
    await writeFile(bodyPath, REFINED_BODY, "utf8");
    const detect = async (bodies) => {
      await writeFile(commentsPath, JSON.stringify(bodies.map((body) => ({ body, createdAt: "2026-11-06T10:00:00Z" }))), "utf8");
      return JSON.parse((await runDetect(["--body-file", bodyPath, "--comments-file", commentsPath])).stdout);
    };
    const without = await detect([NO_GAPS_COMMENT]);
    assert.match(without.notice, /no `comments-through:` line/);
    assert.deepEqual([without.state, without.reason], ["grill_clean", "provenance_recorded"]);
    const withLine = await detect([`${NO_GAPS_COMMENT}\ncomments-through: 2026-11-06T09:00:00Z`]);
    assert.equal(withLine.notice, null);
    assert.deepEqual([withLine.state, withLine.reason], ["grill_clean", "provenance_recorded"]);
    const none = await detect(["a plain comment"]);
    assert.equal(none.notice, null);
    assert.deepEqual([none.state, none.reason], ["detect_gaps", "provenance_missing"]);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("--input snapshot mode returns the interpreted state", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "grill-detect-input-"));
  try {
    const snapshotPath = path.join(tempDir, "snapshot.json");
    await writeFile(snapshotPath, JSON.stringify({ loaded: true, synthesized: true, reGrillRan: false }), "utf8");
    const { stdout } = await runDetect(["--input", snapshotPath]);
    assert.equal(JSON.parse(stdout).state, "re_grill");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("--body-file with an already-refined body but no recorded provenance stays at detect_gaps (the semantic pass is still owed)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "grill-detect-refined-noprov-"));
  try {
    const bodyPath = path.join(tempDir, "body.md");
    await writeFile(bodyPath, REFINED_BODY, "utf8");
    const { stdout } = await runDetect(["--body-file", bodyPath]);
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.snapshot.openGapCount, 0);
    assert.equal(parsed.snapshot.provenanceRecorded, false);
    assert.equal(parsed.state, "detect_gaps");
    assert.equal(parsed.reason, "provenance_missing");
    assert.match(parsed.nextAction, /🔬 Grill \/ refinement results/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("--body-file with an already-refined body AND a recorded no-gap results comment seeds grill_clean", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "grill-detect-refined-prov-"));
  try {
    const bodyPath = path.join(tempDir, "body.md");
    const commentsPath = path.join(tempDir, "comments.json");
    await writeFile(bodyPath, REFINED_BODY, "utf8");
    await writeFile(commentsPath, JSON.stringify([{ body: NO_GAPS_COMMENT, createdAt: "2026-11-06T10:00:00Z" }]), "utf8");
    const { stdout } = await runDetect(["--body-file", bodyPath, "--comments-file", commentsPath]);
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.snapshot.openGapCount, 0);
    assert.equal(parsed.snapshot.provenanceRecorded, true);
    assert.equal(parsed.state, "grill_clean");
    assert.equal(parsed.reason, "provenance_recorded");
    assert.equal(parsed.bypass, false);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("AC2 (3127): --repo/--number pass the GraphQL body lastEditedAt through to spec_changed_since_grill", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "grill-detect-edited-"));
  try {
    const bodyPath = path.join(tempDir, "body.md");
    const commentsPath = path.join(tempDir, "comments.json");
    await writeFile(bodyPath, REFINED_BODY, "utf8");
    await writeFile(commentsPath, JSON.stringify([{ body: NO_GAPS_COMMENT, createdAt: "2026-11-06T10:00:00Z" }]), "utf8");
    const detectWithEdit = async (lastEditedAt) => {
      const calls = [];
      const runChild = async (cmd, args) => {
        calls.push(args);
        return { code: 0, stdout: JSON.stringify({ body: REFINED_BODY, lastEditedAt, comments: { nodes: [{ body: NO_GAPS_COMMENT, createdAt: "2026-11-06T10:00:00Z" }] } }), stderr: "" };
      };
      const stdout = makeCapture();
      useGhBridge(runChild);
      await runCli(["--body-file", bodyPath, "--surface", "pr", "--comments-file", commentsPath, "--repo", "o/r", "--number", "7"], { stdout, stderr: makeCapture() });
      assert.equal(calls.length, 1, "exactly one api graphql call per CLI run");
      assert.ok(calls[0].includes("number=7"));
      return JSON.parse(stdout.text());
    };
    const edited = await detectWithEdit("2026-11-06T11:00:00Z");
    assert.equal(edited.state, "detect_gaps");
    assert.equal(edited.reason, "spec_changed_since_grill");
    assert.equal(edited.snapshot.specChangedSinceGrill, true);
    assert.match(edited.notice, /no `comments-through:` line/);
    assert.equal((await detectWithEdit(null)).state, "grill_clean");
    assert.equal((await detectWithEdit("2026-11-06T09:00:00Z")).state, "grill_clean");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("3462: --repo/--number take the fetched comment window over --comments-file, as startup does", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "grill-detect-window-"));
  try {
    const bodyPath = path.join(tempDir, "body.md");
    const commentsPath = path.join(tempDir, "comments.json");
    await writeFile(bodyPath, REFINED_BODY, "utf8");
    // The file holds the results comment; the truncated last-100 window holds only newer notes.
    await writeFile(commentsPath, JSON.stringify([{ body: NO_GAPS_COMMENT, createdAt: "2026-11-06T10:00:00Z" }]), "utf8");
    const window = Array.from({ length: 100 }, (_, i) => ({ body: `note ${i}`, createdAt: "2026-11-06T11:00:00Z" }));
    const runChild = async () => ({ code: 0, stdout: JSON.stringify({ body: REFINED_BODY, lastEditedAt: null, comments: { pageInfo: { hasPreviousPage: true }, nodes: window } }), stderr: "" });
    const stdout = makeCapture();
    useGhBridge(runChild);
    await runCli(["--body-file", bodyPath, "--comments-file", commentsPath, "--repo", "o/r", "--number", "7"], { stdout, stderr: makeCapture() });
    const out = JSON.parse(stdout.text());
    assert.equal(out.state, "detect_gaps");
    assert.equal(out.reason, "spec_changed_since_grill");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("--repo without --number fails closed", async () => {
  await assert.rejects(() => runDetect(["--body-file", "x.md", "--repo", "o/r"]), /--repo and --number must be given together/);
});

test("--comments-file accepts a { comments: [...] } wrapper object", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "grill-detect-comments-wrapper-"));
  try {
    const bodyPath = path.join(tempDir, "body.md");
    const commentsPath = path.join(tempDir, "comments.json");
    await writeFile(bodyPath, REFINED_BODY, "utf8");
    await writeFile(commentsPath, JSON.stringify({ comments: [{ body: NO_GAPS_COMMENT, createdAt: "2026-11-06T10:00:00Z" }] }), "utf8");
    const { stdout } = await runDetect(["--body-file", bodyPath, "--comments-file", commentsPath]);
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.state, "grill_clean");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("--body-file with a bypass-recorded results comment seeds grill_clean flagged as bypass", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "grill-detect-bypass-"));
  try {
    const bodyPath = path.join(tempDir, "body.md");
    const commentsPath = path.join(tempDir, "comments.json");
    await writeFile(bodyPath, REFINED_BODY, "utf8");
    await writeFile(
      commentsPath,
      JSON.stringify([{ body: `## ${RESULTS_TITLE}\n\nbypass: operator-authorized by mfittko\n\nRan anyway; no gaps found.\n\nsimplicity-review: 0 findings, 0 corrected, 0 rejected`, createdAt: "2026-11-06T10:00:00Z" }]),
      "utf8",
    );
    const { stdout } = await runDetect(["--body-file", bodyPath, "--comments-file", commentsPath]);
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.state, "grill_clean");
    assert.equal(parsed.reason, "provenance_bypass_recorded");
    assert.equal(parsed.bypass, true);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("--body-file with a refined body on a plan surface seeds grill_clean with no comments-file (shape-only)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "grill-detect-plan-"));
  try {
    const bodyPath = path.join(tempDir, "body.md");
    await writeFile(bodyPath, REFINED_BODY, "utf8");
    const { stdout } = await runDetect(["--body-file", bodyPath, "--surface", "plan"]);
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.state, "grill_clean");
    assert.equal(parsed.reason, "plan_shape_only");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("--comments-file fails closed on a wrong-shape JSON payload", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "grill-detect-comments-badshape-"));
  try {
    const bodyPath = path.join(tempDir, "body.md");
    const commentsPath = path.join(tempDir, "comments.json");
    await writeFile(bodyPath, REFINED_BODY, "utf8");
    await writeFile(commentsPath, JSON.stringify({ notComments: [] }), "utf8");
    await assert.rejects(
      runDetect(["--body-file", bodyPath, "--comments-file", commentsPath]),
      /--comments-file must be a JSON array or \{ "comments": \[\.\.\.\] \}/,
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("--comments-file fails closed on a bare string JSON payload", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "grill-detect-comments-string-"));
  try {
    const bodyPath = path.join(tempDir, "body.md");
    const commentsPath = path.join(tempDir, "comments.json");
    await writeFile(bodyPath, REFINED_BODY, "utf8");
    await writeFile(commentsPath, JSON.stringify("not comments"), "utf8");
    await assert.rejects(
      runDetect(["--body-file", bodyPath, "--comments-file", commentsPath]),
      /--comments-file must be a JSON array or \{ "comments": \[\.\.\.\] \}/,
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("--comments-file is rejected in --input mode, same as --surface", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "grill-detect-comments-input-mode-"));
  try {
    const snapshotPath = path.join(tempDir, "snapshot.json");
    const commentsPath = path.join(tempDir, "comments.json");
    await writeFile(snapshotPath, JSON.stringify({ loaded: true }), "utf8");
    await writeFile(commentsPath, JSON.stringify([]), "utf8");
    await assert.rejects(
      runDetect(["--input", snapshotPath, "--comments-file", commentsPath]),
      /--comments-file applies only to --body-file mode/,
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detector round-trip: a hand-authored matrix with no comments gets a real semantic pass (detect_gaps), then a zero-gap results comment reaches grill_clean, and a gap-filling results comment also reaches grill_clean", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "grill-detect-e2e-"));
  try {
    const bodyPath = path.join(tempDir, "body.md");
    await writeFile(bodyPath, REFINED_BODY, "utf8");

    // Pass 1: no comments recorded yet -- the detector refuses the zero-iteration
    // exit and routes back to the semantic gap pass instead of a silent no-op.
    const first = JSON.parse((await runDetect(["--body-file", bodyPath])).stdout);
    assert.equal(first.state, "detect_gaps");
    assert.equal(first.reason, "provenance_missing");

    // Pass 2: the semantic pass ran, found no gaps, and recorded its own
    // provenance by posting a results comment stating so.
    const noGapsCommentsPath = path.join(tempDir, "comments-no-gaps.json");
    await writeFile(noGapsCommentsPath, JSON.stringify([{ body: NO_GAPS_COMMENT, createdAt: "2026-11-06T10:00:00Z" }]), "utf8");
    const second = JSON.parse((await runDetect(["--body-file", bodyPath, "--comments-file", noGapsCommentsPath])).stdout);
    assert.equal(second.state, "grill_clean");
    assert.equal(second.reason, "provenance_recorded");

    // Alternative pass: the semantic pass found and filled a gap, and recorded
    // that outcome instead -- also a recorded pass, also grill_clean on a re-check.
    const gapFillingCommentsPath = path.join(tempDir, "comments-gap-filling.json");
    await writeFile(gapFillingCommentsPath, JSON.stringify([{ body: GAP_FILLING_COMMENT, createdAt: "2026-11-06T10:00:00Z" }]), "utf8");
    const third = JSON.parse((await runDetect(["--body-file", bodyPath, "--comments-file", gapFillingCommentsPath])).stdout);
    assert.equal(third.state, "grill_clean");
    assert.equal(third.reason, "provenance_recorded");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("the view-issue.mjs --jq extraction bridges the real wrapper envelope into --comments-file", async () => {
  // Real-shaped view-issue.mjs --json comments stdout: { ok, issue: { comments: [...] } },
  // each comment carrying the fields `gh issue view --json comments` actually returns
  // (author, body, createdAt, id, url), not just `body`. Extracting past this envelope with
  // `--jq '.issue.comments'` before handing the file to --comments-file (the wrapper's raw
  // output fails closed there), using the SAME evaluateJqFilter engine emitResult's own
  // --jq option runs, reaches grill_clean end to end.
  const viewIssueWrapperOutput = {
    ok: true,
    issue: {
      comments: [
        {
          id: "IC_kwABC",
          url: "https://github.com/mfittko/dev-loops/issues/2364#issuecomment-1",
          author: { login: "mfittko" },
          createdAt: "2026-09-23T12:00:00Z",
          body: `## ${RESULTS_TITLE}\n\nsource: auto (codebase, docs)\n\nNo gaps were found on this pass. Verdict: grill-clean.\n\nsimplicity-review: 0 findings, 0 corrected, 0 rejected`,
        },
      ],
    },
  };
  const [extractedComments] = evaluateJqFilter(viewIssueWrapperOutput, ".issue.comments");
  assert.ok(Array.isArray(extractedComments), "the .issue.comments extraction yields the comments array");

  const tempDir = await mkdtemp(path.join(os.tmpdir(), "grill-detect-real-envelope-"));
  try {
    const bodyPath = path.join(tempDir, "body.md");
    const commentsPath = path.join(tempDir, "comments.json");
    await writeFile(bodyPath, REFINED_BODY, "utf8");
    await writeFile(commentsPath, JSON.stringify(extractedComments), "utf8");
    const { stdout } = await runDetect(["--body-file", bodyPath, "--comments-file", commentsPath]);
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.state, "grill_clean");
    assert.equal(parsed.reason, "provenance_recorded");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("--body-file with a linked-doc-only body counts the linked doc when it exists under the repo root, as startup does", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "grill-detect-linked-"));
  try {
    await mkdir(path.join(tempDir, ".git"));
    await mkdir(path.join(tempDir, "tmp", "refinement"), { recursive: true });
    await writeFile(path.join(tempDir, "tmp", "refinement", "735-plan.md"), "# plan\n", "utf8");
    const bodyPath = path.join(tempDir, "body.md");
    await writeFile(bodyPath, "Context: prose only.\n\nSee `tmp/refinement/735-plan.md` for the matrix.\n\n## Non-goals\n\n- none\n\n## Simplest design\n\nOne predicate.\n", "utf8");
    const stdout = makeCapture();
    await runCli(["--body-file", bodyPath], { stdout, stderr: makeCapture(), cwd: tempDir });
    assert.equal(JSON.parse(stdout.text()).snapshot.openGapCount, 0);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("--body-file with a prose-only body seeds await_answers", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "grill-detect-prose-"));
  try {
    const bodyPath = path.join(tempDir, "body.md");
    await writeFile(bodyPath, PROSE_BODY, "utf8");
    const { stdout } = await runDetect(["--body-file", bodyPath, "--surface", "pr"]);
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.snapshot.openGapCount, 1);
    assert.equal(parsed.snapshot.surface, "pr");
    assert.equal(parsed.state, "await_answers");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("both input modes together fail closed", async () => {
  await assert.rejects(
    runDetect(["--input", "/tmp/x.json", "--body-file", "/tmp/y.md"]),
    /exactly one input source/,
  );
});

test("neither input mode fails closed", async () => {
  await assert.rejects(runDetect([]), /exactly one input source/);
});

test("3578: the CLI prints detail beside reason and accepts a singular count", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "grill-detect-3578-"));
  try {
    const bodyPath = path.join(tempDir, "body.md");
    const commentsPath = path.join(tempDir, "comments.json");
    await writeFile(bodyPath, REFINED_BODY, "utf8");
    const detect = async (line) => {
      const body = NO_GAPS_COMMENT.replace("simplicity-review: 0 findings, 0 corrected, 0 rejected", line);
      await writeFile(commentsPath, JSON.stringify([{ body, createdAt: "2026-11-06T10:00:00Z" }]), "utf8");
      return JSON.parse((await runDetect(["--body-file", bodyPath, "--comments-file", commentsPath])).stdout);
    };
    const ok = await detect("simplicity-review: 1 finding, 1 corrected, 0 rejected");
    assert.deepEqual([ok.state, ok.detail], ["grill_clean", null]);
    const line = "simplicity-review: 2 findings, 1 corrected, 0 rejected";
    const mismatch = await detect(line);
    assert.deepEqual([mismatch.state, mismatch.reason, mismatch.detail], ["detect_gaps", "simplicity_review_counts_mismatch", { line }]);
    const bad = await detect("simplicity-review: 1 finding, 1 corrected");
    assert.deepEqual([bad.reason, bad.detail], ["simplicity_review_malformed", { line: "simplicity-review: 1 finding, 1 corrected" }]);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
