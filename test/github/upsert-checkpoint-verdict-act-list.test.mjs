import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { closeGateFindings } from "../../scripts/github/close-gate-findings.mts";
import { withPinnedJudgeClusters } from "../../scripts/github/_copilot-body-disposition.mts";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll as after, beforeAll as before, test } from "bun:test";
import { DEFAULT_TEST_PR_BODY, runIdFreeEnv, trustCommentFixtures, useGhBridge, withTempDir } from "../_helpers.mjs";
import { parseUpsertCheckpointVerdictCliArgs, renderGateReviewCommentBody, upsertCheckpointVerdict } from "../../scripts/github/upsert-checkpoint-verdict.mts";
import { writeGateFindingsLog } from "../../scripts/github/write-gate-findings-log.mts";
import { buildLogPath } from "../../scripts/github/_gate-artifact-paths.mts";
import { writeSealed } from "../../scripts/github/_gate-artifact-seal.mts";
import { buildFindingMarker, fingerprintFinding } from "../../scripts/github/_gate-finding-text.mts";
import { resolveGateArtifactTmpRoot } from "../../scripts/loop/_repo-root-resolver.mts";
import { judgePassCli } from "../../scripts/loop/judge-pass.mts";
import { copilotBodyJudgePath } from "../../scripts/github/_copilot-body-disposition.mts";
import { deliverJudge, seedJudgeSources, writeVerdictAfterPull } from "../loop/_judge-delivery-fixture.mjs";
import { secondModelResultPath } from "../../scripts/github/_second-model-review.mts";

// A judge act list drives the review verdict read from the findings ledger:
// a non-empty act list keeps the round from clean, whatever the severities.

const HEAD = "abc1234000000000000000000000000000000000";
// The repo draft gate also mandates kiss and yagni (issue 3462).
const KISS_YAGNI_CLEAN = ["kiss", "yagni"].map((angle) => ({ angle, verdict: "clean", findings: [] }));

let gitStubDir = null;
let originalPath = null;
let repoRoot = null;
before(async () => {
  // Shadow git on PATH so the cascade's execFileSync git reads stay hermetic.
  gitStubDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-act-list-gitstub-"));
  await writeFile(path.join(gitStubDir, "git"), "#!/bin/sh\n[ \"$1\" = cat-file ] && exit 1\nexit 0\n", "utf8");
  await chmod(path.join(gitStubDir, "git"), 0o755);
  originalPath = process.env.PATH;
  process.env.PATH = [gitStubDir, process.env.PATH ?? ""].filter(Boolean).join(path.delimiter);
  // The repo's own .devloops with fan-out evidence off, so these tests cover
  // only the verdict composition.
  repoRoot = await mkdtemp(path.join(os.tmpdir(), "dev-loops-act-list-repo-"));
  const real = await readFile(path.resolve(".devloops"), "utf8");
  const patched = real.replace("requireFanoutEvidence: true", "requireFanoutEvidence: false").replace("\n  draft:\n", "\n  draft:\n    maxReviewRounds: 0\n");
  assert.notEqual(patched, real);
  await writeFile(path.join(repoRoot, ".devloops"), patched, "utf8");
});
after(async () => {
  if (originalPath !== null) process.env.PATH = originalPath;
  if (gitStubDir) await rm(gitStubDir, { recursive: true, force: true });
  if (repoRoot) await rm(repoRoot, { recursive: true, force: true });
});

const finding = (severity, judgeDisposition) => ({
  severity,
  angle: "correctness",
  summary: `${severity} finding judged ${judgeDisposition}`,
  judgeDisposition,
  judgeRationale: "test rationale",
});

async function writeLedger(tempDir, { overallVerdict, verdict = overallVerdict, findings, executionMode }) {
  const ledgerPath = path.join(tempDir, "ledger.json");
  await writeFile(ledgerPath, JSON.stringify({
    repo: "owner/repo", pr: 17, gate: "draft_gate", headSha: HEAD,
    verdict, overallVerdict, loggedAt: "2026-09-23T00:00:00.000Z", findings, executionMode,
  }), "utf8");
  return ledgerPath;
}

// Answers every gh call the draft_gate ledger path makes and records posted review bodies.
const makeRunChild = (...args) => useGhBridge(stubRunChild(...args));
function stubRunChild(posted, threadNodes = [], prFiles = [], labels = undefined) {
  const prJson = JSON.stringify({
    labels, number: 17, state: "OPEN", isDraft: true, headRefOid: HEAD, body: DEFAULT_TEST_PR_BODY,
    closingIssuesReferences: [], reviews: [], statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS", name: "ci" }],
  }) + "\n";
  return async (cmd, args = [], _env, stdin = "") => {
    if (cmd === "git") return { code: 0, stdout: "", stderr: "" };
    const a = args.join(" ");
    if (a.includes("/actions/runs?head_sha=")) return { code: 0, stdout: '[{"workflow_runs":[]}]', stderr: "" };
    if (a.includes("pulls/17/reviews") && a.includes("-X POST")) {
      posted.push(String(stdin ?? ""));
      return { code: 0, stdout: '{"id":101,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-101"}\n', stderr: "" };
    }
    if (a.includes("requested_reviewers")) return { code: 0, stdout: '{"users":[],"teams":[]}\n', stderr: "" };
    if (a.includes("api") && a.includes("user")) return { code: 0, stdout: '{"login":"gate-bot"}\n', stderr: "" };
    if (a.includes("graphql") && a.includes("reviewThreads")) return { code: 0, stdout: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: threadNodes } } } } }) + "\n", stderr: "" };
    if (a.includes("graphql")) return { code: 0, stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n', stderr: "" };
    if (a.includes("issues/17/comments")) return { code: 0, stdout: "[]\n", stderr: "" };
    if (a.includes("pulls/17/reviews")) return { code: 0, stdout: "[]\n", stderr: "" };
    if (a.includes("pulls/17/files")) return { code: 0, stdout: `${JSON.stringify(prFiles)}\n`, stderr: "" };
    if (a.includes("--json") && a.includes("headRefOid") && !a.includes("state") && !a.includes("statusCheckRollup")) return { code: 0, stdout: JSON.stringify({ headRefOid: HEAD }) + "\n", stderr: "" };
    if (a.includes("--json") && a.includes("files") && !a.includes("statusCheckRollup")) return { code: 0, stdout: "src/db.mjs\n", stderr: "" };
    if (a.includes("--json")) return { code: 0, stdout: prJson, stderr: "" };
    return { code: 0, stdout: "{}\n", stderr: "" };
  };
}

