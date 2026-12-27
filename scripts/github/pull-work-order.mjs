#!/usr/bin/env node
/**
 * Sanctioned read-only work-order pull (ADR 0106). A
 * worker receives only a compact envelope that tells it to run this CLI with
 * its executionIdentity alone (ADR 0115), to fetch and verify its own immutable work order. The only
 * writes are the pull receipt and, for the bound template pull, the template receipt (ADR 2482).
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { loadDevLoopConfigStrict } from "@dev-loops/core/config";
import { findRetirementAfter } from "@dev-loops/core/loop/gate-round-retirement";
import { formatCliError, isDirectCliRun, readJsonIfExists as readJson } from "../_core-helpers.mjs";
import { IDENTITY_ROLES } from "@dev-loops/core/loop/work-order-digest";
import { EXECUTION_IDENTITY_RE, WORK_ORDER_ROLES, WorkOrderRefusal, executionIndexPath, materializationHash, pullWorkOrder, registerWorkOrderRole, workOrderDigest } from "./_work-order-protocol.mjs";
import { roleTemplateBuilder } from "./_role-template.mjs";
import { buildGateEmitPlanPath } from "./write-gate-context.mjs";
import { fixerPlanPath } from "../loop/emit-fixer-work-order.mjs"; // also registers the fixer role adapter
import { TOOLCHAIN_ROOT, isOtherDevLoopsCheckout, listWorktreeEntries, resolveGateArtifactTmpRoot, resolveLedgerCheckouts, resolveMainWorktreeRoot } from "../loop/_repo-root-resolver.mjs";
import "../loop/emit-judge-work-order.mjs"; // registers the judge role adapter
import "../loop/emit-coordinator-work-order.mjs"; // registers the coordinator role adapter
import "../loop/emit-worker-work-order.mjs"; // registers implementation and refinement worker adapters
import "../loop/emit-gate-coordinator-work-order.mjs"; // registers the gate-coordinator role adapter

const USAGE = `Usage: pull-work-order.mjs <executionIdentity> [--tmp-root <path>]
       pull-work-order.mjs --role <role> <executionIdentity> [--tmp-root <path>]
       pull-work-order.mjs --role <role>
The executionIdentity resolves to its workOrderRef and workOrderDigest
through the emitter's tmp/work-order-executions/ index (ADR 0115). The 3-flag form
(--ref, --digest, --execution) is refused with exit 2. The pull verifies
the compact reference against the role's canonical emitted unit, print
the exact emitted work order, and write a pull receipt under the MAIN checkout's
tmp/work-order-receipts/. A re-pull of the same execution keeps the first receipt. The ref's "<role>:" prefix selects the role adapter; the
work order's header "role" must match it. --tmp-root pins where emitted work orders
are searched (default: tmp/ of every checkout of this repo, current checkout first).
--role <role> <executionIdentity> (ADR 2482) is the bound template pull: <role> is the role of the identity's
prefix. When the verified context pins a role template, the pull prints the stored template bytes after
the materializationHash check and writes a template receipt under tmp/work-order-receipts/templates/.
--role <role> alone prints the current template of <role>, built from this checkout and its resolved config, with its digest and a toolchainRoot: line (the root the template's <toolchainRoot> contract paths resolve against), and writes no receipt. For reviewer and implementation templates it includes the full configured angle prompts.
Refusals (stdout JSON, exit 1; a refusal that names a recovery carries it in "recovery"): dispatch_reference_mismatch (retryable: a caller that
passed --tmp-root re-runs with no --tmp-root, otherwise re-dispatch the SAME unit
with its canonical reference), dispatch_identity_mismatch,
stale_dispatch, unknown_role, invalid_work_order, semantic_identity_mismatch,
local_materialization_integrity_failure, role_template_missing (the role has no template source yet),
role_template_not_pinned (the context pins no template). The lookup form also relays the template builder's
refusals contract_missing, rule_unresolved, contract_drift and role_template_markers_invalid.
The lookup form takes no --tmp-root (exit 2).
Exit codes: 0 pulled, 1 refused (an unknown --role is a usage error with exit 1 that lists the registered roles), 2 usage/IO error.`;

// Gate reviewer adapter. ref = review:<owner/repo>#<pr>:<gate>:<headSha>:<scope>;
// executionIdentity = r<emit ms>-<hex>-u<n> (see emit-fanout-dispatch.mjs).
const REVIEW_REF_RE = /^review:([^/\s#]+\/[^/\s#]+)#(\d+):([a-z_]+):([0-9a-f]{40}|[0-9a-f]{64}):([A-Za-z0-9-]+)$/;
const EXECUTION_ROUND_RE = /^(r(\d+)-[0-9a-f]+)-u/;

// The retirement predicate, shared with the fixer hooks (their vendored copy).
export { findRetirementAfter };

// Digests are equal across checkouts, so the search prefers a digest match whose
// plan round is this execution's (not stale), then any digest match, then the first unit.
async function locateReviewUnit({ ref, digest, execution, tmpRoots }) {
  const match = REVIEW_REF_RE.exec(ref);
  if (!match) return null;
  const [, repo, pr, gate, headSha] = match;
  // A typed gate/pr/repo the path builder rejects is a retryable typo, never an IO error.
  try { buildGateEmitPlanPath({ repo, pr, gate, headSha, tmpRoot: "tmp" }); } catch { return null; }
  const [, executionRound, emittedAtMs] = EXECUTION_ROUND_RE.exec(execution) ?? [];
  const rank = (unit) => (unit.workOrderDigest === digest) * 2 + !unit.stale;
  let best = null;
  for (const tmpRoot of tmpRoots) {
    const plan = await readJson(buildGateEmitPlanPath({ repo, pr, gate, headSha, tmpRoot }));
    const unit = plan?.units?.find((candidate) => candidate.workOrderRef === ref);
    if (!unit) continue;
    const retired = executionRound ? await (findRetirementAfter(tmpRoot, gate, headSha, Number(emittedAtMs)) ?? findRetirementAfter(tmpRoot, gate, headSha, Number(emittedAtMs), unit.scope)) : null;
    // A parsed round other than the plan's was superseded by a re-emission.
    const superseded = executionRound && executionRound !== plan.roundId
      && `execution ${execution} belongs to ${gate} round ${executionRound} at ${headSha}, superseded by round ${plan.roundId}`;
    const located = {
      ...unit,
      materializationPath: unit.promptPath,
      subject: { repo, pr: Number(pr), gate, headSha, roundId: plan.roundId, scope: unit.scope },
      stale: superseded || (retired && `execution ${execution} belongs to a ${gate} round at ${headSha} retired as ${retired}`),
    };
    if (!best || rank(located) > rank(best)) best = located;
  }
  return best;
}

registerWorkOrderRole("review", {
  locate: locateReviewUnit,
  validate: (order) => (
    !Array.isArray(order.assignedAngles) || order.assignedAngles.length === 0 ? "reviewer work order names no assignedAngles"
      : !Array.isArray(order.requiredReads) ? "reviewer work order carries no requiredReads"
        : null
  ),
});

// ADR 0117: on a self-hosting PR the emitter wrote the execution index entry in the PR worktree. That
// checkout is the review root, so its own pull script serves the pull. The marker stops a second hop.
// The pull never delegates back to the main checkout. A main-anchored fixer entry names no review root, so
// it delegates by the digest-pinned order's mutationAuthority.branch instead (ADR 0124).
const PULL_DELEGATED_ENV = "DEV_LOOPS_PULL_DELEGATED";
const PULL_SCRIPT = "scripts/github/pull-work-order.mjs";
/** The pull script of `checkout`: the `.mts` one only when the `.mjs` one is absent. */
const pullScriptOf = (checkout) => {
  const mjs = path.join(checkout, PULL_SCRIPT);
  const mts = mjs.replace(/\.mjs$/, ".mts");
  return !existsSync(mjs) && existsSync(mts) ? mts : mjs;
};

