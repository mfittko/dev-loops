// Every page of `uiE2e.pages` has a browser suite that a job of `uiE2e.checks`
// runs, and a change of the page alone turns that job on. This runs on the PR
// head, so one PR can add a page and its suite.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "bun:test";
import { parse } from "yaml";

import { matchesGlob } from "@dev-loops/core/analysis/diff-analyzer";
import { readDevloopsFile, readValidationPaths } from "@dev-loops/core/config";
import { evaluateUiE2eScoping } from "@dev-loops/core/loop/ui-e2e-scoping";
import { classifyInspectRunViewerCiChanges } from "../../scripts/loop/inspect-run-viewer-ci-changes.mts";
import { classifyRenderedArtifactCiChanges } from "../../scripts/loop/rendered-artifact-ci-changes.mts";
import { deriveUiE2ePassed } from "../../scripts/loop/detect-pr-gate-coordination-state.mts";

const REPO = path.resolve(import.meta.dirname, "../..");
const policy = readDevloopsFile(REPO).uiE2e;
const rules = readValidationPaths(REPO);
const { jobs } = parse(await readFile(path.join(REPO, ".github/workflows/ci.yml"), "utf8"));
const files = execFileSync("git", ["ls-files"], { cwd: REPO, encoding: "utf8", timeout: 30_000 }).split("\n");
const pageFiles = files.filter((file) => policy.pages.some((pattern) => matchesGlob(file, pattern)));

/** The `changes` job outputs that a change of `page` alone sets to true. */
function jobSwitches(page) {
  const rendered = classifyRenderedArtifactCiChanges([page]);
  return { inspect_run_viewer: classifyInspectRunViewerCiChanges([page]).shouldRun, presentations: rendered.presentations, articles: rendered.articles };
}

function problems(pages, { validationRules = rules, checks = policy.checks } = {}) {
  return pages.flatMap((page) => {
    const rule = validationRules.find((r) => [r.match].flat().some((pattern) => matchesGlob(page, pattern)));
    const suites = (rule?.commands ?? []).flatMap((command) => /^bun run (test:playwright:\S+)$/u.exec(command)?.slice(1) ?? []);
    if (suites.length === 0) return [`${page}: no validation.paths rule names a browser suite`];
    return suites.flatMap((suite) => {
      const running = Object.entries(jobs).filter(([id, job]) => checks.includes(job.name ?? id)
        && (job.steps ?? []).some((step) => String(step.run ?? "").split("\n").some((line) => line.trim() === `bun run ${suite}`)));
      if (running.length === 0) return [`${page}: no job of uiE2e.checks runs ${suite}`];
      const on = running.some(([, job]) => jobSwitches(page)[/^needs\.changes\.outputs\.(\w+) == 'true'$/u.exec(job.if ?? "")?.[1]]);
      return on ? [] : [`${page}: a change of the page does not turn the job of ${suite} on`];
    });
  });
}

test("each page of uiE2e.pages has a suite in a job of uiE2e.checks that its change turns on", () => {
  assert.deepEqual(policy.pages.filter((pattern) => !pageFiles.some((file) => matchesGlob(file, pattern))), [], "each pattern matches a file");
  assert.deepEqual(problems(pageFiles), []);
});

test("a page without a rule, a suite outside the jobs and a page that turns no job on are named", () => {
  const planted = (match, suite) => [{ match, commands: [`bun run test:playwright:${suite}`] }, ...rules];
  assert.deepEqual(problems(["docs/articles/planted.html"]), ["docs/articles/planted.html: no validation.paths rule names a browser suite"]);
  assert.deepEqual(problems(["docs/articles/introducing-dev-loops.html"], { checks: ["viewer-smoke"] }),
    ["docs/articles/introducing-dev-loops.html: no job of uiE2e.checks runs test:playwright:intro-article"]);
  assert.deepEqual(problems(["docs/articles/planted.html"], { validationRules: planted("docs/articles/planted.html", "planted") }),
    ["docs/articles/planted.html: no job of uiE2e.checks runs test:playwright:planted"]);
  assert.deepEqual(problems(["docs/elsewhere/planted.html"], { validationRules: planted("docs/elsewhere/planted.html", "intro-article") }),
    ["docs/elsewhere/planted.html: a change of the page does not turn the job of test:playwright:intro-article on"]);
});

test("with the settings of this repository each uiE2e entry needs a passed check and other paths need none", () => {
  const rollup = (conclusion) => ({ statusCheckRollup: conclusion ? [{ name: "article-smoke", conclusion }] : [] });
  for (const pattern of policy.pages) {
    const page = pageFiles.find((file) => matchesGlob(file, pattern));
    for (const [conclusion, satisfied] of [["SUCCESS", true], ["FAILURE", false], [null, false]]) {
      const r = evaluateUiE2eScoping([page], { policy, uiE2ePassed: deriveUiE2ePassed(rollup(conclusion), policy.checks) });
      assert.deepEqual([r.required, r.satisfied], [true, satisfied], `${page} ${conclusion}`);
    }
  }
  const others = ["README.md", "docs/articles/introducing-dev-loops.md", "docs/articles/assets/other.mjs", "scripts/loop/inspect-run-viewer/server.mts"];
  assert.equal(evaluateUiE2eScoping(others, { policy }).required, false);
});
