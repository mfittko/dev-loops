/**
 * The pre-push delta decision record: local evidence at
 * `<tmp-root>/gate-delta/<reviewBaselineHead>.json`, written by
 * the retired delta checker's `--result` run (the last write for a baseline wins) and read by the
 * fixer work-order emitter and the fixed-reply guard. It never feeds a gate verdict, findings
 * ledger, comment or merge signal (PRE-PUSH-DELTA-NOT-GATE-EVIDENCE). An absent record means
 * "no delta decision". One exception (PRE-PUSH-DELTA-NOT-GATE-EVIDENCE): ADR 0208 (the cap round's cleared delta lets the PR go ready); the ADR 0208 reader
 * is `readSealedGateDeltaRecord`, which trusts only a record carrying its sha256 seal.
 * The cover record of the retired delta checker's `--reviewer-only --cover-uncovered --result` run (ADR 0255 amendment, issue 3443) is written to
 * `<tmp-root>/gate-cover/<capHead>-<ref hash>.json` and is a second exception under the same rule: it counts as the ADR 0208 evidence of its act ref
 * only through its sealed reader `readSealedCoverRecord`, and a result run writes it and never a baseline record.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { DELTA_MAX_INVOCATIONS, deltaCoverageBinding, deltaFixerFindings } from "@dev-loops/core/loop/pre-push-delta-review";

/**
 * Runs `fn` holding a lock per baseline head, taken sorted and released in reverse. The cap-round chain tool serializes its record reads and writes on it.
 * ponytail: a mkdir lock with an owner token file; every removal is a compare-and-delete on that token (release, and the `.steal` lock's release with its own token). A stale lock is stolen under a separate `.steal` mkdir lock: re-check the age, read the owner token, rename the lock to a unique name, and delete the renamed directory only when its mtime is still older than `staleMs` and its token equals the one read (a missing owner file equals only a missing owner file and still needs the stale mtime); otherwise it is renamed back. A stale `.steal` directory is reclaimed by the same rename-and-verify step. Every retry sleeps 25 ms after the deadline check.
 * Ceilings: a holder that stalls past `staleMs` while a live contender exists can still overlap a stealer; a holder that dies blocks for at most `staleMs`; a fresh holder that acquires between the stealer's read and its rename loses the path until the rename-back, and if a contender took the path in that window the two overlap (the renamed directory is left on disk, never deleted); a stealer that dies holding the `.steal` lock blocks stealing for at most `staleMs`, after which the next contender reclaims that directory.
 */
export async function withSequenceLock(tmpRoot, baselineHeads, fn, { staleMs = 60000, waitMs = 10000, beforeStealRename, afterStealLock, beforeStealLockRename, sleep: sleepFn = sleep, now = () => Date.now() } = {}) {
  const held = [];
  const readOwner = (dir) => { try { return readFileSync(path.join(dir, "owner"), "utf8"); } catch { return null; } };
  const removeIfOwned = (dir, token) => { if (readOwner(dir) === token) rmSync(dir, { recursive: true, force: true }); };
  // Reclaims a directory that looked stale: read its owner, rename it away, then delete only when the renamed directory is still stale and carries the same owner (a missing owner is equal only to a missing owner AND needs a stale mtime). Otherwise rename it back.
  const reclaim = async (dir, beforeRename) => {
    let ownerBefore;
    try { if (now() - statSync(dir).mtimeMs <= staleMs) return; ownerBefore = readOwner(dir); } catch { return; } // released meanwhile
    await beforeRename?.(dir);
    const moved = `${dir}.stale-${randomUUID()}`;
    try { renameSync(dir, moved); } catch { return; } // released or replaced: the caller retries
    let unchanged = false;
    try { unchanged = now() - statSync(moved).mtimeMs > staleMs && readOwner(moved) === ownerBefore; } catch { /* vanished: nothing to delete */ }
    if (unchanged) rmSync(moved, { recursive: true, force: true });
    else { try { renameSync(moved, dir); } catch { /* ponytail: a contender took the path meanwhile; the renamed fresh directory stays on disk and its holder's token check still protects release */ } }
  };
  try {
    for (const head of [...new Set(baselineHeads)].sort()) {
      const lock = path.join(tmpRoot, "gate-delta", `${head}.sequence-lock`);
      mkdirSync(path.dirname(lock), { recursive: true });
      for (const deadline = now() + waitMs; ;) {
        // Every retry goes through backoff (deadline check, then a 25 ms sleep), so a persistent stat, mkdir or rename failure refuses SEQUENCE_LOCK_BUSY instead of spinning.
        const backoff = async () => {
          if (now() >= deadline) throw Object.assign(new Error(`the sequence lock ${lock} is held by a concurrent run; rerun once it finishes`), { code: "SEQUENCE_LOCK_BUSY" });
          await sleepFn(25);
        };
        try { mkdirSync(lock); const token = randomUUID(); writeFileSync(path.join(lock, "owner"), token); held.push({ lock, token }); break; } catch (error) {
          if (error?.code !== "EEXIST") throw error;
          let age = 0;
          try { age = now() - statSync(lock).mtimeMs; } catch { await backoff(); continue; } // released meanwhile: retry
          if (age > staleMs) {
            // Stealers serialize on a steal lock with its own owner token; a stale steal lock is reclaimed by the same rename-and-verify step as a stale lock.
            const stealLock = `${lock}.steal`;
            const stealToken = randomUUID();
            let stealing = false;
            try { mkdirSync(stealLock); stealing = true; } catch (mkdirError) {
              if (mkdirError?.code === "EEXIST") await reclaim(stealLock, beforeStealLockRename);
            }
            if (stealing) {
              try {
                writeFileSync(path.join(stealLock, "owner"), stealToken);
                await afterStealLock?.(lock);
                await reclaim(lock, beforeStealRename);
              } finally { removeIfOwned(stealLock, stealToken); }
            }
          }
          await backoff();
        }
      }
    }
    return await fn();
  } finally {
    for (const { lock, token } of held.reverse()) removeIfOwned(lock, token);
  }
}

