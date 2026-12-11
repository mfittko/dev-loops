/**
 * Role-independent work-order pull protocol (ADR 0106).
 *
 * One canonical serializer, one compact dispatch envelope, one role-keyed
 * reader and one receipt primitive for every worker role. Role behavior (where
 * a role's emitted work orders live, when a round is stale, what a valid
 * payload is) lives in a registered role adapter, never here.
 *
 * `workOrderDigest` / `canonicalizeWorkOrder` live in @dev-loops/core/loop/work-order-digest
 * (vendored into the Claude hooks) and are re-exported here. `materializationHash` is the
 * sha256 of the exact local work-order bytes.
 */
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { TOOLCHAIN_ROOT, resolveGateArtifactTmpRoot } from "../loop/_repo-root-resolver.mjs";
import { shellQuote } from "../_cli-primitives.mjs";
import { writeJson } from "@dev-loops/core/loop/phase-files";
import { sha256Hex } from "@dev-loops/core/loop/review-dispatch-plan";
import { DISPATCH_POINTER_MAX_BYTES, EXECUTION_IDENTITY_RE, IDENTITY_ROLES, executionIndexPath, workOrderDigest } from "@dev-loops/core/loop/work-order-digest";

export { DISPATCH_POINTER_MAX_BYTES, EXECUTION_IDENTITY_RE, canonicalizeWorkOrder, executionIndexPath, workOrderDigest } from "@dev-loops/core/loop/work-order-digest";

export const materializationHash = sha256Hex;

// The one source of the worker rule block (issue 3098): the fixer, judge, reviewer and coordinator work orders and the implementation brief render it verbatim.
export const WORKER_RULE_BLOCK = `## Worker rules

- Before drafting or revising GitHub prose, including findings or replies someone else will post, read and apply the GitHub prose contract at \`${path.join(TOOLCHAIN_ROOT, "skills/docs/github-prose.md")}\`.
- Parse JSON with \`jq\` (when your role's Bash allowlist permits it) or a tool's \`--jq\` flag. Never run an inline interpreter (\`node -e\`, \`python3 -c\`, a heredoc interpreter). A scratch \`.mjs\`, \`.py\` or \`.sh\` script run in place of a denied command counts as an inline interpreter (\`OPS-NO-INLINE-INTERPRETER\`).
- Write repository files and JSON outputs only with the file-write and file-edit tools, and only when your role writes files; a coordinator delegates edits. Never write a repository file with a redirect, \`tee\`, \`sed -i\` or \`perl -i\` (\`OPS-EDITOR-TOOL-WRITES\`).
- Never run \`git stash\` (\`WORKTREE-NO-STASH\`).
- Never wait with \`sleep\`, a poll loop or a backgrounded probe. Use the bounded foreground probe, or a harness background command awaited through its exit notification (\`COPILOT-FOLLOWUP-WAIT-TOOLS\`).
- Run repository scripts as \`dev-loops-run --repo-root <checkout> <path>\` with no \`cd\` prefix (\`WORKTREE-SCRIPT-LAUNCHER-CWD\`). A command that this work order spells out runs exactly as written. The contracts live under \`skills/docs/\` of the dev-loops package root. Never search for them with \`find /\`.
- On a denial whose text ends with a \`policy-hook:\` line, run the named compliant form once, only when your role permits that action. On any other denial, stop and report the denial verbatim. The stop applies to an optional check as well (\`OPS-POLICY-HOOK-DENIAL-RECOVERABLE\`).`;

// Under the 600 s DEV-LOOP-PROBE-TIMEOUT-CEILING; wait-pr-checks caps each call at WAIT_CAP_MS and returns `pending` (issue 3099).
export const DELIVERY_WAIT_SECONDS = 540;

/** The full-phase fixer join report (ADR 0223): published once per successful step-6 run, last, by verify-fixer-disposition --report-path. */
export const fixerReportPath = (outputRef) => `${outputRef}.report`;

