// Durable, deterministic record of Copilot review requests that GitHub accepted
// but never made observable (no requested reviewer, no timeline event, no review).
// `request-copilot-review.mjs` counts each such request. The loop readers report
// Copilot as unavailable (`request_not_observable`) once the count reaches the
// threshold on the same head. A push changes the head, so the
// record applies to another head only across a base-only merge.
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseJsonText } from "../_core-helpers.mts";
import { fixerEmitCarryAccepts } from "../github/_carried-verdict.mts";
import { buildDefaultCheckpointDir } from "./_checkpoint-paths.mts";
import { resolveMainWorktreeRoot } from "./_repo-root-resolver.mts";

export const REQUEST_NOT_OBSERVABLE_THRESHOLD = 2;
const FILENAME = "unobservable-review-requests.json";

// Anchored at the main checkout so a record written from a PR worktree is the one merge-pr reads.
export function recordPath(repo: string, pr: number | string, { checkpointDir }: { checkpointDir?: string } = {}) {
  const dir = checkpointDir ?? path.join(resolveMainWorktreeRoot(process.cwd()), buildDefaultCheckpointDir(repo, pr));
  return path.join(dir, FILENAME);
}

async function readRaw(file: string, onUnread?: () => void) {
  try {
    const parsed = parseJsonText(await readFile(file, "utf8"));
    return parsed && typeof parsed === "object" ? (parsed as any) : null;
  } catch (error) {
    // cast: fs and parse errors are Error objects; only a missing file carries ENOENT.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") onUnread?.();
    return null;
  }
}

async function write(file: string, record: unknown) {
  await mkdir(path.dirname(file), { recursive: true });
  const tempPath = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tempPath, `${JSON.stringify(record, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    await rename(tempPath, file);
  } catch (error) {
    await rm(tempPath, { force: true });
    throw error;
  }
}

const count = (v: unknown): number => (Number.isInteger(v) && (v as number) >= 0 ? (v as number) : 0); // cast: an integer is a number.
const isHead = (value: unknown): value is string => typeof value === "string" && value.length > 0;

// shortcut: this does an unlocked read-modify-write, so two concurrent writers for one PR can lose an increment; the loss undercounts and delays copilot_unavailable. add a lock if that matters.
// Counts one accepted-but-unobservable request on `headSha`; a different head restarts the count.
export async function recordUnobservableRequest({ repo, pr, headSha }: { repo: string; pr: number; headSha?: string | null }, opts: { checkpointDir?: string } = {}) {
  if (!isHead(headSha)) return null;
  const file = recordPath(repo, pr, opts);
  const prior = await readRaw(file);
  const same = prior?.headSha === headSha;
  const record = {
    repo,
    pr,
    headSha,
    unobservableRequests: (same ? count(prior.unobservableRequests) : 0) + 1,
  };
  await write(file, record);
  return record;
}

// True when the record for the current head reaches the request threshold.
// A record at another head carries over when the current head only integrates `baseRef`
// into it (Copilot availability does not depend on the merged base content).
export async function readRequestNotObservable({ repo, pr, headSha, baseRef, repoRoot }: { repo: string; pr: number; headSha?: string | null; baseRef?: string | null; repoRoot: string }, { baseOnlyMerge = fixerEmitCarryAccepts, onUnread, ...opts }: { baseOnlyMerge?: typeof fixerEmitCarryAccepts; checkpointDir?: string; onUnread?: () => void } = {}) {
  const record = await readRaw(recordPath(repo, pr, opts), onUnread);
  const reached = (n: unknown) => Number.isInteger(n) && (n as number) >= REQUEST_NOT_OBSERVABLE_THRESHOLD; // cast: an integer is a number.
  if (!record || !isHead(headSha)
    || !reached(record.unobservableRequests)) return false;
  if (record.headSha === headSha) return true;
  if (!isHead(record.headSha) || !baseRef) return false;
  try {
    return (await baseOnlyMerge({ originHead: record.headSha, headSha, baseRef, repoRoot }, { onUnread })) === true;
  } catch {
    onUnread?.();
    return false;
  }
}
