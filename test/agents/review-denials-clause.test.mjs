import assert from "node:assert/strict";
import { test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The REVIEW_READ_BOUNDARY steps apply only in scoped angle-review mode.
// Full-PR mode has no work order, so the reviewer hands the denial back.

const repoRoot = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));

for (const rel of ["agents/review.agent.md", ".claude/agents/review.md"]) {
  test(`${rel} limits the REVIEW_READ_BOUNDARY steps to scoped angle-review mode`, () => {
    const lines = fs.readFileSync(path.join(repoRoot, rel), "utf8").split("\n");
    const denials = lines.filter((line) => line.startsWith("- Denials:"));
    assert.equal(denials.length, 1, `${rel} must carry one Denials bullet`);
    const [scoped, fullPr, ...rest] = denials[0].split("`REVIEW_READ_BOUNDARY` marker ")[1].split(". In full-PR mode ");
    assert.equal(rest.length, 0);
    assert.match(scoped, /^in scoped angle-review mode you never replay or split the denied shell text/);
    assert.match(scoped, /next read from the work order's pinned evidence with the native read tool/);
    assert.match(scoped, /scripts\/github\/emit-reviewer-blocked\.mjs/);
    assert.match(fullPr, /no work order and no pinned reads/);
    assert.match(fullPr, /stop and hand back the denial verbatim/);
    assert.match(fullPr, /never replay or split the denied shell text/);
    assert.doesNotMatch(fullPr, /emit-reviewer-blocked/);
  });
}