async function post(ledgerPath, verdict, high = 0, reason = "act list test", wrap = (run) => run, labels = undefined) {
  const args = [
    "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", HEAD,
    "--findings-summary", "act list test", "--findings-ledger", ledgerPath,
    "--next-action", "follow the verdict", "--inline-reason", reason,
    "--findings-severity-counts", JSON.stringify({ high, medium: high ? 0 : 1, low: high ? 0 : 1, question: 0, nit: 0 }),
  ];
  if (verdict) args.push("--verdict", verdict);
  const posted = [];
  try {
    const result = await upsertCheckpointVerdict(parseUpsertCheckpointVerdictCliArgs(args), {
      env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot, runChild: wrap(makeRunChild(posted, [], [], labels)),
    });
    return { result, body: posted.join("\n") };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

test("a posted draft_gate verdict holds the second-model line of the head's stored result", async () => {
  const resultPath = secondModelResultPath({ tmpRoot: path.join(repoRoot, "tmp"), repo: "owner/repo", pr: 17, headSha: HEAD });
  await mkdir(path.dirname(resultPath), { recursive: true });
  await writeFile(resultPath, JSON.stringify({ repo: "owner/repo", pr: 17, headSha: HEAD, status: "completed", reason: null, elapsedSeconds: 4, findings: [] }));
  try {
    await withTempDir(async (tempDir) => {
      const ledgerPath = await writeLedger(tempDir, { overallVerdict: "clean", findings: [finding("medium", "reject")] });
      const derived = await post(ledgerPath, undefined, 0, undefined, undefined, [{ name: "gate:adversarial" }]);
      assert.equal(derived.error, undefined);
      assert.match(derived.body, /\*\*Second model:\*\* completed, 0 finding\(s\), 4s/);
      const unlabeled = await post(ledgerPath, undefined, 0, undefined, undefined, []);
      assert.equal(unlabeled.error, undefined);
      assert.match(unlabeled.body, /\*\*Verdict:\*\*/);
      assert.doesNotMatch(unlabeled.body, /Second model/);
      const unreadable = await post(ledgerPath, undefined, 0, undefined, (run) => async (cmd, args = [], ...rest) => (
        args.join(" ").includes("baseRefOid,labels") ? { code: 1, stdout: "", stderr: "boom" } : run(cmd, args, ...rest)
      ));
      assert.equal(unreadable.error, undefined);
      assert.match(unreadable.body, /\*\*Second model:\*\* completed/);
    }, { prefix: "dev-loops-act-list-second-model-" });
  } finally {
    await rm(resultPath, { force: true });
  }
});

test("medium and low findings with one judged act derive findings_present and refuse an explicit clean", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeLedger(tempDir, { overallVerdict: "clean", findings: [finding("medium", "act"), finding("low", "reject")] });
    const derived = await post(ledgerPath);
    assert.equal(derived.error, undefined);
    assert.match(derived.body, /\*\*Verdict:\*\* findings_present/);
    const explicitClean = await post(ledgerPath, "clean");
    assert.match(explicitClean.error, /--verdict "clean"/);
    assert.match(explicitClean.error, /"findings_present"/);
    assert.match(explicitClean.error, /severity overallVerdict "clean" is composed with 1 open judge act item\(s\) \(ADR 0089\)/);
    const explicitFindings = await post(ledgerPath, "findings_present");
    assert.equal(explicitFindings.error, undefined);
  }, { prefix: "dev-loops-act-list-act-" });
});

test("medium and low findings all rejected or deferred derive clean", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeLedger(tempDir, { overallVerdict: "clean", findings: [finding("medium", "reject"), finding("low", "defer")] });
    const derived = await post(ledgerPath);
    assert.equal(derived.error, undefined);
    assert.match(derived.body, /\*\*Verdict:\*\* clean/);
    assert.equal((await post(ledgerPath, "clean")).error, undefined);
  }, { prefix: "dev-loops-act-list-clean-" });
});

test("3056: an open human-decision record refuses a clean post whose ledger holds no pending item and only a deferred act item", async () => {
  const specDigest = `sha256:${"d".repeat(64)}`;
  const recordPath = path.join(repoRoot, "tmp", "gate-human-decisions", "owner-repo", "pr-17", `draft_gate-${"9".repeat(40)}.json`);
  await mkdir(path.dirname(recordPath), { recursive: true });
  await writeFile(recordPath, JSON.stringify({ repo: "owner/repo", pr: 17, gate: "draft_gate", headSha: "9".repeat(40), specDigest, findings: [{ fingerprint: "f".repeat(16), rationale: "undecidable row" }] }));
  try {
    await withTempDir(async (tempDir) => {
      const act = finding("medium", "act");
      const ledgerPath = path.join(tempDir, "ledger.json");
      const focusPath = path.join(tempDir, "focus.json");
      await writeFile(focusPath, JSON.stringify({ items: [{ fingerprint: fingerprintFinding(act), decision: "defer" }] }));
      const postWithFocus = async (digest) => {
        await writeFile(ledgerPath, JSON.stringify({ repo: "owner/repo", pr: 17, gate: "draft_gate", headSha: HEAD, verdict: "findings_present", overallVerdict: "findings_present", loggedAt: "2026-09-23T00:00:00.000Z", findings: [act], specAuthority: { specDigest: digest } }));
        const posted = [];
        const args = ["--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", HEAD, "--findings-summary", "s", "--findings-ledger", ledgerPath, "--next-action", "go", "--inline-reason", "r",
          "--findings-severity-counts", JSON.stringify({ high: 0, medium: 1, low: 0, question: 0, nit: 0 }), "--verdict", "clean", "--operator-focus-file", focusPath];
        try {
          await upsertCheckpointVerdict(parseUpsertCheckpointVerdictCliArgs(args), { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot, runChild: makeRunChild(posted) });
          return { posted };
        } catch (error) {
          return { posted, error };
        }
      };
      const refused = await postWithFocus(specDigest);
      assert.match(refused.error.message, /SPEC-AUTHORITY-HUMAN-DECISION-LAST-RESORT\); no clean verdict is posted\. draft_gate at 9{40}/);
      assert.match(refused.error.recovery, /^operator: answer the decision/);
      assert.equal(refused.posted.length, 0);
      // An answered spec has another digest, so the record is inert.
      assert.equal((await postWithFocus(`sha256:${"e".repeat(64)}`)).error, undefined);
    }, { prefix: "dev-loops-act-list-open-decision-" });
  } finally {
    await rm(recordPath, { force: true });
  }
});

test("3 low findings deferred and 1 nit rejected derive clean (ADR 0188)", async () => {
  await withTempDir(async (tempDir) => {
    const findings = [finding("low", "defer"), finding("low", "defer"), finding("low", "defer"), finding("nit", "reject")];
    const ledgerPath = await writeLedger(tempDir, { overallVerdict: "findings_present", findings });
    const derived = await post(ledgerPath);
    assert.equal(derived.error, undefined);
    assert.match(derived.body, /\*\*Verdict:\*\* clean/);
  }, { prefix: "dev-loops-act-list-lownit-" });
});

test("a ledger without overallVerdict refuses an explicit clean over an open act item", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeLedger(tempDir, { overallVerdict: undefined, verdict: "findings_present", findings: [finding("medium", "act"), finding("low", "reject")] });
    const explicitClean = await post(ledgerPath, "clean");
    assert.match(explicitClean.error, /--verdict "clean"/);
    assert.match(explicitClean.error, /1 open judge act item\(s\)/);
    assert.match(explicitClean.error, /GATE-COMMENT-VERDICT-VALUES, skills\/docs\/gate-review-comment-contract\.md/);
    assert.match(explicitClean.error, /\[medium\] medium finding judged act/);
    assert.equal((await post(ledgerPath, "findings_present")).error, undefined);
  }, { prefix: "dev-loops-act-list-bare-" });
});

test("a high finding judged reject posts clean over a fan-in findings_present verdict", async () => {
  await withTempDir(async (tempDir) => {
    // The consolidator's blockCleanOnFindingSeverities floor made the fan-in verdict findings_present; the judge's empty act list wins.
    const ledgerPath = await writeLedger(tempDir, { overallVerdict: "findings_present", findings: [finding("high", "reject")] });
    const derived = await post(ledgerPath, undefined, 1);
    assert.equal(derived.error, undefined);
    assert.match(derived.body, /\*\*Verdict:\*\* clean/);
    assert.equal((await post(ledgerPath, "clean", 1)).error, undefined);
    assert.match((await post(ledgerPath, "findings_present", 1)).error, /--verdict "findings_present"/);
  }, { prefix: "dev-loops-act-list-high-" });
});

