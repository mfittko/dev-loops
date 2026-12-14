import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { test } from "bun:test";
import { runCli } from "../../scripts/loop/emit-gate-coordinator-work-order.mjs";
import { buildSourceTemplate, registerRoleTemplate } from "../../scripts/github/_role-template.mjs";
import { CONTRACT_FILE, CONTRACT_PINS } from "../../scripts/loop/gate-runbook.mjs";
import { ensureTrustConfigCheckout, initGitFixture } from "../_helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const EMIT = path.join(ROOT, "scripts/loop/emit-gate-coordinator-work-order.mjs");
const HEAD = "a".repeat(40);
const ARGS = ["--repo", "o/r-x", "--pr", "7", "--gate", "draft_gate", "--head-sha", HEAD, "--harness", "claude"];
const withRoot = (fn) => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "emit-gate-coordinator-")));
  try {
    initGitFixture(root, { branch: "issue-1" });
    ensureTrustConfigCheckout(root, EMIT);
    return fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};
// A package copy holding the skills and the template source, so a case can change one of them.
const withPackage = async (change, fn) => {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), "emit-gate-coordinator-pkg-")));
  try {
    cpSync(path.join(ROOT, "skills"), path.join(base, "skills"), { recursive: true });
    mkdirSync(path.join(base, "agents/templates"), { recursive: true });
    cpSync(path.join(ROOT, "agents/templates/gate-coordinator.md"), path.join(base, "agents/templates/gate-coordinator.md"));
    change(path.join(base, "skills/docs"));
    return await fn(path.join(base, "skills/docs"));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
};
const emitIn = async (root) => {
  let stdout = "";
  const code = await runCli(ARGS, { cwd: root, stdout: { write: (text) => { stdout += text; } }, stderr: { write: () => {} } });
  return { code, body: JSON.parse(stdout.split("\n")[0]) };
};

test("an --operator-focus-file becomes one pinned operator-focus read of the emitted context", () => {
  withRoot((root) => {
    const focus = path.join(root, "focus.json");
    writeFileSync(focus, JSON.stringify({ round: "check the migration first" }));
    const result = spawnSync(process.execPath, [EMIT, ...ARGS, "--operator-focus-file", focus], { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const { requiredReads } = JSON.parse(readFileSync(path.join(root, "tmp/gate-coordinator-work-orders/o-r-x/pr-7", `draft_gate-${HEAD}`, "current.json"), "utf8")).workOrder;
    assert.equal(requiredReads.length, 1);
    const [read] = requiredReads;
    assert.deepEqual({ kind: read.kind, path: read.path, bytes: read.bytes, before: read.before }, { kind: "operator-focus", path: focus, bytes: readFileSync(focus).length, before: "round" });
    assert.match(read.sha256, /^[0-9a-f]{64}$/);
  });
});

test("a template rule with no rule marker makes the emitter refuse rule_unresolved", async () => {
  await withPackage((docsDir) => {
    const file = path.join(docsDir, "gate-coordinator-fanout-contract.md");
    writeFileSync(file, readFileSync(file, "utf8").replace("<!-- rule: GATE-EXEC-HARNESS-JOIN -->", ""));
  }, async (docsDir) => {
    registerRoleTemplate("gate-coordinator", () => buildSourceTemplate("gate-coordinator", { docsDir }));
    try {
      await withRoot(async (root) => {
        const { code, body } = await emitIn(root);
        assert.equal(code, 1);
        assert.equal(body.ok, false);
        assert.equal(body.refusal, "rule_unresolved");
        assert.match(body.recovery, /GATE-EXEC-HARNESS-JOIN/);
      });
    } finally {
      registerRoleTemplate("gate-coordinator", () => buildSourceTemplate("gate-coordinator"));
    }
  });
});

test("a gate doc that loses a contract pin makes the emitter refuse contract_drift", async () => {
  const [pin] = CONTRACT_PINS[0];
  await withPackage((docsDir) => {
    for (const name of ["gate-coordinator-contract.md", "gate-coordinator-fanout-contract.md", "gate-judge-contract.md", "gate-fixer-contract.md", CONTRACT_FILE]) {
      const file = path.join(docsDir, name);
      writeFileSync(file, readFileSync(file, "utf8").replaceAll(pin, "a changed phrase"));
    }
  }, async (docsDir) => {
    registerRoleTemplate("gate-coordinator", () => buildSourceTemplate("gate-coordinator", { docsDir }));
    try {
      await withRoot(async (root) => {
        const { code, body } = await emitIn(root);
        assert.equal(code, 1);
        assert.equal(body.refusal, "contract_drift");
        assert.ok(body.error.includes(pin));
      });
    } finally {
      registerRoleTemplate("gate-coordinator", () => buildSourceTemplate("gate-coordinator"));
    }
  });
});
