import assert from "node:assert/strict";
import { describe, test } from "bun:test";

import * as fanin from "../src/loop/gate-fanin.mjs";
import {
  consolidateFanin,
  composeReviewVerdict,
  isFullyJudged,
  listOpenActItems,
  toFindingsLogShape,
  planFanoutBatches,
  DEFAULT_MAX_FANOUT_REVIEWERS,
  FANOUT_UNAVAILABLE_MESSAGE,
  fanoutUnavailableError,
  countDistinctReviewers,
  provenanceConsistencyError,
  checkFanoutAngleCoverage,
  checkResolvedAngleEvidence,
  countFreshDispatchUnits,
  fanoutReviewerPairingError,
  freshAngleNames,
  ledgerAngleNames,
  scheduleFanoutWaves,
  backoffMaxConcurrent,
  planDispatchRetry,
  reviewerBudgetPreflight,
  normalizeSeverity,
  applyJudgeDispositions,
  validateJudgeVerdict,
  SCOPE_DRIFT_VERDICTS,
  normalizeScopeDriftVerdict,
  tallySeverities,
  zeroSeverityCounts,
  SEVERITY_ORDER,
  VALID_SEVERITIES,
  NON_DEFECT_SEVERITIES,
  resolveFindingFile,
  hasLocatableShape,
} from "../src/loop/gate-fanin.mjs";
import {
  assertCleanImpliesNoBlockingAct,
  clusterFindings,
  dedupeActListByCluster,
} from "../src/loop/finding-cluster.mjs";

// SEVERITY_ORDER, VALID_SEVERITIES, and NON_DEFECT_SEVERITIES must be frozen
// like this file's other exported vocabulary constants (GATE_CONFIG_KEY,
// LEGACY_SEVERITY_ALIASES, FANIN_SYNTHETIC_ANGLES, JUDGE_DISPOSITIONS) — an
// unfrozen shared array is a footgun a later change could silently corrupt
// for every consumer. Object.freeze on VALID_SEVERITIES/NON_DEFECT_SEVERITIES
// (both Sets) only locks their own properties, not Set.prototype.add/delete,
// so it doesn't block content mutation the way it blocks Array.prototype.push
// on SEVERITY_ORDER below — it's applied for export consistency and to stop
// a stray own-property assignment on the Set object itself.
test("SEVERITY_ORDER, VALID_SEVERITIES, and NON_DEFECT_SEVERITIES are frozen, matching their frozen sibling exports", () => {
  assert.equal(Object.isFrozen(SEVERITY_ORDER), true, "SEVERITY_ORDER must be frozen");
  assert.equal(Object.isFrozen(VALID_SEVERITIES), true, "VALID_SEVERITIES must be frozen");
  assert.equal(Object.isFrozen(NON_DEFECT_SEVERITIES), true, "NON_DEFECT_SEVERITIES must be frozen");
  try {
    assert.throws(() => { SEVERITY_ORDER.push("bogus"); }, TypeError);
  } finally {
    // If the freeze above ever regresses, the push actually succeeds BEFORE
    // assert.throws fails — clean up the pushed entry so that regression
    // fails only THIS test, instead of leaving "bogus" in the shared
    // module-level SEVERITY_ORDER where every later order-dependent test in
    // this file (zeroSeverityCounts/tallySeverities below) would fail too.
    const bogusIndex = SEVERITY_ORDER.indexOf("bogus");
    if (bogusIndex !== -1) SEVERITY_ORDER.splice(bogusIndex, 1);
  }
});

function cleanAngle(angle) {
  return { angle, verdict: "clean", findings: [] };
}

function findingAngle(angle, severity, summary = "issue", extra = {}) {
  return {
    angle,
    verdict: "findings_present",
    findings: [{ severity, summary, ...extra }],
  };
}

describe("normalizeSeverity (trim, case-sensitive, before alias lookup)", () => {
  // Deliberately case-SENSITIVE: a mixed-case value is a forged/malformed input. Case-folding it
  // would let a forged "severity=NIT" marker pass VALID_SEVERITIES and auto-defer-close.
  // A non-string passes through so that the caller's validation rejects it.
  for (const [input, expected] of [
    ["high ", "high"], [" high", "high"], [" high \t", "high"],
    [" must-fix ", "high"], ["worth-fixing-now\n", "medium"],
    ["HIGH", "HIGH"], ["Must-Fix", "Must-Fix"], [" Bogus ", "Bogus"],
    [undefined, undefined], [null, null], [42, 42],
  ]) {
    test(`${JSON.stringify(input)} normalizes to ${JSON.stringify(expected)}`, () => {
      assert.equal(normalizeSeverity(input), expected);
    });
  }
});

describe("zeroSeverityCounts", () => {
  test("returns one zeroed key per SEVERITY_ORDER entry", () => {
    assert.deepEqual(zeroSeverityCounts(), { high: 0, question: 0, medium: 0, low: 0, nit: 0 });
  });

  test("returns a fresh object on every call — mutating one call's result leaves the next call's result untouched", () => {
    const first = zeroSeverityCounts();
    first.high = 99;
    const second = zeroSeverityCounts();
    assert.equal(second.high, 0);
    assert.notEqual(first, second);
  });
});

describe("tallySeverities", () => {
  test("an empty findings list tallies to the zero map", () => {
    assert.deepEqual(tallySeverities([]), zeroSeverityCounts());
  });

  test("counts each finding under its already-canonical severity", () => {
    const counts = tallySeverities([{ severity: "high" }, { severity: "high" }, { severity: "low" }]);
    assert.deepEqual(counts, { high: 2, question: 0, medium: 0, low: 1, nit: 0 });
  });

  test("normalizes a legacy spelling onto its canonical bucket before counting", () => {
    const counts = tallySeverities([
      { severity: "must-fix" },
      { severity: "worth-fixing-now" },
      { severity: "nice-to-have" },
      { severity: "defer" },
    ]);
    assert.deepEqual(counts, { high: 1, question: 0, medium: 1, low: 2, nit: 0 });
  });

  test("an unrecognized severity (after normalization) is excluded from the tally rather than inflating an unknown key", () => {
    const counts = tallySeverities([{ severity: "bogus" }, { severity: "high" }]);
    assert.deepEqual(counts, { high: 1, question: 0, medium: 0, low: 0, nit: 0 });
    assert.deepEqual(Object.keys(counts).sort(), [...SEVERITY_ORDER].sort());
  });

  test("a nullish findings argument throws rather than tallying to a silent zero map", () => {
    assert.throws(() => tallySeverities(undefined));
    assert.throws(() => tallySeverities(null));
  });

  test("a nullish individual finding throws rather than being silently skipped", () => {
    assert.throws(() => tallySeverities([null, { severity: "nit" }]));
    assert.throws(() => tallySeverities([undefined, { severity: "nit" }]));
  });
});

describe("consolidateFanin — defectKey", () => {
  test("a valid defectKey survives fan-in and toFindingsLogShape; a malformed key is dropped", () => {
    const result = consolidateFanin({
      angleResults: [
        findingAngle("correctness", "medium", "a", { defectKey: "AC-2.row:3" }),
        findingAngle("security", "medium", "b", { defectKey: "not valid" }),
        findingAngle("holistic", "medium", "c", { defectKey: "x".repeat(65) }),
      ],
    });
    assert.equal(result.findings[0].defectKey, "AC-2.row:3");
    assert.equal("defectKey" in result.findings[1], false);
    assert.equal("defectKey" in result.findings[2], false);
    const shaped = toFindingsLogShape(result.findings);
    assert.equal(shaped[0].defectKey, "AC-2.row:3");
    assert.equal("defectKey" in shaped[1], false);
    assert.equal("defectKey" in toFindingsLogShape([{ severity: "low", angle: "a", summary: "s", defectKey: "bad key" }])[0], false);
  });
});

describe("consolidateFanin — verdict", () => {
  test("clean when all angles clean", () => {
    const result = consolidateFanin({
      angleResults: [cleanAngle("scope"), cleanAngle("coverage")],
    });
    assert.equal(result.verdict, "clean");
    assert.equal(result.findings.length, 0);
    assert.equal(result.counts.angles, 2);
    assert.equal(result.counts.blocking, 0);
    assert.deepEqual(result.malformed, []);
  });

  test("findings_present when a blocking-severity finding remains (default high)", () => {
    const result = consolidateFanin({
      angleResults: [cleanAngle("scope"), findingAngle("correctness", "high")],
    });
    assert.equal(result.verdict, "findings_present");
    assert.equal(result.counts.blocking, 1);
    assert.equal(result.findings.length, 1);
    assert.equal(result.findings[0].disposition, "unjudged");
  });

  test("clean when only non-blocking findings remain under default policy", () => {
    const result = consolidateFanin({
      angleResults: [findingAngle("docs", "defer")], // legacy alias input — must normalize
    });
    assert.equal(result.verdict, "clean");
    assert.equal(result.counts.findings, 1);
    assert.equal(result.counts.blocking, 0);
    assert.equal(result.findings[0].severity, "low");
    assert.deepEqual(result.counts.bySeverity, { high: 0, medium: 0, low: 1, question: 0, nit: 0 });
    assert.equal(result.findings[0].disposition, "unjudged");
  });

  // [finding severity, blocking list (undefined: default), verdict]; legacy spellings on either side normalize.
  for (const [severity, blockCleanOnFindingSeverities, verdict] of [
    ["medium", undefined, "clean"],
    ["medium", ["high", "medium"], "findings_present"],
    ["low", ["defer"], "findings_present"],
    ["defer", ["low"], "findings_present"],
    ["must-fix", undefined, "findings_present"],
    ["worth-fixing-now", ["must-fix", "worth-fixing-now"], "findings_present"],
    ["nice-to-have", undefined, "clean"],
  ]) {
    test(`severity gating: a ${severity} finding under blocking list ${JSON.stringify(blockCleanOnFindingSeverities) ?? "default"} is ${verdict}`, () => {
      const result = consolidateFanin({ angleResults: [findingAngle("kiss", severity)], blockCleanOnFindingSeverities });
      assert.equal(result.verdict, verdict);
    });
  }

  test("a severity with incidental whitespace validates and blocks identically to its trimmed form", () => {
    // consolidate-fanin.mjs's own artifact-shape floor trims before validating
    // (see scripts/loop/consolidate-fanin.mjs's validateArtifactShape); this
    // pins that consolidateFanin itself is just as tolerant, so the two never
    // disagree on whether "high " is a valid, blocking severity.
    const result = consolidateFanin({ angleResults: [findingAngle("kiss", "high ")] });
    assert.equal(result.verdict, "findings_present");
    assert.equal(result.malformed.length, 0);
    assert.equal(result.findings[0].severity, "high");
  });

  test("question and nit are non-defect categories: never blocking under the default policy", () => {
    const result = consolidateFanin({
      angleResults: [findingAngle("scope", "question"), findingAngle("docs", "nit")],
    });
    assert.equal(result.verdict, "clean");
    assert.equal(result.counts.blocking, 0);
    assert.deepEqual(result.counts.bySeverity, { high: 0, medium: 0, low: 0, question: 1, nit: 1 });
    // Fan-in never disposes a question or a nit: both stay unjudged.
    const question = result.findings.find((f) => f.severity === "question");
    const nit = result.findings.find((f) => f.severity === "nit");
    assert.equal(question.disposition, "unjudged");
    assert.equal(nit.disposition, "unjudged");
  });

  test("a LOCATABLE question (real file + positive-integer line) leaves fan-in unjudged", () => {
    const result = consolidateFanin({
      angleResults: [findingAngle("scope", "question", "why this approach?", { file: "src/a.mjs", line: 12 })],
    });
    assert.equal(result.verdict, "clean");
    assert.equal(result.findings[0].disposition, "unjudged");
    assert.equal(result.findings[0].file, "src/a.mjs");
    assert.equal(result.findings[0].line, 12);
  });

  test("blocked when any angle result is malformed/missing", () => {
    const cases = [
      [cleanAngle("scope"), null],
      [cleanAngle("scope"), { angle: "x", verdict: "bogus", findings: [] }],
      [{ angle: "x", verdict: "clean", findings: "nope" }],
      [{ verdict: "clean", findings: [] }], // missing angle
      [{ angle: "x", verdict: "findings_present", findings: [] }], // findings_present w/o findings
      [{ angle: "x", verdict: "clean", findings: [{ severity: "high", summary: "y" }] }], // clean w/ findings
      [{ angle: "x", verdict: "findings_present", findings: [{ severity: "nope", summary: "y" }] }],
      [{ angle: "x".repeat(201), verdict: "clean", findings: [] }], // pathologically long angle
    ];
    for (const angleResults of cases) {
      const result = consolidateFanin({ angleResults });
      assert.equal(result.verdict, "blocked", JSON.stringify(angleResults));
      assert.ok(result.malformed.length > 0);
      assert.equal(result.findings.length, 0);
    }
  });

  test("verifiedItems: rejects a non-array, a non-string or empty entry, and the field on another angle", () => {
    const cases = [
      { angle: "acceptance-criteria", verdict: "clean", findings: [], verifiedItems: "item" },
      { angle: "acceptance-criteria", verdict: "clean", findings: [], verifiedItems: ["ok", ""] },
      { angle: "pr-checklist", verdict: "clean", findings: [], verifiedItems: ["   "] },
      { angle: "pr-checklist", verdict: "clean", findings: [], verifiedItems: [42] },
      { angle: "correctness", verdict: "clean", findings: [], verifiedItems: ["item"] },
    ];
    for (const entry of cases) {
      const result = consolidateFanin({ angleResults: [entry] });
      assert.equal(result.verdict, "blocked", JSON.stringify(entry));
      assert.match(result.malformed[0].reason, /verifiedItems/);
    }
  });

  test("verifiedItems: an empty array on determinism and correctness is treated as absent (#2568)", () => {
    const result = consolidateFanin({
      angleResults: [
        { angle: "determinism", verdict: "clean", findings: [], verifiedItems: [] },
        { angle: "correctness", verdict: "clean", findings: [], verifiedItems: [] },
        { angle: "security", verdict: "clean", findings: [] },
      ],
    });
    assert.equal(result.verdict, "clean");
    assert.deepEqual(result.malformed, []);
    assert.ok(!JSON.stringify(result).includes("verifiedItems"));
  });

  test("verifiedItems: accepted on acceptance-criteria, pr-checklist and a delta-suffixed base", () => {
    const result = consolidateFanin({
      angleResults: [
        { angle: "acceptance-criteria", verdict: "clean", findings: [], verifiedItems: ["a"] },
        { angle: "pr-checklist", verdict: "clean", findings: [], verifiedItems: [] },
        { angle: "acceptance-criteria-delta-at-abc1234", verdict: "clean", findings: [], verifiedItems: ["b"] },
      ],
    });
    assert.equal(result.verdict, "clean");
    assert.deepEqual(result.malformed, []);
  });

  // Boundary fixture for MAX_ANGLE_NAME_LENGTH (200): pins the accept side so
  // the 201-char reject fixture above cannot be satisfied by silently
  // tightening the guard from `>` to `>=` (which would also reject a
  // legitimate 200-char name).
  test("an angle name at exactly the 200-char cap is accepted, not malformed", () => {
    const result = consolidateFanin({ angleResults: [cleanAngle("x".repeat(200))] });
    assert.equal(result.verdict, "clean");
    assert.equal(result.malformed.length, 0);
  });
});

