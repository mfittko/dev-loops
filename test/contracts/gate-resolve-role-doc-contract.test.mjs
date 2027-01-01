// Doc contract for issue #2336 (operation-scoped reviewer role resolution):
// the reviewer-facing surface consumes ONLY the `gate resolve-role` CLI's
// exit code plus its optional prompt — never an inline `resolveReviewerRole`
// interpreter call, never a raw `extension-defaults.yaml` read, and never a
// reviewer decision table branching on the CLI's DIAGNOSTIC `status` field.
import assert from "node:assert/strict";
import { test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadDevLoopConfig, resolveGateConfig } from "@dev-loops/core/config";

import { collectGeneratedAssets } from "../../scripts/claude/generate-claude-assets.mts";
import { GATE_DOCS } from "../../scripts/loop/gate-runbook.mts";
import { run } from "../../scripts/loop/print-gates.mts";

const repoRoot = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));

const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");

test("Codex callers without an emitter and pre-push callers forward native overrides without fallback", () => {
  for (const rel of ["skills/docs/main-agent-contract.md", "skills/docs/pre-pr-review-contract.md"]) {
    const content = read(rel);
    assert.match(content, /gate resolve-role --role (?:<name>|pre-push-reviewer) --harness codex/);
    assert.match(content, /nativeOverrides/);
    assert.match(content, /fork_turns: "none"/);
    assert.match(content, /(?:without fallback|never retry)/);
  }
  assert.doesNotMatch(read("skills/docs/main-agent-contract.md"), /Codex roles, tiers and\s+angle overrides remain unsupported/);
});

test("local implementation dispatches emitted worker and fixer payloads unchanged on Codex", () => {
  const content = read("skills/local-implementation/SKILL.md");
  assert.match(content, /emit-worker-work-order\.mjs --role <role> --harness <claude\|pi\|codex>[^\n]*Dispatch its exact `dispatchPayload`/);
  assert.match(content, /emit-fixer-work-order\.mjs[^\n]*--harness <claude\|pi\|codex>[^\n]*dispatch the printed `dispatchPayload` unchanged/);
});

// The five reviewer-facing surfaces the AC/DoD matrix names.
const REVIEWER_SURFACES = [
  "agents/templates/review.md",
  "skills/copilot-pr-followup/SKILL.md",
  "skills/docs/gate-coordinator-fanout-contract.md",
  "skills/docs/gate-review-comment-contract.md",
  "scripts/github/emit-fanout-dispatch.mts",
];

// Sources this issue edited to name the CLI as the sanctioned role source;
// each has a generated Claude mirror.
const EDITED_SURFACE_MIRRORS = {
  "skills/copilot-pr-followup/SKILL.md": ".claude/skills/copilot-pr-followup/SKILL.md",
  "skills/docs/gate-coordinator-fanout-contract.md": ".claude/skills/docs/gate-coordinator-fanout-contract.md",
  "skills/docs/gate-review-comment-contract.md": ".claude/skills/docs/gate-review-comment-contract.md",
};

test("every edited reviewer surface names `gate resolve-role` as the role source", () => {
  // The review role template (ADR 2482) is a source with no mirror.
  for (const rel of [...Object.keys(EDITED_SURFACE_MIRRORS), "agents/templates/review.md"]) {
    const content = read(rel);
    assert.match(content, /gate resolve-role/, `${rel} must name the sanctioned \`gate resolve-role\` CLI`);
  }
});

