import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll as after, test } from "bun:test";
import { useGhBridge } from "../_helpers.mjs";
import { parseJudgeOutput, parseRunCosts } from "@dev-loops/core/loop/usability-judge";
import { resolveUsabilityRuleCatalog } from "@dev-loops/core/loop/usability-rule-catalog";
import { validateSpikeExplorationSections } from "../../scripts/refine/_spike-file-validator.mts";
import { parseUsabilityJudgeCliArgs, writeJudgeBrief, writeJudgeOutput } from "../../scripts/loop/usability-judge.mts";
import { writeTesterBriefs, writeTesterReport } from "../../scripts/loop/usability-report.mts";

const dirs = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
function tempRepo() {
  const dir = mkdtempSync(path.join(tmpdir(), "usability-judge-"));
  dirs.push(dir);
  writeFileSync(path.join(dir, ".devloops"), "version: 1\nusabilityRules:\n  - id: shop-rule\n    title: A shop rule.\n");
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["remote", "add", "origin", "git@github.com:o/r.git"], { cwd: dir });
  return dir;
}

const catalog = resolveUsabilityRuleCatalog({});
const context = { taskCount: 1, personaIds: ["a", "b"], catalog };
const finding = (id, extra = {}) => ({
  id, description: `problem ${id}`, severity: "minor", testers: ["a"], rule: "ux-instant-ui",
  state: "plausible", disputed: false, reason: "seen once", ...extra,
});
const cluster = (id, findings, route = { kind: "deferred", reason: "later" }) => ({ id, title: id, findings, route });
const output = (findings, clusters) => ({ findings, clusters, tasks: [{ task: 1, comparison: "worse", reason: "slower" }] });

test("the judge output ranks clusters by severity, then tester count, then id", () => {
  const judged = parseJudgeOutput(output(
    [
      finding("f1"),
      finding("f2", { testers: ["a", "b"] }),
      finding("f3", { severity: "blocker", state: "confirmed", confirmedBy: "recheck", recheck: "repeated it" }),
      finding("f4", { state: "rejected", heuristic: "visibility", rule: undefined }),
    ],
    [cluster("c1", ["f1"]), cluster("c2", ["f2"]), cluster("c3", ["f3"])],
  ), context);
  assert.deepEqual(judged.clusters.map((c) => [c.rank, c.id, c.severity, c.testerCount]), [[1, "c3", "blocker", 1], [2, "c2", "minor", 2], [3, "c1", "minor", 1]]);
});

test("a disputed major finding without a re-check is refused and a disputed minor one stays plausible", () => {
  const one = (extra) => output([finding("f1", extra)], [cluster("c1", ["f1"])]);
  assert.throws(() => parseJudgeOutput(one({ severity: "major", disputed: true }), context), (err) => /re-check a disputed blocker or major/u.test(err.message) && /run write again/u.test(err.recovery));
  assert.equal(parseJudgeOutput(one({ disputed: true }), context).findings[0].state, "plausible");
  assert.throws(() => parseJudgeOutput(one({ disputed: true, state: "confirmed", confirmedBy: "recheck", recheck: "x" }), context), /stays plausible/u);
  assert.throws(() => parseJudgeOutput(one({ severity: "major", disputed: true, state: "confirmed", confirmedBy: "screenshot", screenshot: "s.png", recheck: "x" }), context), /confirmed by re-check/u);
});

test("the judge output is refused for each broken field", () => {
  const good = () => output([finding("f1")], [cluster("c1", ["f1"])]);
  for (const [mutate, pattern] of [
    [(o) => delete o.findings[0].rule, /name a rule or a heuristic/u],
    [(o) => { o.findings[0].rule = "no-such-rule"; }, /findings\.0\.rule/u],
    [(o) => { o.findings[0].testers = ["nobody"]; }, /findings\.0\.testers/u],
    [(o) => { o.findings[0].state = "maybe"; }, /findings\.0\.state/u],
    [(o) => { o.findings[0].state = "confirmed"; }, /says how it was confirmed/u],
    [(o) => { o.findings[0].confirmedBy = "screenshot"; }, /says how it was confirmed/u],
    [(o) => Object.assign(o.findings[0], { state: "confirmed", confirmedBy: "screenshot" }), /name the screenshot/u],
    [(o) => Object.assign(o.findings[0], { state: "confirmed", confirmedBy: "recheck" }), /describe the re-check/u],
    [(o) => o.findings.push(finding("f1")), /finding ids must be unique/u],
    [(o) => o.clusters.push(cluster("c1", ["f1"])), /cluster ids must be unique/u],
    [(o) => o.clusters.pop(), /exactly one cluster, found 0/u],
    [(o) => o.clusters.push(cluster("c2", ["f1"])), /exactly one cluster, found 2/u],
    [(o) => o.clusters[0].findings.push("f9"), /unknown finding f9/u],
    [(o) => { o.findings[0].state = "rejected"; }, /belongs to no cluster/u],
    [(o) => { o.clusters[0].route = { kind: "redesign-spike", reason: "structure" }; }, /needs a confirmed finding/u],
    [(o) => { o.clusters[0].route = { kind: "new-issue", title: "t", draft: "d", nonGoals: [] }; }, /route\.nonGoals/u],
    [(o) => { o.clusters[0].route = { kind: "existing-issue" }; }, /route\.issue/u],
    [(o) => o.tasks.pop(), /tasks:/u],
    [(o) => { o.tasks[0].task = 2; }, /numbered 1 to n/u],
  ]) {
    const value = good();
    mutate(value);
    assert.throws(() => parseJudgeOutput(value, context), pattern);
  }
});

