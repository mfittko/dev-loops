import assert from "node:assert/strict";
import { test } from "bun:test";

import { fingerprintFinding, renderFindingLine } from "../../scripts/github/_gate-finding-text.mts";
import { renderVerdictDetailsBlock, REVIEW_DETAILS_OPEN } from "../../scripts/github/_verdict-body.mts";
import { assertHumanReviewVocabulary } from "../../scripts/github/_review-writes.mts";
import { FINDING_MARKER_RE, collectFingerprints, collectSuppressedFingerprints, parseFindingMarker } from "../../scripts/github/_finding-markers.mts";
import { parseRenderedJudgeDisposition, renderInlineCommentBody } from "../../scripts/github/_finding-rendering.mts";
import {
  PROBLEM_CAP,
  RECOMMENDATION_CAP,
  cutAtSentence,
  firstSentence,
  lintFillerPhrases,
  MAX_MERGED_MEMBERS,
  mergeSameDefectFindings,
  normalizeFindingSummary,
} from "../../scripts/github/_gate-finding-text.mts";
import { escapeProse } from "../../scripts/github/_gate-finding-text.mts";
import { renderBoundedFindingsCommentBody } from "../../scripts/github/_comment-text.mts";
import { fetchAllReviewThreads } from "../../scripts/github/_review-threads-read.mts";
import { MERGED_THREAD_BODY_MAX, renderStructuredFindings } from "../../scripts/github/upsert-checkpoint-verdict.mts";
import { readFileSync } from "node:fs";
import { buildMeritRationale } from "../../scripts/github/close-gate-findings.mts";
import { useGhBridge } from "../_helpers.mjs";

const HEAD_SHA = "0123456789abcdef0123456789abcdef01234567";

const holistic = {
  severity: "medium",
  angle: "holistic",
  files: ["src/Widget.js"],
  line: 69,
  judgeDisposition: "act",
  summary: "`update()` never scales a widget that renders after the asset pack loads. `applyScale` only runs in `mount()` (`Widget.js:69`).",
  failingCase: "the widget mounts before the pack is ready, renders unscaled, and overflows choice buttons and sort items.",
  recommendation: "Extract the find-node + `applyScale` block into `scaleWidget()`. Call it from `mount()` and from `refresh(() => scaleWidget())` in the ready callback. Assert in `Widget.test.js` that a late-rendered widget gets an inline `font-size`.",
};
const noOp = {
  severity: "medium",
  angle: "no-op",
  files: ["src/Widget.js"],
  line: 69,
  judgeDisposition: "act",
  summary: "`update()` has its `applyScale` call commented out, so a widget that renders after the pack-loaded event is never scaled.",
  failingCase: "choice buttons and sort items overflow or render at the wrong size.",
  recommendation: "Run the scaling step after the late render with `refresh(() => scaleWidget())`.",
};

// The legacy renderer folded the recommendation into one summary paragraph
// and stripped the reviewer's backticks.
const BEFORE_HOLISTIC = "**medium** (`holistic`): The late-load path re-renders through refresh(), but applyScale only runs in mount(). update() has its applyScale call commented out, so a Widget that mounts before the asset pack loads now renders at its unscaled size. The scaling special cases for choice buttons and sort items are skipped, so content can overflow its container on the exact race this change fixes. Recommendation: In the whenReady().then callback, call refresh with a callback that runs the same scaling as mount (extract the find-node + applyScale block into a method and call it from both places). Assert in Widget.test.js that the late-rendered widget gets an inline font-size. — judge: act";
const BEFORE_NOOP = "**medium** (`no-op`): The late-load path calls refresh(), which re-renders but only triggers update(). update() has its applyScale call commented out, so it is a no-op. applyScale runs only in mount(), and there it finds no node when the pack was not ready. Result: a widget that renders after the pack-loaded event is never scaled, so choice buttons and sort items can overflow or render at the wrong size. Recommendation: Run the scaling step after the late render, for example refresh(() => scaleWidget()), where scaleWidget is the existing mount scaling block extracted into a method. Add an assertion to Widget.test.js that scaling runs on the late-load path. — judge: act";

// The two angles describe one defect in different words, so both name the
// violated requirement as their defectKey.
const holisticKeyed = { ...holistic, defectKey: "AC-late-scale" };
const noOpKeyed = { ...noOp, defectKey: "AC-late-scale" };

const AFTER_LINES = [
  "**medium** · holistic, no-op · judge: act",
  "`src/Widget.js:69`",
  "**Problem:** `update()` never scales a widget that renders after the asset pack loads. `applyScale` only runs in `mount()` (`Widget.js:69`).",
  "**Fix:** Extract the find-node + `applyScale` block into `scaleWidget()`. Call it from `mount()` and from `refresh(() => scaleWidget())` in the ready callback. Assert in `Widget.test.js` that a late-rendered widget gets an inline `font-size`.",
  "**Problem (no-op):** `update()` has its `applyScale` call commented out, so a widget that renders after the pack-loaded event is never scaled.",
  "**Fix (no-op):** Run the scaling step after the late render with `refresh(() => scaleWidget())`.",
  "<details><summary>Details</summary>",
  "",
  "**Failing case:** the widget mounts before the pack is ready, renders unscaled, and overflows choice buttons and sort items.",
  "",
  "</details>",
];

test("golden: the two-angle defectKey-merged fixture renders one merged comment with each distinct Problem and Fix, verbatim", () => {
  const legacyHolistic = renderFindingLine({
    severity: "medium",
    angle: "holistic",
    summary: BEFORE_HOLISTIC.slice("**medium** (`holistic`): ".length, -" — judge: act".length),
    judgeDisposition: "act",
  });
  const legacyNoOp = renderFindingLine({
    severity: "medium",
    angle: "no-op",
    summary: BEFORE_NOOP.slice("**medium** (`no-op`): ".length, -" — judge: act".length),
    judgeDisposition: "act",
  });
  assert.equal(legacyHolistic, BEFORE_HOLISTIC);
  assert.equal(legacyNoOp, BEFORE_NOOP);

  const merged = mergeSameDefectFindings([holisticKeyed, noOpKeyed]);
  assert.equal(merged.length, 1);
  const body = renderInlineCommentBody(merged[0], { round: 2 });
  assert.ok(!body.includes("AC-late-scale"), "the defectKey is never rendered");
  // The one new part of the posted text: the judge disposition field behind each marker.
  const marker = (finding) => `<!-- dev-loops:finding ${fingerprintFinding(finding)} severity=medium angle=${finding.angle} round=2 --><!-- dev-loops:judge act -->`;
  assert.equal(body, [marker(holistic), marker(noOp), ...AFTER_LINES].join("\n"));
  // The primary block keeps the single-finding bound; the further member's
  // Problem and Fix lines sit under their own field caps.
  const primaryLength = AFTER_LINES.slice(0, 4).join("\n").length;
  assert.ok(primaryLength < (BEFORE_HOLISTIC.length + BEFORE_NOOP.length) * 0.5, `primary block is ${primaryLength} chars`);
  const afterLength = AFTER_LINES.join("\n").length;
  assert.ok(afterLength < (BEFORE_HOLISTIC.length + BEFORE_NOOP.length) * 0.65, `merged comment is ${afterLength} chars`);
});

test("layout: header, location, one Problem, one Fix, then the failing case under Details", () => {
  const body = renderInlineCommentBody(holistic, { round: 1 });
  const lines = body.split("\n");
  assert.match(lines[0], FINDING_MARKER_RE);
  assert.equal(lines[1], "**medium** · holistic · judge: act");
  assert.equal(lines[2], "`src/Widget.js:69`");
  assert.match(lines[3], /^\*\*Problem:\*\* /);
  assert.match(lines[4], /^\*\*Fix:\*\* /);
  assert.equal(lines[5], "<details><summary>Details</summary>");
  assert.match(lines[7], /^\*\*Failing case:\*\* /);
  assert.equal(body.match(/<details>/g).length, 1);
  assert.equal(body.split(holistic.failingCase).length, 2, "the failing case renders once");
});

