import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync,readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll as after, test } from "bun:test";
import { loadDevLoopConfig } from "@dev-loops/core/config";
import { selectStudyPersonas } from "@dev-loops/core/loop/usability-report";
import { parseUsabilityReportCliArgs, runCli, writeTesterBriefs, writeTesterReport } from "../../scripts/loop/usability-report.mjs";

const dirs = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
function tempRepo(devloops = "version: 1\n") {
  const dir = mkdtempSync(path.join(tmpdir(), "usability-report-"));
  dirs.push(dir);
  writeFileSync(path.join(dir, ".devloops"), devloops);
  mkdirSync(path.join(dir, ".git"));
  return dir;
}

const persona = (id, device = "desktop") => ({ id, device, brief: `brief of ${id}` });
const ids = (selected) => selected.personas.map((p) => p.id);
const shippedList = async () => (await loadDevLoopConfig({ repoRoot: tempRepo(), devloopsOverride: { raw: null } })).config.refinement.personas;

test("the shipped list runs first-time-user first, then the others in list order", async () => {
  const shipped = await shippedList();
  const selected = selectStudyPersonas(shipped, shipped);
  assert.deepEqual(ids(selected), ["first-time-user", "desktop-user", "phone-user", "screen-reader-user"]);
  assert.deepEqual(selected.personasNotRun, []);
  assert.deepEqual(selected.personas[0].viewport, { width: 390, height: 844 });
  assert.deepEqual(selected.personas[1].viewport, { width: 1280, height: 800 });
});

test("a list of 6 entries runs all 6, and a list without first-time-user gets the shipped entry", async () => {
  const shipped = await shippedList();
  const six = ["a", "b", "first-time-user", "c", "d", "e"].map((id) => persona(id));
  assert.deepEqual(ids(selectStudyPersonas(six, shipped)), ["first-time-user", "a", "b", "c", "d", "e"]);
  const own = selectStudyPersonas([persona("a")], shipped);
  assert.deepEqual(ids(own), ["first-time-user", "a"]);
  assert.equal(own.personas[0].brief, shipped.find((p) => p.id === "first-time-user").brief);
  assert.deepEqual(ids(selectStudyPersonas([], shipped)), ["first-time-user"]);
  assert.throws(() => selectStudyPersonas([], []), /shipped refinement\.personas/u);
  assert.throws(() => selectStudyPersonas([persona("judge")], shipped), (err) => /rename [^]*refinement\.personas[^]*run brief again/u.test(err.recovery) && err.message.includes(err.recovery));
});

test("an N below the list length lowers the count and names the rest; an N above adds none", async () => {
  const shipped = await shippedList();
  const below = selectStudyPersonas(shipped, shipped, 2);
  assert.deepEqual(ids(below), ["first-time-user", "desktop-user"]);
  assert.deepEqual(below.personasNotRun, ["phone-user", "screen-reader-user"]);
  const above = selectStudyPersonas(shipped, shipped, 9);
  assert.equal(above.personas.length, 4);
  assert.deepEqual(above.personasNotRun, []);
});

const RECIPE = `version: 1
usabilityRules:
  - id: shop-rule
    title: A shop rule.
uiReview:
  flows:
    - name: checkout
      steps:
        - action: click
          selector: "#secret-recipe-step"
`;

const rubric = () => Object.fromEntries(["snappy", "selfExplaining", "noRedundancy", "grouping", "ux-instant-ui", "ux-last-change-wins"]
  .map((key) => [key, { rating: "pass", reason: "ok" }]));
const report = (id) => ({
  persona: id,
  outcome: "fail",
  tasks: [1, 2].map((task) => ({ task, outcome: "fail", rubric: rubric(), baseline: { outcome: "pass", rubric: rubric(), comparison: "worse", reason: "slower" } })),
  friction: [{ severity: "major", description: "no status", quote: "Pay", screenshot: "/shots/1.png", rule: "shop-rule", environmentOnly: false }, { severity: "minor", description: "hidden total", quote: "Cart", screenshot: "/shots/2.png", heuristic: "visibility of system status", environmentOnly: false }],
  hesitations: ["which button"],
  worked: [],
  environmentNotes: [],
});

