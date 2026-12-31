// Reads what a gate round recorded: the context, the body digests, the finished angles and the text of a required read.
// The writer imports this module; this module never imports the writer.
import { createHash } from "node:crypto";
import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { findAngleEntry, type ConfigInput } from "@dev-loops/core/config";
import { angleReviewSurface } from "@dev-loops/core/loop/gate-carry-forward";
import { VERIFIED_ITEMS_ANGLES, baseAngleName, validateAngleResult } from "@dev-loops/core/loop/gate-fanin";
import { CHECKBOX_ROW_RE, findUnknownVerifiedItems } from "@dev-loops/core/loop/issue-refinement-artifact";
import { buildGateArtifactPath, buildGateContextPath, buildGateReviewsDir, buildPrBodyBaselinePath, prBodyReadSuffix } from "./_gate-artifact-paths.mts";
import { resolveLedgerCheckouts } from "../loop/_repo-root-resolver.mts";
import { closingRefs, releaseClosingRefs } from "../loop/_slice-linkage.mts";

/** The round a recorded file belongs to. */
type Round = { repo: string; pr: number | string; gate: string; headSha: string; tmpRoot?: string };
type BodyRound = Round & { prBodySha256?: string | null };
/** `config` is the loaded dev-loop config; the core reads it. */
type Runtime = { repoRoot?: string; config?: ConfigInput };
type RequiredRead = { kind: string; path: string; sha256?: string; bytes?: number; required: boolean };
/** The fields this module reads of a recorded context; the file holds more. */
type GateContext = { [key: string]: unknown; prBodyBaselineSha256?: unknown; requiredReads?: Array<Partial<RequiredRead> | null> };