// Regression guard for the defect issue #2336 exists to remove: reviewer
// prose instructing an inline `resolveReviewerRole(config, angle)`
// interpreter call. scripts/github/emit-fanout-dispatch.mjs is exempt — it is
// the emitter's own dispatch-time source, not reviewer-facing instruction
// prose — and the explicit "never calls resolveReviewerRole ... inline"
// prohibition sentence names the function without invoking it, so it does
// not match this call-shaped pattern.
const INLINE_CALL_RE = /resolveReviewerRole\(\s*config\b/;

test("no reviewer surface instructs an inline resolveReviewerRole(config, ...) call", () => {
  for (const rel of REVIEWER_SURFACES) {
    if (rel === "scripts/github/emit-fanout-dispatch.mts") continue;
    // The fanout doc is one of five gate docs: an inline call in any of them is the defect.
    const content = rel === "skills/docs/gate-coordinator-fanout-contract.md" ? GATE_DOCS.map((name) => read(`skills/docs/${name}`)).join("\n") : read(rel);
    assert.doesNotMatch(
      content,
      INLINE_CALL_RE,
      `${rel} must not instruct an inline resolveReviewerRole(config, ...) call (OPS-NO-INLINE-INTERPRETER)`,
    );
  }
});

test("no reviewer surface instructs an inline resolveGateAngles(config, ...) call", () => {
  for (const rel of [
    "agents/templates/review.md",
    "skills/copilot-pr-followup/SKILL.md",
    "skills/docs/gate-review-comment-contract.md",
    "skills/dev-loop/templates/review.md",
  ]) {
    assert.doesNotMatch(read(rel), /resolveGateAngles\(\s*config\b/, `${rel} must not instruct an inline resolveGateAngles(config, ...) call (OPS-NO-INLINE-INTERPRETER)`);
  }
});

test("`dev-loops gates` lists a repository-added pre-approval angle", async () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "print-gates-"));
  try {
    fs.writeFileSync(path.join(fixture, ".devloops"), "version: 1\ngates:\n  preApproval:\n    angles:\n      - name: repo-added-angle\n        prompt: Check the fixture.\n");
    let output = "";
    await run({ repoRoot: fixture, stdout: { write: (chunk) => { output += chunk; } } });
    const block = output.slice(output.indexOf("pre-approval gate:\n"));
    const angles = [...block.matchAll(/^ {2}(\S+)/gm)].map((match) => match[1]);
    assert.ok(angles.includes("repo-added-angle"), `repo-added-angle is missing from: ${angles.join(", ")}`);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test("`dev-loops gates` prints the requireCi value that the runtime uses", async () => {
  for (const preApproval of ["", "gates:\n  preApproval:\n    requireCi: false\n"]) {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "print-gates-"));
    try {
      fs.writeFileSync(path.join(fixture, ".devloops"), `version: 1\n${preApproval}`);
      let output = "";
      await run({ repoRoot: fixture, stdout: { write: (chunk) => { output += chunk; } } });
      const { config } = await loadDevLoopConfig({ repoRoot: fixture });
      const printed = [...output.matchAll(/^ {2}requireCi: (.*)$/gm)].map((match) => match[1]);
      assert.deepEqual(printed, ["draft", "preApproval"].map((name) => String(resolveGateConfig(config, name).requireCi)));
      if (preApproval) assert.equal(printed[1], "false");
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  }
});

test("generated Claude mirrors are in sync with the edited reviewer surfaces", () => {
  const assets = collectGeneratedAssets({ repoRoot });
  const byTarget = new Map(assets.map((a) => [a.target, a.content]));
  for (const [source, target] of Object.entries(EDITED_SURFACE_MIRRORS)) {
    const generated = byTarget.get(target);
    assert.ok(generated, `expected a generated asset for ${target}`);
    const onDisk = read(target);
    assert.equal(onDisk, generated, `${target} is stale — regenerate via scripts/claude/generate-claude-assets.mjs (source: ${source})`);
    assert.match(onDisk, /gate resolve-role/, `${target} must still name \`gate resolve-role\` after generation`);
  }
});

// A reviewer decision branch on the CLI's diagnostic `status` field would
// reference one of these five literal values in code/quote formatting (the
// way a status enum is named in prose), e.g. `` `fallback` `` or
// `"prompt-missing"`. Plain English use of the bare words ("the resolved
// angle set", "an unresolved thread") is untouched — only the formatted
// literal is checked, keeping the false-positive rate low.
const STATUS_LITERAL_RE = /[`"](resolved|fallback|prompt-missing|unresolved|non-member|config-error)[`"]/;

// Scoped to paragraphs that actually name `resolve-role`: a bare status word
// elsewhere in a reviewer surface (e.g. prose describing an unrelated
// "unresolved" thread) is not a reviewer decision branch on the CLI's
// diagnostic field.
test("no reviewer surface branches a decision on the diagnostic `status` literal", () => {
  for (const rel of REVIEWER_SURFACES) {
    const content = read(rel);
    for (const paragraph of content.split(/\n\s*\n/)) {
      if (!paragraph.includes("resolve-role")) continue;
      const match = paragraph.match(STATUS_LITERAL_RE);
      assert.equal(match, null, `${rel} must not encode a reviewer decision branch on a \`status\` literal near a resolve-role mention (found ${match?.[0]})`);
    }
  }
});

// extension-defaults.yaml may be named only to warn a reviewer away from it
// (a prohibition), never as an instruction for how to resolve a role. A bare
// "not" (e.g. "does not", "cannot") is not itself a prohibition phrase.
const PROHIBITION_RE = /\b(never|must not|do not|instead of)\b/i;

test("extension-defaults.yaml is named only in a prohibition context on every reviewer surface", () => {
  for (const rel of REVIEWER_SURFACES) {
    const content = read(rel);
    for (const line of content.split("\n")) {
      if (!line.includes("extension-defaults.yaml")) continue;
      assert.match(line, PROHIBITION_RE, `${rel}: a line naming extension-defaults.yaml must be a prohibition — got: ${line.trim()}`);
    }
  }
});

// Import contract: the CLI and write-gate-context.mjs both route through the
// ONE shared operation-angle-pool authority, and the CLI carries no
// membership/union/additive/disabled/spike classifier of its own.
test("the CLI and write-gate-context.mjs both import the shared review-operation authority", () => {
  const cli = read("scripts/loop/resolve-reviewer-role.mts");
  assert.match(cli, /@dev-loops\/core\/loop\/review-operation/);
  const writeGateContext = read("scripts/github/write-gate-context.mts");
  assert.match(writeGateContext, /@dev-loops\/core\/loop\/review-operation/);
});

test("the CLI source carries no independent membership/union/additive classifier", () => {
  const cli = read("scripts/loop/resolve-reviewer-role.mts");
  for (const banned of ["resolveGateAngleContract", "resolveGateAngles", "resolveAnglePool"]) {
    assert.equal(cli.includes(banned), false, `resolve-reviewer-role.mjs must not import/reference ${banned} directly`);
  }
});

test("gate dispatch instructions use the context harness for Pi and Codex model selection", () => {
  const skill = read("skills/copilot-pr-followup/SKILL.md");
  assert.match(skill, /gate resolve-role --gate <operation> --angle <angle> --harness <harness>/);
  assert.doesNotMatch(skill, /--angle <angle> --harness pi/);
});
