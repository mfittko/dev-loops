/**
 * base-merge-verdict-carry — pure, fail-closed classifier for a head advance
 * that only merged the base branch (issue 2752, ADR 0156).
 *
 * The facts are raw tree-entry blob facts (`path<TAB>mode<TAB>oid` lists from
 * `git diff-tree --raw`), never rendered diffs.
 *
 * Decision values:
 * - carry_verdict: every PR path has the same mode and blob oid at both heads, the base
 *   delta does not intersect the PR paths, and no merge carries conflict-resolution hunks.
 * - partial_carry: a PR blob changed only because the base delta edited the same file; the PR's own -U0 hunk
 *   digest (hunk bodies without line numbers) is equal at both heads. `rerunPaths` lists those files; only
 *   angles whose surface meets them re-run (issue 3284).
 * - resolution_delta: the merge hand-resolved conflicts. `rerunPaths` lists the resolution files plus any
 *   changed file whose hunk digest differs; the delta review covers the resolution hunks and the other
 *   angles carry (issue 3284).
 * - full_regate: a PR hunk changed, a changed file has no digest (also on a conflict merge), or the base delta
 *   overlaps the PR paths and no file shifted. When a file shifted, an overlapped
 *   path with an unchanged blob joins `rerunPaths` in partial_carry and resolution_delta.
 * - fallback_full: any detection failure or malformed input.
 */
export const BASE_MERGE_CARRY_DECISIONS = Object.freeze(["carry_verdict", "partial_carry", "resolution_delta", "full_regate", "fallback_full"]);

const FULL_SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const entryPath = (e: string) => e.split("\t").slice(0, -2).join("\t");
const isPathList = (v: unknown) => Array.isArray(v) && v.every((p) => typeof p === "string" && p.length > 0);
// A carry needs real facts: a nonempty array of nonempty strings (numbers, booleans, empty strings and empty lists refuse).
const isShaList = (v: unknown) => Array.isArray(v) && v.every((s) => typeof s === "string" && FULL_SHA_RE.test(s));
const isFactList = (v: unknown) => Array.isArray(v) && v.length > 0 && isPathList(v);

/** The git facts of one base merge. */
interface BaseMergeFacts {
  sourceHead: string;
  newHead: string;
  prBlobsBefore: string[];
  prBlobsAfter: string[];
  baseDeltaPaths: string[];
  conflictResolutionHunks?: boolean;
  resolutionPaths?: string[];
  resolutionMerges?: string[];
  prHunkDigests?: Record<string, { before: string | null; after: string | null }>;
  detectionError?: string;
}

/**
 * @param {object} input
 * @param {string} input.sourceHead  previous head A
 * @param {string} input.newHead     new head B
 * @param {string[]} input.prBlobsBefore sorted `path\tmode\toid` of the PR's own tree entries at A (merge-base A..A)
 * @param {string[]} input.prBlobsAfter  the same at B (merge-base B..B)
 * @param {string[]} input.baseDeltaPaths paths the base delta (merge-base A..B) touched
 * @param {boolean} [input.conflictResolutionHunks] true when the merge resolved conflicts
 * @param {string[]} [input.resolutionPaths] files the combined (--cc) diff of those merges touched
 * @param {string[]} [input.resolutionMerges] full SHAs of the merges whose combined (--cc) diff is non-empty
 * @param {Object<string, {before: string|null, after: string|null}>} [input.prHunkDigests] per changed PR path, the
 *   sha256 of the PR's own -U0 hunk bodies at each head (null when no sound digest exists, e.g. binary)
 * @param {string} [input.detectionError] set when computing any input failed
 */