describe("consolidateFanin — multi-angle merge", () => {
  test("flattens findings across angles with angle attribution + severity counts", () => {
    const result = consolidateFanin({
      angleResults: [
        {
          angle: "scope",
          verdict: "findings_present",
          findings: [
            { severity: "high", summary: "a", file: "src/a.mjs", line: 10, recommendation: "fix it" },
            { severity: "low", summary: "b" },
          ],
        },
        findingAngle("docs", "medium", "c"),
        cleanAngle("kiss"),
      ],
      blockCleanOnFindingSeverities: ["high", "medium"],
    });
    assert.equal(result.verdict, "findings_present");
    assert.equal(result.counts.angles, 3);
    assert.equal(result.counts.findings, 3);
    assert.equal(result.counts.blocking, 2);
    assert.deepEqual(result.counts.bySeverity, { high: 1, medium: 1, low: 1, question: 0, nit: 0 });
    const scopeFinding = result.findings.find((f) => f.angle === "scope" && f.severity === "high");
    assert.equal(scopeFinding.file, "src/a.mjs");
    assert.equal(scopeFinding.line, 10);
    assert.equal(scopeFinding.recommendation, "fix it");
    assert.equal(scopeFinding.disposition, "unjudged");
  });

  test("empty angle set is clean", () => {
    const result = consolidateFanin({ angleResults: [] });
    assert.equal(result.verdict, "clean");
    assert.equal(result.counts.angles, 0);
  });
});

describe("toFindingsLogShape", () => {
  test("maps consolidated findings into write-gate-findings-log --findings shape", () => {
    const consolidated = consolidateFanin({
      angleResults: [
        {
          angle: "scope",
          verdict: "findings_present",
          findings: [{ severity: "high", summary: "a", file: "src/a.mjs", recommendation: "x" }],
        },
        findingAngle("docs", "low", "b"),
      ],
    });
    const shaped = toFindingsLogShape(consolidated.findings);
    assert.deepEqual(shaped, [
      { severity: "high", angle: "scope", summary: "a", disposition: "unjudged", recommendation: "x", files: ["src/a.mjs"] },
      { severity: "low", angle: "docs", summary: "b", disposition: "unjudged" },
    ]);
  });

  test("tolerates missing/empty input", () => {
    assert.deepEqual(toFindingsLogShape(undefined), []);
    assert.deepEqual(toFindingsLogShape([]), []);
  });

  test("carries a positive-integer line through", () => {
    const consolidated = consolidateFanin({
      angleResults: [
        {
          angle: "scope",
          verdict: "findings_present",
          findings: [{ severity: "high", summary: "a", file: "src/a.mjs", line: 42 }],
        },
      ],
    });
    const shaped = toFindingsLogShape(consolidated.findings);
    assert.deepEqual(shaped, [
      { severity: "high", angle: "scope", summary: "a", disposition: "unjudged", files: ["src/a.mjs"], line: 42 },
    ]);
  });

  test("drops a non-positive-integer or non-numeric line", () => {
    const shaped = toFindingsLogShape([
      { severity: "high", angle: "a", summary: "x", line: 0 },
      { severity: "high", angle: "a", summary: "y", line: -1 },
      { severity: "high", angle: "a", summary: "z", line: 1.5 },
      { severity: "high", angle: "a", summary: "w", line: "42" },
    ]);
    for (const entry of shaped) {
      assert.equal("line" in entry, false);
    }
  });
});

describe("planFanoutBatches", () => {
  // [angle count, cap (undefined: default 8, invalid: default), batch sizes]
  for (const [count, cap, sizes] of [
    [0, undefined, []], [3, 8, [3]], [8, 8, [8]], [10, 8, [8, 2]],
    [9, undefined, [8, 1]], [9, 0, [8, 1]], [9, -1, [8, 1]],
  ]) {
    test(`${count} angles at cap ${cap ?? "default"} give batches of ${JSON.stringify(sizes)}`, () => {
      assert.equal(DEFAULT_MAX_FANOUT_REVIEWERS, 8);
      const angles = Array.from({ length: count }, (_, i) => `a${i}`);
      const result = planFanoutBatches(angles, cap);
      assert.equal(result.degraded, sizes.length > 1);
      assert.deepEqual(result.batches.map((batch) => batch.length), sizes);
      assert.deepEqual(result.batches.flat(), angles);
    });
  }
});

describe("fanoutUnavailableError / route-to-conductor contract (AC4)", () => {
  test("FANOUT_UNAVAILABLE_MESSAGE is the documented stable signal", () => {
    assert.equal(FANOUT_UNAVAILABLE_MESSAGE, "fan-out unavailable — route to conductor");
  });

  test("fanoutUnavailableError carries the route-to-conductor signal", () => {
    const err = fanoutUnavailableError();
    assert.ok(err instanceof Error);
    assert.equal(err.message, FANOUT_UNAVAILABLE_MESSAGE);
    assert.equal(err.routeToConductor, true);
    assert.equal(err.code, "FANOUT_UNAVAILABLE");
  });

  test("fanoutUnavailableError appends a diagnostic detail but keeps the matchable prefix", () => {
    const err = fanoutUnavailableError("subagent tool not honored at child depth");
    assert.ok(err.message.startsWith(FANOUT_UNAVAILABLE_MESSAGE));
    assert.ok(err.message.includes("subagent tool not honored"));
    assert.equal(err.routeToConductor, true);
  });
});

describe("provenance consistency (closes the self-produced loophole)", () => {
  test("countDistinctReviewers counts distinct reviewer/dispatchId identities only", () => {
    assert.equal(countDistinctReviewers([]), 0);
    assert.equal(countDistinctReviewers([{ angle: "a" }]), 0); // no identity
    assert.equal(countDistinctReviewers([{ angle: "a", reviewer: "x" }, { angle: "b", reviewer: "x" }]), 1); // dup
    assert.equal(countDistinctReviewers([{ angle: "a", reviewer: "x" }, { angle: "b", dispatchId: "y" }]), 2);
    assert.equal(countDistinctReviewers("nope"), 0);
  });

  test("provenanceConsistencyError accepts consistent provenance", () => {
    assert.equal(provenanceConsistencyError({ distinctReviewers: 0, perAngle: [] }), null);
    assert.equal(provenanceConsistencyError({ distinctReviewers: 2, perAngle: [{ angle: "a", reviewer: "x" }, { angle: "b", reviewer: "y" }] }), null);
  });

  test("provenanceConsistencyError rejects the {n, perAngle:[]} loophole and over-claims", () => {
    assert.match(provenanceConsistencyError(null), /must be an object/);
    assert.match(provenanceConsistencyError({ distinctReviewers: 1.5, perAngle: [] }), /non-negative integer/);
    assert.match(provenanceConsistencyError({ distinctReviewers: 2, perAngle: [] }), /perAngle must be non-empty/);
    assert.match(provenanceConsistencyError({ distinctReviewers: 2, perAngle: [{ angle: "a", reviewer: "x" }] }), /exceeds distinct recorded reviewer identities/);
  });
});

describe("countFreshDispatchUnits (AC7 — grouped-dispatch-aware provenance floor)", () => {
  const grouped = (spec) => spec.split(" ").map((entry) => {
    const [angle, group] = entry.split(":");
    return group ? { angle, group } : { angle };
  });
  for (const [label, perAngle, units] of [
    ["ungrouped angles count one each", grouped("a b c"), 3],
    ["a group of N counts once", grouped("a:g1 b:g1 c:g1"), 1],
    ["10 angles in 4 groups", grouped("a:g1 b:g1 c:g1 d:g2 e:g2 f:g3 g:g3 h:g3 i:g4 j:g4"), 4],
    ["groups plus ungrouped angles", grouped("a:g1 b:g1 c d"), 3],
    ["a carried angle is excluded", [{ angle: "a", group: "g1" }, { angle: "b", group: "g1", carriedFromHead: "abc1234" }], 1],
    ["null input", null, 0],
    ["string input", "nope", 0],
  ]) {
    test(`${label}: ${units} dispatch units`, () => {
      assert.equal(countFreshDispatchUnits(perAngle), units);
    });
  }
});

describe("freshAngleNames", () => {
  test("returns distinct fresh angle names, excluding carried ones", () => {
    assert.deepEqual(
      freshAngleNames([{ angle: "a" }, { angle: "b" }, { angle: "a" }, { angle: "c", carriedFromHead: "abc1234" }]),
      ["a", "b"],
    );
    assert.deepEqual(freshAngleNames(null), []);
  });
});

describe("ledgerAngleNames", () => {
  test("returns distinct angle names (fresh and carried) in catalog order", () => {
    assert.deepEqual(
      ledgerAngleNames([{ angle: "a" }, { angle: "c", carriedFromHead: "abc1234" }, { angle: "a" }, { angle: " " }, null, { angle: "b" }], ["a", "b", "c"]),
      ["a", "b", "c"],
    );
    assert.deepEqual(ledgerAngleNames(null, []), []);
  });

  test("with catalogOrder, follows catalog order and puts unknown angles last in lexicographic order", () => {
    const perAngle = [{ angle: "z" }, { angle: "b" }, { angle: "y" }, { angle: "a" }];
    assert.deepEqual(ledgerAngleNames(perAngle, ["a", "b"]), ["a", "b", "y", "z"]);
    assert.deepEqual(ledgerAngleNames([...perAngle].reverse(), ["a", "b"]), ["a", "b", "y", "z"]);
    assert.deepEqual(ledgerAngleNames(perAngle, []), ["a", "b", "y", "z"]);
  });

  test("canonicalizes a delta-suffixed row before catalog ordering and configured-group matching", async () => {
    const catalog = ["left-1", "group-a", "group-b", "left-2", "left-3", "left-4", "left-5", "left-6", "left-7"];
    const perAngle = [...catalog].reverse().map((angle) => ({ angle: angle === "group-b" ? "group-b-delta-at-current-head" : angle }));
    const names = ledgerAngleNames(perAngle, catalog);
    assert.deepEqual(names, catalog, "the delta spelling occupies its base angle's catalog rank");

    const { resolveFanoutGroups } = await import("../src/config/config.mjs");
    const config = { version: 1, gates: { fanout: { groups: [{ name: "configured", angles: ["group-a", "group-b"] }] } } };
    assert.deepEqual(resolveFanoutGroups(config, "draft", names), [
      { name: "configured", angles: ["group-a", "group-b"] },
      { name: "group:left-1+left-2+left-3+left-4+left-5", angles: ["left-1", "left-2", "left-3", "left-4", "left-5"] },
      { name: "group:left-6+left-7", angles: ["left-6", "left-7"] },
    ]);
  });
});

describe("fanoutReviewerPairingError fails closed on empty membership", () => {
  const shared = [{ angle: "a", reviewer: "x", group: "g" }, { angle: "b", reviewer: "x", group: "g" }];
  test("an empty resolvedGroups array rejects a shared reviewer", () => {
    assert.match(fanoutReviewerPairingError(shared, []), /does not place all of them in one group \(no recorded dispatch membership\)/);
  });
  test("an empty dispatchUnits array is a shape error", () => {
    assert.match(fanoutReviewerPairingError(shared, [{ name: "g", angles: ["a", "b"] }], []), /dispatchUnits is empty/);
    assert.match(fanoutReviewerPairingError(shared, null, []), /dispatchUnits is empty/);
  });
});