// The compact dispatch envelope, the ONLY text relayed to a worker: a self-describing pull instruction
// (a lagging agent definition still pulls), never task prose. The execution identity and the checkout root are the only interpolated values; the identity must match EXECUTION_IDENTITY_RE and the safe root check keeps the root inert.
// The pointer carries the execution identity alone (ADR 0115); the pull resolves the ref and digest through the execution index.
// With the round's tmp root the pointer names its checkout (`--repo-root`), so a pull from another repository finds the index entry.
// The safe root check must agree with the hook's isRootPullLineWithIndexEntry (packages/core/src/claude/hook-decisions.mjs): an absolute path of ASCII letters, digits and `. _ / -`, no `..`.
const isSafeRoot = (root) => /^\/[\w./-]+$/.test(root) && !root.includes("..");
export function buildDispatchPointer({ workOrderRef, executionIdentity, tmpRoot }) {
  if (!EXECUTION_IDENTITY_RE.test(executionIdentity)) throw new Error(`execution identity ${JSON.stringify(executionIdentity)} does not match EXECUTION_IDENTITY_RE`);
  const root = tmpRoot && path.basename(tmpRoot) === "tmp" ? path.dirname(tmpRoot) : null;
  const launcher = root !== null && isSafeRoot(root) ? `dev-loops-run --repo-root ${root}` : "dev-loops-run";
  const text = `Run \`${launcher} scripts/github/pull-work-order.mjs ${executionIdentity}\`; follow its printed work order exactly. Exit 1: report its JSON verbatim, stop.`;
  const bytes = Buffer.byteLength(text);
  if (bytes > DISPATCH_POINTER_MAX_BYTES) throw new Error(`dispatch envelope for ${workOrderRef} is ${bytes} bytes, over DISPATCH_POINTER_MAX_BYTES ${DISPATCH_POINTER_MAX_BYTES}`);
  return text;
}

/** Write one emitted unit's execution index entry (wx); an existing entry with other content refuses the emission. */
export async function writeExecutionIndex(tmpRoot, { executionIdentity, workOrderRef, workOrderDigest: digest, emitterRoot = TOOLCHAIN_ROOT }) {
  const file = executionIndexPath(tmpRoot, executionIdentity);
  const text = `${JSON.stringify({ executionIdentity, workOrderRef, workOrderDigest: digest, emitterRoot })}\n`;
  await mkdir(path.dirname(file), { recursive: true });
  try {
    await writeFile(file, text, { flag: "wx" });
  } catch (err) {
    if (err?.code !== "EEXIST") throw err;
    if (await readFile(file, "utf8") !== text) throw new WorkOrderRefusal("execution_index_collision", `execution index ${file} already names a different unit; emit a new execution identity`);
  }
}

const real = (p) => realpath(p).catch(() => path.resolve(p));
const versionOf = async (root) => JSON.parse(await readFile(path.join(root, "package.json"), "utf8")).version ?? "unknown";

/** A sentence naming a code-tree skew (ADR 0232) when `execution`'s index entry was emitted by another toolchain root, else "". Best effort, never throws. */
export async function codeTreeSkewNote({ execution, tmpRoots, script, args = "", env = "", toolchainRoot = TOOLCHAIN_ROOT }) {
  try {
    for (const tmpRoot of tmpRoots) {
      let emitterRoot = null;
      try { emitterRoot = JSON.parse(await readFile(executionIndexPath(tmpRoot, execution), "utf8")).emitterRoot; } catch { continue; }
      if (typeof emitterRoot !== "string" || await real(emitterRoot) === await real(toolchainRoot)) continue;
      const version = (root) => versionOf(root).catch(() => "unknown");
      return `; code-tree skew: emitted by ${emitterRoot} (dev-loops ${await version(emitterRoot)}), pulled by ${toolchainRoot} (dev-loops ${await version(toolchainRoot)}), and the work-order identity code may differ; rerun from the same directory with \`${env}node ${shellQuote(path.join(emitterRoot, script))} ${args}\` (refusal rule WORK-ORDER-CODE-TREE-SKEW)`;
    }
  } catch { /* best effort: the plain refusal stands */ }
  return "";
}

const defaultTmpRoot = (cwd) => { try { return resolveGateArtifactTmpRoot(cwd); } catch { return "(unresolved)"; } };

