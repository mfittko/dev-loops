import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, test } from "bun:test";

import { runCli } from "../../cli/index.mjs";
import { commandName, isSourceModule } from "../_helpers.mjs";
import { readSimplicityReview } from "@dev-loops/core/loop/refinement-grill-state";
import { detectAcDodMatrix } from "@dev-loops/core/loop/issue-refinement-artifact";
import { forecastWlocs, indexDecisionRecords, lintSimplestDesign, lintSizeForecast, lintSpec, lintStateRecoveryRows, main } from "../../scripts/loop/spec-lint.mjs";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const tempDirs = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

// A valid forecast line, so the citation tests see only their own findings.
const FORECAST = "\n\n## Simplest design\n\nMinimal.\n\n## Size forecast\n\n- forecast: slice=1 wloc=200 files=a.mjs\n";
const lint = ({ body, repoRoot }) => lintSpec({ body: `${body}${FORECAST}`, repoRoot });

function record(status, context = "Text.") {
  return `# Title\n\n## Status\n\n${status}\n\n## Context\n\n${context}\n`;
}

async function fixtureRepo({ rules = { requiredRules: [{ id: "KNOWN-RULE-ID" }], optOutRules: [] }, decisions = {} } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "spec-lint-"));
  tempDirs.push(root);
  if (rules !== null) {
    await mkdir(path.join(root, "skills", "docs"), { recursive: true });
    await writeFile(path.join(root, "skills", "docs", "required-rules.json"), typeof rules === "string" ? rules : JSON.stringify(rules));
  }
  if (decisions !== null) {
    await mkdir(path.join(root, "docs", "decisions"), { recursive: true });
    for (const [name, status] of Object.entries(decisions)) {
      await writeFile(path.join(root, "docs", "decisions", name), Array.isArray(status) ? record(...status) : record(status));
    }
  }
  return root;
}

function buffer() {
  let text = "";
  return { stream: new Writable({ write(chunk, _enc, cb) { text += chunk; cb(); } }), read: () => text };
}

test("only an unregistered rule ID gets unknown_rule_id", async () => {
  const root = await fixtureRepo({ rules: { requiredRules: [{ id: "KNOWN-RULE-ID" }], optOutRules: [{ id: "OPTOUT-RULE-ID" }] } });
  const body = [
    "Cites `KNOWN-RULE-ID`, OPTOUT-RULE-ID, a FAIL-CLOSED path and ADR-0012.",
    "Also cites MISSING-RULE-ID.",
    "```",
    "FENCED-RULE-ID",
    "```",
    "~~~~",
    "```",
    "IN-FENCE-RULE",
    "~~~~",
    "AFTER-FENCE-RULE",
  ].join("\n");
  const result = await lint({ body, repoRoot: root });
  assert.deepEqual(result.findings.map(({ kind, id }) => ({ kind, id })), [
    { kind: "unknown_rule_id", id: "MISSING-RULE-ID" },
    { kind: "unknown_rule_id", id: "AFTER-FENCE-RULE" },
    { kind: "unknown_adr", id: "0012" },
  ]);
  assert.deepEqual(result.checks.rules, { status: "ran" });
});

test("ADR existence and status findings carry their detail", async () => {
  const root = await fixtureRepo({
    decisions: {
      "0001-accepted.md": "Accepted — 2026-01-01",
      "0002-proposed.md": "Proposed",
      "0003-old.md": "Superseded by [0004](0004-new.md) — 2026-02-01 ([PR 12](https://example.com/pull/12))",
      "0004-new.md": "Accepted — 2026-02-01",
    },
  });
  const body = "See ADR 0001, ADR 0002, [the old record](docs/decisions/0003-old.md) and ADR 0009.";
  const { findings } = await lint({ body, repoRoot: root });
  assert.deepEqual(findings.map(({ kind, id }) => `${kind}:${id}`).sort(), ["adr_not_accepted:0002", "adr_superseded:0003", "unknown_adr:0009"]);
  assert.equal(findings.find((f) => f.kind === "adr_superseded").detail.supersededBy, "0004");
  assert.match(findings.find((f) => f.kind === "adr_not_accepted").detail.status, /^Proposed/);
  assert.match(findings.find((f) => f.kind === "unknown_adr").detail.reason, /0009/);
});

test("a body citing an amended ADR and every in-force amender gets no adr_amended finding", async () => {
  const root = await fixtureRepo({
    decisions: {
      "0010-base.md": "Accepted — 2026-01-01",
      "0011-first.md": "Accepted — 2026-01-02\n\nAmends [0010](./0010-base.md): narrows it.",
    },
  });
  const { findings } = await lint({ body: "Follows ADR 0010 and ADR 0011.", repoRoot: root });
  assert.deepEqual(findings, []);
});

test("adr_amended lists only the uncited amenders", async () => {
  const root = await fixtureRepo({
    decisions: {
      "0010-base.md": "Accepted — 2026-01-01",
      "0011-first.md": "Accepted — 2026-01-02\n\nAmends [0010](./0010-base.md): narrows it.",
      "0012-second.md": "Accepted — 2026-01-03\n\nIt partially amends ADR 0010.",
      "0013-draft.md": "Proposed\n\nAmends ADR 0010.",
    },
  });
  const { findings } = await lint({ body: "Follows ADR 0010 and ADR 0011.", repoRoot: root });
  assert.deepEqual(findings, [{
    kind: "adr_amended",
    id: "0010",
    detail: { amenders: [
      { id: "0012", file: "0012-second.md", amenderCited: false },
    ] },
  }]);
});

test("an (Amended by M) annotation in the target Status creates the edge", async () => {
  const root = await fixtureRepo({
    decisions: {
      "0001-base.md": "Accepted (amended by ADR 0002)",
      "0002-amender.md": "Accepted — 2026-01-02",
    },
  });
  const { findings } = await lint({ body: "Follows ADR 0001.", repoRoot: root });
  assert.deepEqual(findings.map(({ kind, id }) => `${kind}:${id}`), ["adr_amended:0001"]);
});

test("records numbered 1000 or higher create amendment edges", async () => {
  const root = await fixtureRepo({
    decisions: {
      "0999-base.md": "Accepted — 2026-01-01",
      "1000-mid.md": "Accepted — 2026-01-02\n\nAmends ADR 0999.",
      "1001-late.md": "Accepted — 2026-01-03\n\nAmends [1000](./1000-mid.md).",
    },
  });
  const records = await indexDecisionRecords(path.join(root, "docs", "decisions"));
  assert.deepEqual([...records.get("1000").amends], ["0999"]);
  assert.deepEqual([...records.get("1000").amendedBy], ["1001"]);
  const { findings } = await lint({ body: "Follows ADR 0999 and docs/decisions/1000-mid.md.", repoRoot: root });
  assert.deepEqual(findings.map(({ kind, id, detail }) => `${kind}:${id}:${detail.amenders.map((a) => a.id).join(",")}`), [
    "adr_amended:1000:1001",
  ]);
});

