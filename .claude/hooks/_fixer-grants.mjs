/**
 * Fixer grant loading for the Write/Edit guard, plus the pull binding the Bash gate records (ADR 0107).
 *
 * Edge I/O only: list the repo's checkouts and the CURRENT fixer grants. The pure
 * decider (decideFixerWriteGuard in `./_hook-decisions.mjs`) owns the decision.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

import { findRetirementAfter } from "./_gate-round-retirement.mjs";
import { DEV_LOOP_AGENT_TYPE, FIXER_AGENT_TYPE, WORKER_CONTEXT_ROLES, normalizeAgentType, parseRoleTemplatePullLine, parseRootContextPullLine, parseSanctionedPullLine, workerContextRole } from "./_hook-decisions.mjs";
import { realpathNearestExisting } from "./_worktree-guard.mjs";
import { EXECUTION_IDENTITY_RE, IDENTITY_ROLES, executionIndexPath, workOrderDigest } from "./_work-order-digest.mjs";

/**
 * Env for every git call in this module: an inherited GIT_DIR/GIT_WORK_TREE/GIT_COMMON_DIR/GIT_INDEX_FILE overrides `-C`, so a pointer at
 * another repo would list that repo's checkouts and fail the fixer boundary open. The hook bundle cannot import
 * scripts/, so this strips the four override variables itself. It is a superset of gitEnvNoDirOverrides in
 * scripts/loop/_repo-root-resolver.mjs, which clears only GIT_DIR and GIT_WORK_TREE.
 */
export const gitEnv = () => ({ ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_COMMON_DIR: undefined, GIT_INDEX_FILE: undefined });

/** Nearest existing directory at or above `p` (absolute). */
export function nearestExistingDir(p) {
  let dir = path.resolve(p);
  while (!statSync(dir, { throwIfNoEntry: false })?.isDirectory() && path.dirname(dir) !== dir) dir = path.dirname(dir);
  return dir;
}

