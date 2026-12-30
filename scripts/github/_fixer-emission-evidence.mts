import { spawnSync } from "node:child_process";
import { constants } from "node:fs";
import type { Stats } from "node:fs";
import os from "node:os";
import { lstat, mkdir, open, readFile, realpath, unlink } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import { repoSlugFor } from "./_gate-artifact-paths.mts";
import { executionIndexPath, materializationHash, pullReceiptPath, verifyPullReceipt, workOrderDigest } from "./_work-order-protocol.mts";

const refuse = (reason: string) => { throw new Error(`fixer emission evidence: ${reason}`); };
const same = (a: Stats | null | undefined, b: Stats | null | undefined) => a?.dev === b?.dev && a?.ino === b?.ino;
const unchanged = (a: Stats | null | undefined, b: Stats | null | undefined) => same(a, b) && a?.size === b?.size && a?.mtimeMs === b?.mtimeMs && a?.ctimeMs === b?.ctimeMs;
const optionalStat = (file: string) => lstat(file).catch((error) => { if (error.code === "ENOENT") return null; throw error; });
const systemPath = (file: string) =>process.platform === "darwin" ? file.replace(/^\/(var|tmp)(?=\/|$)/, "/private/$1") : file;

// The renderer always ends the prompt with the complete Work order JSON block.
const originalPlanArchivePath = (dir: string, executionIdentity: string) =>path.join(dir, executionIdentity, "original-fixer-emit-plan.json");

export const promptEndsWithWorkOrder =(prompt: Buffer, order: unknown) => {
  const suffix = Buffer.from(`## Work order\n\n\`\`\`json\n${JSON.stringify(order, null, 2)}\n\`\`\`\n`);
  return prompt.subarray(-suffix.length).equals(suffix);
};

// Historical prose is authenticated by its actual pull, never by the current renderer.
export async function authenticateOriginalPlan({ plan, canonical, receiptTmpRoot, emissionTmpRoot = receiptTmpRoot, requireReceipt = false, requireTemplate = true, read = readFile }: { plan: any; canonical: string; receiptTmpRoot: string; emissionTmpRoot?: string; requireReceipt?: boolean; requireTemplate?: boolean; read?: (file: string) => Promise<Buffer> }) {
  const order = plan.workOrder;
  const { executionIdentity, workOrderRef, workOrderDigest: digest } = plan;
  if (!/^f\d+-[a-f0-9]{8}$/.test(executionIdentity ?? "") || order?.role !== "fixer"
    || order.phase !== "full" || workOrderDigest(order) !== digest
    || workOrderRef !== `fixer:${order.target?.repo}#${order.target?.pr}:${order.headSha}:${executionIdentity}`
    || canonical !== path.join(emissionTmpRoot, "gate-fixer", repoSlugFor(order.target.repo), `pr-${order.target.pr}`, "fixer-emit-plan.json")) refuse("original identity or semantic digest mismatch");
  const prompt = await read(path.join(path.dirname(canonical), "work-orders", `${executionIdentity}.md`));
  // cast: `materializationHash` hashes bytes as well as a string (both `materializationHash` calls here).
  if (materializationHash(prompt as unknown as string) !== plan.materializationHash) refuse("original historical materialization hash mismatch");
  if (!promptEndsWithWorkOrder(prompt, order)) refuse("historical complete Work order JSON suffix differs");
  const receiptBytes = await read(pullReceiptPath(receiptTmpRoot, workOrderRef, executionIdentity)).catch((error) => { if (error.code === "ENOENT") return null; throw error; });
  if (!receiptBytes && !requireReceipt) return order;
  const pulled = await verifyPullReceipt({ receiptTmpRoot, role: "fixer", workOrderRef, workOrderDigest: digest, executionIdentity, requireTemplate });
  if (!pulled.ok) {
    const archive = originalPlanArchivePath(path.dirname(canonical), executionIdentity);
    throw Object.assign(new Error(`fixer emission evidence: original pull receipt failed: ${pulled.reason}`), {
      refusal: "original_receipt_invalid",
      recovery: `operator: confirm that fixer execution ${executionIdentity} no longer runs, create the directory ${path.dirname(archive)}, move ${canonical} to ${archive} and re-run the emit command`,
    });
  }
  const subject = pulled.receipt.subject;
  if (subject?.repo !== order.target.repo || subject.pr !== order.target.pr || subject.headSha !== order.headSha
    || subject.branch !== order.mutationAuthority?.branch || subject.phase !== order.phase
    || typeof subject.planPath !== "string" || await realpath(subject.planPath) !== systemPath(canonical)) refuse("original receipt subject is not the original canonical plan");
  // cast: `materializationHash` hashes the bytes and the text alike.
  if (materializationHash(prompt as unknown as string) !== pulled.receipt.materializationHash) refuse("original historical materialization hash mismatch");
  return order;
}