test("a fully judged rejected high posts clean on the sanctioned ledger plus --findings-json shape", async () => {
  await withTempDir(async (tempDir) => {
    const high = finding("high", "reject");
    const ledgerPath = await writeLedger(tempDir, { overallVerdict: "findings_present", findings: [high] });
    const jsonPath = path.join(tempDir, "findings.json");
    await writeFile(jsonPath, JSON.stringify([{ angle: "correctness", findings: [high] }]), "utf8");
    const args = [
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", HEAD,
      "--findings-summary", "act list test", "--findings-ledger", ledgerPath, "--findings-json", jsonPath,
      "--next-action", "follow the verdict", "--inline-reason", "act list test",
      "--findings-severity-counts", JSON.stringify({ high: 1, medium: 0, low: 0, question: 0, nit: 0 }),
    ];
    const posted = [];
    await upsertCheckpointVerdict(parseUpsertCheckpointVerdictCliArgs(args), {
      env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot, runChild: makeRunChild(posted),
    });
    assert.match(posted.join("\n"), /\*\*Verdict:\*\* clean/);
  }, { prefix: "dev-loops-act-list-high-json-" });
});

test("a judged ledger with a sole rejected high posts clean when --findings-json is the unjudged fan-in --out shape", async () => {
  await withTempDir(async (tempDir) => {
    const high = finding("high", "reject");
    const ledgerPath = await writeLedger(tempDir, { overallVerdict: "findings_present", findings: [high] });
    const jsonPath = path.join(tempDir, "findings.json");
    const { judgeDisposition: _omit, ...unjudged } = high;
    await writeFile(jsonPath, JSON.stringify([{ angle: "correctness", findings: [unjudged] }]), "utf8");
    const args = [
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", HEAD,
      "--findings-summary", "act list test", "--findings-ledger", ledgerPath, "--findings-json", jsonPath,
      "--next-action", "follow the verdict", "--inline-reason", "act list test", "--verdict", "clean",
      "--findings-severity-counts", JSON.stringify({ high: 1, medium: 0, low: 0, question: 0, nit: 0 }),
    ];
    const posted = [];
    await upsertCheckpointVerdict(parseUpsertCheckpointVerdictCliArgs(args), {
      env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot, runChild: makeRunChild(posted),
    });
    assert.match(posted.join("\n"), /\*\*Verdict:\*\* clean/);
  }, { prefix: "dev-loops-act-list-unjudged-dup-" });
});

test("an empty ledger with a judged rejected high in --findings-json posts clean without a severity-floor refusal", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeLedger(tempDir, { overallVerdict: "findings_present", findings: [] });
    const jsonPath = path.join(tempDir, "findings.json");
    await writeFile(jsonPath, JSON.stringify([{ angle: "correctness", findings: [finding("high", "reject")] }]), "utf8");
    const args = [
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", HEAD,
      "--findings-summary", "act list test", "--findings-ledger", ledgerPath, "--findings-json", jsonPath,
      "--next-action", "follow the verdict", "--inline-reason", "act list test",
      "--findings-severity-counts", JSON.stringify({ high: 1, medium: 0, low: 0, question: 0, nit: 0 }),
    ];
    const posted = [];
    await upsertCheckpointVerdict(parseUpsertCheckpointVerdictCliArgs(args), {
      env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot, runChild: makeRunChild(posted),
    });
    assert.match(posted.join("\n"), /\*\*Verdict:\*\* clean/);
  }, { prefix: "dev-loops-act-list-empty-ledger-high-" });
});

test("--findings-json without a ledger refuses an explicit clean over an open act item", async () => {
  await withTempDir(async (tempDir) => {
    const jsonPath = path.join(tempDir, "findings.json");
    await writeFile(jsonPath, JSON.stringify([{ angle: "correctness", findings: [finding("low", "act")] }]), "utf8");
    const args = [
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", HEAD,
      "--findings-json", jsonPath, "--next-action", "follow the verdict", "--inline-reason", "act list test",
      "--findings-severity-counts", JSON.stringify({ high: 0, medium: 0, low: 1, question: 0, nit: 0 }), "--verdict", "clean",
    ];
    await assert.rejects(
      () => upsertCheckpointVerdict(parseUpsertCheckpointVerdictCliArgs(args), {
        env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot, runChild: makeRunChild([]),
      }),
      /--verdict "clean".*1 open judge act item\(s\) in --findings-json.*GATE-COMMENT-VERDICT-VALUES.*\[low\] low finding judged act/s,
    );
  }, { prefix: "dev-loops-act-list-json-" });
});

test("--findings-json without a ledger fails closed on a judgeDisposition outside act/defer/reject", async () => {
  await withTempDir(async (tempDir) => {
    const jsonPath = path.join(tempDir, "findings.json");
    await writeFile(jsonPath, JSON.stringify([{ angle: "correctness", findings: [finding("low", "bogus")] }]), "utf8");
    const args = [
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", HEAD,
      "--findings-json", jsonPath, "--next-action", "follow the verdict", "--inline-reason", "act list test",
      "--findings-severity-counts", JSON.stringify({ high: 0, medium: 0, low: 1, question: 0, nit: 0 }), "--verdict", "clean",
    ];
    await assert.rejects(
      () => upsertCheckpointVerdict(parseUpsertCheckpointVerdictCliArgs(args), {
        env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot, runChild: makeRunChild([]),
      }),
      /\[low\] low finding judged bogus" carries judgeDisposition "bogus" outside act\/defer\/reject/,
    );
  }, { prefix: "dev-loops-act-list-json-bogus-" });
});

// A nested finding with an empty summary normalizes to an unparseable marker
// that drops judgeDisposition, so the act-list checks must read the raw entry.
async function postUnparseableJson(tempDir, judgeDisposition) {
  const jsonPath = path.join(tempDir, "findings.json");
  await writeFile(jsonPath, JSON.stringify([{ angle: "correctness", findings: [{ severity: "low", summary: "", judgeDisposition }] }]), "utf8");
  const args = [
    "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", HEAD,
    "--findings-json", jsonPath, "--next-action", "follow the verdict", "--inline-reason", "act list test",
    "--findings-severity-counts", JSON.stringify({ high: 0, medium: 0, low: 1, question: 0, nit: 0 }), "--verdict", "clean",
  ];
  return upsertCheckpointVerdict(parseUpsertCheckpointVerdictCliArgs(args), {
    env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot, runChild: makeRunChild([]),
  });
}

test("--findings-json without a ledger refuses an explicit clean over a nested unparseable finding judged act", async () => {
  await withTempDir(async (tempDir) => {
    await assert.rejects(() => postUnparseableJson(tempDir, "act"), /--verdict "clean".*1 open judge act item\(s\).*\[low\] \(unparseable\)/s);
  }, { prefix: "dev-loops-act-list-json-unparseable-" });
});

