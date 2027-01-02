// The answer of each marker reader for an old, a new, a malformed and a contradicting marker.
import assert from "node:assert/strict";
import { test } from "bun:test";

import { isGateMachineArtifactBody } from "@dev-loops/core/github/gate-verdict-comment";
import { commentDeferredFindings } from "../../scripts/github/_review-writes.mts";
import {
  countUnresolvedGateAuthoredThreads,
  crossCheckRoundFromReviewBodies,
  declineClosedFingerprints,
} from "../../scripts/github/_round-ledger.mts";
import {
  buildDeferredFindingsComment,
  collectFingerprints,
  fixedActThreadMembers,
  isDeferralCommentFromPr,
  isDeferredGateThread,
  parseFindingMarker,
  readReviewLedgerLine,
  resolvedGateThreadsOf,
  unreadableFindingMarkers,
} from "../../scripts/github/_finding-markers.mts";
import { parseGateReviewHeadAndGate } from "../../scripts/github/_minimize-superseded-verdicts.mts";
import { trustCommentFixtures, useGhBridge } from "../_helpers.mjs";

const A = "aaaaaaaaaaaaaaaa";
const B = "bbbbbbbbbbbbbbbb";
const finding = (fp, rest) => `<!-- dev-loops:finding ${fp} ${rest} -->`;

// parse: parseFindingMarker. collect: collectFingerprints (dedupe and coverage).
// members: fixedActThreadMembers, which its callers reach only when parse answers.
// open: the unresolved gate thread count. An unreadable marker never counts as closed or deferred.
test.each([
  ["old", finding(A, "severity=high angle=dry round=1"), { judge: undefined, unreadable: [], open: 1, deferred: true }],
  ["new: judge field", `${finding(A, "severity=high angle=dry round=1")}<!-- dev-loops:judge act -->`, { judge: "act", unreadable: [], open: 1, deferred: true }],
  ["judge defer", `${finding(A, "severity=high angle=dry round=1")}<!-- dev-loops:judge defer -->`, { judge: "defer", unreadable: [], open: 1, deferred: true }],
  ["judge reject", `${finding(A, "severity=high angle=dry round=1")}<!-- dev-loops:judge reject -->`, { judge: "reject", unreadable: [], open: 1, deferred: true }],
  ["malformed: unknown judge word", `${finding(A, "severity=high angle=dry round=1")}<!-- dev-loops:judge rejct -->`, { judge: undefined, unreadable: [A], open: 1, deferred: false }],
  ["malformed: empty judge comment", `${finding(A, "severity=high angle=dry round=1")}<!-- dev-loops:judge -->`, { judge: undefined, unreadable: [A], open: 1, deferred: false }],
  ["malformed: no round", finding(A, "severity=high angle=dry"), { judge: undefined, unreadable: [A], open: 1, deferred: false }],
  ["malformed beside a good one", `${finding(A, "severity=high angle=dry round=1")}\n${finding(B, "severity=high angle=dry")}`,
    { judge: undefined, unreadable: [B], open: 1, deferred: false }],
])("finding marker state, %s", (_row, body, expected) => {
  assert.deepEqual({
    judge: parseFindingMarker(body)?.judge,
    unreadable: unreadableFindingMarkers(body).map((m) => m.fp),
    open: countUnresolvedGateAuthoredThreads([{ author: "gate", body, isResolved: false }], "gate"),
    deferred: isDeferredGateThread(body, new Set([A, B])),
  }, expected);
});

test("a fingerprint of an unreadable marker is never decline-closed", () => {
  const body = `${finding(A, "severity=high angle=dry round=1")}\n${finding(B, "severity=high angle=dry")}`;
  const node = { isResolved: true, comments: { nodes: [
    { author: { login: "gate" }, body },
    { author: { login: "gate" }, body: "<!-- dev-loops:declined -->\ndeclined", createdAt: "2026-01-02T00:00:00Z" },
  ] } };
  assert.deepEqual([...declineClosedFingerprints(resolvedGateThreadsOf([node], "gate"), 0, new Set([A, B]))], [A]);
});

