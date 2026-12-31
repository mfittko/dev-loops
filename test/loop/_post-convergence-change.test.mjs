import assert from "node:assert/strict";
import { test } from "bun:test";

import {
  detectPostConvergenceSignificantChange,
  getLatestSubmittedCopilotReviewHeadSha,
  isCommentOnlyFileChange,
  isTrivialDocumentationOnlyPath,
} from "../../scripts/loop/_post-convergence-change.mts";
import { useGhBridge } from "../_helpers.mjs";
import { resolveLatestCopilotReview } from "../../scripts/github/_copilot-body-disposition.mts";

// Minimal unified-diff patch builder: each line carries its diff marker —
// `+` (added), `-` (removed), or a leading space (context line).
function patchOf(...lines) {
  return ["@@ -1,3 +1,3 @@", ...lines].join("\n");
}

const COPILOT = "copilot-pull-request-reviewer[bot]";

// One submitted Copilot review on "oldsha"; current head "newsha" → the detector
// reaches the compare call unless an earlier fail-closed guard trips.
function baseInput(overrides = {}) {
  return {
    repo: "owner/repo",
    pr: 17,
    currentHeadSha: "newsha",
    reviews: [{ author: { login: COPILOT }, state: "COMMENTED", submittedAt: "2026-06-02T10:00:00Z", commit: { oid: "oldsha" } }],
    changedFiles: [{ path: "packages/core/src/loop/x.mjs" }],
    roundCapReached: true,
    regularCopilotRounds: true,
    ...overrides,
  };
}

// Runs the detector with a single mocked `gh` compare response.
async function runWithCompare({ exitCode = 0, stdout = "" }, overrides = {}) {
  const runChild = useGhBridge(async () => ({ code: exitCode, stdout, stderr: "" }));
  return detectPostConvergenceSignificantChange(baseInput(overrides), { runChild });
}

// --- fail-closed guards that short-circuit BEFORE any gh call ---

// The injected runChild answers with a significant compare payload, so a removed
// guard turns the result into true and records a gh call.
async function runGuarded(overrides) {
  const calls = [];
  const runChild = async (...args) => {
    calls.push(args);
    return { code: 0, stdout: JSON.stringify({ files: [{ filename: "a.mjs", changes: 670 }] }) };
  };
  useGhBridge(runChild);
  const result = await detectPostConvergenceSignificantChange(baseInput(overrides), { runChild });
  assert.equal(calls.length, 0, "no gh call");
  return result;
}

test("returns false when roundCapReached is false", async () => {
  assert.equal(await runGuarded({ roundCapReached: false }), false);
});

test("returns false when regularCopilotRounds is false", async () => {
  assert.equal(await runGuarded({ regularCopilotRounds: false }), false);
});

test("returns false when changedFiles is empty", async () => {
  assert.equal(await runGuarded({ changedFiles: [] }), false);
});

test("returns false (fail closed, no gh call) when currentHeadSha is missing", async () => {
  assert.equal(await runGuarded({ currentHeadSha: null }), false);
});

test("returns false when the last reviewed head equals the current head (same-head guard, no gh call)", async () => {
  assert.equal(await runGuarded({
    reviews: [{ author: { login: COPILOT }, state: "COMMENTED", submittedAt: "2026-06-02T10:00:00Z", commit: { oid: "newsha" } }],
  }), false);
});

test("returns false when there is no submitted Copilot review to compare against (no gh call)", async () => {
  assert.equal(await runGuarded({ reviews: [] }), false);
});

// --- the answer of the gh compare call ---

const DOCS_ONLY = JSON.stringify({ files: [{ filename: "docs/guide.md", changes: 500 }] });

function docFiles(count) {
  return JSON.stringify({ files: Array.from({ length: count }, (_, i) => ({ filename: `docs/g${i}.md`, changes: 1 })) });
}

test("returns false for 299 documentation entries, one below the file list cap", async () => {
  assert.equal(await runWithCompare({ stdout: docFiles(299) }), false);
});

