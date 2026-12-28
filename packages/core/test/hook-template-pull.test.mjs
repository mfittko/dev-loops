// ADR 2482 (S0, row E1): the Bash-gate pull boundaries accept the bound template pull and the lookup form for every role.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "bun:test";

import { decideBashGate as decide, isPlainTemplatePullLine, isRootPullLineWithIndexEntry, parseRoleTemplatePullLine, parseSanctionedPullLine } from "../src/claude/hook-decisions.mjs";
import { EXECUTION_IDENTITY_RE, IDENTITY_ROLES } from "../src/loop/work-order-digest.mjs";
import { decidePiToolCall } from "../../../extension/readonly-role-gate.ts";

const PULL = "scripts/github/pull-work-order.mjs";
const identityOf = (prefix) => `${prefix}1790000000000-abcdef12`;
const ENTRIES = Object.entries(IDENTITY_ROLES);

// A safe root that holds the index entry of every identity, as an emitter leaves it.
const indexedRoot = () => {
  const root = path.join(mkdtempSync(path.join(tmpdir(), "template-pull-")), "root");
  mkdirSync(path.join(root, "tmp", "work-order-executions"), { recursive: true });
  for (const [prefix] of ENTRIES) writeFileSync(path.join(root, "tmp", "work-order-executions", `${identityOf(prefix)}.json`), "{}");
  return root;
};

test("IDENTITY_ROLES holds the nine prefixes and EXECUTION_IDENTITY_RE derives from it", () => {
  assert.deepEqual(Object.keys(IDENTITY_ROLES), ["r", "j", "f", "c", "d", "w", "q", "s", "g"]);
  for (const [prefix] of ENTRIES) assert.equal(EXECUTION_IDENTITY_RE.test(identityOf(prefix)), true, prefix);
  for (const bad of ["x1790000000000-abcdef12", "R1790000000000-abcdef12", "d1790000000000-abcdef1", "d1790000000000-abcdef12\n"]) assert.equal(EXECUTION_IDENTITY_RE.test(bad), false, bad);
});

// The hook reads the root pull line's index entry and passes it in.
const decideBashGate = (facts) => decide({ ...facts, rootPullIndexed: isRootPullLineWithIndexEntry(facts.command) });

test("the judge boundary allows the context pull, the bound template pull and the lookup for every role, plain and with the root prefix", () => {
  const root = indexedRoot();
  for (const [prefix, role] of ENTRIES) {
    const id = identityOf(prefix);
    const lines = [
      `dev-loops-run ${PULL} ${id}`,
      `dev-loops-run ${PULL} --role ${role} ${id}`,
      `dev-loops-run ${PULL} --role ${role}`,
      `dev-loops-run --repo-root ${root} ${PULL} ${id}`,
      `dev-loops-run --repo-root ${root} ${PULL} --role ${role} ${id}`,
      `dev-loops-run --repo-root ${root} ${PULL} --role ${role}`,
    ];
    for (const command of lines) assert.equal(decideBashGate({ command, agentType: "judge" }).decision, "allow", command);
  }
});

test("the judge boundary denies a mismatched role, a suffix, any other spelling and an unanchored root, and names the lines to run", () => {
  const root = indexedRoot();
  const bare = path.join(path.dirname(root), "bare");
  mkdirSync(bare);
  const emptyRoot = path.join(path.dirname(root), "empty");
  mkdirSync(path.join(emptyRoot, "tmp", "work-order-executions"), { recursive: true });
  const id = identityOf("d");
  const denied = [
    `dev-loops-run ${PULL} --role judge ${id}`, // the role of another prefix
    `dev-loops-run ${PULL} --role nobody ${id}`,
    `dev-loops-run ${PULL} --role developer ${id} extra`,
    `dev-loops-run ${PULL} --role developer ${id}; id`,
    `dev-loops-run ${PULL} --role developer ${id} > out`,
    `dev-loops-run ${PULL} --role developer > out`,
    `dev-loops-run ${PULL} --role=developer ${id}`,
    `dev-loops-run ${PULL}  --role developer ${id}`,
    `dev-loops-run ${PULL} ${id} --role developer`,
    `dev-loops-run ${PULL} --role Developer`,
    `dev-loops-run ${PULL} --role developer --role docs`,
    `cd ${root} && dev-loops-run ${PULL} --role developer`,
    `dev-loops-run --repo-root ${root}/../root ${PULL} --role developer ${id}`,
    `dev-loops-run --repo-root ${root}/../root ${PULL} --role developer`,
    `dev-loops-run --repo-root ${bare} ${PULL} --role developer ${id}`, // no index entry
    `dev-loops-run --repo-root ${bare} ${PULL} --role developer`, // no executions directory
    `dev-loops-run --repo-root relative/root ${PULL} --role developer`,
    `dev-loops-run ${PULL} --role coordinator ${identityOf("g")}`, // a role that is a prefix of the identity's role
    `dev-loops-run ${PULL} --role gate-coordinator ${identityOf("c")}`,
    `dev-loops-run ${PULL} --role revie`,
    `dev-loops-run ${PULL} --role 'developer'`,
    `dev-loops-run ${PULL} --role 'developer' ${id}`,
    `dev-loops-run --repo-root '${root}' ${PULL} --role developer ${id}`,
    `dev-loops-run --repo-root  ${root} ${PULL} --role developer ${id}`,
    `dev-loops-run --repo-root "${root}" ${PULL} --role developer`,
  ];
  // every identity paired with the role of the next prefix
  ENTRIES.forEach(([prefix], index) => {
    const wrongRole = ENTRIES[(index + 1) % ENTRIES.length][1];
    denied.push(`dev-loops-run ${PULL} --role ${wrongRole} ${identityOf(prefix)}`);
  });
  // an executions directory without the identity's entry: the bound form is denied, the lookup form is allowed
  const [, devRole] = ENTRIES.find(([prefix]) => prefix === "d");
  denied.push(`dev-loops-run --repo-root ${emptyRoot} ${PULL} --role ${devRole} ${id}`);
  for (const command of denied) {
    const decision = decideBashGate({ command, agentType: "judge" });
    assert.equal(decision.decision, "deny", command);
    assert.match(decision.reason, /JUDGE_READ_BOUNDARY/);
    assert.ok(decision.reason.includes(`dev-loops-run ${PULL} --role <role> <executionIdentity>`), decision.reason);
    assert.ok(decision.reason.includes(`dev-loops-run ${PULL} --role <role>\``), decision.reason);
  }
  const lookup = `dev-loops-run --repo-root ${emptyRoot} ${PULL} --role ${devRole}`;
  assert.equal(decideBashGate({ command: lookup, agentType: "judge" }).decision, "allow", lookup);
});

