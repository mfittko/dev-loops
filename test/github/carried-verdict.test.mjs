import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { useGhBridge } from "../_helpers.mjs";

import { carryFromPostedVerdict, carryGateMarker, evidenceDigest, fixerEmitCarryAccepts, isCarriedHeadsRecordBody, parseCarriedHeads, renderCarriedHeadsBody } from "../../scripts/github/_carried-verdict.mts";
import { computeBaseMergeCarry } from "../../scripts/github/_base-merge-carry.mts";
import { fetchDraftGateEvidence } from "../../scripts/github/_round-ledger.mts";
import { renderGateReviewCommentBody } from "../../scripts/github/upsert-checkpoint-verdict.mts";
import { buildPreMergeGateCheck } from "../../scripts/github/detect-checkpoint-evidence.mts";
import { auditGateEvidence } from "../../scripts/github/audit-gate-evidence.mts";

const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_DIR: undefined, GIT_WORK_TREE: undefined };
const REPO = "owner/repo";
const MAINTAINER = { login: "maintainer", type: "User" };

function setup() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "carried-"));
  const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], { cwd: dir, env: ENV, encoding: "utf8" }).trim();
  const put = (f, c) => { mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); writeFileSync(path.join(dir, f), c); };
  git("init", "-q", "-b", "main");
  put("base.txt", "base\n");
  git("add", "-A"); git("commit", "-qm", "base");
  git("checkout", "-qb", "pr");
  put("src/x.mjs", "x\n");
  git("add", "-A"); git("commit", "-qm", "pr");
  const head = () => git("rev-parse", "HEAD");
  const mergeBase = (file) => {
    git("checkout", "-q", "main"); put(file, "changed\n"); git("add", "-A"); git("commit", "-qm", `main ${file}`);
    git("checkout", "-q", "pr"); git("merge", "-q", "--no-edit", "main");
    return head();
  };
  return { dir, git, put, head, mergeBase };
}
const marker = (headSha) => ({ visible: true, verdict: "clean", contractComplete: true, headSha });
const GATE = "draft_gate";
// `recorded` is the parsed carried-heads record; `record` (coordination only) appends to `written`.
const carry = (s, m, currentHeadSha, { recorded = [], written = null } = {}) => carryGateMarker(m, {
  gate: GATE, currentHeadSha, baseRef: "main", repoRoot: s.dir, recorded, record: written ? async (e) => { written.push(e); } : null,
});

// Fresh-runner path (#2752 decision 4): setup() builds a bare checkout with no tmp/ state, so
// every case below needs only the posted marker, the posted carried-heads record and git facts.
test("a recorded base-only merge carries from a checkout with no tmp state", async () => {
  const s = setup();
  const origin = s.head();
  const cur = s.mergeBase("docs/a.md");
  const written = [];
  const carried = await carry(s, marker(origin), cur, { written });
  assert.equal(carried.headSha, cur);
  assert.equal(carried.carriedFrom, origin);
  assert.equal((await carry(s, marker(origin), cur, { recorded: written })).carriedFrom, origin);
});

test("a reader never carries a head the coordination path did not record", async () => {
  const s = setup();
  const origin = s.head();
  const cur = s.mergeBase("docs/a.md");
  const m = marker(origin);
  assert.deepEqual(await carry(s, m, cur), m);
});

test("a head with a PR-own change after the clean verdict does not carry", async () => {
  const s = setup();
  const origin = s.head();
  s.put("src/x.mjs", "changed pr blob\n"); s.git("add", "-A"); s.git("commit", "-qm", "pr edit");
  const cur = s.mergeBase("docs/a.md");
  const m = marker(origin);
  const written = [];
  assert.deepEqual(await carry(s, m, cur, { written }), m);
  assert.deepEqual(written, []);
});