test("a fixture run writes goal-only tester inputs and a schema-valid report", async () => {
  const repoRoot = tempRepo(RECIPE);
  const run = await writeTesterBriefs({ repoRoot, flow: "checkout", goals: ["Buy one book", "Get a receipt"], personas: 3, stubs: ["payments"] });
  const summary = JSON.parse(readFileSync(run.summaryPath, "utf8"));
  assert.deepEqual(summary.personas.map((p) => p.id), ["first-time-user", "desktop-user", "phone-user"]);
  assert.deepEqual(summary.personasNotRun, ["screen-reader-user"]);

  const [first, desktop] = run.personas.map((p) => readFileSync(p.briefPath, "utf8"));
  assert.match(first, /A first-time user[^\n]*\nDevice: phone, viewport 390x844\./u);
  assert.match(first, /1\. Buy one book\n2\. Get a receipt\n/u);
  assert.match(first, /ux-instant-ui \(consumer-app rule\)/u);
  assert.match(first, /- shop-rule: A shop rule\./u);
  assert.match(first, /- payments\n/u);
  assert.match(first, /- fresh profile:/u);
  assert.doesNotMatch(first, /secret-recipe-step|captureZoom200/u);
  assert.match(desktop, /screens of the candidate build with captureZoom200 and captureRootFont200/u);
  assert.match(first, /- Learn the app only through the browser\. Do not read its source, its \.devloops, the PR or the diff\./u);
  assert.match(first, /Put every one into friction with a severity, and use hesitations only to list the places where you stopped to think\./u);
  assert.match(first, /friction, hesitations and worked describe the candidate build; a problem of the baseline build goes into the baseline reason/u);
  assert.match(first, /When you find no way to a goal on the baseline build, set the baseline outcome and each baseline rating of that task to fail with the reason 'found no way to this goal on the baseline'\./u);
  for (const pattern of [/export of `([^`]+usability-driver\.mjs)`/u, /is in `([^`]+usability-study-contract\.md)`/u]) {
    const file = first.match(pattern)?.[1];
    assert.ok(file && path.isAbsolute(file) && existsSync(file), `${pattern} names an existing absolute path`);
  }

  const input = path.join(run.runDir, "returned.json");
  writeFileSync(input, JSON.stringify(report("first-time-user")));
  const written = writeTesterReport({ runDir: run.runDir, persona: "first-time-user", input });
  assert.equal(written.reportPath, run.personas[0].reportPath);
  assert.deepEqual(JSON.parse(readFileSync(written.reportPath, "utf8")), report("first-time-user"));

  const again = await writeTesterBriefs({ repoRoot, flow: "checkout", goals: ["Buy one book"] });
  assert.notEqual(again.runDir, run.runDir);
});

test("testers at an even persona position run the baseline build first, the same on a rerun", async () => {
  const repoRoot = tempRepo(RECIPE);
  const orders = async (personas) => {
    const run = await writeTesterBriefs({ repoRoot, flow: "checkout", goals: ["Buy one book"], personas });
    return run.personas.map((p) => readFileSync(p.briefPath, "utf8").match(/Run every goal on the (candidate|baseline) build first and on the (candidate|baseline) build second/u).slice(1).join(">"));
  };
  const expected = ["candidate>baseline", "baseline>candidate", "candidate>baseline"];
  assert.deepEqual(await orders(3), expected);
  assert.deepEqual(await orders(3), expected);
  assert.deepEqual(await orders(1), ["candidate>baseline"]);
});