/** The one `{ workOrderRef, workOrderDigest }` the execution index holds for `execution` across `tmpRoots`. */
async function resolveExecutionIndex(execution, tmpRoots, cwd) {
  let found = null;
  if (EXECUTION_IDENTITY_RE.test(String(execution))) {
    for (const tmpRoot of tmpRoots) {
      const file = executionIndexPath(tmpRoot, execution);
      const text = await readFile(file, "utf8").catch((err) => {
        if (err?.code === "ENOENT") return null;
        throw new WorkOrderRefusal("local_materialization_integrity_failure", `execution index ${file} is unreadable (${err?.code ?? err}); re-emit the round`);
      });
      if (text === null) continue;
      let entry = null;
      try { entry = JSON.parse(text); } catch { /* refused below */ }
      if (entry?.executionIdentity !== execution || typeof entry.workOrderRef !== "string" || typeof entry.workOrderDigest !== "string") {
        throw new WorkOrderRefusal("local_materialization_integrity_failure", `execution index ${file} is not a valid entry for ${execution}; re-emit the round`);
      }
      if (found && (found.workOrderRef !== entry.workOrderRef || found.workOrderDigest !== entry.workOrderDigest)) {
        throw new WorkOrderRefusal("local_materialization_integrity_failure", `execution ${execution} has conflicting execution index entries; re-emit the round`);
      }
      found ??= entry;
    }
  }
  if (!found) throw new WorkOrderRefusal("dispatch_reference_mismatch", `execution ${execution} matches no emitted execution index entry under the searched tmp roots ${tmpRoots.join(", ")}; the default tmp root is ${defaultTmpRoot(cwd)}; a caller that passed --tmp-root re-runs with no --tmp-root, and otherwise re-dispatches the SAME unit with its emitted dispatchPrompt`, true);
  return found;
}

/**
 * Role registry. A role adapter is
 *   { locate({ ref, digest, execution, cwd, tmpRoots }) -> Promise<located|null>, validate(workOrder) -> string|null }
 * where `located` is { workOrder, workOrderDigest, executionIdentity,
 * materializationPath, materializationHash, subject, stale?: string } for the
 * canonical emitted unit that holds `ref`. The ref's leading `<role>:` selects
 * the adapter; the located work order's header `role` must name the same role.
 */
export const WORK_ORDER_ROLES = new Map();
export const registerWorkOrderRole = (role, adapter) => WORK_ORDER_ROLES.set(role, adapter);

export class WorkOrderRefusal extends Error {
  constructor(refusal, message, retryable = false, recovery = undefined) { super(message); Object.assign(this, { refusal, retryable, recovery }); }
}

/** Receipt location: one file per work-order ref under the MAIN checkout's tmp root. */
export const pullReceiptPath = (receiptTmpRoot, workOrderRef) => path.join(receiptTmpRoot, "work-order-receipts", `${sha256Hex(workOrderRef)}.json`);

/** Template receipt location (ADR 2482): a `templates/` subdirectory, so the fixer grant scan of `work-order-receipts/*.json` never reads it. */
export const templateReceiptPath = (receiptTmpRoot, workOrderRef) => path.join(receiptTmpRoot, "work-order-receipts", "templates", `${sha256Hex(workOrderRef)}.json`);

/**
 * Verify a compact reference and pull its work order. Without a `ref` (the short pull, ADR 0115)
 * the ref and digest resolve through the execution index. Returns { workOrderText, receipt,
 * receiptPath }; throws WorkOrderRefusal.
 */