const LOCK_IDENTITY = /^f\d+-[a-f0-9]{8}$/;
const lockHeld = (message: string, recovery: string) => Object.assign(new Error(message), { refusal: "emission_lock_held", recovery });
const pidAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (error: any) { return error.code !== "ESRCH"; } };
// Pids of processes holding the file open, or null when lsof cannot run (exit 1 with no output and no stderr means no holder; exit 1 with stderr is a status error).
const lockHolders = (lockPath: string, env: NodeJS.ProcessEnv) => {
  const run = spawnSync("lsof", ["-t", "--", lockPath], { encoding: "utf8", env, timeout: 10_000 });
  // cast: a null status is not in the list.
  return run.error || ![0, 1].includes(run.status!) || (run.status === 1 && run.stderr) ? null : run.stdout.split("\n").filter(Boolean);
};

// Takes the lock, reclaiming a dead or (with the flag) unheld owner's lock first. Returns the handle and the reclaimed owner.
async function takeLock(dir: string, lockPath: string, { executionIdentity, reclaimStaleLock, env }: { executionIdentity: string; reclaimStaleLock: boolean; env: NodeJS.ProcessEnv }): Promise<{ lock: FileHandle; staleLockReclaimed?: { owner: any } }> {
  const record = { pid: process.pid, host: os.hostname(), startedAt: new Date().toISOString(), executionIdentity };
  const create = async () => {
    const handle = await open(lockPath, "wx");
    try { await handle.writeFile(`${JSON.stringify(record)}\n`); } catch (error: any) {
      await handle.close();
      await unlink(lockPath).catch(() => {});
      throw error;
    }
    return handle;
  };
  try { return { lock: await create() }; } catch (error: any) { if (error.code !== "EEXIST") throw error; }
  const nonFile = () => lockHeld(`emission lock ${lockPath} is not a regular file`, `operator: remove the non-file at ${lockPath} and re-run the emit command`);
  // A finishing owner or a concurrent reclaimer after the first EEXIST is a typed refusal; a non-file at the lock path is a persistent operator refusal.
  try { return await reclaim(); } catch (error: any) {
    if (["EISDIR", "ELOOP"].includes(error.code)) throw nonFile();
    if (["ENOENT", "EEXIST"].includes(error.code)) throw lockHeld(`emission lock ${lockPath} changed during the reclaim check`, "re-run the same emit command");
    throw error;
  }
  async function reclaim() {
    // A FIFO would block the open below, so a non-regular lock path refuses first.
    const info = await lstat(lockPath);
    if (!info.isFile()) throw nonFile();
    const lockFile = await open(lockPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    const raw = await lockFile.readFile("utf8").finally(() => lockFile.close());
    let owner = null;
    try { const parsed = JSON.parse(raw); if (parsed && typeof parsed === "object") owner = parsed; } catch { /* an empty or garbled lock has no owner */ }
    const hostClaim = typeof owner?.host === "string" && owner.host !== "";
    const valid = Number.isInteger(owner?.pid) && owner.pid > 0 && hostClaim && LOCK_IDENTITY.test(owner.executionIdentity);
    const message = `emission lock ${lockPath} is held${owner ? ` by ${JSON.stringify(owner)}` : " with no owner record"}`;
    if (hostClaim && owner.host !== record.host) {
      throw lockHeld(message, `operator: on host ${owner.host}, confirm with lsof that no process holds ${lockPath}, delete it there and re-run the emit command`);
    }
    if (!(valid && !pidAlive(owner.pid))) {
      const probe = `when \`lsof ${lockPath}\` lists no process, re-run the emit command with --reclaim-stale-lock`;
      if (!reclaimStaleLock) throw lockHeld(message, valid ? `wait for pid ${owner.pid} to exit and re-run the same emit command, or ${probe}` : probe);
      const holders = lockHolders(lockPath, env);
      if (!holders) throw lockHeld(message, `operator: install lsof, or confirm no emitter holds ${lockPath}, delete it and re-run the emit command`);
      if (holders.length) throw lockHeld(message, `wait for pid ${holders.join(", ")} to exit and re-run the same emit command`);
    }
    // Concurrent reclaimers are not serialized here: the ownership recheck before publication refuses a capture whose lock another reclaimer replaced.
    if (!same(info, await lstat(lockPath))) throw Object.assign(new Error("lock replaced"), { code: "EEXIST" });
    if (valid) await unlink(path.join(dir, `fixer-emit-plan.json.tmp-${owner.executionIdentity}`)).catch((error) => { if (error.code !== "ENOENT") throw error; });
    await unlink(lockPath);
    return { lock: await create(), staleLockReclaimed: { owner } };
  }
}

// This lock coordinates current emitters only; obsolete tools do not participate.
export async function beginFixerEmission(dir: string, { executionIdentity, reclaimStaleLock = false, env = process.env }: { executionIdentity?: string; reclaimStaleLock?: boolean; env?: NodeJS.ProcessEnv } = {}) {
  const directories = new Map<string, Stats>();
  const files = new Map<string, Stats | null>();
  async function directory(target: string, create = true): Promise<void> {
    // macOS system aliases are stable; mutable evidence ancestry must stay lexical.
    target = systemPath(target);
    if (directories.has(target)) {
      if (!same(directories.get(target), await optionalStat(target))) refuse(`changed directory identity: ${target}`);
      return;
    }
    if (path.dirname(target) !== target) await directory(path.dirname(target), create);
    if (create) await mkdir(target).catch((error) => { if (error.code !== "EEXIST") throw error; });
    const info = await optionalStat(target);
    if (!info) return;
    if (!info.isDirectory() || info.isSymbolicLink()) refuse(`unsafe directory alias ${target}`);
    directories.set(target, info);
  }
  await directory(dir);
  const lockPath = path.join(dir, ".fixer-emission.lock");
  const { lock, staleLockReclaimed } = await takeLock(dir, lockPath, { executionIdentity, reclaimStaleLock, env } as Parameters<typeof takeLock>[2]); // cast: the one caller passes its execution identity.
  const owned = await lock.stat();
  async function read(file: string) {
    await directory(path.dirname(file), false);
    const before = await optionalStat(file);
    if (files.has(file) && (files.get(file) ? !unchanged(files.get(file), before) : before !== null)) refuse(`changed source identity: ${file}`);
    if (!before) { files.set(file, null); return null; }
    if (!before.isFile() || before.nlink !== 1) refuse(`evidence must be a singly linked regular file: ${file}`);
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      if (!unchanged(before, await handle.stat())) refuse(`changed file identity: ${file}`);
      const bytes = await handle.readFile();
      if (!unchanged(before, await handle.stat()) || !unchanged(before, await lstat(file))) refuse(`changed file identity: ${file}`);
      files.set(file, before);
      return bytes;
    } finally { await handle.close(); }
  }
  return {
    read,
    staleLockReclaimed,
    async preserve(canonical: string, emissionTmpRoot: string, receiptTmpRoot: string) {
      const bytes = await read(canonical);
      if (!bytes) return;
      const plan = JSON.parse(bytes as unknown as string); // cast: `JSON.parse` reads the bytes as text.
      // A retained plan from a retired phase is superseded by the new emission, never authenticated.
      const order = plan.workOrder;
      if (order && typeof order === "object" && order.role === "fixer" && typeof order.phase === "string" && order.phase !== "full") return;
      const report = path.join(dir, plan.executionIdentity, "fixer-disposition.json");
      if (plan.promptPath !== path.join(dir, "work-orders", `${plan.executionIdentity}.md`)
        || plan.workOrder?.outputRefs?.length !== 1 || plan.workOrder.outputRefs[0] !== report) refuse("original evidence paths are not execution-derived");
      await authenticateOriginalPlan({ plan, canonical, emissionTmpRoot, receiptTmpRoot, requireTemplate: plan.workOrder.roleTemplate !== undefined, read: async (file: string) => {
        const bytes = await read(file);
        if (!bytes) throw Object.assign(new Error(`missing ${file}`), { code: "ENOENT" });
        return bytes;
      } });
      for (const file of [report, executionIndexPath(emissionTmpRoot, plan.executionIdentity), ...plan.workOrder.requiredReads.map((entry: any) => entry.path)]) await read(file);
      await this.write(originalPlanArchivePath(dir, plan.executionIdentity), bytes);
    },
    async write(file: string, bytes: Buffer | string) {
      await directory(path.dirname(file));
      try {
        const handle = await open(file, "wx");
        try { await handle.writeFile(bytes); } finally { await handle.close(); }
      } catch (error: any) { if (error.code !== "EEXIST") throw error; }
      const actual = await read(file);
      // cast: `Buffer.from` takes a string or a buffer.
      if (!actual?.equals(Buffer.from(bytes as string))) refuse(`archive or work order already exists with different content: ${file}`);
    },
    async recheck() {
      for (const [file, before] of directories) if (!same(before, await optionalStat(file))) refuse(`changed directory identity: ${file}`);
      // cast (`after!`): `unchanged` is true only for an existing `after`.
      for (const [file, before] of files) {
        const after = await optionalStat(file);
        if (before ? !unchanged(before, after) || after!.nlink !== 1 : after !== null) refuse(`changed source identity: ${file}`);
      }
      if (!same(owned, await optionalStat(lockPath))) refuse("emission lock ownership changed");
    },
    async release() {
      try { if (same(owned, await optionalStat(lockPath))) await unlink(lockPath); }
      finally { await lock.close(); }
    },
  };
}
