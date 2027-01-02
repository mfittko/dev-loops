import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { test } from "bun:test";
import { runCli } from "../../scripts/loop/emit-gate-coordinator-work-order.mts";
import { buildSourceTemplate, registerRoleTemplate } from "../../scripts/github/_role-template.mts";
import { filterTemplateSections } from "../../scripts/github/_work-order-protocol.mts";
import { CONTRACT_FILE, CONTRACT_PINS } from "../../scripts/loop/gate-runbook.mts";
import { checkBaseFreshness } from "../../scripts/loop/pre-write-remote-freshness-guard.mts";
import { addLocalOrigin, ensureTrustConfigCheckout, initGitFixture, labellessGhEnv, runForCode, runGitFixture, useGhBridge } from "../_helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const EMIT = path.join(ROOT, "scripts/loop/emit-gate-coordinator-work-order.mts");
const HEAD = "a".repeat(40);
const ARGS = ["--repo", "o/r-x", "--pr", "7", "--gate", "draft_gate", "--head-sha", HEAD, "--harness", "claude"];
const withRoot = async (fn) => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "emit-gate-coordinator-")));
  try {
    initGitFixture(root, { branch: "issue-1" });
    ensureTrustConfigCheckout(root, EMIT);
    return await fn(root);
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
const emitIn = async (root, args = ARGS, { run = prFake(), ...runtime } = {}) => {
  // The PR reads answer from the case's `gh` stub.
  useGhBridge(run);
  let stdout = "";
  const code = await runForCode(runCli, args, { cwd: root, stdout: { write: (text) => { stdout += text; } }, stderr: { write: () => {} }, ...runtime });
  return { code, body: JSON.parse(stdout.split("\n")[0]) };
};

test("the Pi payload carries the gate-coordinator model from .devloops and none without one (#4169)", async () => {
  await withRoot(async (root) => {
    const piArgs = ARGS.map((arg) => (arg === "claude" ? "pi" : arg));
    assert.equal("model" in (await emitIn(root, piArgs)).body.dispatchPayload, false);
    writeFileSync(path.join(root, ".devloops"), JSON.stringify({ version: 1, models: { roles: { "gate-coordinator": "pi-gate-model" } } }));
    const { code, body } = await emitIn(root, piArgs);
    assert.equal(code, 0, JSON.stringify(body));
    assert.equal(body.dispatchPayload.model, "pi-gate-model");
  });
});

test("an --operator-focus-file becomes one pinned operator-focus read of the emitted context", async () => {
  await withRoot(async (root) => {
    const focus = path.join(root, "focus.json");
    writeFileSync(focus, JSON.stringify({ round: "check the migration first" }));
    const result = spawnSync(process.execPath, [EMIT, ...ARGS, "--operator-focus-file", focus], { cwd: root, encoding: "utf8", env: await labellessGhEnv(root) });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.doesNotMatch(result.stderr, /could not read PR labels/);
    const { requiredReads } = JSON.parse(readFileSync(path.join(root, "tmp/gate-coordinator-work-orders/o-r-x/pr-7", `draft_gate-${HEAD}`, "current.json"), "utf8")).workOrder;
    assert.equal(requiredReads.length, 1);
    const [read] = requiredReads;
    assert.deepEqual({ kind: read.kind, path: read.path, bytes: read.bytes, before: read.before }, { kind: "operator-focus", path: focus, bytes: readFileSync(focus).length, before: "round" });
    assert.equal(read.sha256, createHash("sha256").update(readFileSync(focus)).digest("hex"));
  });
});

test("an --operator-focus-file that is missing or a directory makes the emitter refuse operator_focus_unreadable", async () => {
  await withRoot(async (root) => {
    mkdirSync(path.join(root, "focus-dir"));
    for (const focus of [path.join(root, "no-such-focus.json"), path.join(root, "focus-dir")]) {
      const { code, body } = await emitIn(root, [...ARGS, "--operator-focus-file", focus]);
      assert.equal(code, 1);
      assert.equal(body.refusal, "operator_focus_unreadable");
    }
  });
});

test("an invalid gate or head makes the emitter refuse invalid_gate_round", async () => {
  const swap = (flag, value) => ARGS.map((arg, i) => (ARGS[i - 1] === flag ? value : arg));
  await withRoot(async (root) => {
    for (const args of [swap("--gate", "not_a_gate"), swap("--head-sha", "abc123")]) {
      const { code, body } = await emitIn(root, args);
      assert.equal(code, 1);
      assert.equal(body.refusal, "invalid_gate_round");
    }
  });
});

test("the inline step of both lifecycle gates checks and records each unresolved gate thread", async () => {
  await withRoot(async (root) => {
    for (const gate of ["draft_gate", "pre_approval_gate"]) {
      await emitIn(root, ARGS.map((arg, i) => (ARGS[i - 1] === "--gate" ? gate : arg)), { run: prFake("issue-1") });
      const { workOrder } = JSON.parse(readFileSync(path.join(root, "tmp/gate-coordinator-work-orders/o-r-x/pr-7", `${gate}-${HEAD}`, "current.json"), "utf8"));
      const text = readFileSync(workOrder.roleTemplate.path, "utf8");
      const step = text.slice(text.indexOf("2b. Dispatch mode"), text.indexOf("3. Context (Phase 1"));
      assert.match(step, /capture-review-threads\.mjs --repo "\$R" --pr "\$N" --unresolved --bodies/);
      assert.match(step, /check each gate finding thread at `\$H`/);
      assert.match(step, /"status": "addressed", "evidence": "<one sentence>" \}` to `priorItems` when all its findings are fixed/);
      assert.match(step, /else add the same entry, `evidence` included, with status `not_addressed` and repeat the finding with the same file, summary and severity/);
    }
  });
});

test("the emitted context pins the template keys of its own gate and none of another gate's", async () => {
  await withRoot(async (root) => {
    for (const gate of ["draft_gate", "pre_approval_gate", "review"]) {
      const reads = [];
      const { code, body } = await emitIn(root, ARGS.map((arg, i) => (ARGS[i - 1] === "--gate" ? gate : arg)), { run: prFake("issue-1", { reads }) });
      assert.equal(code, 0);
      const { workOrder } = planOf(root, gate);
      assert.equal(body.ok, true);
      assert.deepEqual(workOrder.roleTemplate.keys, [`gate:${gate}`]);
      assert.equal(reads.includes("labels"), gate === "draft_gate", `${gate}: label read`);
    }
  });
});

// The step as the pull prints it: the pinned template filtered with the keys of the order.
const secondModelSteps = (root) => {
  const { roleTemplate } = planOf(root).workOrder;
  return filterTemplateSections(readFileSync(roleTemplate.path, "utf8"), roleTemplate.keys).split("\n10b. Second model").length - 1;
};

test("a draft_gate order holds step 10b only when the PR has the gate:adversarial label", async () => {
  await withRoot(async (root) => {
    for (const [labels, steps] of [[[{ name: "gate:adversarial" }], 1], [[{ name: "gate:full" }], 0], [[], 0]]) {
      const { code, body } = await emitIn(root, ARGS, { run: prFake("issue-1", { labels }) });
      assert.equal(code, 0, JSON.stringify(body));
      assert.equal(secondModelSteps(root), steps, JSON.stringify(labels));
    }
  });
});

test("a failed label read keeps step 10b and the draft_gate emission succeeds", async () => {
  await withRoot(async (root) => {
    let warnings = "";
    const { code, body } = await emitIn(root, ARGS, { run: async () => ({ code: 1, stdout: "", stderr: "boom" }), stderr: { write: (text) => { warnings += text; } } });
    assert.equal(code, 0, JSON.stringify(body));
    assert.equal(secondModelSteps(root), 1);
    assert.match(warnings, /warning: could not read PR labels to check for gate:adversarial \(.*boom.*\); keeping the second-model step\./s);
  });
});

test("a missing --pr makes the emitter refuse", async () => {
  await withRoot(async (root) => {
    const { code, body } = await emitIn(root, ARGS.filter((arg, i) => arg !== "--pr" && ARGS[i - 1] !== "--pr"));
    assert.equal(code, 1);
    assert.equal(body.ok, false);
    assert.match(body.error, /--pr must be a positive integer/);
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
  await assertPinDrift(CONTRACT_PINS[0][0]);
});

test("a gate doc that loses a pinned phrase the template also holds makes the emitter refuse contract_drift", async () => {
  await assertPinDrift("each later repeat waits 120s");
});

// Answers the two PR reads of the emitter and records the field of each one.
function prFake(baseRefName, { labels = [], reads = [] } = {}) {
  return async (command, args) => {
    const field = args.at(-1);
    assert.deepEqual([command, ...args.slice(0, -1)], ["gh", "pr", "view", "7", "--repo", "o/r-x", "--json"]);
    assert.ok(["baseRefName", "labels"].includes(field), field);
    reads.push(field);
    return { code: 0, stdout: JSON.stringify(field === "labels" ? { labels } : { baseRefName }), stderr: "" };
  };
}
const roundArgs = (gate, head) => ["--repo", "o/r-x", "--pr", "7", "--gate", gate, "--head-sha", head, "--harness", "claude"];
const headOf = (root) => runGitFixture(root, ["rev-parse", "HEAD"]).trim();
// origin/release/1.0 (not the default branch) gets commits that the checked-out head lacks.
const staleHead = (root) => {
  addLocalOrigin(root);
  const head = headOf(root);
  runGitFixture(root, ["switch", "-q", "-c", "newer"]);
  runGitFixture(root, ["commit", "-q", "--allow-empty", "-m", "newer base commit"]);
  runGitFixture(root, ["push", "-q", "origin", "newer:refs/heads/release/1.0"]);
  runGitFixture(root, ["switch", "-q", "issue-1"]);
  return head;
};

test("a pre_approval_gate round at a head behind the PR base is refused with the freshness recovery and writes nothing", async () => {
  await withRoot(async (root) => {
    const head = staleHead(root);
    const { code, body } = await emitIn(root, roundArgs("pre_approval_gate", head), { run: prFake("release/1.0") });
    assert.equal(code, 1);
    assert.equal(body.refusal, "base_stale_integrate_first");
    assert.match(body.error, /origin\/release\/1\.0/u);
    const { recovery } = await checkBaseFreshness({ base: "release/1.0", head, cwd: root, trusted: true });
    assert.equal(body.recovery, recovery);
    assert.equal(existsSync(path.join(root, "tmp")), false);
  });
});

test("a pre_approval_gate round at a head that contains the PR base emits", async () => {
  await withRoot(async (root) => {
    addLocalOrigin(root);
    const head = headOf(root);
    runGitFixture(root, ["push", "-q", "origin", "HEAD:refs/heads/release/1.0"]);
    const { code, body } = await emitIn(root, roundArgs("pre_approval_gate", head), { run: prFake("release/1.0") });
    assert.equal(code, 0, JSON.stringify(body));
  });
});

test("a draft_gate or review round at a stale head emits and reads no PR base", async () => {
  await withRoot(async (root) => {
    const head = staleHead(root);
    for (const gate of ["draft_gate", "review"]) {
      const reads = [];
      const { code, body } = await emitIn(root, roundArgs(gate, head), { run: prFake("release/1.0", { reads }) });
      assert.equal(code, 0, JSON.stringify(body));
      assert.equal(reads.includes("baseRefName"), false, gate);
    }
  });
});

test("a failed base fetch or a head unknown locally does not refuse a pre_approval_gate round", async () => {
  await withRoot(async (root) => {
    addLocalOrigin(root);
    runGitFixture(root, ["push", "-q", "origin", "HEAD:refs/heads/release/1.0"]);
    for (const [head, base] of [[headOf(root), "no-such-branch"], [HEAD, "release/1.0"]]) {
      const { code, body } = await emitIn(root, roundArgs("pre_approval_gate", head), { run: prFake(base) });
      assert.equal(code, 0, JSON.stringify(body));
    }
  });
});

test("a failed or empty read of the PR base refuses a pre_approval_gate round with a recovery", async () => {
  await withRoot(async (root) => {
    const args = roundArgs("pre_approval_gate", headOf(root));
    const failed = await emitIn(root, args, { run: async () => ({ code: 1, stdout: "", stderr: "boom" }) });
    assert.equal(failed.code, 1);
    assert.match(failed.body.error, /boom/u);
    assert.match(failed.body.recovery, /rerun the emitter/u);
    const empty = await emitIn(root, args, { run: prFake("") });
    assert.equal(empty.code, 1);
    assert.equal(empty.body.refusal, "base_unresolved");
    assert.match(empty.body.recovery, /rerun the emitter/u);
  });
});

async function assertPinDrift(pin) {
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
}

const planOf = (root, gate = "draft_gate") => JSON.parse(readFileSync(path.join(root, "tmp/gate-coordinator-work-orders/o-r-x/pr-7", `${gate}-${HEAD}`, "current.json"), "utf8"));
const REVIEW_ARGS = ["--repo", "o/r-x", "--pr", "7", "--gate", "review", "--head-sha", HEAD, "--harness", "claude"];

test("--angles with --gate review stores the deduplicated angle names in the context", async () => {
  await withRoot(async (root) => {
    const { code } = await emitIn(root, [...REVIEW_ARGS, "--angles", '["security"," correctness","security"]']);
    assert.equal(code, 0);
    assert.deepEqual(planOf(root, "review").workOrder.angles, ["security", "correctness"]);
  });
});

test("an emission without --angles stores no angles key", async () => {
  await withRoot(async (root) => {
    assert.equal((await emitIn(root, REVIEW_ARGS)).code, 0);
    assert.equal("angles" in planOf(root, "review").workOrder, false);
  });
});

test("--angles on a gate other than review makes the emitter refuse angles_invalid", async () => {
  await withRoot(async (root) => {
    const { code, body } = await emitIn(root, [...ARGS, "--angles", '["security"]']);
    assert.equal(code, 1);
    assert.equal(body.refusal, "angles_invalid");
  });
});

test("a malformed --angles value makes the emitter refuse angles_invalid", async () => {
  await withRoot(async (root) => {
    for (const angles of ["not json", '{"a":1}', "[]", "[1]", '[" "]']) {
      const { code, body } = await emitIn(root, [...REVIEW_ARGS, "--angles", angles]);
      assert.equal(code, 1, angles);
      assert.equal(body.refusal, "angles_invalid", angles);
    }
  });
});

test("the context pull passes for an unchanged operator focus file and refuses once the file changes", async () => {
  await withRoot(async (root) => {
    const PULL = path.join(ROOT, "scripts/github/pull-work-order.mts");
    const pull = (id) => { ensureTrustConfigCheckout(root, PULL); return spawnSync(process.execPath, [PULL, id], { cwd: root, encoding: "utf8" }); };
    const focus = path.join(root, "focus.json");
    writeFileSync(focus, JSON.stringify({ round: "check the migration first" }));
    const emitted = spawnSync(process.execPath, [EMIT, ...ARGS, "--operator-focus-file", focus], { cwd: root, encoding: "utf8", env: await labellessGhEnv(root) });
    assert.equal(emitted.status, 0, emitted.stderr || emitted.stdout);
    assert.doesNotMatch(emitted.stderr, /could not read PR labels/);
    const { executionIdentity } = JSON.parse(emitted.stdout);
    assert.equal(pull(executionIdentity).status, 0);
    writeFileSync(focus, JSON.stringify({ round: "a changed focus" }));
    const changed = pull(executionIdentity);
    assert.equal(changed.status, 1);
    assert.equal(JSON.parse(changed.stdout.split("\n")[0]).refusal, "local_materialization_integrity_failure");
    assert.equal(changed.stdout.includes("Gate-coordinator execution context"), false);
  });
});