for (const [name, answer] of [
  // Doc-only payload: only the exit code can make this answer open.
  ["a non-zero exit", { code: 1, stdout: DOCS_ONLY }],
  ["text that is not JSON", { code: 0, stdout: "not json{" }],
  ["JSON without a files array", { code: 0, stdout: JSON.stringify({ status: "ahead" }) }],
  ["JSON null", { code: 0, stdout: "null" }],
  ["files that is not an array", { code: 0, stdout: JSON.stringify({ files: {} }) }],
  ["a file entry without a filename", { code: 0, stdout: JSON.stringify({ files: [{}] }) }],
  ["a null file entry", { code: 0, stdout: JSON.stringify({ files: [null] }) }],
  ["an empty filename beside a named one", { code: 0, stdout: JSON.stringify({ files: [{ filename: "docs/guide.md" }, { filename: "" }] }) }],
  ["a filename of only spaces", { code: 0, stdout: JSON.stringify({ files: [{ filename: " ", changes: 670 }] }) }],
  // The compare API returns at most 300 entries, so a full list can be cut off.
  ["a file list at the 300-entry cap", { code: 0, stdout: docFiles(300) }],
]) {
  test(`an unusable compare answer (${name}) is an open change; a repeated call with a usable answer is normal`, async () => {
    const answers = [answer, { code: 0, stdout: DOCS_ONLY }];
    const runChild = useGhBridge(async () => ({ stderr: "", ...answers.shift() }));
    let written = "";
    const stderr = { write: (text) => { written += text; } };
    assert.equal(await detectPostConvergenceSignificantChange(baseInput(), { runChild, stderr }), true);
    assert.equal(written, "Unusable compare answer; the change is treated as open. Check `gh api repos/owner/repo/compare/oldsha...newsha` and re-run the command. If the answer lists 300 or more files, a re-run at this head gives the same result; continue with the result of the command.\n");
    written = "";
    assert.equal(await detectPostConvergenceSignificantChange(baseInput(), { runChild, stderr }), false);
    assert.equal(written, "");
  });
}

test("returns false when the compare returns an empty files list", async () => {
  assert.equal(await runWithCompare({ stdout: JSON.stringify({ files: [] }) }), false);
});

// --- significance criteria ---

test("returns false for doc-only changes", async () => {
  assert.equal(await runWithCompare({ stdout: JSON.stringify({ files: [
    { filename: "docs/guide.md", changes: 500 },
    { filename: "README.md", changes: 40 },
  ] }) }), false);
});

test("threshold: 19 changed lines in a single non-doc file → false", async () => {
  assert.equal(await runWithCompare({ stdout: JSON.stringify({ files: [{ filename: "a.mjs", changes: 19 }] }) }), false);
});

test("threshold: 20 changed lines in a single non-doc file → true", async () => {
  assert.equal(await runWithCompare({ stdout: JSON.stringify({ files: [{ filename: "a.mjs", changes: 20 }] }) }), true);
});

test("threshold: 2 non-doc files each below 20 lines → true (files>=2 arm)", async () => {
  assert.equal(await runWithCompare({ stdout: JSON.stringify({ files: [
    { filename: "a.mjs", changes: 3 },
    { filename: "b.mjs", changes: 5 },
  ] }) }), true);
});

test("additions/deletions fallback aggregates when file.changes is non-finite", async () => {
  // changes absent → sum additions+deletions = 25 ≥ 20 → true
  assert.equal(await runWithCompare({ stdout: JSON.stringify({ files: [{ filename: "a.mjs", additions: 15, deletions: 10 }] }) }), true);
  // changes absent → sum additions+deletions = 4 < 20 → false
  assert.equal(await runWithCompare({ stdout: JSON.stringify({ files: [{ filename: "a.mjs", additions: 3, deletions: 1 }] }) }), false);
});

// --- content-aware significance filter (#1137) ---

test("comment-only .mjs change (every changed line blank/comment) → NOT significant", async () => {
  // 40 changed lines, but all are JSDoc/inline comments → filtered out before thresholds.
  assert.equal(await runWithCompare({ stdout: JSON.stringify({ files: [
    { filename: "packages/core/src/loop/foo.mjs", changes: 40, patch: patchOf(
      "+// tweak the wording",
      "-// old wording",
      "+/*",
      "+ * jsdoc continuation",
      "+ */",
      "+",
    ) },
  ] }) }), false);
});

test("mixed change (one real code line among comments) → significant", async () => {
  assert.equal(await runWithCompare({ stdout: JSON.stringify({ files: [
    { filename: "packages/core/src/loop/foo.mjs", changes: 20, patch: patchOf(
      "+// a comment",
      "+const x = compute(); // note",
    ) },
  ] }) }), true);
});

test("patch field MISSING on a non-doc code file → significant (fail toward review)", async () => {
  assert.equal(await runWithCompare({ stdout: JSON.stringify({ files: [
    { filename: "packages/core/src/loop/foo.mjs", changes: 40 },
  ] }) }), true);
});