test("an Amends sentence that opens the Context section creates the edge", async () => {
  const root = await fixtureRepo({
    decisions: {
      "0001-base.md": "Accepted — 2026-01-01",
      "0002-amender.md": ["Accepted — 2026-01-02", "Amends [0001](./0001-base.md): it changes the clause."],
      "0003-other.md": ["Accepted — 2026-01-03", "The background first. Amends [0001](./0001-base.md) later in the paragraph."],
    },
  });
  const records = await indexDecisionRecords(path.join(root, "docs", "decisions"));
  assert.deepEqual([...records.get("0002").amends], ["0001"]);
  assert.deepEqual([...records.get("0001").amendedBy], ["0002"]);
  assert.equal(records.get("0003").amends.size, 0);
});

test("the Amends: NNNN colon form in the Status section creates the edge", async () => {
  const root = await fixtureRepo({
    decisions: {
      "0001-base.md": "Accepted — 2026-01-01",
      "0002-amender.md": "Accepted — 2026-01-02\n\nAmends: 0001 ([record](./0001-base.md)): it keeps the rest of that decision.",
    },
  });
  const records = await indexDecisionRecords(path.join(root, "docs", "decisions"));
  assert.deepEqual([...records.get("0002").amends], ["0001"]);
  assert.deepEqual([...records.get("0001").amendedBy], ["0002"]);
});

test("a year in a Status section creates no edge without a matching record", async () => {
  const root = await fixtureRepo({
    decisions: {
      "0001-base.md": "Accepted — 2026-01-01",
      "0002-other.md": "Accepted — 2026-01-02\n\nAmends 2026 guidance; amended by 2026 review.",
    },
  });
  const records = await indexDecisionRecords(path.join(root, "docs", "decisions"));
  assert.deepEqual([...records.values()].map((r) => [r.id, [...r.amends], [...r.amendedBy]]), [["0001", [], []], ["0002", [], []]]);
});

test("the amendment parser reads several amended records from one sentence and ignores plain mentions", async () => {
  const root = await fixtureRepo({
    decisions: {
      "0021-a.md": "Accepted — 2026-01-01",
      "0070-b.md": "Accepted — 2026-01-01",
      "0039-c.md": "Accepted — 2026-01-01",
      "0086-multi.md": "Accepted — 2026-01-02\n\nAmends [0021](./0021-a.md) and [0070](./0070-b.md); see also [0039](./0039-c.md).",
      "0100-none.md": "Accepted — 2026-01-03\n\nBuilds on ADR 0021 without changing it.",
    },
  });
  const records = await indexDecisionRecords(path.join(root, "docs", "decisions"));
  const amends = (id) => records.get(id).amends;
  assert.deepEqual([...amends("0086")].sort(), ["0021", "0070"]);
  assert.equal(amends("0100").size, 0);
});

test("the usage text names the deletionDiscount wloc formula (AC3)", async () => {
  const stdout = buffer();
  assert.equal(await main(["--help"], { stdout: stdout.stream, stderr: buffer().stream }), 0);
  assert.match(stdout.read(), /added code \+ deletionDiscount \* removed code \+ testDiscount \* test/);
});

test("a missing or non-directory --repo-root exits 1", async () => {
  const root = await fixtureRepo();
  const bodyFile = path.join(root, "body.md");
  await writeFile(bodyFile, "text");
  for (const badRoot of [path.join(root, "nope"), bodyFile]) {
    const stdout = buffer();
    const stderr = buffer();
    assert.equal(await main(["--body-file", bodyFile, "--repo-root", badRoot], { stdout: stdout.stream, stderr: stderr.stream }), 1);
    assert.match(stderr.read(), /not an existing directory/);
    assert.equal(stdout.read(), "");
  }
});

test("an unreadable decision record exits 2 and names the file", async () => {
  const root = await fixtureRepo({ decisions: { "0001-ok.md": "Accepted — 2026-01-01" } });
  await symlink(path.join(root, "gone.md"), path.join(root, "docs", "decisions", "0002-dangling.md"));
  const bodyFile = path.join(root, "body.md");
  await writeFile(bodyFile, "ADR 0001");
  const stderr = buffer();
  assert.equal(await main(["--body-file", bodyFile, "--repo-root", root], { stdout: buffer().stream, stderr: stderr.stream }), 2);
  assert.match(stderr.read(), /0002-dangling\.md/);
});

test("a wrong-shape registry exits 2 as malformed", async () => {
  for (const rules of [{ requiredRules: {} }, { requiredRules: [], optOutRules: {} }]) {
    const root = await fixtureRepo({ rules });
    const bodyFile = path.join(root, "body.md");
    await writeFile(bodyFile, "text");
    const stderr = buffer();
    assert.equal(await main(["--body-file", bodyFile, "--repo-root", root], { stdout: buffer().stream, stderr: stderr.stream }), 2);
    assert.match(stderr.read(), /Malformed registry/);
  }
});

test("the #2438 and #2528 failures reproduce against a fixture repo", async () => {
  const fixture = await fixtureRepo({
    rules: { requiredRules: [{ id: "VALIDATE-TARGETED-FIRST" }], optOutRules: [] },
    decisions: {
      "0070-cap.md": "Accepted — 2026-01-01",
      "0086-amend.md": "Accepted — 2026-01-02\n\nAmends [0070](./0070-cap.md).",
    },
  });
  const rules = await lint({
    body: "Cites GATE-EXEC-VALIDATION-ARTIFACT, COORDINATOR-VERIFY-DELEGATION and VALIDATE-TARGETED-FIRST.",
    repoRoot: fixture,
  });
  assert.deepEqual(rules.findings.map(({ kind, id }) => `${kind}:${id}`), [
    "unknown_rule_id:GATE-EXEC-VALIDATION-ARTIFACT",
    "unknown_rule_id:COORDINATOR-VERIFY-DELEGATION",
  ]);
  const adrs = await lint({ body: "The ADR 0070 entry cap applies.", repoRoot: fixture });
  const amended = adrs.findings.find((f) => f.kind === "adr_amended" && f.id === "0070");
  assert.ok(amended.detail.amenders.some((a) => a.id === "0086" && a.amenderCited === false));
});

test("a missing registry or decisions directory skips that check", async () => {
  const noRules = await lint({ body: "ADR 0001 and SOME-RULE-ID", repoRoot: await fixtureRepo({ rules: null }) });
  assert.equal(noRules.checks.rules.status, "skipped");
  assert.match(noRules.checks.rules.reason, /required-rules\.json/);
  assert.deepEqual(noRules.checks.adrs, { status: "ran" });
  const noAdrs = await lint({ body: "ADR 0001", repoRoot: await fixtureRepo({ decisions: null }) });
  assert.equal(noAdrs.checks.adrs.status, "skipped");
  assert.match(noAdrs.checks.adrs.reason, /docs\/decisions/);
  assert.deepEqual(noAdrs.findings, []);
});

test("a malformed registry exits 2", async () => {
  const root = await fixtureRepo({ rules: "{ not json" });
  const bodyFile = path.join(root, "body.md");
  await writeFile(bodyFile, "text");
  const stdout = buffer();
  const stderr = buffer();
  assert.equal(await main(["--body-file", bodyFile, "--repo-root", root], { stdout: stdout.stream, stderr: stderr.stream }), 2);
  assert.match(stderr.read(), /Malformed JSON/);
  assert.equal(stdout.read(), "");
});