test("--findings-json without a ledger fails closed on a nested unparseable finding with a bogus judgeDisposition", async () => {
  await withTempDir(async (tempDir) => {
    await assert.rejects(() => postUnparseableJson(tempDir, "bogus"), /\[low\] \(unparseable\)" carries judgeDisposition "bogus" outside act\/defer\/reject/);
  }, { prefix: "dev-loops-act-list-json-unparseable-bogus-" });
});

// A durable log written before the judge pass carries no judgeDisposition.
const preJudgeFinding = { severity: "medium", angle: "correctness", summary: "pre-judge finding" };

async function postWithJson(ledgerPath, jsonPath, extra = []) {
  const args = [
    "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", HEAD,
    "--findings-ledger", ledgerPath, "--findings-json", jsonPath, "--findings-summary", "act list test",
    "--next-action", "follow the verdict", "--inline-reason", "act list test",
    "--findings-severity-counts", JSON.stringify({ high: 0, medium: 1, low: 0, question: 0, nit: 0 }), ...extra,
  ];
  const posted = [];
  try {
    await upsertCheckpointVerdict(parseUpsertCheckpointVerdictCliArgs(args), {
      env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot, runChild: makeRunChild(posted),
    });
    return { body: posted.join("\n") };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

test("a ledger with an unjudged durable log plus an enriched --findings-json with an act item derives findings_present", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeLedger(tempDir, { overallVerdict: "clean", findings: [preJudgeFinding] });
    const jsonPath = path.join(tempDir, "enriched.json");
    await writeFile(jsonPath, JSON.stringify([{ angle: "correctness", findings: [finding("medium", "act")] }]), "utf8");
    const derived = await postWithJson(ledgerPath, jsonPath);
    assert.equal(derived.error, undefined);
    assert.match(derived.body, /\*\*Verdict:\*\* findings_present/);
    assert.match((await postWithJson(ledgerPath, jsonPath, ["--verdict", "clean"])).error, /--verdict "clean".*1 open judge act item\(s\)/s);
    assert.equal((await postWithJson(ledgerPath, jsonPath, ["--verdict", "findings_present"])).error, undefined);
  }, { prefix: "dev-loops-act-list-enriched-" });
});

test("a fan-out round whose ledger findings carry no judgeDisposition is refused without an enriched source", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeLedger(tempDir, { overallVerdict: "clean", findings: [preJudgeFinding] });
    const args = [
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", HEAD,
      "--findings-ledger", ledgerPath, "--findings-summary", "act list test", "--execution-mode", "fanout_fanin",
      "--next-action", "follow the verdict",
      "--findings-severity-counts", JSON.stringify({ high: 0, medium: 1, low: 0, question: 0, nit: 0 }),
    ];
    await assert.rejects(
      () => upsertCheckpointVerdict(parseUpsertCheckpointVerdictCliArgs(args), {
        env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot, runChild: makeRunChild([]),
      }),
      /1 finding\(s\) with no judgeDisposition, so the judge act list is unknown/,
    );
  }, { prefix: "dev-loops-act-list-unjudged-" });
});

// The ledger's own executionMode (written by write-gate-findings-log) triggers the refusal without --execution-mode.
const unjudgedLedgerMsg = /1 finding\(s\) with no judgeDisposition, so the judge act list is unknown/;

test("a fan-out ledger with unjudged findings refuses a --findings-json that does not cover the unjudged findings", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeLedger(tempDir, { overallVerdict: "clean", findings: [preJudgeFinding], executionMode: "fanout_fanin" });
    const nonEnriched = path.join(tempDir, "non-enriched.json");
    await writeFile(nonEnriched, JSON.stringify([{ angle: "correctness", findings: [preJudgeFinding] }]), "utf8");
    assert.match((await postWithJson(ledgerPath, nonEnriched)).error, unjudgedLedgerMsg);
    const nonAct = path.join(tempDir, "non-act.json");
    await writeFile(nonAct, JSON.stringify([{ angle: "correctness", findings: [{ ...preJudgeFinding, summary: "other", judgeDisposition: "reject" }] }]), "utf8");
    assert.match((await postWithJson(ledgerPath, nonAct)).error, unjudgedLedgerMsg);
  }, { prefix: "dev-loops-act-list-ledger-mode-refuse-" });
});

test("a fan-out ledger plus a judge-enriched --findings-json with an act item derives findings_present", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeLedger(tempDir, { overallVerdict: "clean", findings: [preJudgeFinding], executionMode: "fanout_fanin" });
    const jsonPath = path.join(tempDir, "enriched.json");
    // Under fanout_fanin the --findings-json is the full per-angle input, covering every mandatory angle.
    await writeFile(jsonPath, JSON.stringify([
      { angle: "correctness", findings: [{ ...preJudgeFinding, judgeDisposition: "act", judgeRationale: "r" }] },
      { angle: "pr-description", verdict: "clean", findings: [] },
      { angle: "holistic", verdict: "clean", findings: [] },
      { angle: "kiss", verdict: "clean", findings: [] },
      { angle: "yagni", verdict: "clean", findings: [] },
    ]), "utf8");
    const derived = await postWithJson(ledgerPath, jsonPath, ["--execution-mode", "fanout_fanin"]);
    assert.equal(derived.error, undefined);
    assert.match(derived.body, /\*\*Verdict:\*\* findings_present/);
    const inline = await postWithJson(ledgerPath, jsonPath);
    assert.equal(inline.error, undefined);
    assert.match(inline.body, /\*\*Verdict:\*\* findings_present/);
  }, { prefix: "dev-loops-act-list-ledger-mode-enriched-" });
});

test("a fan-out ledger with no --execution-mode flag refuses unjudged findings", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeLedger(tempDir, { overallVerdict: "clean", findings: [preJudgeFinding], executionMode: "fanout_fanin" });
    assert.match((await post(ledgerPath)).error, unjudgedLedgerMsg);
  }, { prefix: "dev-loops-act-list-ledger-mode-" });
});

test("a fan-out ledger with unjudged findings and a same-summary defer-judged --findings-json (padded ledger summary) posts clean", async () => {
  await withTempDir(async (tempDir) => {
    const padded = { ...preJudgeFinding, summary: "  pre-judge finding  " };
    const ledgerPath = await writeLedger(tempDir, { overallVerdict: "clean", findings: [padded], executionMode: "fanout_fanin" });
    const jsonPath = path.join(tempDir, "deferred.json");
    await writeFile(jsonPath, JSON.stringify([{ angle: "correctness", findings: [{ ...preJudgeFinding, judgeDisposition: "defer", judgeRationale: "r" }] }, { angle: "pr-description", verdict: "clean", findings: [] }, { angle: "holistic", verdict: "clean", findings: [] }, ...KISS_YAGNI_CLEAN]), "utf8");
    const derived = await postWithJson(ledgerPath, jsonPath);
    assert.equal(derived.error, undefined);
    assert.match(derived.body, /\*\*Verdict:\*\* clean/);
  }, { prefix: "dev-loops-act-list-ledger-mode-defer-" });
});

test("a ledger with a drifted executionMode is rejected at read", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeLedger(tempDir, { overallVerdict: "clean", findings: [preJudgeFinding], executionMode: "fanout_fanin " });
    assert.match((await post(ledgerPath)).error, /"executionMode" must be "inline_single_agent" or "fanout_fanin"/);
  }, { prefix: "dev-loops-act-list-ledger-mode-drift-" });
});

test("a review-gate post over an unjudged fan-out ledger is not refused for missing judgeDisposition", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = path.join(tempDir, "review-ledger.json");
    await writeFile(ledgerPath, JSON.stringify({
      repo: "owner/repo", pr: 17, gate: "review", headSha: HEAD, verdict: "clean", overallVerdict: "clean",
      loggedAt: "2026-09-23T00:00:00.000Z", findings: [preJudgeFinding], executionMode: "fanout_fanin",
    }), "utf8");
    const args = [
      "--repo", "owner/repo", "--pr", "17", "--gate", "review", "--head-sha", HEAD, "--submit", "comment",
      "--inline-reason", "review gate runs no judge", "--judge-spec-source", "none",
      "--findings-ledger", ledgerPath, "--findings-summary", "act list test", "--next-action", "follow the verdict",
      "--findings-severity-counts", JSON.stringify({ high: 0, medium: 1, low: 0, question: 0, nit: 0 }),
    ];
    let message = "";
    try {
      await upsertCheckpointVerdict(parseUpsertCheckpointVerdictCliArgs(args), {
        env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot, runChild: makeRunChild([]),
      });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    assert.equal(message, "");
    assert.doesNotMatch(message, unjudgedLedgerMsg);
    assert.doesNotMatch(message, /--inline-reason is required/);
  }, { prefix: "dev-loops-act-list-review-gate-" });
});

