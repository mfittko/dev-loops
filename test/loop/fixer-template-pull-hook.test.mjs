// Fixer template binding at the Bash gate hook (ADR 2482, row E1): the bound template pull records a second
// binding, the lookup form and a modified line record none, and a grant requires the template binding only for an order that pins a template.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "bun:test";
import { loadFixerGrants, parseFixerPullCommand, parseTemplatePullBinding, recordFixerAgentBinding, templateRequirementMet } from "../../.claude/hooks/_fixer-grants.mjs";
import { decideFixerWriteGuard } from "../../.claude/hooks/_hook-decisions.mjs";
import { workOrderDigest, writeExecutionIndex } from "../../scripts/github/_work-order-protocol.mjs";
import { runIdFreeEnv, withTempDir } from "../_helpers.mjs";

const BASH_HOOK = path.resolve(".claude/hooks/pre-tool-use-bash-gate.mjs");
const env = () => ({ ...runIdFreeEnv(), GIT_DIR: undefined, GIT_WORK_TREE: undefined });
const ID = "f1790630175394-a189d082";
const ENTRY = { executionIdentity: ID, workOrderRef: `fixer:o/r#7:${"a".repeat(40)}:${ID}`, workOrderDigest: `sha256:${"b".repeat(64)}` };
const PULL = "dev-loops-run scripts/github/pull-work-order.mjs";
const markerPath = (root, { workOrderRef, workOrderDigest, executionIdentity }, template) =>
  path.join(root, "tmp", "work-order-receipts", "fixer-agents", `${createHash("sha256").update(`${workOrderRef}\n${workOrderDigest}\n${executionIdentity}${template ? "\ntemplate" : ""}`).digest("hex")}.json`);

const bash = (cwd, command, agentId = "agent-a", agentType = "fixer") => {
  const result = spawnSync("node", [BASH_HOOK], { input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd, agent_type: agentType, agent_id: agentId }), encoding: "utf8", env: env() });
  assert.equal(result.status, 0, result.stderr);
  const out = result.stdout.trim() ? JSON.parse(result.stdout).hookSpecificOutput : null;
  return { decision: out?.permissionDecision ?? "allow", reason: out?.permissionDecisionReason ?? "" };
};

async function withRepo(fn) {
  await withTempDir(async (dir) => {
    const root = path.join(await realpath(dir), "repo");
    await mkdir(root);
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root, env: env() });
    await writeExecutionIndex(path.join(root, "tmp"), ENTRY);
    await fn(root);
  }, { prefix: "dev-loops-fixer-template-hook-" });
}

test("the bound template pull from a fixer is allowed and records the template binding beside the context binding", async () => {
  await withRepo(async (root) => {
    assert.equal(bash(root, `${PULL} ${ID}`).decision, "allow");
    assert.equal(existsSync(markerPath(root, ENTRY, true)), false);
    assert.equal(bash(root, `${PULL} --role fixer ${ID}`).decision, "allow");
    const marker = JSON.parse(readFileSync(markerPath(root, ENTRY, true), "utf8"));
    assert.deepEqual({ ...marker, recordedAt: undefined }, { agentId: "agent-a", ...ENTRY, template: true, recordedAt: undefined });
    assert.equal(JSON.parse(readFileSync(markerPath(root, ENTRY, false), "utf8")).template, undefined, "the context binding stays as it was");
  });
});

test("the hook records the context binding for a pull-work-order.mts line", async () => {
  await withRepo(async (root) => {
    assert.equal(bash(root, `${PULL.replace(".mjs", ".mts")} ${ID}`).decision, "allow");
    assert.equal(existsSync(markerPath(root, ENTRY, false)), true);
  });
});

test("the lookup form, a modified bound pull and a mismatched role record no binding", async () => {
  await withRepo(async (root) => {
    assert.equal(bash(root, `${PULL} --role fixer`).decision, "allow");
    for (const command of [`${PULL} --role fixer ${ID}; id`, `cd ${root} && ${PULL} --role fixer ${ID}`, `${PULL} --role review ${ID}`]) {
      const { decision, reason } = bash(root, command);
      assert.equal(decision, "deny", command);
      assert.match(reason, /FIXER_PULL_LINE/);
      assert.ok(reason.includes(`\`${PULL} --role fixer ${ID}\``), reason);
    }
    assert.equal(existsSync(markerPath(root, ENTRY, true)), false);
    assert.equal(existsSync(markerPath(root, ENTRY, false)), false);
  });
});

