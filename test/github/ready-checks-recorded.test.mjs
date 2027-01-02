// Recorded results of both readiness commands, one table over the same input (ready-checks, AC7/AC8).
// A cell is `<exit> <first refusal> [><recovery>] [+extra fields]`; `gate=a/b` is draftGateSatisfied/unresolvedGateThreadCount.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, test } from "bun:test";

import { NO_APPROVAL_KEY_ENV, runForCode, runIdFreeEnv, trustCommentFixtures, useGhBridge } from "../_helpers.mjs";
import { evidenceDigest, renderCarriedHeadsBody } from "../../scripts/github/_carried-verdict.mts";
import { computeBaseMergeCarry } from "../../scripts/github/_base-merge-carry.mts";
import { buildFindingMarker } from "../../scripts/github/_gate-finding-text.mts";
import { COMMENT_DISCIPLINE_RECOVERY, PR_BODY_SPEC_RECOVERY } from "../../scripts/github/_ready-recoveries.mts";
import { runCli as readyCli } from "../../scripts/github/ready-for-review.mts";
import { renderGateReviewCommentBody } from "../../scripts/github/upsert-checkpoint-verdict.mts";
import { runCli as prePrCli } from "../../scripts/loop/pre-pr-ready-gate.mts";

const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_DIR: undefined, GIT_WORK_TREE: undefined };
const HEAD = "a".repeat(40);
const OTHER_HEAD = "b".repeat(40);
const root = mkdtempSync(path.join(os.tmpdir(), "ready-checks-"));
const previousCwd = process.cwd();
const dirs = {};
const carriedPrs = {};
const NO_CI = "version: 1\ngates:\n  draft:\n    requireCi: false\n";

function repo(name, devloops) {
  const dir = path.join(root, name);
  mkdirSync(dir);
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: dir, env: GIT_ENV, encoding: "utf8" }).trim();
  const commit = (file, content) => {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), content);
    git("add", "-A");
    git("commit", "-qm", file);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "main");
  if (devloops) writeFileSync(path.join(dir, ".devloops"), devloops);
  commit("base.txt", "base\n");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  return { dir, git, commit };
}

beforeAll(async () => {
  dirs.plain = repo("plain").dir;
  dirs.badTrust = repo("bad-trust", "version: 1\ntrust:\n  githubActionsBot: maybe\n").dir;
  dirs.badConfig = repo("bad-config", "gates: [\n").dir;
  dirs.noCi = repo("no-ci", NO_CI).dir;
  await carriedRepo("carried");
  await carriedRepo("carriedNoCi", NO_CI);
});

// A verdict posted at `origin` and carried across a base-only merge to `head` (ADR 0186).
async function carriedRepo(name, devloops) {
  const { dir, git, commit } = repo(name, devloops);
  dirs[name] = dir;
  git("checkout", "-qb", "pr");
  const origin = commit("src/x.mjs", "x\n");
  git("checkout", "-q", "main");
  commit("docs/a.md", "changed\n");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("checkout", "-q", "pr");
  git("merge", "-q", "--no-edit", "main");
  const head = git("rev-parse", "HEAD");
  const evidence = await computeBaseMergeCarry({ prevHead: origin, headSha: head, baseRef: "origin/main", repoRoot: dir });
  carriedPrs[name] = { origin, head, record: renderCarriedHeadsBody([{ gate: "draft_gate", originHead: origin, headSha: head, decision: evidence.decision, evidenceDigest: evidenceDigest(evidence) }]) };
}

afterAll(() => {
  process.chdir(previousCwd);
  rmSync(root, { recursive: true, force: true });
});

// --- the input of one row ---------------------------------------------------