describe("fanoutReviewerPairingError (#1431 — one scoped reviewer per fresh angle)", () => {
  const by = (angle, reviewer, extra = {}) => ({ angle, reviewer, ...extra });
  const carried = { carriedFromHead: "abc1234" };
  for (const [label, perAngle] of [
    ["an empty ledger", []],
    ["a null ledger", null],
    ["a string ledger", "nope"],
    ["one reviewer for one angle", [by("a", "x")]],
    ["distinct reviewers", [by("a", "x"), by("b", "y")]],
    ["distinct dispatchIds", [{ angle: "a", dispatchId: "d1" }, { angle: "b", dispatchId: "d2" }]],
    ["a carried angle sharing a fresh angle's reviewer", [by("a", "x"), by("b", "x", carried)]],
    ["two carried angles sharing a reviewer", [by("a", "x", carried), by("b", "x", carried)]],
    ["a shared reviewer under one declared group", [by("a", "x", { group: "docs-surface" }), by("b", "x", { group: "docs-surface" })]],
  ]) {
    test(`accepts ${label}`, () => {
      assert.equal(fanoutReviewerPairingError(perAngle), null);
    });
  }

  const shared = /reviewer "x" is recorded for fresh angles: a, b/;
  for (const [label, perAngle, ...patterns] of [
    ["one reviewer on two fresh angles", [by("a", "x"), by("b", "x")], shared, /one-scoped-reviewer-per-angle contract/, /inline_single_agent/],
    // Two identities for two angles would satisfy a cardinality check, but "x" still covers both.
    ["a padded ledger with duplicate-angle entries", [by("a", "x"), by("b", "x"), by("a", "y")], shared],
    ["a fresh angle with no reviewer identity", [by("a", "x"), { angle: "b" }], /fresh angle\(s\) with no recorded reviewer identity: b/],
    ["a shared reviewer under different declared groups", [by("a", "x", { group: "docs-surface" }), by("b", "x", { group: "process" })], shared],
    ["a shared reviewer with a group on one entry only", [by("a", "x", { group: "docs-surface" }), by("b", "x")], shared],
  ]) {
    test(`rejects ${label}`, () => {
      const error = fanoutReviewerPairingError(perAngle);
      for (const pattern of patterns) assert.match(error, pattern);
    });
  }

  test("a dispatchId collision is labeled dispatchId in the error, not reviewer", () => {
    const error = fanoutReviewerPairingError([
      { angle: "a", dispatchId: "d1" },
      { angle: "b", dispatchId: "d1" },
    ]);
    assert.match(error, /dispatchId "d1" is recorded for fresh angles: a, b/);
    assert.doesNotMatch(error, /reviewer "d1"/);
  });

  describe("resolvedGroups cross-check (closes the self-attested-group loophole)", () => {
    const RESOLVED_GROUPS = [
      { name: "docs-surface", angles: ["a", "b"] },
      { name: "process", angles: ["c", "d"] },
      { name: "e", angles: ["e"] }, // ungrouped angle resolves to its own singleton
    ];

    test("without resolvedGroups (omitted), any single shared group label is accepted (today's permissive default)", () => {
      assert.equal(
        fanoutReviewerPairingError([
          { angle: "a", reviewer: "x", group: "anything" },
          { angle: "c", reviewer: "x", group: "anything" },
        ]),
        null,
      );
    });

    test("accepts a shared identity whose group is exactly a configured dispatch unit", () => {
      assert.equal(
        fanoutReviewerPairingError(
          [
            { angle: "a", reviewer: "x", group: "docs-surface" },
            { angle: "b", reviewer: "x", group: "docs-surface" },
          ],
          RESOLVED_GROUPS,
        ),
        null,
      );
    });

    test("rejects a fabricated group label spanning angles the configured table splits into DIFFERENT groups", () => {
      const error = fanoutReviewerPairingError(
        [
          { angle: "a", reviewer: "x", group: "everything" },
          { angle: "c", reviewer: "x", group: "everything" },
        ],
        RESOLVED_GROUPS,
      );
      assert.match(error, /does not place all of them in one group/);
    });

    test("rejects a fabricated group label spanning an angle the table never groups at all", () => {
      const error = fanoutReviewerPairingError(
        [
          { angle: "a", reviewer: "x", group: "everything" },
          { angle: "e", reviewer: "x", group: "everything" },
        ],
        RESOLVED_GROUPS,
      );
      assert.match(error, /does not place all of them in one group/);
    });

    // Issue 2180 (Path A) / ADR 0048: the emitter no longer splits a sanctioned
    // resolveFanoutGroups auto-chunk bundle into per-angle singletons — it
    // shares one reviewer for the whole bundle, same as a configured group.
    // Prove the merge guard remains the fail-closed authority for that
    // widened emitter behavior: a shared identity is honored ONLY when
    // resolveFanoutGroups itself placed every covered angle in the SAME
    // resolved unit — a fabricated group spanning angles the resolver split
    // into DIFFERENT auto-chunk bundles still fails closed, so removing the
    // emitter's singleton-split does not reopen the #2100/#2101 fail-open.
    test("(issue 2180 / ADR 0048) accepts a shared identity for a REAL resolveFanoutGroups auto-chunk bundle (positive)", async () => {
      const { resolveFanoutGroups } = await import("../src/config/config.mjs");
      // No configured groups; default maxAnglesPerGroup (5) auto-chunks
      // ["a", "b"] into ONE leftover bundle "group:a+b".
      const config = { version: 1 };
      const groups = resolveFanoutGroups(config, "preApproval", ["a", "b"]);
      assert.deepEqual(groups, [{ name: "group:a+b", angles: ["a", "b"] }]);
      const error = fanoutReviewerPairingError(
        [
          { angle: "a", reviewer: "x", group: "group:a+b" },
          { angle: "b", reviewer: "x", group: "group:a+b" },
        ],
        groups,
      );
      assert.equal(error, null);
    });

    test("(issue 2180 / ADR 0048) rejects a fabricated group label spanning angles resolveFanoutGroups auto-chunked into DIFFERENT leftover bundles (adversarial fail-closed)", async () => {
      const { resolveFanoutGroups } = await import("../src/config/config.mjs");
      // maxAnglesPerGroup: 1 forces every leftover angle into its OWN
      // single-angle bundle, so "a" and "b" resolve to DIFFERENT units.
      const config = { version: 1, gates: { fanout: { maxAnglesPerGroup: 1 } } };
      const groups = resolveFanoutGroups(config, "preApproval", ["a", "b"]);
      assert.deepEqual(groups, [{ name: "a", angles: ["a"] }, { name: "b", angles: ["b"] }]);
      const error = fanoutReviewerPairingError(
        [
          { angle: "a", reviewer: "x", group: "fabricated" },
          { angle: "b", reviewer: "x", group: "fabricated" },
        ],
        groups,
      );
      assert.match(error, /does not place all of them in one group/);
    });

    test("(issue 2180 / ADR 0048) rejects a shared group claim spanning an angle resolveFanoutGroups never resolved (maps to null) (adversarial fail-closed)", () => {
      const resolvedGroups = [{ name: "group:a+b", angles: ["a", "b"] }];
      const error = fanoutReviewerPairingError(
        [
          { angle: "a", reviewer: "x", group: "group:a+b" },
          { angle: "unresolved-angle", reviewer: "x", group: "group:a+b" },
        ],
        resolvedGroups,
      );
      assert.match(error, /does not place all of them in one group/);
    });

    test("per-angle mode (resolveFanoutGroups emits one singleton unit per angle) rejects ANY shared identity across units, regardless of the declared group label — gate:full no longer collapses to singletons (ADR 0048)", () => {
      const perAngleModeGroups = [
        { name: "a", angles: ["a"] },
        { name: "b", angles: ["b"] },
      ];
      const error = fanoutReviewerPairingError(
        [
          { angle: "a", reviewer: "x", group: "docs-surface" },
          { angle: "b", reviewer: "x", group: "docs-surface" },
        ],
        perAngleModeGroups,
      );
      assert.match(error, /does not place all of them in one group/);
    });
  });
});