/** The linked worktree that checks out the fixer order's mutationAuthority.branch, or null. */
function fixerAuthorityWorktree(tmpRoot, execution, mainRoot) {
  try {
    // Only the toolchain's own main checkout owns a worktree list this lookup may search.
    if (realpathSync(path.dirname(tmpRoot)) !== realpathSync(mainRoot)) return null;
    const { workOrderRef, workOrderDigest: indexedDigest } = JSON.parse(readFileSync(executionIndexPath(tmpRoot, execution), "utf8"));
    const canonical = fixerPlanPath(workOrderRef, tmpRoot);
    if (!canonical) return null;
    const plan = JSON.parse(readFileSync(canonical, "utf8"));
    // The ref carries no digest: authenticate the plan's order against the indexed digest before trusting its branch.
    if (plan.workOrderRef !== workOrderRef || workOrderDigest(plan.workOrder) !== indexedDigest) return null;
    const branch = plan.workOrder?.mutationAuthority?.branch;
    if (typeof branch !== "string" || !branch) return null;
    return listWorktreeEntries(mainRoot).slice(1).find((entry) => entry.branch === `refs/heads/${branch}`)?.path ?? null;
  } catch {
    return null;
  }
}

/** True when a delegated fixer pull refused on a renderer skew, so the pull retries locally once (ADR 0124). */
export function shouldRetryFixerPullLocally(execution, status, stdout) {
  if (execution[0] !== "f" || status !== 1) return false;
  try {
    return JSON.parse(stdout).refusal === "local_materialization_integrity_failure";
  } catch {
    return false;
  }
}