const verdictBody = (headSha) => renderGateReviewCommentBody({ gate: "draft_gate", headSha, repo: "owner/repo", verdict: "clean", findingsSummary: "none", nextAction: "mark ready for review" });
const nitThread = {
  id: "T1", isResolved: false, isOutdated: false, path: "src/x.mjs", line: 1,
  comments: { nodes: [{ id: "gid-1", databaseId: 1, body: `${buildFindingMarker({ fp: "7".repeat(16), severity: "nit", angle: "naming", round: 1 })}\n**nit** (\`naming\`): casing`, authorAssociation: "OWNER", author: { login: "bot", __typename: "User" } }] },
};
const BAD_BODY = "Closes #55\n\n## Objective\nx\n";
const REFS_BAD_BODY = "Refs #55 [slice: ready-checks]\n";
const GOOD_BODY = "Closes #55\n\n## Objective\nx\n\n## In scope\n- x\n\n## Explicit non-goals\n- none\n\n## Acceptance criteria\n- [ ] works\n\n## Definition of done\n- [ ] green\n";
const closes = { closingIssuesReferences: { nodes: [{ number: 55 }] } };
const sizeResult = (outcome) => () => ({ ok: outcome !== "block", outcome, reasons: outcome === "pass" ? [] : ["too big"] });
const passAdr = () => ({ ok: true, outcome: "pass", triggers: [], reasons: [] });
const blockAdr = () => ({ ok: false, outcome: "block", triggers: [], reasons: ["no record"] });
const policyAdr = () => ({ ok: true, outcome: "pass", triggers: [{ type: "standing-authorizations-change" }], reasons: [] });
const boom = (name) => () => { throw new Error(`${name} unreadable`); };

function baseWorld() {
  return {
    cwd: "plain", repoRoot: "plain", head: HEAD, pr: {}, ci: { bucket: "pass" }, comments: [HEAD], threads: [], fail: new Set(),
    size: sizeResult("pass"), adr: passAdr, discipline: () => ({ ok: true, outcome: "pass", reasons: [] }),
  };
}

// Repairs and faults are edits of one world.
const F = {
  trust: (w) => { w.cwd = "badTrust"; },
  // The checks load the config before they read the PR.
  config: (w) => { w.repoRoot = "badConfig"; },
  prRead: (w) => w.fail.add("pr"),
  prNull: (w) => { w.pr = null; },
  noHead: (w) => { w.pr.headRefOid = null; },
  notDraft: (w) => { w.pr.isDraft = false; },
  spike: (w) => { w.pr.body = "<!-- dev-loops:spike-pr no-merge -->"; },
  wip: (w) => { w.pr.title = "[WIP] x"; },
  ciFail: (w) => { w.ci = { bucket: "fail" }; },
  ciPending: (w) => { w.ci = { bucket: "pending" }; },
  ciNone: (w) => { w.ci = { stdout: "" }; },
  ciEmptyList: (w) => { w.ci = { stdout: "[]" }; },
  ciUnread: (w) => { w.ci = { code: 2, stdout: "" }; },
  carried: (w) => { w.carried = carriedPrs.carried; w.repoRoot = "carried"; },
  noCiRequired: (w) => { w.repoRoot = "noCi"; },
  carriedNoCiRequired: (w) => { w.carried = carriedPrs.carriedNoCi; w.repoRoot = "carriedNoCi"; },
  noVerdict: (w) => { w.comments = []; },
  staleVerdict: (w) => { w.comments = [OTHER_HEAD]; },
  commentsUnread: (w) => w.fail.add("comments"),
  reviewsUnread: (w) => w.fail.add("reviews"),
  threadOpen: (w) => { w.threads = [nitThread]; },
  threadsUnread: (w) => w.fail.add("threads"),
  loginUnread: (w) => w.fail.add("user"),
  noBase: (w) => { w.pr.baseRefName = null; },
  sizeBlock: (w) => { w.size = sizeResult("block"); },
  sizeEscalate: (w) => { w.size = sizeResult("escalate"); },
  sizeUnread: (w) => { w.size = boom("size"); },
  adrBlock: (w) => { w.adr = blockAdr; },
  adrUnread: (w) => { w.adr = boom("adr"); },
  policy: (w) => { w.adr = policyAdr; },
  ownerUnread: (w) => { w.adr = policyAdr; w.fail.add("owner"); },
  approvalReviewsUnread: (w) => { w.adr = policyAdr; w.fail.add("reviews"); },
  codexHandoff: (w) => { w.adr = policyAdr; w.verify = async () => ({ satisfied: false, approvedBy: "owner", codexRecovery: "codex evidence required" }); },
  comment: (w) => { w.discipline = () => ({ ok: false, outcome: "block", reasons: ["long comment"] }); },
  commentUnread: (w) => { w.discipline = boom("comment"); },
  body: (w) => { Object.assign(w.pr, closes, { body: BAD_BODY }); },
  bodyRefs: (w) => { w.pr.body = REFS_BAD_BODY; },
  bodyGood: (w) => { Object.assign(w.pr, closes, { body: GOOD_BODY }); },
  readyFails: (w) => w.fail.add("ready"),
};