export async function pullWorkOrder({ ref, digest, execution, cwd, tmpRoots, receiptTmpRoot, rerunTmpRoot, templateRole }) {
  // The bound template pull names the role of the identity prefix; any other role refuses before the index is read (ADR 2482).
  if (templateRole !== undefined && IDENTITY_ROLES[String(execution)[0]] !== templateRole) {
    const own = IDENTITY_ROLES[String(execution)[0]];
    throw new WorkOrderRefusal("dispatch_identity_mismatch", `--role ${templateRole} does not match the role ${own ?? "(unknown prefix)"} of execution ${execution}`, false,
      own && EXECUTION_IDENTITY_RE.test(String(execution)) ? `dev-loops-run scripts/github/pull-work-order.mjs --role ${own} ${execution}` : "pull with the exact line of the dispatch pointer");
  }
  const fromIndex = ref === undefined;
  if (fromIndex) ({ workOrderRef: ref, workOrderDigest: digest } = await resolveExecutionIndex(execution, tmpRoots, cwd));
  const role = String(ref).split(":", 1)[0];
  if (fromIndex && IDENTITY_ROLES[execution[0]] !== role) throw new WorkOrderRefusal("dispatch_identity_mismatch", `execution ${execution} names role ${IDENTITY_ROLES[execution[0]]}, but its index entry names ref ${ref}`);
  const adapter = WORK_ORDER_ROLES.get(role);
  if (!adapter) throw new WorkOrderRefusal("unknown_role", `work-order role ${JSON.stringify(role)} has no registered adapter`);
  const unit = await adapter.locate({ ref, digest, execution, cwd, tmpRoots });
  // Stale first: a retired or superseded round never retargets onto the newest unit.
  if (unit?.stale) throw new WorkOrderRefusal("stale_dispatch", `${unit.stale}; never retarget to the newest round, reconcile and re-dispatch the current lawful unit`);
  if (!unit || unit.workOrderDigest !== digest) throw new WorkOrderRefusal("dispatch_reference_mismatch", `ref/digest ${ref} ${digest} matches no canonical emitted unit; re-dispatch the SAME unit with its canonical compact reference`, true);
  if (unit.executionIdentity !== execution) throw new WorkOrderRefusal("dispatch_identity_mismatch", `execution ${execution} is not the execution emitted for ${ref}; do not count this worker's result`);
  if (unit.workOrder?.role !== role) {
    const refusal = WORK_ORDER_ROLES.has(unit.workOrder?.role) ? "dispatch_identity_mismatch" : "unknown_role";
    throw new WorkOrderRefusal(refusal, `work order header role ${JSON.stringify(unit.workOrder?.role)} does not match ref role ${JSON.stringify(role)}`);
  }
  if (workOrderDigest(unit.workOrder) !== unit.workOrderDigest) throw new WorkOrderRefusal("semantic_identity_mismatch", `the canonical work order for ${ref} no longer reproduces workOrderDigest ${unit.workOrderDigest}; fail closed and re-emit against current authority${await codeTreeSkewNote({ execution, tmpRoots, env: "DEV_LOOPS_PULL_DELEGATED=1 ", script: "scripts/github/pull-work-order.mjs", args: `${templateRole === undefined ? "" : `--role ${templateRole} `}${execution}${rerunTmpRoot ?` --tmp-root ${shellQuote(rerunTmpRoot)}` : ""}` })}`);
  const invalid = adapter.validate(unit.workOrder);
  if (invalid) throw new WorkOrderRefusal("invalid_work_order", invalid);
  const pin = unit.workOrder.roleTemplate;
  if (templateRole !== undefined) return pullPinnedTemplate({ pin, ref, digest, execution, role, receiptTmpRoot });
  const workOrderText = await readFile(unit.materializationPath, "utf8").catch(() => null);
  if (workOrderText === null || materializationHash(workOrderText) !== unit.materializationHash) throw new WorkOrderRefusal("local_materialization_integrity_failure", `local work order ${unit.materializationPath} is missing or no longer matches materializationHash while workOrderDigest still reproduces; never re-dispatch a different work order`);
  const receiptPath = pullReceiptPath(receiptTmpRoot, ref);
  // A re-pull of the same execution keeps the first receipt, so its mtime stays the first pull.
  // The keep needs an ok receipt, an equal materializationHash and an equal subject: consumers read receipt.subject (the fixer planPath), so a stale subject must be rewritten.
  const kept = await verifyPullReceipt({ receiptTmpRoot, workOrderRef: ref, workOrderDigest: digest, executionIdentity: execution, role, requireTemplate: false });
  const templateDigest = pin?.digest;
  if (kept.ok && kept.receipt.materializationHash === unit.materializationHash && JSON.stringify(kept.receipt.subject) === JSON.stringify(unit.subject) && kept.receipt.templateDigest === templateDigest) return { workOrderText, receipt: kept.receipt, receiptPath };
  // A context that pins a template records its digest, so acceptance (verifyPullReceipt) requires the matching template receipt.
  const receipt = { executionIdentity: execution, role, workOrderRef: ref, workOrderDigest: digest, materializationHash: unit.materializationHash, subject: unit.subject, ...(templateDigest === undefined ? {} : { templateDigest }), pulledAt: new Date().toISOString() };
  await writeJson(receiptPath, receipt);
  return { workOrderText, receipt, receiptPath };
}

/**
 * The bound template pull (ADR 2482): print the stored template the verified context pins, after the
 * materializationHash check, and write the template receipt. The pull never rebuilds the template, so a
 * worktree redirect or a renderer skew cannot change what the agent reads. Returns the same shape as the
 * context pull with the template bytes as `workOrderText`.
 */