/** The dev-loops checkout whose pull script must serve `execution`, or null to pull locally. */
export function pullDelegationTarget(execution, tmpRoots, { toolchainRoot = TOOLCHAIN_ROOT, env = process.env } = {}) {
  if (env[PULL_DELEGATED_ENV] || !EXECUTION_IDENTITY_RE.test(String(execution))) return null;
  const tmpRoot = tmpRoots.find((root) => existsSync(executionIndexPath(root, execution)));
  let checkout = tmpRoot ? path.dirname(tmpRoot) : null;
  const mainRoot = resolveMainWorktreeRoot(toolchainRoot);
  // A main-anchored fixer entry delegates by the digest-pinned order's authority branch (ADR 0124).
  if (checkout && execution[0] === "f" && !isOtherDevLoopsCheckout(checkout, mainRoot)) checkout = fixerAuthorityWorktree(tmpRoot, execution, mainRoot);
  if (!checkout || !existsSync(pullScriptOf(checkout)) || !isOtherDevLoopsCheckout(checkout, toolchainRoot)) return null;
  if (!isOtherDevLoopsCheckout(checkout, mainRoot)) return null;
  // Only a linked worktree of this same repository may serve the pull, never an unrelated checkout.
  if (realpathSync(resolveMainWorktreeRoot(checkout)) !== realpathSync(mainRoot)) return null;
  return checkout;
}

