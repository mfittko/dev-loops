import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "bun:test";

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const COORDINATOR_DOCS = ["skills/docs/gate-coordinator-contract.md", "skills/docs/gate-coordinator-fanout-contract.md"];
const DOCS = ["agents/templates/gate-coordinator.md", COORDINATOR_DOCS.join("+")];
const readDoc = (doc) => doc.split("+").map(read).join("\n");

// Issue 3436: the gate procedure names one carry-forward input form, the file form, for every step.
for (const doc of ["skills/docs/gate-review-sub-loop-contract.md", ...COORDINATOR_DOCS, "skills/docs/gate-judge-contract.md", "skills/docs/gate-fixer-contract.md", "agents/templates/gate-coordinator.md"]) {
  test(`${doc} has no inline --carry-forward-plan without the -file suffix`, () => {
    for (const line of read(doc).split("\n")) {
      assert.ok(!/--carry-forward-plan(?!-file)/.test(line), `inline form in: ${line.slice(0, 120)}`);
    }
  });
}

// Issue 3415: the gate procedure passes the plan file path, because inline plan JSON puts finding text on the command line.
for (const doc of DOCS) {
  test(`${doc} passes --carry-forward-plan-file in the Phase 2 emitter and Phase 3 fan-in lines, never inline plan JSON`, () => {
    const lines = readDoc(doc).split("\n");
    const fileLines = lines.filter((line) => line.includes("--carry-forward-plan-file"));
    assert.ok(fileLines.some((line) => line.includes("--pending")), "Phase 2 emitter line");
    assert.ok(fileLines.some((line) => line.includes("--carried-angles")), "Phase 3 fan-in line");
    for (const line of lines) {
      assert.ok(!/--carry-forward-plan <json>/.test(line), `inline plan JSON in: ${line.slice(0, 120)}`);
    }
  });
}
