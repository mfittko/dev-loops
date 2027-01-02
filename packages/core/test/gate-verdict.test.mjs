import assert from "node:assert/strict";
import { test } from "bun:test";
import { composeRoundVerdict, mergeRoundFindings } from "../src/loop/gate-verdict.mts";

const raw = Object.freeze({ summary: "missing guard", severity: "medium" });
const act = { ...raw, judgeDisposition: "act" };
const reject = { ...raw, judgeDisposition: "reject" };
const fingerprint = (f) => f.summary;

test("post-only closures filter acts without erasing the last judged finding", () => {
  assert.deepEqual(composeRoundVerdict("findings_present", [act], []), { verdict: "clean", basis: "judged" });
  assert.deepEqual(composeRoundVerdict("findings_present", [], []), { verdict: "findings_present", basis: "severity" });
  assert.deepEqual(composeRoundVerdict("clean", [act, raw]), { verdict: "findings_present", basis: "judged" });
  assert.deepEqual(composeRoundVerdict("findings_present", [act, raw], []), { verdict: "findings_present", basis: "severity" });
});

test("the merged round reuses the enriched ledger objects, keeping uncovered rows and dropping only unjudged JSON duplicates", () => {
  const uncovered = { ...raw, summary: "other" };
  const enriched = { ...act, judgeRationale: "why", followUpIssueNumber: 7, remedyKind: "pr_body" };
  const merged = mergeRoundFindings([raw, uncovered, reject], [raw, reject, enriched], fingerprint);
  assert.deepEqual(merged.unjudged, [uncovered]);
  assert.deepEqual(merged.ledgerFindings, [enriched, uncovered, reject]);
  assert.deepEqual(merged.roundFindings, [...merged.ledgerFindings, enriched, reject]);
  assert.equal(merged.roundFindings[0], merged.ledgerFindings[0]);
  assert.equal(merged.actItems[0], enriched);
});

test("same-fingerprint matches keep open work visible and conflicting decisions ambiguous in either order", () => {
  const evidence = { ...act, remedyKind: "evidence_only" };
  const defer = { ...raw, judgeDisposition: "defer", followUpIssueNumber: 7 };
  for (const [matches, expected, acts] of [
    [[act, evidence], [act], [act]],
    [[reject, defer], [reject, defer], []],
    [[reject, defer, act], [act], [act]],
  ]) {
    for (const json of [matches, matches.toReversed()]) {
      const merged = mergeRoundFindings([raw], json, fingerprint);
      assert.deepEqual(merged.ledgerFindings, expected);
      assert.deepEqual(merged.actItems, acts);
      for (const [i, row] of merged.ledgerFindings.entries()) assert.equal(merged.roundFindings[i], row);
    }
  }
});
