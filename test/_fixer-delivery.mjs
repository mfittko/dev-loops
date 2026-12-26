import { createHash } from "node:crypto";
import { mkdir, rm, utimes, writeFile } from "node:fs/promises";
import path from "node:path";

import { fingerprintFinding } from "../scripts/github/_gate-finding-surface.mjs";
import { pullReceiptPath, templateReceiptPath, workOrderDigest } from "../scripts/github/_work-order-protocol.mjs";

// ADR 0106 delivery evidence of the act-list draft_gate fixer order of head `reviewed`: the canonical plan, its act list of `actList` findings,
// both pull receipts and, unless `fixed` is null, the handoff naming head `fixed` (with `declined` fingerprints). Returns the plan path.
export async function writeFixerDelivery(repoRoot, { repo, pr, reviewed, fixed, order = {}, actList = [], declined = [], ciState }) {
  const tmpRoot = path.join(repoRoot, "tmp");
  const dir = path.join(tmpRoot, "gate-fixer", repo.replace("/", "-"), `pr-${pr}`);
  const executionIdentity = "f1-0000abcd";
  const handoff = path.join(dir, executionIdentity, "fixer-disposition.json");
  const actPath = path.join(dir, executionIdentity, "act-list.json");
  const actBytes = JSON.stringify(actList.map((item) => ({ ...item, fingerprint: fingerprintFinding(item) })));
  const workOrder = { role: "fixer", phase: "full", source: "act-list", gate: "draft_gate", target: { repo, pr }, headSha: reviewed, mutationAuthority: { branch: "issue-1" }, outputRefs: [handoff], requiredReads: [{ kind: "act-list", path: actPath, sha256: createHash("sha256").update(actBytes).digest("hex") }], ...order };
  const plan = { workOrderRef: `gate-fixer/${executionIdentity}`, workOrderDigest: workOrderDigest(workOrder), executionIdentity, workOrder };
  const planPath = path.join(dir, "fixer-emit-plan.json");
  const id = { workOrderRef: plan.workOrderRef, workOrderDigest: plan.workOrderDigest, executionIdentity, role: "fixer", templateDigest: `sha256:${"7".repeat(64)}` };
  await mkdir(path.dirname(handoff), { recursive: true });
  await writeFile(actPath, actBytes);
  await writeFile(planPath, JSON.stringify(plan));
  for (const [file, extra] of [[pullReceiptPath(tmpRoot, plan.workOrderRef, executionIdentity), { pulledAt: new Date().toISOString(), subject: { planPath } }], [templateReceiptPath(tmpRoot, plan.workOrderRef, executionIdentity), {}]]) {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ ...id, ...extra }));
    await utimes(file, 1, 1); // The handoff must postdate both receipts.
  }
  if (fixed === null) await rm(handoff, { force: true });
  else await writeFile(handoff, JSON.stringify({ headSha: fixed, ciState, ...(declined.length > 0 ? { declined: declined.map((id) => ({ id, reason: "r" })) } : {}) }));
  return planPath;
}