test.each([
  ["the marker at the start", "gate", "<!-- dev-loops:declined -->\nNot changed.", [A]],
  ["no marker", "gate", "Fixed in 93cd7f8.", []],
  ["the marker at another place", "gate", "Not changed.\n<!-- dev-loops:declined -->", []],
  ["another login", "someone-else", "<!-- dev-loops:declined -->\nNot changed.", []],
])("a reply with %s and the fingerprints it declines", (_row, login, body, expected) => {
  const node = { isResolved: true, comments: { nodes: [
    { author: { login: "gate" }, body: finding(A, "severity=high angle=dry round=1") },
    { author: { login }, body, createdAt: "2026-01-02T00:00:00Z" },
  ] } };
  assert.deepEqual([...declineClosedFingerprints(resolvedGateThreadsOf([node], "gate"), 0, new Set([A]))], expected);
});

test("a second run after a deferral post that then failed posts no second comment", async () => {
  const posted = [];
  const run = async (_cmd, args) => ({
    code: 0,
    stderr: "",
    stdout: args[0] === "pr"
      ? JSON.stringify({ closingIssuesReferences: [], body: "Refs #77 [slice: s1]" })
      : JSON.stringify(trustCommentFixtures([posted.map((body) => ({ body }))])),
  });
  useGhBridge(run);
  const entries = [{ fingerprint: A, severity: "low", angle: "dry", summary: "x" }];
  const post = (fail) => commentDeferredFindings({ repo: "o/r", pr: 42, entries }, {
    run,
    commentIssue: async ({ body }) => {
      posted.push(body);
      if (fail) throw new Error("crash after the write");
    },
  });
  await assert.rejects(post(true), /crash after the write/);
  await post(false);
  assert.deepEqual(posted, [buildDeferredFindingsComment({ repo: "o/r", pr: 42, entries })]);
});

test.each([
  ["old", finding(A, "severity=high angle=dry round=1"),
    { parse: `${A} high r1 - -`, collect: [A], members: [`${A} high`] }],
  ["old with every field", finding(A, "severity=low angle=dry round=2 ov=1 disposition=deferred issue=7"),
    { parse: `${A} low r2 deferred 7`, collect: [A], members: [`${A} low`] }],
  ["malformed: no round", finding(A, "severity=high angle=dry"),
    { parse: null, collect: [A], members: null }],
  ["malformed: short fingerprint", finding("aaaa", "severity=high angle=dry round=1"),
    { parse: null, collect: [], members: null }],
  ["malformed beside a good one", `${finding(A, "severity=high angle=dry round=1")}\n${finding(B, "severity=high angle=dry")}`,
    { parse: `${A} high r1 - -`, collect: [A, B], members: [`${A} high`, `${B} malformed`] }],
  ["contradicting", `${finding(A, "severity=high angle=dry round=1")}\n${finding(A, "severity=low angle=dry round=2 disposition=deferred issue=7")}`,
    { parse: `${A} high r1 - -`, collect: [A], members: [`${A} high`] }],
])("finding marker, %s", (_row, body, expected) => {
  const marker = parseFindingMarker(body);
  const fps = new Set();
  collectFingerprints(body, fps);
  assert.deepEqual({
    parse: marker && `${marker.fp} ${marker.severity} r${marker.round} ${marker.disposition ?? "-"} ${marker.issue ?? "-"}`,
    collect: [...fps],
    members: marker && fixedActThreadMembers(body, marker).map((m) => `${m.fp} ${m.malformed ? "malformed" : m.severity}`),
  }, expected);
});

const header = (rest) => `<!-- dev-loops:gate-findings-review ${rest} -->`;