// The body-only rerun set (GATE-EXEC-BODY-ONLY-RERUN) derives from the angle config: an angle is body-reading when its configured
// prompt or developer-checklist lines name the PR body or PR description, when its entry declares `readsPrBody: true`, when its surface is `always`, or when it is a
// verifiedItems angle (labels copied from the PR body checklists). An angle with no config entry fails closed to body-reading.
// Local to this path: angleReviewSurface keeps serving carry-forward.
const PR_BODY_PROMPT = /\b(?:PR|pull[ -]?request)(?:['’]s)?[\s-]+(?:body|bodies|description|descriptions)\b/i;
export function readsPrBody(angle: string, config?: ConfigInput): boolean {
  const name = baseAngleName(String(angle).trim());
  if (angleReviewSurface(angle).kind === "always" || VERIFIED_ITEMS_ANGLES.has(name)) return true;
  // The same ungated lookup the dispatch emitter uses (resolveReviewerRole), so this check reads the entry.prompt the reviewer receives; the rendered checklist lines follow it, so they are tested with it.
  const entry = findAngleEntry(config, name);
  return !entry || entry.readsPrBody === true || PR_BODY_PROMPT.test([entry.prompt ?? "", ...(entry["developer-checklist"] ?? [])].join("\n"));
}

/**
 * AC3 — same-head skip-completed resume. Scan the per-angle findings
 * directory for this head and return the angle names that already have a terminal
 * artifact (verdict clean or findings_present; a blocked one is not terminal) stamped for this head. The preflight excludes groups whose angles are
 * all in this set, so a later session re-running the fan-out at the same head
 * dispatches only the shortfall (the groups not yet complete) instead of
 * restarting. A missing/empty directory (first round, or no prior partial run)
 * yields `[]` — the preflight then demands the full dispatch as before.
 *
 * Best-effort and fail-OPEN to `[]`: a read/parse error never blocks the gate
 * (the preflight proceeds with the full plan; the only consequence is re-review
 * of angles that were already complete — wasteful, not incorrect). This mirrors
 * the head-stamp compare `consolidate-fanin.mjs` uses (trim+lowercase).
 *
 * `repoRoot` is resolved the same way every sibling path in this module is
 * (defaults to `process.cwd()`, like every other `{ repoRoot }` runtime
 * option here) — never left to resolve against the caller's raw relative
 * `tmpRoot`, which would make the scan's result depend on the process's
 * working directory instead of the worktree being built for.
 *
 * When `prBodySha256` is given and differs from the pr-body read of the
 * previous context at this head (GATE-EXEC-BODY-ONLY-RERUN), the angles with
 * surface "always", the verifiedItems angles, contradiction-lens, scope and
 * correctness are not complete: they read the PR body, so they re-run (see
 * readsPrBody).
 *
 * An artifact that `validateAngleResult` rejects or that declares `carriedFromHead` is not complete (the fan-in refuses the same artifact).
 *
 * When `verifiedItemLabels` (the context's list) is given, an artifact with a `verifiedItems` entry outside it is not complete.
 *
 * @returns {Promise<string[]>} angle names with a terminal (clean or findings_present) artifact at this head
 */
export async function readCompletedAnglesForHead(
  { repo, pr, gate, headSha, tmpRoot = "tmp", prBodySha256 = null, newerThanMs = null, verifiedItemLabels = null }: BodyRound & { newerThanMs?: number | null; verifiedItemLabels?: string[] | null },
  { repoRoot = process.cwd(), config }: Runtime = {},
): Promise<string[]> {
  const priorBodySha256 = typeof prBodySha256 === "string" ? await readPriorPrBodySha256({ repo, pr, gate, headSha, tmpRoot }, { repoRoot }) : null;
  // A missing prior digest counts as changed: an always-angle artifact cannot be shown to have read this body.
  const bodyChanged = typeof prBodySha256 === "string" && priorBodySha256 !== prBodySha256;
  const dir = path.resolve(repoRoot, buildGateReviewsDir({ repo, pr, gate, headSha, tmpRoot }));
  const want = String(headSha).trim().toLowerCase();
  let entries;
  try {
    entries = await readdir(dir);
  } catch {
    return [];
  }
  const completed: string[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    // newerThanMs: only artifacts written after that instant count (e.g. after the context was built).
    if (newerThanMs !== null && !((await stat(path.join(dir, entry)).catch(() => null))?.mtimeMs! > newerThanMs)) continue;
    let parsed;
    try {
      parsed = JSON.parse(await readFile(path.join(dir, entry), "utf8"));
    } catch {
      continue;
    }
    if (validateAngleResult(parsed) === null && parsed.carriedFromHead === undefined && String(parsed.headSha ?? "").trim().toLowerCase() === want) {
      if (bodyChanged && readsPrBody(parsed.angle, config)) continue;
      // A verifiedItems entry outside the context's labels ticks nothing, so the unit re-runs (the fan-in refuses the same artifact).
      if (Array.isArray(verifiedItemLabels) && VERIFIED_ITEMS_ANGLES.has(baseAngleName(parsed.angle.trim())) && findUnknownVerifiedItems(parsed.verifiedItems, verifiedItemLabels).length > 0) continue;
      completed.push(parsed.angle);
    }
  }
  return completed;
}

/**
 * A same-head body edit also invalidates carried body-reading angles
 * (GATE-EXEC-BODY-ONLY-RERUN): a carried angle was proven on an earlier body, so
 * it is kept only while the pr-body digest still equals the head's sticky
 * baseline (the digest of the first context at this head, which later same-head
 * builds never overwrite). A missing baseline counts as changed, matching
 * readCompletedAnglesForHead.
 */
export async function dropBodyReadingCarriedAngles<T extends string[] | null | undefined>(
  carriedAngles: T,
  { repo, pr, gate, headSha, tmpRoot = "tmp", prBodySha256: bodySha256 = null }: BodyRound,
  { repoRoot = process.cwd(), config }: Runtime = {},
): Promise<T | string[]> {
  if (!Array.isArray(carriedAngles) || carriedAngles.length === 0 || typeof bodySha256 !== "string") return carriedAngles;
  const baseline = await readPrBodyBaselineSha256({ repo, pr, gate, headSha, tmpRoot }, { repoRoot });
  if (baseline === bodySha256) return carriedAngles;
  return carriedAngles.filter((angle) => !readsPrBody(angle, config));
}

/**
 * The pr-body digest the head's first context recorded in its baseline file,
 * falling back to that context's `prBodyBaselineSha256` and its pr-body read; null when neither exists.
 */
export async function readPrBodyBaselineSha256(input: Round, { repoRoot = process.cwd() }: Runtime = {}): Promise<string | null> {
  const stored = (await readFile(path.resolve(repoRoot, buildPrBodyBaselinePath({ ...input, tmpRoot: input.tmpRoot || "tmp" })), "utf8").catch(() => "")).trim();
  if (/^[0-9a-f]{64}$/.test(stored)) return stored;
  const context = await readGateContext(input, { repoRoot }).catch(() => null);
  if (typeof context?.prBodyBaselineSha256 === "string") return context.prBodyBaselineSha256;
  return readPriorPrBodySha256(input, { repoRoot });
}

/**
 * The sha256 of the `pr-body` read recorded by the previous context at this
 * head, or null when there is no previous context or it records no such read.
 */
export async function readPriorPrBodySha256(input: Round, { repoRoot = process.cwd() }: Runtime = {}): Promise<string | null> {
  const context = await readGateContext(input, { repoRoot }).catch(() => null);
  const read = Array.isArray(context?.requiredReads) ? context.requiredReads.find((r) => r?.kind === "pr-body") : null;
  return typeof read?.sha256 === "string" ? read.sha256 : null;
}

/**
 * Rendered when no PR body text reaches the prefix. Deliberately SOURCE-NEUTRAL:
 * it asserts only that no PR description is shown, never a GitHub-specific fact
 * ("empty on GitHub") — because it is also rendered by the exported
 * renderBriefingPrefix / writeGateContext programmatic path, which never
 * contacts GitHub and therefore cannot truthfully claim anything about the
 * live PR state. It is distinguishable from the old "(no PR body provided)",
 * which described the CALLER's arguments and could read as a claim about the
 * PR: the sentinel reads as an absence statement, not an argument audit. On
 * the CLI path the live body is resolved (resolvePrSpecContext) and an
 * unreadable PR fails closed, so the sentinel appears there only when a
 * resolved source is genuinely empty; programmatic callers that pass no
 * `prBody` land here by their explicit choice of a thin briefing.
 */
export const PR_BODY_ABSENT_SENTINEL = "(no PR description is shown)";

/**
 * The exact bytes of the round-bound `pr-body` read: the trimmed PR body, or
 * the absence sentinel when the body is empty. The writer and the judge work
 * order emitter both hash this rendering.
 *
 * @param {string|null} prBody
 * @returns {string}
 */
export function renderPrBodyRead(prBody?: string | null): string {
  const trimmed = typeof prBody === "string" ? prBody.replace(/\r\n?/g, "\n").trim() : "";
  return `${trimmed.length > 0 ? trimmed : PR_BODY_ABSENT_SENTINEL}\n`;
}

/** The sha256 of the rendered `pr-body` read. */
export function prBodySha256(prBody?: string | null): string {
  return createHash("sha256").update(renderPrBodyRead(prBody ?? null)).digest("hex");
}

/**
 * Render one `## Required reads` manifest line. `read.path` is stored
 * cwd-relative (or absolute) and rendered worktree-absolute. Shared with the
 * fan-out emitter's per-unit read so both render the same line shape.
 * @param {{ kind: string, path: string, sha256?: string, bytes?: number, required: boolean }} read
 * @param {string} worktreeRoot
 * @returns {string}
 */
export function renderRequiredReadLine(read: RequiredRead, worktreeRoot: string): string {
  const identity = typeof read.sha256 === "string" ? ` (sha256 ${read.sha256}, ${read.bytes} bytes)` : "";
  return `- ${read.required ? "required" : "optional"} ${read.kind}: \`${path.resolve(worktreeRoot, read.path)}\`${identity}`;
}

/**
 * Read a previously-written gate context artifact. Returns null when absent.
 *
 * @param {object} input — { repo, pr, gate, headSha, tmpRoot }
 * @param {{ repoRoot?: string }} [options]
 * @returns {Promise<object|null>}
 */
export async function readGateContext(input: Round, { repoRoot = process.cwd() }: Runtime = {}): Promise<GateContext | null> {
  const contextPath = buildGateContextPath({
    repo: input.repo,
    pr: input.pr,
    gate: input.gate,
    headSha: input.headSha,
    tmpRoot: input.tmpRoot || "tmp",
  });
  const fullPath = path.resolve(repoRoot, contextPath);
  try {
    const raw = await readFile(fullPath, "utf8");
    return JSON.parse(raw);
  } catch (err) {
    if (err && (err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

// The writer's --tmp-root of a ledger at <root>/gate-findings/<slug>/pr-N/<file>; undefined for any other layout (default root).
export function ledgerTmpRoot(ledgerPath?: string): string | undefined {
  if (!ledgerPath) return undefined;
  const parts = path.resolve(ledgerPath).split(path.sep);
  return parts.length > 4 && parts.at(-4) === "gate-findings" && /^pr-\d+$/.test(parts.at(-2)!) ? parts.slice(0, -4).join(path.sep) || path.sep : undefined;
}

// The pr-body digest the context at the given head recorded. write-gate-context.mjs writes the context under the reviewed worktree's tmp/,
// while the ledger sits under the main checkout's tmp/, so every checkout's tmp/ and --context-tmp-root come first and the ledger root is the fallback.
export async function readReviewedBodySha256(
  options: Omit<Round, "headSha" | "tmpRoot"> & { contextTmpRoot?: string; findingsLedger?: string },
  headSha: string,
  repoRoot: string,
  onUnread?: () => void,
): Promise<string | null> {
  const id = { repo: options.repo, pr: options.pr, gate: options.gate, headSha };
  // Every root is read: a same-head earlier round under another root can hold an older digest, so disagreeing digests refuse.
  const found = new Map<string, string>();
  // The round's own context sits in the reviewed worktree (the first checkout); a digest found only elsewhere is an earlier round's and never stands alone.
  let reviewedWorktreeHasContext = false;
  for (const [t, tmpRoot] of [options.contextTmpRoot, undefined, ledgerTmpRoot(options.findingsLedger)].entries()) {
    for (const [i, root] of resolveLedgerCheckouts(repoRoot).entries()) {
      const file = path.resolve(root, buildGateContextPath({ ...id, tmpRoot: tmpRoot || "tmp" }));
      // A strict read: only a missing context is absent. A truncated or unreadable one refuses, so a stale same-head digest cannot stand alone.
      const context = await readGateContext({ ...id, tmpRoot }, { repoRoot: root }).catch((err) => {
        onUnread?.();
        throw new Error(`body_read_unrecorded: the context ${file} cannot be read (${err instanceof Error ? err.message : String(err)}); remove or repair it, or fix the items with a commit`);
      });
      const sha = Array.isArray(context?.requiredReads) ? context.requiredReads.find((r) => r?.kind === "pr-body")?.sha256 : null;
      if (typeof sha === "string" && sha) {
        found.set(file, sha);
        if (i === 0 && t < 2) reviewedWorktreeHasContext = true;
      }
    }
  }
  if (found.size && !reviewedWorktreeHasContext) throw new Error(`body_read_unrecorded: the reviewed worktree holds no context at ${headSha}, so the reviewed body is unknown; the only digests found belong to other checkouts (${[...found.keys()].join(", ")}). Rerun from the reviewed worktree or fix the items with a commit`);
  if (new Set(found.values()).size > 1) throw new Error(`body_read_unrecorded: the contexts at ${headSha} record different pr-body digests, so the reviewed body is ambiguous; remove the stale context of the earlier same-head round or fix the items with a commit. Contexts: ${[...found].map(([file, sha]) => `${file} (${sha})`).join(", ")}`);
  return [...found.values()][0] ?? null;
}

// prBodySha256 with every checkbox row rebuilt unticked, so a tick or untick alone never reads as a PR-body edit. The rebuild
// also normalizes the spacing around the box, which the tick tool collapses.
export const checkboxNeutralSha256 = (body?: string | null): string => prBodySha256((body ?? "").replace(/\r\n?/g, "\n").split("\n").map((line) => line.replace(CHECKBOX_ROW_RE, "$1$2$3 [ ] $5$6")).join("\n"));

// The checkbox-neutral digests of the recorded pr-body read and, when it has a single same-repository closing reference, of
// that body after the deferral release (ADR 3892) rewrote the reference. The body comes from the digest-keyed file
// write-gate-context retains (`<gate>-<head>.pr-body-<digest12>.md`), which a same-head context rebuild never rewrites. A missing,
// unreadable or non-matching file (its digest differs from the recorded one) throws body_read_unrecorded, so the thread stays
// open. write-gate-context writes the file under the tmp of the checkout it ran in (the reviewed worktree), so each ledger
// checkout's tmp is probed first, then the configured tmpRoot; the error is thrown only when no root holds a matching file. A live body equal to the result carries only the
// tool's own edit, never the judge's PR-body remedy.
export async function readReleasedBodyDigest(
  { repo, pr, gate, tmpRoot }: Omit<Round, "headSha">,
  verdictHead: string,
  digest: string,
  repoRoot: string,
  onUnread?: () => void,
): Promise<string[]> {
  const suffix = prBodyReadSuffix(digest);
  const bodyPaths = [...resolveLedgerCheckouts(repoRoot).map((root: string) => path.resolve(root, buildGateArtifactPath({ repo, pr, gate, headSha: verdictHead, tmpRoot: "tmp", suffix }))), path.resolve(repoRoot, buildGateArtifactPath({ repo, pr, gate, headSha: verdictHead, tmpRoot, suffix }))];
  let text;
  let lastError;
  for (const bodyPath of new Set(bodyPaths)) {
    try {
      const candidate = await readFile(bodyPath, "utf8");
      if (prBodySha256(candidate) !== digest) throw new Error(`${bodyPath} does not match the recorded digest`);
      text = candidate;
      break;
    } catch (err) {
      lastError = err;
      // A digest mismatch carries no code; only a read that fails on an existing file is unread.
      const { code } = err as NodeJS.ErrnoException;
      if (code && code !== "ENOENT") onUnread?.();
    }
  }
  if (text === undefined) {
    throw new Error(`body_read_unrecorded: the pr-body file for digest ${digest.slice(0, 12)} at ${verdictHead} is not readable or does not match in any checkout (${lastError instanceof Error ? lastError.message : String(lastError)}); left open`);
  }
  const local = closingRefs(text, repo).filter((ref: { repo: string }) => ref.repo === "");
  const bodies = local.length === 1 ? [text, releaseClosingRefs(text, { ownRepo: repo, issue: local[0].number, pr })] : [text];
  return bodies.map(checkboxNeutralSha256);
}