test("main prints one JSON object and exits 0 with findings", async () => {
  const root = await fixtureRepo();
  const bodyFile = path.join(root, "body.md");
  await writeFile(bodyFile, "MISSING-RULE-ID");
  const stdout = buffer();
  assert.equal(await main(["--body-file", bodyFile, "--repo-root", root], { stdout: stdout.stream, stderr: buffer().stream }), 0);
  const parsed = JSON.parse(stdout.read());
  assert.equal(parsed.ok, true);
  assert.equal(parsed.findings[0].kind, "unknown_rule_id");
  assert.deepEqual(Object.keys(parsed).sort(), ["advisories", "checks", "findings", "ok"]);
});

test("lintSpec with no decisions directory returns an empty advisories list", async () => {
  const result = await lintSpec({ body: "MISSING-RULE-ID", repoRoot: await fixtureRepo({ decisions: null }) });
  assert.deepEqual(result.advisories, []);
});

test("the CLI route prints help and rejects bad input", async () => {
  const run = (argv) => runCli({ argv, stdout: buffer().stream, stderr: buffer().stream, cwd: repoRoot });
  assert.equal(await run(["loop", "spec-lint", "--help"]), 0);
  assert.equal(await run(["loop", "spec-lint", "--bogus"]), 1);
  assert.equal(await run(["loop", "spec-lint"]), 1);
});

const forecastLine = (slice, wloc) => `- forecast: slice=${slice} wloc=${wloc} files=a.mjs,b.mjs`;
const sizeKinds = (findings) => findings.filter((f) => f.kind.startsWith("size_forecast_")).map(({ kind, id }) => `${kind}:${id}`);

test("size forecast: an absent forecast is unknown, never a finding", async () => {
  const root = await fixtureRepo();
  for (const body of ["no forecast here", "## Size forecast\n\nprose only", `${forecastLine(1, 100)}\n(outside the section)`, `## Size forecast\n\n~~~\n${forecastLine(1, 100)}\n~~~`]) {
    assert.deepEqual(sizeKinds((await lintSpec({ body, repoRoot: root })).findings), []);
  }
});

test("size forecast: lines at any wloc pass without a split finding, for the four planning shapes", async () => {
  const root = await fixtureRepo();
  const run = (...lines) => lintSpec({ body: `## Size forecast\n\n${lines.join("\n")}\n\nwLOC: note`, repoRoot: root });
  // mixed-purpose small change, coherent cross-file change, staged migration, mechanical change
  assert.deepEqual(sizeKinds((await run(forecastLine(1, 30), forecastLine(2, 900), forecastLine(3, 40), forecastLine(4, 2500))).findings), []);
  assert.deepEqual(sizeKinds((await run(forecastLine(1, 1500), forecastLine("b", 1501))).findings), []);
});

test("size forecast: a malformed forecast bullet next to a valid one is a size_forecast_malformed finding, not dropped", async () => {
  const root = await fixtureRepo();
  const valid = "- forecast: slice=1 wloc=200 files=a.mjs";
  const run = (...lines) => lintSpec({ body: `## Size forecast\n\n${lines.join("\n")}`, repoRoot: root });
  for (const line of [
    "- forecast: slice=2 wloc=1800 files=a.mjs, b.mjs",
    "- forecast: slice=2 wloc=1,600 files=a.mjs",
    "- forecast: slice=2 wloc=1600 files=a.mjs trailing note",
    "* forecast: slice=2 wloc=1600 files=a.mjs",
    "- forecast: slice=2 wloc=1600 files=",
    "- Forecast: slice=2 wloc=1800 files=b.mjs",
    "+ forecast: slice=2 wloc=1800 files=b.mjs",
    "1. forecast: slice=2 wloc=1800 files=b.mjs",
    "1) forecast: slice=2 wloc=1800 files=b.mjs",
    "* FORECAST: slice=2 wloc=1800 files=b.mjs",
    "- forecast slice=2 wloc=1800 files=b.mjs",
    "- forecast : slice=2 wloc=1800 files=b.mjs",
    "- Forecast slice=2 wloc=1800 files=b.mjs",
    "- slice=2 wloc=1800 files=b.mjs",
    "1. forecast slice=2 wloc=1800 files=b.mjs",
    "- wloc=1800 slice=2 files=b.mjs",
    "- slice = 2 wloc = 1800 files=b.mjs",
    "- wloc=1800 files=b.mjs",
    "- slice 2: wloc=1800 files=b.mjs",
    "- forecast (slice 2): wloc=1800 files=b.mjs",
    // Accepted fail-closed cost: a list-item prose line containing `wloc =` is claimed.
    "- note: wloc = 130 here",
  ]) {
    const { findings } = await run(valid, line);
    assert.deepEqual(sizeKinds(findings), ["size_forecast_malformed:size-forecast"], line);
    assert.deepEqual(findings.find((f) => f.kind === "size_forecast_malformed").detail, { line }, line);
  }
  // Accepted forms stay clean, including a comma-joined files list.
  assert.deepEqual(sizeKinds((await run(valid, "- forecast: slice=2 wloc=1800 files=a.mjs,b.mjs")).findings), []);
  assert.deepEqual(sizeKinds((await run(valid, "- forecast: slice=2 wloc=1800")).findings), []);
  assert.deepEqual(sizeKinds((await run(valid)).findings), []);
  // Non-list lines are never claimed, even when they look like a forecast.
  assert.deepEqual(sizeKinds((await run(valid, "wLOC = source + 0.25 × test: 130 + 440 and 85 + 600.", "Each slice = one PR.", "Forecast: two slices, both under budget.", "Forecast is below", "The forecast for slice 2 is below.", "forecast: slice=2 wloc=1800 files=b.mjs", "slice=2 wloc=1800 files=b.mjs")).findings), []);
  // A malformed bullet with no valid line reports only the malformed bullet.
  assert.deepEqual(sizeKinds((await run("- forecast: slice=2 wloc=1800 files=a.mjs, b.mjs")).findings), ["size_forecast_malformed:size-forecast"]);
});

test("simplest design: a Size forecast body without the section gives simplest_design_missing; the section, a fenced heading, or no forecast section behave as stated", () => {
  const forecast = "## Size forecast\n\n- forecast: slice=1 wloc=10 files=a.mjs";
  assert.deepEqual(lintSimplestDesign(forecast).map((f) => f.kind), ["simplest_design_missing"]);
  assert.deepEqual(lintSimplestDesign(`${forecast}\n\n## Simplest design\n\nMinimal approach.`), []);
  assert.deepEqual(lintSimplestDesign(`## Simplest design\n\nx\n\n${forecast}`), []);
  assert.deepEqual(lintSimplestDesign(`${forecast}\n\n\`\`\`\n## Simplest design\n\`\`\``).map((f) => f.kind), ["simplest_design_missing"]);
  assert.deepEqual(lintSimplestDesign("## Objective\n\nNo forecast here."), []);
  const matrix = "## AC / DoD matrix\n\n| a | b |\n| --- | --- |\n| x | y |";
  assert.deepEqual(lintSimplestDesign(matrix).map((f) => f.kind), ["simplest_design_missing"]);
  assert.deepEqual(lintSimplestDesign(`${matrix}\n\n## Simplest design\n\nMinimal approach.`), []);
  assert.deepEqual(lintSimplestDesign(`${forecast}\n\n## Simplest design\n\n`).map((f) => f.kind), ["simplest_design_missing"]);
});

