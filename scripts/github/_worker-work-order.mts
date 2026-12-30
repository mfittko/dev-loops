/** The worker adapter of the work-order pull; importing this module registers each emitted worker role. */
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { resolveGateArtifactTmpRoot } from "../loop/_repo-root-resolver.mts";
import { EMITTED_WORKER_ROLES, WorkOrderRefusal, materializationHash, registerWorkOrderRole, renderTemplatePullRead } from "./_work-order-protocol.mts";

export const RECOVERY = "rerun the emitter with the target branch checkout and exactly one canonical spec reference; dispatch its new pointer";
export const refuse = (reason: string, error: string) => new WorkOrderRefusal(reason, error, false, RECOVERY);
export const unitPath = (tmpRoot: string, ref: string) => path.join(tmpRoot, "worker-work-orders", ref.replace(":", "-"));
export const readNames: Record<string, string> = { spec: "spec.md", comments: "comments.json" };
export const operationFor = (role: string) => role === "refiner" ? "refine" : "implement";
export const render = (order: any, execution: string) => `# Worker execution context

${renderTemplatePullRead(order.roleTemplate, execution)}\`\`\`json
${JSON.stringify(order, null, 2)}
\`\`\`
`;

async function locateWorker({ ref, execution, cwd, pull }: { ref: string; execution: string; cwd: string; pull?: boolean }) {
  const [role, key, extra] = ref.split(":");
  if (!EMITTED_WORKER_ROLES.includes(role) || !/^[0-9a-f]{64}$/.test(key) || extra !== undefined) return null;
  const dir = unitPath(resolveGateArtifactTmpRoot(cwd), ref);
  // The latest atomically published plan wins. Older executions of this unit cannot pull or hand back.
  const plan = await readFile(path.join(dir, "current.json"), "utf8").then(JSON.parse).catch((error) => {
    if (error?.code === "ENOENT") return null;
    throw refuse("local_materialization_integrity_failure", `worker plan under ${dir} is unreadable: ${error.message}`);
  });
  if (!plan || plan.executionIdentity !== execution) return null;
  const { workOrder } = plan;
  const executionDir = path.join(dir, execution);
  if (!workOrder?.requiredReads?.length) throw refuse("local_materialization_integrity_failure", `worker plan under ${dir} is missing its pinned spec`);
  if (pull) {
    const kinds = role === "refiner" && Number.isInteger(workOrder.specRef) ? ["spec", "comments"] : ["spec"];
    if (workOrder.requiredReads.map(({ kind }: { kind: string }) => kind).join(",") !== kinds.join(",")) {
      throw refuse("local_materialization_integrity_failure", `worker context under ${executionDir} is missing its pinned inputs`);
    }
    for (const { kind, path: file, bytes, sha256 } of workOrder.requiredReads) {
      let content;
      try {
        const canonical = path.join(await realpath(executionDir), readNames[kind]);
        if (file !== canonical || await realpath(file) !== canonical) throw new Error(`${kind} path does not match the execution`);
        content = await readFile(canonical);
      } catch (error: any) {
        throw refuse("local_materialization_integrity_failure", `worker ${kind} under ${executionDir} is unreadable: ${error.message}`);
      }
      if (materializationHash(content) !== `sha256:${sha256}` || content.length !== bytes || (kind === "spec" && workOrder.specDigest !== `sha256:${sha256}`)) {
        throw refuse("local_materialization_integrity_failure", `worker ${kind} ${file} no longer matches the emitted bytes`);
      }
    }
  }
  return {
    ...plan, materializationPath: path.join(executionDir, "context.md"),
    materializationHash: materializationHash(render(workOrder, execution)), subject: workOrder.target,
  };
}

for (const role of EMITTED_WORKER_ROLES) {
  registerWorkOrderRole(role, {
    locate: locateWorker,
    validate: (order) => order.operation === operationFor(role) && order.roleTemplate?.role === role
      ? null : `worker context must authorize ${operationFor(role)} and pin its role template`,
  });
}