// Artifact test: both consecutive carried heads end up in the posted record with their classification.
test("two consecutive base merges are both recorded with their classification and both carry", async () => {
  const s = setup();
  const origin = s.head();
  const first = s.mergeBase("docs/a.md");
  const second = s.mergeBase("docs/b.md");
  const written = [];
  assert.equal((await carry(s, marker(origin), first, { written })).carriedFrom, origin);
  assert.equal((await carry(s, marker(origin), second, { written })).carriedFrom, origin);
  const record = parseCarriedHeads([{ id: 1, body: renderCarriedHeadsBody(written) }]);
  assert.deepEqual(record.map((e) => [e.gate, e.originHead, e.headSha, e.decision]), [
    [GATE, origin, first, "carry_verdict"], [GATE, origin, second, "carry_verdict"],
  ]);
  assert.equal((await carry(s, marker(origin), first, { recorded: record })).carriedFrom, origin);
  assert.equal((await carry(s, marker(origin), second, { recorded: record })).carriedFrom, origin);
});

test("the posted record stays bounded: digest only, pruned to the current origin head, capped", async () => {
  const s = setup();
  const origin = s.head();
  const cur = s.mergeBase("docs/a.md");
  s.git("update-ref", "refs/remotes/origin/main", "main");
  const stored = [];
  const runJson = async (args) => { stored.push(args.find((a) => String(a).startsWith("body="))); return { id: 9 }; };
  const stale = Array.from({ length: 30 }, (_, i) => ({ gate: GATE, originHead: "b".repeat(40), headSha: String(i).padStart(40, "0"), decision: "carry_verdict", evidenceDigest: "d" }));
  const otherGate = { gate: "other_gate", originHead: "c".repeat(40), headSha: "e".repeat(40), decision: "carry_verdict", evidenceDigest: "d" };
  const comments = [{ id: 9, body: renderCarriedHeadsBody([...stale, otherGate]) }];
  const out = await carryFromPostedVerdict(marker(origin), { gate: GATE, repo: REPO, pr: 7, currentHeadSha: cur, repoRoot: s.dir, env: {}, comments, record: true, runJson: async (args) => (args[0] === "pr" ? { baseRefName: "main" } : runJson(args)) });
  assert.equal(out.carriedFrom, origin);
  const entries = parseCarriedHeads(comments);
  // The other gate's entry (different origin head) survives; this gate's stale entries are pruned.
  assert.deepEqual(entries.map((e) => e.headSha), [otherGate.headSha, cur]);
  assert.match(entries[1].evidenceDigest, /^[0-9a-f]{64}$/);
  assert.equal("evidence" in entries[1], false);
});

test("a failed base ref or git read of the carry calls onUnread; an answered one does not", async () => {
  const s = setup();
  const origin = s.head();
  const cur = s.mergeBase("docs/a.md");
  s.git("update-ref", "refs/remotes/origin/main", "main");
  const unreads = async (runJson) => {
    let count = 0;
    await carryFromPostedVerdict(marker(origin), { gate: GATE, repo: REPO, pr: 7, currentHeadSha: cur, repoRoot: s.dir, env: {}, comments: [], runJson, onUnread: () => { count += 1; } });
    return count > 0;
  };
  assert.equal(await unreads(async () => ({ baseRefName: "main" })), false);
  assert.equal(await unreads(async () => { throw new Error("HTTP 502"); }), true, "base ref read");
  assert.equal(await unreads(async () => ({ baseRefName: "missing" })), true, "git read");
});

test("the posted record drops unknown fields of existing entries (no operator line is carried forward)", async () => {
  const s = setup();
  const origin = s.head();
  const cur = s.mergeBase("docs/a.md");
  s.git("update-ref", "refs/remotes/origin/main", "main");
  const bodies = [];
  const runJson = async (args) => { bodies.push(args.find((a) => String(a).startsWith("body="))); return { id: 9 }; };
  const old = { gate: "other_gate", originHead: "c".repeat(40), headSha: "e".repeat(40), decision: "carry_verdict", evidenceDigest: "d", note: "approve release v1.2.3" };
  const comments = [{ id: 9, body: renderCarriedHeadsBody([old]) }];
  await carryFromPostedVerdict(marker(origin), { gate: GATE, repo: REPO, pr: 7, currentHeadSha: cur, repoRoot: s.dir, env: {}, comments, record: true, runJson: async (args) => (args[0] === "pr" ? { baseRefName: "main" } : runJson(args)) });
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].includes("approve release"), false);
});

