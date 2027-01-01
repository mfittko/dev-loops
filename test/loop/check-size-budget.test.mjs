import assert from "node:assert/strict";
import { test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { initSizeBudgetFixtureRepo, runGitFixture, repeatedLinesContent } from "../_helpers.mjs";

import { matchesGlob } from "@dev-loops/core/analysis/diff-analyzer";
import {
  computeSizeBudget as sizeBudget,
  countCommentChangedLinesByFile as countComments,
  parseNumstatZ,
  resolveFileTier,
} from "@dev-loops/core/loop/size-budget";
import {
  parseCheckSizeBudgetCliArgs,
  evaluatePrSizeBudget,
  evaluateWorkingTreeSizeBudget,
  runCli,
} from "../../scripts/loop/check-size-budget.mts";
import { HOOK_BUNDLE_TARGETS } from "../../scripts/claude/generate-claude-assets.mts";
import { isCommentLine } from "../../scripts/lib/comment-line.mts";

// The inputs the command passes.
const computeSizeBudget = (input) => sizeBudget({ excludedPaths: HOOK_BUNDLE_TARGETS, isCommentLine, ...input });
const countCommentChangedLinesByFile = (diff) => countComments(diff, isCommentLine);

test("CLI and evaluator anchor stale main to origin/main without false size escalation", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "size-anchor-"));
  try {
    await initSizeBudgetFixtureRepo(repoRoot, { headFiles: [{ path: "scripts/upstream.mjs", content: repeatedLinesContent(1600) }] });
    runGitFixture(repoRoot, ["branch", "-f", "stale", "origin/main"]);
    runGitFixture(repoRoot, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    runGitFixture(repoRoot, ["checkout", "--detach", "-q"]);
    runGitFixture(repoRoot, ["branch", "-f", "main", "stale"]);
    runGitFixture(repoRoot, ["commit", "--allow-empty", "-qm", "chore: feature"]);
    const remote = await evaluatePrSizeBudget({ base: "origin/main", repoRoot });
    const local = await evaluatePrSizeBudget({ base: "main", repoRoot });
    assert.equal(local.wholeLogicLoc, remote.wholeLogicLoc);
    assert.equal(local.outcome, remote.outcome);
    assert.equal(local.wholeLogicLoc, 0);
    let out = "";
    await runCli(["--base", "main", "--jq", ".wholeLogicLoc"], { repoRoot, stdout: { write: (text) => { out += text; } } });
    assert.equal(out, `${remote.wholeLogicLoc}\n`);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

const yamlSize = (softLoc) => `version: 1\ngates:\n  size:\n    tiers:\n      default:\n        softLoc: ${softLoc}\n`;
const yamlHard = (absoluteHardLoc) => `version: 1\ngates:\n  size:\n    absoluteHardLoc: ${absoluteHardLoc}\n`;

async function writeRepoFile(repoRoot, relPath, content) {
  await mkdir(path.dirname(path.join(repoRoot, relPath)), { recursive: true });
  await writeFile(path.join(repoRoot, relPath), content, "utf8");
}

// Base commit holds `baseFiles` (origin/main); the head commit adds `headFiles` and 100 code lines.
async function withSizeRepo(baseFiles, headFiles, run) {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "size-base-config-"));
  const git = (...args) => runGitFixture(repoRoot, args);
  const commit = async (files, message) => {
    for (const [relPath, content] of Object.entries(files)) await writeRepoFile(repoRoot, relPath, content);
    git("add", ".");
    git("commit", "-q", "--allow-empty", "-m", message);
  };
  try {
    git("init", "-q", "-b", "main");
    git("config", "commit.gpgsign", "false");
    await commit(baseFiles, "base");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("checkout", "-q", "-b", "feature");
    await commit({ ...headFiles, "scripts/feature.mjs": repeatedLinesContent(100) }, "head");
    await run({ repoRoot, git, commit });
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
}

test("the PR size budget takes gates.size and classify from the base, not from the head or the working tree", async () => {
  const relaxed = `${yamlSize(5000)}classify:\n  extensions:\n    docs: [".mjs"]\n`;
  await withSizeRepo(
    { ".devloops": yamlSize(10), ".pi/dev-loop/defaults.yaml": yamlHard(50) },
    {
      ".devloops": relaxed,
      ".pi/dev-loop/defaults.yaml": yamlHard(9000),
      // A generated hook mirror and a comment line add no logic LOC.
      ".claude/hooks/_bash-command-classify.mjs": "export const mirrored = 1;\n",
      "scripts/comment-only.mjs": "// comment only\n",
    },
    async ({ repoRoot }) => {
      await writeRepoFile(repoRoot, ".devloops", relaxed.replace("5000", "6000"));
      await writeRepoFile(repoRoot, ".pi/dev-loop/defaults.yaml", yamlHard(8000));
      const result = await evaluatePrSizeBudget({ base: "main", repoRoot });
      assert.equal(result.wholeLogicLoc, 100);
      assert.equal(result.thresholds.default.softLoc, 10);
      assert.equal(result.thresholds.absoluteHardLoc, 50);
      assert.equal(result.outcome, "escalate");
      assert.equal(evaluateWorkingTreeSizeBudget({ base: "main", repoRoot }).wholeLogicLoc, 100);
    },
  );
});

test("a base without config files uses the defaults whatever the head and working tree set", async () => {
  await withSizeRepo({ "README.md": "base\n" }, { ".devloops": yamlSize(1) }, async ({ repoRoot }) => {
    await writeRepoFile(repoRoot, ".pi/dev-loop/defaults.yaml", yamlHard(1));
    const result = await evaluatePrSizeBudget({ base: "origin/main", repoRoot });
    assert.equal(result.outcome, "pass");
    assert.equal(result.thresholds.default.softLoc, 400);
    assert.equal(result.thresholds.absoluteHardLoc, 2000);
  });
});

test("a base config that does not load blocks with the file and the recovery, and passes once the base is fixed and fetched", async () => {
  await withSizeRepo({ ".devloops": "gates: [unclosed\n" }, {}, async ({ repoRoot, git, commit }) => {
    const broken = await evaluatePrSizeBudget({ base: "main", repoRoot });
    assert.equal(broken.outcome, "block");
    assert.equal(broken.wholeLogicLoc, 100);
    assert.match(broken.reasons.join(" "), /config errors present \(1\).*\.devloops.*fix the file on the base branch, then run `git fetch origin main`/);

    const byOid = (await evaluatePrSizeBudget({ base: git("rev-parse", "origin/main"), repoRoot })).reasons.join(" ");
    assert.match(byOid, /fix the file on the base branch, then integrate the base into the PR head$/);

    git("checkout", "-q", "main");
    await commit({ ".devloops": yamlSize(400) }, "fix base config");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("checkout", "-q", "feature");
    assert.equal((await evaluatePrSizeBudget({ base: "main", repoRoot })).outcome, "pass");
  });
});

test("an error of the merged base config names both config files", async () => {
  await withSizeRepo({ ".devloops": "version: 1\nmodels:\n  roleTiers:\n    review: nosuchalias\n" }, {}, async ({ repoRoot }) => {
    const result = await evaluatePrSizeBudget({ base: "main", repoRoot });
    assert.equal(result.outcome, "block");
    assert.match(result.reasons.join(" "), /models\.roleTiers\.review.*fix \.devloops or \.pi\/dev-loop\/defaults on the base branch, then run `git fetch origin main`/);
  });
});

test("an unknown key in the base config names the new-key and removed-key recoveries", async () => {
  await withSizeRepo({ ".devloops": "version: 1\nbogusKey: true\n" }, {}, async ({ repoRoot }) => {
    const result = await evaluatePrSizeBudget({ base: "main", repoRoot });
    assert.equal(result.outcome, "block");
    assert.match(result.reasons.join(" "), /bogusKey.*for a new key, integrate the base into the PR head or update dev-loops; for a removed key, delete it from the file on the base branch, then run `git fetch origin main`/);
  });
});

test("a stale local slash branch cannot supply the limits, and only an origin ref names a fetch", async () => {
  await withSizeRepo({ ".devloops": yamlSize(400) }, {}, async ({ repoRoot, git, commit }) => {
    git("update-ref", "refs/remotes/origin/integration/v2", "origin/main");
    git("checkout", "-q", "-b", "integration/v2", "main");
    await commit({ ".devloops": "gates: [unclosed\n" }, "stale local config");
    git("checkout", "-q", "feature");
    assert.equal((await evaluatePrSizeBudget({ base: "integration/v2", repoRoot })).outcome, "pass");

    const local = (await evaluatePrSizeBudget({ base: "refs/heads/integration/v2", repoRoot })).reasons.join(" ");
    assert.match(local, /fix the file on the base branch$/);

    git("update-ref", "refs/remotes/origin/integration/v2", "refs/heads/integration/v2");
    const tracked = (await evaluatePrSizeBudget({ base: "integration/v2", repoRoot })).reasons.join(" ");
    assert.match(tracked, /then run `git fetch origin integration\/v2`$/);
  });
});

test("a base config file that cannot be read blocks and names the file", async () => {
  await withSizeRepo({ ".pi/dev-loop/defaults.yaml": yamlSize(400) }, {}, async ({ repoRoot, git }) => {
    const blob = git("rev-parse", "origin/main:.pi/dev-loop/defaults.yaml");
    await rm(path.join(repoRoot, ".git", "objects", blob.slice(0, 2), blob.slice(2)), { force: true });
    const result = await evaluatePrSizeBudget({ base: "main", repoRoot });
    assert.equal(result.outcome, "block");
    assert.match(result.reasons.join(" "), /\.pi\/dev-loop\/defaults could not be read.*git fetch origin main/);
  });
});

// ---------------------------------------------------------------------------
// Fixtures — small, realistic diff/name-status/numstat inputs. A MIXED diff
// (code + test files present) needs real hunk content so the shared
// classifier (analyzeDiff) doesn't fall back to "ambiguous"; a single-
// category diff needs none (T0-only inference already resolves it).
// ---------------------------------------------------------------------------

const MIXED_DIFF = `diff --git a/src/foo.mjs b/src/foo.mjs
index aaa..bbb 100644
--- a/src/foo.mjs
+++ b/src/foo.mjs
@@ -1,2 +1,5 @@
 function foo() {
+  doWork();
+  doMoreWork();
+  doEvenMoreWork();
   return 1;
 }
diff --git a/test/foo.test.mjs b/test/foo.test.mjs
index ccc..ddd 100644
--- a/test/foo.test.mjs
+++ b/test/foo.test.mjs
@@ -1,1 +1,3 @@
 test("foo", () => {
+  assert.equal(foo(), 1);
+  assert.ok(true);
 });
`;
const MIXED_NAME_STATUS = "M\tsrc/foo.mjs\nM\ttest/foo.test.mjs\n";

function numstatZ(entries) {
  return entries.map(([added, deleted, path]) => `${added}\t${deleted}\t${path}`).join("\0") + "\0";
}

// ---------------------------------------------------------------------------
// matchesGlob / resolveFileTier
// ---------------------------------------------------------------------------

test("matchesGlob: literal path matches exactly, nothing else", () => {
  assert.equal(matchesGlob("config/routes.rb", "config/routes.rb"), true);
  assert.equal(matchesGlob("config/routes2.rb", "config/routes.rb"), false);
});

test("matchesGlob: single '*' matches within one path segment only", () => {
  assert.equal(matchesGlob("app/models/subscription_plan.rb", "app/models/subscription*"), true);
  assert.equal(matchesGlob("app/models/nested/subscription_plan.rb", "app/models/subscription*"), false);
});

test("matchesGlob: '**' matches across path segments", () => {
  assert.equal(matchesGlob("app/frontends/web/index.js", "app/frontends/**"), true);
  assert.equal(matchesGlob("app/frontends/index.js", "app/frontends/**"), true);
});

test("matchesGlob: 'src/**/foo.js' globstar matches zero-or-more segments (including zero)", () => {
  assert.equal(matchesGlob("src/foo.js", "src/**/foo.js"), true);
  assert.equal(matchesGlob("src/a/b/foo.js", "src/**/foo.js"), true);
});

test("matchesGlob: single '*' stays within one segment even with a trailing extension", () => {
  assert.equal(matchesGlob("app/models/x.rb", "app/models/*.rb"), true);
  assert.equal(matchesGlob("app/models/sub/x.rb", "app/models/*.rb"), false);
});

test("matchesGlob: a backslash in a candidate name is no separator", () => {
  assert.equal(matchesGlob("src\\billing\\charge.mjs", "src/billing/*"), false);
  assert.equal(matchesGlob("src/billing/a\\b.mjs", "src/billing/*"), true);
});

test("resolveFileTier: t1 pattern wins over t3, unmatched falls to default", () => {
  const tiers = {
    t1: { patterns: ["src/billing/*"] },
    t3: { patterns: ["src/scaffold/*"] },
  };
  assert.equal(resolveFileTier("src/billing/charge.mjs", tiers), "t1");
  assert.equal(resolveFileTier("src/scaffold/widget.mjs", tiers), "t3");
  assert.equal(resolveFileTier("src/other/thing.mjs", tiers), "default");
});

test("resolveFileTier: a file matching BOTH t1 and t3 patterns resolves to t1", () => {
  const tiers = {
    t1: { patterns: ["src/billing/*"] },
    t3: { patterns: ["src/billing/*"] },
  };
  assert.equal(resolveFileTier("src/billing/charge.mjs", tiers), "t1");
});

test("resolveFileTier: no tiers configured -> every file is default", () => {
  assert.equal(resolveFileTier("src/billing/charge.mjs", {}), "default");
  assert.equal(resolveFileTier("src/billing/charge.mjs", undefined), "default");
});

// ---------------------------------------------------------------------------
// parseNumstatZ
// ---------------------------------------------------------------------------

test("parseNumstatZ: plain files", () => {
  const out = parseNumstatZ(numstatZ([[12, 3, "src/foo.mjs"], [10, 0, "test/foo.test.mjs"]]));
  assert.deepEqual(out, [
    { path: "src/foo.mjs", added: 12, deleted: 3 },
    { path: "test/foo.test.mjs", added: 10, deleted: 0 },
  ]);
});

test("parseNumstatZ: rename record resolves to the NEW path", () => {
  const out = parseNumstatZ("0\t0\t\0old.txt\0new.txt\0");
  assert.deepEqual(out, [{ path: "new.txt", added: 0, deleted: 0 }]);
});

test("parseNumstatZ: binary file ('-' counts) contributes zero LOC", () => {
  const out = parseNumstatZ("-\t-\tbin.dat\0");
  assert.deepEqual(out, [{ path: "bin.dat", added: 0, deleted: 0 }]);
});

test("parseNumstatZ: empty input -> no files", () => {
  assert.deepEqual(parseNumstatZ(""), []);
});

// ---------------------------------------------------------------------------
// computeSizeBudget — outcomes
// ---------------------------------------------------------------------------

const SIZE_CONFIG = {
  testDiscount: 0.25,
  absoluteHardLoc: 2000,
  tiers: {
    default: { softLoc: 400, waiverLoc: 1500 },
    t1: { patterns: ["src/billing/*"], sliceHardLoc: 400 },
  },
};

// <!-- rule-ref: SIZE-RUNTIME-PIN-ACCOUNTING -->
test("runtime pins: four-file runtime upgrade passes without unclassified source", () => {
  const entries = [
    [1, 1, ".node-version"], [1, 1, "package.json"],
    [1, 1, "README.md"], [1, 0, "changes/runtime.md"],
  ];
  const contents = [["24", "25"], ['{"engines":{"node":">=24"}}', '{"engines":{"node":">=25"}}'], ["Node 24", "Node 25"], [null, "- Upgrade runtime"]];
  const diffOutput = entries.map(([, , file], i) => `diff --git a/${file} b/${file}\n--- ${i === 3 ? "/dev/null" : `a/${file}`}\n+++ b/${file}\n@@ -${i === 3 ? "0,0" : "1"} +1 @@\n${contents[i][0] === null ? "" : `-${contents[i][0]}\n`}+${contents[i][1]}\n`).join("");
  const result = computeSizeBudget({
    nameStatusOutput: entries.map(([, , file], i) => `${i === 3 ? "A" : "M"}\t${file}\n`).join(""),
    numstatOutput: numstatZ(entries), diffOutput, sizeConfig: SIZE_CONFIG,
  });
  assert.equal(result.outcome, "pass");
  assert.equal(result.wholeLogicLoc, 0);
  assert.deepEqual(result.reasons, []);
});

test("runtime pins: exact basenames have zero accounting under existing classify rules", () => {
  for (const file of [".nvmrc", ".node-version", ".ruby-version", ".python-version", ".tool-versions", "services/app/.node-version", "test/.node-version"]) {
    for (const rules of [null, { paths: [{ pattern: "**", kind: "code" }], extensions: new Map() }]) {
      const result = computeSizeBudget({ nameStatusOutput: `M\t${file}\n`, numstatOutput: numstatZ([[100, 0, file]]), rules });
      assert.equal(result.outcome, "pass", file);
      assert.equal(result.wholeLogicLoc, 0, file);
    }
  }
  const result = computeSizeBudget({ nameStatusOutput: "M\truntime.node-version\n", numstatOutput: numstatZ([[1, 0, "runtime.node-version"]]) });
  assert.equal(result.outcome, "escalate");
  assert.ok(result.reasons.some((reason) => /SIZE-RUNTIME-PIN-ACCOUNTING/.test(reason)));
  for (const file of ["services\\app\\.node-version", "x\\.nvmrc"]) {
    const backslash = computeSizeBudget({ nameStatusOutput: `M\t${file}\n`, numstatOutput: numstatZ([[100, 0, file]]) });
    assert.equal(backslash.outcome, "escalate", file);
  }
});

test("vendored and generated hook mirrors add 0 logic; look-alike paths still count", () => {
  const logic = (file) => computeSizeBudget({ nameStatusOutput: `A\t${file}\n`, numstatOutput: numstatZ([[500, 0, file]]) }).wholeLogicLoc;
  for (const file of [".claude/hooks/_vendor/sh-syntax/index.mjs", ".claude/hooks/_bash-command-classify.mjs", ".claude/hooks/_gate-round-retirement.mjs"]) {
    assert.equal(logic(file), 0, file);
  }
  for (const file of [".claude/hooks/_not-a-mirror.mjs", ".claude/hooks/hand.mjs", ".claude\\hooks\\_bash-command-classify.mjs", "foo_vendor/x.mjs", "_vendor.mjs", "_vendor/x.mjs", "scripts/_vendor/x.mjs", "packages/core/src/_vendor/x.mjs"]) {
    assert.equal(logic(file), 500, file);
  }
});

test("vendored unknown-category file leaves unclassified accounting; tier-pattern reason names vendored files", () => {
  const vendored = ".claude/hooks/_vendor/sh-syntax/main.wasm";
  const result = computeSizeBudget({ nameStatusOutput: `M\ttools/build-runner\nM\t${vendored}\n`, numstatOutput: numstatZ([[1, 0, "tools/build-runner"], [900, 0, vendored]]) });
  assert.equal(result.outcome, "escalate");
  assert.ok(result.reasons.some((reason) => reason.includes("tools/build-runner") && !reason.includes("main.wasm")));
  const tiered = computeSizeBudget({ nameStatusOutput: "M\t.claude/hooks/_vendor/sh-syntax/index.mjs\n", numstatOutput: numstatZ([[5, 0, ".claude/hooks/_vendor/sh-syntax/index.mjs"]]), sizeConfig: { tiers: { t1: { patterns: [".claude/hooks/**"] } } } });
  assert.equal(tiered.outcome, "block");
  assert.ok(tiered.reasons.some((reason) => reason.includes("configured t1/t3 pattern") && reason.includes("vendored")));
});

test("runtime pins: cannot dilute unknown source", () => {
  const result = computeSizeBudget({ nameStatusOutput: "M\ttools/build-runner\nM\t.node-version\n", numstatOutput: numstatZ([[1, 0, "tools/build-runner"], [100, 0, ".node-version"]]) });
  assert.equal(result.outcome, "escalate");
  assert.ok(result.reasons.some((reason) => reason.includes("tools/build-runner") && !reason.includes(".node-version")));
});

test("runtime pins: unknown diagnostic lists five positive contributors and exact remainder", () => {
  for (const count of [5, 7]) {
    const entries = [[0, 0, "tools/empty"], [100, 0, ".nvmrc"], ...Array.from({ length: count }, (_, i) => [1, 0, `tools/runner-${i}`])];
    const result = computeSizeBudget({ nameStatusOutput: entries.map(([, , file]) => `M\t${file}\n`).join(""), numstatOutput: numstatZ(entries) });
    const reason = result.reasons.find((entry) => entry.includes("substantial unclassified"));
    assert.ok(reason);
    for (let i = 0; i < 5; i++) assert.ok(reason.includes(`tools/runner-${i}`));
    assert.ok(!reason.includes("tools/runner-5") && !reason.includes("tools/empty") && !reason.includes(".nvmrc"));
    assert.equal(reason.includes("+2 more"), count === 7);
    if (count === 5) assert.ok(!reason.includes("more"));
  }
});

test("runtime pins: configured tier refusal remains independent", () => {
  const result = computeSizeBudget({ nameStatusOutput: "M\t.node-version\n", numstatOutput: numstatZ([[1, 1, ".node-version"]]), sizeConfig: { tiers: { t1: { patterns: [".node-version"] } } } });
  assert.equal(result.outcome, "block");
  assert.equal(result.wholeLogicLoc, 0);
  assert.ok(result.reasons.some((reason) => reason.includes("configured t1/t3 pattern")));
  const custom = computeSizeBudget({ nameStatusOutput: "M\t.node-version\n", numstatOutput: numstatZ([[50, 50, ".node-version"]]), sizeConfig: { tiers: { t1: { patterns: [".node-version"] } } }, rules: { paths: [{ pattern: "**", kind: "code" }], extensions: new Map() } });
  assert.equal(custom.outcome, "block");
  assert.ok(custom.reasons.some((reason) => reason.includes("configured t1/t3 pattern")));
});

test("runtime pins: tier-pattern drop and unknown source name both reasons", () => {
  const result = computeSizeBudget({ nameStatusOutput: "M\tdocs/x.md\nM\ttools/build-runner\n", numstatOutput: numstatZ([[1, 1, "docs/x.md"], [1, 1, "tools/build-runner"]]), sizeConfig: { tiers: { t1: { patterns: ["docs/**"] } } } });
  assert.equal(result.outcome, "block");
  assert.ok(result.reasons.some((reason) => reason.includes("tools/build-runner")));
  assert.ok(result.reasons.some((reason) => reason.includes("configured t1/t3 pattern")));
});

test("pass: small mixed change stays under softLoc", () => {
  const result = computeSizeBudget({
    nameStatusOutput: MIXED_NAME_STATUS,
    diffOutput: MIXED_DIFF,
    numstatOutput: numstatZ([[3, 0, "src/foo.mjs"], [2, 0, "test/foo.test.mjs"]]),
    sizeConfig: SIZE_CONFIG,
  });
  assert.equal(result.outcome, "pass");
  assert.equal(result.ok, true);
  // 3 code + 0.25*2 test = 3.5 -> rounds to 4
  assert.equal(result.wholeLogicLoc, 4);
  assert.deepEqual(result.reasons, []);
});

test("escalate: whole-PR logic LOC over softLoc but within waiverLoc", () => {
  const result = computeSizeBudget({
    nameStatusOutput: MIXED_NAME_STATUS,
    diffOutput: MIXED_DIFF,
    numstatOutput: numstatZ([[500, 0, "src/foo.mjs"], [40, 0, "test/foo.test.mjs"]]),
    sizeConfig: SIZE_CONFIG,
  });
  assert.equal(result.outcome, "escalate");
  assert.equal(result.ok, false);
  assert.ok(result.reasons.some((r) => r.includes("default.softLoc")));
});

test("escalate: whole-PR logic LOC over absoluteHardLoc and waiverLoc, and emits no waiver object", () => {
  const result = computeSizeBudget({
    nameStatusOutput: MIXED_NAME_STATUS,
    diffOutput: MIXED_DIFF,
    numstatOutput: numstatZ([[2500, 0, "src/foo.mjs"], [0, 0, "test/foo.test.mjs"]]),
    sizeConfig: SIZE_CONFIG,
  });
  assert.equal(result.outcome, "escalate");
  assert.ok(result.reasons.some((r) => r.includes("absoluteHardLoc") && r.includes("escalating")));
  assert.ok(result.reasons.some((r) => r.includes("default.waiverLoc") && r.includes("escalating")));
  assert.ok(result.reasons.some((r) => r.includes("default.softLoc")));
  assert.equal("waivable" in result, false);
  assert.equal("waiver" in result, false);
});

test("block: config errors present", () => {
  const result = computeSizeBudget({
    nameStatusOutput: MIXED_NAME_STATUS,
    diffOutput: MIXED_DIFF,
    numstatOutput: numstatZ([[3, 0, "src/foo.mjs"]]),
    sizeConfig: SIZE_CONFIG,
    configErrors: [{ path: "gates.size.tiers", message: "invalid" }],
  });
  assert.equal(result.outcome, "block");
  assert.equal(result.configErrorCount, 1);
  assert.ok(result.reasons.some((r) => r.includes("config errors present")));
});

test("block: a mixed diff whose full-diff capture is absent", () => {
  // Best-effort full-diff capture may degrade to empty while name-status still
  // supplies honest surfaces. Angle selection legitimately classifies that from
  // its T0 surfaces (analyzeDiff keeps `ambiguous` false so the code-review
  // core stays in the best-effort subset) — but the size gate needs the FULL
  // diff, so it must stay fail-closed on the missing evidence instead of
  // inheriting the angle path's T0 fallback. wholeLogicLoc comes solely from
  // numstat, so absent full-diff evidence could otherwise read 0 and pass for
  // an arbitrarily large change.
  const result = computeSizeBudget({
    nameStatusOutput: MIXED_NAME_STATUS,
    diffOutput: "",
    numstatOutput: numstatZ([[3, 0, "src/foo.mjs"], [2, 0, "test/foo.test.mjs"]]),
    sizeConfig: SIZE_CONFIG,
  });
  assert.equal(result.outcome, "block");
  assert.equal(result.ambiguous, false, "angle selection still classifies from T0 surfaces");
  assert.equal(result.fullDiffMissing, true, "the size gate has its OWN evidence-availability signal");
  assert.ok(result.reasons.some((r) => r.includes("full-diff capture is absent")));
});

test("block: unclassifiable (ambiguous) diff with a present but category-less full diff", () => {
  // The `diffAnalysis.ambiguous` fail-closed branch: a mixed diff WITH a
  // full-diff capture whose hunks establish no category (context-only hunk) is
  // genuinely unclassifiable. This is the branch the hunk-less-mixed change
  // must not silently disable, so it keeps its own pin independent of the
  // fullDiffMissing signal above.
  const result = computeSizeBudget({
    nameStatusOutput: "M\tsrc/foo.mjs\nM\tassets/logo.png",
    diffOutput: "@@ -1,1 +1,1 @@\n unchanged context line\n",
    numstatOutput: numstatZ([[3, 0, "src/foo.mjs"]]),
    sizeConfig: SIZE_CONFIG,
  });
  assert.equal(result.outcome, "block");
  assert.equal(result.ambiguous, true);
  assert.equal(result.fullDiffMissing, false);
  assert.ok(result.reasons.some((r) => r.includes("unclassifiable")));
});

test("escalate: T1 slice over sliceHardLoc", () => {
  const result = computeSizeBudget({
    nameStatusOutput: "M\tsrc/billing/charge.mjs\n",
    diffOutput: "",
    numstatOutput: numstatZ([[500, 0, "src/billing/charge.mjs"]]),
    sizeConfig: SIZE_CONFIG,
  });
  assert.equal(result.outcome, "escalate");
  assert.equal(result.t1SliceLoc, 500);
  assert.ok(result.reasons.some((r) => r.includes("t1.sliceHardLoc") && r.includes("escalating")));
});

test("escalate: a T1 slice over sliceHardLoc alongside absoluteHardLoc and default.waiverLoc adds one reason line each", () => {
  const result = computeSizeBudget({
    nameStatusOutput: "M\tsrc/billing/charge.mjs\n",
    diffOutput: "",
    numstatOutput: numstatZ([[2500, 0, "src/billing/charge.mjs"]]),
    sizeConfig: SIZE_CONFIG,
  });
  assert.equal(result.outcome, "escalate");
  for (const name of ["t1.sliceHardLoc", "absoluteHardLoc", "default.waiverLoc", "default.softLoc"]) {
    assert.ok(result.reasons.some((r) => r.includes(name) && r.includes("escalating")), name);
  }
});

test("escalate: over default.waiverLoc", () => {
  const result = computeSizeBudget({
    nameStatusOutput: MIXED_NAME_STATUS,
    diffOutput: MIXED_DIFF,
    numstatOutput: numstatZ([[1600, 0, "src/foo.mjs"]]),
    sizeConfig: SIZE_CONFIG,
  });
  assert.equal(result.outcome, "escalate");
  assert.ok(result.reasons.some((r) => r.includes("default.waiverLoc") && r.includes("escalating")));
});

test("an evidence block outranks a size escalation", () => {
  const result = computeSizeBudget({
    nameStatusOutput: MIXED_NAME_STATUS,
    diffOutput: MIXED_DIFF,
    numstatOutput: numstatZ([[2500, 0, "src/foo.mjs"]]),
    sizeConfig: SIZE_CONFIG,
    configErrors: [{ path: "gates.size", message: "invalid" }],
  });
  assert.equal(result.outcome, "block");
  assert.ok(result.reasons.some((r) => r.includes("absoluteHardLoc")));
});

test("parseCheckSizeBudgetCliArgs: the removed --waived and --approved-by flags are unknown arguments", () => {
  assert.throws(() => parseCheckSizeBudgetCliArgs(["--base", "main", "--waived"]), /Unknown argument: --waived/);
  assert.throws(() => parseCheckSizeBudgetCliArgs(["--base", "main", "--approved-by", "x"]), /Unknown argument: --approved-by/);
});

test("default tier: relaxed default (softLoc: null) never escalates on LOC alone", () => {
  // Named for what it actually drives: SIZE_CONFIG has no t3 patterns, so
  // src/scaffold/widget.mjs resolves to the DEFAULT tier here, not t3 (see
  // the genuine t3-resolution test below for that case).
  const result = computeSizeBudget({
    nameStatusOutput: "M\tsrc/scaffold/widget.mjs\n",
    diffOutput: "",
    numstatOutput: numstatZ([[900, 0, "src/scaffold/widget.mjs"]]),
    sizeConfig: {
      ...SIZE_CONFIG,
      tiers: { ...SIZE_CONFIG.tiers, default: { softLoc: null, waiverLoc: null } },
    },
  });
  assert.equal(result.outcome, "pass");
  assert.equal(result.wholeLogicLoc, 900);
  assert.equal(result.tierLogicLoc.default, 900);
});

test("t3 tier: a file matching a configured t3 pattern resolves its LOC under tierLogicLoc.t3, not default", () => {
  // wholeLoc (900) is still measured against the DEFAULT tier's softLoc
  // (400) regardless of which tier the file resolved to — t3 does not give
  // it a relaxed whole-PR ceiling in Phase 1 (see the config-honesty note on
  // SizeTierConfig); resolveFileTier still routes its LOC into tierLogicLoc.t3.
  const result = computeSizeBudget({
    nameStatusOutput: "M\tsrc/scaffold/widget.mjs\n",
    diffOutput: "",
    numstatOutput: numstatZ([[900, 0, "src/scaffold/widget.mjs"]]),
    sizeConfig: {
      ...SIZE_CONFIG,
      tiers: { ...SIZE_CONFIG.tiers, t3: { patterns: ["src/scaffold/*"] } },
    },
  });
  assert.equal(result.outcome, "escalate");
  assert.equal(result.tierLogicLoc.t3, 900);
  assert.equal(result.tierLogicLoc.default, 0);
});

const t3Config = (t3) => ({ ...SIZE_CONFIG, tiers: { ...SIZE_CONFIG.tiers, t3: { patterns: ["src/scaffold/*"], ...t3 } } });

test("t3 thresholds: 900 logic LOC all in t3 with t3.softLoc 1000 passes", () => {
  const result = computeSizeBudget({
    nameStatusOutput: "M\tsrc/scaffold/widget.mjs\n",
    numstatOutput: numstatZ([[900, 0, "src/scaffold/widget.mjs"]]),
    sizeConfig: t3Config({ softLoc: 1000, waiverLoc: 1800 }),
  });
  assert.equal(result.outcome, "pass");
  assert.equal(result.thresholds.t3.softLoc, 1000);
});

test("t3 thresholds: all-t3 above t3.waiverLoc escalates", () => {
  const result = computeSizeBudget({
    nameStatusOutput: "M\tsrc/scaffold/widget.mjs\n",
    numstatOutput: numstatZ([[1200, 0, "src/scaffold/widget.mjs"]]),
    sizeConfig: t3Config({ softLoc: 1000, waiverLoc: 1100 }),
  });
  assert.equal(result.outcome, "escalate");
  assert.ok(result.reasons.some((r) => r.includes("t3.waiverLoc")));
});

test("t3 thresholds: a mixed diff uses the default thresholds on the whole diff", () => {
  const result = computeSizeBudget({
    nameStatusOutput: "M\tsrc/scaffold/widget.mjs\nM\tsrc/other.mjs\n",
    numstatOutput: numstatZ([[900, 0, "src/scaffold/widget.mjs"], [10, 0, "src/other.mjs"]]),
    sizeConfig: t3Config({ softLoc: 1000, waiverLoc: 1800 }),
  });
  assert.equal(result.outcome, "escalate");
  assert.ok(result.reasons.some((r) => r.includes("default.softLoc")));
});

test("t3 thresholds: a sub-0.5 default-tier contribution keeps the default thresholds", () => {
  // One removed default-tier line weighs deletionDiscount (0.25) logic LOC, which rounds to 0.
  const result = computeSizeBudget({
    nameStatusOutput: "M\tsrc/scaffold/widget.mjs\nM\tsrc/other.mjs\n",
    numstatOutput: numstatZ([[900, 0, "src/scaffold/widget.mjs"], [0, 1, "src/other.mjs"]]),
    sizeConfig: t3Config({ softLoc: 1000, waiverLoc: 1800 }),
  });
  assert.equal(result.tierLogicLoc.default, 0);
  assert.equal(result.outcome, "escalate");
  assert.ok(result.reasons.some((r) => r.includes("default.softLoc")));
});

test("t3 thresholds: a t3 tier that sets only softLoc keeps default.waiverLoc", () => {
  const result = computeSizeBudget({
    nameStatusOutput: "M\tsrc/scaffold/widget.mjs\n",
    numstatOutput: numstatZ([[1600, 0, "src/scaffold/widget.mjs"]]),
    sizeConfig: t3Config({ softLoc: 1000 }),
  });
  assert.equal(result.outcome, "escalate");
  assert.ok(result.reasons.some((r) => r.includes("default.waiverLoc")));
});

test("t3 thresholds: absoluteHardLoc escalates an all-t3 diff", () => {
  const result = computeSizeBudget({
    nameStatusOutput: "M\tsrc/scaffold/widget.mjs\n",
    numstatOutput: numstatZ([[2100, 0, "src/scaffold/widget.mjs"]]),
    sizeConfig: t3Config({ softLoc: 3000, waiverLoc: 4000 }),
  });
  assert.equal(result.outcome, "escalate");
  assert.ok(result.reasons.some((r) => r.includes("absoluteHardLoc")));
});

test("tierLogicLoc reconciles with wholeLogicLoc across tiers under a fractional testDiscount", () => {
  // Two test-only files, each contributing testDiscount(0.25) * 2 lines = 0.5
  // logic LOC — one in the default tier, one in t1 (src/billing/*). Rounding
  // each tier's 0.5 subtotal independently (Math.round -> 1 each) and summing
  // the rounded tiers gives wholeLogicLoc = 2, which is what this asserts.
  // Rounding the RAW total (0.5 + 0.5 = 1.0) instead would have produced
  // wholeLogicLoc = 1, unable to reconcile with a tier breakdown of 1 + 1.
  const result = computeSizeBudget({
    nameStatusOutput: "M\tsrc/foo.test.mjs\nM\tsrc/billing/charge.test.mjs\n",
    diffOutput: "",
    numstatOutput: numstatZ([
      [2, 0, "src/foo.test.mjs"],
      [2, 0, "src/billing/charge.test.mjs"],
    ]),
    sizeConfig: SIZE_CONFIG,
  });
  assert.equal(result.tierLogicLoc.default, 1);
  assert.equal(result.tierLogicLoc.t1, 1);
  assert.equal(result.tierLogicLoc.t3, 0);
  assert.equal(result.wholeLogicLoc, 2);
  assert.equal(
    result.wholeLogicLoc,
    result.tierLogicLoc.default + result.tierLogicLoc.t1 + result.tierLogicLoc.t3,
  );
  assert.equal(result.t1SliceLoc, result.tierLogicLoc.t1);
});

// ---------------------------------------------------------------------------
// computeSizeBudget — boundary values (strict `>`, not `>=`)
// ---------------------------------------------------------------------------

test("boundary: absoluteHardLoc — AT threshold does not escalate on it, ABOVE does", () => {
  const atThreshold = computeSizeBudget({
    nameStatusOutput: "M\tsrc/foo.mjs\n",
    diffOutput: "",
    numstatOutput: numstatZ([[2000, 0, "src/foo.mjs"]]),
    sizeConfig: SIZE_CONFIG,
  });
  assert.ok(!atThreshold.reasons.some((r) => r.includes("absoluteHardLoc")));

  const aboveThreshold = computeSizeBudget({
    nameStatusOutput: "M\tsrc/foo.mjs\n",
    diffOutput: "",
    numstatOutput: numstatZ([[2001, 0, "src/foo.mjs"]]),
    sizeConfig: SIZE_CONFIG,
  });
  assert.equal(aboveThreshold.outcome, "escalate");
  assert.ok(aboveThreshold.reasons.some((r) => r.includes("absoluteHardLoc") && r.includes("escalating")));
});

test("boundary: default.waiverLoc — AT threshold does not escalate on it, ABOVE does", () => {
  const atThreshold = computeSizeBudget({
    nameStatusOutput: "M\tsrc/foo.mjs\n",
    diffOutput: "",
    numstatOutput: numstatZ([[1500, 0, "src/foo.mjs"]]),
    sizeConfig: SIZE_CONFIG,
  });
  assert.ok(!atThreshold.reasons.some((r) => r.includes("default.waiverLoc")));

  const aboveThreshold = computeSizeBudget({
    nameStatusOutput: "M\tsrc/foo.mjs\n",
    diffOutput: "",
    numstatOutput: numstatZ([[1501, 0, "src/foo.mjs"]]),
    sizeConfig: SIZE_CONFIG,
  });
  assert.equal(aboveThreshold.outcome, "escalate");
  assert.ok(aboveThreshold.reasons.some((r) => r.includes("default.waiverLoc") && r.includes("escalating")));
});

test("boundary: default.softLoc — AT threshold does not escalate, ABOVE does", () => {
  const atThreshold = computeSizeBudget({
    nameStatusOutput: "M\tsrc/foo.mjs\n",
    diffOutput: "",
    numstatOutput: numstatZ([[400, 0, "src/foo.mjs"]]),
    sizeConfig: SIZE_CONFIG,
  });
  assert.equal(atThreshold.outcome, "pass");

  const aboveThreshold = computeSizeBudget({
    nameStatusOutput: "M\tsrc/foo.mjs\n",
    diffOutput: "",
    numstatOutput: numstatZ([[401, 0, "src/foo.mjs"]]),
    sizeConfig: SIZE_CONFIG,
  });
  assert.equal(aboveThreshold.outcome, "escalate");
  assert.ok(aboveThreshold.reasons.some((r) => r.includes("default.softLoc")));
});

test("boundary: t1.sliceHardLoc — AT threshold does not escalate, ABOVE does", () => {
  const atThreshold = computeSizeBudget({
    nameStatusOutput: "M\tsrc/billing/charge.mjs\n",
    diffOutput: "",
    numstatOutput: numstatZ([[400, 0, "src/billing/charge.mjs"]]),
    sizeConfig: SIZE_CONFIG,
  });
  assert.equal(atThreshold.outcome, "pass");

  const aboveThreshold = computeSizeBudget({
    nameStatusOutput: "M\tsrc/billing/charge.mjs\n",
    diffOutput: "",
    numstatOutput: numstatZ([[401, 0, "src/billing/charge.mjs"]]),
    sizeConfig: SIZE_CONFIG,
  });
  assert.equal(aboveThreshold.outcome, "escalate");
  assert.ok(aboveThreshold.reasons.some((r) => r.includes("t1.sliceHardLoc") && r.includes("escalating")));
});

test("boundary: UNCLASSIFIED_BLOCK_RATIO (source-like denominator) — AT threshold does not block on it, ABOVE does", () => {
  // AT: 500 unknown + 500 code -> sourceChangedLines 1000, ratio 500/1000 = 0.5
  // exactly (strict `>`, so this must not trigger the unclassified block).
  const atThreshold = computeSizeBudget({
    nameStatusOutput: "M\tsrc/foo.mjs\nM\tapp/models/thing.xyz\n",
    diffOutput: MIXED_DIFF,
    numstatOutput: numstatZ([[500, 0, "src/foo.mjs"], [500, 0, "app/models/thing.xyz"]]),
    sizeConfig: SIZE_CONFIG,
  });
  assert.ok(!atThreshold.reasons.some((r) => r.includes("unclassified")));

  // ABOVE: 500 code + 501 unknown -> sourceChangedLines 1001, ratio 501/1001
  // > 0.5 -> escalates as size unavailable.
  const aboveThreshold = computeSizeBudget({
    nameStatusOutput: "M\tsrc/foo.mjs\nM\tapp/models/thing.xyz\n",
    diffOutput: MIXED_DIFF,
    numstatOutput: numstatZ([[500, 0, "src/foo.mjs"], [501, 0, "app/models/thing.xyz"]]),
    sizeConfig: SIZE_CONFIG,
  });
  assert.equal(aboveThreshold.outcome, "escalate");
  assert.ok(aboveThreshold.reasons.some((r) => r.includes("unclassified") && r.includes("size unavailable")));
});

// ---------------------------------------------------------------------------
// computeSizeBudget — generated/lockfile/docs/config exclusion
// ---------------------------------------------------------------------------

test("a lockfile with a large numstat count contributes 0 logic LOC alongside a small code change", () => {
  const result = computeSizeBudget({
    nameStatusOutput: "M\tpackage-lock.json\nM\tsrc/foo.mjs\n",
    diffOutput: MIXED_DIFF,
    numstatOutput: numstatZ([[5000, 0, "package-lock.json"], [3, 0, "src/foo.mjs"]]),
    sizeConfig: SIZE_CONFIG,
  });
  assert.equal(result.outcome, "pass");
  assert.equal(result.wholeLogicLoc, 3);
  assert.equal(result.tierLogicLoc.default, 3);
});

// ---------------------------------------------------------------------------
// computeSizeBudget — fail-closed on substantially unclassified source
// ---------------------------------------------------------------------------

test("a pure-unknown-source diff (all files classify unknown) escalates with a size unavailable reason naming its paths", () => {
  const result = computeSizeBudget({
    nameStatusOutput: "M\tapp/models/subscription.xyz\n",
    diffOutput: "",
    numstatOutput: numstatZ([[500, 0, "app/models/subscription.xyz"]]),
    sizeConfig: SIZE_CONFIG,
  });
  assert.equal(result.outcome, "escalate");
  assert.equal(result.wholeLogicLoc, 0);
  assert.ok(result.reasons.some((r) => r.includes("size unavailable") && r.includes("app/models/subscription.xyz")));
});

test("a pure-Ruby diff computes logic LOC and does NOT block — the seam this PR restores", () => {
  // The bug this PR fixes: before Ruby classification, a Ruby-only diff was all
  // "unknown" -> wholeLogicLoc 0 and a hard unclassified block with no waiver.
  // Now .rb classifies as code, so the size budget computes normally and a
  // small Ruby-only change passes. This pins the integration path, not just the
  // classifier unit.
  const rubyDiff = `diff --git a/app/models/subscription.rb b/app/models/subscription.rb
index aaa..bbb 100644
--- a/app/models/subscription.rb
+++ b/app/models/subscription.rb
@@ -1,2 +1,5 @@
 class Subscription
+  def active?
+    state == :active
+  end
 end
`;
  const result = computeSizeBudget({
    nameStatusOutput: "M\tapp/models/subscription.rb\n",
    diffOutput: rubyDiff,
    numstatOutput: numstatZ([[50, 0, "app/models/subscription.rb"]]),
    sizeConfig: SIZE_CONFIG,
  });
  assert.equal(result.outcome, "pass");
  assert.equal(result.wholeLogicLoc, 50);
  assert.ok(!result.reasons.some((r) => r.includes("unclassified")));
});

test("a mostly-JS diff with a little unknown source still computes normally (no block)", () => {
  const result = computeSizeBudget({
    nameStatusOutput: "M\tsrc/foo.mjs\nM\tweird/thing.xyz\n",
    diffOutput: MIXED_DIFF,
    numstatOutput: numstatZ([[300, 0, "src/foo.mjs"], [10, 0, "weird/thing.xyz"]]),
    sizeConfig: SIZE_CONFIG,
  });
  assert.equal(result.outcome, "pass");
  assert.equal(result.wholeLogicLoc, 300);
});

test("the outcome lists each unknown-category path with changed lines as unclassifiedPaths", () => {
  const result = computeSizeBudget({
    nameStatusOutput: "M\tsrc/foo.mjs\nM\tweird/thing.xyz\nR100\told/mode.xyz\tnew/mode.xyz\n",
    diffOutput: MIXED_DIFF,
    numstatOutput: numstatZ([[300, 0, "src/foo.mjs"], [10, 0, "weird/thing.xyz"], [0, 0, "new/mode.xyz"]]),
    sizeConfig: SIZE_CONFIG,
  });
  // A rename with no changed lines adds no content to review, so it is not listed.
  assert.deepEqual(result.unclassifiedPaths, ["weird/thing.xyz"]);
  assert.deepEqual(computeSizeBudget({ nameStatusOutput: "M\tsrc/foo.mjs\n", diffOutput: MIXED_DIFF, numstatOutput: numstatZ([[3, 0, "src/foo.mjs"]]), sizeConfig: SIZE_CONFIG }).unclassifiedPaths, []);
});

test("a substantially-unclassified diff still escalates when padded with docs+config (docs/config must not dilute the unclassified ratio)", () => {
  // Same shape as the pure-unknown-source case above, but padded with docs/config
  // lines that contribute 0 logicLoc and are NOT source-like: the ratio
  // denominator is source-like changed lines (code + test + unknown) only,
  // so this padding must not dilute unclassifiedRatio below the block
  // threshold. Before the fix, the denominator was ALL changed lines
  // (300 xyz + 300 docs + 100 config = 700, ratio 300/700 = 0.43 -> pass);
  // after the fix, the denominator is source-like lines only (300 xyz,
  // docs/config excluded), so ratio is 300/300 = 1.0 -> still escalates.
  const result = computeSizeBudget({
    nameStatusOutput: "M\tapp/models/subscription.xyz\nM\tdocs/design.md\nM\tconfig/settings.yml\n",
    diffOutput: MIXED_DIFF,
    numstatOutput: numstatZ([
      [300, 0, "app/models/subscription.xyz"],
      [300, 0, "docs/design.md"],
      [100, 0, "config/settings.yml"],
    ]),
    sizeConfig: SIZE_CONFIG,
  });
  assert.equal(result.outcome, "escalate");
  assert.equal(result.wholeLogicLoc, 0);
  assert.ok(result.reasons.some((r) => r.includes("unclassified") && r.includes("size unavailable")));
});

test("a docs-only diff (zero source-like changed lines) does not spuriously block as unclassified source", () => {
  // The unclassifiedRatio guard reads `sourceChangedLines > 0 ? ... : 0`, so a
  // diff with no code/test/unknown lines must take the zero-source false
  // branch: ratio 0, no unclassified block, wholeLogicLoc 0, pass. A `: 0`
  // regressing to `: 1` would spuriously block every docs-only PR — this pins
  // the fail-open direction of the guard.
  const result = computeSizeBudget({
    nameStatusOutput: "M\tdocs/design.md\n",
    diffOutput: MIXED_DIFF,
    numstatOutput: numstatZ([[300, 0, "docs/design.md"]]),
    sizeConfig: SIZE_CONFIG,
  });
  assert.equal(result.outcome, "pass");
  assert.equal(result.wholeLogicLoc, 0);
  assert.ok(!result.reasons.some((r) => r.includes("unclassified")));
});

test("a configured t1 pattern matching a file that classifies unknown (0 LOC) blocks even when unclassified lines are a small share of the diff", () => {
  const result = computeSizeBudget({
    nameStatusOutput: "M\tsrc/foo.mjs\nM\tsrc/billing/charge.xyz\n",
    diffOutput: MIXED_DIFF,
    numstatOutput: numstatZ([[500, 0, "src/foo.mjs"], [10, 0, "src/billing/charge.xyz"]]),
    sizeConfig: SIZE_CONFIG,
  });
  assert.equal(result.outcome, "block");
  assert.ok(result.reasons.some((r) => r.includes("t1/t3 pattern")));
});

// ---------------------------------------------------------------------------
// parseCheckSizeBudgetCliArgs
// ---------------------------------------------------------------------------

test("parseCheckSizeBudgetCliArgs: a '..'-containing --base throws", () => {
  assert.throws(() => parseCheckSizeBudgetCliArgs(["--base", "main..evil"]), /plausible git ref/);
});

test("parseCheckSizeBudgetCliArgs: a '..'-containing --head throws (same denylist as --base)", () => {
  assert.throws(() => parseCheckSizeBudgetCliArgs(["--base", "main", "--head", "feature..evil"]), /plausible git ref/);
});

test("parseCheckSizeBudgetCliArgs: a plain valid --base (and --head) is accepted", () => {
  const options = parseCheckSizeBudgetCliArgs(["--base", "main", "--head", "feature/x"]);
  assert.equal(options.base, "main");
  assert.equal(options.head, "feature/x");
});

// ---------------------------------------------------------------------------
// Comment-aware logic-LOC discount (comment analogue of testDiscount).
// A code file's changed lines that classify as comments are not counted as
// logic; real code, ambiguous, and non-comment lines are counted exactly as
// before. `codeFileDiff(path, lines)` frames pre-built `+`/`-` diff content
// lines under one file header; `repeatLine(sign, text, n)` builds n of them.
// ---------------------------------------------------------------------------

function codeFileDiff(path, contentLines) {
  const header = `diff --git a/${path} b/${path}\nindex aaa..bbb 100644\n--- a/${path}\n+++ b/${path}\n@@ -1,1 +1,1 @@`;
  return `${header}\n${contentLines.join("\n")}\n`;
}

function deletedFileDiff(path, contentLines) {
  const header = `diff --git a/${path} b/${path}\ndeleted file mode 100644\nindex aaa..0000000\n--- a/${path}\n+++ /dev/null\n@@ -1,${contentLines.length} +0,0 @@`;
  return `${header}\n${contentLines.join("\n")}\n`;
}

function repeatLine(sign, text, n) {
  return Array.from({ length: n }, () => `${sign}${text}`);
}

test("countCommentChangedLinesByFile: counts added AND removed comment lines per file, ignores code and headers", () => {
  const diff = codeFileDiff("src/foo.mjs", [
    "+// added comment",
    "+  doWork();",
    "-// removed comment",
    "- return old;",
    "+/* block open */",
    "+ * jsdoc continuation",
  ]);
  const counts = countCommentChangedLinesByFile(diff);
  // 4 comment lines (added //, removed //, block open, jsdoc *); 2 code lines ignored.
  assert.equal(counts.get("src/foo.mjs"), 4);
});

test("countCommentChangedLinesByFile: a content line rendered as `++ `/`-- ` is not read as a file header", () => {
  // A source line whose own content begins with `+ `/`- ` renders as `++ `/`-- `
  // in the diff body; the `+++ `/`--- ` header guard requires a /dev/null or
  // a/|b/ target, so these fall through to the changed-line branch and keep the
  // current file rather than resetting it.
  const diff = codeFileDiff("src/foo.mjs", [
    "+// real comment",
    "++ not a header, added code content",
    "-- not a header, removed code content",
  ]);
  const counts = countCommentChangedLinesByFile(diff);
  // Only the genuine comment counts; the two `++ `/`-- ` content lines are code.
  assert.equal(counts.get("src/foo.mjs"), 1);
});

test("countCommentChangedLinesByFile: attributes removed comment lines of a DELETED code file (--- a/path + +++ /dev/null)", () => {
  // A whole-file deletion sends `+++` to /dev/null, but the `--- a/path` target
  // still names the file, so removed comment lines are attributed to it — a
  // comment-only file deletion is a comment-only diff and must discount.
  const path = "src/legacy.mjs";
  const diff = deletedFileDiff(path, [...repeatLine("-", "// old note", 3), "- doWork();"]);
  const counts = countCommentChangedLinesByFile(diff);
  assert.equal(counts.get(path), 3);
});

test("comment-only DELETION of a code file scores ~0 logic and passes", () => {
  const path = "src/legacy.mjs";
  const result = computeSizeBudget({
    nameStatusOutput: `D\t${path}\n`,
    diffOutput: deletedFileDiff(path, repeatLine("-", "// removed invariant note", 2500)),
    numstatOutput: numstatZ([[0, 2500, path]]),
    sizeConfig: SIZE_CONFIG,
  });
  assert.equal(result.wholeLogicLoc, 0);
  assert.equal(result.outcome, "pass");
});

test("comments-only multi-thousand-line code diff scores ~0 logic and passes", () => {
  const path = "src/foo.mjs";
  const commentLines = repeatLine("+", "// filler invariant note", 2500);
  const result = computeSizeBudget({
    nameStatusOutput: `M\t${path}\n`,
    diffOutput: codeFileDiff(path, commentLines),
    numstatOutput: numstatZ([[2500, 0, path]]),
    sizeConfig: SIZE_CONFIG,
  });
  // Without the discount, 2500 code LOC would exceed absoluteHardLoc (2000)
  // and escalate; comment-awareness drops it to 0.
  assert.equal(result.wholeLogicLoc, 0);
  assert.equal(result.outcome, "pass");
  assert.equal(result.ok, true);
});

test("mixed comment+code diff discounts ONLY the comment lines", () => {
  const path = "src/foo.mjs";
  const lines = [...repeatLine("+", "doWork();", 10), ...repeatLine("+", "// note", 20)];
  const result = computeSizeBudget({
    nameStatusOutput: `M\t${path}\n`,
    diffOutput: codeFileDiff(path, lines),
    numstatOutput: numstatZ([[30, 0, path]]),
    sizeConfig: SIZE_CONFIG,
  });
  // 30 changed lines, 20 comments discounted -> 10 real code lines counted.
  assert.equal(result.wholeLogicLoc, 10);
  assert.equal(result.outcome, "pass");
});

test("pure-code diff is unchanged: no comment lines, every changed line counts as logic", () => {
  const path = "src/foo.mjs";
  const result = computeSizeBudget({
    nameStatusOutput: `M\t${path}\n`,
    diffOutput: codeFileDiff(path, repeatLine("+", "doWork();", 450)),
    numstatOutput: numstatZ([[450, 0, path]]),
    sizeConfig: SIZE_CONFIG,
  });
  assert.equal(result.wholeLogicLoc, 450);
  // 450 > softLoc (400): escalates exactly as it would today.
  assert.equal(result.outcome, "escalate");
});

test("fail-closed: an ambiguous/unparseable changed line is counted as logic, never discounted", () => {
  const path = "src/foo.mjs";
  // A block-comment inner line without a leading `*` sigil is NOT confidently a
  // comment, so isCommentLine rejects it and it stays counted as logic.
  const lines = ["+/* open */", "+free-form text inside the block", "+*/"];
  const counts = countCommentChangedLinesByFile(codeFileDiff(path, lines));
  // Only the two sigil-anchored lines ("/* open */", "*/") are discounted; the
  // free-form middle line is counted.
  assert.equal(counts.get(path), 2);
  const result = computeSizeBudget({
    nameStatusOutput: `M\t${path}\n`,
    diffOutput: codeFileDiff(path, lines),
    numstatOutput: numstatZ([[3, 0, path]]),
    sizeConfig: SIZE_CONFIG,
  });
  assert.equal(result.wholeLogicLoc, 1);
});

test("a license/ownership-only diff passes the size budget with no classify rules (#2732)", () => {
  const paths = [".gitignore", "CODEOWNERS", "LICENSE-MIT", "LICENSE-APACHE", "NOTICE", "LICENSE.md"];
  const result = computeSizeBudget({
    nameStatusOutput: paths.map((p) => `A\t${p}`).join("\n") + "\n",
    diffOutput: paths
      .map((p) => `diff --git a/${p} b/${p}\nnew file mode 100644\n--- /dev/null\n+++ b/${p}\n@@ -0,0 +1,2 @@\n+line one\n+line two\n`)
      .join(""),
    numstatOutput: numstatZ(paths.map((p) => [200, 0, p])),
    sizeConfig: SIZE_CONFIG,
    rules: null,
  });
  assert.equal(result.outcome, "pass");
  assert.ok(!result.reasons.some((r) => r.includes("unclassified")));
});

// deletionDiscount (#3574): removed code lines weigh deletionDiscount (default 0.25).
test("deletion-only code diff counts removed lines at the deletion discount (AC1)", () => {
  const result = computeSizeBudget({ nameStatusOutput: "D\tsrc/gone.mjs\n", numstatOutput: numstatZ([[0, 1300, "src/gone.mjs"]]) });
  assert.equal(result.wholeLogicLoc, 325);
  assert.equal(result.outcome, "pass");
});

test("mixed diff weighs added lines in full and removed lines at the discount, minus comments (AC2)", () => {
  const diffOutput = "diff --git a/src/m.mjs b/src/m.mjs\n--- a/src/m.mjs\n+++ b/src/m.mjs\n@@ -1,8 +1,3 @@\n+// new note\n+const a = 1;\n+const b = 2;\n-// old a\n-// old b\n-// old c\n-// old d\n-const c = 3;\n-const d = 4;\n-const e = 5;\n-const f = 6;\n";
  const result = computeSizeBudget({ nameStatusOutput: "M\tsrc/m.mjs\nM\ttest/m.test.mjs\n", numstatOutput: numstatZ([[3, 8, "src/m.mjs"], [4, 4, "test/m.test.mjs"]]), diffOutput });
  // code: added 3 - 1 comment = 2; removed 8 - 4 comments = 4 * 0.25 = 1; test: 8 lines * 0.25 = 2
  assert.equal(result.wholeLogicLoc, 5);
});

test("deletionDiscount 1 reproduces the undiscounted count (AC4)", () => {
  const result = computeSizeBudget({ nameStatusOutput: "D\tsrc/gone.mjs\n", numstatOutput: numstatZ([[0, 100, "src/gone.mjs"]]), sizeConfig: { deletionDiscount: 1 } });
  assert.equal(result.wholeLogicLoc, 100);
  assert.equal(result.thresholds.deletionDiscount, 1);
});