test("costs need tokens and seconds for every persona and the judge", () => {
  const unit = { tokens: null, seconds: 1 };
  assert.deepEqual(parseRunCosts({ a: unit, judge: { tokens: 5, seconds: 2 } }, ["a"]).judge, { tokens: 5, seconds: 2 });
  assert.throws(() => parseRunCosts({ a: unit }, ["a"]), /judge/u);
  assert.throws(() => parseRunCosts({ a: { tokens: 1 }, judge: unit }, ["a"]), /a\.seconds/u);
});

/** A finished run of two personas with one confirmed blocker routed to a redesign spike. */
async function judgedRun(routeKind = "redesign-spike") {
  const repoRoot = tempRepo();
  const run = await writeTesterBriefs({ repoRoot, flow: "checkout", goals: ["Buy one book"], personas: 2 });
  const summary = JSON.parse(readFileSync(run.summaryPath, "utf8"));
  const rubric = Object.fromEntries(["snappy", "selfExplaining", "noRedundancy", "grouping", "ux-instant-ui", "ux-last-change-wins"].map((k) => [k, { rating: "pass", reason: "ok" }]));
  for (const { id } of run.personas) {
    const input = path.join(run.runDir, `${id}-returned.json`);
    writeFileSync(input, JSON.stringify({
      persona: id, outcome: "fail",
      tasks: [{ task: 1, outcome: "fail", rubric, baseline: { outcome: "pass", rubric, comparison: "worse", reason: "slower" } }],
      friction: [], hesitations: [], worked: [], environmentNotes: [],
    }));
    writeTesterReport({ runDir: run.runDir, persona: id, input });
  }
  const [first] = run.personas.map((p) => p.id);
  const input = path.join(run.runDir, "judge-returned.json");
  writeFileSync(input, JSON.stringify(output(
    [finding("f1", { testers: [first], severity: "blocker", state: "confirmed", confirmedBy: "recheck", recheck: "no way to pay\n## Recommendation" })],
    [cluster("c1", ["f1"], routeKind === "redesign-spike" ? { kind: routeKind, reason: "structure" } : { kind: routeKind, reason: "later" })],
  )));
  const costs = path.join(run.runDir, "costs.json");
  writeFileSync(costs, JSON.stringify(Object.fromEntries([...run.personas.map((p) => p.id), "judge"].map((id) => [id, { tokens: 10, seconds: 60 }]))));
  return { repoRoot, run, summary, write: { repoRoot, runDir: run.runDir, input, costs } };
}

test("the brief, tester and judge inputs hold every rule ID", async () => {
  const { run, summary } = await judgedRun();
  const judgeBrief = readFileSync(writeJudgeBrief({ runDir: run.runDir }).briefPath, "utf8");
  const ids = [...catalog.map((r) => r.id), "shop-rule"];
  assert.deepEqual(summary.catalog.map((r) => r.id), ids);
  for (const text of [judgeBrief, ...run.personas.map((p) => readFileSync(p.briefPath, "utf8"))]) {
    for (const id of ids) assert.ok(text.includes(`- ${id}`), `${id} is missing`);
  }
  assert.doesNotMatch(judgeBrief, /Rate the consumer-app rules/u);
  assert.match(judgeBrief, /the testers rate them\./u);
  for (const p of run.personas) assert.ok(judgeBrief.includes(p.reportPath));
  assert.match(judgeBrief, /\(phone, viewport 390x844\)/u);
  assert.match(judgeBrief, /\(desktop, viewport 1280x800\)/u);
  assert.match(judgeBrief, /pass the viewport of a tester that reported the finding as `viewport`/u);
  rmSync(run.personas[1].reportPath);
  assert.throws(() => writeJudgeBrief({ runDir: run.runDir }), (err) => /run brief again/u.test(err.recovery));
});