test("a review agent running the fixer's template pull line records nothing and leaves the fixer's binding intact", async () => {
  await withRepo(async (root) => {
    assert.equal(bash(root, `${PULL} --role fixer ${ID}`, "agent-a").decision, "allow");
    bash(root, `${PULL} --role fixer ${ID}`, "agent-review", "review");
    assert.equal(JSON.parse(readFileSync(markerPath(root, ENTRY, true), "utf8")).agentId, "agent-a");
    assert.equal(parseTemplatePullBinding(`${PULL} --role fixer ${ID}`, [{ root }], "review"), null);
    assert.equal(parseTemplatePullBinding(`${PULL} --role fixer ${ID}`, [{ root }], "fixer").root, root);
  });
});

test("a template pull line whose root is not a known checkout records nothing and writes no file there", async () => {
  await withRepo(async (root) => {
    const outside = path.join(path.dirname(root), "outside");
    await writeExecutionIndex(path.join(outside, "tmp"), ENTRY);
    const line = `dev-loops-run --repo-root ${outside} scripts/github/pull-work-order.mjs --role fixer ${ID}`;
    assert.equal(parseTemplatePullBinding(line, [{ root }], "fixer"), null);
    bash(root, line);
    assert.equal(existsSync(path.join(outside, "tmp", "work-order-receipts")), false);
    assert.equal(existsSync(markerPath(root, ENTRY, true)), false);
    assert.equal(parseTemplatePullBinding(line.replace(outside, root), [{ root }], "fixer").root, root);
  });
});

test("parseFixerPullCommand marks the bound template line, plain or with the root prefix, and ignores the lookup form", async () => {
  await withRepo(async (root) => {
    assert.deepEqual(parseFixerPullCommand(`${PULL} --role fixer ${ID}`, root), { ...ENTRY, template: true });
    assert.equal(parseFixerPullCommand(`${PULL} --role fixer`, root), null);
    assert.deepEqual(parseFixerPullCommand(`dev-loops-run --repo-root ${root} scripts/github/pull-work-order.mjs --role fixer ${ID}`, root), { ...ENTRY, template: true });
    assert.equal(parseFixerPullCommand(`${PULL} --role review ${ID}`, root), null);
  });
});

test("templateRequirementMet needs the template binding and receipt, and refuses an order with no pin, a null pin or a malformed pin", async () => {
  await withRepo(async (root) => {
    const receipt = { ...ENTRY, role: "fixer" };
    const templateFile = path.join(root, "template.md");
    await writeFile(templateFile, "template\n");
    const pin = { role: "fixer", path: templateFile, digest: `sha256:${createHash("sha256").update("template\n").digest("hex")}` };
    const receiptName = "receipt.json";
    const writeTemplateReceipt = (over = {}) => writeFile(path.join(root, "tmp", "work-order-receipts", "templates", receiptName), JSON.stringify({ ...ENTRY, role: "fixer", templateDigest: pin.digest, ...over }));
    await mkdir(path.join(root, "tmp", "work-order-receipts", "templates"), { recursive: true });
    assert.equal(templateRequirementMet(root, receipt, {}, "agent-a", receiptName), false, "no pin fails templateRequirementMet; loadFixerGrants skips the check for a pin-less order");
    assert.equal(templateRequirementMet(root, receipt, { roleTemplate: null }, "agent-a", receiptName), false, "a null pin is no pin");
    for (const malformed of [{ role: "fixer" }, { ...pin, digest: undefined }, { ...pin, role: "review" }, { ...pin, path: "template.md" }, "pin", 7]) {
      assert.equal(templateRequirementMet(root, receipt, { roleTemplate: malformed }, "agent-a", receiptName), false, `a malformed pin ${JSON.stringify(malformed)} is rejected`);
    }
    assert.equal(templateRequirementMet(root, receipt, { roleTemplate: pin }, "agent-a", receiptName), false, "no binding and no receipt");
    recordFixerAgentBinding(root, { agentId: "agent-a", ...ENTRY, template: true });
    assert.equal(templateRequirementMet(root, receipt, { roleTemplate: pin }, "agent-a", receiptName), false, "a binding without a template receipt");
    await writeTemplateReceipt();
    assert.equal(templateRequirementMet(root, receipt, { roleTemplate: pin }, "agent-a", receiptName), true);
    assert.equal(templateRequirementMet(root, receipt, { roleTemplate: pin }, "agent-b", receiptName), false, "another agent");
    assert.equal(templateRequirementMet(root, receipt, { roleTemplate: { ...pin, path: path.join(root, "missing.md") } }, "agent-a", receiptName), false, "a missing stored template");
    assert.equal(templateRequirementMet(root, receipt, { roleTemplate: { role: "fixer", digest: pin.digest } }, "agent-a", receiptName), false, "a pin without a path");
    await writeTemplateReceipt({ templateDigest: `sha256:${"d".repeat(64)}` });
    assert.equal(templateRequirementMet(root, receipt, { roleTemplate: pin }, "agent-a", receiptName), false, "a receipt for another digest");
    await writeTemplateReceipt({ executionIdentity: "f1-deadbeef" });
    assert.equal(templateRequirementMet(root, receipt, { roleTemplate: pin }, "agent-a", receiptName), false, "a receipt of another execution");
    await writeTemplateReceipt({ workOrderDigest: `sha256:${"e".repeat(64)}` });
    assert.equal(templateRequirementMet(root, receipt, { roleTemplate: pin }, "agent-a", receiptName), false, "a receipt of another work-order digest");
    await writeTemplateReceipt({ role: "review" });
    assert.equal(templateRequirementMet(root, receipt, { roleTemplate: pin }, "agent-a", receiptName), false, "a receipt of another role");
  });
});

