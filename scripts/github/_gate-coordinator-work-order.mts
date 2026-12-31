/** The gate-coordinator adapter of the work-order pull; importing this module registers the `gate-coordinator` role. */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { repoSlugFor } from "./_gate-artifact-paths.mts";
import { WorkOrderRefusal, materializationHash, registerWorkOrderRole, renderTemplatePullRead } from "./_work-order-protocol.mts";

export const ROLE = "gate-coordinator";
export const RECOVERY = "rerun the emitter from the review-target checkout with the round's repo, PR, gate and head, then dispatch its new pointer";
export const refuse = (reason: string, error: string) => new WorkOrderRefusal(reason, error, false, RECOVERY);
const REF_RE =/^gate-coordinator:([^/\s#]+\/[^/\s#]+)#(\d+):(draft_gate|pre_approval_gate|review):([0-9a-f]{40})$/;
export const unitDir = (tmpRoot: string, repo: string, pr: number | string, gate: string, head: string) => path.join(tmpRoot, "gate-coordinator-work-orders", repoSlugFor(repo), `pr-${pr}`, `${gate}-${head}`);
export const render = (order: any, execution: string) => `# Gate-coordinator execution context

${renderTemplatePullRead(order.roleTemplate, execution)}\`\`\`json
${JSON.stringify(order, null, 2)}
\`\`\`
`;

// The latest emission of one round wins: an older execution of it cannot pull.
async function locate({ ref, execution, tmpRoots, pull = false }: { ref: string; execution: string; tmpRoots: readonly string[]; pull?: boolean }) {
  const match = REF_RE.exec(ref);
  if (!match) return null;
  const [, repo, pr, gate, head] = match;
  for (const tmpRoot of tmpRoots) {
    const dir = unitDir(tmpRoot, repo, pr, gate, head);
    const plan = await readFile(path.join(dir, "current.json"), "utf8").then(JSON.parse).catch((error) => {
      if (error?.code === "ENOENT") return null;
      throw refuse("local_materialization_integrity_failure", `gate-coordinator plan under ${dir} is unreadable: ${error.message}`);
    });
    if (!plan || plan.workOrderRef !== ref) continue;
    if (plan.executionIdentity !== execution) return null;
    // A pinned read is checked at the pull only; acceptance keeps its receipt and supersession checks.
    for (const read of pull ? plan.workOrder.requiredReads : []) {
      const bytes = await readFile(read.path).catch(() => null);
      if (bytes === null || materializationHash(bytes) !== `sha256:${read.sha256}` || bytes.length !== read.bytes) {
        throw refuse("local_materialization_integrity_failure", `gate-coordinator ${read.kind} ${read.path} no longer matches its pinned bytes`);
      }
    }
    return {
      ...plan, materializationPath: path.join(dir, `context-${execution}.md`),
      materializationHash: materializationHash(render(plan.workOrder, execution)), subject: plan.workOrder.target,
    };
  }
  return null;
}

registerWorkOrderRole(ROLE, {
  locate,
  validate: (order) => order.operation === "round" && order.roleTemplate?.role === ROLE ? null : "gate-coordinator context must authorize a round and pin its role template",
});
