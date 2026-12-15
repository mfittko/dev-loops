import assert from "node:assert/strict";
import { describe, test } from "bun:test";

import { CATEGORY_ANGLE_MAP } from "../src/analysis/change-classifier.mjs";
import { isDevLoopConfigSourcePath } from "../src/analysis/diff-analyzer.mjs";
import {
  RENAME_ONLY_ANGLES,
  angleReviewSurface,
  resolveAngleCarryForward,
  resolveConvergenceCarryForward,
} from "../src/loop/gate-carry-forward.mjs";

describe("RENAME_ONLY_ANGLES — derived from the single source of truth", () => {
  test("matches CATEGORY_ANGLE_MAP[RENAME_ONLY] and is non-empty", () => {
    assert.deepEqual(RENAME_ONLY_ANGLES, CATEGORY_ANGLE_MAP.RENAME_ONLY);
    assert.ok(RENAME_ONLY_ANGLES.includes("link-check"), "a moved doc's broken link must be re-checkable");
    assert.ok(RENAME_ONLY_ANGLES.includes("scope"), "a moved file shifts scope");
  });
});

describe("angleReviewSurface — the pure angle -> surface mapping", () => {
  test("always-include angles never carry (kind: always)", () => {
    assert.equal(angleReviewSurface("gate-evidence").kind, "always");
    assert.equal(angleReviewSurface("pr-description").kind, "always");
    assert.equal(angleReviewSurface("renderer-security").kind, "always");
  });

  test("state-concurrency reviews code kinds", () => {
    const surface = angleReviewSurface("state-concurrency");
    assert.equal(surface.kind, "kinds");
    assert.deepEqual([...surface.kinds], ["code"]);
  });

  test("threat-model reviews exactly code, config and ci; a workflow-file delta re-runs a clean verdict", () => {
    const surface = angleReviewSurface("threat-model");
    assert.equal(surface.kind, "kinds");
    assert.deepEqual([...surface.kinds].sort(), ["ci", "code", "config"]);
    const run = (file) => resolveAngleCarryForward({ angle: "threat-model", changedFiles: [file], prevVerdict: "clean" });
    assert.equal(run(".github/workflows/ci.yml").carryForward, false);
    assert.equal(run("skills/docs/gate-review-comment-contract.md").carryForward, true);
  });

  for (const angle of ["srp", "soc", "ocp", "lsp", "isp", "dip"]) {
    test(`${angle} reviews code and test, carries on a docs delta, re-runs on code and test deltas, and stays out of CATEGORY_ANGLE_MAP`, () => {
      assert.deepEqual([...angleReviewSurface(angle).kinds].sort(), ["code", "test"]);
      const run = (file) => resolveAngleCarryForward({ angle, changedFiles: [file], prevVerdict: "clean" });
      assert.equal(run("docs/guide.md").carryForward, true);
      assert.equal(run("packages/core/src/loop/gate-carry-forward.mjs").carryForward, false);
      assert.equal(run("packages/core/test/gate-carry-forward.test.mjs").carryForward, false);
      assert.ok(!Object.values(CATEGORY_ANGLE_MAP).some((angles) => angles.includes(angle)));
    });
  }

  test("explicit alwaysRerun angle -> always", () => {
    assert.equal(angleReviewSurface("scope", { alwaysRerun: ["scope"] }).kind, "always");
  });

  test("alwaysRerun matches case-insensitively — a case-drifted configured mandatory angle is still always", () => {
    assert.equal(angleReviewSurface("correctness", { alwaysRerun: ["Correctness"] }).kind, "always");
    assert.equal(angleReviewSurface("Correctness".toLowerCase(), { alwaysRerun: [" CORRECTNESS "] }).kind, "always");
  });

  test("unmapped / empty angle -> unknown (fail-closed)", () => {
    assert.equal(angleReviewSurface("no-such-angle").kind, "unknown");
    assert.equal(angleReviewSurface("").kind, "unknown");
    assert.equal(angleReviewSurface(null).kind, "unknown");
  });

  // The trim+lowercase normalization applies to the `kinds` map lookup too,
  // not just the alwaysRerun/ALWAYS_INCLUDE checks above: a case-drifted
  // MAPPED angle name resolves the same `kinds` surface as its canonical
  // form, rather than falling through to `unknown`. Pinned deliberately —
  // dropping the normalization on this lookup would silently flip these
  // back to fail-closed `unknown` with no other test noticing (the existing
  // case-drift tests above pre-lowercase their own lookup argument).
  test("case/whitespace-drifted MAPPED angle names resolve the same kinds surface, not unknown", () => {
    assert.equal(angleReviewSurface("Correctness").kind, "kinds");
    assert.deepEqual([...angleReviewSurface("Correctness").kinds].sort(), [...angleReviewSurface("correctness").kinds].sort());
    assert.equal(angleReviewSurface(" DOCS ").kind, "kinds");
  });

  test("case-drifted hardcoded ALWAYS_INCLUDE angle name resolves always, not unknown", () => {
    assert.equal(angleReviewSurface("Pr-Description").kind, "always");
  });

  test("code-correctness angles' surface excludes docs", () => {
    const surface = angleReviewSurface("correctness");
    assert.equal(surface.kind, "kinds");
    assert.ok(surface.kinds.has("code"));
    assert.ok(surface.kinds.has("test"));
    assert.ok(!surface.kinds.has("docs"));
  });

  test("docs angle surface is docs only", () => {
    const surface = angleReviewSurface("docs");
    assert.equal(surface.kind, "kinds");
    assert.deepEqual([...surface.kinds], ["docs"]);
  });

  // #1442: deslop's review surface is the `docs` kind — a clean deslop verdict
  // carries forward across a delta with no docs file, and re-runs on any doc
  // change (prose or not; non-prose docs never vote clean on deslop in the
  // first place because PROSE_PRESENT is not armed).
  test("deslop angle surface is docs (fail-closed carry-forward)", () => {
    const surface = angleReviewSurface("deslop");
    assert.equal(surface.kind, "kinds");
    assert.deepEqual([...surface.kinds], ["docs"]);
  });
});