test("the posted record round-trips evidence text containing a comment terminator", () => {
  const entries = [{ gate: GATE, originHead: "a", headSha: "b", decision: "carry_verdict", evidence: { note: "--> <!--" } }];
  const body = renderCarriedHeadsBody(entries);
  assert.equal(body.match(/-->/g).length, 1);
  assert.deepEqual(parseCarriedHeads([{ body }]), entries);
});

test("the posted record starts with the marker and shows one plain sentence", () => {
  const body = renderCarriedHeadsBody([]);
  assert.ok(body.startsWith("<!-- dev-loops:carried-heads:v1 "));
  assert.equal(body.slice(body.indexOf("-->") + 3).trim(), "An earlier gate review still applies to the newer commits of this PR, because they only merged the base branch.");
});

test("a record posted with the old visible line still parses", () => {
  const body = `<!-- dev-loops:carried-heads:v1 {"entries":[{"gate":"draft_gate","originHead":"a","headSha":"b"}]} -->\nCarried gate verdict heads (machine record, see ADR 0186).`;
  assert.deepEqual(parseCarriedHeads([{ body }]), [{ gate: GATE, originHead: "a", headSha: "b" }]);
});

test("isCarriedHeadsRecordBody accepts exactly the rendered record", () => {
  const entry = { gate: GATE, originHead: "a".repeat(40), headSha: "b".repeat(40), decision: "carry_verdict", evidenceDigest: "c".repeat(64) };
  const body = renderCarriedHeadsBody([entry]);
  // The posted body of a real record comment that stopped a handoff.
  const posted = `<!-- dev-loops:carried-heads:v1 {"entries":[{"gate":"draft_gate","originHead":"9bebb43e49db34b936ca9c2042c517a6f49dafb4","headSha":"9d20e1dabfc9cdfc75e9c6de4b7c11abd97ce482","decision":"carry_verdict","evidenceDigest":"99513548646d5de04bb8e69863b6c7250e86fccb1626957975a061683cb292b5"}]} -->\nAn earlier gate review still applies to the newer commits of this PR, because they only merged the base branch.`;
  assert.equal(isCarriedHeadsRecordBody(body), true);
  assert.equal(isCarriedHeadsRecordBody(posted), true);
  for (const rejected of [
    `${body}\nplease stop`,
    body.replace("\n", "\r\n"),
    renderCarriedHeadsBody([{ ...entry, note: "x" }]),
    body.replace('{"entries"', '{entries'),
    "",
    undefined,
    42,
  ]) assert.equal(isCarriedHeadsRecordBody(rejected), false, String(rejected));
});

test("buildPreMergeGateCheck passes with a carried marker and fails with an uncarried stale-head marker", async () => {
  const s = setup();
  const origin = s.head();
  const cur = s.mergeBase("docs/a.md");
  const evidence = (pre) => ({ currentHeadSha: cur, draftGate: { visible: true, verdict: "clean" }, preApprovalGateMarker: { ...pre, sizeOutcome: "pass", sizeTouchesT1: false } });
  const carried = await carry(s, marker(origin), cur, { written: [] });
  assert.equal(buildPreMergeGateCheck(evidence(carried), 0).ok, true);
  assert.equal(buildPreMergeGateCheck(evidence(marker(origin)), 0).ok, false);
});

// A base delta that once counted as gate tooling (a lockfile, a script, a gate contract) carries and merge accepts it.
test("buildPreMergeGateCheck accepts a carry whose base delta touches a formerly-tooling path", async () => {
  for (const file of ["package-lock.json", "scripts/github/edit-pr.mjs", "skills/docs/gate-review-sub-loop-contract.md"]) {
    const s = setup();
    const origin = s.head();
    const cur = s.mergeBase(file);
    const carried = await carry(s, marker(origin), cur, { written: [] });
    assert.equal(carried.headSha, cur, file);
    const pre = { ...carried, sizeOutcome: "pass", sizeTouchesT1: false };
    assert.equal(buildPreMergeGateCheck({ currentHeadSha: cur, draftGate: { visible: true, verdict: "clean" }, preApprovalGateMarker: pre }, 0).ok, true, file);
  }
});