describe("fanoutReviewerPairingError × the shipped preApproval grouping (light-track grouped provenance)", () => {
  async function shippedPreApprovalGroups() {
    const os = await import("node:os");
    const { mkdtemp, rm } = await import("node:fs/promises");
    const path = await import("node:path");
    const { loadDevLoopConfig } = await import("../src/config/config.mjs");
    const { resolveFanoutGroups } = await import("../src/config/config.mjs");
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-gatefanin-preapproval-"));
    try {
      const { config } = await loadDevLoopConfig({ repoRoot: tmpDir });
      const angles = config.gates.preApproval.angles.map((a) => (typeof a === "string" ? a : a.name));
      return { config, angles, groups: resolveFanoutGroups(config, "preApproval", angles) };
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  }

  test("a light-track ledger recording one reviewer per resolved dispatch UNIT passes under the shipped grouped default", async () => {
    const { groups } = await shippedPreApprovalGroups();
    // One distinct reviewer per dispatch unit: each resolved group cap-split
    // into chunks of at most 5 angles (the 6-angle design-solid group emits
    // two units), every angle in a unit sharing that unit's reviewer + group.
    const dispatchUnits = groups.flatMap((g) => {
      const chunks = [];
      for (let i = 0; i < g.angles.length; i += 5) chunks.push({ name: g.name, angles: g.angles.slice(i, i + 5) });
      return chunks;
    });
    const perAngle = dispatchUnits.flatMap((u, i) =>
      u.angles.map((angle) => ({ angle, reviewer: `rev-${i}`, group: u.name })),
    );
    assert.equal(fanoutReviewerPairingError(perAngle, groups), null);
    // One reviewer across the whole 6-angle group spans two base units.
    const solid = groups.find((g) => g.angles.length > 5);
    const spanning = solid.angles.map((angle) => ({ angle, reviewer: "rev-solid", group: solid.name }));
    assert.match(fanoutReviewerPairingError(spanning, groups), /does not place all of them in one group/);
    // The design-quality set collapses: fewer fresh dispatch units than fresh angles.
    assert.ok(countFreshDispatchUnits(perAngle) < freshAngleNames(perAngle).length);
  });

  test("regression: one reviewer covering two angles the table places in DIFFERENT units still fails closed under the grouped default", async () => {
    const { groups } = await shippedPreApprovalGroups();
    const simplicity = groups.find((g) => g.name === "design-simplicity");
    const solid = groups.find((g) => g.name === "design-solid");
    // dry (design-simplicity) + srp (design-solid) are placed in different units.
    const error = fanoutReviewerPairingError(
      [
        { angle: simplicity.angles[0], reviewer: "x", group: "design-quality" },
        { angle: solid.angles[0], reviewer: "x", group: "design-quality" },
      ],
      groups,
    );
    assert.match(error, /does not place all of them in one group/);
  });

  test("holistic shares one reviewer identity with its leftover auto-chunk unit, and keeps its own per-angle entry", async () => {
    const { groups } = await shippedPreApprovalGroups();
    const holisticUnit = groups.find((g) => g.angles.includes("holistic"));
    assert.match(holisticUnit.name, /^group:/);
    assert.ok(holisticUnit.angles.length > 1 && holisticUnit.angles.length <= 5);
    const perAngle = holisticUnit.angles.map((angle) => ({ angle, reviewer: "leftover-rev", group: holisticUnit.name }));
    assert.equal(fanoutReviewerPairingError(perAngle, groups), null);
    assert.equal(perAngle.filter((e) => e.angle === "holistic").length, 1);
  });

  test("regression: holistic sharing a reviewer with an angle in a DIFFERENT unit still fails closed", async () => {
    const { groups } = await shippedPreApprovalGroups();
    const holisticUnit = groups.find((g) => g.angles.includes("holistic"));
    const solid = groups.find((g) => g.name === "design-solid");
    const error = fanoutReviewerPairingError(
      [
        { angle: "holistic", reviewer: "x", group: holisticUnit.name },
        { angle: solid.angles[0], reviewer: "x", group: holisticUnit.name },
      ],
      groups,
    );
    assert.match(error, /does not place all of them in one group/);
  });
});

describe("checkFanoutAngleCoverage (#1196 — mandatory angles + angle-pool membership)", () => {
  const recorded = (...names) => names.map((angle) => ({ angle }));
  // [label, recorded angles, options, missingMandatory, foreignAngles]
  for (const [label, perAngle, options, missingMandatory, foreignAngles] of [
    ["all mandatory recorded and in the pool", recorded("pr-checklist", "yagni"), { mandatoryAngles: ["pr-checklist"], pool: ["yagni", "pr-checklist", "dry"] }, [], []],
    ["every absent mandatory angle", recorded("yagni"), { mandatoryAngles: ["pr-checklist", "acceptance-criteria", "yagni"] }, ["pr-checklist", "acceptance-criteria"], []],
    ["an ad-hoc label outside the pool", recorded("dry", "made-up-angle"), { mandatoryAngles: [], pool: ["dry", "kiss"] }, [], ["made-up-angle"]],
    ["no pool skips the foreign check", recorded("anything"), { mandatoryAngles: [] }, [], []],
    ["a delta suffix counts for its base angle", recorded("pr-checklist-delta-at-current-head"), { mandatoryAngles: ["pr-checklist"], pool: ["pr-checklist"] }, [], []],
    ["non-array input", undefined, { mandatoryAngles: ["a"] }, ["a"], []],
    ["unusable entries", [null, { angle: "" }, "nope"], { mandatoryAngles: [] }, [], []],
    ["the synthetic pr-checklist angle is never foreign", recorded("pr-checklist", "made-up-angle"), { mandatoryAngles: [], pool: ["dry", "kiss"] }, [], ["made-up-angle"]],
    ["the delta-suffixed synthetic angle is never foreign", recorded("pr-checklist-delta-at-current-head"), { mandatoryAngles: [], pool: ["dry", "kiss"] }, [], []],
    ["base name plus lowercase match", recorded("Coverage", "Scope-delta-at-ABC123", "Rogue"), { mandatoryAngles: ["coverage", "scope"], pool: ["coverage", "scope"] }, [], ["Rogue"]],
  ]) {
    test(label, () => {
      assert.deepEqual(checkFanoutAngleCoverage(perAngle, options), { missingMandatory, foreignAngles });
    });
  }
});

describe("checkResolvedAngleEvidence (#1783 — fan-in catch for a resolved angle with neither an artifact nor a proven carry)", () => {
  const recorded = (...names) => names.map((angle) => ({ angle }));
  // [label, resolved angles, evidence, missingAngles]. Grouped dispatch still writes one artifact per angle.
  for (const [label, resolved, evidence, missing] of [
    ["a non-mandatory angle with no artifact and no carry is missing", ["correctness", "yagni", "dry"], { recordedAngles: recorded("correctness", "yagni"), carriedAngles: [] }, ["dry"]],
    ["a proven carry covers an angle", ["correctness", "yagni", "dry"], { recordedAngles: recorded("correctness", "yagni"), carriedAngles: ["dry"] }, []],
    ["one artifact per grouped angle covers all", ["correctness", "dry", "kiss"], { recordedAngles: recorded("correctness", "dry", "kiss"), carriedAngles: [] }, []],
    ["delta-suffixed artifacts count for their base angle", ["correctness", "dry"], { recordedAngles: recorded("correctness-delta-at-abc123"), carriedAngles: ["dry"] }, []],
    ["artifacts and carries match case-insensitively", ["correctness", "Dry", "KISS"], { recordedAngles: recorded("correctness", "dry"), carriedAngles: ["kiss"] }, []],
    ["delta and case together", ["coverage", "scope"], { recordedAngles: recorded("Coverage", "Scope-delta-at-ABC123", "Rogue") }, []],
    ["non-array resolved angles", undefined, {}, []],
    ["unusable artifact entries prove nothing", ["dry"], { recordedAngles: [null, { angle: "" }, "nope"] }, ["dry"]],
  ]) {
    test(label, () => {
      assert.deepEqual(checkResolvedAngleEvidence(resolved, evidence).missingAngles, missing);
    });
  }
});

describe("scheduleFanoutWaves (#1601 — bounded-concurrency wave plan via scheduleParallelWaves)", () => {
  const units = (names) => names.map((n) => ({ name: n, angles: [n] }));

  // [unit names, maxConcurrent (undefined or invalid: 5), units of each wave]
  for (const [names, cap, waves] of [
    ["", 4, []], ["abcdef", 2, ["ab", "cd", "ef"]], ["abcdefg", 2, ["ab", "cd", "ef", "g"]],
    ["abcdef", undefined, ["abcde", "f"]], ["abcde", 1, ["a", "b", "c", "d", "e"]], ["a", 4, ["a"]],
    ["abcdef", 0, ["abcde", "f"]], ["abcdef", -1, ["abcde", "f"]], ["abcdef", 1.5, ["abcde", "f"]],
  ]) {
    test(`units "${names}" at cap ${cap ?? "default"} give waves ${JSON.stringify(waves)}`, () => {
      const plan = scheduleFanoutWaves(units([...names]), cap);
      assert.deepEqual(plan, waves.map((wave) => units([...wave])));
    });
  }

  test("null dispatch groups give no waves", () => {
    assert.deepEqual(scheduleFanoutWaves(null, 4), []);
  });
});

describe("backoffMaxConcurrent (#1601 — adaptive 429 backoff)", () => {
  // Halves the active batch, never returns 0, and falls back to 4 on invalid input.
  for (const [input, expected] of [[4, 2], [8, 4], [6, 3], [3, 1], [1, 1], [2, 1], [0, 2], ["4", 2], [-1, 2]]) {
    test(`backoff from ${JSON.stringify(input)} is ${expected}`, () => {
      assert.equal(backoffMaxConcurrent(input), expected);
    });
  }
  test("a backoff wave plan is tighter than the original", () => {
    const groups = [{ name: "a", angles: ["a"] }, { name: "b", angles: ["b"] }, { name: "c", angles: ["c"] }, { name: "d", angles: ["d"] }];
    const original = scheduleFanoutWaves(groups, 4);
    const backed = scheduleFanoutWaves(groups, backoffMaxConcurrent(4));
    assert.equal(original.length, 1); // one wave of 4
    assert.equal(backed.length, 2); // two waves of 2 after backoff
  });
});

describe("planDispatchRetry (#1971 — GATE-EXEC-DISPATCH-RETRY-BACKOFF as a pure, testable policy)", () => {
  test("transient 429: retries the same unit on the 30s/60s/120s schedule", () => {
    assert.deepEqual(planDispatchRetry(0, "429"), { retry: true, delayMs: 30000, reduceConcurrency: false });
    assert.deepEqual(planDispatchRetry(1, "429"), { retry: true, delayMs: 60000, reduceConcurrency: false });
    assert.deepEqual(planDispatchRetry(2, "429"), { retry: true, delayMs: 120000, reduceConcurrency: true });
  });

  test("transient 5xx is classified the same as 429", () => {
    assert.deepEqual(planDispatchRetry(0, "500"), { retry: true, delayMs: 30000, reduceConcurrency: false });
    assert.deepEqual(planDispatchRetry(1, "503"), { retry: true, delayMs: 60000, reduceConcurrency: false });
    assert.deepEqual(planDispatchRetry(2, "5xx"), { retry: true, delayMs: 120000, reduceConcurrency: true });
  });

  test("active batch reduces only after ~3 failed attempts on a unit, and the round is never aborted on a transient failure", () => {
    // Attempts 0 and 1 keep the full batch (reduceConcurrency: false); only the
    // 3rd exhausted attempt (index 2) signals the halve — the halving itself is
    // deferred to backoffMaxConcurrent, this policy only signals when to call it.
    assert.equal(planDispatchRetry(0, "429").reduceConcurrency, false);
    assert.equal(planDispatchRetry(1, "429").reduceConcurrency, false);
    assert.equal(planDispatchRetry(2, "429").reduceConcurrency, true);
    // Never a terminal abort on a transient failure — retry stays true throughout,
    // including beyond the 3rd attempt (the conductor keeps retrying at the
    // reduced batch, per GATE-EXEC-DISPATCH-RETRY-BACKOFF).
    for (const attempt of [0, 1, 2, 3, 10]) {
      const plan = planDispatchRetry(attempt, "429");
      assert.equal(plan.retry, true);
      assert.equal("escalate" in plan, false);
    }
  });

  test("a hard 4xx (e.g. 402) never retries into the same wall — escalates instead", () => {
    assert.deepEqual(planDispatchRetry(0, "402"), { retry: false, escalate: true });
    assert.deepEqual(planDispatchRetry(2, "404"), { retry: false, escalate: true });
  });
});

describe("reviewerBudgetPreflight (#1507 — reviewer-budget preflight before fan-out dispatch)", () => {
  const units = (names) => names.map((n) => ({ name: n, angles: [n] }));

  test("a one-angle split tail behind an unstripped full-cap sibling keeps its group", () => {
    const groups = [
      { name: "design-solid-part1", angles: ["a", "b", "c", "d", "e"], group: "design-solid" },
      { name: "dip", angles: ["dip"], group: "design-solid" },
    ];
    const preflight = reviewerBudgetPreflight(groups, 10);
    assert.equal(preflight.pendingGroups[1].group, "design-solid");
    assert.equal(preflight.requiredReviewers, 2);
  });

  test("carried angles match unit angles trim+lowercase when stripping a mixed unit", () => {
    const groups = [{ name: "g", angles: ["scope", "other"], group: "g" }];
    const preflight = reviewerBudgetPreflight(groups, 10, { carriedAngles: [" Scope "] });
    assert.deepEqual(preflight.pendingGroups[0].angles, ["other"]);
    assert.equal(preflight.requiredReviewers, 1);
  });

  const abc = units([..."abc"]);
  const ab = units(["a", "b"]);
  const abcde = units([..."abcde"]);
  const paired = [{ name: "group:a+b", angles: ["a", "b"] }, { name: "c", angles: ["c"] }];
  const drifted = [{ name: "group:Correctness", angles: ["Correctness"] }, { name: "b", angles: ["b"] }];
  // A preflight is never a verdict: a shortfall fails closed at merge and yields no clean or inline verdict.
  const noVerdict = { verdict: null, executionMode: null };
  const short = (requiredReviewers, shortfall) => ({ ok: false, dispatch: false, requiredReviewers, shortfall, reason: "budget_shortfall" });
  // [label, groups, available, resume options, expected fields; *Groups compare by name]
  for (const [label, groups, available, options, expected] of [
    ["one reviewer per dispatch unit", [...units(["e"]), { name: "group:a+b", angles: ["a", "b"] }, { name: "group:c+d", angles: ["c", "d"] }], 10, undefined, { requiredReviewers: 3, ok: true, dispatch: true, shortfall: null, reason: "budget_sufficient" }],
    ["a named shortfall", abcde, 2, undefined, { ...short(5, 3), availableReviewers: 2 }],
    ["an exact budget", abc, 3, undefined, { dispatch: true, shortfall: null }],
    ["a zero budget", ab, 0, undefined, short(2, 2)],
    ["a null budget is unknown", abc, null, undefined, { ok: true, dispatch: true, availableReviewers: null, shortfall: null, reason: "budget_unknown" }],
    ["a NaN budget is unknown", abc, NaN, undefined, { dispatch: true }],
    ["an undefined budget is unknown", abc, undefined, undefined, { dispatch: true }],
    ["an empty plan", [], 0, undefined, { ok: true, dispatch: true, requiredReviewers: 0, shortfall: null, reason: "no_reviewers_needed" }],
    ["a non-array plan", null, 5, undefined, { requiredReviewers: 0 }],
    ["a negative budget clamps to 0", abc, -5, undefined, { availableReviewers: 0, dispatch: false, shortfall: 3 }],
    ["a fractional budget truncates", abc, 2.9, undefined, { availableReviewers: 2, shortfall: 1 }],
    ["a shortfall carries no verdict", abcde, 1, undefined, { ...short(5, 4), ...noVerdict }],
    ["a sufficient budget carries no verdict", abcde, 10, undefined, noVerdict],
    ["a completed group is skipped", abc, 10, { completedAngles: ["b"] }, { requiredReviewers: 2, pendingGroups: ["a", "c"], skippedGroups: ["b"], completedAngles: ["b"], dispatch: true, shortfall: null }],
    ["a partly completed group stays", paired, 10, { completedAngles: ["a"] }, { requiredReviewers: 2, pendingGroups: ["group:a+b", "c"], skippedGroups: [] }],
    ["a fully completed pair is skipped", paired, 10, { completedAngles: ["a", "b"] }, { requiredReviewers: 1, pendingGroups: ["c"], skippedGroups: ["group:a+b"] }],
    ["all completed is still no verdict", ab, 0, { completedAngles: ["a", "b"] }, { requiredReviewers: 0, dispatch: true, shortfall: null, reason: "no_reviewers_needed", pendingGroups: [], skippedGroups: ["a", "b"], ...noVerdict }],
    ["a shortfall over the incomplete groups", abcde, 1, { completedAngles: ["a", "b"] }, { ...short(3, 2), pendingGroups: ["c", "d", "e"] }],
    ["no options skips nothing", ab, 10, undefined, { requiredReviewers: 2, skippedGroups: [], carriedAngles: [] }],
    ["empty options skip nothing", ab, 10, {}, { requiredReviewers: 2 }],
    ["a carried group is skipped", abc, 10, { carriedAngles: ["b"] }, { requiredReviewers: 2, pendingGroups: ["a", "c"], skippedGroups: ["b"], carriedAngles: ["b"], dispatch: true, shortfall: null }],
    ["a shortfall over groups neither completed nor carried", abcde, 1, { completedAngles: ["a"], carriedAngles: ["b"] }, { ...short(3, 2), pendingGroups: ["c", "d", "e"], skippedGroups: ["a", "b"] }],
    ["completed and carried mix, partial", paired, 10, { completedAngles: ["a"], carriedAngles: ["c"] }, { requiredReviewers: 1, pendingGroups: ["group:a+b"], skippedGroups: ["c"] }],
    ["completed and carried mix, full", paired, 10, { completedAngles: ["a"], carriedAngles: ["b", "c"] }, { requiredReviewers: 0, skippedGroups: ["group:a+b", "c"] }],
    ["completed only", ab, 10, { completedAngles: ["a"] }, { requiredReviewers: 1 }],
    ["an undefined carried list", ab, 10, { completedAngles: ["a"], carriedAngles: undefined }, { requiredReviewers: 1 }],
    // Matching is trim plus lowercase; the returned provenance keeps the caller's input.
    ["a carried name with case and space drift", drifted, 10, { carriedAngles: [" correctness "] }, { requiredReviewers: 1, skippedGroups: ["group:Correctness"], carriedAngles: [" correctness "] }],
    ["a completed name with case drift", drifted, 10, { completedAngles: ["CORRECTNESS"] }, { requiredReviewers: 1, skippedGroups: ["group:Correctness"] }],
  ]) {
    test(label, () => {
      const preflight = reviewerBudgetPreflight(groups, available, options);
      for (const [key, value] of Object.entries(expected)) {
        assert.deepEqual(key.endsWith("Groups") ? preflight[key].map((g) => g.name) : preflight[key], value, key);
      }
    });
  }
});

// #1525: the judge agent's relevance-based dispositions (act/defer/reject) are
// a separate axis from the ledger disposition fan-in leaves unjudged.
// applyJudgeDispositions is the pure merge seam that enriches the consolidated
// findings with the judge's verdict so the ledger and posted comment carry what
// was consciously not acted on and why.
describe("applyJudgeDispositions (#1525)", () => {
  const baseFindings = [
    { severity: "high", angle: "correctness", summary: "null deref in parser", disposition: "accepted-for-fix", file: "src/parser.mjs", line: 42 },
    { severity: "low", angle: "docs", summary: "rename variable for clarity", disposition: "deferred" },
  ];

  function judgeVerdict(dispositions, scopeDrift = { verdict: "within_scope", rationale: "diff matches the stated AC", driftedAreas: [] }) {
    return { headSha: "abc123", scopeDrift, dispositions };
  }

  test("a finding acted on against a named criterion gets judgeDisposition act", () => {
    const verdict = judgeVerdict([
      { index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "fixes the null-deref named in AC criterion 1", criterion: "AC-1: parser must not crash on null input" },
      { index: 1, disposition: "reject", title: "t", detail: "d", fix: "f", reason: "r", rationale: "style-only rename, out of scope", criterion: "Non-goal 3" },
    ]);
    const { findings, scopeDrift } = applyJudgeDispositions(baseFindings, verdict);
    assert.equal(findings[0].judgeDisposition, "act");
    assert.equal(findings[0].judgeRationale, "fixes the null-deref named in AC criterion 1");
    assert.equal(findings[0].judgeCriterion, "AC-1: parser must not crash on null input");
    // the prior ledger disposition field passes through unchanged
    assert.equal(findings[0].disposition, "accepted-for-fix");
    assert.equal(scopeDrift.verdict, "within_scope");
  });

  test("appended stamped findings share one cluster on an unstamped ledger", () => {
    const findings = [
      { severity: "high", angle: "correctness", summary: "unstamped" },
      { severity: "low", angle: "copilot", summary: "body one", clusterId: 1 },
      { severity: "low", angle: "copilot", summary: "body two", clusterId: 1 },
    ];
    const verdict = judgeVerdict([
      { index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "x" },
      { index: 1, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "y" },
    ]);
    const { findings: out } = applyJudgeDispositions(findings, verdict, { pastCap: false, round: 1 });
    assert.deepEqual(out.map((f) => f.judgeRationale), ["x", "y", "y"]);
  });

  // GATE-EXEC-THREAD-DISPOSITION: a high and an all-nit cluster are never deferred; a question is (issue 3723).
  for (const [severity, others] of [["high", ["low"]], ["nit", ["nit", "nit"]]]) {
    test(`a defer on a cluster whose findings are ${severity} fails closed`, () => {
      const findings = [severity, ...others].map((s, i) => ({ severity: s, angle: `a${i}`, summary: `finding ${i}`, clusterId: 0 }));
      const verdict = judgeVerdict([
        { index: 0, disposition: "defer", title: "t", detail: "d", fix: "f", reason: "r", rationale: "later", followUpDraft: { title: "t", body: "b" } },
      ]);
      assert.throws(() => applyJudgeDispositions(findings, verdict), /never deferred/);
    });
  }

  describe("a question never blocks (issue 3723)", () => {
    const base = { title: "why this shape", detail: "the answer", fix: "f", reason: "r", rationale: "x" };
    const cluster = (...severities) => severities.map((s, i) => ({ severity: s, angle: `a${i}`, summary: `finding ${i}`, clusterId: 0 }));
    const run = (severities, over, options) => applyJudgeDispositions(cluster(...severities), judgeVerdict([{ index: 0, ...base, ...over }]), options).findings;

    test("a judge act on an all-question cluster becomes defer with a draft from the judge title and detail, on both gates and every round", () => {
      for (const options of [{ round: 1 }, { round: 2 }, { round: 5, pastCap: false }, { pastCap: true, round: 0 }, undefined]) {
        for (const f of run(["question", "question"], { disposition: "act" }, options)) {
          assert.equal(f.judgeDisposition, "defer", JSON.stringify(options));
          assert.deepEqual(f.followUpDraft, { title: "why this shape", body: "the answer" });
        }
      }
    });

    test("a mixed cluster keeps the judge disposition, and an operator reject repeat takes reject", () => {
      assert.equal(run(["question", "medium"], { disposition: "act" }, { round: 1 })[0].judgeDisposition, "act");
      assert.equal(run(["question"], { disposition: "act", resurfaces: "fp-old" }, { operatorRejected: ["fp-old"] })[0].judgeDisposition, "reject");
    });

    test("a failOpen act on an all-question cluster stamps no failOpen, so the closed question raises no cap blocker", () => {
      const out = run(["question", "question"], { disposition: "act", failOpen: true }, { round: 1 });
      for (const f of out) {
        assert.equal(f.judgeDisposition, "defer");
        assert.equal(f.failOpen, undefined);
      }
      assert.deepEqual(fanin.pastCapBlockers(out,{ round: 1, cap: 1 }), []);
    });

    test("a judge defer with failOpen on an all-question cluster stamps no failOpen at the cap round", () => {
      const out = run(["question", "question"], { disposition: "defer", failOpen: true, followUpDraft: { title: "t", body: "b" } }, { round: 1 });
      for (const f of out) {
        assert.equal(f.judgeDisposition, "defer");
        assert.equal(f.failOpen, undefined);
      }
      assert.deepEqual(fanin.pastCapBlockers(out, { round: 1, cap: 1 }), []);
    });

    test("a judge defer and an operator defer repeat on a question cluster take defer", () => {
      assert.equal(run(["question"], { disposition: "defer", followUpDraft: { title: "t", body: "b" } })[0].judgeDisposition, "defer");
      assert.equal(run(["question"], { disposition: "act", resurfaces: "fp-old" }, { operatorDeferred: ["fp-old"] })[0].judgeDisposition, "defer");
    });
  });

  test("a defer on a medium plus nit cluster is accepted", () => {
    const findings = [{ severity: "medium", angle: "a", summary: "m", clusterId: 0 }, { severity: "nit", angle: "b", summary: "n", clusterId: 0 }];
    const verdict = judgeVerdict([
      { index: 0, disposition: "defer", title: "t", detail: "d", fix: "f", reason: "r", rationale: "later", followUpDraft: { title: "t", body: "b" } },
    ]);
    assert.equal(applyJudgeDispositions(findings, verdict).findings[1].judgeDisposition, "defer");
  });

  // GATE-EXEC-OPERATOR-FOCUS: an act that repeats an operator-decided fingerprint through `resurfaces` takes the operator's disposition.
  describe("operator decision coercion (GATE-EXEC-OPERATOR-FOCUS)", () => {
    const act = { disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "r", resurfaces: "fp-old" };
    const cluster = (...severities) => severities.map((s, i) => ({ severity: s, angle: `a${i}`, summary: `finding ${i}`, clusterId: 0 }));
    const run = (severities, options, over = {}) => applyJudgeDispositions(cluster(...severities), judgeVerdict([{ index: 0, ...act, ...over }]), options).findings;

    test("a reworded rejected medium becomes reject with the operator reason and no draft", () => {
      const [f] = run(["medium"], { operatorRejected: ["fp-old"] });
      assert.deepEqual([f.judgeDisposition, f.judgeReason, f.followUpDraft], ["reject", "operator_reject (the operator rejected this finding in an earlier round): fp-old", undefined]);
    });

    test("a reworded deferred medium becomes defer with a draft built from the judge title and detail", () => {
      const [f] = run(["medium"], { operatorDeferred: ["fp-old"] });
      assert.deepEqual([f.judgeDisposition, f.judgeReason, f.followUpDraft], ["defer", "operator_defer (the operator deferred this finding in an earlier round): fp-old", { title: "t", body: "d" }]);
    });

    test("an unmatched cluster stays act, and a call without the options coerces nothing", () => {
      assert.equal(run(["medium"], { operatorRejected: ["other"], operatorDeferred: ["other"] })[0].judgeDisposition, "act");
      assert.equal(run(["medium"], undefined)[0].judgeDisposition, "act");
      assert.equal(run(["medium"], { operatorRejected: ["fp-old"] }, { resurfaces: undefined })[0].judgeDisposition, "act");
    });

    test("a high and an all-nit cluster keep act on a prior defer, and a prior reject still rejects", () => {
      for (const severities of [["high"], ["nit"], ["medium", "high"]]) {
        assert.equal(run(severities, { operatorDeferred: ["fp-old"], round: 1 })[0].judgeDisposition, "act", severities.join());
      }
      assert.equal(run(["high"], { operatorRejected: ["fp-old"] })[0].judgeDisposition, "reject");
    });

    test("a low cluster coerced to defer floors at reject from draft round 2", () => {
      assert.equal(run(["low"], { operatorDeferred: ["fp-old"], round: 1 })[0].judgeDisposition, "defer");
      assert.equal(run(["low"], { operatorDeferred: ["fp-old"], round: 2 })[0].judgeDisposition, "reject");
    });
  });

  // ADR 0188, ADR 0339 and ADR 4083: an all-nit act is fixed in draft round 1 and rejected after; an act on a low stays act in every round; a defer on a low floors at reject from round 2 unless the judge names a lowException.
  describe("low and nit act coercion (ADR 0188)", () => {
    const act = { disposition: "act", title: "t", detail: "d", fix: "f", rationale: "r" };
    const cluster = (...severities) => severities.map((s, i) => ({ severity: s, angle: `a${i}`, summary: `finding ${i}`, clusterId: 0 }));

    test("an act on an all-nit cluster becomes reject with a default reason outside draft round 1", () => {
      // round 2 below the cap, round 1 at the cap (cap of 1), the past-cap rounds, and no round count (pre_approval_gate, round 0).
      for (const options of [{ pastCap: false, round: 2 }, { pastCap: true, round: 1 }, { pastCap: true, round: 3 }, { pastCap: false, round: 0 }, undefined]) {
        const { findings } = applyJudgeDispositions(cluster("nit", "nit"), judgeVerdict([{ index: 0, ...act }]), options);
        assert.deepEqual(findings.map((f) => f.judgeDisposition), ["reject", "reject"], JSON.stringify(options));
        assert.match(findings[0].judgeReason, /^low_floor \(a low or nit finding closes without a fix after round 1\)$/);
      }
    });

    test("in draft round 1 below the cap an act on an all-nit cluster stays act", () => {
      const { findings } = applyJudgeDispositions(cluster("nit", "nit"), judgeVerdict([{ index: 0, ...act }]), { pastCap: false, round: 1 });
      assert.deepEqual(findings.map((f) => f.judgeDisposition), ["act", "act"]);
      assert.equal(findings[0].judgeReason, undefined);
    });

    test("a cluster holding a low and a nit is one disposition: the judge's act stays act in every round and at pre_approval_gate (ADR 4083)", () => {
      const verdict = judgeVerdict([{ index: 0, ...act }]);
      for (const options of [{ pastCap: false, round: 1 }, { pastCap: false, round: 2 }, { pastCap: false, round: 5 }, { pastCap: true, round: 0 }, { pastCap: true, round: 3 }]) {
        assert.deepEqual(applyJudgeDispositions(cluster("low", "nit"), verdict, options).findings.map((f) => f.judgeDisposition), ["act", "act"], JSON.stringify(options));
      }
    });

    test("a judge defer on a cluster holding a low floors at reject from draft round 2 and stays defer at pre_approval_gate (ADR 0339)", () => {
      const verdict = judgeVerdict([{ index: 0, ...act, disposition: "defer", reason: "r", followUpDraft: { title: "t", body: "b" } }]);
      assert.deepEqual(applyJudgeDispositions(cluster("low", "nit"), verdict, { pastCap: false, round: 1 }).findings.map((f) => f.judgeDisposition), ["defer", "defer"]);
      assert.deepEqual(applyJudgeDispositions(cluster("low", "nit"), verdict, { pastCap: false, round: 2 }).findings.map((f) => f.judgeDisposition), ["reject", "reject"]);
      assert.deepEqual(applyJudgeDispositions(cluster("low", "nit"), verdict, { pastCap: true, round: 0 }).findings.map((f) => f.judgeDisposition), ["defer", "defer"]);
    });

    test("below the cap an act on a cluster holding a low stays act", () => {
      for (const options of [undefined, { pastCap: false }]) {
        const { findings } = applyJudgeDispositions(cluster("low", "nit"), judgeVerdict([{ index: 0, ...act }]), options);
        assert.deepEqual(findings.map((f) => f.judgeDisposition), ["act", "act"]);
      }
    });

    test("at or past the cap an act on a cluster holding a low stays act with its judge reason and no follow-up draft", () => {
      const { findings } = applyJudgeDispositions(cluster("low", "nit"), judgeVerdict([{ index: 0, ...act, reason: "kept reason" }]), { pastCap: true });
      assert.deepEqual(findings.map((f) => f.judgeDisposition), ["act", "act"]);
      assert.equal(findings[0].judgeReason, "kept reason");
      assert.equal(findings[1].followUpDraft, undefined);
    });

    test("failOpen promotes the low members to medium and keeps act in every round", () => {
      for (const pastCap of [false, true]) {
        const { findings } = applyJudgeDispositions(cluster("low", "nit"), judgeVerdict([{ index: 0, ...act, failOpen: true }]), { pastCap });
        assert.deepEqual(findings.map((f) => [f.severity, f.judgeDisposition]), [["medium", "act"], ["medium", "act"]]);
      }
    });

    test("failOpen on an all-nit cluster is ignored: it becomes reject with nit severity outside draft round 1", () => {
      for (const options of [{ pastCap: false, round: 2 }, { pastCap: false, round: 0 }]) {
        const { findings } = applyJudgeDispositions(cluster("nit", "nit"), judgeVerdict([{ index: 0, ...act, failOpen: true }]), options);
        assert.deepEqual(findings.map((f) => [f.severity, f.judgeDisposition]), [["nit", "reject"], ["nit", "reject"]], JSON.stringify(options));
      }
    });

    test("failOpen promotes a low on an unstamped ledger that also holds a medium reject at the cap", () => {
      const findings = [{ severity: "medium", angle: "a", summary: "m" }, { severity: "low", angle: "b", summary: "l" }];
      const { findings: out } = applyJudgeDispositions(findings, judgeVerdict([
        { index: 0, disposition: "reject", title: "t", detail: "d", fix: "f", reason: "r", rationale: "r" },
        { index: 1, ...act, failOpen: true },
      ]), { pastCap: true, round: 4 });
      assert.deepEqual(out.map((f) => [f.severity, f.judgeDisposition]), [["medium", "reject"], ["medium", "act"]]);
    });

    test("on a stamped ledger another cluster's failOpen does not promote this cluster's lows", () => {
      const findings = [1, 0].map((clusterId, i) => ({ severity: "low", angle: `a${i}`, summary: `l${i}`, clusterId }));
      const { findings: out } = applyJudgeDispositions(findings, judgeVerdict([{ index: 0, ...act }, { index: 1, ...act, failOpen: true }]), { pastCap: true, round: 4 });
      assert.deepEqual(out.map((f) => [f.severity, f.judgeDisposition]), [["medium", "act"], ["low", "act"]]);
    });

    test("an unstamped ledger coerces the same whatever the order of the dispositions", () => {
      const findings = [{ severity: "low", angle: "a", summary: "l0" }, { severity: "low", angle: "b", summary: "l1" }];
      const dispositions = [{ index: 0, ...act, failOpen: true }, { index: 1, ...act }];
      const run = (list) => applyJudgeDispositions(findings, judgeVerdict(list), { pastCap: true, round: 4 }).findings.map((f) => [f.severity, f.judgeDisposition]);
      assert.deepEqual(run(dispositions), run([...dispositions].reverse()));
      assert.deepEqual(run(dispositions), [["medium", "act"], ["low", "act"]]);
    });

    test("an unstamped low duplicate pair promotes both members when either disposition carries failOpen", () => {
      const findings = [0, 1].map((i) => ({ severity: "low", angle: `a${i}`, summary: "dup", file: "src/x.mjs", line: 10, recommendation: "same fix" }));
      const dispositions = [{ index: 0, ...act }, { index: 1, ...act, failOpen: true }];
      const run = (list) => applyJudgeDispositions(findings, judgeVerdict(list), { pastCap: true, round: 4 }).findings.map((f) => [f.severity, f.judgeDisposition]);
      assert.deepEqual(run(dispositions), [["medium", "act"], ["medium", "act"]]);
      assert.deepEqual(run([...dispositions].reverse()), [["medium", "act"], ["medium", "act"]]);
    });

    test("an unstamped judge defer on the nit of a [nit, low] duplicate is accepted like the stamped cluster", () => {
      const findings = [0, 1].map((i) => ({ severity: ["nit", "low"][i], angle: `a${i}`, summary: "dup", file: "src/x.mjs", line: 10, recommendation: "same fix" }));
      const defer = { disposition: "defer", title: "t", detail: "d", fix: "f", reason: "r", rationale: "r", followUpDraft: { title: "t", body: "b" } };
      const { findings: out } = applyJudgeDispositions(findings, judgeVerdict([{ index: 0, ...defer }, { index: 1, ...defer }]), { pastCap: false, round: 1 });
      assert.deepEqual(out.map((f) => f.judgeDisposition), ["defer", "defer"]);
    });

    test("an unstamped [nit, low] duplicate keeps both members act in every round, and a defer on both rejects them from round 2", () => {
      const findings = [0, 1].map((i) => ({ severity: ["nit", "low"][i], angle: `a${i}`, summary: "dup", file: "src/x.mjs", line: 10, recommendation: "same fix" }));
      const run = (round, extra = {}) => applyJudgeDispositions(findings, judgeVerdict([{ index: 0, ...act, ...extra }, { index: 1, ...act, ...extra }]), { pastCap: false, round }).findings.map((f) => f.judgeDisposition);
      assert.deepEqual(run(1), ["act", "act"]);
      assert.deepEqual(run(2), ["act", "act"]);
      assert.deepEqual(run(2, { disposition: "defer", reason: "r", followUpDraft: { title: "t", body: "b" } }), ["reject", "reject"]);
    });

    test("failOpen never downgrades a high or question in a mixed cluster, stamped or unstamped", () => {
      for (const top of ["high", "question"]) {
        const stamped = applyJudgeDispositions(cluster(top, "low"), judgeVerdict([{ index: 0, ...act, failOpen: true }]), { pastCap: true, round: 4 });
        assert.deepEqual(stamped.findings.map((f) => [f.severity, f.judgeDisposition]), [[top, "act"], ["low", "act"]]);
        const findings = [0, 1].map((i) => ({ severity: [top, "low"][i], angle: `a${i}`, summary: "dup", file: "src/x.mjs", line: 10, recommendation: "same fix" }));
        const { findings: out } = applyJudgeDispositions(findings, judgeVerdict([{ index: 0, ...act }, { index: 1, ...act, failOpen: true }]), { pastCap: true, round: 4 });
        assert.equal(out[0].severity, top);
        assert.equal(out[0].judgeDisposition, "act");
      }
    });

    test("a cluster with a medium member stays act", () => {
      const { findings } = applyJudgeDispositions(cluster("medium", "low"), judgeVerdict([{ index: 0, ...act }]));
      assert.deepEqual(findings.map((f) => [f.severity, f.judgeDisposition]), [["medium", "act"], ["low", "act"]]);
    });

    test("a pre_approval_gate medium defer with failOpen validates and blocks at the cap", () => {
      const defer = { disposition: "defer", title: "t", detail: "d", fix: "f", reason: "r", rationale: "r", followUpDraft: { title: "t", body: "b" } };
      const { findings } = applyJudgeDispositions(cluster("medium"), judgeVerdict([{ index: 0, ...defer, failOpen: true }]), { pastCap: true, round: 0 });
      assert.deepEqual(findings.map((f) => [f.judgeDisposition, f.failOpen]), [["defer", true]]);
      assert.equal(fanin.pastCapBlockers(findings, { round: 2, cap: 2 }).length, 1);
    });

    test("a draft round 2 low defer with failOpen keeps defer", () => {
      const defer = { disposition: "defer", title: "t", detail: "d", fix: "f", reason: "r", rationale: "r", followUpDraft: { title: "t", body: "b" } };
      const { findings } = applyJudgeDispositions(cluster("low"), judgeVerdict([{ index: 0, ...defer, failOpen: true }]), { pastCap: false, round: 2 });
      assert.deepEqual(findings.map((f) => [f.judgeDisposition, f.failOpen]), [["defer", true]]);
    });

    test("an unstamped sibling reject's lowException does not exempt the defer member from the round-2 floor", () => {
      const findings = [0, 1].map((i) => ({ severity: "low", angle: `a${i}`, summary: "dup", file: "src/x.mjs", line: 10, recommendation: "same fix" }));
      const reject = { disposition: "reject", title: "t", detail: "d", fix: "f", reason: "r", rationale: "r", lowException: "security" };
      const defer = { ...act, disposition: "defer", reason: "r", followUpDraft: { title: "t", body: "b" } };
      const { findings: out } = applyJudgeDispositions(findings, judgeVerdict([{ index: 0, ...reject }, { index: 1, ...defer }]), { pastCap: false, round: 2 });
      assert.deepEqual(out.map((f) => f.judgeDisposition), ["reject", "reject"]);
    });

    test("a non-boolean failOpen fails closed", () => {
      assert.throws(() => applyJudgeDispositions(cluster("low"), judgeVerdict([{ index: 0, ...act, failOpen: "yes" }])), /failOpen must be a boolean/);
    });

    test("at the cap a ledger of 3 low and 1 nit judged act keeps the 3 lows and the rejected nit, so the round composes findings_present (ADR 4083)", () => {
      const findings = ["low", "low", "low", "nit"].map((s, i) => ({ severity: s, angle: `a${i}`, summary: `finding ${i}`, clusterId: i }));
      const { findings: out } = applyJudgeDispositions(findings, judgeVerdict(findings.map((_f, i) => ({ index: i, ...act }))), { pastCap: true });
      assert.equal(listOpenActItems(out).length, 3);
      assert.equal(composeReviewVerdict("findings_present", out), "findings_present");
    });

    test("in draft round 2 the same ledger keeps the 3 lows as act items and rejects the all-nit cluster (ADR 4083)", () => {
      const findings = ["low", "low", "low", "nit"].map((s, i) => ({ severity: s, angle: `a${i}`, summary: `finding ${i}`, clusterId: i }));
      const run = (round) => applyJudgeDispositions(findings, judgeVerdict(findings.map((_f, i) => ({ index: i, ...act }))), { pastCap: false, round }).findings;
      assert.equal(listOpenActItems(run(1)).length, 4);
      assert.equal(listOpenActItems(run(2)).length, 3);
      assert.deepEqual(run(2).map((f) => f.judgeDisposition), ["act", "act", "act", "reject"]);
    });
  });

  test("a finding rejected as out-of-scope against a named non-goal gets judgeDisposition reject", () => {
    const verdict = judgeVerdict([
      { index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "in-scope defect", criterion: "AC-1" },
      { index: 1, disposition: "reject", title: "t", detail: "d", fix: "f", reason: "r", rationale: "variable rename is a style preference; non-goal 3 excludes style churn from this PR", criterion: "Non-goal 3: no stylistic refactors" },
    ]);
    const { findings } = applyJudgeDispositions(baseFindings, verdict);
    assert.equal(findings[1].judgeDisposition, "reject");
    assert.equal(findings[1].judgeRationale, "variable rename is a style preference; non-goal 3 excludes style churn from this PR");
    assert.equal(findings[1].judgeCriterion, "Non-goal 3: no stylistic refactors");
    // no followUpDraft on a reject (reject is out-of-scope, not deferred work)
    assert.equal(findings[1].followUpDraft, undefined);
  });

  test("a deferred finding carries a fileable follow-up draft (soft-cap contract)", () => {
    const verdict = judgeVerdict([
      { index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "in-scope", criterion: "AC-1" },
      { index: 1, disposition: "defer", title: "t", detail: "d", fix: "f", reason: "r", rationale: "valid improvement but outside this PR's scope; track separately", criterion: "Non-goal 2: no broad refactor", followUpDraft: { title: "Rename parser variable for clarity", body: "## Summary\nRename the variable per the reviewer suggestion." } },
    ]);
    const { findings } = applyJudgeDispositions(baseFindings, verdict);
    assert.equal(findings[1].judgeDisposition, "defer");
    assert.deepEqual(findings[1].followUpDraft, { title: "Rename parser variable for clarity", body: "## Summary\nRename the variable per the reviewer suggestion." });
  });

  test("scope-drift verdict is raised when the diff exceeds the declared scope", () => {
    const verdict = judgeVerdict(
      [
        { index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "in-scope", criterion: "AC-1" },
        { index: 1, disposition: "reject", title: "t", detail: "d", fix: "f", reason: "r", rationale: "style-only rename, out of scope", criterion: "Non-goal 3" },
      ],
      { verdict: "drift_detected", rationale: "the diff adds a new CLI flag not in any acceptance criterion; criterion 4 limits scope to the parser", driftedAreas: ["cli surface"] },
    );
    const { scopeDrift } = applyJudgeDispositions(baseFindings, verdict);
    assert.equal(scopeDrift.verdict, "drift_detected");
    assert.equal(scopeDrift.driftedAreas[0], "cli surface");
  });

  test("missing driftedAreas defaults to [] for within_scope and none, errors otherwise (#3051)", () => {
    const disp = [{ index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "x", criterion: "AC-1" }];
    for (const verdict of ["within_scope", "none"]) {
      const out = validateJudgeVerdict(judgeVerdict(disp, { verdict, rationale: "x" }));
      assert.equal(out.scopeDrift.verdict, "within_scope");
      assert.deepEqual(out.scopeDrift.driftedAreas, []);
    }
    assert.throws(() => validateJudgeVerdict(judgeVerdict(disp, { verdict: "drift_detected", rationale: "x" })), /driftedAreas must be an array/);
    assert.throws(() => validateJudgeVerdict(judgeVerdict(disp, { verdict: "within_scope", rationale: "x", driftedAreas: "a" })), /driftedAreas must be an array/);
  });

  test("scopeDrift.verdict 'none' normalizes to within_scope, rationale and driftedAreas byte-intact (#2260)", () => {
    const verdict = judgeVerdict(
      [
        { index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "in-scope", criterion: "AC-1" },
        { index: 1, disposition: "reject", title: "t", detail: "d", fix: "f", reason: "r", rationale: "style-only rename, out of scope", criterion: "Non-goal 3" },
      ],
      { verdict: "none", rationale: "no drift; the diff matches the stated AC exactly", driftedAreas: [] },
    );
    const { scopeDrift } = applyJudgeDispositions(baseFindings, verdict);
    assert.equal(scopeDrift.verdict, "within_scope");
    assert.equal(scopeDrift.rationale, "no drift; the diff matches the stated AC exactly");
    assert.deepEqual(scopeDrift.driftedAreas, []);
  });

  test("normalizeScopeDriftVerdict maps none -> within_scope and passes canonical/unknown through", () => {
    assert.equal(normalizeScopeDriftVerdict("none"), "within_scope");
    assert.equal(normalizeScopeDriftVerdict("within_scope"), "within_scope");
    assert.equal(normalizeScopeDriftVerdict("drift_detected"), "drift_detected");
    assert.equal(normalizeScopeDriftVerdict("bogus"), "bogus");
  });

  test("normalizeScopeDriftVerdict only normalizes a primitive string (non-string fails closed, no alias coercion)", () => {
    // hasOwnProperty.call coerces its key, so a boxed String or an object whose
    // toString() is "none" must NOT alias to within_scope — the guard keeps
    // non-string verdicts on the passthrough path so the validator rejects them.
    const boxed = new String("none"); // eslint-disable-line no-new-wrappers
    assert.notEqual(normalizeScopeDriftVerdict(boxed), "within_scope");
    assert.equal(normalizeScopeDriftVerdict(boxed), boxed);
    const coercer = { toString: () => "none" };
    assert.equal(normalizeScopeDriftVerdict(coercer), coercer);
    assert.equal(normalizeScopeDriftVerdict(42), 42);
    assert.equal(normalizeScopeDriftVerdict(null), null);
  });

  // A boxed or coercing value must not alias to within_scope.
  for (const [label, scopeVerdict] of [
    ["a boxed String", new String("none")], // eslint-disable-line no-new-wrappers
    ["a toString coercer", { toString: () => "none" }],
    ["a value outside the vocabulary", "sideways"],
  ]) {
    test(`validateJudgeVerdict fails closed on ${label} as scopeDrift.verdict`, () => {
      assert.throws(
        () => validateJudgeVerdict(judgeVerdict([{ index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "x", criterion: "AC-1" }, { index: 1, disposition: "reject", rationale: "y", criterion: "NG-3" }], { verdict: scopeVerdict, rationale: "x", driftedAreas: [] })),
        /scopeDrift\.verdict must be one of: within_scope, drift_detected/,
      );
    });
  }

  // Every doc surface that spells the scopeDrift.verdict vocabulary in a
  // schema line is bound to the validator's accepted set, so a producer-facing
  // description and the enforcer cannot silently diverge again (#2260).
  for (const rel of ["../../../agents/templates/judge.md", "../../../skills/docs/gate-judge-contract.md"]) {
    test(`scopeDrift.verdict vocabulary in ${rel.replace("../../../", "")} equals the validator's accepted set (divergence guard, #2260)`, async () => {
      const { readFileSync } = await import("node:fs");
      const { fileURLToPath } = await import("node:url");
      const path = await import("node:path");
      const docPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), rel);
      const doc = readFileSync(docPath, "utf8");
      // Capture only the scopeDrift.verdict VALUE expression — a run of quoted
      // tokens optionally pipe-joined — so surrounding schema keys never leak in.
      const block = doc.match(/"scopeDrift"\s*:\s*\{[\s\S]*?"verdict"\s*:\s*((?:"[^"]*"\s*\|?\s*)+)/);
      assert.ok(block, `${rel} must document a scopeDrift.verdict schema line`);
      // Tolerate both spellings: two quoted tokens ("a" | "b") and one pipe-joined
      // string ("a|b").
      const documented = [...block[1].matchAll(/[a-z_]+/g)].map((m) => m[0]);
      assert.deepEqual(
        [...new Set(documented)].sort(),
        [...SCOPE_DRIFT_VERDICTS].sort(),
        `${rel} scopeDrift.verdict values must equal the validator's accepted set`,
      );
    });
  }

  test("toFindingsLogShape carries judge fields through to the ledger shape", () => {
    const verdict = judgeVerdict([
      { index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "in-scope", criterion: "AC-1" },
      { index: 1, disposition: "defer", title: "t", detail: "d", fix: "f", reason: "r", rationale: "deferred", criterion: "NG-2", followUpDraft: { title: "x", body: "y" } },
    ]);
    const { findings } = applyJudgeDispositions(baseFindings, verdict);
    const logShape = toFindingsLogShape(findings);
    assert.equal(logShape[0].judgeDisposition, "act");
    assert.equal(logShape[0].judgeRationale, "in-scope");
    assert.equal(logShape[1].followUpDraft.title, "x");
  });

  const act = { index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "in-scope", criterion: "AC-1" };
  for (const [label, verdict, error] of [
    ["an out-of-range disposition index", judgeVerdict([{ ...act, index: 5 }]), /out of range/],
    ["a missing headSha", { scopeDrift: { verdict: "within_scope", rationale: "x", driftedAreas: [] }, dispositions: [] }, /headSha/],
    ["a defer without a followUpDraft", judgeVerdict([{ ...act, disposition: "defer" }]), /followUpDraft.*defer/],
    ["a duplicate disposition index", judgeVerdict([act, { ...act, disposition: "reject" }]), /duplicate.*one disposition per cluster/],
    ["a non-string driftedAreas element", judgeVerdict([act], { verdict: "drift_detected", rationale: "x", driftedAreas: [42] }), /driftedAreas.*non-empty string/],
    // Coverage is judged against this verdict, by 0-based array position.
    ["one uncovered finding", judgeVerdict([act]), /does not dispose 1 cluster\(s\) \(clusterIds: 1\)/],
    ["two uncovered findings", judgeVerdict([]), /does not dispose 2 cluster\(s\) \(clusterIds: 0, 1\)/],
  ]) {
    test(`fails closed on ${label}`, () => {
      assert.throws(() => applyJudgeDispositions(baseFindings, verdict), error);
    });
  }

  test("no judge verdict enrichment leaves findings unchanged (toFindingsLogShape is additive)", () => {
    const logShape = toFindingsLogShape(baseFindings);
    assert.equal(logShape[0].judgeDisposition, undefined);
    assert.equal(logShape[0].followUpDraft, undefined);
  });

  test("fails closed on a pre-enriched ledger when the current verdict disposes nothing (coverage is judged against THIS verdict, not field presence)", () => {
    const alreadyEnriched = baseFindings.map((f) => ({ ...f, judgeDisposition: "act", judgeRationale: "prior round" }));
    const verdict = judgeVerdict([]);
    assert.throws(
      () => applyJudgeDispositions(alreadyEnriched, verdict),
      /does not dispose 2 cluster\(s\) \(clusterIds: 0, 1\)/,
    );
  });

  test("re-disposing a pre-enriched defer-with-draft finding to act drops the stale followUpDraft", () => {
    const alreadyEnriched = baseFindings.map((f, i) => (i === 1
      ? { ...f, judgeDisposition: "defer", judgeRationale: "prior round", judgeCriterion: "NG-2", followUpDraft: { title: "stale", body: "stale body" } }
      : { ...f }));
    const verdict = judgeVerdict([
      { index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "in-scope", criterion: "AC-1" },
      { index: 1, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "now in-scope, no longer deferred", criterion: "AC-2" },
    ]);
    const { findings } = applyJudgeDispositions(alreadyEnriched, verdict);
    assert.equal(findings[1].judgeDisposition, "act");
    assert.equal(findings[1].followUpDraft, undefined);
  });

  test("an empty findings array with an empty dispositions array is vacuously covered", () => {
    const verdict = judgeVerdict([]);
    const { findings } = applyJudgeDispositions([], verdict);
    assert.deepEqual(findings, []);
  });
});

describe("consolidateFanin + finding-cluster (issue 2156 — fan-in clustering / clean-implies-no-act / deduped act list)", () => {
  const HEAD = "deadbeef01";

  // Two angles independently reporting the SAME root cause (identical
  // file:line + recommendation) at the round's head.
  const angleResults = [
    {
      angle: "correctness",
      verdict: "findings_present",
      headSha: HEAD,
      findings: [{ severity: "must-fix", summary: "null deref", file: "src/x.mjs", line: 10, recommendation: "add a null guard" }],
    },
    {
      angle: "security",
      verdict: "findings_present",
      headSha: HEAD,
      findings: [{ severity: "must-fix", summary: "same null deref, different angle", file: "src/x.mjs", line: 10, recommendation: "add a null guard" }],
    },
    {
      angle: "performance",
      verdict: "findings_present",
      headSha: HEAD,
      findings: [{ severity: "must-fix", summary: "unrelated defect", file: "src/y.mjs", line: 1, recommendation: "cache the result" }],
    },
  ];

  test("mixed act/defer/reject: clusterFindings groups the duplicate root cause and leaves the distinct one separate", () => {
    const { findings } = consolidateFanin({ angleResults });
    const { ok, clusters } = clusterFindings(findings, { headSha: HEAD });
    assert.equal(ok, true);
    assert.equal(clusters.length, 2, "3 findings, 2 distinct root causes");
    assert.deepEqual(clusters[0].memberIndices, [0, 1]);
    assert.deepEqual(clusters[1].memberIndices, [2]);
  });

  test("dedupeActListByCluster yields the EXACT deduped fixer act list — one remediation per acted cluster", () => {
    const { findings } = consolidateFanin({ angleResults });
    const { clusters } = clusterFindings(findings, { headSha: HEAD });
    // Every finding acted on (mixed act/defer/reject in a larger round is
    // exercised in judge-pass.test.mjs's own wiring test; this asserts the
    // pure dedup contract in isolation against a real consolidateFanin shape).
    const act = findings; // all 3 are "high"-blocking, i.e. accepted-for-fix
    const deduped = dedupeActListByCluster(act, clusters, findings);
    assert.equal(act.length, 3);
    assert.equal(deduped.length, 2, "the duplicate root cause collapses to its representative");
    assert.deepEqual(deduped, [findings[0], findings[2]]);
  });

  test("assertCleanImpliesNoBlockingAct rejects a clean verdict with an act on a blocking severity", () => {
    assert.throws(
      () => assertCleanImpliesNoBlockingAct("clean", [{ severity: "high" }], ["high"]),
      /clean verdict is invalid/,
    );
  });

  test("assertCleanImpliesNoBlockingAct accepts a clean verdict with acts only on non-blocking severities", () => {
    assert.equal(assertCleanImpliesNoBlockingAct("clean", [{ severity: "medium" }, { severity: "low" }], ["high"]), "clean");
    assert.equal(assertCleanImpliesNoBlockingAct("clean", [], ["high"]), "clean");
    assert.equal(assertCleanImpliesNoBlockingAct("findings_present", [{ severity: "high" }], ["high"]), "findings_present");
  });
});

describe("resolveFindingFile (#1900): one shared file resolver for both shapes", () => {
  // [finding, resolved path]; the path is trimmed, and a whitespace-only `file` does not shadow `files[0]`.
  for (const [finding, path] of [
    [{ file: "src/a.mjs", line: 3 }, "src/a.mjs"],
    [{ files: ["src/a.mjs", "src/b.mjs"], line: 3 }, "src/a.mjs"],
    [{ file: "src/a.mjs", files: ["src/b.mjs"] }, "src/a.mjs"],
    [{ line: 3 }, undefined], [{ files: [] }, undefined], [{ files: [3] }, undefined], [null, undefined],
    [{ file: "src/a.mjs ", line: 2 }, "src/a.mjs"],
    [{ files: ["  src/a.mjs  "], line: 2 }, "src/a.mjs"],
    [{ file: "   ", files: ["src/a.mjs"], line: 2 }, "src/a.mjs"],
    [{ file: "   " }, undefined],
  ]) {
    test(`${JSON.stringify(finding)} resolves to ${path}`, () => {
      assert.equal(resolveFindingFile(finding), path);
    });
  }
  for (const [finding, locatable] of [
    [{ file: "src/a.mjs", line: 1 }, true], [{ files: ["src/a.mjs"], line: 1 }, true],
    [{ file: "   ", files: ["src/a.mjs"], line: 2 }, true], [{ file: "   ", line: 1 }, false], [{ file: "src/a.mjs" }, false],
  ]) {
    test(`hasLocatableShape(${JSON.stringify(finding)}) is ${locatable}`, () => {
      assert.equal(hasLocatableShape(finding), locatable);
    });
  }
});

describe("composeReviewVerdict / listOpenActItems", () => {
  const medium = (judgeDisposition) => ({ severity: "medium", angle: "correctness", summary: "medium issue", judgeDisposition });
  const low = (judgeDisposition) => ({ severity: "low", angle: "docs", summary: "low issue", judgeDisposition });

  test("a clean round with one judged act finding becomes findings_present", () => {
    const findings = [medium("act"), low("reject")];
    assert.equal(composeReviewVerdict("clean", findings), "findings_present");
    assert.deepEqual(listOpenActItems(findings), [findings[0]]);
  });

  test("medium and low findings all rejected or deferred stay clean", () => {
    const findings = [medium("reject"), low("defer")];
    assert.equal(composeReviewVerdict("clean", findings), "clean");
    assert.deepEqual(listOpenActItems(findings), []);
  });

  test("never lowers blocked, and an unjudged round keeps the fan-in verdict", () => {
    assert.equal(composeReviewVerdict("blocked", []), "blocked");
    assert.equal(composeReviewVerdict("blocked", [medium("act")]), "blocked");
    assert.equal(composeReviewVerdict("findings_present", [medium(undefined)]), "findings_present");
    assert.equal(composeReviewVerdict("clean", [medium(undefined)]), "clean");
  });

  test("a partly judged ledger keeps the fan-in verdict: an unjudged high never drops out", () => {
    const high = { severity: "high", angle: "correctness", summary: "high issue" };
    assert.equal(composeReviewVerdict("findings_present", [high, low("reject")]), "findings_present");
    assert.equal(isFullyJudged([high, low("reject")]), false);
    assert.equal(isFullyJudged([medium("act"), low("reject")]), true);
    assert.equal(isFullyJudged([]), false);
  });

  test("a judged round depends only on the act list: only rejected or deferred findings give clean", () => {
    assert.equal(composeReviewVerdict("findings_present", [medium("reject")]), "clean");
    assert.equal(composeReviewVerdict("findings_present", [medium("defer"), low("reject")]), "clean");
    assert.equal(composeReviewVerdict("clean", [low("act")]), "findings_present");
  });

  test("a rejected high gives clean: the severity floor never overrides the judge", () => {
    const consolidated = consolidateFanin({ angleResults: [findingAngle("correctness", "high")], blockCleanOnFindingSeverities: ["high"] });
    assert.equal(consolidated.verdict, "findings_present");
    const { findings } = applyJudgeDispositions(consolidated.findings, {
      headSha: "abc123",
      scopeDrift: { verdict: "within_scope", rationale: "diff matches the AC", driftedAreas: [] },
      dispositions: [{ index: 0, disposition: "reject", title: "t", detail: "d", fix: "f", reason: "r", rationale: "judged out of scope", criterion: "Non-goal 1" }],
    });
    assert.equal(findings[0].judgeDisposition, "reject");
    assert.equal(composeReviewVerdict(consolidated.verdict, findings), "clean");
  });

  test("tolerates a missing findings list", () => {
    assert.equal(composeReviewVerdict("clean", undefined), "clean");
    assert.deepEqual(listOpenActItems(null), []);
  });
});

describe("fan-in never disposes; the judge disposes each cluster and authors its prose", () => {
  const scopeDrift = { verdict: "within_scope", rationale: "diff matches the AC", driftedAreas: [] };
  const prose = { title: "t", detail: "d", fix: "f" };
  const member = (angle, clusterId) => ({ severity: "low", angle, summary: `finding ${angle}`, clusterId });

  test("every fan-in finding is unjudged and keeps its severity", () => {
    const { findings } = consolidateFanin({
      angleResults: [findingAngle("a", "high"), findingAngle("b", "medium"), findingAngle("c", "low"), findingAngle("d", "nit"), findingAngle("e", "question")],
      blockCleanOnFindingSeverities: ["high", "medium"],
    });
    assert.deepEqual(findings.map((f) => f.disposition), Array(5).fill("unjudged"));
    assert.deepEqual(findings.map((f) => f.severity), ["high", "medium", "low", "nit", "question"]);
  });

  test("one disposition per clusterId applies to every member, with its prose", () => {
    const findings = [member("correctness", 0), member("holistic", 0), member("coverage", 0), member("docs", 3)];
    const { findings: out } = applyJudgeDispositions(findings, {
      headSha: "abc123",
      scopeDrift,
      dispositions: [
        { index: 0, disposition: "act", rationale: "AC-1", ...prose, title: "Shared SDK stays in consent mode" },
        { index: 3, disposition: "reject", rationale: "NG-1", ...prose, reason: "Out of scope." },
      ],
    });
    assert.deepEqual(out.map((f) => f.judgeDisposition), ["act", "act", "act", "reject"]);
    assert.equal(out[2].judgeTitle, "Shared SDK stays in consent mode");
    assert.equal(out[3].judgeReason, "Out of scope.");
    assert.throws(() => applyJudgeDispositions(findings, { headSha: "abc123", scopeDrift, dispositions: [{ index: 1, disposition: "act", rationale: "r", ...prose }] }), /not a clusterId/);
    assert.throws(() => applyJudgeDispositions(findings, { headSha: "abc123", scopeDrift, dispositions: [{ index: 0, disposition: "act", rationale: "r", ...prose }] }), /does not dispose 1 cluster/);
  });

  test("a cluster without title, detail and fix, or a defer or reject without reason, fails closed", () => {
    const base = { index: 0, disposition: "act", rationale: "r", ...prose };
    const verdict = (entry) => ({ headSha: "abc123", scopeDrift, dispositions: [entry] });
    for (const field of ["title", "detail", "fix"]) {
      assert.throws(() => validateJudgeVerdict(verdict({ ...base, [field]: " " })), new RegExp(`${field} must be a non-empty string`));
    }
    // AC 12 (M5): an act disposition with a missing fix is refused too, so every act item carries a judgeFix.
    const { fix: _missing, ...noFix } = base;
    assert.throws(() => validateJudgeVerdict(verdict(noFix)), /fix must be a non-empty string/);
    const followUpDraft = { title: "t", body: "b" };
    assert.throws(() => validateJudgeVerdict(verdict({ ...base, disposition: "reject" })), /reason must be a non-empty one-sentence string/);
    assert.throws(() => validateJudgeVerdict(verdict({ ...base, disposition: "defer", followUpDraft })), /reason must be a non-empty one-sentence string/);
    assert.doesNotThrow(() => validateJudgeVerdict(verdict({ ...base, disposition: "defer", followUpDraft, reason: "Follow-up." })));
    assert.doesNotThrow(() => validateJudgeVerdict(verdict(base)));
  });
});

describe("pastCapBlockers evidence_only act items", () => {
  const item = (overrides) => ({ severity: "high", summary: "needs a body edit", judgeDisposition: "act", ...overrides });

  test("an evidence_only act item and a non-security high compose no blocker at or past the cap round", () => {
    assert.deepEqual(fanin.pastCapBlockers([item({ remedyKind: "evidence_only" })], { round: 4, cap: 4 }), []);
    assert.deepEqual(fanin.pastCapBlockers([item({ angle: "holistic" })], { round: 4, cap: 4 }), []);
    assert.deepEqual(fanin.pastCapBlockers([item({ angle: "correctness" })], { round: 6, cap: 4 }), []);
  });

  test("pre_approval_gate cap 2: a non-security high goes to the fixer at and past the cap round, a security high blocks only past it", () => {
    const fixed = item({ judgeFix: "add the guard", angle: "holistic" });
    const medium = item({ severity: "medium", judgeFix: "add the guard", angle: "holistic" });
    for (const round of [2, 3, 4]) assert.deepEqual(fanin.pastCapBlockers([fixed, medium], { round, cap: 2 }), [], String(round));
    assert.deepEqual(fanin.pastCapBlockers([item({ severity: "question" })], { round: 3, cap: 2 }), []);
    for (const angle of ["threat-model", "security", "renderer-security", "security-delta-at-abc1234", "threat-model-delta-at-abc1234"]) {
      assert.deepEqual(fanin.pastCapBlockers([item({ angle })], { round: 2, cap: 2 }), [], `${angle} at the cap round`);
      assert.deepEqual(fanin.pastCapBlockers([item({ angle })], { round: 3, cap: 2 }).map((b) => b.reason), ["new_act"], `${angle} past the cap round`);
    }
    assert.deepEqual(fanin.pastCapBlockers([item({ angle: "security", resurfaces: "abcd" })], { round: 4, cap: 2 }).map((b) => b.reason), ["resurfaced"]);
    assert.deepEqual(fanin.pastCapBlockers([item({ angle: "security", severity: "medium" })], { round: 4, cap: 2 }), []);
  });

  test("hasSeverityText accepts only a non-blank severity string", () => {
    assert.equal(fanin.hasSeverityText({ severity: "low" }), true);
    for (const severity of ["", "  ", undefined, null, 3]) assert.equal(fanin.hasSeverityText({ severity }), false);
    assert.equal(fanin.hasSeverityText(undefined), false);
  });
});

describe("recorded reviewer-unit bound in fan-in (missing means 5)", () => {
  const share = (names, reviewer, group) => names.map((angle) => ({ angle, reviewer, group }));
  const six = ["a", "b", "c", "d", "e", "f"];
  const seven = [...six, "g"];

  test("fanoutReviewerPairingError: a recorded unit above 5 passes only under a recorded bound that holds it", () => {
    const units = [{ name: "u", angles: six }];
    const perAngle = share(six, "r1", "u");
    assert.equal(fanoutReviewerPairingError(perAngle, [{ name: "u", angles: six }], units, 10), null);
    assert.match(fanoutReviewerPairingError(perAngle, [{ name: "u", angles: six }], units), /holds 6 angles, above the 5-angle unit bound; re-run the round's gate-context build and emit-fanout-dispatch/);
    assert.match(fanoutReviewerPairingError(perAngle, [{ name: "u", angles: six }], units, 5), /holds 6 angles, above the 5-angle unit bound/);
  });

  test("fanoutReviewerPairingError: the bound caps at 10 and names the effective bound", () => {
    const eleven = [...seven, "h", "i", "j", "k"];
    const error = fanoutReviewerPairingError(share(eleven, "r1", "u"), [{ name: "u", angles: eleven }], [{ name: "u", angles: eleven }], 99);
    assert.match(error, /holds 11 angles, above the 10-angle unit bound/);
  });

  test("fanoutReviewerPairingError: base units re-derive at the recorded bound, so a 7-angle group is one unit", () => {
    const groups = [{ name: "g", angles: seven }];
    const perAngle = share(seven, "r1", "g");
    assert.equal(fanoutReviewerPairingError(perAngle, groups, [{ name: "g", angles: seven }], 10), null);
    assert.match(fanoutReviewerPairingError(perAngle, groups, [{ name: "g", angles: seven }]), /above the 5-angle unit bound/);
  });

  test("fanoutReviewerPairingError: a missing bound leaves the 5-angle behavior unchanged", () => {
    const five = six.slice(0, 5);
    assert.equal(fanoutReviewerPairingError(share(five, "r1", "u"), [{ name: "u", angles: five }], [{ name: "u", angles: five }]), null);
    assert.equal(fanoutReviewerPairingError(share(five, "r1", "u"), [{ name: "u", angles: five }], [{ name: "u", angles: five }], undefined), null);
  });

  test("fanoutReviewerPairingError: a packed unit above 5 still fails closed for a foreign, split, duplicated or cross-unit angle", () => {
    const groups = [{ name: "x", angles: ["a", "b", "c"] }, { name: "y", angles: ["d", "e", "f"] }];
    const unit = { name: "u", angles: six };
    const honest = share(six, "r1", "u");
    assert.equal(fanoutReviewerPairingError(honest, groups, [unit], 10), null);
    // foreign: a recorded angle that no re-derived base unit holds
    assert.match(fanoutReviewerPairingError(honest, groups, [{ name: "u", angles: [...six, "zzz"] }], 10), /angle "zzz" that is not a member of any re-derived base unit/);
    // missing: a recorded unit that drops one angle of a base unit splits it
    assert.match(fanoutReviewerPairingError(honest, groups, [{ name: "u", angles: six.slice(0, 5) }], 10), /splits base unit d\+e\+f; re-run resolve-angle-carry-forward\.mjs.*emit-fanout-dispatch\.mjs/);
    // duplicated: one angle recorded in two units
    assert.match(fanoutReviewerPairingError(honest, groups, [unit, { name: "v", angles: ["a"] }], 10), /angle "a" is recorded in more than one dispatch unit/);
    // cross-unit: one reviewer across two recorded units
    const twoUnits = [{ name: "u1", angles: ["a", "b", "c"] }, { name: "u2", angles: ["d", "e", "f"] }];
    assert.match(fanoutReviewerPairingError(share(six, "r1", "u1"), groups, twoUnits, 10), /does not place all of them in one group/);
  });

  test("countFreshDispatchUnits reports one unit for a shared reviewer across a packed unit above 5", () => {
    assert.equal(countFreshDispatchUnits(share(six, "r1", "u")), 1);
  });

  test("reviewerBudgetPreflight: the one-angle tail keeps its group only after a unit at the recorded bound", () => {
    const tenAngles = Array.from({ length: 10 }, (_, i) => `a${i}`);
    const groups = [{ name: "big-part1", angles: tenAngles, group: "big" }, { name: "big-part2", angles: ["tail"], group: "big" }];
    assert.equal(reviewerBudgetPreflight(groups, null, { unitBound: 10 }).pendingGroups[1].group, "big");
    assert.equal(reviewerBudgetPreflight(groups, null).pendingGroups[1].group, null);
    const five = [{ name: "p1", angles: tenAngles.slice(0, 5), group: "big" }, { name: "p2", angles: ["tail"], group: "big" }];
    assert.equal(reviewerBudgetPreflight(five, null).pendingGroups[1].group, "big");
    assert.equal(reviewerBudgetPreflight(five, null, { unitBound: 10 }).pendingGroups[1].group, null);
  });
});

describe("angle matching and finding lines (issue 3471)", () => {
  test("consolidateFanin and toFindingsLogShape keep a finding line only when it is a positive integer", () => {
    const result = consolidateFanin({
      angleResults: [{
        angle: "correctness",
        verdict: "findings_present",
        findings: [
          { severity: "medium", summary: "zero", line: 0 },
          { severity: "medium", summary: "fraction", line: 1.5 },
          { severity: "medium", summary: "kept", line: 3 },
        ],
      }],
    });
    const bySummary = (list, summary) => list.find((f) => f.summary === summary);
    const shaped = toFindingsLogShape(result.findings);
    for (const list of [result.findings, shaped]) {
      assert.equal("line" in bySummary(list, "zero"), false);
      assert.equal("line" in bySummary(list, "fraction"), false);
      assert.equal(bySummary(list, "kept").line, 3);
    }
  });
});