test("a fan-out ledger with no --execution-mode is not refused as an inline post under requireFanoutEvidence", async () => {
  await withTempDir(async (tempDir) => {
    const strictRoot = path.join(tempDir, "strict-repo");
    await mkdir(strictRoot);
    await writeFile(path.join(strictRoot, ".devloops"), await readFile(path.resolve(".devloops"), "utf8"), "utf8");
    const ledgerPath = await writeLedger(tempDir, { overallVerdict: "clean", findings: [preJudgeFinding], executionMode: "fanout_fanin" });
    const args = [
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", HEAD,
      "--findings-ledger", ledgerPath, "--findings-summary", "act list test", "--next-action", "follow the verdict",
      "--inline-reason", "parser default needs a reason",
      "--findings-severity-counts", JSON.stringify({ high: 0, medium: 1, low: 0, question: 0, nit: 0 }),
    ];
    let message = "";
    try {
      await upsertCheckpointVerdict(parseUpsertCheckpointVerdictCliArgs(args), {
        env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot: strictRoot, runChild: makeRunChild([]),
      });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    // The only refusal is the unjudged-ledger one; the inline-post refusal never fires.
    assert.match(message, unjudgedLedgerMsg);
    assert.doesNotMatch(message, /Cannot post a inline_single_agent/);
  }, { prefix: "dev-loops-act-list-real-config-" });
});

test("a review-gate ledger with fan-in findings_present and a sole rejected high posts clean with the no-change-requested next action", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = path.join(tempDir, "review-ledger.json");
    await writeFile(ledgerPath, JSON.stringify({
      repo: "owner/repo", pr: 17, gate: "review", headSha: HEAD, verdict: "findings_present", overallVerdict: "findings_present",
      loggedAt: "2026-09-23T00:00:00.000Z", findings: [finding("high", "reject")],
    }), "utf8");
    const args = [
      "--repo", "owner/repo", "--pr", "17", "--gate", "review", "--head-sha", HEAD, "--submit", "comment",
      "--inline-reason", "review gate judged", "--judge-spec-source", "pr_body",
      "--findings-ledger", ledgerPath, "--findings-summary", "act list test", "--next-action", "follow the verdict",
      "--findings-severity-counts", JSON.stringify({ high: 1, medium: 0, low: 0, question: 0, nit: 0 }),
    ];
    const posted = [];
    await upsertCheckpointVerdict(parseUpsertCheckpointVerdictCliArgs(args), {
      env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot, runChild: makeRunChild(posted),
    });
    const body = posted.join("\n");
    assert.match(body, /\*\*Verdict:\*\* clean/);
    assert.match(body, /no change requested/);
  }, { prefix: "dev-loops-act-list-review-reject-high-" });
});

test("a partly judged ledger keeps the fan-in verdict: an unjudged high never composes clean", async () => {
  await withTempDir(async (tempDir) => {
    const unjudgedHigh = { severity: "high", angle: "correctness", summary: "high finding with no judge disposition" };
    const ledgerPath = await writeLedger(tempDir, { overallVerdict: "findings_present", findings: [unjudgedHigh, finding("low", "reject")] });
    const derived = await post(ledgerPath, undefined, 1);
    assert.equal(derived.error, undefined);
    assert.match(derived.body, /\*\*Verdict:\*\* findings_present/);
    const explicitClean = await post(ledgerPath, "clean", 1);
    assert.match(explicitClean.error, /--verdict "clean"/);
  }, { prefix: "dev-loops-act-list-mixed-" });
});

test("an extra unjudged high in --findings-json keeps the severity guards active over a fully judged ledger", async () => {
  await withTempDir(async (tempDir) => {
    const judged = finding("low", "reject");
    const ledgerPath = await writeLedger(tempDir, { overallVerdict: "clean", findings: [judged] });
    const jsonPath = path.join(tempDir, "findings.json");
    await writeFile(jsonPath, JSON.stringify([{ angle: "correctness", findings: [judged, { severity: "high", summary: "unjudged extra high" }] }]), "utf8");
    const args = [
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", HEAD,
      "--findings-summary", "act list test", "--findings-ledger", ledgerPath, "--findings-json", jsonPath,
      "--next-action", "follow the verdict", "--inline-reason", "act list test", "--verdict", "clean",
      "--findings-severity-counts", JSON.stringify({ high: 0, medium: 0, low: 1, question: 0, nit: 0 }),
    ];
    await assert.rejects(
      () => upsertCheckpointVerdict(parseUpsertCheckpointVerdictCliArgs(args), {
        env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot, runChild: makeRunChild([]),
      }),
      /blocking severities \[high\]/,
    );
  }, { prefix: "dev-loops-act-list-extra-high-" });
});

// ADR 0183: a JSON finding matches a judged ledger finding by fingerprint (first file plus normalized summary) only.
const duplicateForms = [
  { name: "same first file and summary", ledger: { files: ["src/a.mjs"] }, json: { files: ["src/a.mjs"] }, refused: false },
  { name: "same summary, different file", ledger: { files: ["src/a.mjs"] }, json: { files: ["src/b.mjs"] }, refused: true },
  { name: "no files and the same summary", ledger: {}, json: {}, refused: false },
  { name: "same clusterId only", ledger: { files: ["src/a.mjs"], clusterId: 1 }, json: { files: ["src/b.mjs"], clusterId: 1, summary: "other summary" }, refused: true },
];
for (const form of duplicateForms) {
  test(`an unjudged high with ${form.name} ${form.refused ? "keeps the severity guards active" : "is a judged ledger duplicate"}`, async () => {
    await withTempDir(async (tempDir) => {
      const judged = { ...finding("medium", "reject"), ...form.ledger };
      const ledgerPath = await writeLedger(tempDir, { overallVerdict: "clean", findings: [judged] });
      const jsonPath = path.join(tempDir, "findings.json");
      const { judgeDisposition: _omit, judgeRationale: _omit2, ...unjudged } = { ...judged, severity: "high", ...form.json };
      await writeFile(jsonPath, JSON.stringify([{ angle: "correctness", findings: [unjudged] }]), "utf8");
      const args = [
        "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", HEAD,
        "--findings-summary", "act list test", "--findings-ledger", ledgerPath, "--findings-json", jsonPath,
        "--next-action", "follow the verdict", "--inline-reason", "act list test", "--verdict", "clean",
        "--findings-severity-counts", JSON.stringify({ high: 1, medium: 0, low: 0, question: 0, nit: 0 }),
      ];
      const run = () => upsertCheckpointVerdict(parseUpsertCheckpointVerdictCliArgs(args), {
        env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot, runChild: makeRunChild([]),
      });
      if (form.refused) await assert.rejects(run, /blocking severities \[high\]/);
      else await run();
    }, { prefix: "dev-loops-act-list-dup-form-" });
  });
}

