import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { parseRepoSlugParts, tryNormalizeRepoSlug } from "@dev-loops/core/github/repo-slug";
const STATE_FILE_LOCK_TIMEOUT_MS = 5000;
const STATE_FILE_LOCK_RETRY_MS = 50;
function assertSafeRepoSlug(repo: string) {
  return parseRepoSlugParts(repo, {
    errorMessage: `Invalid repo slug for steering target path: ${JSON.stringify(repo)}`,
    lowercase: true,
  });
}
export function defaultStateFilePath(runId: string, cwd = process.cwd()) {
  return path.join(cwd, ".pi", "steering", `${runId}.json`);
}
export function defaultStateFilePathForTarget({ repo, pr }: { repo: string; pr: number | string }, cwd = process.cwd()) {
  const { owner, name } = assertSafeRepoSlug(repo);
  return path.join(cwd, ".pi", "steering", owner, name, `pr-${pr}.json`);
}
export function validateSteeringStateTarget(steeringState: any, { repo, pr, runId }: { repo?: string | null; pr?: number; runId?: string | null }) {
  if (!steeringState || typeof steeringState !== "object") {
    return { ok: false, reason: "steering state must be an object" };
  }
  if (typeof runId === "string" && steeringState.runId !== runId) {
    return {
      ok: false,
      reason: `steering state runId ${JSON.stringify(steeringState.runId)} does not match expected run ${JSON.stringify(runId)}`,
    };
  }
  const target = steeringState.target;
  const expectedRepo = tryNormalizeRepoSlug(repo);
  if (expectedRepo !== null) {
    if (!target || typeof target !== "object") {
      return {
        ok: false,
        reason: "steering state target metadata is missing",
      };
    }
    const actualRepo = tryNormalizeRepoSlug(target.repo);
    const actualPr = typeof target.pr === "number" ? target.pr : Number(target.pr);
    if (actualRepo !== expectedRepo || actualPr !== pr) {
      return {
        ok: false,
        reason: `steering state target ${JSON.stringify({ repo: target.repo, pr: target.pr })} does not match expected target ${JSON.stringify({ repo: expectedRepo, pr })}`,
      };
    }
    return { ok: true, reason: null };
  } else if (target && typeof target === "object") {
    if (pr !== undefined) {
      const actualPr = typeof target.pr === "number" ? target.pr : Number(target.pr);
      if (actualPr !== pr) {
        return {
          ok: false,
          reason: `steering state target pr ${JSON.stringify(target.pr)} does not match expected pr ${JSON.stringify(pr)}`,
        };
      }
    }
    return {
      ok: false,
      reason: "repo identity cannot be proven for the supplied steering state in snapshot mode",
    };
  }
  if (pr !== undefined) {
    return {
      ok: false,
      reason: "steering state target metadata is missing; repo identity cannot be proven for the supplied steering state in snapshot mode",
    };
  }
  return { ok: true, reason: null };
}
export async function loadStateFile(filePath: string) {
  try {
    const text = await readFile(filePath, "utf8");
    return JSON.parse(text);
  } catch (error: any) {
    if (error.code === "ENOENT") {
      return null;
    }
    throw new Error(`Failed to read steering state file '${filePath}': ${error.message}`);
  }
}
async function sleep(ms: number) {
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}
async function readLockMetadata(lockPath: string) {
  try {
    const text = await readFile(path.join(lockPath, "owner.json"), "utf8");
    return JSON.parse(text);
  } catch {
    return null;
  }
}
export async function withStateFileLock<T>(filePath: string, callback: () => Promise<T>): Promise<T> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const lockPath = `${filePath}.lock`;
  const deadline = Date.now() + STATE_FILE_LOCK_TIMEOUT_MS;
  while (true) {
    try {
      await mkdir(lockPath);
      await writeFile(
        path.join(lockPath, "owner.json"),
        `${JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString() }, null, 2)}\n`,
        "utf8",
      );
      break;
    } catch (error: any) {
      if (error.code !== "EEXIST") {
        throw new Error(`Failed to acquire steering state lock '${lockPath}': ${error.message}`);
      }
      if (Date.now() >= deadline) {
        const metadata = await readLockMetadata(lockPath);
        const ownerSuffix = metadata
          ? ` (current lock owner pid=${metadata.pid ?? "unknown"}, acquiredAt=${metadata.acquiredAt ?? "unknown"})`
          : "";
        throw new Error(`Timed out waiting for steering state lock '${lockPath}'${ownerSuffix}. If the owning process crashed, remove the stale lock directory and retry.`);
      }
      await sleep(STATE_FILE_LOCK_RETRY_MS);
    }
  }
  try {
    return await callback();
  } finally {
    await rm(lockPath, { recursive: true, force: true });
  }
}
export async function saveStateFile(filePath: string, steeringState: unknown) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tempPath, `${JSON.stringify(steeringState, null, 2)}\n`, "utf8");
  await rename(tempPath, filePath);
}