test("patch field MISSING but below thresholds (single file, 10 lines) → NOT significant", async () => {
  // Intentional: a missing patch only blocks the comment-only classification —
  // the file stays in the significance math under the PRE-EXISTING size/count
  // thresholds (single non-doc file <20 lines → not significant). It does NOT
  // escalate to significant on its own; that would change pre-#1137 behavior.
  assert.equal(await runWithCompare({ stdout: JSON.stringify({ files: [
    { filename: "packages/core/src/loop/foo.mjs", changes: 10 },
  ] }) }), false);
});

test("multi-file: 2 files both comment-only → NOT significant", async () => {
  assert.equal(await runWithCompare({ stdout: JSON.stringify({ files: [
    { filename: "a.mjs", changes: 30, patch: patchOf("+// a", "-// b") },
    { filename: "b.ts", changes: 30, patch: patchOf("+// c", "-// d") },
  ] }) }), false);
});

test("multi-file: one comment-only + one small code file → NOT significant (only 1 code file <20 remains)", async () => {
  // The comment-only file is filtered out; the surviving code file has <20 lines
  // and is the only remaining file, so neither the size nor files>=2 gate trips.
  assert.equal(await runWithCompare({ stdout: JSON.stringify({ files: [
    { filename: "comments.mjs", changes: 30, patch: patchOf("+// a", "-// b") },
    { filename: "code.mjs", changes: 5, patch: patchOf("+const x = 1;") },
  ] }) }), false);
});

test("multi-file: one comment-only + one large code file (>=20) → significant", async () => {
  assert.equal(await runWithCompare({ stdout: JSON.stringify({ files: [
    { filename: "comments.mjs", changes: 30, patch: patchOf("+// a", "-// b") },
    { filename: "code.mjs", changes: 25, patch: patchOf("+const x = doWork();") },
  ] }) }), true);
});

// --- block-comment state machine (draft-gate must-fix) ---

test("generator method rename (`*items()` → `*entries()`) → significant (bare * outside a block is CODE)", async () => {
  assert.equal(await runWithCompare({ stdout: JSON.stringify({ files: [
    { filename: "packages/core/src/store.mjs", changes: 25, patch: patchOf(
      " class Store {",
      "-  *items() {",
      "+  *entries() {",
      "     yield 1;",
      " }",
    ) },
  ] }) }), true); // significant: reopen expected
});

test("genuine block-comment body change with opener visible in patch → NOT significant", async () => {
  // Context lines carry the `/**` opener and `*/` closer; the changed `*` lines
  // are inside the observed open block → comment-only.
  assert.equal(await runWithCompare({ stdout: JSON.stringify({ files: [
    { filename: "packages/core/src/store.mjs", changes: 40, patch: patchOf(
      " /**",
      "- * old wording",
      "+ * new wording",
      "  */",
    ) },
  ] }) }), false);
});

test("`*`-leading changed line with NO opener in the patch → significant (conservative)", async () => {
  assert.equal(await runWithCompare({ stdout: JSON.stringify({ files: [
    { filename: "packages/core/src/math.mjs", changes: 25, patch: patchOf("+  * b") },
  ] }) }), true);
});

test("`+++counter;` content line (added `++counter;`) → significant (no header-skip on compare patches)", async () => {
  assert.equal(await runWithCompare({ stdout: JSON.stringify({ files: [
    { filename: "packages/core/src/count.mjs", changes: 25, patch: patchOf("+++counter;") },
  ] }) }), true);
});

// --- isCommentOnlyFileChange unit edges ---

test("isCommentOnlyFileChange: conservative edges", () => {
  // all comments/blank (block opener observed → `*` continuation is comment) → true
  assert.equal(isCommentOnlyFileChange({ filename: "x.ts", patch: patchOf("+// hi", "-/* bye", "+ * cont", "+ */", "+") }), true);
  // mixed code+comment on one line → false
  assert.equal(isCommentOnlyFileChange({ filename: "x.ts", patch: patchOf("+foo(); // note") }), false);
  // missing patch → false (treated as code)
  assert.equal(isCommentOnlyFileChange({ filename: "x.ts" }), false);
  // un-classifiable extension → false
  assert.equal(isCommentOnlyFileChange({ filename: "x.py", patch: patchOf("+# comment") }), false);
  // Documented string-literal ceiling: a changed line INSIDE a multi-line
  // template literal that literally starts with `//` is mis-read as a comment,
  // so the change classifies comment-only even though it edits real string
  // content. Accepted, documented trade-off (the classifier only sees line
  // prefixes; context lines — here the template-literal delimiters — are never
  // classified). This assertion locks the ceiling's actual semantics.
  assert.equal(isCommentOnlyFileChange({ filename: "x.mjs", patch: patchOf(
    " const banner = `",
    "-// generated by v1 — do not edit",
    "+// generated by v2 — do not edit",
    " `;",
  ) }), true);
  // no parseable changed lines (context only) → false (ambiguous → code)
  assert.equal(isCommentOnlyFileChange({ filename: "x.mjs", patch: "@@ -1,1 +1,1 @@\n unchanged context" }), false);
});