for (const { name, jsonFile, refused } of [
  { name: "a judge-rejected --findings-json finding on another file does not cover an unjudged ledger finding", jsonFile: "src/a.mjs", refused: true },
  { name: "a judge-rejected --findings-json finding on the same file covers the unjudged ledger finding", jsonFile: "src/b.mjs", refused: false },
]) {
  test(name, async () => {
    await withTempDir(async (tempDir) => {
      const ledgerFinding = { severity: "high", angle: "correctness", summary: "shared summary", files: ["src/b.mjs"] };
      const ledgerPath = await writeLedger(tempDir, { overallVerdict: "findings_present", findings: [ledgerFinding], executionMode: "fanout_fanin" });
      const jsonPath = path.join(tempDir, "rejected.json");
      await writeFile(jsonPath, JSON.stringify([{ angle: "correctness", findings: [{ severity: "high", angle: "correctness", summary: "shared summary", file: jsonFile, judgeDisposition: "reject", judgeRationale: "r" }] }, { angle: "pr-description", verdict: "clean", findings: [] }, { angle: "holistic", verdict: "clean", findings: [] }, ...KISS_YAGNI_CLEAN]), "utf8");
      const out = await postWithJson(ledgerPath, jsonPath, ["--verdict", "clean"]);
      if (refused) assert.match(out.error, unjudgedLedgerMsg);
      else assert.equal(out.error, undefined);
    }, { prefix: "dev-loops-act-list-fingerprint-" });
  });
}

// The 3297 order: fan-in, emit and pull the judge, judge-pass --ledger-out, then the durable log from that file, then the poster.
async function postAfterJudgePassLedgerOut(tempDir, { copilotBody, coerce, tamper, unseal }) {
  const tmp = path.join(tempDir, "tmp");
  await writeFile(path.join(tempDir, ".devloops"), await readFile(path.join(repoRoot, ".devloops"), "utf8"), "utf8"); // the writer must see the same mandatory angles as the poster
  const contextDir = path.join(tmp, "gate-context", "owner-repo", "pr-17");
  await mkdir(contextDir, { recursive: true });
  await writeFile(path.join(contextDir, `draft_gate-${HEAD}.emit-plan.json`), JSON.stringify({ ok: true, repo: "owner/repo", pr: 17, gate: "draft_gate", headSha: HEAD, roundId: "r2000-aa", count: 4, units: [{ angles: ["pr-description"], group: null }, { angles: ["holistic"], group: null }, { angles: ["kiss"], group: null }, { angles: ["yagni"], group: null }] }), "utf8");
  await writeFile(path.join(contextDir, `draft_gate-${HEAD}.fanin-ledger.json`), JSON.stringify({ overallVerdict: "findings_present", findings: [], provenance: { distinctReviewers: 4, perAngle: [{ angle: "pr-description", reviewer: "review-a" }, { angle: "holistic", reviewer: "review-b" }, { angle: "kiss", reviewer: "review-b-k" }, { angle: "yagni", reviewer: "review-b-y" }] } }), "utf8");
  const raw = [{ severity: "medium", angle: "holistic", summary: "medium finding", clusterId: 0 }, { severity: "low", angle: "holistic", summary: "low finding", clusterId: 1 }];
  await writeFile(path.join(tempDir, "ledger.json"), JSON.stringify({ overallVerdict: "findings_present", findings: raw }), "utf8");
  if (copilotBody) {
    const bodyPath = copilotBodyJudgePath({ tmpRoot: tmp, repo: "owner/repo", pr: 17, headSha: HEAD });
    await mkdir(path.dirname(bodyPath), { recursive: true });
    await writeFile(bodyPath, JSON.stringify({ angle: "copilot-body", findings: [{ severity: "medium", summary: "Copilot body defect", recommendation: "fix it" }] }), "utf8");
  }
  const sources = await seedJudgeSources(tempDir, { repo: "owner/repo", pr: 17, gate: "draft_gate", headSha: HEAD, findingsFile: "./ledger.json" });
  const { plan, receiptTmpRoot } = await deliverJudge(tempDir, sources);
  const disposed = (index, disposition) => ({ index, disposition, title: "t", detail: "d", fix: "f", reason: "r", rationale: "in scope" });
  const dispositions = [disposed(0, "act"), disposed(1, "reject"), ...(copilotBody ? [disposed(2, "act")] : [])];
  await writeVerdictAfterPull(plan.workOrder.outputRefs[0], Buffer.from(JSON.stringify({ headSha: HEAD, scopeDrift: { verdict: "within_scope", rationale: "ok", driftedAreas: [] }, dispositions })));
  const ledgerOut = path.join(tempDir, "enriched.json");
  await judgePassCli({ repo: "owner/repo", pr: "17", gate: "draft_gate", headSha: HEAD, findingsFile: "./ledger.json", judgePlan: plan.planPath, judgeVerdict: plan.workOrder.outputRefs[0], ledgerOut }, { repoRoot: tempDir, receiptTmpRoot });
  // A bridge coercion (a rejection judge-pass applied after the verdict) and a Copilot follow-up target must survive the writer.
  if (coerce) {
    const bridged = JSON.parse(await readFile(ledgerOut, "utf8"));
    bridged.findings[0].judgeDisposition = "reject";
    if (copilotBody) bridged.findings[2].followUpIssueNumber = 99;
    await writeSealed(ledgerOut, JSON.stringify(bridged));
  }
  if (tamper) {
    const edited = JSON.parse(await readFile(ledgerOut, "utf8"));
    edited.findings[1].judgeDisposition = "act";
    await writeFile(ledgerOut, JSON.stringify(edited), "utf8");
  }
  if (unseal) await rm(`${ledgerOut}.seal`);
  const written = await writeGateFindingsLog({ repo: "owner/repo", pr: 17, gate: "draft_gate", headSha: HEAD, findingsFile: ledgerOut, judgeVerdict: plan.workOrder.outputRefs[0], tmpRoot: tmp, contextTmpRoot: tmp }, { repoRoot: tempDir });
  return { written, posted: await post(written.path) };
}

for (const { name, copilotBody } of [
  { name: "3297: the fanout order (judge-pass --ledger-out, then the writer, then the poster) posts without a rewrite", copilotBody: false },
  { name: "3297: the same order over a Copilot-pinned round does not append the Copilot cluster twice", copilotBody: true },
]) {
  test(name, async () => {
    await withTempDir(async (tempDir) => {
      const { written, posted } = await postAfterJudgePassLedgerOut(tempDir, { copilotBody });
      const log = JSON.parse(await readFile(written.path, "utf8"));
      assert.equal(log.findings.length, copilotBody ? 3 : 2);
      assert.equal(posted.error, undefined);
      assert.match(posted.body, /\*\*Verdict:\*\* findings_present/);
    }, { prefix: "dev-loops-act-list-new-order-" });
  });
}

test("3297: the writer drops a non-re-derivable bridge rejection and keeps the Copilot follow-up target", async () => {
  await withTempDir(async (tempDir) => {
    const { written } = await postAfterJudgePassLedgerOut(tempDir, { copilotBody: true, coerce: true });
    const log = JSON.parse(await readFile(written.path, "utf8"));
    assert.equal(log.findings[0].judgeDisposition, "act");
    assert.equal(log.findings[2].followUpIssueNumber, 99);
    assert.equal(log.findings.length, 3);
  }, { prefix: "dev-loops-act-list-coerce-" });
});

