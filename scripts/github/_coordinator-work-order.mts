/** The coordinator adapter of the work-order pull; importing this module registers the `coordinator` role. */
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { repoSlugFor } from "./_gate-artifact-paths.mts";
import { WorkOrderRefusal, executionIndexPath, materializationHash, registerWorkOrderRole, renderTemplatePullRead } from "./_work-order-protocol.mts";

// ref = coordinator:<owner/repo>#<unit key>:<entry>:<12 hex of the digest>; executionIdentity = c<emit ms>-<8 hex>.
// The unit key is the issue or PR number, ux-<n> for a --ux-refine start, or spike-|plan-|light- and 16 hex of the sha256 of the start (see unitKey in scripts/loop/emit-coordinator-work-order.mts).
export const COORDINATOR_REF_RE = /^coordinator:([^/\s#]+\/[^/\s#]+)#(\d+|ux-\d+|(?:spike|plan|light)-[0-9a-f]{16}):(queue|direct|fresh):([0-9a-f]{12})$/;
export const TOOLCHAIN_ROOT = realpathSync(fileURLToPath(new URL("../../", import.meta.url)));

export const unitDir = (tmpRoot: string, repo: string, n: string, entry: string, hex: string) => path.join(tmpRoot, "coordinator-work-orders", repoSlugFor(repo), String(n), `${entry}-${hex}`);
export const orderPath = (dir: string, executionIdentity: string) => path.join(dir, `order-${executionIdentity}.md`);
// One record per target names the unit its latest emission published (ADR 2482, A11): an execution of another unit of the target refuses as superseded.
export const currentPath = (tmpRoot: string, repo: string, n: string) => path.join(tmpRoot, "coordinator-work-orders", repoSlugFor(repo), String(n), "current.json");

export function renderCoordinatorWorkOrder(workOrder: any, executionIdentity?: string) {
  return `# Coordinator work order (ADR 0106)

${renderTemplatePullRead(workOrder.roleTemplate, executionIdentity)}\`\`\`json
${JSON.stringify(workOrder, null, 2)}
\`\`\`
`;
}

// Coordinator adapter: the ref names the unit directory; the execution index binds an execution identity to the ref.
async function locateCoordinatorUnit({ ref, execution, tmpRoots, pull = false }: { ref: string; execution: string; tmpRoots: readonly string[]; pull?: boolean }) {
  const match = COORDINATOR_REF_RE.exec(ref);
  if (!match) return null;
  const [, repo, n, entry, hex] = match;
  for (const tmpRoot of tmpRoots) {
    const planPath = path.join(unitDir(tmpRoot, repo, n, entry, hex), "plan.json");
    const plan = await readFile(planPath, "utf8").then(JSON.parse).catch((err) => {
      if (err?.code === "ENOENT") return null;
      throw new WorkOrderRefusal("local_materialization_integrity_failure", `coordinator plan ${planPath} is unreadable; re-emit the coordinator work order`);
    });
    if (!plan || plan.workOrderRef !== ref) continue;
    // A later emission for the target with another ref superseded this unit; a target without a record (an older emission, ENOENT) stays valid. Any other read, parse or shape failure refuses.
    const currentFile = currentPath(tmpRoot, repo, n);
    const badCurrent = (why: string) => new WorkOrderRefusal("local_materialization_integrity_failure", `coordinator current record ${currentFile} ${why}; re-emit the coordinator work order`, false, "re-emit the coordinator work order with its emitter, then dispatch the new pointer");
    const current = await readFile(currentFile, "utf8").then(JSON.parse).catch((err) => {
      if (err?.code === "ENOENT") return undefined;
      throw badCurrent("is unreadable");
    });
    if (current !== undefined && typeof current?.workOrderRef !== "string") throw badCurrent("names no workOrderRef");
    if (current !== undefined && current.workOrderRef !== ref) continue;
    const indexed = await readFile(executionIndexPath(tmpRoot, execution), "utf8").then(JSON.parse).catch(() => null);
    // A plan that kept its reference but lost its order cannot render: refuse by name, not with a TypeError.
    let rendered;
    try { rendered = materializationHash(renderCoordinatorWorkOrder(plan.workOrder, execution)); } catch {
      throw new WorkOrderRefusal("local_materialization_integrity_failure", `coordinator plan ${planPath} has no renderable workOrder; re-emit the coordinator work order`);
    }
    // Each pinned handoff read must still hold its pinned bytes under the toolchain root the order recorded (where pinHandoffReads read it); a changed read refuses before any context prints.
    const readsRoot = plan.workOrder.roleTemplate?.toolchainRoot ?? TOOLCHAIN_ROOT;
    // Only the pull checks them: hand-back acceptance (verifyExecutionReceipts) keeps its receipt and supersession checks without re-hashing.
    for (const read of pull ? plan.workOrder.handoff?.requiredReads ?? [] : []) {
      if (typeof read?.sha256 !== "string") continue;
      const bytes = await readFile(path.join(readsRoot, read.path)).catch(() => null);
      if (bytes === null || createHash("sha256").update(bytes).digest("hex") !== read.sha256 || bytes.length !== read.bytes) {
        throw new WorkOrderRefusal("local_materialization_integrity_failure", `coordinator pinned read ${read.path} no longer matches its pinned sha256 or byte count under ${readsRoot}`, false, "re-emit the coordinator work order with its emitter, then dispatch the new pointer");
      }
    }
    return {
      workOrder: plan.workOrder, workOrderDigest: plan.workOrderDigest, executionIdentity: indexed?.workOrderRef === ref ? execution : null,
      materializationPath: orderPath(unitDir(tmpRoot, repo, n, entry, hex), execution), materializationHash: rendered, subject: { repo, target: /^\d+$/.test(n) ? Number(n) : n, entry },
    };
  }
  return null;
}

registerWorkOrderRole("coordinator", {
  locate: locateCoordinatorUnit,
  validate: (order) => order.operation !== "coordinate" ? "coordinator work order operation must be coordinate"
    : order.entry === "fresh" ? (typeof order.target?.repo !== "string" ? "fresh coordinator work order names no target repo" : null)
      : typeof order.handoff?.target !== "object" || typeof order.handoff?.nextAction !== "string" || !order.handoff.nextAction ? "coordinator work order has no handoff target and nextAction"
        : null,
});