// The fake GitHub of one command run. Every call that is no known read is a recorded write.
function fakeGitHub(w) {
  const writes = [];
  const head = w.carried ? w.carried.head : w.head;
  const ok = (value) => ({ code: 0, stdout: typeof value === "string" ? value : JSON.stringify(value), stderr: "" });
  const refused = { code: 1, stdout: "", stderr: "HTTP 500" };
  const read = (name, value) => (w.fail.has(name) ? refused : ok(value));
  const comments = w.carried
    ? [verdictBody(w.carried.origin), w.carried.record]
    : w.comments.map(verdictBody);
  const runChild = async (command, args) => {
    const line = args.join(" ");
    if (command === "git") return ok("");
    if (args[0] === "pr" && args[1] === "checks") return { code: w.ci.code ?? 0, stdout: w.ci.stdout ?? JSON.stringify([{ bucket: w.ci.bucket, name: "ci" }]), stderr: "" };
    if (args[0] === "pr" && args[1] === "view" && args.includes("baseRefName")) return ok({ baseRefName: "main" });
    if (line.includes("pulls/7/reviews")) return read("reviews", "[]");
    if (line.includes("issues/7/comments")) return read("comments", trustCommentFixtures([comments.map((body, i) => ({ id: i + 1, body, created_at: `2026-01-01T00:00:0${i}Z` }))]));
    if (line === "api user") return read("user", { login: "bot" });
    if (line === "api repos/owner/repo") return read("owner", { owner: { login: "owner" } });
    if (line.includes("reviewThreads") && !line.includes("mutation")) return read("threads", { data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: w.threads } } } } });
    if (args[1] === "graphql" && line.includes("isDraft") && line.includes("headRefOid")) {
      return read("pr", { data: { repository: { pullRequest: w.pr && { id: "PR_1", isDraft: true, headRefOid: head, baseRefOid: OTHER_HEAD, baseRefName: "main", state: "OPEN", title: "t", body: "", ...w.pr } } } });
    }
    writes.push(args[0] === "pr" && args[1] === "ready" ? "ready" : `unexpected: ${line}`);
    return read("ready", "");
  };
  return { runChild: useGhBridge(runChild), writes };
}

// --- the recorded cell ------------------------------------------------------