// 3651: the detector names the clean post for an all-declined act list; the poster must accept it, and only for a decline of this head's round.
async function postCleanOverDeclinedAct(tempDir, { root = "gate-bot", repliedAt = "2026-09-24T00:00:00.000Z", resolved = true } = {}) {
  const act = finding("medium", "act");
  const ledgerPath = await writeLedger(tempDir, { overallVerdict: "findings_present", findings: [act] });
  const logPath = buildLogPath({ repo: "owner/repo", pr: 17, gate: "draft_gate", headSha: HEAD, tmpRoot: resolveGateArtifactTmpRoot(repoRoot) });
  await mkdir(path.dirname(logPath), { recursive: true });
  await writeSealed(logPath, JSON.stringify({ repo: "owner/repo", pr: 17, gate: "draft_gate", headSha: HEAD, verdict: "findings_present", loggedAt: "2026-09-23T00:00:00.000Z", findings: [act] }));
  const node = {
    id: "PRRT_1", isResolved: resolved, isOutdated: false, path: "src/db.mjs", line: 1,
    comments: { nodes: [
      { id: "C1", databaseId: 1, body: buildFindingMarker({ fp: fingerprintFinding(act), severity: "medium", angle: "correctness", round: 1 }), author: root === null ? null : { login: root, __typename: "User" } },
      { id: "C2", databaseId: 2, body: "<!-- dev-loops:declined -->\nNot changed: does not reproduce.", createdAt: repliedAt, author: { login: "gate-bot", __typename: "User" } },
    ] },
  };
  const args = [
    "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", HEAD, "--verdict", "clean",
    "--findings-summary", "all declined", "--findings-ledger", ledgerPath, "--next-action", "mark ready for review", "--inline-reason", "all declined",
    "--findings-severity-counts", JSON.stringify({ high: 0, medium: 1, low: 0, question: 0, nit: 0 }),
  ];
  const posted = [];
  try {
    await upsertCheckpointVerdict(parseUpsertCheckpointVerdictCliArgs(args), { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot, runChild: makeRunChild(posted, [node]) });
    return { body: posted.join("\n") };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

test("3651: the clean post accepts an act item the coordinator declined for this head's round", async () => {
  await withTempDir(async (tempDir) => {
    const accepted = await postCleanOverDeclinedAct(tempDir);
    assert.equal(accepted.error, undefined);
    assert.match(accepted.body, /\*\*Verdict:\*\* clean/);
  }, { prefix: "dev-loops-act-list-declined-" });
});

test("3651: the clean post refuses a thread closed before the round was logged, a foreign root author and an unresolved thread", async () => {
  await withTempDir(async (tempDir) => {
    for (const over of [{ repliedAt: "2026-09-22T00:00:00.000Z" }, { root: "someone-else" }, { root: null }, { resolved: false }]) {
      assert.match((await postCleanOverDeclinedAct(tempDir, over)).error, /--verdict "clean".*contradicts/s, JSON.stringify(over));
    }
  }, { prefix: "dev-loops-act-list-declined-refused-" });
});

test("3308: the writer refuses a hand-edited judge-pass ledger-out", async () => {
  await withTempDir(async (tempDir) => {
    await assert.rejects(postAfterJudgePassLedgerOut(tempDir, { copilotBody: false, tamper: true }), (error) => {
      assert.equal(error.code, "gate_artifact_out_of_band_write");
      assert.ok(error.message.includes(path.join(tempDir, "enriched.json")));
      assert.match(error.recovery, /regenerate the file with the step that wrote it, then rerun the write/);
      return true;
    });
  }, { prefix: "dev-loops-act-list-tamper-" });
});

test("3308: a ledger-out without its seal writes with the re-derived dispositions", async () => {
  await withTempDir(async (tempDir) => {
    const { written } = await postAfterJudgePassLedgerOut(tempDir, { copilotBody: false, tamper: true, unseal: true });
    const log = JSON.parse(await readFile(written.path, "utf8"));
    assert.equal(log.findings[1].judgeDisposition, "reject");
  }, { prefix: "dev-loops-act-list-unsealed-" });
});

test("an inline reason naming a light-track source posts without --allowed-refs for an issue and a PR source", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeLedger(tempDir, { overallVerdict: "clean", findings: [finding("low", "reject")] });
    for (const [source, rendered] of [["issue #42", "issue 42"], ["PR #7", "PR 7"]]) {
      const posted = await post(ledgerPath, undefined, 0, `operator_light_track (${source})`);
      assert.equal(posted.error, undefined);
      assert.ok(posted.body.includes(`inline_single_agent — operator_light_track (${rendered})`));
    }
  }, { prefix: "dev-loops-act-list-lt-" });
});

// A declined or operator-closed act item holds back no AC/DoD row on the clean pre_approval post.
const ROWS_PR_BODY = ["## Acceptance criteria", "", "- [ ] alpha row", "- [ ] beta row", "", "## Definition of done", "", "- [ ] gamma row", "", "## Non-goals", "", "- none", ""].join("\n");
const LOGGED_AT = "2026-09-23T00:00:00.000Z";
const bot = { login: "gate-bot", __typename: "User" };

// A resolved gate thread of `act` with a gate-login reply at `repliedAt`.
const declinedThread = (act, i, repliedAt) => ({
  id: `PRRT_${i}`, isResolved: true, isOutdated: false, path: "src/db.mjs", line: 1,
  comments: { nodes: [
    { id: `C${i}a`, databaseId: 10 + i, body: buildFindingMarker({ fp: fingerprintFinding(act), severity: act.severity, angle: "correctness", round: 1 }), author: bot },
    { id: `C${i}b`, databaseId: 20 + i, body: "<!-- dev-loops:declined -->\nNot changed: does not reproduce.", createdAt: repliedAt, author: bot },
  ] },
});

async function sealRoundLog(gate, findings) {
  const logPath = buildLogPath({ repo: "owner/repo", pr: 17, gate, headSha: HEAD, tmpRoot: resolveGateArtifactTmpRoot(repoRoot) });
  await mkdir(path.dirname(logPath), { recursive: true });
  await writeSealed(logPath, JSON.stringify({ repo: "owner/repo", pr: 17, gate, headSha: HEAD, verdict: "findings_present", loggedAt: LOGGED_AT, findings }));
}

