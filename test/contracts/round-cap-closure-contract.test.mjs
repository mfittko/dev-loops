import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "bun:test";

import { GATE_DOCS } from "../../scripts/loop/gate-runbook.mts";

// GATE-EXEC-ROUND-CAP states the cap round; the closure round (count cap+1) is gone from the rule.
const read = (rel) => readFile(new URL(`../../${rel}`, import.meta.url), "utf8");

test("GATE-EXEC-ROUND-CAP names the cap-round verdicts and defers the later rounds to GATE-EXEC-CAP-BRAKES", async () => {
  const contract = await read("skills/docs/gate-review-sub-loop-contract.md");
  const rule = contract.split("<!-- rule: GATE-EXEC-ROUND-CAP -->")[1].split("\n")[1];
  for (const text of ["`findings_present`", "`blocked`", "`draft_gate`", "`GATE-EXEC-CAP-BRAKES`", "`scope.capRoundResidue`", "`GATE-EXEC-SOFT-CAP`", "`GATE-EXEC-LOW-ROUND-FLOOR`", "goes ready only on clean current-head `draft_gate` evidence"]) {
    assert.ok(rule.includes(text), text);
  }
  for (const gone of ["`scope.closureRound`", "`closureRound: true`"]) assert.ok(!rule.includes(gone), gone);
});

test("GATE-EXEC-FIXER-CYCLE-BOUND names the draft_gate round cap and no closure round", async () => {
  const contract = await read("skills/docs/gate-coordinator-contract.md");
  const line = contract.split("\n").find((l) => l.startsWith("`GATE-EXEC-FIXER-CYCLE-BOUND`"));
  assert.ok(line.includes("`GATE-EXEC-ROUND-CAP`"));
  assert.ok(!/closure/i.test(line));
});

test("the judge brief names the scoped-round work-order field", async () => {
  const judge = await read("agents/templates/judge.md");
  assert.match(judge, /`closureRound: true`, `GATE-EXEC-CAP-BRAKES`/);
  assert.doesNotMatch(judge, /In a closure round/);
});

test("the draft cap exit rule is deleted and GATE-EXEC-CAP-BRAKES names its default", async () => {
  const contract = await read("skills/docs/gate-review-sub-loop-contract.md");
  const gateText = (await Promise.all(GATE_DOCS.map((name) => read(`skills/docs/${name}`)))).join("\n");
  assert.ok(!gateText.includes(["GATE-EXEC-ROUND-CAP", "EXIT"].join("-")), "the cap exit rule and every reference are gone");
  const brakes = contract.split("<!-- rule: GATE-EXEC-CAP-BRAKES -->")[1].split("\n")[1];
  assert.ok(brakes.includes("(N, default 2, `0` disables the ceiling)"));
  assert.ok(brakes.includes("`- forecast:`"));
  assert.ok((await read("skills/docs/required-rules.json")).includes("forecastWlocs of @dev-loops/core/loop/size-forecast"), "the growth-read detail lives in the enforcementNote");
});

test("GATE-EXEC-ROUND-CAP-THREAD-ROUTE names the stale-thread state", async () => {
  const contract = await read("skills/docs/gate-review-sub-loop-contract.md");
  const rule = contract.split("<!-- rule: GATE-EXEC-ROUND-CAP-THREAD-ROUTE -->")[1].split("\n")[1];
  assert.ok(rule.includes("`staleGateRoundThreadsOnly`"));
});