const isSpecLintCandidate = (f) => isSourceModule(f) && !f.includes("node_modules") && !/\.test\.mjs$/u.test(f) && f !== "scripts/lib/command-routes.mjs" && commandName(f) !== "scripts/loop/spec-lint.mjs";

test("the spec-lint wiring scan reads .mts files", () => {
  assert.deepEqual(["scripts/loop/x.mts", "scripts/loop/spec-lint.mts", "scripts/loop/x.test.mjs"].filter(isSpecLintCandidate), ["scripts/loop/x.mts"]);
});

test("only the CLI route table wires the spec-lint lint surface; other files may reuse its pure helpers", () => {
  const files = execFileSync("git", ["ls-files", "scripts", "packages", "cli"], { cwd: repoRoot, encoding: "utf8" })
    .split("\n").filter(isSpecLintCandidate);
  // The CLI route table owns the standalone lint surface. The refiner emitter snapshots the
  // same findings by calling lintSpec with the already fetched spec bytes.
  // Match the entry symbol, a quoted spec-lint argv/module-path token (runCli / execFile /
  // spawn / import), and a `[dev-loops] loop spec-lint` shell invocation (including the
  // `cli/index.mjs loop spec-lint` forms) — a prose mention of the subcommand is not
  // wiring. If spec-lint's entry export is ever renamed, update the `lintSpec` token here
  // together with the export.
  const consumer = /lintSpec\b|["'`](?:[^"'`\s]*\/)?spec-lint(?:\.mjs)?["'`]|\b(?:dev-loops\s+)?loop\s+spec-lint\b|cli\/index\.mjs\s+loop\s+spec-lint\b/u;
  const IMPORTS = new Map([
    ["scripts/loop/implementation-brief.mjs", ["citedAdrNumbers", "indexDecisionRecords", "inForceAmenders", "loadKnownRuleIds"]],
    ["scripts/loop/detect-pr-gate-coordination-state.mjs", ["forecastWlocs"]],
    ["scripts/github/_role-template.mjs", ["SPEC_LINT_FINDING_KINDS"]],
    ["scripts/loop/emit-worker-work-order.mjs", ["lintSpec", "forecastPaths"]],
  ]);
  const IMPORT_RE = /import\s*\{([^}]*)\}\s*from\s*"(?:\.\/|\.\.\/loop\/)spec-lint\.m[jt]s";/u;
  const wired = (f, source) => {
    const allowed = IMPORTS.get(commandName(f));
    if (!allowed) return consumer.test(source);
    const imported = (IMPORT_RE.exec(source)?.[1] ?? "").split(",").map((n) => n.trim()).filter(Boolean);
    if (imported.some((n) => !allowed.includes(n))) return true;
    const code = source.replace(/^\s*\/\*[\s\S]*?\*\//gmu, "").replace(/^\s*\/\/.*$/gmu, "").replace(IMPORT_RE, "");
    return consumer.test(commandName(f) === "scripts/loop/emit-worker-work-order.mjs" ? code.replace(/\blintSpec\(/gu, "(") : code);
  };
  const offenders = files.filter((f) => wired(f, readFileSync(path.join(repoRoot, f), "utf8")));
  assert.deepEqual(offenders, []);
  for (const form of ['import { lintSpec } from "../loop/spec-lint.mjs";', 'import { main } from "../loop/spec-lint.mjs";', "lintSpec(x)", 'runCli(["loop", "spec-lint", "--body-file", p])', "execFile('dev-loops', ['loop', 'spec-lint'])", "execSync(`dev-loops loop spec-lint --body-file ${p}`)", "execSync(`dev-loops-run cli/index.mjs loop spec-lint --body-file ${p}`)", "execSync(`node <dev-loops-package-root>/cli/index.mjs loop spec-lint ${p}`)", 'execFileSync("node", ["scripts/loop/spec-lint.mjs", "--body-file", p])']) {
    assert.match(form, consumer, form);
  }
  // The helper-consumer carve-out stays narrow: an entry-point import or an invocation is flagged.
  assert.ok(wired("scripts/loop/implementation-brief.mjs", 'import { main } from "./spec-lint.mjs";'));
  assert.ok(wired("scripts/loop/implementation-brief.mjs", 'import { citedAdrNumbers } from "./spec-lint.mjs";\nspawn("node", ["scripts/loop/spec-lint.mjs"]);'));
  assert.ok(wired("scripts/loop/implementation-brief.mjs", 'import { citedAdrNumbers } from "./spec-lint.mjs";\nconst USAGE = `skills/docs/*-contract.md`;\n/** doc */\nspawn("node", ["scripts/loop/spec-lint.mjs"]);'));
  assert.ok(!wired("scripts/loop/implementation-brief.mjs", '/** runs `loop spec-lint` */\n  /* indented `loop spec-lint` */\nimport { citedAdrNumbers } from "./spec-lint.mjs";'));
  assert.ok(!wired("scripts/loop/implementation-brief.mjs", '// runs `loop spec-lint`\nimport { citedAdrNumbers } from "./spec-lint.mjs";'));
  assert.doesNotMatch("// the grill (refine-plan-file, spec-lint) reads it", consumer);
});

test("lintSpec reports simplest_design_missing for a Size forecast body without the section, and none with it", async () => {
  const root = await fixtureRepo();
  const forecast = "## Size forecast\n\n- forecast: slice=1 wloc=200 files=a.mjs";
  const kinds = async (body) => (await lintSpec({ body, repoRoot: root })).findings.map((f) => f.kind);
  assert.deepEqual(await kinds(forecast), ["simplest_design_missing"]);
  assert.deepEqual(await kinds(`${forecast}\n\n## Simplest design\n\nMinimal approach.`), []);
});

test("DESIGN-SIMPLEST-FIRST is registered, owned by structural-quality, and cited by the grill, refiner and nine agents", async () => {
  const read = (rel) => readFile(path.join(repoRoot, rel), "utf8");
  assert.match(await read("skills/docs/structural-quality.md"), /<!-- rule: DESIGN-SIMPLEST-FIRST -->\n`DESIGN-SIMPLEST-FIRST`: before any code[\s\S]{0,400}rejects[\s\S]{0,200}cost/);
  assert.ok(JSON.parse(await read("skills/docs/required-rules.json")).requiredRules.some((r) => r.id === "DESIGN-SIMPLEST-FIRST"));
  for (const file of ["skills/loop-grill/SKILL.md", "agents/templates/refiner.md"]) {
    assert.match(await read(file), /`## Simplest design` section[\s\S]{0,300}minimal approach[\s\S]{0,100}rejected[\s\S]{0,200}cost comparison/, file);
  }
  assert.match(await read("agents/templates/refiner.md"), /`## Simplest design` section per issue and per slice/);
  assert.match(await read("skills/loop-grill/SKILL.md"), /The synthesized body and every slice also carry a `## Simplest design` section/);
  assert.match(await read("skills/loop-grill/SKILL.md"), /`simplest_design_missing`[\s\S]{0,120}grill or a re-grill[\s\S]{0,400}needs one more grill before its zero-iteration exit/);
  assert.match(await read("skills/loop-grill/SKILL.md"), /`simplest_design_missing` is also not disposable[\s\S]{0,80}only by writing/);
  assert.match(await read("skills/loop-grill/SKILL.md"), /`size_forecast_\*` or `simplest_design_missing` finding blocks `grill-clean`/);
  assert.match(await read("skills/docs/structural-quality.md"), /binds every role[\s\S]{0,200}proposes it to the operator and does not add it/);
  const templated = { "dev-loop": "coordinator", developer: "developer", docs: "docs", fixer: "fixer", "gate-coordinator": "gate-coordinator", judge: "judge", quality: "quality", refiner: "refiner", review: "review" };
  for (const file of ["dev-loop", "developer", "docs", "fixer", "gate-coordinator", "judge", "quality", "refiner", "review"]) {
    const text = await read(templated[file] ? `agents/templates/${templated[file]}.md` : `agents/${file}.agent.md`);
    const cite = text.indexOf("DESIGN-SIMPLEST-FIRST");
    assert.ok(cite >= 0 && (templated[file] || cite < text.search(/^## /m)), `${file} cites the rule before its first heading`);
  }
  for (const file of ["review", "judge"]) {
    assert.match(await read(`agents/templates/${file}.md`), /no AC row[\s\S]{0,40}at least `medium`/, file);
  }
  assert.match(await read("agents/templates/judge.md"), /new file, persisted state or a recovery path that no AC row names[\s\S]{0,60}`defer` on a medium or low cluster[\s\S]{0,80}`act` with the smallest remedy[\s\S]{0,40}on a high cluster[\s\S]{0,40}`reject` on an all-nit cluster/);
  const fixer = await read("agents/templates/fixer.md");
  assert.match(fixer, /Decline an act item if it fails to reproduce or needs a new file, persisted state or recovery path without an AC row under <!-- rule-ref: DESIGN-SIMPLEST-FIRST --> `DESIGN-SIMPLEST-FIRST`\. Record the item and reason, naming any required addition/);
  assert.match(fixer, /Escalate unresolved expert decisions before editing with the question, evidence and options/);
  const grill = await read("skills/loop-grill/SKILL.md");
  const grillCite = grill.indexOf("`DESIGN-SIMPLEST-FIRST` binds the grill");
  assert.ok(grillCite >= 0 && grillCite < grill.indexOf("## State machine"));
  assert.match(grill, /`DESIGN-SIMPLEST-FIRST` binds the grill[\s\S]{0,300}Under `--auto`, the grill fills a gap only inside the approach the target already states[\s\S]{0,100}results comment[\s\S]{0,60}does not write it into the body/);
});

// GRILL-SUBLOOP-SIMPLICITY-REVIEW: the skill places the review, names the prompt source and documents the line the detector accepts.
test("the loop-grill skill schedules the simplicity review after synthesis and documents the accepted line", async () => {
  const skill = await readFile(path.join(repoRoot, "skills/loop-grill/SKILL.md"), "utf8");
  const review = skill.indexOf("**Simplicity review (issue surface, `GRILL-SUBLOOP-SIMPLICITY-REVIEW`):**");
  assert.ok(review > skill.indexOf("## Step 4"), "the review sits inside Step 4");
  assert.ok(review < skill.indexOf("issue edit --repo <owner/repo> --issue <n> --body-file"), "the review runs before the body write");
  assert.ok(review < skill.indexOf("comment-issue.mjs --repo <owner/repo> --issue <n>"), "the review runs before the comment write");
  assert.match(skill, /gate resolve-role --gate review --angle <role>` for every role in `refinement\.roles`/);
  assert.match(skill, /5\. On an issue, a `grill-clean` results comment has the `simplicity-review:/);
  const line = skill.match(/`(simplicity-review: <n> finding\(s\), <n> corrected, <n> rejected)`/)?.[1];
  assert.ok(line, "the documented line exists");
  const results = (text) => [{ body: `## 🔬 Grill / refinement results\n\n${text}`, createdAt: "2026-11-06T10:00:00Z" }];
  assert.equal(readSimplicityReview(results(line.replace("<n> finding(s)", "3 findings").replace("<n> corrected", "2 corrected").replace("<n> rejected", "1 rejected"))).reason === null, true);
});

test("a rule citation with a one-character later segment is read whole", async () => {
  const root = await fixtureRepo({ rules: { requiredRules: [{ id: "LOCAL-PHASE-ONE-AT-A-TIME" }], optOutRules: [] } });
  const result = await lint({ body: "Cites LOCAL-PHASE-ONE-AT-A-TIME.", repoRoot: root });
  assert.deepEqual(result.findings, []);
});

test("ordinary tokens with a one-character later segment are not unknown rule ids", async () => {
  const root = await fixtureRepo({ rules: { requiredRules: [], optOutRules: [] } });
  const result = await lint({ body: "Encodes as UTF-8, hashes with SHA-1, runs GLM-5 and GPT-5 at STEP-1 with zai-org/GLM-5.3.", repoRoot: root });
  assert.deepEqual(result.findings, []);
});

test("an unregistered id with a one-character later segment reports its rule-shaped prefix", async () => {
  const root = await fixtureRepo({ rules: { requiredRules: [], optOutRules: [] } });
  const result = await lint({ body: "Cites FOO-BAR-BAZ-2 and LOCAL-PHASE-ONE-AT-A-TIMES.", repoRoot: root });
  assert.deepEqual(result.findings.map((f) => [f.kind, f.id]), [["unknown_rule_id", "FOO-BAR-BAZ"], ["unknown_rule_id", "LOCAL-PHASE-ONE-AT"]]);
});

test("an unregistered rule-shaped id is still an unknown rule id", async () => {
  const root = await fixtureRepo({ rules: { requiredRules: [], optOutRules: [] } });
  const result = await lint({ body: "Cites FOO-BAR-BAZ.", repoRoot: root });
  assert.deepEqual(result.findings.map((f) => [f.kind, f.id]), [["unknown_rule_id", "FOO-BAR-BAZ"]]);
});

const forecastBody = (wloc) => `## Size forecast\n\n${forecastLine(1, wloc)}`;

test("size band: no wloc, in or out of any former band, gives a finding, and the output carries no band", async () => {
  for (const wloc of [0, 45, 150, 400, 500, 1500, 5000]) assert.deepEqual(lintSizeForecast(forecastBody(wloc)), [], String(wloc));
  const root = await fixtureRepo();
  const bodyFile = path.join(root, "body.md");
  await writeFile(bodyFile, forecastBody(5000));
  const stdout = buffer();
  assert.equal(await main(["--body-file", bodyFile, "--repo-root", root], { stdout: stdout.stream, stderr: buffer().stream }), 0);
  const parsed = JSON.parse(stdout.read());
  assert.deepEqual(parsed.checks.sizeForecast, { status: "ran" });
  assert.deepEqual(parsed.findings.filter((f) => f.kind.startsWith("size_")), []);
});

test("a broken .devloops still exits 2 (CONFIG-LOAD-FAIL-CLOSED)", async () => {
  const root = await fixtureRepo();
  await writeFile(path.join(root, ".devloops"), "gates:\n  size:\n    tiers:\n      default:\n        waiverLoc: 100\n");
  const bodyFile = path.join(root, "body.md");
  await writeFile(bodyFile, `## Size forecast\n\n${forecastLine(1, 500)}`);
  const stdout = buffer();
  assert.equal(await main(["--body-file", bodyFile, "--repo-root", root], { stdout: stdout.stream, stderr: buffer().stream }), 2);
  assert.equal(stdout.read(), "");
});

test("size forecast: files= is optional, a line without it feeds forecastWlocs and a files-less claimed line is not malformed", () => {
  const body = "## Size forecast\n\n- forecast: slice=A wloc=120\n- forecast: slice=B wloc=80 files=a.mjs";
  assert.deepEqual(forecastWlocs(body), [120, 80]);
  assert.deepEqual(lintSizeForecast(body), []);
});

const recoverySpec = (...rows) => ["## AC / DoD matrix", "", "| Acceptance criterion | Completion evidence |", "| --- | --- |", ...rows.map((r) => `| ${r[0]} | ${r[1]} |`), ""].join("\n");

test("state_recovery_rows_missing: a spec adding a lock file without recovery rows is flagged (REFINE-STATE-RECOVERY-ROWS)", () => {
  const flagged = lintStateRecoveryRows(recoverySpec(["The loop writes a lock file per run", "unit test"]));
  assert.deepEqual(flagged.map((f) => f.id), ["crash", "rebuild at the same head", "replacement by a later step"]);
  assert.ok(flagged.every((f) => f.kind === "state_recovery_rows_missing"));
  assert.deepEqual(lintStateRecoveryRows(recoverySpec(["A fail-closed refusal on stale heads", "unit test"])).map((f) => f.id), ["named recovery"]);
});

test("state_recovery_rows_missing: a typed matrix's DoD items count as recovery rows", () => {
  const typed = (...rows) => ["## AC / DoD matrix", "", "| Item | Type (AC/DoD/Non-goal) | Evidence |", "|---|---|---|", ...rows.map((r) => `| ${r[0]} | ${r[1]} | ${r[2]} |`), ""].join("\n");
  const ac = ["The loop writes a lock file", "AC", "a unit test"];
  assert.deepEqual(lintStateRecoveryRows(typed(ac,
    ["The lock survives a crash", "DoD", "x"],
    ["A rebuild at the same head reuses the lock", "DoD", "x"],
    ["A later step replaces the lock", "DoD", "x"])), []);
  assert.equal(lintStateRecoveryRows(typed(ac)).length, 3);
});

test("state_recovery_rows_missing: plurals and lockfile trigger the state check", () => {
  for (const word of ["locks", "receipts", "marker files", "caches", "sentinels", "a lockfile", "plan files"]) {
    const ids = lintStateRecoveryRows(recoverySpec([`The loop writes ${word}`, "unit test"])).map((f) => f.id);
    assert.equal(ids.length, 3, word);
  }
});

test("state_recovery_rows_missing: every fail(s/ed/ing) closed form triggers the named-recovery check", () => {
  for (const phrase of ["fail-closed", "fail closed", "fails closed", "failed closed", "failing closed", "fails-closed"]) {
    const ids = lintStateRecoveryRows(recoverySpec([`The writer ${phrase} on a stale head`, "unit test"])).map((f) => f.id);
    assert.deepEqual(ids, ["named recovery"], phrase);
  }
  for (const phrase of ["fail open", "closed", "failsafe"]) { // empty row: see the separate test below
    assert.deepEqual(lintStateRecoveryRows(recoverySpec([`The writer is ${phrase} on a stale head`, "unit test"])), [], phrase);
  }
});

test("state_recovery_rows_missing: only criterion text is scanned, per row", () => {
  assert.deepEqual(lintStateRecoveryRows(recoverySpec(["The parser rejects bad input", "test/cache.test.mjs covers it"])), []);
  assert.deepEqual(lintStateRecoveryRows(recoverySpec(["The parser rejects bad input", "fail-closed in test/lock.test.mjs"])), []);
});

test("state_recovery_rows_missing: a spec with the three recovery rows and a named recovery yields no finding", () => {
  const clean = recoverySpec(
    ["The loop writes a lock file and refuses fail-closed on a stale head, returning the recovery command", "unit test"],
    ["The lock survives a crash and is reclaimed", "unit test"],
    ["A rebuild at the same head reuses the lock", "unit test"],
    ["A later step replacement of the lock is detected", "unit test"],
  );
  assert.deepEqual(lintStateRecoveryRows(clean), []);
  assert.deepEqual(lintStateRecoveryRows("no matrix here, a lock"), []);
});

test("state_recovery_rows_missing: verb forms and partial rows are matched per keyword", () => {
  const rows = (...c) => recoverySpec(["The loop writes a lock file", "unit test"], ...c.map((r) => [r, "unit test"]));
  for (const replace of ["A later step replaces the lock", "A later step is replacing the lock", "A later step replaced the lock"]) {
    assert.deepEqual(lintStateRecoveryRows(rows("The lock survives a crash", "A same-head rebuild reuses it", replace)), [], replace);
  }
  assert.deepEqual(lintStateRecoveryRows(rows("The lock survives a crash")).map((f) => f.id), ["rebuild at the same head", "replacement by a later step"]);
});

test("state_recovery_rows_missing: lintSpec and the CLI report the finding", async () => {
  const root = await fixtureRepo();
  const body = `${recoverySpec(["The loop writes a lock file", "unit test"])}${FORECAST}`;
  const found = (await lintSpec({ body, repoRoot: root })).findings.filter((f) => f.kind === "state_recovery_rows_missing");
  assert.equal(found.length, 3);
  assert.deepEqual((await lintSpec({ body: `${recoverySpec(["The parser rejects bad input", "unit test"])}${FORECAST}`, repoRoot: root })).findings.filter((f) => f.kind === "state_recovery_rows_missing"), []);
  const bodyFile = path.join(root, "body.md");
  await writeFile(bodyFile, body);
  const stdout = buffer();
  await main(["--body-file", bodyFile, "--repo-root", root], { stdout: stdout.stream, stderr: buffer().stream });
  assert.equal((stdout.read().match(/state_recovery_rows_missing/g) ?? []).length, 3);
});

test("state_recovery_rows_missing: an empty row yields no finding", () => {
  assert.deepEqual(lintStateRecoveryRows(recoverySpec(["", "unit test"])), []);
});

test("spec-lint reports no merge_condition_row and still parses a matrix with a Slice column", async () => {
  const body = [
    "## AC / DoD matrix", "",
    "| Slice | Acceptance criterion | Completion evidence |",
    "|---|---|---|",
    "| a | The parser rejects bad input | unit test |",
    "| b | Size is recorded | the operator's size approval is recorded on the PR |",
    "",
    FORECAST,
  ].join("\n");
  const { findings } = await lintSpec({ body, repoRoot: await fixtureRepo() });
  assert.deepEqual(findings.filter((f) => f.kind === "merge_condition_row"), []);
  assert.equal(lintStateRecoveryRows(body).length, 0);
  assert.equal(detectAcDodMatrix(body).rows.length, 2);
});

test("forecastWlocs returns the wloc of every forecast line under Size forecast, in order, and nothing outside it (GATE-EXEC-CAP-BRAKES growth)", () => {
  assert.deepEqual(forecastWlocs("## Size forecast\n\n- forecast: slice=1 wloc=120 files=a.mjs\n- forecast: slice=2 wloc=380 files=b.mjs,c.mjs\n"), [120, 380]);
  assert.deepEqual(forecastWlocs("## Problem\n\n- forecast: slice=1 wloc=999 files=a.mjs\n"), []);
  assert.deepEqual(forecastWlocs("## Size forecast\n\n```\n- forecast: slice=1 wloc=50 files=a.mjs\n```\n"), []);
});

const adrBody = (files, ...rows) => `${recoverySpec(...rows)}\n## Simplest design\n\nMinimal.\n\n## Size forecast\n\n- forecast: slice=1 wloc=200 files=${files}\n`;
const adrRequired = async (decisions, body, cited = "") => (await lintSpec({ body: `${body}${cited}`, repoRoot: await fixtureRepo({ decisions }) })).findings.filter((f) => f.kind === "adr_required_read");
const adrAdvisory = async (decisions, body, cited = "") => (await lintSpec({ body: `${body}${cited}`, repoRoot: await fixtureRepo({ decisions }) })).advisories;

test("adr_path_match: a .devloops-only forecast body lists nothing, as finding or advisory (L325 replay)", async () => {
  const decisions = Object.fromEntries(Array.from({ length: 45 }, (_, i) => [`${String(i + 1).padStart(4, "0")}-cfg.md`, ["Accepted — 2026-01-01", "Governs .devloops and its keys."]]));
  const result = await lintSpec({ body: adrBody(".devloops", ["row", "evidence"]), repoRoot: await fixtureRepo({ decisions }) });
  assert.deepEqual(result.findings.filter((f) => f.kind === "adr_required_read"), []);
  assert.deepEqual(result.advisories, []);
});

test("adr_path_match: a code path is advisory and never an adr_required_read finding, a rule ID keeps the finding", async () => {
  const decisions = {
    "0001-path.md": ["Accepted — 2026-01-01", "Touches src/hit.mjs."],
    "0002-rule.md": ["Accepted — 2026-01-01", "Owns KNOWN-RULE-ID."],
  };
  const body = adrBody("src/hit.mjs", ["Row `KNOWN-RULE-ID`", "evidence"]);
  assert.deepEqual((await adrRequired(decisions, body)).map((f) => f.id), ["0002"]);
  assert.deepEqual(await adrAdvisory(decisions, body), [{ kind: "adr_path_match", id: "0001", detail: { file: "0001-path.md", names: ["src/hit.mjs"] } }]);
});

test("adr_path_match: a record that names the exact path matches, also at the end of a sentence, and one that holds it only inside a longer path does not", async () => {
  const body = adrBody("src/hit.mjs", ["row", "evidence"]);
  const matches = async (text) => (await adrAdvisory({ "0001-path.md": ["Accepted — 2026-01-01", text] }, body)).length;
  for (const text of ["Touches src/hit.mjs.", "Touches `src/hit.mjs`, and more.", "src/hit.mjs", "See [x](../../src/hit.mjs)."]) assert.equal(await matches(text), 1, text);
  for (const text of ["Touches test/src/hit.mjs.", "Touches src/hit.mjs.bak here.", "Touches src/hit.mjs/inner."]) assert.equal(await matches(text), 0, text);
});

test("adr_required_read: ignore config sources but keep code paths and matrix rules", async () => {
  const configs = [".devloops", ".devloops.yaml", ".devloops.yml", ".devloops.json",
    ".pi/dev-loop/defaults.yaml", ".pi/dev-loop/defaults.yml", ".pi/dev-loop/defaults.json",
    "packages/core/src/config/extension-defaults.yaml"];
  const code = "scripts/loop/check-adr-tripwire.mjs";
  const decisions = { "0001-config.md": ["Accepted — 2026-01-01", [...configs, code, "KNOWN-RULE-ID"].join(" ")] };
  assert.deepEqual(await adrRequired(decisions, adrBody(".devloops", ["row", "evidence"])), []);
  const found = await adrRequired(decisions, adrBody([...configs, code].join(","), ["KNOWN-RULE-ID", "evidence"]));
  assert.deepEqual(found[0].detail.names, [code, "KNOWN-RULE-ID"]);
});

test("adr_required_read: a path match, a rule-ID match, one finding for two names and none for a non-matching record", async () => {
  const body = adrBody("src/hit.mjs,src/other.mjs", ["Row `KNOWN-RULE-ID`", "evidence"]);
  const decisions = {
    "0001-path.md": ["Accepted — 2026-01-01", "Touches src/hit.mjs only."],
    "0002-rule.md": ["Accepted — 2026-01-01", "Owns KNOWN-RULE-ID."],
    "0003-both.md": ["Accepted — 2026-01-01", "Names src/hit.mjs, src/other.mjs and KNOWN-RULE-ID."],
    "0004-none.md": ["Accepted — 2026-01-01", "Names nothing relevant."],
  };
  const found = await adrRequired(decisions, body);
  assert.deepEqual(found.map((f) => f.id), ["0002", "0003"]);
  assert.deepEqual(found[0].detail, { file: "0002-rule.md", names: ["KNOWN-RULE-ID"] });
  assert.deepEqual(found[1].detail, { file: "0003-both.md", names: ["src/hit.mjs", "src/other.mjs", "KNOWN-RULE-ID"] });
  assert.deepEqual((await adrAdvisory(decisions, body)).map((f) => f.id), ["0001"]);
});

test("adr_required_read: the usage text lists the kind", async () => {
  const out = buffer();
  await main(["--help"], { stdout: out.stream, stderr: buffer().stream });
  assert.match(out.read(), /adr_required_read/);
});

test("adr_required_read: a record the body cites in any accepted form is not listed", async () => {
  const decisions = {
    "0001-a.md": ["Accepted — 2026-01-01", "Touches src/hit.mjs."],
    "0002-b.md": ["Accepted — 2026-01-01", "Touches src/hit.mjs."],
    "0003-c.md": ["Accepted — 2026-01-01", "Touches src/hit.mjs."],
  };
  const body = adrBody("src/hit.mjs", ["Row", "evidence"]);
  assert.deepEqual((await adrAdvisory(decisions, body)).map((f) => f.id), ["0001", "0002", "0003"]);
  assert.deepEqual((await adrAdvisory(decisions, body, "\nSee ADR 0001, ADR-0002 and docs/decisions/0003-c.md.\n")).map((f) => f.id), []);
});

test("adr_required_read: superseded and amended records resolve to the latest accepted record; proposed is never listed", async () => {
  const body = adrBody("src/hit.mjs", ["Row", "evidence"]);
  const text = "Touches src/hit.mjs.";
  const found = await adrAdvisory({
    "0001-old.md": ["Superseded by [0002](0002-mid.md)", text],
    "0002-mid.md": ["Superseded by [0003](0003-new.md)", "No match."],
    "0003-new.md": ["Accepted — 2026-01-03", "No match."],
    "0010-base.md": ["Accepted — 2026-01-01", text],
    "0011-amender.md": ["Accepted — 2026-01-02", "Amends ADR 0010."],
    "0020-draft.md": ["Proposed", text],
    "0030-cycle-a.md": ["Superseded by [0031](0031-cycle-b.md)", text],
    "0031-cycle-b.md": ["Superseded by [0030](0030-cycle-a.md)", text],
  }, body);
  assert.deepEqual(found.map((f) => f.id), ["0003", "0011"]);
});

test("adr_required_read: an empty forecast name from a trailing or doubled comma lists nothing", async () => {
  for (const files of ["src/hit.mjs,", "src/hit.mjs,,src/b.mjs"]) {
    const found = await adrAdvisory({
      "0001-hit.md": ["Accepted — 2026-01-01", "Touches src/hit.mjs."],
      "0002-none.md": ["Accepted — 2026-01-01", "Names nothing relevant."],
    }, adrBody(files, ["Row", "evidence"]));
    assert.deepEqual(found.map((f) => f.id), ["0001"], files);
  }
});

test("adr_required_read: a registered rule ID cited only in prose outside the matrix lists nothing", async () => {
  const body = adrBody("src/x.mjs", ["Row without a rule", "evidence"]).replace("Minimal.", "Minimal. Mentions KNOWN-RULE-ID.");
  assert.deepEqual(await adrRequired({ "0001-rule.md": ["Accepted — 2026-01-01", "Owns KNOWN-RULE-ID."] }, body), []);
});

test("adr_required_read: a rule ID matches as a bounded literal and only registered IDs count", async () => {
  const rules = { requiredRules: [{ id: "GATE-EXEC-ROUND-CAP" }, { id: "GATE-EXEC-ROUND-CAP-CHAIN-EXTEND" }], optOutRules: [] };
  const decisions = {
    "0001-long.md": ["Accepted — 2026-01-01", "Owns GATE-EXEC-ROUND-CAP-CHAIN-EXTEND."],
    "0002-short.md": ["Accepted — 2026-01-01", "Owns GATE-EXEC-ROUND-CAP."],
    "0003-unreg.md": ["Accepted — 2026-01-01", "Mentions ADR-0060 and SHA-256."],
  };
  const run = async (row) => (await lintSpec({ body: adrBody("src/x.mjs", [row, "evidence"]), repoRoot: await fixtureRepo({ rules, decisions }) })).findings.filter((f) => f.kind === "adr_required_read");
  assert.deepEqual((await run("Row `GATE-EXEC-ROUND-CAP`")).map((f) => f.id), ["0002"]);
  assert.deepEqual((await run("Row `GATE-EXEC-ROUND-CAP-CHAIN-EXTEND`")).map((f) => f.id), ["0001"]);
  assert.deepEqual(await run("Row ADR-0060 and SHA-256"), []);
});

test("adr_required_read: findings sort by record number after resolution", async () => {
  const found = await adrAdvisory({
    "0001-old.md": ["Superseded by [0005](0005-new.md)", "Touches src/hit.mjs."],
    "0003-direct.md": ["Accepted — 2026-01-01", "Touches src/hit.mjs."],
    "0005-new.md": ["Accepted — 2026-01-05", "No match."],
  }, adrBody("src/hit.mjs", ["Row", "evidence"]));
  assert.deepEqual(found.map((f) => f.id), ["0003", "0005"]);
});

test("adr_required_read: an unknown-status record is never listed and a fenced forecast line is ignored", async () => {
  const decisions = { "0001-odd.md": ["Rejected", "Touches src/hit.mjs."] };
  assert.deepEqual(await adrAdvisory(decisions, adrBody("src/hit.mjs", ["Row", "evidence"])), []);
  const fenced = `${recoverySpec(["Row", "evidence"])}\n## Size forecast\n\n\`\`\`\n- forecast: slice=1 wloc=200 files=src/hit.mjs\n\`\`\`\n`;
  assert.deepEqual(await adrAdvisory({ "0002-ok.md": ["Accepted — 2026-01-01", "Touches src/hit.mjs."] }, fenced), []);
});

test("--issue lints the fetched body like --body-file and exempts only the issue's own ADR", async () => {
  const root = await fixtureRepo({ decisions: { "0002-proposed.md": "Proposed" } });
  const body = "Cites ADR 0042, ADR 0043 and ADR 0002 and MISSING-RULE-ID.";
  const bodyFile = path.join(root, "body.md");
  await writeFile(bodyFile, body);
  const run = async (argv) => {
    const stdout = buffer();
    const calls = [];
    const fetchBody = async (target) => { calls.push(target); return body; };
    assert.equal(await main([...argv, "--repo-root", root], { stdout: stdout.stream, stderr: buffer().stream, fetchBody, detectRepo: () => "o/r" }), 0);
    return { out: JSON.parse(stdout.read()), calls };
  };
  const viaFile = await run(["--body-file", bodyFile]);
  const viaIssue = await run(["--issue", "42"]);
  assert.deepEqual(viaIssue.calls, [{ repo: "o/r", issue: 42 }]);
  const key = ({ kind, id }) => `${kind}:${id}`;
  assert.deepEqual(viaFile.out.findings.map(key), ["unknown_rule_id:MISSING-RULE-ID", "unknown_adr:0042", "unknown_adr:0043", "adr_not_accepted:0002"]);
  assert.deepEqual(viaIssue.out.findings.map(key), ["unknown_rule_id:MISSING-RULE-ID", "unknown_adr:0043", "adr_not_accepted:0002"]);
  assert.deepEqual(viaIssue.out.checks, viaFile.out.checks);
});

test("--issue excludes --body-file, refuses a bad number or repo and fetches nothing", async () => {
  const calls = [];
  const fetchBody = async (target) => { calls.push(target); return ""; };
  const bad = [["--body-file", "b.md", "--issue", "42"], ["--body-file", "", "--issue", "42"], ["--body-file", ""],
    ["--issue", "x"], ["--issue", "0"], ["--issue", "042"], ["--repo", "o/r", "--issue", "42"]];
  for (const argv of bad) {
    const stderr = buffer();
    assert.equal(await main(argv, { stdout: buffer().stream, stderr: stderr.stream, fetchBody, detectRepo: () => "d/r" }), 1, argv.join(" "));
    assert.match(stderr.read(), /Provide exactly one|Invalid --issue|Unknown option/);
  }
  for (const detected of [undefined, "nope"]) {
    const stderr = buffer();
    assert.equal(await main(["--issue", "42"], { stdout: buffer().stream, stderr: stderr.stream, fetchBody, detectRepo: () => detected }), 1);
    assert.match(stderr.read(), /no owner\/name repository detected/);
  }
  assert.deepEqual(calls, []);
});

test("--issue uses the repo detected from --repo-root", async () => {
  const root = await fixtureRepo();
  const calls = [];
  const detected = [];
  const fetchBody = async (target) => { calls.push(target); return ""; };
  const detectRepo = (dir) => { detected.push(dir); return "d/r"; };
  assert.equal(await main(["--issue", "42", "--repo-root", root], { stdout: buffer().stream, stderr: buffer().stream, fetchBody, detectRepo }), 0);
  assert.deepEqual(calls, [{ repo: "d/r", issue: 42 }]);
  assert.deepEqual(detected, [root]);
});

test("--issue exempts only a missing own ADR, not an existing one that is not accepted", async () => {
  const root = await fixtureRepo({ decisions: { "0042-x.md": "Proposed" } });
  const stdout = buffer();
  assert.equal(await main(["--issue", "42", "--repo-root", root], { stdout: stdout.stream, stderr: buffer().stream, fetchBody: async () => "Cites ADR 0042.", detectRepo: () => "o/r" }), 0);
  assert.deepEqual(JSON.parse(stdout.read()).findings.map(({ kind, id }) => `${kind}:${id}`), ["adr_not_accepted:0042"]);
});