async function pullPinnedTemplate({ pin, ref, digest, execution, role, receiptTmpRoot }) {
  if (!pin) throw new WorkOrderRefusal("role_template_not_pinned", `the context of ${execution} pins no role template`, false, "no template pull is needed: follow the context printed by `dev-loops-run scripts/github/pull-work-order.mjs <executionIdentity>`");
  // The digest leaves `path` out, so only an absolute path of the context's own role is read.
  const text = typeof pin.path === "string" && path.isAbsolute(pin.path) && pin.role === role ? await readFile(pin.path, "utf8").catch(() => null) : null;
  if (text === null || typeof pin.digest !== "string" || materializationHash(text) !== pin.digest) {
    throw new WorkOrderRefusal("local_materialization_integrity_failure", `the stored role template ${JSON.stringify(pin.path)} is missing or no longer matches its pinned digest ${JSON.stringify(pin.digest)}; never rebuild it`, false, `re-emit the context of ${execution} with its emitter, then pull its new execution identity`);
  }
  const receiptPath = templateReceiptPath(receiptTmpRoot, ref);
  const kept = await readFile(receiptPath, "utf8").then(JSON.parse).catch(() => undefined);
  // A re-pull of the same template keeps the first receipt, as the context pull does.
  if (kept?.executionIdentity === execution && kept.workOrderDigest === digest && kept.templateDigest === pin.digest) return { workOrderText: text, receipt: kept, receiptPath };
  const receipt = { executionIdentity: execution, role, workOrderRef: ref, workOrderDigest: digest, templateDigest: pin.digest, pulledAt: new Date().toISOString() };
  await writeJson(receiptPath, receipt);
  return { workOrderText: text, receipt, receiptPath };
}

/**
 * Receipt-verification seam for every result consumer (gate fan-in first).
 * Returns { ok: true, receipt } or { ok: false, reason } where reason is one of
 * receipt_missing, unit_mismatch, role_mismatch, execution_mismatch, digest_mismatch,
 * template_receipt_missing, template_receipt_mismatch. The two template refusals also carry
 * `recovery`, the command that fixes them ({ ok: false, reason, recovery }). The two template reasons apply only when the
 * context pinned a template at its pull (the receipt carries its `templateDigest`): a template-less order is accepted
 * with its context receipt alone (ADR 2482, expand step).
 */
export async function verifyPullReceipt({ receiptTmpRoot, workOrderRef, workOrderDigest: digest, executionIdentity, role, requireTemplate = true }) {
  const receipt = await readFile(pullReceiptPath(receiptTmpRoot, workOrderRef), "utf8").then(JSON.parse).catch(() => undefined);
  if (receipt === undefined) return { ok: false, reason: "receipt_missing" };
  if (receipt?.workOrderRef !== workOrderRef) return { ok: false, reason: "unit_mismatch" };
  if (receipt.role !== role) return { ok: false, reason: "role_mismatch" };
  if (receipt.executionIdentity !== executionIdentity) return { ok: false, reason: "execution_mismatch" };
  if (receipt.workOrderDigest !== digest) return { ok: false, reason: "digest_mismatch" };
  if (requireTemplate && receipt.templateDigest !== undefined) {
    const template = await readFile(templateReceiptPath(receiptTmpRoot, workOrderRef), "utf8").then(JSON.parse).catch(() => undefined);
    if (template === undefined) return { ok: false, reason: "template_receipt_missing", recovery: `pull the role template of ${executionIdentity}: dev-loops-run scripts/github/pull-work-order.mjs --role ${role} ${executionIdentity}` };
    if (template?.workOrderRef !== workOrderRef || template.role !== role || template.executionIdentity !== executionIdentity || template.workOrderDigest !== digest || template.templateDigest !== receipt.templateDigest) return { ok: false, reason: "template_receipt_mismatch", recovery: `re-emit the context of ${executionIdentity} with its emitter, then pull the role template of its new execution identity` };
  }
  return { ok: true, receipt };
}

/**
 * verifyPullReceipt plus result binding: the result at `resultPath` counts only
 * when its mtime is at or after the matching receipt file's mtime (the first pull of the execution;
 * a re-pull keeps the receipt). A missing result, or one
 * older than the pull (a replayed or prior-execution result), is reason
 * result_missing / result_predates_pull; those two failures still carry the verified receipt.
 */
export async function verifyPulledResult({ resultPath, ...receiptQuery }) {
  const check = await verifyPullReceipt(receiptQuery);
  if (!check.ok) return check;
  const writtenMs = await stat(resultPath).then((stats) => stats.mtimeMs, () => null);
  if (writtenMs === null) return { ok: false, reason: "result_missing", receipt: check.receipt };
  // Both mtimes come from the same filesystem clock, so a coarse mtime never refuses a post-pull result.
  const pulledMs = await stat(pullReceiptPath(receiptQuery.receiptTmpRoot, receiptQuery.workOrderRef)).then((stats) => stats.mtimeMs, () => null);
  return pulledMs !== null && writtenMs >= pulledMs ? check : { ok: false, reason: "result_predates_pull", receipt: check.receipt };
}