// Tampered evidence at the merge-precondition seam: each case falls back to a full re-gate.
test("buildPreMergeGateCheck rejects a recorded entry whose evidence differs from the recomputation", async () => {
  const s = setup();
  const origin = s.head();
  const cur = s.mergeBase("docs/a.md");
  const written = [];
  await carry(s, marker(origin), cur, { written });
  const tampered = [{ ...written[0], evidenceDigest: "f".repeat(64) }];
  const m = marker(origin);
  const result = await carry(s, m, cur, { recorded: tampered });
  assert.deepEqual(result, m);
  const pre = { ...result, sizeOutcome: "pass", sizeTouchesT1: false };
  assert.equal(buildPreMergeGateCheck({ currentHeadSha: cur, draftGate: { visible: true, verdict: "clean" }, preApprovalGateMarker: pre }, 0).ok, false);
  // An entry recorded before ADR 4195 holds the old evidence shape and reason; its digest differs, so that head runs a full round.
  const { pathIntersection, decision, reason, ...rest } = await computeBaseMergeCarry({ prevHead: origin, headSha: cur, baseRef: "main", repoRoot: s.dir });
  const old = { ...rest, pathIntersection, gateToolingPaths: [], decision, reason: "PR blobs identical, no overlap, no gate tooling in base delta" };
  const stale = [{ gate: GATE, originHead: origin, headSha: cur, decision, evidenceDigest: evidenceDigest(old) }];
  assert.deepEqual(await carry(s, m, cur, { recorded: stale }), m);
});

test("fixerEmitCarryAccepts, carryGateMarker and merge acceptance all carry a gate-script base delta", async () => {
  const s = setup();
  const origin = s.head();
  const cur = s.mergeBase("scripts/github/write-gate-context.mjs");
  assert.equal(await fixerEmitCarryAccepts({ originHead: origin, headSha: cur, baseRef: "main", repoRoot: s.dir }), true);
  const m = marker(origin);
  const written = [];
  const carried = await carry(s, m, cur, { written });
  assert.equal(carried.carriedFrom, origin);
  assert.equal(written.length, 1);
  const pre = { ...carried, sizeOutcome: "pass", sizeTouchesT1: false };
  assert.equal(buildPreMergeGateCheck({ currentHeadSha: cur, draftGate: { visible: true, verdict: "clean" }, preApprovalGateMarker: pre }, 0).ok, true);
});

test("fixerEmitCarryAccepts fails closed on a changed PR blob, a non-ancestor origin head and a missing base ref", async () => {
  const s = setup();
  const origin = s.head();
  s.put("src/x.mjs", "changed pr blob\n"); s.git("add", "-A"); s.git("commit", "-qm", "pr edit");
  const cur = s.mergeBase("docs/a.md");
  assert.equal(await fixerEmitCarryAccepts({ originHead: origin, headSha: cur, baseRef: "main", repoRoot: s.dir }), false);
  assert.equal(await fixerEmitCarryAccepts({ originHead: cur, headSha: origin, baseRef: "main", repoRoot: s.dir }), false);
  assert.equal(await fixerEmitCarryAccepts({ originHead: origin, headSha: cur, baseRef: undefined, repoRoot: s.dir }), false);
});

test("buildPreMergeGateCheck rejects a candidate with contractComplete false", async () => {
  const s = setup();
  const origin = s.head();
  const cur = s.mergeBase("docs/a.md");
  const written = [];
  const m = { ...marker(origin), contractComplete: false };
  const result = await carry(s, m, cur, { written });
  assert.deepEqual(result, m);
  assert.deepEqual(written, []);
  const pre = { ...result, sizeOutcome: "pass", sizeTouchesT1: false };
  assert.equal(buildPreMergeGateCheck({ currentHeadSha: cur, draftGate: { visible: true, verdict: "clean" }, preApprovalGateMarker: pre }, 0).ok, false);
});