const REFUSALS = {
  trust: /^comment trust config: invalid:/,
  config: /config/i,
  "pr-missing": /^Could not fetch PR #7$/,
  "no-head": /^Could not resolve head SHA$/,
  "not-draft": /^PR #7 is not in draft state$/,
  spike: /spike/,
  title: /title contains merge-blocking marker\(s\): WIP/,
  "ci-blocked": /^PR #7 has blocking CI checks$/,
  "ci-not-green": /^PR #7 CI is not green$/,
  "ci-read": /^Could not read the checks of PR #7: /,
  "no-evidence": /^No visible clean draft_gate checkpoint verdict found on PR #7 /,
  stale: /^PR #7 draft_gate evidence exists but does not match current head /,
  "threads-unread": /^PR #7 could not read review-thread state/,
  "threads-open": /^PR #7 has 1 unresolved gate-authored review thread\(s\): 1 open nit/,
  "no-base": /^Could not resolve PR #7 base branch$/,
  size: /^PR #7 blocked by size budget: too big$/,
  "size-read": /^size unreadable$/,
  adr: /^PR #7 blocked by the ADR tripwire: no record$/,
  "adr-read": /^adr unreadable$/,
  "policy-handoff": /needs fresh approval from the repo owner \(owner\).*codex evidence required/,
  policy: /changes the \.devloops standingAuthorizations block and cannot become ready/,
  comment: /^PR #7 blocked by comment discipline: long comment$/,
  "comment-read": /^comment unreadable$/,
  "body-closes": /^PR #7 closes #55 but its own body fails/,
  "body-links": /^PR #7 links #55 but its own body fails/,
  "ready-write": /^Failed to mark PR #7 ready/,
  // Last: every failed `gh` read of GitHub ends in this text.
  "gh-read": /HTTP 500|gh command failed/,
};

function recoveryName(recovery) {
  if (recovery === COMMENT_DISCIPLINE_RECOVERY) return "comment";
  if (recovery === PR_BODY_SPEC_RECOVERY) return "body";
  if (/^Per ADR-OVER-WAIVER .*cli\/index\.mjs pr ready-for-review --repo owner\/repo --pr 7$/.test(recovery)) return "adr";
  if (recovery === "Follow the instructions in approvalHandoff.text, then retry the ready preflight.") return "handoff";
  return recovery;
}

function cell(code, text) {
  const { ok, error, recovery, repo: _repo, pr: _pr, currentHeadSha: _sha, headSha: _head, ...extra } = JSON.parse(text);
  assert.equal(ok, code === 0);
  const name = error === undefined ? "ok" : Object.entries(REFUSALS).find(([, pattern]) => pattern.test(error))?.[0] ?? error;
  const fields = [];
  if ("draftGateSatisfied" in extra) fields.push(`gate=${extra.draftGateSatisfied}/${extra.unresolvedGateThreadCount}`);
  for (const key of Object.keys(extra)) {
    if (["draftGateSatisfied", "unresolvedGateThreadCount", "draftGate", "draftGateMarker"].includes(key)) continue;
    fields.push(key === "sizeBudget" ? `size:${extra[key].outcome}` : key === "prBodySpec" ? `body:${extra[key]?.ok ?? null}` : key);
  }
  return [String(code), name,recovery !== undefined && `>${recoveryName(recovery)}`, fields.length > 0 && `+${fields.join(",")}`].filter(Boolean).join(" ");
}

const COMMANDS = { ready: readyCli, prepr: prePrCli };

async function run(command, faults) {
  const w = baseWorld();
  for (const fault of faults) F[fault](w);
  const { runChild, writes } = fakeGitHub(w);
  process.chdir(dirs[w.cwd]);
  let stdout = "";
  let stderr = "";
  const code = await runForCode(COMMANDS[command], ["--repo", "owner/repo", "--pr", "7"], {
    stdout: { write: (text) => { stdout += text; } },
    stderr: { write: (text) => { stderr += text; } },
    env: runIdFreeEnv({ ...NO_APPROVAL_KEY_ENV }),
    repoRoot: dirs[w.repoRoot],
    runChild,
    evaluatePrSizeBudget: w.size,
    evaluateAdrTripwire: w.adr,
    evaluateCommentDiscipline: w.discipline,
    ...(w.verify ? { verifyPolicyChangeApproval: w.verify } : {}),
    coordinationSnapshotRoot: path.join(root, "snapshots"),
  });
  return [cell(code, stdout || stderr), writes];
}

// --- the table --------------------------------------------------------------

const READY_OK = "0 ok +gate=true/0,action,size:pass,adrTripwire,body:null";
const PREPR_OK = "0 ok +gate=true/0,size:pass,adrTripwire,body:null";
const UNSATISFIED = "+gate=false/0";
const ADR = "+gate=true/0,size:pass,adrTripwire";

