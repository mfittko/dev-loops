import assert from "node:assert/strict";
import { test } from "bun:test";
import { fileURLToPath } from "node:url";
import { readValidationPaths } from "../src/config/config.mts";
import { resolveTargetedValidation } from "../src/loop/validation-classify.mts";
import { evaluateUiE2eScoping } from "../src/loop/ui-e2e-scoping.mts";

const repoRules = readValidationPaths(fileURLToPath(new URL("../../../", import.meta.url)));
const policy = { pages: ["site/*.html", "app/view.m*s"], checks: ["pages-smoke", "view-smoke"] };

test("original Simulator views keep their targeted browser suites", () => {
  for (const [path, suites] of [
    ["docs/articles/simulator.html", ["test:playwright:simulator-article"]],
    ["docs/articles/simulator-overview.html", ["test:playwright:simulator-overview-article"]],
    ["docs/articles/assets/simulator-model.mjs", ["test:playwright:simulator-article"]],
    ["docs/articles/assets/simulator-overview-model.mjs", ["test:playwright:simulator-overview-article"]],
    ["docs/articles/assets/simulator-shared.mjs", ["test:playwright:simulator-article", "test:playwright:simulator-overview-article"]],
  ]) {
    assert.deepEqual(resolveTargetedValidation([path], repoRules).gateSuites, suites);
  }
});

test("a new page below a pattern of the policy passes once the checks passed", () => {
  const r = evaluateUiE2eScoping(["./site/brand-new.html", "app/view.mts", "README.md"], { policy, uiE2ePassed: true });
  assert.deepEqual(r, { required: true, pages: ["site/brand-new.html", "app/view.mts"], satisfied: true, reason: null });
});

test("a failed or absent check blocks and names the pages, the checks and uiE2e", () => {
  for (const uiE2ePassed of [false, null]) {
    const r = evaluateUiE2eScoping(["site/a.html"], { policy, uiE2ePassed });
    assert.equal(r.satisfied, false);
    assert.match(r.reason, /site\/a\.html.*pages-smoke, view-smoke.*`uiE2e`/u);
  }
});

test("a path outside the patterns, or no policy, requires nothing", () => {
  for (const r of [
    evaluateUiE2eScoping(["site/sub/a.html", "README.md"], { policy }),
    evaluateUiE2eScoping(["docs/articles/x.html"]),
  ]) {
    assert.deepEqual(r, { required: false, pages: [], satisfied: true, reason: null });
  }
});