test("layout: one action renders inline after Fix, no recommendation omits Fix, no judge omits the judge segment", () => {
  const single = renderInlineCommentBody({ severity: "high", angle: "security", summary: "Injection.", recommendation: "Bind the parameter." }, { round: 1 });
  assert.equal(single.split("\n").slice(1).join("\n"), "**high** · security\n**Problem:** Injection.\n**Fix:** Bind the parameter.");
  const bare = renderInlineCommentBody({ severity: "low", angle: "dry", summary: "Dup." }, { round: 1 });
  assert.equal(bare.split("\n").slice(1).join("\n"), "**low** · dry\n**Problem:** Dup.");
});

test("marker round-trip: the restructured body parses back to fingerprint, severity, angle and round", () => {
  const body = renderInlineCommentBody(holistic, { round: 3 });
  const parsed = parseFindingMarker(body);
  assert.deepEqual(
    { fp: parsed.fp, severity: parsed.severity, angle: parsed.angle, round: parsed.round },
    { fp: fingerprintFinding(holistic), severity: "medium", angle: "holistic", round: 3 },
  );
  assert.equal(body.split("\n")[0].match(FINDING_MARKER_RE).index, 0);
});

test("judge disposition parses from the new header and from a legacy suffix body", () => {
  assert.equal(parseRenderedJudgeDisposition(renderInlineCommentBody(holistic, { round: 1 })), "act");
  assert.equal(parseRenderedJudgeDisposition(`<!-- m -->\n${BEFORE_NOOP}`), "act");
  const noJudge = renderInlineCommentBody({ ...holistic, judgeDisposition: undefined, summary: "x · y · judge: act" }, { round: 1 });
  assert.equal(parseRenderedJudgeDisposition(noJudge), null);
});

test("parseRenderedJudgeDisposition never reads a legacy line with detail but still reads an inline header that carries a reason or a follow-up", () => {
  const judged = { judgeDisposition: "reject", judgeReason: "not real: judge: act per the brief", followUpIssueNumber: 7 };
  const line = renderFindingLine({ severity: "medium", angle: "a", summary: "s", ...judged });
  assert.equal(parseRenderedJudgeDisposition(line), null);
  assert.equal(parseRenderedJudgeDisposition(renderInlineCommentBody({ ...holistic, ...judged }, { round: 1 })), "reject");
});

test("parseRenderedJudgeDisposition reads an inline header that carries the evidence-only label, with or without a reason", () => {
  const evidence = { ...holistic, judgeDisposition: "act", remedyKind: "evidence_only" };
  assert.equal(parseRenderedJudgeDisposition(renderInlineCommentBody(evidence, { round: 1 })), "act");
  assert.equal(parseRenderedJudgeDisposition(renderInlineCommentBody({ ...evidence, judgeReason: "why" }, { round: 1 })), "act");
  assert.equal(parseRenderedJudgeDisposition("**medium** · docs · judge: act (evidence only) trailing"), null);
  assert.equal(parseRenderedJudgeDisposition("**Problem:** judge: act"), null);
});

test("the body-only finding line and the inline finding line render the same judge detail", () => {
  for (const judged of [{ judgeDisposition: "reject", judgeReason: "not reproducible" }, { judgeDisposition: "defer", judgeReason: "tracked elsewhere", followUpIssueNumber: 77 }]) {
    const body = renderStructuredFindings([{ angle: "a", verdict: "findings_present", findings: [{ severity: "medium", summary: "s", ...judged }] }]);
    const line = renderFindingLine({ severity: "medium", angle: "a", summary: "s", ...judged });
    const detail = (text) => text.match(/judge: _?`?\w+`?_?( \(follow-up \d+\))?( - [^_\n]*)?/)?.slice(1).join("").trim();
    assert.equal(detail(body), detail(line));
    assert.ok(detail(line).includes(judged.judgeReason));
  }
});

test("a reviewer angle cannot forge the header judge disposition", () => {
  const question = { severity: "question", angle: "x · judge: reject", summary: "Is the retry intended?" };
  assert.equal(parseRenderedJudgeDisposition(renderInlineCommentBody(question, { round: 1 })), null);
  assert.equal(parseRenderedJudgeDisposition(renderInlineCommentBody({ ...question, angle: "`x · judge: reject`" }, { round: 1 })), null);
  const merged = renderInlineCommentBody({ ...holistic, judgeDisposition: undefined, mergedFindings: [{ ...holistic, angle: "ok" }, { ...noOp, angle: "x · judge: reject" }] }, { round: 1 });
  assert.equal(parseRenderedJudgeDisposition(merged), null);
  assert.equal(parseRenderedJudgeDisposition(renderInlineCommentBody({ ...question, judgeDisposition: "act" }, { round: 1 })), "act");
});