/** `git worktree list` from `dir` as `[{ root, branch }]` (realpath roots, main first); [] outside git. */
export function listCheckouts(dir) {
  try {
    const porcelain = execFileSync("git", ["-C", dir, "worktree", "list", "--porcelain"], { encoding: "utf8", env: gitEnv(), stdio: ["ignore", "pipe", "ignore"] });
    return porcelain.split(/\n\s*\n/u).map((block) => {
      const lines = block.split("\n");
      const field = (key) => lines.find((l) => l.startsWith(`${key} `))?.slice(key.length + 1);
      const root = field("worktree");
      return root ? { root: realpathNearestExisting(root), branch: field("branch")?.replace(/^refs\/heads\//u, "") ?? null } : null;
    }).filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * The `workOrderRef` the execution index of any checkout of `dir`'s repository holds for `executionIdentity`
 * (ADR 0267), or null for an unknown identity. Mirrors the pull's resolveExecutionIndex: null as well for an
 * identity failing EXECUTION_IDENTITY_RE and for any unreadable, malformed or conflicting entry.
 * A `pointerRoot` replaces the checkout list with that one root (the launcher root of a dispatch pointer).
 */
export function resolveIndexedWorkOrderRef(executionIdentity, dir, pointerRoot = null) {
  if (!EXECUTION_IDENTITY_RE.test(String(executionIdentity))) return null;
  let found = null;
  for (const { root } of pointerRoot ? [{ root: pointerRoot }] : listCheckouts(dir)) {
    let text;
    try {
      text = readFileSync(executionIndexPath(path.join(root, "tmp"), executionIdentity), "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      return null;
    }
    let entry = null;
    try { entry = JSON.parse(text); } catch { /* refused below */ }
    if (entry?.executionIdentity !== executionIdentity || typeof entry.workOrderRef !== "string" || typeof entry.workOrderDigest !== "string") return null;
    if (found && (found.workOrderRef !== entry.workOrderRef || found.workOrderDigest !== entry.workOrderDigest)) return null;
    found ??= entry;
  }
  return found?.workOrderRef ?? null;
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
// A fixer execution: the shared identity pattern with an `f` prefix and no `-u<n>` unit suffix.
export const isFixerExecution = (id) => typeof id === "string" && id[0] === "f" && !id.includes("-u") && EXECUTION_IDENTITY_RE.test(id);

// Grant-to-agent binding. Verified by a headless PreToolUse stdin probe: a subagent's hook input
// carries `agent_id` (e.g. "abea5f653d974dbf2"), identical across all tool calls of that subagent;
// the main agent's input carries no `agent_id`. The fixer's write guard denies Write/Edit under the
// main checkout's tmp/, but the hooks do not stop a Bash write (a redirect, cp, an
// interpreter) to a marker: ADR 0107 records that ceiling, closed by process-owned worker I/O (#2343).
// Keyed by ref, digest AND execution, so a pull line with a wrong digest or execution never
// overwrites the pulling fixer's marker.
// The template binding (ADR 2482) is a second marker, keyed with a `template` suffix so it never replaces the context pull's marker.
const bindingPath = (mainRoot, workOrderRef, workOrderDigest, executionIdentity, template = false) =>
  path.join(mainRoot, "tmp", "work-order-receipts", "fixer-agents", `${sha256(`${workOrderRef}\n${workOrderDigest}\n${executionIdentity}${template ? "\ntemplate" : ""}`)}.json`);

/**
 * `{ workOrderRef, workOrderDigest, executionIdentity }` of an exact sanctioned fixer pull line, plus `template: true`
 * for the bound template pull `--role fixer <executionIdentity>` (ADR 2482), each plain or with the `--repo-root` prefix. The
 * short line (ADR 0115) resolves them through the execution index under `<mainRoot>/tmp`, the main checkout of the repository the hook listed. Null for any
 * other command (the lookup form records nothing), an `r`/`j` identity, a missing or unreadable entry, an entry for another execution or a
 * non-`fixer:` ref.
 */
export function parseFixerPullCommand(command, mainRoot) {
  const template = parseRoleTemplatePullLine(command);
  const context = template ? null : parseRootContextPullLine(command) ?? parseSanctionedPullLine(command);
  const executionIdentity = (template ?? context)?.executionIdentity;
  if (!isFixerExecution(executionIdentity)) return null;
  // A named root binds only when it is the main checkout that holds the entry, as indexedPullBinding requires of the worker roots.
  const named = (template ?? context).root;
  if (named && realpathNearestExisting(named) !== mainRoot) return null;
  const binding = indexedBinding(mainRoot, executionIdentity, "fixer");
  return binding && template ? { ...binding, template: true } : binding;
}

// The ref, digest and identity of the index entry of `executionIdentity` under `<mainRoot>/tmp`, when its ref names `role`; else null.
function indexedBinding(mainRoot, executionIdentity, role) {
  try {
    const entry = JSON.parse(readFileSync(executionIndexPath(path.join(mainRoot, "tmp"), executionIdentity), "utf8"));
    const valid = entry.executionIdentity === executionIdentity && String(entry.workOrderRef).startsWith(`${role}:`) && typeof entry.workOrderDigest === "string";
    return valid ? { workOrderRef: entry.workOrderRef, workOrderDigest: entry.workOrderDigest, executionIdentity } : null;
  } catch {
    return null;
  }
}

/**
 * The template binding (ADR 2482, row A5) of an exact bound template pull line `--role <role> <executionIdentity>` of ANY
 * registered role, plain or with the root prefix, so the pulling agent of a review, judge or coordinator template pull is recorded as the
 * fixer's is. The calling `agentType` must be the pulled role's agent (the coordinator role is the `dev-loop` agent). `root` comes only from
 * the known `checkouts`: the first one whose `tmp/` holds the index entry, limited to the pull's own root when it names one. Null for any other command.
 */
export function parseTemplatePullBinding(command, checkouts, agentType) {
  const pull = parseRoleTemplatePullLine(command);
  if (!pull?.executionIdentity) return null;
  const agentRole = WORKER_CONTEXT_ROLES.includes(pull.role) ? workerContextRole(agentType) : normalizeAgentType(agentType);
  if (agentRole !== (pull.role === "coordinator" ? DEV_LOOP_AGENT_TYPE : pull.role)) return null;
  return indexedPullBinding(pull, checkouts, true);
}

/** Match either exact context pull form of the worker's own role. */
export function parseWorkerContextPull(command, agentType) {
  const role = workerContextRole(agentType);
  if (!role) return null;
  const context = parseRootContextPullLine(command) ?? parseSanctionedPullLine(command);
  return context && IDENTITY_ROLES[context.executionIdentity[0]] === role ? { root: null, ...context, role } : null;
}

export function indexedPullBinding(pull, checkouts, template = false) {
  const named = pull.root === null ? null : realpathNearestExisting(pull.root);
  for (const { root } of checkouts) {
    const binding = (named === null || root === named) && indexedBinding(root, pull.executionIdentity, pull.role);
    if (binding) return { ...binding, template, root };
  }
  return null;
}

/**
 * Record that `agentId` pulls `workOrderRef`. Keyed by the ref, digest and execution hash, so a replacement
 * fixer re-pulling the same unit takes the binding over. The marker is written before the pull runs,
 * so it also carries the index entry's digest: boundTo honors it only when that digest equals the
 * receipt's, and a pull that the digest check refuses never takes over or revokes a receipt's grant.
 * A non-string or empty agentId records nothing.
 */
export function recordFixerAgentBinding(mainRoot, { agentId, workOrderRef, workOrderDigest, executionIdentity, template = false }) {
  if (typeof agentId !== "string" || !agentId) return;
  const file = bindingPath(mainRoot, workOrderRef, workOrderDigest, executionIdentity, template);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ agentId, workOrderRef, workOrderDigest, executionIdentity, ...(template ? { template } : {}), recordedAt: new Date().toISOString() })}\n`);
}

const boundTo = (mainRoot, receipt, agentId, template = false) => {
  try {
    const marker = JSON.parse(readFileSync(bindingPath(mainRoot, receipt.workOrderRef, receipt.workOrderDigest, receipt.executionIdentity, template), "utf8"));
    return marker.agentId === agentId && marker.workOrderRef === receipt.workOrderRef
      && marker.workOrderDigest === receipt.workOrderDigest && marker.executionIdentity === receipt.executionIdentity;
  } catch {
    return false;
  }
};

// An order that pins a template grants only after the same agent's template pull (ADR 2482:48): the template binding names the agent
// and the template receipt the pull wrote names the pinned digest. This function returns false for a null pin; `loadFixerGrants` skips it for an order with no pin field.
// A pin that is not `{ role: "fixer", path: <absolute>, digest: <string> }` is malformed and grants nothing (A7, S1).
// The template receipt has the context receipt's file name under `templates/`.
export const templateRequirementMet = (mainRoot, receipt, order, agentId, receiptName, expectedRole = FIXER_AGENT_TYPE) => {
  if (order.roleTemplate == null) return false;
  try {
    // Re-hash the stored template on every call, as the context materialization is: a refused re-pull cannot ride an older receipt.
    const { role, path: templatePath, digest } = order.roleTemplate;
    if (role !== expectedRole || typeof digest !== "string" || typeof templatePath !== "string" || !path.isAbsolute(templatePath) || `sha256:${sha256(readFileSync(templatePath))}` !== digest) return false;
    const templateReceipt = JSON.parse(readFileSync(path.join(mainRoot, "tmp", "work-order-receipts", "templates", receiptName), "utf8"));
    return boundTo(mainRoot, receipt, agentId, true) && templateReceipt.executionIdentity === receipt.executionIdentity && templateReceipt.workOrderDigest === receipt.workOrderDigest && templateReceipt.role === expectedRole && templateReceipt.templateDigest === order.roleTemplate.digest;
  } catch {
    return false;
  }
};

// The pull's staleness predicate (locateFixerUnit), re-checked on every hook call: a required read
// changed or vanished, the gate round was retired after emission (the pull's own retirement
// predicate over every checkout's tmp/, as the pull scans), or the authority branch no longer
// contains the work order head. Returns the reason, or null when current. A stale unit keeps only its outputRef (ADR 3961).
// When no required read changed, a malformed retirement record throws, and the caller grants nothing.
function isStale(mainRoot, checkoutRoots, order, executionIdentity) {
  const bytesByRead = new Map();
  for (const read of order.requiredReads ?? []) {
    let bytes = null;
    try { bytes = readFileSync(read.path); } catch { /* vanished */ }
    bytesByRead.set(read, bytes);
    if (bytes === null || sha256(bytes) !== read.sha256) return `required_read_changed (read kind ${read.kind})`;
  }
  if (order.source === "act-list") {
    const emittedAtMs = Number(executionIdentity.slice(1, executionIdentity.indexOf("-")));
    if (checkoutRoots.some((root) => findRetirementAfter(path.join(root, "tmp"), order.gate, order.headSha, emittedAtMs) !== null)) return "round_retired";
  }
  try {
    execFileSync("git", ["-C", mainRoot, "merge-base", "--is-ancestor", order.headSha, `refs/heads/${order.mutationAuthority.branch}`], { env: gitEnv(), stdio: "ignore" });
    return null;
  } catch {
    return "branch_lost_head";
  }
}

// The entry of an agent that no receipt binds.
const NOT_BOUND = Object.freeze({ executionIdentity: null, reason: "not_bound (no exact pull line was run by this agent, or a replacement pull of the same unit took the binding over)" });

/**
 * Current fixer grants `[{ branch, allowedPaths, outputRef }]` of the main checkout `mainRoot`:
 * a receipt with role "fixer" whose plan lives under `<mainRoot>/tmp/gate-fixer/`, still names
 * the same ref, digest and execution, still reproduces that digest, whose materialized work order
 * still matches the receipt's materializationHash and whose binding marker names `agentId` (the pulling fixer).
 * A receipt that is stale by the pull's own predicate yields an outputRef-only grant (`allowedPaths: []`, ADR 3961). The outputRef is
 * derived from the plan location and execution, never read from the plan's unbound outputRefs
 * field. Any other receipt grants nothing; a missing agentId grants nothing. `checkoutRoots` are
 * every listed checkout root; the retirement check scans each root's tmp/, as the pull does.
 */
export function loadFixerGrants(mainRoot, agentId, checkoutRoots, dropped = []) {
  if (typeof agentId !== "string" || !agentId) return [];
  const receiptsDir = path.join(mainRoot, "tmp", "work-order-receipts");
  let planRoot;
  let names = [];
  try {
    planRoot = realpathSync(path.join(mainRoot, "tmp", "gate-fixer"));
    names = readdirSync(receiptsDir).filter((name) => name.endsWith(".json")).sort();
  } catch { /* no plans or receipts: no grant */ }
  const grants = [];
  let anyBound = false;
  // ponytail: parses every receipt (and runs one git call per fixer receipt) per fixer call; key receipts by role if the directory grows large.
  for (const name of names) {
    let executionIdentity = null;
    const drop = (reason) => dropped.push({ executionIdentity, reason });
    try {
      const receipt = JSON.parse(readFileSync(path.join(receiptsDir, name), "utf8"));
      if (receipt?.role !== "fixer" || !boundTo(mainRoot, receipt, agentId)) continue;
      anyBound = true;
      executionIdentity = receipt.executionIdentity;
      const planPath = realpathSync(receipt.subject.planPath);
      // Only the canonical plan, as locateFixerUnit reads: a keyed plan is never overwritten, so its supersession is undetectable here.
      if (!planPath.startsWith(`${planRoot}/`) || path.basename(planPath) !== "fixer-emit-plan.json") { drop("plan_not_canonical"); continue; }
      const plan = JSON.parse(readFileSync(planPath, "utf8"));
      if (plan.workOrderRef !== receipt.workOrderRef || plan.workOrderDigest !== receipt.workOrderDigest || plan.executionIdentity !== receipt.executionIdentity) { drop("plan_superseded"); continue; }
      // An in-place edited plan no longer reproduces its digest and grants nothing.
      if (!isFixerExecution(plan.executionIdentity) || workOrderDigest(plan.workOrder) !== plan.workOrderDigest) { drop("plan_digest_mismatch"); continue; }
      // The pull's integrity check, re-run on every call: the materialized work order at its derived path
      // still hashes to the receipt's materializationHash, and its embedded order (never the mutable plan's)
      // is the authority. A missing or changed materialization grants nothing, so a refused re-pull whose
      // binding marker was already written cannot ride an older receipt.
      let order = null;
      let text = null;
      try {
        text = readFileSync(path.join(path.dirname(planPath), "work-orders", `${plan.executionIdentity}.md`), "utf8");
      } catch (error) {
        if (error?.code !== "ENOENT") throw error; // unreadable: receipt_unreadable; a missing file is materialization_changed
      }
      // A work order that hashes to the receipt but does not parse throws: receipt_unreadable.
      if (text !== null && `sha256:${sha256(text)}` === receipt.materializationHash) order = JSON.parse(text.slice(text.lastIndexOf("\n```json\n") + "\n```json\n".length, text.lastIndexOf("\n```")));
      if (!order || workOrderDigest(order) !== receipt.workOrderDigest) { drop("materialization_changed"); continue; }
      // ADR 2482: the template binding and receipt apply only to an order that pins a template (`!== undefined`); a pin-less order (older emitter) grants on the bound context pull alone, a null or malformed pin grants nothing.
      if (order.roleTemplate !== undefined && !templateRequirementMet(mainRoot, receipt, order, agentId, name)) { drop("template_pull_missing"); continue; }
      const staleReason = isStale(mainRoot, checkoutRoots, order, plan.executionIdentity);
      const { branch, allowedPaths } = order.mutationAuthority;
      const outputRef = realpathNearestExisting(path.join(path.dirname(planPath), plan.executionIdentity, "fixer-disposition.json"));
      // A stale pull keeps only its outputRef (ADR 3961): no repository path.
      if (staleReason) drop(`${staleReason}; only the outputRef stays writable`);
      grants.push({ branch, allowedPaths: staleReason ? [] : allowedPaths, outputRef });
    } catch { if (executionIdentity !== null) drop("receipt_unreadable"); }
  }
  // A replacement pull overwrites the binding marker in place, so the earlier agent leaves no trace.
  if (!anyBound) dropped.push(NOT_BOUND);
  return grants;
}

/**
 * Checkouts listed from every dir in `dirs` (merged, de-duplicated, the first repo's main first),
 * the current grants of `role` in that main checkout bound to `agentId`, and `dropped`
 * (`[{ executionIdentity, reason }]`: why a receipt bound to `agentId` granted less than a full grant, or,
 * with a null `executionIdentity`, the `not_bound` entry recorded when no receipt binds `agentId`).
 */
function loadWorkerGrants(mainRoot, agentId, role, dropped) {
  if (typeof agentId !== "string" || !agentId) return [];
  const receiptDir = path.join(mainRoot, "tmp", "work-order-receipts");
  let names = [];
  try { names = readdirSync(receiptDir).filter((name) => name.endsWith(".json")).sort(); } catch { /* no receipts: no grant */ }
  const grants = [];
  let anyBound = false;
  const trustedRead = (file) => {
    if (realpathSync(file) !== file) throw new Error("symlinked worker material");
    return readFileSync(file);
  };
  const unitRe = new RegExp(`^(${WORKER_CONTEXT_ROLES.join("|")}):([0-9a-f]{64})$`);
  for (const name of names) {
    let boundIdentity = null;
    const drop = (reason) => dropped.push({ executionIdentity: boundIdentity, reason });
    try {
      const receipt = JSON.parse(trustedRead(path.join(receiptDir, name)));
      const { workOrderRef, workOrderDigest: digest, executionIdentity } = receipt;
      const unit = unitRe.exec(workOrderRef);
      if (receipt.role !== role || unit?.[1] !== role || !EXECUTION_IDENTITY_RE.test(executionIdentity)
          || IDENTITY_ROLES[executionIdentity[0]] !== role || name !== `sha256:${sha256(`${workOrderRef}\n${executionIdentity}`)}.json`
          || !boundTo(mainRoot, receipt, agentId)) continue;
      anyBound = true;
      boundIdentity = executionIdentity;
      const dir = path.join(mainRoot, "tmp", "worker-work-orders", `${role}-${unit[2]}`);
      // The latest emitted plan wins, including after a worker has already pulled.
      const plan = JSON.parse(trustedRead(path.join(dir, "current.json")));
      const { workOrder: order } = plan;
      if (plan.executionIdentity !== executionIdentity || plan.workOrderRef !== workOrderRef || plan.workOrderDigest !== digest) { drop("plan_superseded"); continue; }
      if (workOrderDigest(order) !== digest || typeof order?.target?.branch !== "string" || order.role !== role || order.operation !== "implement") { drop("plan_digest_mismatch"); continue; }
      const executionDir = path.join(dir, executionIdentity);
      if (`sha256:${sha256(trustedRead(path.join(executionDir, "context.md")))}` !== receipt.materializationHash) { drop("materialization_changed"); continue; }
      if (`sha256:${sha256(trustedRead(path.join(executionDir, "spec.md")))}` !== order.specDigest) { drop("required_read_changed (read kind spec)"); continue; }
      if (receipt.templateDigest !== order.roleTemplate?.digest || !templateRequirementMet(mainRoot, receipt, order, agentId, name, role)) { drop("template_pull_missing"); continue; }
      grants.push({ branch: order.target.branch });
    } catch { if (boundIdentity !== null) drop("receipt_unreadable"); }
  }
  if (!anyBound) dropped.push(NOT_BOUND);
  return grants;
}

export function loadFixerContext(dirs, agentId, role = FIXER_AGENT_TYPE) {
  const checkouts = [];
  for (const dir of dirs) {
    for (const checkout of listCheckouts(dir)) if (!checkouts.some((c) => c.root === checkout.root)) checkouts.push(checkout);
  }
  const dropped = [];
  const mainRoot = checkouts[0]?.root;
  const grants = !mainRoot ? [] : role === FIXER_AGENT_TYPE
    ? loadFixerGrants(mainRoot, agentId, checkouts.map((c) => c.root), dropped)
    : loadWorkerGrants(mainRoot, agentId, role, dropped);
  return { checkouts, grants, dropped };
}