test("fetchDraftGateEvidence reads a recorded base-only carry as current-head clean and a PR-own change as not clean", async () => {
  const s = setup();
  const origin = s.head();
  const cur = s.mergeBase("docs/a.md");
  s.git("update-ref", "refs/remotes/origin/main", "main");
  const written = [];
  await carryGateMarker(marker(origin), { gate: GATE, currentHeadSha: cur, baseRef: "origin/main", repoRoot: s.dir, record: async (e) => { written.push(e); } });
  await carryGateMarker(marker(origin), { gate: "pre_approval_gate", currentHeadSha: cur, baseRef: "origin/main", repoRoot: s.dir, record: async (e) => { written.push(e); } });
  const body = renderGateReviewCommentBody({ gate: "draft_gate", headSha: origin, repo: REPO, verdict: "clean", findingsSummary: "none", nextAction: "mark ready for review" });
  const preBody = renderGateReviewCommentBody({ gate: "pre_approval_gate", headSha: origin, repo: REPO, verdict: "clean", findingsSummary: "none", nextAction: "merge" });
  const record = { current: renderCarriedHeadsBody(written) };
  const baseRefReply = { current: () => ({ code: 0, stdout: JSON.stringify({ baseRefName: "main" }), stderr: "" }) };
  const runChild = async (_cmd, args) => {
    if (args.some((a) => String(a).includes("issues/7/comments"))) {
      return { code: 0, stdout: JSON.stringify([[{ id: 1, body, user: MAINTAINER, author_association: "MEMBER", created_at: "2026-01-01T00:00:00Z" }, { id: 3, body: preBody, user: MAINTAINER, author_association: "MEMBER", created_at: "2026-01-01T00:00:00Z" }, { id: 2, body: record.current, user: MAINTAINER, author_association: "MEMBER", created_at: "2026-01-01T00:00:01Z" }]]), stderr: "" };
    }
    if (args.includes("baseRefName")) return baseRefReply.current();
    return { code: 1, stdout: "", stderr: "unavailable" };
  };
  useGhBridge(runChild);
  const read = (headSha) => fetchDraftGateEvidence({ repo: REPO, pr: 7, headSha }, { env: { GH_TOKEN: "t" }, ghCommand: "gh", runChild, repoRoot: s.dir });
  const carriedRead = await read(cur);
  assert.equal(carriedRead.currentHeadClean, true);
  assert.equal(carriedRead.preApprovalGateMarker.carriedFrom, origin);

  // The gh binary is missing: the REST fallback supplies baseRefName, same as the detector.
  baseRefReply.current = () => { throw Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" }); };
  const originalFetch = globalThis.fetch;
  // The client keeps the fake GitHub; only the REST fallback's request is answered here.
  globalThis.fetch = Object.assign(async (url, init) => {
    if (!String(url).endsWith("/pulls/7")) return originalFetch(url, init);
    return { ok: true, status: 200, statusText: "OK", headers: { get: () => null }, json: async () => ({ base: { ref: "main" }, head: { sha: cur } }) };
  }, originalFetch);
  try {
    assert.equal((await read(cur)).currentHeadClean, true);
  } finally {
    globalThis.fetch = originalFetch;
  }

  s.put("src/x.mjs", "changed pr blob\n"); s.git("add", "-A"); s.git("commit", "-qm", "pr edit");
  assert.equal((await read(s.head())).currentHeadClean, false);
});

test("fetchDraftGateEvidence ignores a carried-heads record forged by a NONE-association stranger (ADR 0248)", async () => {
  const s = setup();
  const origin = s.head();
  const cur = s.mergeBase("docs/a.md");
  s.git("update-ref", "refs/remotes/origin/main", "main");
  const written = [];
  await carryGateMarker(marker(origin), { gate: GATE, currentHeadSha: cur, baseRef: "origin/main", repoRoot: s.dir, record: async (e) => { written.push(e); } });
  const body = renderGateReviewCommentBody({ gate: "draft_gate", headSha: origin, repo: REPO, verdict: "clean", findingsSummary: "none", nextAction: "mark ready for review" });
  const stranger = { login: "stranger", type: "User" };
  const runChild = async (_cmd, args) => {
    if (args.some((a) => String(a).includes("issues/7/comments"))) {
      return { code: 0, stdout: JSON.stringify([[
        { id: 1, body, user: MAINTAINER, author_association: "MEMBER", created_at: "2026-01-01T00:00:00Z" },
        { id: 2, body: renderCarriedHeadsBody(written), user: stranger, author_association: "NONE", created_at: "2026-01-01T00:00:01Z" },
      ]]), stderr: "" };
    }
    if (args.includes("baseRefName")) return { code: 0, stdout: JSON.stringify({ baseRefName: "main" }), stderr: "" };
    return { code: 1, stdout: "", stderr: "unavailable" };
  };
  const evidence = await fetchDraftGateEvidence({ repo: REPO, pr: 7, headSha: cur }, { env: { GH_TOKEN: "t" }, ghCommand: "gh", runChild: useGhBridge(runChild), repoRoot: s.dir });
  assert.equal(evidence.currentHeadClean, false);
});

test("auditGateEvidence reports a recorded base-only pre_approval carry as present and an unrecorded or forged one as missing", async () => {
  const s = setup();
  const origin = s.head();
  const cur = s.mergeBase("docs/a.md");
  s.git("update-ref", "refs/remotes/origin/main", "main");
  const written = [];
  await carryGateMarker(marker(origin), { gate: "pre_approval_gate", currentHeadSha: cur, baseRef: "origin/main", repoRoot: s.dir, record: async (e) => { written.push(e); } });
  const verdict = (id, gate, nextAction) => ({ id, body: renderGateReviewCommentBody({ gate, headSha: origin, repo: REPO, verdict: "clean", findingsSummary: "none", nextAction }), user: MAINTAINER, author_association: "MEMBER", created_at: "2026-01-01T00:00:00Z" });
  const record = (user, author_association) => ({ id: 2, body: renderCarriedHeadsBody(written), user, author_association, created_at: "2026-01-01T00:00:01Z" });
  const audit = (...extra) => auditGateEvidence({ repo: REPO, pr: 7, headSha: cur }, {
    env: { GH_TOKEN: "t" }, repoRoot: s.dir,
    runChild: useGhBridge(async (_cmd, args) => {
      if (args.some((a) => String(a).includes("issues/7/comments"))) {
        return { code: 0, stdout: JSON.stringify([[verdict(1, "draft_gate", "mark ready for review"), verdict(3, "pre_approval_gate", "merge"), ...extra]]), stderr: "" };
      }
      if (args.includes("baseRefName")) return { code: 0, stdout: JSON.stringify({ baseRefName: "main" }), stderr: "" };
      return { code: 1, stdout: "", stderr: "unavailable" };
    }),
  });

  const carried = await audit(record(MAINTAINER, "MEMBER"));
  assert.deepEqual(carried.missing, []);
  assert.equal(carried.allVerdictsPosted, true);
  assert.equal(carried.preApprovalGate.carriedFrom, origin);
  assert.equal(carried.preApprovalGate.headSha, origin);

  for (const read of [await audit(), await audit(record({ login: "stranger", type: "User" }, "NONE"))]) {
    assert.deepEqual(read.missing, ["pre_approval_gate"]);
    assert.equal(read.preApprovalGate.carriedFrom, null);
  }

  // The current head's own marker wins over a newer clean verdict at the origin head.
  const blocked = { id: 4, body: renderGateReviewCommentBody({ gate: "pre_approval_gate", headSha: cur, repo: REPO, verdict: "blocked", findingsSummary: "one", nextAction: "fix" }), user: MAINTAINER, author_association: "MEMBER", created_at: "2025-12-31T00:00:00Z" };
  const own = await audit(record(MAINTAINER, "MEMBER"), blocked);
  assert.deepEqual(own.missing, ["pre_approval_gate"]);
  assert.equal(own.preApprovalGate.carriedFrom, null);
});

// A converged draft_gate record at A names the fixer commit F; it carries from F, while any other marker carries from its own head.
const convergedMarker = (reviewedHead, fixerCommit) => ({ ...marker(reviewedHead), converged: { fixerCommit, deltaDigest: `sha256:${"d".repeat(64)}` } });

test("a converged marker carries from its fixer commit to a later base merge, and merge acceptance sees it as current", async () => {
  const s = setup();
  const reviewed = "a".repeat(40);
  const fixer = s.head();
  const cur = s.mergeBase("docs/a.md");
  const written = [];
  const carried = await carry(s, convergedMarker(reviewed, fixer), cur, { written });
  assert.equal(carried.carriedFrom, fixer);
  assert.equal(carried.headSha, cur);
  assert.equal(carried.convergedFromHeadSha, reviewed, "the reviewed head A (where the ledger lives) stays the converged source");
  assert.equal(written[0].originHead, fixer);
  assert.equal((await carry(s, convergedMarker(reviewed, fixer), cur, { recorded: written })).carriedFrom, fixer);
  const pre = { visible: true, verdict: "clean", contractComplete: true, headSha: cur, sizeOutcome: "pass", sizeTouchesT1: false };
  assert.equal(buildPreMergeGateCheck({ currentHeadSha: cur, draftGate: carried, preApprovalGateMarker: pre }, 0).ok, true);
});

test("a non-converged marker keeps its own head as the carry origin, and a malformed converged field does not redirect it", async () => {
  const s = setup();
  const origin = s.head();
  const cur = s.mergeBase("docs/a.md");
  assert.equal((await carry(s, marker(origin), cur, { written: [] })).carriedFrom, origin);
  const malformed = { ...marker(origin), converged: { malformed: true } };
  assert.equal((await carry(s, malformed, cur, { written: [] })).carriedFrom, origin);
});

test("a converged field on a non-draft_gate marker does not redirect the carry origin", async () => {
  const s = setup();
  const origin = s.head();
  const cur = s.mergeBase("docs/a.md");
  const m = { ...convergedMarker("a".repeat(40), "b".repeat(40)), headSha: origin };
  const carried = await carryGateMarker(m, { gate: "pre_approval_gate", currentHeadSha: cur, baseRef: "main", repoRoot: s.dir, record: async () => {} });
  assert.equal(carried.carriedFrom, origin);
  assert.equal(carried.convergedFromHeadSha, undefined);
});

test("a converged marker with a gate-tooling base delta after its fixer commit carries", async () => {
  const s = setup();
  const fixer = s.head();
  const cur = s.mergeBase("scripts/github/write-gate-context.mjs");
  const m = convergedMarker("a".repeat(40), fixer);
  const carried = await carry(s, m, cur, { written: [] });
  assert.equal(carried.headSha, cur);
  assert.equal(carried.carriedFrom, fixer);
});

// Issue 3346: the stale-base line is not a marker field, so the verdict stays clean and carries across a base-only merge.
test("a verdict body with the stale-base line stays a clean contractComplete marker and carries across a clean base merge", async () => {
  const s = setup();
  const origin = s.head();
  const cur = s.mergeBase("docs/a.md");
  s.git("update-ref", "refs/remotes/origin/main", "main");
  const written = [];
  const body = renderGateReviewCommentBody({ gate: GATE, headSha: origin, repo: REPO, verdict: "clean", findingsSummary: "none", nextAction: "mark ready for review", staleBaseNote: "origin/main moved during the round (1 newer commit(s)). Merge it." });
  assert.match(body, /\*\*Base freshness:\*\* stale;/);
  const runChild = async (_cmd, args) => {
    if (args.some((a) => String(a).includes("issues/7/comments"))) {
      return { code: 0, stdout: JSON.stringify([[{ id: 1, body, user: MAINTAINER, author_association: "MEMBER", created_at: "2026-01-01T00:00:00Z" }]]), stderr: "" };
    }
    if (args.includes("baseRefName")) return { code: 0, stdout: JSON.stringify({ baseRefName: "main" }), stderr: "" };
    return { code: 1, stdout: "", stderr: "unavailable" };
  };
  const evidence = await fetchDraftGateEvidence({ repo: REPO, pr: 7, headSha: origin }, { env: { GH_TOKEN: "t" }, ghCommand: "gh", runChild: useGhBridge(runChild), repoRoot: s.dir });
  assert.equal(evidence.draftGateMarker.visible, true);
  assert.equal(evidence.draftGateMarker.verdict, "clean");
  assert.equal(evidence.draftGateMarker.contractComplete, true);
  const carried = await carryGateMarker(evidence.draftGateMarker, { gate: GATE, currentHeadSha: cur, baseRef: "origin/main", repoRoot: s.dir, record: async (e) => { written.push(e); } });
  assert.equal(carried.carriedFrom, origin);
});