// [faults, ready-for-review, pre-pr-ready-gate]. ready writes `ready` only on exit 0; pre-pr-ready-gate never writes.
const ROWS = [
  [[], READY_OK, PREPR_OK],
  [["trust"], "3 trust +state", "3 trust +state"],
  [["config"], "1 config >Fix or remove the named settings file, then run the command again. +code,configError", "1 config >Fix or remove the named settings file, then run the command again. +code,configError,hint"], // today: prepr `1 size-config +gate=true/0,size:block`
  [["prRead"], "1 gh-read", "1 gh-read +hint"],
  [["prNull"], "1 pr-missing", "1 pr-missing +hint"],
  [["noHead"], "1 no-head", "1 no-head +hint"], // today: prepr said "Could not resolve PR head SHA"
  [["notDraft"], "1 not-draft", "1 not-draft"], // today: prepr `0 ok`
  [["spike"], "1 spike", "1 spike"], // today: prepr `0 ok`
  [["wip"], "1 title", "1 title"], // today: prepr `0 ok`
  [["ciFail"], "1 ci-blocked", "1 ci-blocked"], // today: prepr `0 ok`
  [["ciPending"], "1 ci-blocked", "1 ci-blocked"], // today: prepr `0 ok`
  [["ciNone"], "1 ci-not-green", "1 ci-not-green"], // today: prepr `0 ok`
  [["ciEmptyList"], "1 ci-not-green", "1 ci-not-green"],
  [["ciUnread"], "1 ci-read", "1 ci-read +hint"], // today: prepr `0 ok`
  [["carried"], READY_OK, PREPR_OK],
  [["carried", "ciFail"], "1 ci-blocked", "1 ci-blocked"], // today: prepr `1 carried-ci-blocked +gate=false/0`
  [["carried", "ciNone"], "1 ci-not-green", "1 ci-not-green"], // today: prepr `1 carried-ci-none +gate=false/0`
  [["carried", "ciUnread"], "1 ci-read", "1 ci-read +hint"],
  // gates.draft.requireCi: false holds for a carried verdict too.
  [["noCiRequired", "ciFail"], READY_OK, PREPR_OK],
  [["carriedNoCiRequired", "ciFail"], READY_OK, PREPR_OK], // today: prepr `1 carried-ci-blocked +gate=false/0`
  [["carriedNoCiRequired", "ciNone"], READY_OK, PREPR_OK], // today: prepr `1 carried-ci-none +gate=false/0`
  [["noVerdict"], "1 no-evidence", `1 no-evidence ${UNSATISFIED}`], // today: ready said "No visible clean draft_gate evidence on <sha>"
  [["staleVerdict"], "1 stale", `1 stale ${UNSATISFIED}`], // today: ready said "draft_gate marker is missing or incomplete on current head <sha>"
  [["commentsUnread"], "1 gh-read", "1 gh-read +hint"],
  [["reviewsUnread"], READY_OK, PREPR_OK],
  [["threadOpen"], "1 threads-open", "1 threads-open +gate=false/1"], // today: prepr said "verdict is clean for head <sha> but ..."
  [["threadsUnread"], "1 threads-unread", "1 threads-unread +gate=false/-1"], // today: as threadOpen
  [["loginUnread"], "1 threads-unread", "1 threads-unread +gate=false/-1"], // today: as threadOpen
  [["noBase"], "1 no-base", "1 no-base +hint"],
  [["sizeBlock"], "1 size", "1 size +gate=true/0,size:block"],
  [["sizeEscalate"], "0 ok +gate=true/0,action,size:escalate,adrTripwire,body:null", "0 ok +gate=true/0,size:escalate,adrTripwire,body:null"],
  [["sizeUnread"], "1 size-read", "1 size-read +hint"],
  [["adrBlock"], "1 adr >adr", `1 adr >adr ${ADR}`], // today: prepr had no recovery
  [["adrUnread"], "1 adr-read", "1 adr-read +hint"],
  [["policy"], "1 policy", `1 policy ${ADR},policyApproval`],
  [["ownerUnread"], "1 gh-read", "1 gh-read +hint"],
  [["approvalReviewsUnread"], "1 gh-read", "1 gh-read +hint"],
  [["codexHandoff"], "1 policy-handoff >handoff +approvalHandoff", `1 policy-handoff >handoff ${ADR},policyApproval,approvalHandoff`], // today: prepr had no handoff and no recovery
  [["comment"], "1 comment >comment", `1 comment >comment ${ADR},commentDiscipline`],
  [["commentUnread"], "1 comment-read", "1 comment-read +hint"],
  [["body"], "1 body-closes >body", `1 body-closes >body ${ADR},body:false`],
  [["bodyRefs"], "1 body-links >body", `1 body-links >body ${ADR},body:false`],
  [["bodyGood"], "0 ok +gate=true/0,action,size:pass,adrTripwire,body:true", "0 ok +gate=true/0,size:pass,adrTripwire,body:true"],
  // Two and three failing checks.
  [["config", "trust"], "3 trust +state", "3 trust +state"],
  [["config", "prRead"], "1 config >Fix or remove the named settings file, then run the command again. +code,configError", "1 config >Fix or remove the named settings file, then run the command again. +code,configError,hint"], // today: prepr `1 gh-read +hint`
  [["notDraft", "spike", "wip"], "1 not-draft", "1 not-draft"], // today: prepr `0 ok`
  [["spike", "wip"], "1 spike", "1 spike"], // today: prepr `0 ok`
  [["wip", "ciFail", "noVerdict"], "1 title", "1 title"], // today: prepr `1 no-evidence +gate=false/0`
  [["ciFail", "noVerdict"], "1 ci-blocked", "1 ci-blocked"], // today: prepr `1 no-evidence +gate=false/0`
  [["ciFail", "commentsUnread"], "1 ci-blocked", "1 ci-blocked"], // today: prepr `1 gh-read +hint`
  [["carried", "ciFail", "threadOpen"], "1 ci-blocked", "1 ci-blocked"], // today: prepr `1 threads-open +gate=false/1`
  [["staleVerdict", "threadOpen"], "1 stale", "1 stale +gate=false/1"], // today: ready text as staleVerdict
  [["threadOpen", "noBase", "sizeBlock"], "1 threads-open", "1 threads-open +gate=false/1"], // today: prepr text as threadOpen
  [["noBase", "sizeBlock"], "1 no-base", "1 no-base +hint"],
  [["sizeBlock", "adrBlock", "comment"], "1 size", "1 size +gate=true/0,size:block"],
  [["adrBlock", "comment", "body"], "1 adr >adr", `1 adr >adr ${ADR}`], // today: prepr had no recovery
  [["policy", "comment", "body"], "1 policy", `1 policy ${ADR},policyApproval`],
  [["comment", "body"], "1 comment >comment", `1 comment >comment ${ADR},commentDiscipline`],
];

for (const [faults, ready, prepr] of ROWS) {
  test(`recorded: ${faults.join(" + ") || "all checks pass"}`, async () => {
    assert.deepEqual(await run("ready", faults), [ready, ready.startsWith("0 ") ? ["ready"] : []]);
    assert.deepEqual(await run("prepr", faults), [prepr, []]);
  });
}

test("recorded: a refused ready write is the one write of the run", async () => {
  assert.deepEqual(await run("ready", ["readyFails"]), ["1 ready-write", ["ready"]]);
});

test("recorded: a second call after the repair succeeds", async () => {
  const faults = ["ciFail", "threadOpen", "comment"];
  assert.deepEqual(await run("ready", faults), ["1 ci-blocked", []]);
  assert.deepEqual(await run("prepr", faults), ["1 ci-blocked", []]); // today: prepr `1 threads-open +gate=false/1`
  assert.deepEqual(await run("ready", []), [READY_OK, ["ready"]]);
  assert.deepEqual(await run("prepr", []), [PREPR_OK, []]);
});
