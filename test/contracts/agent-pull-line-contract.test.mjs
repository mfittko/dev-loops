// ADR 2482 row A21: the migrated agent definitions name only the pull line for their
// brief and hold no procedure section that their role template also holds. Covers the sources and the generated assets.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "bun:test";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const read = (file) => readFileSync(path.join(REPO_ROOT, file), "utf8");
const headings = (text) => [...text.matchAll(/^#{2,3} (.+)$/gm)].map((match) => match[1].trim());

// Agent source name, generated asset name and template of each migrated role.
const ROLES = [
  ...["review", "judge", "fixer", "refiner", "gate-coordinator", "developer", "docs", "quality"].map((role) => [role, role, role]),
  ["dev-loop", "dev-loop", "coordinator"],
];
const OTHER_BRIEF_COMMANDS = /implementation-brief|gate runbook|view-issue\.mjs|view-pr\.mjs|emit-(?:fanout-dispatch|judge-work-order|fixer-work-order|coordinator-work-order|worker-work-order)\.mjs/;

for (const [agent, asset, template] of ROLES) {
  for (const file of [`agents/${agent}.agent.md`, `.claude/agents/${asset}.md`]) {
    test(`${file} names the pull line as its only brief command and holds no procedure section of its template (A21)`, () => {
      const text = read(file);
      assert.ok(text.includes("scripts/github/pull-work-order.mjs"), "names the pull command");
      assert.ok(text.includes(`--role ${template}`), "names the bound template pull as the first required read");
      assert.doesNotMatch(text, OTHER_BRIEF_COMMANDS);
      const held = new Set(headings(read(`agents/templates/${template}.md`)));
      assert.deepEqual(headings(text).filter((heading) => held.has(heading)), []);
    });
  }
}

test("the dev-loop agent names the hand-back validator with its --execution flag (A8)", () => {
  assert.match(read("agents/dev-loop.agent.md"), /dev-loops-run --repo-root <checkout> scripts\/loop\/validate-coordinator-handback\.mjs --packet <path> --execution <executionIdentity>/);
});