async function postPreApproval(tempDir, { declinedRepliedAt, focusDecision } = {}) {
  const acts = [
    { ...finding("medium", "act"), summary: "names alpha by label", judgeCriterion: "alpha row" },
    { ...finding("low", "act"), summary: "names rows by id", checkedCriteria: ["ac:0"] },
  ];
  const ledgerPath = path.join(tempDir, "pre-ledger.json");
  await writeFile(ledgerPath, JSON.stringify({
    repo: "owner/repo", pr: 17, gate: "pre_approval_gate", headSha: HEAD, verdict: "findings_present", overallVerdict: "findings_present",
    loggedAt: LOGGED_AT, findings: acts, verifiedItems: ["alpha row", "beta row", "gamma row"],
    provenance: { distinctReviewers: 1, perAngle: [{ angle: "acceptance-criteria", reviewer: "reviewer-ac" }] },
  }), "utf8");
  await sealRoundLog("pre_approval_gate", acts);
  const nodes = declinedRepliedAt ? acts.map((act, i) => declinedThread(act, i, declinedRepliedAt)) : [];
  let operatorFocusFile;
  if (focusDecision) {
    operatorFocusFile = path.join(tempDir, "focus.json");
    await writeFile(operatorFocusFile, JSON.stringify({ items: acts.map((act) => ({ fingerprint: fingerprintFinding(act), decision: focusDecision })) }), "utf8");
  }
  let body = ROWS_PR_BODY;
  const posted = [];
  const base = makeRunChild(posted, nodes);
  const draftComment = renderGateReviewCommentBody({ gate: "draft_gate", headSha: HEAD, verdict: "clean", findingsSummary: "no issues found", nextAction: "mark ready for review", executionMode: "fanout_fanin" });
  const reviews = [1, 2, 3, 4, 5].map((i) => ({ author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", submittedAt: `2026-06-01T20:0${i}:00Z`, commit: { oid: `${i}`.repeat(40) } }));
  const json = (value) => ({ code: 0, stdout: `${JSON.stringify(value)}\n`, stderr: "" });
  const runChild = async (cmd, args = [], env, stdin) => {
    if (args[0] === "pr" && args[1] === "edit" && (args.includes("--body") || args.includes("--body-file"))) {
      body = args.includes("--body") ? args[args.indexOf("--body") + 1] : await readFile(args[args.indexOf("--body-file") + 1], "utf8");
      return { code: 0, stdout: "", stderr: "" };
    }
    if (args.includes("baseRefOid,labels")) return json({ baseRefOid: "0".repeat(40), labels: [] });
    if (args[0] === "issue" && args[1] === "view") return json({ body: args[2] === "17" ? body : "## Acceptance criteria\n\n- [x] done\n" });
    if (args.join(" ").includes("issues/17/comments")) return json(trustCommentFixtures([{ id: 91, body: draftComment, html_url: "https://github.com/owner/repo/pull/17#issuecomment-91", updated_at: "2026-06-01T19:55:00Z" }]));
    if (args[0] === "pr" && args[1] === "view" && args[args.indexOf("--json") + 1]?.includes("isDraft")) {
      return json({ number: 17, state: "OPEN", isDraft: false, headRefOid: HEAD, body, closingIssuesReferences: [{ number: 900 }], reviews, statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS", name: "ci" }] });
    }
    return base(cmd, args, env, stdin);
  };
  try {
    await upsertCheckpointVerdict({
      repo: "owner/repo", pr: 17, gate: "pre_approval_gate", headSha: HEAD, verdict: "clean",
      findingsSummary: "closed act items", nextAction: "await final human approval", findingsLedger: ledgerPath,
      executionMode: "inline_single_agent", inlineReason: "act list test", operatorFocusFile,
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot, runChild: useGhBridge(runChild) });
    return { body, posted: posted.join("\n") };
  } catch (error) {
    return { body, error: error instanceof Error ? error.message : String(error) };
  }
}

for (const [name, over] of [["declined", { declinedRepliedAt: "2026-09-24T00:00:00.000Z" }], ["operator-deferred", { focusDecision: "defer" }]]) {
  test(`${name} act items naming rows by label and by id hold back no row, and the clean verdict posts`, async () => {
    await withTempDir(async (tempDir) => {
      const out = await postPreApproval(tempDir, over);
      assert.equal(out.error, undefined);
      for (const row of ["alpha row", "beta row", "gamma row"]) assert.match(out.body, new RegExp(`^- \\[x\\] ${row}$`, "m"));
      assert.match(out.posted, /\*\*Verdict:\*\* clean/);
    }, { prefix: "dev-loops-act-list-rows-" });
  });
}

test("act items whose threads were resolved before the round ledger was logged still hold back the named rows", async () => {
  await withTempDir(async (tempDir) => {
    const out = await postPreApproval(tempDir, { declinedRepliedAt: "2026-09-22T00:00:00.000Z" });
    assert.match(out.error, /--verdict "clean".*contradicts/s);
    assert.match(out.error, /unchecked PR-body Acceptance criteria/);
    assert.equal(out.body, ROWS_PR_BODY);
  }, { prefix: "dev-loops-act-list-rows-stale-" });
});

test("the contradiction refusal counts the guarded act items by distinct fingerprint and carries a recovery", async () => {
  await withTempDir(async (tempDir) => {
    const act = finding("medium", "act");
    const declinedAct = { ...finding("low", "act"), summary: "declined one" };
    const findings = [act, { ...act }, declinedAct];
    const ledgerPath = await writeLedger(tempDir, { overallVerdict: "clean", findings });
    await sealRoundLog("draft_gate", findings);
    const args = [
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", HEAD, "--verdict", "clean",
      "--findings-summary", "s", "--findings-ledger", ledgerPath, "--next-action", "n", "--inline-reason", "r",
      "--findings-severity-counts", JSON.stringify({ high: 0, medium: 2, low: 1, question: 0, nit: 0 }),
    ];
    const runChild = makeRunChild([], [declinedThread(declinedAct, 0, "2026-09-24T00:00:00.000Z")]);
    await assert.rejects(
      () => upsertCheckpointVerdict(parseUpsertCheckpointVerdictCliArgs(args), { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot, runChild }),
      (error) => {
        assert.match(error.message, /composed with 1 open judge act item\(s\)/);
        assert.match(error.recovery, /without --verdict.*loop gate-coordination --repo owner\/repo --pr 17.*nextAction/s);
        assert.doesNotMatch(error.recovery, /--operator-focus-file/);
        return true;
      },
    );
    // A post with a focus file names it, shell-quoted, so the recovery reads the same operator closures.
    const focusPath = path.join(tempDir, "focus $(x).json");
    await writeFile(focusPath, JSON.stringify({ items: [{ fingerprint: fingerprintFinding(declinedAct), decision: "defer" }] }), "utf8");
    await assert.rejects(
      () => upsertCheckpointVerdict(parseUpsertCheckpointVerdictCliArgs([...args, "--operator-focus-file", focusPath]), { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot, runChild }),
      (error) => {
        assert.ok(error.recovery.includes(`--pr 17 --operator-focus-file '${focusPath}'\``), error.recovery);
        return true;
      },
    );
  }, { prefix: "dev-loops-act-list-recovery-" });
});

// ADR 4177: no perAngle row exists for `adversarial`, so the fixed-act close could never resolve an inline thread of it.
test("a second-model act finding at head A opens no inline thread, so head B closes with nothing left open", async () => {
  await withTempDir(async (tempDir) => {
    const bytes = JSON.stringify({ findings: [{ reportedSeverity: "high", file: "src/a.mjs", line: 3, summary: "breaks on empty input", trigger: "an empty list" }] });
    const resultPath = path.join(tempDir, "second-model.json");
    await writeFile(resultPath, bytes);
    const order = { secondModelClusterIds: [0], requiredReads: [{ kind: "second-model", path: resultPath, sha256: createHash("sha256").update(bytes).digest("hex") }] };
    const [pinned] = await withPinnedJudgeClusters([], order);
    const prFiles = [{ filename: "src/a.mjs", patch: "@@ -1,2 +1,3 @@\n a\n b\n+c" }];

    const postAtA = async (finding) => {
      const ledgerPath = await writeLedger(tempDir, { overallVerdict: "findings_present", findings: [{ ...finding, judgeDisposition: "act", judgeRationale: "fix it" }] });
      const posted = [];
      await upsertCheckpointVerdict(parseUpsertCheckpointVerdictCliArgs([
        "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", HEAD, "--findings-summary", "s", "--findings-ledger", ledgerPath,
        "--next-action", "fix", "--inline-reason", "test", "--findings-severity-counts", JSON.stringify({ high: 1, medium: 0, low: 0, question: 0, nit: 0 }),
      ]), { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot, runChild: makeRunChild(posted, [], prFiles) });
      return JSON.parse(posted[0]);
    };
    // Control: the same finding with its `line` would open an inline thread.
    assert.equal((await postAtA({ ...pinned, line: 3 })).comments.length, 1);
    const review = await postAtA(pinned);
    assert.equal((review.comments ?? []).length, 0);
    assert.match(review.body, /src\/a\.mjs:3/);

    const headB = "b".repeat(40);
    const ledgerPath = path.join(tempDir, "ledger-b.json");
    await writeFile(ledgerPath, JSON.stringify({ repo: "owner/repo", pr: 17, gate: "draft_gate", headSha: headB, verdict: "clean", loggedAt: "2026-09-24T00:00:00.000Z", findings: [] }));
    const closed = await closeGateFindings({ ledgerPath }, { env: runIdFreeEnv(), ghCommand: "gh", repoRoot: tempDir, runChild: makeRunChild([]) });
    assert.equal(closed.unresolvedGateThreadCount, 0);
  }, { prefix: "dev-loops-act-list-second-model-" });
});