/** The next steps that authorize the committed candidate to be pushed. */
export const DELTA_CLEARING_NEXT_STEPS = Object.freeze(["push", "push_to_gate"]);

export const gateDeltaDir = (tmpRoot) => path.join(tmpRoot, "gate-delta");
export const gateDeltaRecordPath = (tmpRoot, reviewBaselineHead) => path.join(gateDeltaDir(tmpRoot), `${reviewBaselineHead}.json`);

function parseRecord(recordPath) {
  try {
    return JSON.parse(readFileSync(recordPath, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw new Error(`pre-push delta record ${recordPath} is unreadable or not JSON: ${error.message}`);
  }
}

/** The decision record for a baseline head, or null when none was written. */
export function readGateDeltaRecord(tmpRoot, reviewBaselineHead) {
  return parseRecord(gateDeltaRecordPath(tmpRoot, reviewBaselineHead));
}

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

/**
 * The ADR 0208 reader: the record for a baseline head, or null unless its bytes match the seal the
 * writer left beside it and it names that baseline. A hand edit, a missing seal or a foreign record
 * is not evidence. Throws on an unreadable record.
 */
export function readSealedGateDeltaRecord(tmpRoot, reviewBaselineHead) {
  const record = readSealedFile(gateDeltaRecordPath(tmpRoot, reviewBaselineHead));
  return record?.reviewBaselineHead === reviewBaselineHead ? record : null;
}

// The parsed record at `recordPath` when its bytes match the seal beside it, else null. Throws on an unreadable record.
function readSealedFile(recordPath) {
  let text;
  let seal;
  try { text = readFileSync(recordPath, "utf8"); } catch (error) { if (error?.code === "ENOENT") return null; throw error; }
  try { seal = readFileSync(`${recordPath}.seal`, "utf8").trim().toLowerCase(); } catch { return null; }
  return seal === sha256(text) ? JSON.parse(text) : null;
}

export const gateCoverDir = (tmpRoot) => path.join(tmpRoot, "gate-cover");
/** The cover record of one cap-round act ref (ADR 0255 amendment): keyed by the cap-round head and the ref, never by a baseline, so it takes no baseline record slot. */
export const gateCoverRecordPath = (tmpRoot, capHead, ref) => path.join(gateCoverDir(tmpRoot), `${capHead}-${sha256(String(ref)).slice(0, 24)}.json`);

/** The sealed cover record of `ref` at `capHead`, or null unless its bytes match its seal and it names that cap head and ref. A hand edit or a foreign record is not evidence. Throws on an unreadable record. */
export function readSealedCoverRecord(tmpRoot, capHead, ref) {
  const record = readSealedFile(gateCoverRecordPath(tmpRoot, capHead, ref));
  return record?.capHead === capHead && record.ref === ref ? record : null;
}

/** A cover record that counts toward coverage: a locally_clear run that resolved the ref. */
export const isClearingCoverRecord = (record) => record?.outcome === "locally_clear" && record.status === "resolved" && DELTA_CLEARING_NEXT_STEPS.includes(record.nextStep);

/**
 * Why a cover run may not write the cover record of `ref`, or null when it may: `clearing` (a sealed locally_clear record, which coverage counts or ignored only because its candidate left the head's history),
 * `unsealed` (a file that is unsealed, hand-edited, foreign or unreadable: its invocation count cannot be trusted) or `bounded` (a sealed record that used the last invocation).
 */
export function coverRecordBlocker(tmpRoot, capHead, ref) {
  const recordPath = gateCoverRecordPath(tmpRoot, capHead, ref);
  if (!existsSync(recordPath) && !existsSync(`${recordPath}.seal`)) return null;
  let record;
  try { record = readSealedCoverRecord(tmpRoot, capHead, ref); } catch { return "unsealed"; }
  if (!record) return "unsealed";
  if (isClearingCoverRecord(record)) return "clearing";
  return record.invocation >= DELTA_MAX_INVOCATIONS ? "bounded" : null;
}

/** The raw record and seal bytes of the cover record of each ref: the compare-and-swap token of a cover run, read under the sequence lock before its checks and again under the lock before its write. */
export function coverRecordsSnapshot(tmpRoot, capHead, refs) {
  const read = (file) => { try { return readFileSync(file, "utf8"); } catch { return null; } };
  return JSON.stringify(refs.map((ref) => { const recordPath = gateCoverRecordPath(tmpRoot, capHead, ref); return [read(recordPath), read(`${recordPath}.seal`)]; }));
}

/**
 * Write the cover record of one act ref. The call throws, and the file stays as it is, for any record `coverRecordBlocker` names: a later run cannot overwrite the evidence coverage counts,
 * restart a bound or replace an untrusted leftover. Only a sealed non-clearing record below the bound is replaced: the caller continues its invocation count.
 */
export function writeCoverRecord(tmpRoot, record) {
  const blocker = coverRecordBlocker(tmpRoot, record.capHead, record.ref);
  if (blocker) throw new Error(`the cover record for act ref ${record.ref} at ${record.capHead} is ${blocker === "clearing" ? "sealed locally_clear" : blocker === "bounded" ? "sealed with the last invocation used" : "unsealed or unreadable"} and is never overwritten`);
  return writeSealedFile(gateCoverRecordPath(tmpRoot, record.capHead, record.ref), record, {});
}

/** Every record under the tmp root. A malformed file is skipped: it carries no decision. */
export function listGateDeltaRecords(tmpRoot) {
  let names;
  try { names = readdirSync(gateDeltaDir(tmpRoot)); } catch { return []; }
  const records = [];
  for (const name of names.filter((n) => n.endsWith(".json"))) {
    try {
      const record = parseRecord(path.join(gateDeltaDir(tmpRoot), name));
      if (record && typeof record.reviewBaselineHead === "string") records.push(record);
    } catch { /* no decision */ }
  }
  return records;
}

/** A lifecycle refusal recorded as a finding (issue 2447): only the writer sets `lifecycle: true`; a reviewer finding cannot. */
export const isLifecycleFinding = (finding) => finding?.lifecycle === true;

/** Write the decision of one `--result` run. Returns the record path. */
export function writeGateDeltaRecord({ tmpRoot, sequence, candidateHead, invocation, decision, result, lifecycleFindings = [], bodySha256, bodyTarget }) {
  const items = Array.isArray(result?.actionableItems) ? result.actionableItems.map((item) => ({ ref: item?.ref, status: item?.status })) : [];
  // The 20-entry cap bounds the record findings, lifecycle findings first; the emitter's act-ref tasks are not counted against it.
  const findings = [...lifecycleFindings, ...deltaFixerFindings(result)].slice(0, 20);
  const record = {
    ...deltaCoverageBinding(decision),
    reviewBaselineHead: sequence.reviewBaselineHead,
    candidateHead,
    actSetId: sequence.actSetId,
    invocation,
    outcome: decision.outcome,
    nextStep: decision.nextStep,
    items,
    ...(findings.length > 0 ? { findings } : {}),
    ...(typeof bodySha256 === "string" ? { bodySha256, bodyTarget } : {}),
  };
  return writeSealedGateDeltaRecord(tmpRoot, sequence.reviewBaselineHead, record);
}

/**
 * Write one record and its seal for a baseline head. Returns the record path.
 * `exclusive: true` creates the record only when none exists (hard link, fails with EEXIST) and leaves an existing record and seal untouched.
 */
export function writeSealedGateDeltaRecord(tmpRoot, reviewBaselineHead, record, options = {}) {
  return writeSealedFile(gateDeltaRecordPath(tmpRoot, reviewBaselineHead), record, options);
}

function writeSealedFile(recordPath, record, { exclusive = false }) {
  mkdirSync(path.dirname(recordPath), { recursive: true });
  const tempPath = `${recordPath}.tmp-${process.pid}`;
  const text = `${JSON.stringify(record, null, 2)}\n`;
  if (exclusive) {
    writeFileSync(tempPath, text, "utf8");
    try { linkSync(tempPath, recordPath); } finally { rmSync(tempPath, { force: true }); }
    // A failed seal write must not leave the linked record unsealed: remove both, then rethrow.
    try {
      rmSync(`${recordPath}.seal`, { force: true });
      writeFileSync(`${recordPath}.seal`, `${sha256(text)}\n`, "utf8");
    } catch (error) {
      // A cleanup failure must not mask the original error.
      try { rmSync(recordPath, { force: true }); rmSync(`${recordPath}.seal`, { force: true }); } catch { /* keep the original error */ }
      throw error;
    }
    return recordPath;
  }
  // Delete the seal first and write it last, as writeSealed does: a crash leaves an unsealed pair, never a stale seal.
  rmSync(`${recordPath}.seal`, { force: true });
  writeFileSync(tempPath, text, "utf8");
  renameSync(tempPath, recordPath);
  writeFileSync(`${recordPath}.seal`, `${sha256(text)}\n`, "utf8");
  return recordPath;
}