export function classifyBaseMergeCarry(input: BaseMergeFacts = {} as BaseMergeFacts) { // the checks below refuse a missing fact
  const { sourceHead, newHead, prBlobsBefore, prBlobsAfter, baseDeltaPaths, conflictResolutionHunks = false, resolutionPaths = [], resolutionMerges = [], prHunkDigests = {}, detectionError } = input;
  const evidence: {
    sourceHead: string | null;
    newHead: string | null;
    prBlobsBefore: string[] | null;
    prBlobsAfter: string[] | null;
    prDiffPaths: string[] | null;
    baseDeltaPaths: string[] | null;
    conflictResolutionHunks: boolean | null;
    pathIntersection: string[];
    decision: string;
    reason: string;
  } = {
    sourceHead: sourceHead ?? null,
    newHead: newHead ?? null,
    prBlobsBefore: prBlobsBefore ?? null,
    prBlobsAfter: prBlobsAfter ?? null,
    prDiffPaths: null,
    baseDeltaPaths: baseDeltaPaths ?? null,
    conflictResolutionHunks: conflictResolutionHunks ?? null,
    pathIntersection: [],
    decision: "fallback_full",
    reason: "",
  };
  let rerunPaths: string[] = [];
  // The issue 3284 keys appear only when nonempty, so a carry_verdict record holds only the base key set.
  const done = (decision: string, reason: string) => ({
    ...evidence, decision, reason,
    ...(Array.isArray(resolutionPaths) && resolutionPaths.length > 0 ? { resolutionPaths } : {}),
    ...(Array.isArray(resolutionMerges) && resolutionMerges.length > 0 ? { resolutionMerges } : {}),
    ...(prHunkDigests && typeof prHunkDigests === "object" && Object.keys(prHunkDigests).length > 0 ? { prHunkDigests } : {}),
    ...(rerunPaths.length > 0 ? { rerunPaths } : {}),
  });

  if (detectionError) return done("fallback_full", `detection failed: ${detectionError}`);
  if (!FULL_SHA_RE.test(sourceHead ?? "") || !FULL_SHA_RE.test(newHead ?? "") || sourceHead === newHead) {
    return done("fallback_full", "sourceHead/newHead must be distinct full SHAs");
  }
  if (!isFactList(prBlobsBefore) || !isFactList(prBlobsAfter)) return done("fallback_full", "blob facts missing or malformed");
  if (!isPathList(baseDeltaPaths) || !isPathList(resolutionPaths) || !isShaList(resolutionMerges) || typeof conflictResolutionHunks !== "boolean" || !prHunkDigests || typeof prHunkDigests !== "object") {
    return done("fallback_full", "malformed path lists");
  }
  // Derived from the blob facts, never trusted as an input: the PR paths at either head.
  evidence.prDiffPaths = [...new Set<string>([...prBlobsBefore, ...prBlobsAfter].map(entryPath))].sort();
  const prPaths = new Set(evidence.prDiffPaths);
  evidence.pathIntersection = [...new Set<string>(baseDeltaPaths.filter((p: string) => prPaths.has(p)))].sort();

  const before = new Map(prBlobsBefore.map((e: string) => [entryPath(e), e]));
  const after = new Map(prBlobsAfter.map((e: string) => [entryPath(e), e]));
  const changed = evidence.prDiffPaths.filter((p) => before.get(p) !== after.get(p));
  // Own keys only: a file named __proto__ or constructor must not read an inherited value.
  const digestOf = (p: string) => (Object.hasOwn(prHunkDigests, p) ? prHunkDigests[p] : undefined);
  // A changed file carries only when the base delta touched it and both heads show the same PR hunks.
  const sameHunks = (p: string) => {
    const d = digestOf(p);
    return baseDeltaPaths.includes(p) && typeof d?.before === "string" && d.before === d.after;
  };
  const shifted = changed.filter(sameHunks);
  const moved = changed.filter((p) => !sameHunks(p));
  // A base-overlapped PR path whose blob is equal at both heads (a merge that kept the PR side) still re-runs: the base moved under it.
  const keptOverlap = evidence.pathIntersection.filter((p) => !changed.includes(p));
  // A changed file with no sound digest (binary, non-ASCII path) is a full re-gate, also on a conflict merge.
  const noDigest = changed.some((p) => typeof digestOf(p)?.before !== "string" || typeof digestOf(p)?.after !== "string");
  if (conflictResolutionHunks) {
    if (resolutionPaths.length === 0) return done("full_regate", "merge carries conflict-resolution hunks without resolution paths");
    if (noDigest) return done("full_regate", "changed file has no sound hunk digest");
    rerunPaths = [...new Set([...resolutionPaths, ...moved, ...shifted, ...keptOverlap])].sort();
    return done("resolution_delta", "merge carries conflict-resolution hunks; delta review of the resolution hunks, other angles carry");
  }
  if (moved.length > 0) return done("full_regate", "PR hunk changed between heads");
  if (shifted.length > 0) {
    rerunPaths = [...new Set([...shifted, ...keptOverlap])].sort();
    return done("partial_carry", "PR hunks identical at both heads; base edits in the same file only shift or surround them");
  }
  if (evidence.pathIntersection.length > 0) return done("full_regate", "base delta overlaps PR paths");
  return done("carry_verdict", "PR blobs identical, no overlap");
}

/**
 * Consistency check for merge-pr: shape, then the decision and every derived
 * field recomputed from the recorded facts. It rejects an internally inconsistent
 * record only. It never re-derives blob facts or paths from git, so a consumer must
 * re-run computeBaseMergeCarry for the bound heads and compare before trusting the facts.
 * Optional expectedSourceHead and
 * expectedNewHead bind the record to the heads the caller is merging.
 * Returns { ok, reason }.
 */
export function validateBaseMergeCarryEvidence(evidence: any, { expectedSourceHead, expectedNewHead }: { expectedSourceHead?: string; expectedNewHead?: string } = {}): { ok: boolean; reason: string } {
  if (!evidence || typeof evidence !== "object") return { ok: false, reason: "evidence missing" };
  const keys = ["sourceHead", "newHead", "prBlobsBefore", "prBlobsAfter", "prDiffPaths", "baseDeltaPaths", "conflictResolutionHunks", "pathIntersection", "decision", "reason"];
  for (const k of keys) if (!(k in evidence)) return { ok: false, reason: `missing field ${k}` };
  if (!BASE_MERGE_CARRY_DECISIONS.includes(evidence.decision)) return { ok: false, reason: "unknown decision" };
  if (!isPathList(evidence.pathIntersection)) return { ok: false, reason: "malformed path lists" };
  if (expectedSourceHead !== undefined && evidence.sourceHead !== expectedSourceHead) return { ok: false, reason: "sourceHead mismatch" };
  if (expectedNewHead !== undefined && evidence.newHead !== expectedNewHead) return { ok: false, reason: "newHead mismatch" };
  if (evidence.decision === "fallback_full") return { ok: true, reason: "" }; // never carries
  for (const k of ["resolutionPaths", "rerunPaths"]) if (k in evidence && !isPathList(evidence[k])) return { ok: false, reason: `malformed ${k}` };
  if ("resolutionMerges" in evidence && !isShaList(evidence.resolutionMerges)) return { ok: false, reason: "malformed resolutionMerges" };
  const re: Record<string, unknown> = classifyBaseMergeCarry(evidence);
  if (re.decision !== evidence.decision) return { ok: false, reason: `decision recomputes to ${re.decision}` };
  for (const k of ["prDiffPaths", "pathIntersection", "rerunPaths", "reason"]) {
    const fallback = k === "rerunPaths" ? [] : undefined;
    if (JSON.stringify(re[k] ?? fallback) !== JSON.stringify(evidence[k] ?? fallback)) return { ok: false, reason: `${k} does not match recomputed value` };
  }
  return { ok: true, reason: "" };
}