// round: crossCheckRoundFromReviewBodies [draft_gate, pre_approval_gate]. minimize: parseGateReviewHeadAndGate.
// artifact: isGateMachineArtifactBody. audit: readReviewLedgerLine, scoped to the gate `review`.
test.each([
  ["old", header("draft_gate abcdef1 round=2"),
    { round: [2, 0], minimize: "draft_gate abcdef1", artifact: true, audit: undefined }],
  ["old, gate review", header("review abcdef1 round=2"),
    { round: [0, 0], minimize: null, artifact: true, audit: "abcdef1" }],
  ["malformed: no round", header("draft_gate abcdef1"),
    { round: [0, 0], minimize: null, artifact: true, audit: undefined }],
  ["malformed: short sha", header("draft_gate abc round=2"),
    { round: [0, 0], minimize: null, artifact: true, audit: undefined }],
  ["malformed: not at the line start", `quote ${header("draft_gate abcdef1 round=2")}`,
    { round: [0, 0], minimize: null, artifact: false, audit: undefined }],
  ["mid-line marker under the visible verdict header", `### Gate review: \`draft_gate\`\n**Reviewed head SHA:** \`abcdef1\`\nquote ${header("pre_approval_gate 1234567 round=2")}`,
    { round: [0, 0], minimize: "draft_gate abcdef1", artifact: false, audit: undefined }],
  ["quoted visible verdict", "> ### Gate review: `draft_gate`\n> **Reviewed head SHA:** `abcdef1`",
    { round: [0, 0], minimize: null, artifact: false, audit: undefined }],
  ["contradicting", `${header("draft_gate abcdef1 round=2")}\n${header("pre_approval_gate 1234567 round=5")}`,
    { round: [2, 0], minimize: "draft_gate abcdef1", artifact: true, audit: undefined }],
])("review header marker, %s", (_row, body, expected) => {
  const parsed = parseGateReviewHeadAndGate(body);
  assert.deepEqual({
    round: ["draft_gate", "pre_approval_gate"].map((gate) => crossCheckRoundFromReviewBodies([body], gate)),
    minimize: parsed && `${parsed.gate} ${parsed.headSha}`,
    artifact: isGateMachineArtifactBody(body),
    audit: readReviewLedgerLine(body).marker,
  }, expected);
});

// The fingerprint is listed by the deferral record read when a second run does not append it again.
async function listedByRecord(comment) {
  const run = async (_cmd, args) => ({
    code: 0,
    stderr: "",
    stdout: args[0] === "pr"
      ? JSON.stringify({ closingIssuesReferences: [], body: "Refs #77 [slice: s1]" })
      : JSON.stringify(trustCommentFixtures([[{ body: comment }]])),
  });
  useGhBridge(run);
  const entry = { fingerprint: A, severity: "low", angle: "dry", summary: "x" };
  const result = await commentDeferredFindings({ repo: "o/r", pr: 42, entries: [entry] }, { run, commentIssue: async () => {} });
  return !result.appendedFingerprints.has(A);
}

const built = buildDeferredFindingsComment({ repo: "o/r", pr: 42, entries: [{ fingerprint: A, severity: "low", angle: "dry", summary: "x" }] });
const [marker, source, ...rest] = built.split("\n");

// fromPr: isDeferralCommentFromPr (merge-pr). listed: the deferral record read.
// artifact: isGateMachineArtifactBody.
test.each([
  ["old", built, { fromPr: true, listed: true, artifact: true }],
  ["malformed: marker not closed", built.replace(marker, "<!-- dev-loops:deferred-summary "), { fromPr: false, listed: false, artifact: true }],
  ["malformed: marker not on the first line", `intro\n${built}`, { fromPr: false, listed: false, artifact: true }],
  ["contradicting: two source lines", [marker, source, source.replace("/pull/42", "/pull/43"), ...rest].join("\n"), { fromPr: true, listed: true, artifact: true }],
])("deferral marker, %s", async (_row, body, expected) => {
  assert.deepEqual({
    fromPr: isDeferralCommentFromPr(body, { repo: "o/r", pr: 42 }),
    listed: await listedByRecord(body),
    artifact: isGateMachineArtifactBody(body),
  }, expected);
});