export async function main(argv = process.argv.slice(2), { cwd = process.cwd(), receiptTmpRoot } = {}) {
  // A parseArgs error throws to the CLI wrapper (exit 2).
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { ref: { type: "string" }, digest: { type: "string" }, execution: { type: "string" }, role: { type: "string" }, "tmp-root": { type: "string" }, help: { type: "boolean", short: "h" } } });
  if (values.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  // ADR 0115 step 2: only the short form (one positional) is served; the 3-flag form is refused.
  // ADR 2482 adds `--role <role>`: with the identity it is the bound template pull, alone it is the template lookup.
  const lookup = values.role !== undefined && positionals.length === 0;
  if (positionals.length > 1 || (positionals.length === 0 && !lookup) || values.ref !== undefined || values.digest !== undefined || values.execution !== undefined) {
    process.stderr.write(`pass one <executionIdentity> or --role <role>, and no --ref, --digest or --execution\n${USAGE}\n`);
    return 2;
  }
  if (values.role !== undefined && !Object.values(IDENTITY_ROLES).includes(values.role)) {
    process.stderr.write(`unknown --role ${JSON.stringify(values.role)}; the registered roles are ${[...WORK_ORDER_ROLES.keys()].sort().join(", ")}\n${USAGE}\n`);
    return 1;
  }
  if (lookup && values["tmp-root"] !== undefined) {
    process.stderr.write(`the lookup form --role <role> reads no executionIdentity and takes no --tmp-root\n${USAGE}\n`);
    return 2;
  }
  if (lookup) return lookupRoleTemplate(values.role, (await loadDevLoopConfigStrict({ repoRoot: cwd })).config);
  const tmpRoots = values["tmp-root"] ? [path.resolve(cwd, values["tmp-root"])] : resolveLedgerCheckouts(cwd).map((root) => path.join(root, "tmp"));
  // An injected receiptTmpRoot pins where the receipt lands, which the child cannot honor: pull locally.
  const execution = positionals[0];
  const target = receiptTmpRoot ? null : pullDelegationTarget(execution, tmpRoots);
  if (target) {
    // The child's stdout is buffered and stderr passes through; stdout and the exit code are relayed unless a fixer
    // skew refusal triggers one local retry below. The child runs under cwd `target`, so a
    // --tmp-root goes over as the absolute path this process resolved.
    const childArgs = [...(values.role === undefined ? [] : ["--role", values.role]), execution, ...(values["tmp-root"] ? ["--tmp-root", tmpRoots[0]] : [])];
    const r = spawnSync(process.execPath, [pullScriptOf(target), ...childArgs], { cwd: target, stdio: ["inherit", "pipe", "inherit"], encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: { ...process.env, [PULL_DELEGATED_ENV]: "1" } });
    if (r.error) process.stderr.write(`pull-work-order: delegated pull failed to start: ${r.error.message}\n`);
    // An order emitted from the main checkout can differ from the worktree's renderer: pull locally once.
    if (!shouldRetryFixerPullLocally(execution, r.status, r.stdout ?? "")) {
      process.stdout.write(r.stdout ?? "");
      return r.status ?? 2;
    }
  }
  try {
    const { workOrderText } = await pullWorkOrder({
      execution, cwd, tmpRoots,
      receiptTmpRoot: receiptTmpRoot ?? resolveGateArtifactTmpRoot(cwd),
      rerunTmpRoot: values["tmp-root"] ? tmpRoots[0] : undefined,
      templateRole: values.role,
    });
    process.stdout.write(workOrderText);
    return 0;
  } catch (err) {
    if (!(err instanceof WorkOrderRefusal)) throw err;
    process.stdout.write(`${JSON.stringify({ ok: false, refusal: err.refusal, retryable: err.retryable, error: err.message, recovery: err.recovery })}\n`);
    return 1;
  }
}

/** The lookup form: print the current template of `role` from this checkout with its digest, and write no receipt. */
function lookupRoleTemplate(role, config) {
  const build = roleTemplateBuilder(role);
  const refused = (body) => (process.stdout.write(`${JSON.stringify({ ok: false, ...body })}\n`), 1);
  if (!build) return refused({ refusal: "role_template_missing", retryable: false, error: `role ${role} has no template source yet`, recovery: "pull the context with `dev-loops-run scripts/github/pull-work-order.mjs <executionIdentity>`" });
  const built = build({ config });
  if (!built.ok) return refused({ refusal: built.reason, retryable: false, error: built.error, recovery: built.recovery });
  // A lookup has no context to carry `roleTemplate.toolchainRoot`, so the template's `<toolchainRoot>` resolves against this line.
  process.stdout.write(`digest: ${materializationHash(built.text)}\ntoolchainRoot: ${TOOLCHAIN_ROOT}\n\n${built.text}`);
  return 0;
}

if (isDirectCliRun(import.meta.url)) {
  try {
    process.exitCode = await main();
  } catch (err) {
    process.stderr.write(`${formatCliError(err)}\n`);
    process.exitCode = 2;
  }
}