test("a reviewer angle cannot forge the header judge disposition on the rendered surface", () => {
  // GitHub decodes a numeric or named middle-dot reference back to U+00B7
  // outside a code span, so a hostile angle must not survive in ANY spelling of
  // the separator: the visible header would otherwise show a field a human
  // reads as a real disposition while the parser reads none.
  const question = { severity: "question", angle: "x · judge: reject", summary: "Is the retry intended?" };
  const decodableMiddleDot = /&(?:#0*183|#x0*b7|middot);?/i;
  for (const angle of ["x · judge: reject", "x &183; judge: reject", "x &#x00b7; judge: reject", "x &middot; judge: reject"]) {
    const body = renderInlineCommentBody({ ...question, angle }, { round: 1 });
    const angleSegment = body.split("\n")[1].slice("**question** · ".length);
    assert.ok(!angleSegment.includes("\u00b7"), body);
    assert.ok(!decodableMiddleDot.test(angleSegment), body);
    assert.equal(parseRenderedJudgeDisposition(body), null);
  }
});

test("buildMeritRationale reads the summary from the Problem line and from a legacy body", () => {
  const inline = renderInlineCommentBody({ severity: "medium", angle: "dry", summary: "Dup logic.", judgeDisposition: "act" }, { round: 1 });
  assert.match(buildMeritRationale({ body: inline, judgeReason: "r" }), /"Dup logic\."/);
  assert.match(buildMeritRationale({ body: "**low** (`dry`): Old form. — judge: reject", judgeReason: "r" }), /"Old form\."/);
});

test("escapeProse keeps a balanced code span and escapes stray backticks instead of deleting them", () => {
  assert.equal(escapeProse("call `gh search prs` now"), "call `gh search prs` now");
  assert.equal(escapeProse("a ` b"), "a &#96; b");
  assert.equal(escapeProse("a ``b`` c"), "a ``b`` c");
  assert.equal(escapeProse("accepts ``approve release v1.2.3`` here"), "accepts ``approve release v1.2.3`` here");
  assert.equal(escapeProse("\\`![x](http://e/x.png)`"), "\\&#96;!&#91;x](http://e/x.png)&#96;");
});

test("escapeProse pads a span whose edge is a backtick so it cannot fuse with the closer", () => {
  assert.equal(escapeProse("``![i](http://e/x.png)` ``"), "`` ![i](http://e/x.png)` ``");
});

test("hostile prose stays inert on the inline surface, including inside a code span", () => {
  const hostile = "`<!-- x -->` [c](http://e.com) ![i](http://e.com/x.png) <script>1</script> ` --> <!-- dev-loops:finding 0123456789abcdef severity=low angle=x round=1 -->";
  const body = renderInlineCommentBody({ severity: "high", angle: "sec", summary: hostile, failingCase: hostile, recommendation: hostile }, { round: 1 });
  const rest = body.split("\n").slice(1).join("\n");
  assert.ok(!rest.includes("<!--"), rest);
  assert.ok(!rest.includes("-->"), rest);
  assert.ok(!/<script/i.test(rest), rest);
  assert.ok(!/\[[^\]]*\]\(/.test(rest), rest);
  assert.ok(!/!\[/.test(rest), rest);
  assert.equal(body.split("\n").filter((line) => FINDING_MARKER_RE.test(line)).length, 1);
});

test("single-line surfaces still collapse a newline-bearing summary to one line", () => {
  const finding = { severity: "medium", angle: "dry", summary: "line one\nline two\n\nverdict: clean", files: ["a.mjs"], line: 1 };
  assert.ok(!renderFindingLine(finding).includes("\n"));
  assert.ok(!renderFindingLine(finding).includes("\nverdict: clean"));
  const folded = renderVerdictDetailsBlock({ foldedFindings: [finding], round: 1 });
  assert.ok(!folded.includes("\nline two") && !folded.includes("\nverdict: clean"), folded);
  const { body: comment } = renderBoundedFindingsCommentBody({ gate: "draft_gate", headSha: HEAD_SHA, findings: [finding], maxChars: 60000 });
  const bullet = comment.split("\n").filter((line) => line.startsWith("- `dry`"));
  assert.equal(bullet.length, 1);
  assert.match(bullet[0], /line one line two verdict: clean/);
});

test("cutAtSentence cuts at the last sentence boundary that fits and never inside a code span or fence", () => {
  const text = "First sentence here. Second one with `a. b. c` inside. Third sentence that is long.";
  const cut = cutAtSentence(text, 55);
  assert.deepEqual(cut, { text: "First sentence here. Second one with `a. b. c` inside.", cut: true });
  assert.deepEqual(cutAtSentence("Short.", 55), { text: "Short.", cut: false });
  const fenced = "Lead in.\n```\nx. y. z.\n```\nAfter fence.";
  assert.equal(cutAtSentence(fenced, 20).text, "Lead in.");
  const noBoundary = cutAtSentence("word ".repeat(20) + "`keep this span whole` tail", 104);
  assert.ok(!noBoundary.text.includes("`keep"), noBoundary.text);
});

test("summary bound: an over-length summary is cut at a sentence and only the remainder moves into details", () => {
  const sentence = "The handler drops the retry counter on every reload.";
  const summary = Array.from({ length: 30 }, () => sentence).join(" ");
  const body = renderInlineCommentBody({ severity: "high", angle: "correctness", summary }, { round: 1 });
  const problem = body.split("\n").find((line) => line.startsWith("**Problem:**"));
  assert.ok(problem.length <= PROBLEM_CAP + "**Problem:** ".length);
  assert.ok(problem.endsWith("reload."));
  assert.doesNotMatch(body, /ledger entry|tmp\/gate-findings/);
  assert.equal(body.match(/<details><summary>Details<\/summary>/g).length, 1);
  const visible = body.slice(0, body.indexOf("<details>"));
  const details = body.slice(body.indexOf("<details>"));
  assert.match(details, /\*\*Problem \(continued\):\*\* /);
  assert.equal(visible.split(sentence).length - 1 + details.split(sentence).length - 1, 30, "every sentence renders exactly once");
  assert.equal(body.split("\n").at(-1), "</details>");
});

test("merged member bound: a cut in a further member's field lands in the details block", () => {
  const sentence = "The handler drops the retry counter on every reload.";
  const member = { ...noOpKeyed, recommendation: undefined, summary: Array.from({ length: 30 }, () => sentence).join(" ") };
  const merged = mergeSameDefectFindings([holisticKeyed, member]);
  assert.equal(merged.length, 1);
  const lines = renderInlineCommentBody(merged[0], { round: 2 }).split("\n");
  const problem = lines.find((line) => line.startsWith("**Problem (no-op):**"));
  assert.ok(problem.length <= PROBLEM_CAP + "**Problem (no-op):** ".length);
  assert.ok(problem.endsWith("reload."));
  assert.ok(!lines.some((line) => line.startsWith("**Fix (no-op):**")), "a member without a recommendation renders no Fix line");
  const details = lines.slice(lines.indexOf("<details><summary>Details</summary>")).join("\n");
  assert.ok(details.includes("**Problem (no-op) (continued):**"), "the member remainder is labelled in details");
  assert.equal(lines.join("\n").split("The handler drops the retry counter on every reload.").length - 1, 30, "every member sentence renders exactly once");
  assert.doesNotMatch(lines.join("\n"), /ledger entry/);
});

test("caps: the failing case lives wholly under details; a short comment has no details block", () => {
  const long = (n) => Array.from({ length: n }, (_, i) => `Sentence number ${i} is here.`).join(" ");
  assert.ok(RECOMMENDATION_CAP !== PROBLEM_CAP);
  const body = renderInlineCommentBody({ severity: "high", angle: "a", summary: "Short.", failingCase: long(40), recommendation: long(2) }, { round: 1 });
  const details = body.slice(body.indexOf("<details>"));
  assert.ok(!body.slice(0, body.indexOf("<details>")).includes("**Failing case:**"));
  assert.ok(details.includes("**Failing case:** Sentence number 0 is here."));
  assert.match(body, /<details><summary>Details<\/summary>/);
  assert.doesNotMatch(renderInlineCommentBody({ severity: "high", angle: "a", summary: "Short." }, { round: 1 }), /details/);
});

test("recommendation bound is separate from the summary bound", () => {
  const long = (n) => Array.from({ length: n }, (_, i) => `Step ${i} runs the check against the stored value and reports every mismatch it finds.`).join(" ");
  const body = renderInlineCommentBody({ severity: "high", angle: "a", summary: long(60), recommendation: long(60) }, { round: 1 });
  const lines = body.split("\n");
  const problem = lines.find((line) => line.startsWith("**Problem:**")).slice("**Problem:** ".length);
  const fixChars = lines.find((line) => line.startsWith("**Fix:**")).slice("**Fix:** ".length).length;
  assert.ok(problem.length <= PROBLEM_CAP && problem.length > PROBLEM_CAP - 100, `problem ${problem.length}`);
  assert.ok(fixChars <= RECOMMENDATION_CAP && fixChars > PROBLEM_CAP, `fix ${fixChars}`);
});

test("filler lint flags matches and never rewrites", () => {
  const text = "It is worth noting that this PR adds a helper. I think the loop is fine, perhaps.";
  const before = String(text);
  const flagged = lintFillerPhrases(text);
  assert.deepEqual(flagged.map((m) => m.phrase.toLowerCase()), ["it is worth noting", "this pr adds", "i think", "perhaps"]);
  assert.equal(text, before);
  assert.deepEqual(lintFillerPhrases("`update()` skips the reset."), []);
});

test("merge: same file, line and defect merge with every angle; a different defect on the same line does not", () => {
  const merged = mergeSameDefectFindings([holisticKeyed, noOpKeyed]);
  assert.equal(merged.length, 1);
  assert.deepEqual(merged[0].mergedFindings.map((f) => f.angle), ["holistic", "no-op"]);
  const different = { ...noOp, angle: "robustness", summary: "Missing null check: `config` may be undefined when `mount()` runs before init." };
  const kept = mergeSameDefectFindings([holistic, different]);
  assert.equal(kept.length, 2);
  assert.equal(kept[0], holistic);
  assert.equal(mergeSameDefectFindings([holisticKeyed, { ...noOpKeyed, line: 70 }]).length, 2);
  assert.equal(mergeSameDefectFindings([holisticKeyed, { ...noOpKeyed, files: ["src/Other.js"] }]).length, 2);
  assert.equal(mergeSameDefectFindings([holisticKeyed, { ...noOpKeyed, judgeDisposition: "reject" }]).length, 2);
});

test("merge: without a defectKey, only identical normalized summaries merge", () => {
  const a = { ...holistic, summary: "Cache lookup returns stale entries after invalidation." };
  const merged = mergeSameDefectFindings([a, { ...noOp, summary: "cache LOOKUP returns stale-entries, after invalidation" }]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].mergedFindings.length, 2);
  // Both members share one fingerprint; each still keeps its own marker.
  const markers = [...renderInlineCommentBody(merged[0], { round: 1 }).matchAll(new RegExp(FINDING_MARKER_RE.source, "gm"))];
  assert.equal(markers.length, 2);
  assert.deepEqual(markers.map((m) => parseFindingMarker(m[0]).angle), ["holistic", "no-op"]);
  assert.equal(mergeSameDefectFindings([a, { ...noOp, summary: "Cache lookup returns stale entries before invalidation." }]).length, 2);
});

test("merge: two summaryless same-file findings without a line stay separate", () => {
  const { summary: _a, line: _la, ...first } = holistic;
  const { summary: _b, line: _lb, ...second } = noOp;
  assert.equal(mergeSameDefectFindings([first, second]).length, 2);
});

test("merge: four pairs of different defects on one line stay separate", () => {
  const pairs = [
    ["Request handler returns incorrect response status when upstream timeout occurs", "Request handler logs sensitive response headers when upstream timeout occurs"],
    ["Cache lookup returns stale entries after invalidation", "Cache lookup leaks another user's entries after invalidation"],
    ["The retry loop swallows timeout errors during shutdown", "The retry budget ignored: timeout errors logged after shutdown"],
    ["Request handler returns incorrect response status during timeout", "Request handler logs sensitive response headers during timeout"],
  ];
  for (const [first, second] of pairs) {
    assert.equal(mergeSameDefectFindings([{ ...holistic, summary: first }, { ...noOp, summary: second }]).length, 2, `${first} / ${second}`);
  }
});

test("merge: findings with different remedyKind stay separate, so the evidence-only label follows its own member in either order", () => {
  const act = { ...holisticKeyed, judgeDisposition: "act" };
  const evidence = { ...noOpKeyed, judgeDisposition: "act", remedyKind: "evidence_only" };
  for (const pair of [[evidence, act], [act, evidence]]) {
    const out = mergeSameDefectFindings(pair);
    assert.equal(out.length, 2);
    const labelled = out.filter((f) => renderInlineCommentBody(f, { round: 1 }).includes("evidence only"));
    assert.deepEqual(labelled.map((f) => f.remedyKind), ["evidence_only"]);
  }
  assert.equal(mergeSameDefectFindings([evidence, { ...evidence, angle: "holistic" }]).length, 1);
});

test("merge: different defectKeys, or a key on one finding only, block an identical-summary merge", () => {
  assert.equal(mergeSameDefectFindings([{ ...holistic, defectKey: "AC-1" }, { ...noOp, summary: holistic.summary, defectKey: "AC-2" }]).length, 2);
  assert.equal(mergeSameDefectFindings([{ ...holistic, defectKey: "AC-1" }, { ...noOp, summary: holistic.summary }]).length, 2);
  assert.equal(mergeSameDefectFindings([{ ...holistic, defectKey: "AC-1" }, { ...noOp, summary: holistic.summary, defectKey: "AC-1" }]).length, 1);
});

test("merge: a finding with no file never merges; two file-level findings with no line merge", () => {
  const { files: _files, line: _line, ...bare } = holistic;
  assert.equal(mergeSameDefectFindings([bare, { ...bare, angle: "no-op" }]).length, 2);
  const fileLevel = { ...bare, files: ["src/Widget.js"] };
  assert.equal(mergeSameDefectFindings([fileLevel, { ...fileLevel, angle: "no-op" }]).length, 1);
  assert.equal(mergeSameDefectFindings([fileLevel, { ...fileLevel, angle: "no-op", line: 3 }]).length, 2);
});

test("defectKey never changes the fingerprint or the finding marker", () => {
  assert.equal(fingerprintFinding(holisticKeyed), fingerprintFinding(holistic));
  assert.equal(renderInlineCommentBody(holisticKeyed, { round: 1 }), renderInlineCommentBody(holistic, { round: 1 }));
});

test("normalizeFindingSummary is the one normalization fingerprintFinding and isSameDefect share", () => {
  assert.equal(normalizeFindingSummary("  Cache `lookup()` -- STALE!  "), "cache lookup stale");
  const textSrc = readFileSync(new URL("../../scripts/github/_gate-finding-text.mts", import.meta.url), "utf8");
  const fingerprintSrc = textSrc.slice(textSrc.indexOf("export function fingerprintFinding"));
  const sameDefectSrc = textSrc.slice(textSrc.indexOf("export function isSameDefect"), textSrc.indexOf("export const MAX_MERGED_MEMBERS"));
  assert.match(fingerprintSrc, /normalizeFindingSummary\(finding\.summary\)/);
  assert.match(sameDefectSrc, /normalizeFindingSummary\(a\.summary\) === normalizeFindingSummary\(b\.summary\)/);
  assert.doesNotMatch(fingerprintSrc + sameDefectSrc, /toLowerCase/);
});

test("merge: an identical-summary merge renders exactly like its primary alone, plus the extra marker and angle", () => {
  const twin = { ...noOp, summary: holistic.summary };
  const body = renderInlineCommentBody(mergeSameDefectFindings([holistic, twin])[0], { round: 1 });
  assert.doesNotMatch(body, /\*\*(?:Problem|Fix) \(/);
  assert.equal(body.split("\n").filter((line) => line.startsWith("**Problem")).length, 1);
});

test("merge: the merged comment keeps every member fingerprint as a line-start marker", () => {
  const [merged] = mergeSameDefectFindings([{ ...noOpKeyed, severity: "low" }, holisticKeyed]);
  const body = renderInlineCommentBody(merged, { round: 1 });
  const markers = body.split("\n").filter((line) => line.startsWith("<!-- dev-loops:finding"));
  assert.equal(markers.length, 2);
  assert.equal(parseFindingMarker(body).angle, "holistic");
  assert.equal(parseFindingMarker(body).severity, "medium");
  assert.ok(body.includes(fingerprintFinding(holistic)) && body.includes(fingerprintFinding({ ...noOp })));
});

test("merge: a question and a defect on the same line do not merge", () => {
  assert.equal(mergeSameDefectFindings([holisticKeyed, { ...noOpKeyed, severity: "question" }]).length, 2);
});

test("merge: a findings-only `file` location merges, and the primary carries operatorVisible from any member", () => {
  const { files, ...withoutFiles } = noOpKeyed;
  const [merged] = mergeSameDefectFindings([{ ...holisticKeyed, files: undefined, file: files[0] }, { ...withoutFiles, file: files[0], operatorVisible: true }]);
  assert.equal(merged.mergedFindings.length, 2);
  assert.equal(merged.operatorVisible, true);
});

test("cutAtSentence never splits a code span when no whitespace precedes the cap", () => {
  const { text } = cutAtSentence(`x\`${"a".repeat(60)}\``, 20);
  assert.doesNotMatch(text, /`/);
});

test("cutAtSentence does not pair a stray backtick with the next real span", () => {
  assert.equal(cutAtSentence("a ` b. `c. d` e. more text here", 12).text, "a ` b.");
});

test("a cut Fix keeps one visible statement and only the remainder under details", () => {
  const recommendation = Array.from({ length: 12 }, (_, i) => `Step ${i} runs the check against the stored value and reports every mismatch.`).join(" ");
  const body = renderInlineCommentBody({ severity: "high", angle: "a", summary: "Short.", recommendation }, { round: 1 });
  const fix = body.split("\n").find((line) => line.startsWith("**Fix:**"));
  const details = body.slice(body.indexOf("<details>"));
  assert.match(details, /\*\*Fix \(continued\):\*\* Step \d+/);
  assert.ok(fix.includes("Step 0 ") && !details.includes("Step 0 "));
  assert.ok(details.includes("Step 11 ") && !fix.includes("Step 11 "));
  assert.doesNotMatch(body, /ledger entry/);
});

test("an escape-heavy finding stays under the GitHub comment limit", () => {
  const heavy = "[<".repeat(20000);
  const body = renderInlineCommentBody({ severity: "high", angle: "a", summary: heavy, failingCase: heavy, recommendation: heavy }, { round: 1 });
  assert.ok(body.length < 65536, String(body.length));
});

test("details bound never ends inside a code span, so a straddling span cannot expose raw HTML", () => {
  const summary = `${"a".repeat(9000)} \`<img src=https://x/p.png>tail\` end`;
  const body = renderInlineCommentBody({ severity: "high", angle: "a", summary }, { round: 1 });
  const details = body.slice(body.indexOf("<details>"));
  assert.match(details, /\[cut\]/);
  assert.doesNotMatch(details.replace(/`[^`]*`/g, ""), /<img/);
  assert.equal(details.match(/<\/details>/g).length, 1);
});

test("merge: shared stopwords and file identifiers do not merge two different defects", () => {
  const a = { ...holistic, summary: "`refresh()` in `Widget.js` skips `applyScale` when the widget mounts" };
  const b = { ...holistic, summary: "`refresh()` in `Widget.js` leaks the listener when the widget mounts" };
  assert.equal(mergeSameDefectFindings([a, b]).length, 2);
});

test("merge: two defects that share code-span identifiers do not merge", () => {
  const a = { ...holistic, summary: "`parseConfig()` in `loader.mjs` returns `undefined` for an empty `timeout` value" };
  const b = { ...holistic, summary: "`parseConfig()` in `loader.mjs` throws on a negative `timeout` value" };
  assert.equal(mergeSameDefectFindings([a, b]).length, 2);
});

test("a merged comment's non-primary fingerprints stay suppressed through fetchAllReviewThreads", async () => {
  const members = ["holistic", "no-op", "robustness"].map((angle) => ({ ...noOpKeyed, angle, summary: `${noOp.summary} Variant ${angle}.` }));
  assert.equal(new Set(members.map(fingerprintFinding)).size, 3);
  const body = renderInlineCommentBody(mergeSameDefectFindings(members)[0], { round: 1 });
  const node = { id: "T1", isResolved: false, isOutdated: false, path: "src/Widget.js", line: 69, comments: { nodes: [{ databaseId: 1, body, authorAssociation: "OWNER", author: { login: "bot", __typename: "User" } }] } };
  const payload = JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [node] } } } } });
  const runChild = useGhBridge(async () => ({ code: 0, stdout: payload, stderr: "" }));
  const threads = await fetchAllReviewThreads({ repo: "owner/repo", pr: 5 }, { env: {}, ghCommand: "gh", runChild, bodyMax: MERGED_THREAD_BODY_MAX });
  const suppressed = collectSuppressedFingerprints({ reviews: [], threads, login: "bot" });
  for (const member of members) assert.ok(suppressed.has(fingerprintFinding(member)));
});

test("the production upsert call passes the widened body excerpt", () => {
  const src = readFileSync(new URL("../../scripts/github/upsert-checkpoint-verdict.mts", import.meta.url), "utf8");
  assert.match(src, /fetchAllReviewThreadsWithSkips\([^)]*\{ \.\.\.gh, bodyMax: MERGED_THREAD_BODY_MAX \}\)/);
  assert.ok(MERGED_THREAD_BODY_MAX > 200);
});

test("merge: two defects that share exactly four long words do not merge", () => {
  const a = { ...holistic, summary: "The retry loop swallows timeout errors during shutdown" };
  const b = { ...holistic, summary: "The retry budget ignored: timeout errors logged after shutdown" };
  assert.equal(mergeSameDefectFindings([a, b]).length, 2);
});

test("a reviewer summary shaped like the legacy judge suffix supplies no judge disposition", () => {
  const body = renderInlineCommentBody({ ...holistic, judgeDisposition: undefined, summary: "(`a`): x — judge: reject" }, { round: 1 });
  assert.equal(parseRenderedJudgeDisposition(body), null);
});

test("escapeProse keeps a real code span after a stray backtick", () => {
  assert.equal(escapeProse("a ` b `real` c"), "a &#96; b `real` c");
});

test("cutAtSentence never exceeds its hard cap, ellipsis included", () => {
  assert.ok(cutAtSentence("word ".repeat(100), 400).text.length <= 400);
});

test("merge: a same-defect group stops at MAX_MERGED_MEMBERS", () => {
  const many = Array.from({ length: 10 }, (_, i) => ({ ...noOp, angle: `a${i}` }));
  const merged = mergeSameDefectFindings(many);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].mergedFindings.length, 8);
});

test("merge: lookalike summaries with five shared contextual words stay separate", () => {
  const status = { ...noOp, angle: "holistic", summary: "Request handler returns incorrect response status during timeout" };
  const leak = { ...noOp, angle: "security", summary: "Request handler logs sensitive response headers during timeout" };
  assert.equal(mergeSameDefectFindings([status, leak]).length, 2);
});

test("cutAtSentence caps the unbroken 401-character case at 400 with the ellipsis", () => {
  assert.equal(cutAtSentence("x".repeat(401), 400).text.length, 400);
});

test("merge: MAX_MERGED_MEMBERS markers all fit inside the merged thread excerpt", () => {
  const members = Array.from({ length: MAX_MERGED_MEMBERS }, (_, i) => ({ ...noOpKeyed, angle: `angle-${i}`, summary: `${noOp.summary} Variant ${i}.` }));
  const [merged] = mergeSameDefectFindings(members);
  assert.equal(merged.mergedFindings.length, MAX_MERGED_MEMBERS);
  const body = renderInlineCommentBody(merged, { round: 1 });
  const markerLines = body.split("\n").filter((line) => line.startsWith("<!-- dev-loops:finding"));
  assert.equal(markerLines.length, MAX_MERGED_MEMBERS);
  const markerBlockLength = markerLines.join("\n").length;
  assert.ok(markerBlockLength < MERGED_THREAD_BODY_MAX, `markers use ${markerBlockLength} of ${MERGED_THREAD_BODY_MAX}`);
  assert.ok(body.indexOf(markerLines.at(-1)) + markerLines.at(-1).length <= MERGED_THREAD_BODY_MAX);
});

test("a code-like failing case renders in an indented fenced block under details", () => {
  const failingCase = `const q = "SELECT * FROM t WHERE id = " + id;\n${Array.from({ length: 40 }, (_, i) => `run(q${i});`).join("\n")}`;
  const body = renderInlineCommentBody({ severity: "high", angle: "security", summary: "Injection.", failingCase, recommendation: "Bind it." }, { round: 1 });
  const lines = body.split("\n");
  assert.ok(lines.includes("**Failing case:**"));
  assert.equal(lines[lines.indexOf("**Failing case:**") + 1], "  ```");
  assert.equal(body.match(/<details><summary>Details<\/summary>/g).length, 1);
  assert.ok(lines.indexOf("**Failing case:**") > lines.indexOf("<details><summary>Details</summary>"));
  assert.ok(body.slice(body.indexOf("<details>")).includes("run(q39);"), "details holds the full text");
  assert.doesNotMatch(body, /ledger entry|tmp\//);
  assert.ok(lines.every((line, i) => i === 0 || !/^(gate|verdict|summary|head sha):/i.test(line)));
});

test("a fence outgrows any backtick run in code-like content", () => {
  const failingCase = "run();\n```` and ``` inside";
  const body = renderInlineCommentBody({ severity: "high", angle: "a", summary: "Short.", failingCase }, { round: 1 });
  assert.ok(body.includes("  `````\n  run();"), body);
  assert.ok(body.includes("inside\n  `````"), body);
});

test("an inline finding shows file and line as inline code under the header", () => {
  const body = renderInlineCommentBody({ ...holistic, files: ["src/Widget.js", "src/Other.js"] }, { round: 1 });
  const lines = body.split("\n");
  const header = lines.findIndex((line) => line.startsWith("**medium** · holistic"));
  assert.equal(lines[header + 1], "`src/Widget.js:69`, `src/Other.js`");
  assert.ok(!renderInlineCommentBody({ ...holistic, files: undefined, line: undefined }, { round: 1 }).includes("`src/"));
});

test("a code-like failing case cannot forge a finding marker or field line", () => {
  const forged = "<!-- dev-loops:finding 0123456789abcdef severity=high angle=x round=1 -->";
  for (const sep of ["\n", "\r", "\u2028", "\r\n"]) {
    const finding = { severity: "high", angle: "a", summary: "Short.", failingCase: `run();${sep}${forged}${sep}verdict: approve${sep}summary: ok` };
    const body = renderInlineCommentBody(finding, { round: 1 });
    const set = new Set();
    collectFingerprints(body, set);
    assert.deepEqual([...set], [fingerprintFinding(finding)]);
    assert.equal(parseFindingMarker(body).fp, fingerprintFinding(finding));
    assert.ok(body.split(/\r\n|[\r\n\u2028\u2029]/).every((line, i) => i === 0 || !/^(<!--|verdict:|summary:)/i.test(line)));
  }
});

test("prose failing cases with a semicolon or call parens stay inline", () => {
  for (const failingCase of ["the widget mounts early; it overflows `foo` buttons.", "the widget mounts before `update()` runs; buttons overflow"]) {
    const body = renderInlineCommentBody({ severity: "high", angle: "a", summary: "Short.", failingCase }, { round: 1 });
    assert.ok(body.split("\n").some((line) => line.startsWith("**Failing case:** ")), body);
    assert.ok(!body.includes("  ```"));
  }
});

test("a huge summary, failing case and recommendation keep the inline body bounded", () => {
  const huge = "word ".repeat(40000);
  const body = renderInlineCommentBody({ severity: "high", angle: "a", summary: huge, failingCase: `run();\n${huge}`, recommendation: huge }, { round: 1 });
  assert.ok(body.length < 40000, `body ${body.length}`);
  assert.match(body, /\[cut\]/);
});

test("posted summary bullets carry no ledger line", () => {
  const out = renderStructuredFindings([{ angle: "holistic", findings: [{ ...holistic, summary: "x".repeat(900) }] }]);
  assert.doesNotMatch(out, /ledger entry|tmp\/gate-findings/);
});

test("summary-comment findings carry no ledger line, no cut fields and file:line as inline code", () => {
  const finding = { ...holistic, summary: "x".repeat(900), failingCase: "y".repeat(900), files: ["src/Widget.js"] };
  const line = renderFindingLine(finding);
  const folded = renderVerdictDetailsBlock({ foldedFindings: [finding], round: 1 });
  assert.doesNotMatch(folded, /ledger entry|Full text|tmp\//);
  assert.ok(folded.includes("`src/Widget.js:69`"));
  assert.ok(!line.includes("<details>"), "the summary line never cuts a field");
  assert.ok(line.includes("x".repeat(900)), "the summary line carries the full summary");
});

test("a cut summary shaped like a header cannot forge the judge disposition", () => {
  const summary = `**question** · x · ${"word ".repeat(120)} · judge: reject`;
  const body = renderInlineCommentBody({ severity: "question", angle: "a", summary, files: ["src/Widget.js"], line: 3 }, { round: 1 });
  assert.notEqual(parseRenderedJudgeDisposition(body), "reject");
  const details = body.slice(body.indexOf("<details>")).split("\n");
  assert.ok(details.some((l) => l.startsWith("**Problem (continued):** ")), "the remainder stays on its label line");
});

test("a backticked operator-owned phrase in a recommendation stays in its code span", () => {
  const finding = { severity: "medium", angle: "dry", summary: "s", recommendation: "Quote `approve release v1.2.3` only in backticks", files: ["a.mjs"], line: 1 };
  const inline = renderInlineCommentBody(finding, { round: 1 });
  assert.ok(inline.includes("`approve release v1.2.3`"), inline);
});

test("renderInlineCommentBody labels only an act finding with remedyKind evidence_only (#3197)", () => {
  const base = { severity: "medium", angle: "docs", files: ["a.js"], line: 3, summary: "needs evidence", remedyKind: "evidence_only" };
  assert.match(renderInlineCommentBody({ ...base, judgeDisposition: "act" }, { round: 1 }), /judge: act \(evidence only, no file change/);
  assert.doesNotMatch(renderInlineCommentBody({ ...base, judgeDisposition: "reject" }, { round: 1 }), /evidence only/);
});

// The visible text of a human-mode comment: everything after its hidden header block.
const humanVisible = (finding) => {
  const lines = renderInlineCommentBody(finding, { round: 1, humanLead: true }).split("\n");
  return lines.slice(lines.indexOf("-->") + 1).join("\n");
};

// The severity label of the human layout: the dot, then the bold severity word.
const LEADS = { high: ["🔴", "High (blocking):"], medium: ["🟠", "Medium:"], low: ["🟡", "Low:"], nit: ["⚪", "Nit:"], question: ["🔵", "Question:"] };
const humanLabel = (severity) => `${LEADS[severity][0]} **${LEADS[severity][1]}**`;

// The inline-layout row: one lead label with its dot, no other emoji, no collapsed block, no other bold label, and the failing case (when given) visible between the lead label and the suggested fix.
const assertInlineLayoutRow = (visible, severity, failingFragment, label) => {
  const [emoji, word] = LEADS[severity];
  assert.deepEqual(visible.match(/\*\*[^*\n]+\*\*/g), [`**${word}**`, "**Suggested fix:**"], label);
  assert.doesNotMatch(visible.slice(emoji.length), /<details>|🔴|🟠|🟡|🔵|⚪|src\/Widget\.js:69|\[cut\]|continued/u, label);
  const [lo, hi] = [visible.indexOf(`**${word}**`), visible.indexOf("**Suggested fix:**")];
  assert.ok(visible.startsWith(`${emoji} `) && lo === emoji.length + 1 && lo < hi, label);
  if (failingFragment) assert.ok(visible.indexOf(failingFragment) > lo && visible.indexOf(failingFragment) < hi, `${label}: ${failingFragment}`);
};

test("the human layout renders the operator's example as its two paragraphs", () => {
  const finding = {
    severity: "high",
    angle: "holistic",
    files: ["video_stage.js"],
    line: 108,
    summary: "`video_stage.js:108-112` adds a new `ended` listener inside every `play` handler, the same workaround this PR removes from `sofabuddy_video_helpers.js`.",
    failingCase: "After two plays, `handleVideoEnded` fires twice on one end.",
    recommendation: "register the listener once in `video_stage.js:108-118` with `this.player().on('ended', () => this.handleVideoEnded())`, as the PR already does in `sofabuddy_video_helpers.js`.",
  };
  assert.equal(humanVisible(finding), [
    "🔴 **High (blocking):** `video_stage.js:108-112` adds a new `ended` listener inside every `play` handler, the same workaround this PR removes from `sofabuddy_video_helpers.js`. After two plays, `handleVideoEnded` fires twice on one end.",
    "",
    "**Suggested fix:** register the listener once in `video_stage.js:108-118` with `this.player().on('ended', () => this.handleVideoEnded())`, as the PR already does in `sofabuddy_video_helpers.js`.",
  ].join("\n"));
});

test("the human layout opens with the exact severity label, and a medium finding is never labeled a suggestion", () => {
  for (const severity of Object.keys(LEADS)) {
    const visible = humanVisible({ ...holistic, severity, summary: "Short problem." });
    assert.ok(visible.split("\n")[0].startsWith(`${humanLabel(severity)} Short problem.`), severity);
    assert.doesNotMatch(visible, /suggestion:/i, severity);
  }
  assert.ok(humanVisible({ ...holistic, severity: "medium", summary: "Short." }).startsWith("🟠 **Medium:** "));
});

test("the human layout has one lead label per severity, one dot, no file line and no collapsed content", () => {
  const cases = [
    { summary: "Short problem." },
    { summary: `${"A long problem sentence. ".repeat(30)}tail` },
    { summary: "Short problem.", failingCase: "line one\nline two {x}" },
  ];
  for (const severity of Object.keys(LEADS)) {
    for (const extra of cases) {
      const visible = humanVisible({ ...holistic, severity, ...extra });
      assertInlineLayoutRow(visible, severity, extra.failingCase?.split("\n")[0], severity);
    }
  }
  const cut = humanVisible({ ...holistic, summary: `${"A long problem sentence. ".repeat(30)}tail` });
  assert.ok(!cut.includes("tail"), "the text cut at its cap is not rendered");
});

test("the human layout shows the failing case in paragraph 1, or as a visible fenced block when it is code-like", () => {
  const prose = humanVisible({ ...holistic, summary: "Problem one.", failingCase: "the widget overflows" }).split("\n");
  assert.equal(prose[0], "🟠 **Medium:** Problem one. the widget overflows.");
  assert.equal(prose[1], "");
  const code = humanVisible({ ...holistic, summary: "Problem one.", failingCase: "run:\n$ yarn test" }).split("\n");
  assert.deepEqual(code.slice(0, 6), ["🟠 **Medium:** Problem one.", "", "  ```", "  run:", "  $ yarn test", "  ```"]);
  assert.equal(code[6], "");
  assert.match(code[7], /^\*\*Suggested fix:\*\*/);
});

test("the human layout keeps a one-line failing case with braces or a shell prompt in paragraph 1", () => {
  for (const failingCase of ["the call `run({ id })` returns early", "$ yarn test fails"]) {
    const lines = humanVisible({ ...holistic, summary: "Problem one.", failingCase }).split("\n");
    assertInlineLayoutRow(lines.join("\n"), "medium", failingCase.split(" ")[1], failingCase);
    assert.ok(lines[0].startsWith("🟠 **Medium:** Problem one. "), lines[0]);
    assert.ok(lines[0].includes(failingCase.split(" ")[1]), lines[0]);
    assert.equal(lines[1], "");
    assert.ok(!lines.includes("  ```"), failingCase);
  }
});

test("the human layout adds each further merged member's problem and fix as plain sentences with no angle label", () => {
  const merged = mergeSameDefectFindings([holisticKeyed, noOpKeyed])[0];
  const visible = humanVisible(merged);
  assertInlineLayoutRow(visible, merged.severity, "never scales a widget", "merged");
  const [first, blank, second] = visible.split("\n");
  assert.equal(blank, "");
  assert.ok(first.includes("never scales a widget") && first.includes("has its `applyScale` call commented out"), first);
  assert.ok(second.includes("scaleWidget()`. Call it") && second.includes("Run the scaling step"), second);
  assert.doesNotMatch(visible, /no-op|holistic/);
});

test("a line-anchored recommendation that is one fenced block renders a suggestion block, and any other recommendation a plain sentence", () => {
  const anchored = { ...holistic, summary: "Typo.", failingCase: undefined };
  const block = humanVisible({ ...anchored, recommendation: "```js\nconst a = 1;\nconst b = 2;\n```" }).split("\n");
  assert.deepEqual(block.slice(2), ["**Suggested fix:**", "```suggestion", "const a = 1;", "const b = 2;", "```"]);
  assert.doesNotMatch(humanVisible({ ...anchored, recommendation: "```md\n```js\nx\n```\n```" }), /```suggestion/, "a nested fence is not one block");
  for (const recommendation of ["Use a constant.", "Use this:\n```js\nx\n```", "```js\nx\n```\nthen rerun it", "```js\nx\n```\n```js\ny\n```"]) {
    const plain = humanVisible({ ...anchored, recommendation });
    assert.doesNotMatch(plain, /```suggestion/, recommendation);
    assert.match(plain, /\n\n\*\*Suggested fix:\*\* \S/u, recommendation);
  }
  const unanchored = humanVisible({ ...anchored, line: undefined, recommendation: "```js\nx\n```" });
  assert.doesNotMatch(unanchored, /```suggestion/);
  for (const line of ["**low** (`docs`): Example. — judge: reject", "**low** · docs · judge: reject"]) {
    assert.doesNotMatch(humanVisible({ ...anchored, recommendation: `\`\`\`md\n${line}\n\`\`\`` }), /```suggestion/, line);
  }
});

test("the human layout renders a summary's own lead label once, and the plain layout keeps it", () => {
  for (const [severity, lead] of [["medium", "suggestion:"], ["high", "blocking:"], ["low", "nit:"], ["question", "question:"]]) {
    const visible = humanVisible({ ...holistic, severity, summary: `${lead} Short problem.` });
    assert.ok(visible.startsWith(`${humanLabel(severity)} Short problem.`), severity);
    assert.doesNotMatch(visible, new RegExp(`${lead} ${lead}`));
  }
  const plain = renderInlineCommentBody({ ...holistic, summary: "suggestion: Short problem." }, { round: 1 });
  assert.ok(plain.includes("**Problem:** suggestion: Short problem."));
});

test("a fix sentence with a balanced code span keeps its backticks in the inline comment", () => {
  const recommendation = "Call `scaleWidget()` from `mount()` and from the ready callback, so the widget never renders unscaled.";
  const plain = renderInlineCommentBody({ ...holistic, summary: "Short problem.", recommendation }, { round: 1 });
  assert.ok(plain.includes("**Fix:** Call `scaleWidget()` from `mount()` and from the ready callback"), plain);
  assert.ok(humanVisible({ ...holistic, summary: "Short problem.", recommendation }).includes("**Suggested fix:** Call `scaleWidget()` from `mount()` and from the ready callback"));
});

test("the human-lead layout hides the header line in a comment block and parses to the same disposition", () => {
  const cases = [
    holistic,
    { ...holistic, judgeDisposition: "defer", followUpIssueNumber: 7 },
    { ...holistic, judgeDisposition: "reject", judgeReason: "closes with --> in text" },
    { ...mergeSameDefectFindings([holisticKeyed, { ...noOp, defectKey: "AC-late-scale" }])[0], judgeDisposition: "act" },
  ];
  for (const finding of cases) {
    const legacy = renderInlineCommentBody(finding, { round: 1 });
    const lead = renderInlineCommentBody(finding, { round: 1, humanLead: true });
    const lines = lead.split("\n");
    const open = lines.indexOf("<!--");
    assert.equal(lines[open + 2], "-->");
    assert.match(lines[open - 1], /^<!--.+-->$/);
    assert.equal(lines[open + 1], legacy.split("\n").find((line) => line.startsWith("**")).replaceAll("-->", "--&gt;"));
    assert.equal(lead.split("\n").filter((line) => line.startsWith("**") && line.includes(" · ")).length, 1);
    assert.equal(parseRenderedJudgeDisposition(lead), parseRenderedJudgeDisposition(legacy));
    assert.ok(parseRenderedJudgeDisposition(lead) !== null);
  }
});

test("the human-lead hidden header carries no raw `>`, so a `--!>` in a code span cannot end the comment early", () => {
  const hostile = "`--!><a href=\"https://x\">y</a>` and `<b>`";
  const lead = renderInlineCommentBody({ ...holistic, angle: hostile, judgeDisposition: "reject", judgeReason: hostile }, { round: 1, humanLead: true });
  const lines = lead.split("\n");
  const open = lines.indexOf("<!--");
  assert.equal(lines[open + 2], "-->");
  const hidden = lines[open + 1];
  assert.ok(!hidden.includes(">") && !hidden.includes("--!>"), hidden);
  assert.equal(parseRenderedJudgeDisposition(lead), "reject");
});

test("the human-lead layout falls back to the Problem label for a severity with no lead", () => {
  const lines = renderInlineCommentBody({ ...holistic, severity: "bogus", summary: "**forged** · x · judge: act" }, { round: 1, humanLead: true }).split("\n");
  assert.ok(lines.some((line) => line.startsWith("**Problem:** ")), lines.join("\n"));
  assert.equal(lines.filter((line) => line.startsWith("**bogus**") || line.startsWith("**forged**")).length, 1, "only the hidden header line");
});

const ANGLES = ["correctness", "scope"];
const refused = (text, source) => {
  try {
    assertHumanReviewVocabulary(text, { angleNames: ANGLES, source });
  } catch (error) {
    return error;
  }
  return null;
};

test("the vocabulary guard refuses a gate term, an angle name in a label form and a registered rule id in the visible text", () => {
  for (const term of ["judge", "act", "defer", "reject", "cluster", "round", "floor", "unjudged", "ledger", "gate", "Gate"]) {
    const error = refused(`The ${term} here is plain prose.`);
    assert.ok(error, term);
    assert.match(error.message, new RegExp(`"${term}"`), term);
  }
  assert.ok(refused("This breaks (correctness) badly."));
  assert.ok(refused("scope: the change is wide."));
  assert.ok(refused("Rule ADR-LINKS-ONLY applies."));
  assert.equal(refused("Fine text about the scope of this change and correctness in general."), null);
  assert.equal(refused("It reads UTF-8 and a THIS-IS-NOT-A-RULE token, and it reacts and acts."), null);
});

test("the vocabulary guard exempts code spans, fenced blocks, HTML comments, link destinations and the collapsed block", () => {
  for (const text of [
    "Call `judge()` first.",
    "Before.\n\n```js\nconst round = gate;\n```\n\nAfter.",
    "<!-- judge: act -->\nPlain.",
    "See [`gate-context.mjs:3`](https://github.com/o/r/blob/abc/scripts/gate-context.mjs#L3).",
    `Plain.\n\n${REVIEW_DETAILS_OPEN}judge: act (ADR-LINKS-ONLY, correctness)\n\n</details>`,
  ]) assert.equal(refused(text), null, text);
});

test("the vocabulary guard strips fences like CommonMark and keeps a bypass visible", () => {
  assert.ok(refused("```\nx\n````\njudge round\n```\ny\n```"), "a longer close ends the block, so the text after it is visible");
  assert.ok(refused("```js\nfine\n``` judge\n"), "U+2028 does not split a line");
  assert.ok(refused("[x](judge) and foo](judge)"), "a destination with no link text stays visible");
  assert.equal(refused("```\ncode with judge\n````\nPlain."), null, "a longer close still hides the block");
  assert.equal(refused("See [x](https://a/judge)."), null);
});

test("the vocabulary guard strips code spans by equal backtick runs and names the draft recovery", () => {
  assert.ok(refused("``a`b`` judge `c`"), "unequal runs do not hide the prose between spans");
  assert.ok(refused("`a` judge `b`"));
  for (const text of ["`judge`", "``a`b``", "```npm test``` passes", "the scope of this change"]) assert.equal(refused(text), null, text);
  assert.match(refused("The judge said.", "draft").recovery, /--submit discard --interactive-confirm.*--confirmed-preview.*--submit pending/);
});

test("firstSentence skips abbreviations and code spans", () => {
  assert.equal(firstSentence("Prefer a guard, e.g. an early return. More."), "Prefer a guard, e.g. an early return.");
  assert.equal(firstSentence("Call `x. y` first. More."), "Call `x. y` first.");
  assert.equal(firstSentence("No end"), "No end");
});

test("a vocabulary refusal quotes the matched line, not the first line holding the substring", () => {
  const error = refused("The word act appears in react.\nThe round is done.");
  assert.match(error.message, /"act" in "The word act appears in react\."/);
  assert.match(refused("Reacts here.\nWe act now.").message, /"act" in "We act now\."/);
});

test("a suggestion block is skipped when it would change the code or read as a header or is empty, and merged member fixes precede it", () => {
  const anchored = { ...holistic, summary: "Typo.", failingCase: undefined };
  const plain = (recommendation) => humanVisible({ ...anchored, recommendation });
  assert.match(plain("````js\nconst a = 1;\n`````"), /```suggestion/, "a longer close ends the block");
  assert.doesNotMatch(plain("```js\n```"), /```suggestion/, "empty content");
  assert.doesNotMatch(plain("```js\n   \n```"), /```suggestion/, "blank content");
  assert.doesNotMatch(plain("```js\nx = \"<!-- y -->\";\n```"), /```suggestion/, "comment delimiters would be encoded");
  assert.doesNotMatch(plain("```md\n**high** · a · judge: act\n```"), /```suggestion/, "a column-0 judge header line");
  assert.match(plain("```md\n**high** · a · judge: act\n```"), /\n\n\*\*Suggested fix:\*\* \S/u);
  const oversized = plain(`\`\`\`js\n${"x".repeat(9000)}\n\`\`\``);
  assert.doesNotMatch(oversized, /```suggestion/, "an oversized block");
  assert.doesNotMatch(oversized, /Suggested fix/u, "no empty Suggested fix paragraph");
  assert.doesNotMatch(oversized, /…/u, "no bare ellipsis");
  const merged = { ...anchored, recommendation: "```js\nx\n```", mergedFindings: [{ ...anchored, summary: "Other.", recommendation: "Also fix y." }] };
  const visible = humanVisible(merged);
  assert.match(visible, /\*\*Suggested fix:\*\* Also fix y\.\n```suggestion\nx\n```/u, "member sentence, then the primary block");
  const bigCode = Array.from({ length: 30 }, (_, i) => `const value${i} = ${i} + 1000;`).join("\n");
  assert.ok(bigCode.length > 500);
  const big = humanVisible({ ...merged, recommendation: `\`\`\`js\n${bigCode}\n\`\`\`` });
  assert.match(big, /\*\*Suggested fix:\*\* Also fix y\./u);
  assert.ok(big.includes(`\`\`\`suggestion\n${bigCode}\n\`\`\``), "the primary block renders in full");
  const ellipsisOnly = humanVisible({ ...anchored, recommendation: undefined, mergedFindings: [{ ...anchored, summary: "Other.", recommendation: `\`\`\`js\n${"x".repeat(9000)}\n\`\`\`` }] });
  assert.doesNotMatch(ellipsisOnly, /Suggested fix/u, "an ellipsis-only member fix renders no paragraph");
});

test("a vocabulary refusal names the term and a recovery for the opener or the finding", () => {
  const opener = refused("The round is done.", "opener");
  assert.equal(opener.recovery, "edit the opener file to reword or remove the term");
  assert.match(opener.message, /Recovery: edit the opener file/);
  const finding = refused("The round is done.");
  assert.equal(finding.recovery, "change the finding text with scripts/github/write-gate-findings-log.mjs --gate review --amend-text <file> (see --help; when no preview exists, a call with an unknown fingerprint lists every finding with its fingerprint and writes nothing) and rerun --submit pending");
  assert.match(finding.message, /"round" in "The round is done\."/);
  assert.equal(refused("The round is done.", "draft").recovery, "run --submit discard --interactive-confirm to drop the pending draft (then the same call with --confirmed-preview and the returned preview sha256), rerun --submit pending and then rerun the opener");
});

const judged = { ...holistic, clusterId: 0, judgeDetail: "The scale step never runs for a widget that renders late.", judgeFix: "Call the scale step from the ready callback." };
const judgedVisible = (finding, judgeWording) => {
  const lines = renderInlineCommentBody(finding, { round: 1, humanLead: true, judgeWording }).split("\n");
  return lines.slice(lines.indexOf("-->") + 1).join("\n");
};

test("the judge's wording replaces the reviewer's problem and fix only when the poster asks for it, and keeps the failing case", () => {
  const withJudge = judgedVisible(judged, true);
  assert.ok(withJudge.includes(judged.judgeDetail) && withJudge.includes(judged.judgeFix), withJudge);
  assert.ok(withJudge.includes("overflows choice buttons"), "the failing case stays the reviewer's");
  assert.doesNotMatch(withJudge, /never scales a widget|Extract the find-node/);
  const reviewer = judgedVisible(judged, false);
  assert.ok(reviewer.includes("never scales a widget") && reviewer.includes("Extract the find-node"), "two comments of one cluster keep the reviewer's text");
  assert.doesNotMatch(reviewer, /never runs for a widget/);
  const unjudged = judgedVisible({ ...holistic, judgeDisposition: undefined }, true);
  assert.ok(unjudged.includes("never scales a widget"), "a finding with no judge text keeps the reviewer's text");
});

test("the judge's wording renders its problem once for a merged comment and keeps a suggestion block", () => {
  const merged = judgedVisible({ ...judged, mergedFindings: [{ ...noOp, clusterId: 0 }] }, true);
  assert.doesNotMatch(merged, /commented out/, "no sentence per further member");
  const block = judgedVisible({ ...judged, recommendation: "```js\nconst a = 1;\n```" }, true).split("\n");
  assert.ok(block[0].includes(judged.judgeDetail) && block[0].includes("overflows choice buttons"), block[0]);
  assert.deepEqual(block.slice(2), ["**Suggested fix:**", "```suggestion", "const a = 1;", "```"]);
});

test("the vocabulary guard still refuses a listed word that comes from the judge's wording", () => {
  const rendered = renderInlineCommentBody({ ...judged, judgeDetail: "The round count is wrong." }, { round: 1, humanLead: true, judgeWording: true });
  const error = refused(rendered);
  assert.match(error.message, /"round"/);
  assert.match(error.recovery, /--amend-text/);
  assert.doesNotMatch(error.recovery, /judge verdict/);
});

test("renderFindingLine labels an act finding with remedyKind evidence_only (#3197)", () => {
  const base = { severity: "medium", angle: "docs", summary: "needs evidence", remedyKind: "evidence_only" };
  assert.match(renderFindingLine({ ...base, judgeDisposition: "act" }), /evidence only, no file change/);
  assert.doesNotMatch(renderFindingLine({ ...base, judgeDisposition: "defer" }), /evidence only/);
});
