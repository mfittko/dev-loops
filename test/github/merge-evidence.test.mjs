// The choice of a ledger copy by the merge check: exit code and refusals of `detect-checkpoint-evidence`.
// The main checkout and one linked worktree hold the two copies. The command writes nothing here.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";

import { checkPreMergeEvidence } from "../../scripts/github/_merge-evidence.mts";
import { runIdFreeEnv, runNode, trustGhEntries, writeGhStub } from "../_helpers.mjs";

const SCRIPT = path.resolve("scripts/github/detect-checkpoint-evidence.mts");

const devloops = (...fanoutLines) => [
  "version: 1",
  "gates:",
  "  requireFanoutEvidence: true",
  "  requireFanoutProvenance: true",
  "  fanout:",
  ...fanoutLines.map((line) => `    ${line}`),
  "  draft:",
  "    required: false",
  "  preApproval:",
  "    angles:",
  ...["dry", "sec", "pr-checklist"].map((a) => `      - ${a}`),
  "      - name: holistic",
  "        enabled: false",
  "",
].join("\n");
const grouped = (groups) => devloops("mode: grouped", "maxAnglesPerGroup: 5", "groups:",
  ...Object.entries(groups).flatMap(([name, angles]) => [`  - name: ${name}`, `    angles: [${angles.join(", ")}]`]));
const PER_ANGLE = devloops("mode: per-angle");
const CONFIGS = {
  perAngle: { base: PER_ANGLE, head: PER_ANGLE },
  grouped: { base: grouped({ a: ["dry"], b: ["sec"], c: ["pr-checklist"] }), head: grouped({ x: ["dry", "sec"], y: ["pr-checklist"] }) },
};

// One reviewer for each listed unit.
const units = (list, extra = {}) => ({
  distinctReviewers: list.length,
  perAngle: list.flatMap((angles, i) => angles.map((angle) => ({ angle, reviewer: `review-${i}`, group: `u${i}` }))),
  ...extra,
});
const VALID = units([["dry"], ["sec"], ["pr-checklist"]]);
const BELOW_FLOOR = units([["pr-checklist"]]);
const INCONSISTENT = units([["pr-checklist"]], { distinctReviewers: 3 });
const NONE = null;
// Passes the head settings; the base settings resolve one more dispatch unit.
const BASE_UNIT_FLOOR_ONLY = units([["dry", "sec"], ["pr-checklist"]]);
const BASE_UNIT_FLOOR_VALID = units([["dry"], ["pr-checklist"]]);
// Recorded dispatch units pack two fresh angles, which a per-angle base refuses.
const BASE_PER_ANGLE_ONLY = units([["dry", "sec"], ["pr-checklist"]], { dispatchUnits: [{ name: "u0", angles: ["dry", "sec"] }, { name: "u1", angles: ["pr-checklist"] }] });
const SEVERAL = { distinctReviewers: 1, perAngle: ["dry", "sec", "nope"].map((angle) => ({ angle, reviewer: "review-0", group: "x" })) };