// --- helper units ---

test("getLatestSubmittedCopilotReviewHeadSha picks the latest submitted head by timestamp", () => {
  const sha = getLatestSubmittedCopilotReviewHeadSha([
    { author: { login: COPILOT }, state: "COMMENTED", submittedAt: "2026-06-02T08:00:00Z", commit: { oid: "early" } },
    { author: { login: COPILOT }, state: "COMMENTED", submittedAt: "2026-06-02T12:00:00Z", commit: { oid: "late" } },
  ]);
  assert.equal(sha, "late");
});

test("getLatestSubmittedCopilotReviewHeadSha tie-break: a valid timestamp beats a missing one; PENDING/non-Copilot ignored", () => {
  const sha = getLatestSubmittedCopilotReviewHeadSha([
    { author: { login: COPILOT }, state: "COMMENTED", commit: { oid: "no-timestamp" } },
    { author: { login: COPILOT }, state: "COMMENTED", submittedAt: "2026-06-02T09:00:00Z", commit: { oid: "dated" } },
    { author: { login: COPILOT }, state: "PENDING", submittedAt: "2026-06-02T23:00:00Z", commit: { oid: "pending" } },
    { author: { login: "someone-else" }, state: "COMMENTED", submittedAt: "2026-06-02T23:00:00Z", commit: { oid: "human" } },
  ]);
  assert.equal(sha, "dated");
});

test("getLatestSubmittedCopilotReviewHeadSha selects the same review as resolveLatestCopilotReview (raw submittedAt ordering)", () => {
  // Date.parse would pick "offset" (10:00Z); the raw string order picks "zulu",
  // exactly as the carried-convergence and body resolvers do.
  const reviews = [
    { author: { login: COPILOT }, state: "COMMENTED", submittedAt: "2026-06-02T09:00:00Z", commit: { oid: "zulu" } },
    { author: { login: COPILOT }, state: "COMMENTED", submittedAt: "2026-06-02T08:00:00-02:00", commit: { oid: "offset" } },
  ];
  assert.equal(getLatestSubmittedCopilotReviewHeadSha(reviews), resolveLatestCopilotReview({ reviews }).review.commit.oid);
  assert.equal(getLatestSubmittedCopilotReviewHeadSha(reviews), "zulu");
  // A malformed later timestamp: raw string order still wins over Date.parse.
  const malformed = [
    { author: { login: COPILOT }, state: "COMMENTED", submittedAt: "2026-06-02T09:00:00Z", commit: { oid: "valid" } },
    { author: { login: COPILOT }, state: "COMMENTED", submittedAt: "not-a-date", commit: { oid: "malformed" } },
  ];
  assert.equal(getLatestSubmittedCopilotReviewHeadSha(malformed), resolveLatestCopilotReview({ reviews: malformed }).review.commit.oid);
});

test("isTrivialDocumentationOnlyPath classifies prose docs as trivial but a docs/-hosted code/config/test file as non-trivial", () => {
  // Prose under docs/ (any case / surrounding whitespace) stays trivial.
  for (const p of ["docs/guide.md", "docs/notes.rst", "DOCS/Guide.md", " docs/guide.md ", "README.md", "changes.markdown", "a.mdx", "notes.txt", "x.rst", "y.adoc", "", null, undefined]) {
    assert.equal(isTrivialDocumentationOnlyPath(p), true, `${p} should be trivial`);
  }
  // A code/config/test file hosted under docs/ is NOT trivial — it routes through
  // classifyFile, so a post-convergence change there re-opens a Copilot round.
  // The classifier is fed the same normalized value, so case/whitespace variants
  // (docs/x.MJS, " docs/x.mjs") are handled consistently.
  for (const p of ["docs/x.mjs", "docs/fixture.json", "docs/x.test.mjs", "docs/x.MJS", " docs/x.mjs", "packages/core/src/a.mjs", "scripts/loop/x.mjs", "test/a.test.mjs"]) {
    assert.equal(isTrivialDocumentationOnlyPath(p), false, `${p} should be non-trivial`);
  }
});

test("no-rules fallback treats built-in docs basenames as documentation", () => {
  for (const p of ["LICENSE", "LICENSE-MIT", "COPYING", "NOTICE", "AUTHORS"]) {
    assert.equal(isTrivialDocumentationOnlyPath(p), true, p);
  }
  assert.equal(isTrivialDocumentationOnlyPath("Procfile"), false);
});