test("parseRoleTemplatePullLine reads only the exact forms and keeps the plain context pull untouched", () => {
  const id = identityOf("f");
  assert.deepEqual(parseRoleTemplatePullLine(`dev-loops-run ${PULL} --role fixer ${id}`), { root: null, role: "fixer", executionIdentity: id });
  assert.deepEqual(parseRoleTemplatePullLine(`dev-loops-run --repo-root /a/b ${PULL} --role gate-coordinator`), { root: "/a/b", role: "gate-coordinator", executionIdentity: null });
  assert.equal(parseRoleTemplatePullLine(`dev-loops-run ${PULL} --role review ${id}`), null);
  assert.equal(parseRoleTemplatePullLine(`dev-loops-run ${PULL} ${id}`), null);
  assert.equal(parseRoleTemplatePullLine(undefined), null);
  assert.deepEqual(parseSanctionedPullLine(`dev-loops-run ${PULL} ${id}`), { executionIdentity: id });
  assert.equal(parseSanctionedPullLine(`dev-loops-run ${PULL} --role fixer ${id}`), null);
  assert.equal(isPlainTemplatePullLine(`dev-loops-run ${PULL} --role fixer`), true);
  assert.equal(isPlainTemplatePullLine(`dev-loops-run --repo-root /a ${PULL} --role fixer`), false);
  assert.equal(isRootPullLineWithIndexEntry(`dev-loops-run ${PULL} --role fixer`), false);
});

test("the fixer boundary allows the plain forms and the root forms with an index entry, and denies a mismatched role, a root without an entry or with `..`, and any modified line with the exact lines", () => {
  const root = indexedRoot();
  const id = identityOf("f");
  for (const command of [`dev-loops-run ${PULL} ${id}`, `dev-loops-run ${PULL} --role fixer ${id}`, `dev-loops-run ${PULL} --role fixer`, `dev-loops-run --repo-root ${root} ${PULL} ${id}`, `dev-loops-run --repo-root ${root} ${PULL} --role fixer ${id}`]) {
    assert.equal(decideBashGate({ command, agentType: "fixer" }).decision, "allow", command);
  }
  for (const command of [`dev-loops-run ${PULL} --role review ${id}`, `dev-loops-run ${PULL} --role fixer ${id}; id`, `cd ${root} && dev-loops-run ${PULL} --role fixer ${id}`, `dev-loops-run --repo-root /nowhere/root ${PULL} --role fixer ${id}`, `dev-loops-run --repo-root /nowhere/root ${PULL} ${id}`, `dev-loops-run --repo-root ${root}/../root ${PULL} ${id}`, `dev-loops-run --repo-root ${root}/../root ${PULL} --role fixer ${id}`, `dev-loops-run --repo-root ${root} ${PULL} --role review ${id}`, `dev-loops-run --repo-root ${root} ${PULL} ${id}; :`]) {
    const decision = decideBashGate({ command, agentType: "fixer" });
    assert.equal(decision.decision, "deny", command);
    assert.match(decision.reason, /FIXER_PULL_LINE/);
    assert.ok(decision.reason.includes(`\`dev-loops-run ${PULL} ${id}\``), decision.reason);
    assert.ok(decision.reason.includes(`\`dev-loops-run ${PULL} --role fixer ${id}\``), decision.reason);
    assert.match(decision.reason, /Run the dispatched pull line again exactly as dispatched, alone/);
    assert.match(decision.reason, /it also takes the dispatched `--repo-root <root>`/);
    assert.equal(decision.reason.includes("The denied command carried a `--repo-root`"), /\/nowhere\/root|\/\.\.\//.test(command), command);
  }
});

test("the Pi read-only gate allows the template forms for the judge and the reviewer from the same core functions", () => {
  const root = indexedRoot();
  const id = identityOf("r");
  for (const agentType of ["judge", "review"]) {
    for (const command of [`dev-loops-run ${PULL} --role review ${id}`, `dev-loops-run ${PULL} --role review`, `dev-loops-run --repo-root ${root} ${PULL} --role review ${id}`, `dev-loops-run --repo-root ${root} ${PULL} --role review`]) {
      assert.deepEqual(decidePiToolCall({ toolName: "bash", input: { command }, agentType }), { block: false }, `${agentType}: ${command}`);
    }
    const denied = decidePiToolCall({ toolName: "bash", input: { command: `dev-loops-run ${PULL} --role judge ${id}` }, agentType });
    assert.equal(denied.block, true);
    assert.match(denied.reason, /--role <role> <executionIdentity>/);
  }
});