async function check({ config = "perAngle", main, worktree, earlierHead = false }) {
  const root = await mkdtemp(path.join(os.tmpdir(), "dev-loops-merge-evidence-"));
  try {
    const dir = path.join(root, "repo");
    const linked = path.join(root, "linked");
    await mkdir(dir);
    const g = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
    g("init", "-q");
    g("config", "user.email", "t@t.t");
    g("config", "user.name", "t");
    g("config", "commit.gpgsign", "false");
    const commit = async (content) => {
      await writeFile(path.join(dir, ".devloops"), content);
      g("add", "-A");
      g("commit", "-qm", "c", "--allow-empty");
      return g("rev-parse", "HEAD");
    };
    const baseSha = await commit(CONFIGS[config].base);
    g("update-ref", "refs/remotes/origin/main", baseSha);
    g("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    const headSha = await commit(CONFIGS[config].head);
    g("checkout", "-q", baseSha);
    g("worktree", "add", "-q", "--detach", linked);

    const ledgerSha = earlierHead ? baseSha : headSha;
    for (const [checkout, provenance] of [[dir, main], [linked, worktree]]) {
      if (provenance === undefined) continue;
      const ledgerDir = path.join(checkout, "tmp", "gate-findings", "owner-repo", "pr-17");
      await mkdir(ledgerDir, { recursive: true });
      await writeFile(path.join(ledgerDir, `pre_approval_gate-${ledgerSha}.json`), JSON.stringify({ gate: "pre_approval_gate", headSha: ledgerSha, findings: [], ...(provenance ? { provenance } : {}) }));
    }

    const comment = (id, gate, nextAction) => ({
      id,
      updated_at: "2026-05-29T22:00:00Z",
      body: [`Gate review: ${gate}`, `Reviewed head SHA: ${headSha}`, "Verdict: clean", "Findings summary: none", `Next action: ${nextAction}`, "**Execution mode:** fanout_fanin", "**Size-budget outcome:** pass", "**Size-budget T1 slice:** not touched"].join("\n"),
    });
    const { env } = await writeGhStub(root, trustGhEntries([
      { assertArgs: ["pr", "view", "17"], stdout: `${JSON.stringify({ headRefOid: headSha })}\n` },
      { assertArgs: ["api", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: `${JSON.stringify([comment(1, "draft_gate", "mark ready for review"), comment(2, "pre_approval_gate", "await final human approval")])}\n` },
      { assertArgs: ["api", "repos/owner/repo/pulls/17/reviews?per_page=100"], stdout: "[]\n" },
      { assertArgs: ["api", "graphql"], stdout: `${JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } })}\n` },
    ]));
    const result = await runNode(SCRIPT, ["--repo", "owner/repo", "--pr", "17", "--base-ref-name", "main"], { cwd: dir, env: runIdFreeEnv({ ...env, DEVLOOPS_RUN_ID: "" }) });
    const payload = JSON.parse((result.code === 0 ? result.stdout : result.stderr).trim().split("\n").at(-1));
    assert.ok(payload.preMergeGateCheck, result.stderr);
    return { exit: result.code, failures: payload.preMergeGateCheck.failures.map((f) => f.replaceAll(headSha, "<head>")) };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const UNAVAILABLE = "fan-out unavailable — route to conductor";
const PREFIX = "pre_approval_gate: requireFanoutProvenance is enabled but the findings-log ledger lacks valid fan-out provenance";
const RECOVERY = "in the worktree of the round, rerun its consolidate-fanin command with --emit-plan and --ledger-out, then its gate write-findings-log command; if the emit plan is gone, run the gate round again";
const MISSING = `pre_approval_gate: requireFanoutEvidence is enabled but no findings-log ledger exists for the reviewed head (tmp/gate-findings/owner-repo/pr-17/pre_approval_gate-<head>.json); ${RECOVERY}`;
const NO_OBJECT = [
  `${PREFIX} (provenance must be an object); ${RECOVERY}; ${UNAVAILABLE}`,
  `pre_approval_gate: mandatory angle coverage is configured (pr-checklist) but the findings-log ledger records no valid fan-out provenance to verify it against; ${RECOVERY}; ${UNAVAILABLE}`,
];
const FLOOR = `${PREFIX} (need provenance.distinctReviewers >= 2, got 1); ${RECOVERY}; ${UNAVAILABLE}`;
const INCONSISTENT_REFUSALS = [
  `${PREFIX} (provenance.distinctReviewers (3) exceeds distinct recorded reviewer identities (1)); ${RECOVERY}; ${UNAVAILABLE}`,
  NO_OBJECT[1],
];
const BASE_UNITS = "pre_approval_gate: the head gates.fanout settings resolve the round's fresh angles into 2 dispatch unit(s), fewer than the 3 dispatch unit(s) the base gates.fanout settings resolve; restore the base gates.fanout settings at the PR head, or align the invoking checkout's .pi/dev-loop/defaults with the base, then rerun the gate round";
const BASE_PER_ANGLE = "pre_approval_gate: the base gates.fanout.mode is per-angle, but the ledger records one reviewer for two fresh angles or a fresh angle with no reviewer; restore the base gates.fanout.mode: per-angle at the PR head, then rerun the gate round (per-angle mode skips single-wave packing)";

const ok = { exit: 0, failures: [] };
const refused = (...failures) => ({ exit: 1, failures });

const TABLE = [
  ["no copy", {}, refused(MISSING)],
  ["a copy of an earlier head only", { main: VALID, earlierHead: true }, refused(MISSING)],
  ["a ledger without provenance", { main: NONE }, refused(...NO_OBJECT)],
  ["a ledger without provenance, then a valid copy", { main: NONE, worktree: VALID }, ok],
  ["a valid copy, then a ledger without provenance", { main: VALID, worktree: NONE }, ok],
  ["contradictory: below the floor, then valid", { main: BELOW_FLOOR, worktree: VALID }, ok],
  ["contradictory: valid, then below the floor", { main: VALID, worktree: BELOW_FLOOR }, ok],
  ["no valid copy: below the floor, then inconsistent", { main: BELOW_FLOOR, worktree: INCONSISTENT }, refused(FLOOR)],
  ["no valid copy: inconsistent, then below the floor", { main: INCONSISTENT, worktree: BELOW_FLOOR }, refused(...INCONSISTENT_REFUSALS)],
  ["fails only the base unit floor, then valid", { config: "grouped", main: BASE_UNIT_FLOOR_ONLY, worktree: BASE_UNIT_FLOOR_VALID }, ok],
  ["valid, then fails only the base unit floor", { config: "grouped", main: BASE_UNIT_FLOOR_VALID, worktree: BASE_UNIT_FLOOR_ONLY }, ok],
  ["the only copy fails only the base per-angle rule", { main: BASE_PER_ANGLE_ONLY }, refused(BASE_PER_ANGLE)],
  ["fails only the base per-angle rule, then valid", { main: BASE_PER_ANGLE_ONLY, worktree: VALID }, ok],
  ["valid, then fails only the base per-angle rule", { main: VALID, worktree: BASE_PER_ANGLE_ONLY }, ok],
  ["several failures in their order", { config: "grouped", main: SEVERAL }, refused(FLOOR, BASE_UNITS,
    `pre_approval_gate: fan-out provenance is missing mandatory angle(s): pr-checklist; keep each missing angle enabled at the PR head and rerun the gate round with that angle in it; ${UNAVAILABLE}`,
    `pre_approval_gate: fan-out provenance names angle(s) outside the configured pool: nope; ${UNAVAILABLE}`)],
];

test("the pure check asks for no approval without a clean pre_approval_gate verdict", () => {
  const evidence = { currentHeadSha: "abc1234", draftGate: { visible: true, verdict: "clean" }, preApprovalGateMarker: { visible: false } };
  const result = checkPreMergeEvidence(evidence, 0, null, null, { skipFanoutLedgerCheck: false, minReviewers: 2, approval: () => { throw new Error("approval read"); } });
  assert.deepEqual(result, { ok: false, failures: ["missing visible clean current-head pre_approval_gate comment"] });
});

test("table: the merge check's choice of a ledger copy and its refusals", async () => {
  const actual = [];
  for (const [name, row] of TABLE) actual.push([name, await check(row)]);
  assert.deepEqual(actual, TABLE.map(([name, , expected]) => [name, expected]));
}, 120_000);