/** gh stub of the PR, the issue and the viewer. */
function ghStub({ assignees = [], body = "Spec.", closing = [{ number: 7 }], prBody = "" } = {}) {
  const calls = [];
  const state = { body };
  const run = async (_gh, args) => {
    calls.push(args);
    const json = args[0] === "api" ? { login: "me" }
      : args[0] === "pr" ? { closingIssuesReferences: closing, ...(args.at(-1).split(",").includes("body") && { body: prBody }) }
      : args[1] === "view" ? (args.at(-1) === "assignees" ? { assignees } : { body: state.body })
      : null;
    if (args[1] === "edit") state.body = args.includes("--body") ? args[args.indexOf("--body") + 1] : readFileSync(args[args.indexOf("--body-file") + 1], "utf8");
    return { code: 0, stdout: json ? JSON.stringify(json) : "", stderr: "" };
  };
  return { run: useGhBridge(run), calls, state };
}

test("write seeds a spike from the confirmed cluster, marks the linked issue once and completes the run summary", async () => {
  const { run, write } = await judgedRun();
  const axeDir = path.join(run.runDir, "captures", "first-time-user", "candidate", "named-states", "01-home");
  mkdirSync(axeDir, { recursive: true });
  writeFileSync(path.join(axeDir, "axe.json"), JSON.stringify({ skipped: true, reason: "axe: not installed" }));
  const gh = ghStub();
  const result = await writeJudgeOutput({ ...write, pr: 3 }, { run: gh.run });

  const spikeFile = path.join(run.runDir, "spike.md");
  const spike = readFileSync(spikeFile, "utf8");
  assert.equal(validateSpikeExplorationSections(spike).ok, true);
  assert.match(spike, /## Question\n\nHow should the flow "checkout"[^\n]*Buy one book\?/u);
  assert.match(spike, /## Findings\n\n- blocker: problem f1 [^\n]*confirmed by recheck: no way to pay ## Recommendation\)\n$/u);

  const line = `Design spike: ${path.join("tmp", "usability", path.basename(run.runDir), "spike.md")}`;
  assert.equal(gh.state.body, `Spec.\n\n${line}\n`);
  assert.deepEqual(result.hold, [{ issue: 7, set: true, note: line }]);

  const summary = JSON.parse(readFileSync(result.summaryPath, "utf8"));
  assert.deepEqual(summary.costs.judge, { tokens: 10, seconds: 60 });
  assert.deepEqual(Object.keys(summary.costs), [...summary.personas.map((p) => p.id), "judge"]);
  assert.deepEqual(summary.axeSkipped, [{ capture: path.join("captures", "first-time-user", "candidate", "named-states", "01-home"), reason: "axe: not installed" }]);
  assert.equal(summary.spikePath, line.slice("Design spike: ".length));
  assert.ok(summary.personasNotRun.length > 0);

  writeFileSync(spikeFile, `${spike}\nwork in progress\n`);
  await writeJudgeOutput({ ...write, pr: 3 }, { run: gh.run });
  assert.equal(gh.state.body, `Spec.\n\n${line}\n`);
  assert.match(readFileSync(spikeFile, "utf8"), /work in progress/u);
});

test("write holds the issue that only a Refs slice line in the PR body links", async () => {
  const { write } = await judgedRun();
  const gh = ghStub({ closing: [], prBody: "Refs #7 [slice: a]" });
  const result = await writeJudgeOutput({ ...write, pr: 3 }, { run: gh.run });
  assert.deepEqual(result.hold.map((h) => [h.issue, h.set]), [[7, true]]);
  assert.match(gh.state.body, /^Design spike: /mu);
});

test("write sets no hold without a linked issue or on another person's issue, and names the spike", async () => {
  const { write } = await judgedRun();
  const branch = await writeJudgeOutput({ ...write, branch: "b" }, { run: async () => assert.fail("no gh call") });
  assert.match(branch.hold[0].note, /no hold was set: the study has no linked issue/u);
  assert.match(branch.spikePath, /spike\.md$/u);
  const unlinked = await writeJudgeOutput({ ...write, pr: 3 }, { run: ghStub({ closing: [] }).run });
  assert.match(unlinked.hold[0].note, /no closing reference and no Refs slice line/u);

  const gh = ghStub({ assignees: [{ login: "someone-else" }] });
  const foreign = await writeJudgeOutput({ ...write, pr: 3 }, { run: gh.run });
  assert.deepEqual(foreign.hold, [{ issue: 7, set: false, note: "no hold was set: the issue is assigned to another person" }]);
  assert.equal(gh.calls.some((args) => args[1] === "edit"), false);
  assert.equal(JSON.parse(readFileSync(foreign.summaryPath, "utf8")).spikePath, foreign.spikePath);
});

test("write seeds no spike without a redesign cluster and refuses a missing screenshot or run directory outside the checkout", async () => {
  const { run, write } = await judgedRun("deferred");
  const result = await writeJudgeOutput({ ...write, pr: 3 }, { run: async () => assert.fail("no gh call") });
  assert.deepEqual([result.spikePath, result.hold], [null, []]);
  assert.equal(existsSync(path.join(run.runDir, "spike.md")), false);

  const judged = JSON.parse(readFileSync(write.input, "utf8"));
  Object.assign(judged.findings[0], { confirmedBy: "screenshot", screenshot: "captures/none.png" });
  writeFileSync(write.input, JSON.stringify(judged));
  mkdirSync(path.join(run.runDir, "captures"));
  for (const screenshot of ["captures/none.png", "captures", "."]) {
    judged.findings[0].screenshot = screenshot;
    writeFileSync(write.input, JSON.stringify(judged));
    await assert.rejects(writeJudgeOutput({ ...write, branch: "b" }), /missing screenshot/u, screenshot);
  }
  writeFileSync(path.join(run.runDir, "captures", "shot.png"), "png");
  judged.findings[0].screenshot = "captures/shot.png";
  writeFileSync(write.input, JSON.stringify(judged));
  assert.equal((await writeJudgeOutput({ ...write, branch: "b" })).ok, true);
  await assert.rejects(writeJudgeOutput({ ...write, repoRoot: tempRepo(), branch: "b" }), /is not inside --repo-root/u);
});

test("a failed PR read stops write with a recovery", async () => {
  const { write } = await judgedRun();
  await assert.rejects(writeJudgeOutput({ ...write, pr: 3 }, { run: async () => ({ code: 1, stdout: "", stderr: "offline" }) }), /cannot read PR #3: offline\. Recovery: run write again/u);
});

test("an unclosed code fence in the issue body sets no hold and edits nothing", async () => {
  const { write } = await judgedRun();
  const gh = ghStub({ body: "Spec.\n\n```\nlog" });
  const result = await writeJudgeOutput({ ...write, pr: 3 }, { run: gh.run });
  assert.equal(result.hold[0].set, false);
  assert.match(result.hold[0].note, /unclosed code fence/u);
  assert.equal(gh.calls.some((args) => args[1] === "edit"), false);
});

test("a line quoted in a code fence does not count as the hold", async () => {
  const { run, write } = await judgedRun();
  const line = `Design spike: ${path.join("tmp", "usability", path.basename(run.runDir), "spike.md")}`;
  const gh = ghStub({ body: `\`\`\`\n${line}\n\`\`\`` });
  const result = await writeJudgeOutput({ ...write, pr: 3 }, { run: gh.run });
  assert.equal(result.hold[0].set, true);
  assert.ok(gh.state.body.endsWith(`\`\`\`\n\n${line}\n`));
});

test("a failed issue edit keeps the summary and the held issues, and a second write sets the rest", async () => {
  const { write } = await judgedRun();
  const bodies = { 7: "Seven.", 8: "Eight." };
  let offline = true;
  const run = async (_gh, args) => {
    const issue = args[2];
    let json = null;
    if (args[0] === "api") json = { login: "me" };
    else if (args[0] === "pr") json = { closingIssuesReferences: [{ number: 7 }, { number: 8 }], body: "" };
    else if (args[1] === "view") json = args.at(-1) === "assignees" ? { assignees: [] } : { body: bodies[issue] };
    else if (issue === "8" && offline) return { code: 1, stdout: "", stderr: "offline" };
    else bodies[issue] = args.includes("--body") ? args[args.indexOf("--body") + 1] : readFileSync(args[args.indexOf("--body-file") + 1], "utf8");
    return { code: 0, stdout: json ? JSON.stringify(json) : "", stderr: "" };
  };
  useGhBridge(run);
  await assert.rejects(writeJudgeOutput({ ...write, pr: 3 }, { run }), /on issue #8: [^]*Recovery: run write again/u);
  const partial = JSON.parse(readFileSync(path.join(write.runDir, "run-summary.json"), "utf8"));
  assert.deepEqual(partial.hold.map((h) => [h.issue, h.set]), [[7, true]]);
  assert.match(partial.spikePath, /spike\.md$/u);
  assert.deepEqual(partial.costs.judge, { tokens: 10, seconds: 60 });

  offline = false;
  const result = await writeJudgeOutput({ ...write, pr: 3 }, { run });
  assert.deepEqual(result.hold.map((h) => [h.issue, h.set]), [[7, true], [8, true]]);
  assert.equal(bodies[7].match(/Design spike:/gu).length, 1);
});

test("a second write refuses a broken spike, adds no hold for a concluded one and names a leftover one", async () => {
  const { run, write } = await judgedRun();
  const spikeFile = path.join(run.runDir, "spike.md");
  const noGh = async () => assert.fail("no gh call");

  writeFileSync(spikeFile, "");
  await assert.rejects(writeJudgeOutput({ ...write, pr: 3 }, { run: noGh }), (err) => /repair or remove [^]*spike\.md/u.test(err.recovery));
  rmSync(spikeFile);
  mkdirSync(spikeFile);
  await assert.rejects(writeJudgeOutput({ ...write, pr: 3 }, { run: noGh }), /not a valid spike file/u);
  rmSync(spikeFile, { recursive: true });

  await writeJudgeOutput({ ...write, branch: "b" }, { run: noGh });
  writeFileSync(spikeFile, `${readFileSync(spikeFile, "utf8")}\n## Recommendation\n\nDiscard.\n`);
  const concluded = await writeJudgeOutput({ ...write, pr: 3 }, { run: noGh });
  assert.match(concluded.hold[0].note, /already has a Recommendation/u);

  const judged = JSON.parse(readFileSync(write.input, "utf8"));
  judged.clusters[0].route = { kind: "deferred", reason: "later" };
  writeFileSync(write.input, JSON.stringify(judged));
  const leftover = await writeJudgeOutput({ ...write, pr: 3 }, { run: noGh });
  assert.match(leftover.spikePath, /spike\.md$/u);
  assert.match(leftover.hold[0].note, /earlier write seeded [^]*"Design spike: /u);
});

test("a second write keeps the recorded hold for a concluded spike and for a failed PR read", async () => {
  const { run, write } = await judgedRun();
  await writeJudgeOutput({ ...write, pr: 3 }, { run: ghStub().run });
  const summaryPath = path.join(run.runDir, "run-summary.json");
  const held = () => JSON.parse(readFileSync(summaryPath, "utf8")).hold.filter((h) => h.set).map((h) => h.issue);

  await assert.rejects(writeJudgeOutput({ ...write, pr: 3 }, { run: async () => ({ code: 1, stdout: "", stderr: "offline" }) }), /cannot read PR #3/u);
  assert.deepEqual(held(), [7]);

  const spikeFile = path.join(run.runDir, "spike.md");
  writeFileSync(spikeFile, `${readFileSync(spikeFile, "utf8")}\n## Recommendation\n\nDiscard.\n`);
  const concluded = await writeJudgeOutput({ ...write, pr: 3 }, { run: async () => assert.fail("no gh call") });
  assert.deepEqual(held(), [7]);
  assert.match(concluded.hold[1].note, /no new hold was set: [^]*already has a Recommendation; an existing "Design spike: /u);
});

test("the judge brief names the declared stubs", async () => {
  const { run } = await judgedRun();
  const summaryPath = path.join(run.runDir, "run-summary.json");
  writeFileSync(summaryPath, JSON.stringify({ ...JSON.parse(readFileSync(summaryPath, "utf8")), stubs: ["payment service"] }));
  assert.match(readFileSync(writeJudgeBrief({ runDir: run.runDir }).briefPath, "utf8"), /environmentOnly[^\n]*Declared stubs: payment service\./u);
});

test("the CLI refuses missing, foreign and unknown arguments and needs exactly one target", () => {
  const write = ["write", "--repo-root", "/r", "--run-dir", "/d", "--input", "i", "--costs", "c"];
  assert.equal(parseUsabilityJudgeCliArgs([...write, "--pr", "4"]).pr, 4);
  assert.equal(parseUsabilityJudgeCliArgs([...write, "--branch", "b"]).branch, "b");
  for (const [argv, pattern] of [
    [[], /subcommand/u],
    [write, /exactly one of --pr and --branch/u],
    [[...write, "--pr", "4", "--branch", "b"], /exactly one/u],
    [write.slice(0, 7), /Missing required --costs/u],
    [["brief"], /Missing required --run-dir/u],
    [["brief", "--run-dir", "/d", "--pr", "4"], /--pr does not belong to brief/u],
    [["brief", "--flow", "f"], /Unknown argument: --flow/u],
  ]) assert.throws(() => parseUsabilityJudgeCliArgs(argv), pattern);
});