test("loadFixerGrants grants a pinned order only after the same agent's template pull, through the receipt's name", async () => {
  await withRepo(async (root) => {
    const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: root, env: env(), encoding: "utf8" }).trim();
    git("commit", "-q", "--allow-empty", "-m", "init");
    const templateFile = path.join(root, "template.md");
    await writeFile(templateFile, "template\n");
    const pin = { role: "fixer", path: templateFile, digest: `sha256:${createHash("sha256").update("template\n").digest("hex")}` };
    const order = { role: "fixer", headSha: git("rev-parse", "HEAD"), requiredReads: [], source: "act-list", gate: "draft_gate", mutationAuthority: { branch: "main", allowedPaths: ["a.txt"] }, roleTemplate: pin };
    const entry = { ...ENTRY, workOrderDigest: workOrderDigest(order) };
    const planDir = path.join(root, "tmp", "gate-fixer", "plan");
    await mkdir(path.join(planDir, "work-orders"), { recursive: true });
    const planPath = path.join(planDir, "fixer-emit-plan.json");
    await writeFile(planPath, JSON.stringify({ ...entry, workOrder: order }));
    const text = `# order\n\`\`\`json\n${JSON.stringify(order)}\n\`\`\`\n`;
    await writeFile(path.join(planDir, "work-orders", `${ID}.md`), text);
    const receiptsDir = path.join(root, "tmp", "work-order-receipts");
    await mkdir(path.join(receiptsDir, "templates"), { recursive: true });
    await writeFile(path.join(receiptsDir, "receipt.json"), JSON.stringify({ ...entry, role: "fixer", materializationHash: `sha256:${createHash("sha256").update(text).digest("hex")}`, subject: { planPath } }));
    recordFixerAgentBinding(root, { agentId: "agent-a", ...entry });
    // A malformed retirement record must not hide the missing template pull: the template check runs before isStale.
    const malformed = path.join(root, "tmp", "retired-gate-rounds", order.headSha, "r1");
    await mkdir(malformed, { recursive: true });
    await writeFile(path.join(malformed, "retirement.json"), "not json");
    const dropped = [];
    assert.deepEqual(loadFixerGrants(root, "agent-a", [root], dropped), [], "the context pull alone grants nothing for a pinned order");
    assert.deepEqual(dropped, [{ executionIdentity: ID, reason: "template_pull_missing" }]);
    const deny = decideFixerWriteGuard({ agentType: "fixer", targetPath: path.join(root, "tmp", "gate-fixer", "plan", ID, "fixer-disposition.json"), checkouts: [{ root, branch: "main" }], grants: [], dropped });
    assert.match(deny.reason, /template_pull_missing/, "the deny text names the cause on the outputRef");
    await rm(path.join(root, "tmp", "retired-gate-rounds"), { recursive: true });
    recordFixerAgentBinding(root, { agentId: "agent-a", ...entry, template: true });
    await writeFile(path.join(receiptsDir, "templates", "receipt.json"), JSON.stringify({ ...entry, role: "fixer", templateDigest: pin.digest }));
    const grants = loadFixerGrants(root, "agent-a", [root]);
    assert.deepEqual(grants.map(({ branch, allowedPaths }) => ({ branch, allowedPaths })), [{ branch: "main", allowedPaths: ["a.txt"] }]);
    assert.deepEqual(loadFixerGrants(root, "agent-b", [root]), []);
    await writeFile(templateFile, "changed template\n");
    assert.deepEqual(loadFixerGrants(root, "agent-a", [root]), [], "a changed stored template denies the grant despite the earlier receipt");
  });
});