describe("resolveAngleCarryForward — fail-closed decision", () => {
  test("doc-only delta + code angle -> carry forward true", () => {
    const decision = resolveAngleCarryForward({
      angle: "correctness",
      changedFiles: ["docs/guide.md", "README.md"],
      prevVerdict: "clean",
    });
    assert.equal(decision.carryForward, true);
  });

  test(".markdown-only delta carries a clean code angle like .md", () => {
    const decision = resolveAngleCarryForward({
      angle: "correctness",
      changedFiles: ["changes.markdown"],
      prevVerdict: "clean",
    });
    assert.equal(decision.carryForward, true);
  });

  test(".devloops-only delta re-runs EVERY angle — it rewrites the reviewer pool/prompts (config-source override)", () => {
    // classifyFile now calls .devloops "config", but a dev-loop config-source
    // delta invalidates every prior verdict's provenance (the angle pool,
    // mandatory floor, and reviewer prompts live there), so no angle may
    // carry a clean verdict across it — not even one whose declared surface
    // excludes config.
    for (const angle of ["coverage", "link-check", "config-drift"]) {
      const decision = resolveAngleCarryForward({
        angle,
        changedFiles: [".devloops"],
        prevVerdict: "clean",
      });
      assert.equal(decision.carryForward, false, angle);
      assert.match(decision.reason, /dev-loop config source/);
    }
    // Ordinary config (not a dev-loop config source) keeps surface semantics:
    const ordinary = resolveAngleCarryForward({
      angle: "coverage",
      changedFiles: ["package.json"],
      prevVerdict: "clean",
    });
    assert.equal(ordinary.carryForward, true);
  });

  test(".markdown-only post-convergence delta suppresses a fresh Copilot round like .md (resolveConvergenceCarryForward)", () => {
    const md = resolveConvergenceCarryForward({ changedFiles: ["notes.md"] });
    const markdown = resolveConvergenceCarryForward({ changedFiles: ["changes.markdown"] });
    assert.equal(md.carryForward, true);
    assert.equal(markdown.carryForward, true);
    // .devloops stays a fresh-round trigger (config is in Copilot's surface):
    assert.equal(resolveConvergenceCarryForward({ changedFiles: [".devloops"] }).carryForward, false);
  });

  test("isDevLoopConfigSourcePath matches the config-source family and nothing else", () => {
    for (const p of [".devloops", ".devloops.yaml", ".devloops.yml", ".devloops.json", "sub/.devloops", ".pi/dev-loop/settings.yaml", ".pi/dev-loop/defaults.json", ".pi/dev-loop/defaults", ".pi\\dev-loop\\settings.yaml", "packages/core/src/config/extension-defaults.yaml"]) {
      assert.equal(isDevLoopConfigSourcePath(p), true, p);
    }
    for (const p of ["package.json", "my.devloops", "docs/devloops.md", ".devloopsx", "packages/core/src/config/config.mjs", null]) {
      assert.equal(isDevLoopConfigSourcePath(p), false, String(p));
    }
  });

  test("code delta + code angle -> false", () => {
    const decision = resolveAngleCarryForward({
      angle: "correctness",
      changedFiles: ["src/foo.mjs"],
      prevVerdict: "clean",
    });
    assert.equal(decision.carryForward, false);
    assert.match(decision.reason, /review surface \(code\)/);
  });

  test("doc-only delta + docs angle -> false (surface changed)", () => {
    const decision = resolveAngleCarryForward({
      angle: "docs",
      changedFiles: ["docs/guide.md"],
      prevVerdict: "clean",
    });
    assert.equal(decision.carryForward, false);
  });

  test("docs/-hosted .mjs delta + code angle -> false (code re-runs, not carried)", () => {
    const decision = resolveAngleCarryForward({
      angle: "correctness",
      changedFiles: ["docs/example.mjs"],
      prevVerdict: "clean",
    });
    assert.equal(decision.carryForward, false);
    assert.match(decision.reason, /review surface \(code\)/);
  });

  test("mandatory / always-include angle -> always re-run (never carried)", () => {
    const decision = resolveAngleCarryForward({
      angle: "pr-description",
      changedFiles: ["docs/guide.md"],
      prevVerdict: "clean",
    });
    assert.equal(decision.carryForward, false);
    assert.match(decision.reason, /always re-runs/);
  });

  test("ineligible prior verdict (e.g. blocked) -> false", () => {
    const decision = resolveAngleCarryForward({
      angle: "correctness",
      changedFiles: ["docs/guide.md"],
      prevVerdict: "blocked",
    });
    assert.equal(decision.carryForward, false);
    assert.match(decision.reason, /not carry-forward-eligible/);
  });

  test("missing / undefined prior verdict -> false (fail-closed)", () => {
    const decision = resolveAngleCarryForward({
      angle: "correctness",
      changedFiles: ["docs/guide.md"],
      prevVerdict: undefined,
    });
    assert.equal(decision.carryForward, false);
    assert.match(decision.reason, /not carry-forward-eligible/);
  });

  // ADR 3959: only a clean angle carries. A findings-present angle re-runs even when the delta
  // provably never touches its declared surface, or when the delta is proven complete and empty.
  test("findings-present angle never carries, even when its surface is untouched", () => {
    for (const input of [
      { changedFiles: ["docs/guide.md"] },
      { changedFiles: [], deltaComplete: true },
    ]) {
      const decision = resolveAngleCarryForward({ angle: "correctness", prevVerdict: "findings_present", ...input });
      assert.equal(decision.carryForward, false);
      assert.match(decision.reason, /not carry-forward-eligible \(only clean carries\)/);
    }
  });

  test("empty / unavailable delta -> false (fail-closed)", () => {
    assert.equal(resolveAngleCarryForward({ angle: "correctness", changedFiles: [], prevVerdict: "clean" }).carryForward, false);
    assert.equal(resolveAngleCarryForward({ angle: "correctness", changedFiles: undefined, prevVerdict: "clean" }).carryForward, false);
  });

  // #2292: a PROVEN-complete empty delta (main-relative reduction ran and found
  // nothing PR-own changed — an integrate-only base-move) CARRIES a mapped angle
  // forward, instead of deadlocking against the Copilot round cap.
  test("deltaComplete + empty delta -> mapped angle CARRIES (integrate-only base-move)", () => {
    const decision = resolveAngleCarryForward({ angle: "correctness", changedFiles: [], prevVerdict: "clean", deltaComplete: true });
    assert.equal(decision.carryForward, true);
    assert.match(decision.reason, /provably outside the angle's review surface/);
  });

  test("deltaComplete + empty delta still NEVER carries an always-run angle", () => {
    const decision = resolveAngleCarryForward({ angle: "pr-description", changedFiles: [], prevVerdict: "clean", deltaComplete: true });
    assert.equal(decision.carryForward, false);
    assert.match(decision.reason, /always re-runs/);
  });

  test("deltaComplete never rescues an unavailable (non-array) delta", () => {
    assert.equal(
      resolveAngleCarryForward({ angle: "correctness", changedFiles: undefined, prevVerdict: "clean", deltaComplete: true }).carryForward,
      false,
    );
  });

  test("unclassifiable file in delta -> false (fail-closed)", () => {
    const decision = resolveAngleCarryForward({
      angle: "correctness",
      changedFiles: ["vendor/blob.bin"],
      prevVerdict: "clean",
    });
    assert.equal(decision.carryForward, false);
    assert.match(decision.reason, /unclassifiable file/);
  });

  test("unmapped angle -> false (fail-closed) even on a doc-only delta", () => {
    const decision = resolveAngleCarryForward({
      angle: "totally-unknown-angle",
      changedFiles: ["docs/guide.md"],
      prevVerdict: "clean",
    });
    assert.equal(decision.carryForward, false);
    assert.match(decision.reason, /no declared review surface/);
  });

  test("mixed doc + code delta -> code angle re-runs", () => {
    const decision = resolveAngleCarryForward({
      angle: "correctness",
      changedFiles: ["docs/guide.md", "src/foo.mjs"],
      prevVerdict: "clean",
    });
    assert.equal(decision.carryForward, false);
  });
});

describe("resolveConvergenceCarryForward — AC2 fail-closed Copilot convergence", () => {
  test("pure doc-only delta -> carry forward convergence", () => {
    assert.equal(resolveConvergenceCarryForward({ changedFiles: ["docs/guide.md", "README.md"] }).carryForward, true);
  });

  test("any code/test/config/ci file -> fresh blocking round required", () => {
    assert.equal(resolveConvergenceCarryForward({ changedFiles: ["src/foo.mjs"] }).carryForward, false);
    assert.equal(resolveConvergenceCarryForward({ changedFiles: ["foo.test.mjs"] }).carryForward, false);
    assert.equal(resolveConvergenceCarryForward({ changedFiles: ["config.json"] }).carryForward, false);
    assert.equal(resolveConvergenceCarryForward({ changedFiles: [".github/workflows/ci.yml"] }).carryForward, false);
  });

  test("docs/-hosted code/config delta -> fresh blocking round (re-open, not carried)", () => {
    assert.equal(resolveConvergenceCarryForward({ changedFiles: ["docs/example.mjs"] }).carryForward, false);
    assert.equal(resolveConvergenceCarryForward({ changedFiles: ["docs/fixture.json"] }).carryForward, false);
  });

  test("empty delta / unclassifiable file -> false (fail-closed)", () => {
    assert.equal(resolveConvergenceCarryForward({ changedFiles: [] }).carryForward, false);
    assert.equal(resolveConvergenceCarryForward({ changedFiles: ["vendor/blob.bin"] }).carryForward, false);
  });

  test("non-array changedFiles -> false (fail-closed)", () => {
    assert.equal(resolveConvergenceCarryForward({ changedFiles: undefined }).carryForward, false);
  });

  // #2292: an integrate-only base-move (proven-complete empty delta) carries the
  // Copilot convergence forward instead of forcing a fresh blocking round.
  test("deltaComplete + empty delta carries convergence (integrate-only base-move)", () => {
    const decision = resolveConvergenceCarryForward({ changedFiles: [], deltaComplete: true });
    assert.equal(decision.carryForward, true);
    assert.match(decision.reason, /integrate-only base-move/);
  });

  test("deltaComplete + a real code file still forces a fresh round (fail closed)", () => {
    assert.equal(resolveConvergenceCarryForward({ changedFiles: ["src/foo.mjs"], deltaComplete: true }).carryForward, false);
  });

  test("deltaComplete never rescues an unavailable (non-array) delta", () => {
    assert.equal(resolveConvergenceCarryForward({ changedFiles: undefined, deltaComplete: true }).carryForward, false);
  });
});