test("write refuses a report that breaks the schema and writes nothing", async () => {
  const run = await writeTesterBriefs({ repoRoot: tempRepo(RECIPE), flow: "checkout", goals: ["Buy one book", "Get a receipt"] });
  const input = path.join(run.runDir, "returned.json");
  const id = "first-time-user";
  const broken = [
    [(r) => delete r.tasks[0].rubric.grouping, /tasks\.0\.rubric\.grouping/u],
    [(r) => delete r.tasks[0].rubric["ux-instant-ui"], /tasks\.0\.rubric\.ux-instant-ui/u],
    [(r) => delete r.tasks[0].baseline, /tasks\.0\.baseline/u],
    [(r) => { r.tasks[0].baseline.comparison = "same"; }, /baseline\.comparison/u],
    [(r) => r.tasks.pop(), /tasks:/u],
    [(r) => r.tasks.reverse(), /numbered 1 to n/u],
    [(r) => delete r.friction[0].rule, /name a rule or a heuristic/u],
    [(r) => { r.friction[0].rule = "no-such-rule"; }, /friction\.0\.rule/u],
    [(r) => { r.friction[0].quote = " "; }, /friction\.0\.quote/u],
    [(r) => { r.persona = "phone-user"; }, /persona:/u],
    [(r) => { r.praise = "great"; }, /praise/u],
  ];
  for (const [mutate, pattern] of broken) {
    const value = report(id);
    mutate(value);
    writeFileSync(input, JSON.stringify(value));
    assert.throws(() => writeTesterReport({ runDir: run.runDir, persona: id, input }), (err) => pattern.test(err.message) && /run write again/u.test(err.recovery));
  }
  writeFileSync(input, "not json");
  assert.throws(() => writeTesterReport({ runDir: run.runDir, persona: id, input }), (err) => /run write again/u.test(err.recovery));
  assert.throws(() => writeTesterReport({ runDir: run.runDir, persona: "../x", input }), /is not in this run/u);
  assert.throws(() => writeTesterReport({ runDir: tempRepo(), persona: id, input }), (err) => /runDir that brief printed/u.test(err.recovery));
  assert.equal(existsSync(run.personas[0].reportPath), false);
});

test("the CLI takes repeated goals and refuses missing, foreign, empty and unknown arguments", async () => {
  const brief = ["brief", "--repo-root", "/r", "--flow", "f", "--goal", "a", "--goal", "b", "--personas", "2"];
  assert.deepEqual(parseUsabilityReportCliArgs(brief).goals, ["a", "b"]);
  assert.equal(parseUsabilityReportCliArgs(brief).personas, 2);
  for (const [argv, pattern] of [
    [[], /subcommand/u],
    [["toString"], /Unknown argument: toString/u],
    [brief.slice(0, 5), /Missing required --goal/u],
    [[...brief, "--run-dir", "/d"], /--run-dir does not belong to brief/u],
    [[...brief, "--personas", "0"], /--personas/u],
    [[...brief, "--goal", " "], /--goal must not be empty/u],
    [[...brief, "--steps", "x"], /Unknown argument: --steps/u],
    [["write", "--run-dir", "/d", "--persona", "a"], /Missing required --input/u],
  ]) assert.throws(() => parseUsabilityReportCliArgs(argv), pattern);

  let out = "";
  const stdout = { write: (chunk) => { out += chunk; } };
  await runCli(["brief", "--repo-root", tempRepo(), "--flow", "f", "--goal", "a"], { stdout });
  assert.equal(JSON.parse(out).personas.length, 4);
});

test("a repoRoot that is not an existing checkout root is refused with a recovery", async () => {
  const repoRoot = tempRepo();
  for (const bad of [path.join(repoRoot, "missing"), path.join(repoRoot, ".git"), path.join(repoRoot, ".devloops")]) {
    await assert.rejects(writeTesterBriefs({ repoRoot: bad, flow: "f", goals: ["a"] }), (err) => /checkout root/u.test(err.message) && /--repo-root/u.test(err.recovery));
  }
  assert.equal(existsSync(path.join(repoRoot, "missing")), false);
});

test("an invalid .devloops stops the briefs instead of running the shipped personas", async () => {
  await assert.rejects(writeTesterBriefs({ repoRoot: tempRepo("version: 1\nnope: 1\n"), flow: "f", goals: ["a"] }), /nope/u);
});