test("loadFixerGrants grants a pin-less order (older emitter) on the bound context pull alone, keeps the branch binding, and grants a null pin nothing (issue 3978)", async () => {
  await withRepo(async (root) => {
    const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: root, env: env(), encoding: "utf8" }).trim();
    git("commit", "-q", "--allow-empty", "-m", "init");
    const headSha = git("rev-parse", "HEAD");
    const planDir = path.join(root, "tmp", "gate-fixer", "plan");
    const planPath = path.join(planDir, "fixer-emit-plan.json");
    const receiptsDir = path.join(root, "tmp", "work-order-receipts");
    await mkdir(path.join(planDir, "work-orders"), { recursive: true });
    await mkdir(receiptsDir, { recursive: true });
    // Write a context receipt for `order`, the shape of a 1.1.0 emission when `order` has no `roleTemplate` key.
    const pull = async (order) => {
      const entry = { ...ENTRY, workOrderDigest: workOrderDigest(order) };
      const text = `# order\n\`\`\`json\n${JSON.stringify(order)}\n\`\`\`\n`;
      await writeFile(planPath, JSON.stringify({ ...entry, workOrder: order }));
      await writeFile(path.join(planDir, "work-orders", `${ID}.md`), text);
      await writeFile(path.join(receiptsDir, "receipt.json"), JSON.stringify({ ...entry, role: "fixer", materializationHash: `sha256:${createHash("sha256").update(text).digest("hex")}`, subject: { planPath } }));
      recordFixerAgentBinding(root, { agentId: "agent-a", ...entry });
    };
    const order = { role: "fixer", headSha, requiredReads: [], source: "act-list", gate: "draft_gate", mutationAuthority: { branch: "main", allowedPaths: ["."] } };
    await pull(order);
    const dropped = [];
    const grants = loadFixerGrants(root, "agent-a", [root], dropped);
    assert.deepEqual(grants.map(({ branch, allowedPaths }) => ({ branch, allowedPaths })), [{ branch: "main", allowedPaths: ["."] }]);
    assert.deepEqual(dropped, []);
    const other = path.join(path.dirname(root), "other");
    const checkouts = [{ root, branch: "main" }, { root: other, branch: "other" }];
    const decide = (targetPath) => decideFixerWriteGuard({ agentType: "fixer", targetPath, checkouts, grants });
    assert.equal(decide(path.join(root, "src", "a.mjs")).decision, "allow", "a file under allowedPaths on the authority branch");
    assert.match(decide(path.join(other, "src", "a.mjs")).reason, /FIXER_MUTATION_BOUNDARY/, "a checkout of another branch");
    assert.match(decide(path.join(root, "tmp", "x.json")).reason, /FIXER_MUTATION_BOUNDARY/, "the main checkout's tmp/ beyond the outputRef");
    await pull({ ...order, roleTemplate: null });
    const nullDropped = [];
    assert.deepEqual(loadFixerGrants(root, "agent-a", [root], nullDropped), [], "a null pin grants nothing");
    assert.deepEqual(nullDropped, [{ executionIdentity: ID, reason: "template_pull_missing" }]);
  });
});
