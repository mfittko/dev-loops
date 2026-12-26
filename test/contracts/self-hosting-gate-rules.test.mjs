// ADR 0117: the self-hosting gate rules live in their canonical docs and state the two-step rollout,
// the self-gate grill question and the launcher flag form.
import { assert, readRepo, test } from "../imported-assets-helpers.mjs";
import { assertRuleOwned, assertRulePresent } from "./_rule-helpers.mjs";

const collapse = (text) => text.replace(/\s+/g, " ");
function ruleParagraph(content, id) {
  const marker = `<!-- rule: ${id} -->`;
  const start = content.indexOf(marker);
  assert.ok(start !== -1, `expected ${marker}`);
  const end = content.indexOf("\n\n", start);
  return collapse(content.slice(start, end === -1 ? content.length : end));
}

test("GATE-SELF-HOST-EXPAND-CONTRACT and GRILL-SELF-HOST-PATH are registered and owned", async () => {
  const manifest = JSON.parse(await readRepo("skills/docs/required-rules.json"));
  for (const [id, owner] of [
    ["GATE-SELF-HOST-EXPAND-CONTRACT", "skills/docs/gate-review-sub-loop-contract.md"],
    ["GRILL-SELF-HOST-PATH", "skills/loop-grill/SKILL.md"],
  ]) {
    assertRulePresent(id);
    assertRuleOwned(id, owner);
    assert.ok(manifest.requiredRules.some((rule) => rule.id === id), `expected ${id} in required-rules.json`);
  }
});

// Structural claim check. A claim is a list of literal tokens (rule IDs, flags, fields, RFC-2119 modalities)
// that must co-occur in ONE sentence of the located block, so rewording keeps passing and a dropped literal
// or modality fails. `assertClaims` also proves both directions on the real block: a reworded copy (filler clause between tokens, sentence order reversed) passes,
// and removing a claim's last token makes exactly that claim fail.
const sentences = (text) => collapse(text).split(/(?<=[.!?:])\s+(?=[A-Z`*(|-])/);
// Polarity-safe literals: MUST must not match MUST NOT, compliant must not match non-compliant.
const POLARITY = { MUST: /\bMUST\b(?! NOT)/, compliant: /(?<!non-)\bcompliant\b/ };
const has = (s, t) => (POLARITY[t] ? POLARITY[t].test(s) : s.includes(t));
const missingClaims = (block, claims) => claims.filter((tokens) => !sentences(block).some((s) => tokens.every((t) => has(s, t))));
const reword = (block, claims) => sentences(block).map((s) => (claims.find((tokens) => tokens.every((t) => has(s, t)))?.slice(0, -1) ?? []).reduce((acc, t) => acc.replace(t, `${t} (as the contract records, without exception)`), s)).reverse().join(" ");
function assertClaims(block, claims, label) {
  assert.deepEqual(missingClaims(block, claims), [], `${label}: missing claim`);
  assert.deepEqual(missingClaims(reword(block, claims), claims), [], `${label}: a reworded copy must pass`);
  const swapped = collapse(block).replace(/\bMUST\b(?! NOT)/g, "MUST NOT");
  for (const tokens of claims.filter((c) => c.includes("MUST"))) assert.ok(missingClaims(swapped, claims).includes(tokens), `${label}: MUST to MUST NOT must fail ${tokens.join(" + ")}`);
  for (const tokens of claims) {
    const broken = collapse(block).split(tokens.at(-1)).join("");
    assert.ok(missingClaims(broken, claims).includes(tokens), `${label}: dropping ${tokens.at(-1)} must fail ${tokens.join(" + ")}`);
  }
}

test("GATE-SELF-HOST-EXPAND-CONTRACT names step 1, step 2 and the session hooks", async () => {
  const rule = ruleParagraph(await readRepo("skills/docs/gate-review-sub-loop-contract.md"), "GATE-SELF-HOST-EXPAND-CONTRACT");
  assertClaims(rule, [
    ["session hook", "main-checkout script", "MUST", "two steps"],
    ["Step 1", "consumer", "old", "new shape"],
    ["Step 2", "producer", "old shape"],
    ["session hooks", "main checkout"],
  ], "GATE-SELF-HOST-EXPAND-CONTRACT");
});

test("GRILL-SELF-HOST-PATH asks both self-gate questions and records a hard cut", async () => {
  const rule = ruleParagraph(await readRepo("skills/loop-grill/SKILL.md"), "GRILL-SELF-HOST-PATH");
  assert.match(rule, /for each changed producer\/consumer pair/);
  assert.match(rule, /which checkout runs each side during the PR's own gate\?/);
  assert.match(rule, /does the main-checkout side accept the output of the PR-head side\?/);
  assert.match(rule, /A hard-cut decision records both answers in the grill results/);
});

test("WORKTREE-SCRIPT-LAUNCHER-CWD names the --repo-root form and exempts the dispatched pull line in its plain and root forms", async () => {
  const doc = await readRepo("skills/docs/worktree-guidance.md");
  const start = doc.indexOf("<!-- rule: WORKTREE-SCRIPT-LAUNCHER-CWD -->");
  const rule = collapse(doc.slice(start, doc.indexOf("\n## ", start)));
  // The MUST headline names the --repo-root form; a dispatched pull line is exempt in its plain and root forms and runs as dispatched.
  assert.ok(rule.includes("MUST run a dev-loops script as `dev-loops-run --repo-root <checkout> scripts/<path>`; `--repo-root` runs the script with cwd `<checkout>`, so no `cd <checkout> &&` prefix is named. A dispatched pull line is exempt in its plain form (`dev-loops-run scripts/github/pull-work-order.mjs <id>`) and in its root form (`dev-loops-run --repo-root <root> scripts/github/pull-work-order.mjs <id>`), and runs exactly as dispatched."));
  assert.match(rule, /A dispatched pull line runs exactly as dispatched and is never prefixed with `cd`\./);
});
