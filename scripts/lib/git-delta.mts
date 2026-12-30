// Shared two-dot changed-files delta seam, extracted from
// resolve-angle-carry-forward.mjs's own captureDeltaChangedFiles so
// spec-context.mjs's `changed-paths` mode (issue 2008 / ADR 0061 AC5) reuses
// the SAME git invocation and isolation flags rather than re-deriving them.
import { execFileSync, spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { decodeGitDiffPathToken } from "@dev-loops/core/analysis/diff-analyzer";
import type { ConfigInput } from "@dev-loops/core/config";
import { gitEnvNoDirOverrides } from "./repo-root.mts";

interface GitResult { code: number; signal?: NodeJS.Signals | null; stdout: string; stderr: string }
interface GitRunOptions { repoRoot?: string; env?: NodeJS.ProcessEnv; spawnImpl?: typeof spawn; timeout?: number }
type RunGit = (args: string[], options: { repoRoot?: string }) => Promise<GitResult>;

// ponytail: a DENYLIST, not an allowlist — the `git diff` call runs via
// execFileSync's argv array (no shell), so `base` cannot inject shell syntax
// and we don't need to enumerate every valid git revision grammar. We reject
// only what is genuinely unsafe or malformed for OUR use, and let `git diff`
// itself resolve validity (a syntactically-allowed but nonexistent ref fails
// closed via the unresolvable-base path). Rejected: empty/whitespace-only; a
// leading "-" (flag-injection shape, never a valid ref); and ".." (ambiguous
// with our own "<base>...HEAD" triple-dot construction). Everything else —
// including HEAD@{upstream}, main@{1}, tag-peel v1.0.0^{commit}, HEAD~3 — is
// accepted.
// Revisit toward an explicit allowlist if `base` ever reaches a shell (or any
// call without execFileSync's no-shell argv guarantee), or if a malformed ref
// shape is found slipping past these checks into `git diff`.
export function normalizeBaseRef(value: unknown): string | null {
  const trimmed = String(value).trim();
  if (trimmed.length === 0 || trimmed.startsWith("-") || trimmed.includes("..")) return null;
  return trimmed;
}

/**
 * Parse `git diff --name-status` output into full repo-relative changed file
 * paths. Handles rename/copy entries (R100 old new, C75 old new) by recording
 * the destination path. Tolerates blank lines and malformed rows.
 */
export function parseChangedFiles(nameStatusOutput: unknown): string[] {
  if (typeof nameStatusOutput !== "string" || nameStatusOutput.length === 0) {
    return [];
  }
  const files = [];
  for (const line of nameStatusOutput.split("\n")) {
    const trimmed = line.replace(/\r$/, "");
    if (trimmed.trim().length === 0) continue;
    const cols = trimmed.split("\t");
    if (cols.length < 2) continue;
    const status = cols[0].trim();
    let dest: string;
    if (/^[RC]\d*$/i.test(status)) {
      // Rename (Rxxx) / copy (Cxxx) entries carry status + old + new paths and
      // must have >= 3 columns; record the new (last) path. A malformed 2-column
      // rename/copy row (e.g. "R100\told-path", missing the new path) is skipped
      // rather than misrecording the OLD path as the changed file.
      if (cols.length < 3) continue;
      dest = cols[cols.length - 1];
    } else {
      dest = cols[1];
    }
    const file = decodeGitDiffPathToken(dest);
    if (file.length > 0) files.push(file);
  }
  return files;
}

/**
 * True when `git diff --name-status` output contains ANY rename (Rxxx) or copy
 * (Cxxx) row. The carry-forward CLI uses this to force the RENAME_ONLY-mapped
 * angles to re-run: `parseChangedFiles` records only a rename's DESTINATION
 * path, so classifying that path alone would miss what the rename itself
 * implicates (a moved doc breaking a link, a moved test/code file shifting
 * scope/contract-surface). Tolerates blank lines and malformed rows.
 */
export function hasRenameEntry(nameStatusOutput: unknown): boolean {
  if (typeof nameStatusOutput !== "string" || nameStatusOutput.length === 0) {
    return false;
  }
  for (const line of nameStatusOutput.split("\n")) {
    const status = line.replace(/\r$/, "").split("\t")[0]?.trim() ?? "";
    if (/^[RC]\d*$/i.test(status)) return true;
  }
  return false;
}

// git-diff isolation flags: pin the name-status output bytes/rename detection
// so the changed-file SET is reproducible regardless of ambient gitconfig.
const GIT_ISOLATION = [
  "-c", "color.ui=false",
  "-c", "core.pager=cat",
  "-c", "diff.renames=true",
  "-c", "core.autocrlf=false",
  "-c", "core.quotePath=false",
];
// The isBaseOnlyMergeSince name diff and the captureMainRelativeChangedFilesSince
// diffs pin --ignore-submodules=none, so an ambient diff.ignoreSubmodules or
// submodule.<name>.ignore never hides a gitlink change from the base-only check.
// captureChangedFilesBetween keeps the unpinned diff.
const GIT_DIFF = [...GIT_ISOLATION, "diff", "--no-ext-diff", "--ignore-submodules=none"];

export function runGitCommand(args: string[], { repoRoot, env = gitEnvNoDirOverrides(), spawnImpl = spawn, timeout }: GitRunOptions = {}): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const child = spawnImpl("git", args, { cwd: repoRoot, env, stdio: ["ignore", "pipe", "pipe"], ...(timeout ? { timeout } : {}) });
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    let stdout = "";
    let stderr = "";
    let spawnError: Error | null = null;
    child.stdout?.on("data", (chunk) => { stdout += stdoutDecoder.write(chunk); });
    child.stderr?.on("data", (chunk) => { stderr += stderrDecoder.write(chunk); });
    child.once("error", (error) => { spawnError = error; });
    child.once("close", (code, signal) => {
      stdout += stdoutDecoder.end();
      stderr += stderrDecoder.end();
      if (spawnError) return reject(spawnError);
      resolve({ code: code ?? 1, signal, stdout, stderr });
    });
  });
}

/**
 * Two-dot changed-files delta between `base` and `head`: the direct tree diff,
 * NOT three-dot (`base...head`, which diffs merge-base(base,head)..head and can
 * omit a file that differs between the two but happens to equal their
 * merge-base under a non-fast-forward advance).
 */
export async function captureChangedFilesBetween({ base, head = "HEAD", repoRoot, runGit = runGitCommand }: { base: string; head?: string; repoRoot: string; runGit?: RunGit }): Promise<{ changedFiles: string[]; hasRename: boolean }> {
  // The ref-shape guard of this module's normalizeBaseRef: reject a leading "-" (flag-injection shape) and
  // ".." (ambiguous with this function's own "<base>..<head>" construction)
  // before either ref reaches `git diff`, so a malformed ref fails closed here
  // rather than being silently misinterpreted by git.
  const normalizedBase = normalizeBaseRef(base);
  const normalizedHead = normalizeBaseRef(head);
  if (!normalizedBase || !normalizedHead) {
    throw new Error("captureChangedFilesBetween requires plausible git refs for base/head (no leading '-', no '..')");
  }
  const range = `${normalizedBase}..${normalizedHead}`;
  const result = await runGit([...GIT_ISOLATION, "diff", "--no-ext-diff", "--name-status", range], { repoRoot });
  if (result.code !== 0) throw new Error(`git diff ${range} failed: ${result.stderr.trim() || `exit ${result.code}`}`);
  return { changedFiles: parseChangedFiles(result.stdout), hasRename: hasRenameEntry(result.stdout) };
}

/**
 * Main-relative INCREMENTAL changed-files delta for carry-forward.
 *
 * The carry-forward decision must reuse the surface reviewers already see. That
 * surface is the PR's OWN change against main — write-gate-context.mjs builds it
 * as `origin/main...HEAD`. The carry-forward touched-surface delta must match:
 * the files changed since the prior reviewed head (`base..head`, two-dot) MINUS
 * files whose head content is already on `mainRef` (already-merged main commits
 * a base-move replays). Equivalently `(base..head) ∩ (mainRef..head)`: a file is
 * kept only when it was BOTH changed since the prior head AND its head blob
 * differs from `mainRef` (genuinely PR-own). `mainRef..head` (two-dot) is exactly
 * "files whose head blob differs from mainRef", so intersecting drops every file
 * that a base-move only integrated from main. Exception: an incremental file
 * that the merged base (`merge-base(base, mainRef)..mainRef`) did not touch stays
 * PR-own even when its head content equals mainRef (a PR-side revert or delete
 * toward main).
 *
 * This deliberately keeps the delta INCREMENTAL, not the absolute
 * `merge-base(mainRef,head)...head` PR diff: an angle untouched since the prior
 * reviewed head stays carried even when the PR touched it in an earlier round.
 *
 * Result semantics:
 * - An integrate-only base-move (every incremental file already on main)
 *   contributes an EMPTY `changedFiles` with `reduced: true` — the caller reads
 *   that (with `deltaComplete`) as "nothing PR-own changed, carry forward".
 * - `incrementalFiles` retains the unreduced base..head paths, including both
 *   rename/copy endpoints, for config-source invalidation.
 * - `hasRename` reflects only renames that SURVIVE the exclusion (a PR-own
 *   rename), so a rename replayed from an already-merged main commit does not
 *   force RENAME_ONLY angles to re-run.
 * - `renameSources` lists the source path of each kept rename or copy (present when `reduced`).
 * - When `mainRef` does not resolve (e.g. origin/main not fetched), the reduction
 *   cannot run: the function FALLS BACK to the plain two-dot `base..head` delta
 *   and returns `reduced: false` so the caller keeps the fail-closed empty-delta
 *   posture (no wrongful carry without the main-relative proof).
 *
 * `base` is the prior reviewed head (head A); `mainRef` is the already-reviewed baseline ref.
 */
export async function captureMainRelativeChangedFilesSince({ base, mainRef = "origin/main", head = "HEAD", repoRoot, runGit = runGitCommand }: { base: string; mainRef?: string; head?: string; repoRoot: string; runGit?: RunGit }): Promise<{ changedFiles: string[]; incrementalFiles: string[]; hasRename: boolean; renameSources?: string[]; reduced: boolean }> {
  const normalizedBase = normalizeBaseRef(base);
  const normalizedHead = normalizeBaseRef(head);
  const normalizedMain = normalizeBaseRef(mainRef);
  if (!normalizedBase || !normalizedHead || !normalizedMain) {
    throw new Error("captureMainRelativeChangedFilesSince requires plausible git refs (no leading '-', no '..')");
  }
  // Incremental delta since the prior reviewed head (two-dot base..head).
  const incRange = `${normalizedBase}..${normalizedHead}`;
  const incResult = await runGit([...GIT_DIFF, "--name-status",incRange], { repoRoot });
  if (incResult.code !== 0) throw new Error(`git diff ${incRange} failed: ${incResult.stderr.trim() || `exit ${incResult.code}`}`);
  const incrementalFiles: string[] = [];
  for (const line of incResult.stdout.split("\n")) {
    const cols = line.replace(/\r$/, "").split("\t");
    if (/^[RC]\d*$/i.test(cols[0]?.trim()) && cols[1]?.trim()) incrementalFiles.push(decodeGitDiffPathToken(cols[1]));
    // `!`: the optional chain above proves that the last column exists.
    if (cols.length >= 2 && cols.at(-1)?.trim()) incrementalFiles.push(decodeGitDiffPathToken(cols.at(-1)!));
  }

  // The main-relative exclusion needs mainRef to resolve. If it does not, fall
  // back to the plain two-dot delta (reduced: false) — never fail the whole
  // decision just because origin/main is absent.
  const mainResolves = await runGit(["rev-parse", "--verify", "--quiet", `${normalizedMain}^{commit}`], { repoRoot });
  if (mainResolves.code !== 0) {
    return { changedFiles: parseChangedFiles(incResult.stdout), incrementalFiles, hasRename: hasRenameEntry(incResult.stdout), reduced: false };
  }

  // Files whose head blob differs from mainRef (two-dot mainRef..head): the
  // PR-own surface. A file already on main at head is byte-identical to main and
  // never appears here, so intersecting removes it.
  const mainRange = `${normalizedMain}..${normalizedHead}`;
  const mainResult = await runGit([...GIT_DIFF, "--name-status",mainRange], { repoRoot });
  if (mainResult.code !== 0) throw new Error(`git diff ${mainRange} failed: ${mainResult.stderr.trim() || `exit ${mainResult.code}`}`);
  const prOwn = new Set(parseChangedFiles(mainResult.stdout));

  // Paths the merged base touched (mergeBase..mainRef, rename endpoints included).
  // A PR-side revert/delete toward main equals main at head, so it is absent from
  // prOwn yet is not a base-side change; it stays PR-own. Unresolved merge-base:
  // baseSide stays null and behavior is unchanged.
  let baseSide: Set<string> | null = null;
  const mb = await runGit(["merge-base", normalizedBase, normalizedMain], { repoRoot });
  if (mb.code === 0 && mb.stdout.trim()) {
    const baseRange = `${mb.stdout.trim()}..${normalizedMain}`;
    const baseResult = await runGit([...GIT_DIFF, "--name-status",baseRange], { repoRoot });
    if (baseResult.code === 0) {
      baseSide = new Set();
      for (const line of baseResult.stdout.split("\n")) {
        for (const c of line.replace(/\r$/, "").split("\t").slice(1)) if (c.trim()) baseSide.add(decodeGitDiffPathToken(c));
      }
    }
  }

  // Keep only incremental entries whose destination path is genuinely PR-own.
  // Parse the name-status per line here (rather than via parseChangedFiles) so a
  // surviving rename entry's R-status is tracked for hasRename.
  const changedFiles: string[] = [];
  const renameSources: string[] = [];
  let hasRename = false;
  for (const line of incResult.stdout.split("\n")) {
    const trimmed = line.replace(/\r$/, "");
    if (trimmed.trim().length === 0) continue;
    const cols = trimmed.split("\t");
    if (cols.length < 2) continue;
    const status = cols[0].trim();
    const isRenameOrCopy = /^[RC]\d*$/i.test(status);
    let dest: string;
    let src = "";
    if (isRenameOrCopy) {
      if (cols.length < 3) continue;
      src = decodeGitDiffPathToken(cols[1]);
      dest = cols[cols.length - 1];
    } else {
      dest = cols[1];
    }
    const file = decodeGitDiffPathToken(dest);
    if (file.length === 0) continue;
    // A file is PR-own when its head path differs from mainRef (present in
    // prOwn). For a rename, EITHER endpoint surviving the main-relative
    // comparison proves the rename is genuinely PR-own, not replayed from an
    // already-merged main commit: the destination differs from main, OR the
    // source's deletion is PR-own. When a PR-own rename lands on a destination
    // path that already exists byte-identical on main, `git diff mainRef..HEAD`
    // reports only the deleted source path (the destination is unchanged vs
    // main), so keying the exclusion on the destination alone would drop the
    // rename, leave `hasRename` false, and wrongly carry the RENAME_ONLY angles
    // — a fail-open. Checking the source too keeps that rename.
    // Adding source membership can only RETAIN renames, never over-exclude: a
    // rename replayed from main has neither endpoint in prOwn and stays dropped.
    const prOwnEntry = prOwn.has(file) || (isRenameOrCopy && src.length > 0 && prOwn.has(src));
    const prSideOnly = baseSide !== null && !baseSide.has(file) && !(src.length > 0 && baseSide.has(src));
    if (!prOwnEntry && !prSideOnly) continue; // already on main at head — exclude
    changedFiles.push(file);
    if (isRenameOrCopy) {
      hasRename = true;
      if (src.length > 0) renameSources.push(src);
    }
  }
  return { changedFiles, incrementalFiles, hasRename, renameSources, reduced: true };
}

/**
 * Capture a diff against the effective `base` for the CLI `--base <ref>` flag
 * (bare branches use a resolvable origin counterpart; explicit remote refs and
 * revision expressions stay unchanged): `git diff
 * --name-status <base>...HEAD` and `git diff <base>...HEAD`, shaped as the
 * `{ nameStatusOutput, diffOutput }` input `resolveDiffScope`
 * expects. Uses execFileSync with an argv array (no shell), so `base` cannot
 * inject shell syntax; `parseWriteGateContextCliArgs` additionally validates it
 * looks like a plausible ref before this runs.
 *
 * Split posture:
 * - the `--name-status` capture is FAIL-CLOSED: it drives scope.changedFiles +
 *   the adjacentCode bundle, so an unresolvable base / non-git-repo throws and
 *   the CLI writes NO artifact (never a silent thin briefing).
 * - the FULL diff capture is BEST-EFFORT: if it fails (output exceeds maxBuffer,
 *   a rendering error, etc.) we warn and return an EMPTY diffOutput. downstream
 *   resolveDiffScope then leaves scope.diffPath null while still populating
 *   changedFiles + adjacentCode; reviewers fall back to re-deriving the diff
 *   (the existing safety net). scope.diffSource stays "base" — it IS a
 *   base-derived bundle, just without the persisted full diff.
 *
 * `maxBuffer` is overridable for tests.
 */
// Isolate diff BYTES from ambient global/system gitconfig so every reviewer is
// seeded with an IDENTICAL neutral bundle (build-once). Shared verbatim with
// check-size-budget.mjs so the two capture paths cannot drift; each caller keeps
// its own runGit stdio and captured views. Why each flag:
// color.ui=false + color.diff=false strip ANSI; core.pager=cat neutralizes a
// configured pager; diff.noprefix=false + diff.mnemonicPrefix=false pin the a/ b/
// prefixes (the --no-ext-diff flag is passed per-call below, NOT here, since
// `-c diff.external=` would make git exec the empty string and die).
// Cross-environment reproducibility: diff.algorithm=myers + diff.context=3
// + core.abbrev=12 + core.autocrlf=false pin the diff body / hunk headers /
// blob-id length / line endings; diff.renames=true additionally pins rename
// DETECTION so a moved-and-edited file stays an R### pair in --name-status
// instead of a D+A pair, keeping the SET of changed names stable across boxes.
// core.quotePath=false pins non-ASCII names; readers decode the names git still quotes.
export const DIFF_ISOLATION_FLAGS = [
  "-c", "color.ui=false",
  "-c", "color.diff=false",
  "-c", "core.pager=cat",
  "-c", "diff.noprefix=false",
  "-c", "diff.mnemonicPrefix=false",
  "-c", "diff.renames=true",
  "-c", "diff.algorithm=myers",
  "-c", "diff.context=3",
  "-c", "core.abbrev=12",
  "-c", "core.autocrlf=false",
  "-c", "core.quotePath=false",
];
export function captureDiffFromBase(base: string, { repoRoot, maxBuffer = 64 * 1024 * 1024, paths = [], twoDot = false, head = "HEAD" }: { repoRoot: string; maxBuffer?: number; paths?: string[]; twoDot?: boolean; head?: string }): { nameStatusOutput: string; diffOutput: string } {
  const pathspec = paths.length > 0 ? ["--", ...paths] : []; // closure round (ADR 0197): only the PR-own files
  const range = twoDot ? [base, head] : [`${base}...${head}`]; // a merged-base tree is no commit, so it diffs two-dot
  const isolation = paths.length > 0 ? ["--literal-pathspecs", ...DIFF_ISOLATION_FLAGS] : DIFF_ISOLATION_FLAGS;
  const runGit = (args: string[]) => execFileSync("git", [...isolation, ...args], { // spawn-timeout:allow local git diff, bounded by maxBuffer; a timeout would add a refusal
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer,
    // See gitEnvNoDirOverrides: without this, an inherited GIT_DIR/GIT_WORK_TREE
    // would resolve this diff against a DIFFERENT repo than the worktree-HEAD guard
    // (assertWorktreeAtHead, below) just validated.
    env: gitEnvNoDirOverrides(),
  });
  // FAIL-CLOSED: --name-status feeds changedFiles + adjacentCode (the bundle's core).
  let nameStatusOutput;
  try {
    nameStatusOutput = runGit(["diff", "--no-ext-diff", "--name-status", ...range, ...pathspec]);
  } catch (err: any) {
    throw new Error(`git diff against --base ${JSON.stringify(base)} failed: ${err?.message ?? err}`);
  }
  // BEST-EFFORT: the full diff only feeds the persisted scope.diffPath; on
  // failure degrade to an empty diffOutput (diffPath becomes null downstream).
  let diffOutput = "";
  try {
    diffOutput = runGit(["diff", "--no-ext-diff", ...range, ...pathspec]);
  } catch (err: any) {
    process.stderr.write(`[gate-context] full-diff capture against --base ${JSON.stringify(base)} failed (continuing without scope.diffPath): ${err?.message ?? err}\n`);
    diffOutput = "";
  }
  return { nameStatusOutput, diffOutput };
}

/**
 * Fail-closed precondition for the CLI `--base` path: verify the CWD git
 * worktree's HEAD equals the caller-declared `--head-sha` BEFORE we resolve a
 * diff from that worktree. `--head-sha` is otherwise just metadata; the diff,
 * changed-file set, and output path all come from whatever worktree the shell
 * CWD happens to be in. Run from the WRONG worktree (a CWD persisted from a
 * prior PR's build), `git diff <base>...HEAD` silently resolves the wrong diff
 * and every fan-out reviewer only fails closed AFTER dispatch on the mislocated
 * bundle. This turns the head SHA into an enforced precondition so the mistake
 * is caught at build time (no artifact written) instead.
 *
 * `headSha` may be abbreviated (7-64 hex, per normalizeHeadSha); the worktree
 * HEAD is the full-length rev-parse output (40 hex for SHA-1, 64 for SHA-256),
 * so accept `headSha` when it is a prefix of that HEAD rather than requiring
 * exact equality.
 *
 * `headSha` is the declared --head-sha (already normalized lowercase).
 */
export function assertWorktreeAtHead(headSha: unknown, { repoRoot }: { repoRoot: string }): void {
  // reviewedWorktreeRoot (below) is the non-throwing sibling used by the briefing evidence.
  // Fail-closed self-guard: the abbreviation prefix-match below (declared must be a
  // prefix of the full-length HEAD) FALSE-ACCEPTS an
  // empty/too-short `headSha` (an empty string is a prefix of every HEAD). The callers
  // validate the SHA first, but re-validate here so this exported boundary stays
  // fail-closed for any importer.
  const declared = String(headSha).trim().toLowerCase();
  if (!/^[0-9a-f]{7,64}$/.test(declared)) {
    throw new Error(
      `assertWorktreeAtHead: headSha ${JSON.stringify(headSha)} is not a 7-64 character hex SHA — refusing to prefix-match against the worktree HEAD (an empty/short value would false-accept).`,
    );
  }
  let actualHead: string;
  try {
    actualHead = execFileSync("git", ["rev-parse", "HEAD"], { // spawn-timeout:allow local rev-parse, no network or prompt
      cwd: repoRoot,
      encoding: "utf8",
      // See gitEnvNoDirOverrides: an inherited GIT_DIR/GIT_WORK_TREE would
      // resolve a DIFFERENT repo than `repoRoot`, so this guard and the diff it
      // gates could pass/fail against two different repos. Scrub both here too.
      env: gitEnvNoDirOverrides(),
    }).trim().toLowerCase();
  } catch (err: any) {
    throw new Error(
      `--base was given but the current working directory (${repoRoot}) is not inside a git worktree (git rev-parse HEAD failed: ${err?.message ?? err}). cd into the PR's worktree — the one checked out at --head-sha ${headSha} — before building its gate context.`,
    );
  }
  // `git rev-parse HEAD` always returns the full-length SHA, so the only valid
  // match is `declared` being a prefix of it. Accepting the reverse direction
  // (declared longer than HEAD) would false-accept a --head-sha whose first
  // chars merely happen to equal HEAD (e.g. a 64-char value vs a SHA-1 HEAD).
  const matches = actualHead.startsWith(declared);
  if (!matches) {
    throw new Error(
      `worktree HEAD ${actualHead} does not match --head-sha ${declared}: the current working directory is the WRONG worktree for this PR, so \`git diff <base>...HEAD\` would resolve the WRONG diff. cd into the worktree checked out at ${declared} and re-run.`,
    );
  }
}

/**
 * Absolute git toplevel of `repoRoot` when its HEAD is the reviewed head, else null.
 * The briefing evidence names a worktree only when verified, never a bare cwd.
 */
export function reviewedWorktreeRoot(headSha: unknown, { repoRoot }: { repoRoot: string }): string | null {
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repoRoot, encoding: "utf8", env: gitEnvNoDirOverrides(), stdio: ["ignore", "pipe", "ignore"] }).trim(); // spawn-timeout:allow local rev-parse, no network or prompt
    const declared = String(headSha).trim().toLowerCase();
    if (!/^[0-9a-f]{7,64}$/.test(declared) || !git("rev-parse", "HEAD").toLowerCase().startsWith(declared)) return null;
    return git("rev-parse", "--show-toplevel");
  } catch {
    return null;
  }
}

/**
 * Base-only merge (ADR 0197): `fromHead` is an ancestor of `head`, every commit in `fromHead..head` that is not already on `mainRef` is a merge,
 * and the main-relative PR-own delta since `fromHead` is empty, so the PR-own patch is unchanged. Reuses
 * {@link captureMainRelativeChangedFilesSince}. The comparison base is the merged base point `merge-base(head, mainRef)`, never the moving
 * `mainRef` tip, so a later base advance cannot misclassify the merge; an unresolved `mainRef` is never base-only. A PR-own file at
 * `fromHead` (`merge-base(fromHead, mergedBase)..fromHead`) that equals the merged base at `head` was discarded by the merge, so it is never base-only, unless the head holds that file byte-identical to `fromHead` (main landed the same change), which is carried.
 */
export async function isBaseOnlyMergeSince({ fromHead, head, mainRef, repoRoot, runGit = runGitCommand }: { fromHead: string; head: string; mainRef: string; repoRoot: string; runGit?: RunGit }): Promise<boolean> {
  const ancestor = await runGit(["merge-base", "--is-ancestor", fromHead, head], { repoRoot });
  if (ancestor.code !== 0) return false;
  const mb = await runGit(["merge-base", head, mainRef], { repoRoot });
  const mergedBase = mb.code === 0 ? mb.stdout.trim() : "";
  if (!mergedBase) return false;
  const nonMerges = await runGit(["rev-list", "--no-merges", "--count", `${fromHead}..${head}`, `^${mergedBase}`], { repoRoot });
  if (nonMerges.code !== 0 || nonMerges.stdout.trim() !== "0") return false;
  const delta = await captureMainRelativeChangedFilesSince({ base: fromHead, mainRef: mergedBase, head, repoRoot, runGit });
  if (!delta.reduced || delta.changedFiles.length !== 0) return false;
  const ownBase = await runGit(["merge-base", fromHead, mergedBase], { repoRoot });
  if (ownBase.code !== 0 || !ownBase.stdout.trim()) return false;
  const names = async (a: string, b: string) => {
    const r = await runGit([...GIT_DIFF, "--no-renames", "--name-only", `${a}..${b}`], { repoRoot });
    return r.code === 0 ? new Set(r.stdout.split("\n").map((l) => decodeGitDiffPathToken(l)).filter(Boolean)) : null;
  };
  const prOwnAtFromHead = await names(ownBase.stdout.trim(), fromHead);
  const prOwnAtHead = await names(mergedBase, head);
  if (!prOwnAtFromHead || !prOwnAtHead) return false;
  // A file the head holds byte-identical to fromHead (main landed the same change) is carried, not discarded.
  const changedSinceFromHead = await names(fromHead, head);
  if (!changedSinceFromHead) return false;
  for (const file of prOwnAtFromHead) if (!prOwnAtHead.has(file) && changedSinceFromHead.has(file)) return false;
  return true;
}

interface GitOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeout?: number;
}

/** Missing refs are expected. A caller-imposed deadline stops the entire search. */
function tryGit(args: string[], { cwd, env, timeout }: GitOptions) {
  try {
    return execFileSync("git", args, { cwd, env: gitEnvNoDirOverrides(env), timeout, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch (error: any) {
    if (timeout && error.code === "ETIMEDOUT") throw error;
    return null;
  }
}

// Last-resort literal when git auto-detection resolves nothing (e.g. no git
// repo at cwd).
const AUTO_DETECT_BASE_BRANCH_FALLBACK = "main";

/**
 * Auto-detect the repo's default branch (bare name) at `cwd`: prefer the
 * remote's advertised default (`origin/HEAD`, works for any branch name), else
 * probe `main`/`master` as a remote-tracking or local ref, else fall back to
 * the literal "main". Every probe is best-effort; a missing/unreadable repo
 * degrades to the literal fallback rather than throwing.
 */
function autoDetectDefaultBranch(options: GitOptions): string {
  const originHead = tryGit(["rev-parse", "--abbrev-ref", "origin/HEAD"], options);
  if (originHead && originHead.startsWith("origin/")) {
    return originHead.slice("origin/".length);
  }
  for (const candidate of ["main", "master"]) {
    if (tryGit(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${candidate}`], options) !== null) return candidate;
    if (tryGit(["rev-parse", "--verify", "--quiet", `refs/heads/${candidate}`], options) !== null) return candidate;
  }
  return AUTO_DETECT_BASE_BRANCH_FALLBACK;
}

/**
 * Resolve the effective base/integration branch (bare name, never
 * `origin/`-prefixed) for worktree creation, PR targeting, and merge-base scope
 * `workflow.baseBranch` is the authoritative override; unset/malformed/
 * empty falls back to auto-detect (origin/HEAD, else main/master, else "main").
 * Throws on an explicit probe timeout. Callers own the `origin/` prefix (worktree creation prepends it;
 * gh/PR base passes the bare name through).
 *
 * @returns bare branch name
 */
export function resolveBaseBranch(config: ConfigInput, { cwd = process.cwd(), env, timeout }: GitOptions = {}) {
  const configured = config?.workflow?.baseBranch;
  if (typeof configured === "string" && configured.trim().length > 0) {
    // A prefix-only value (e.g. "origin/", "refs/heads/") normalizes to empty —
    // treat that as unset and fall through to auto-detect, never return "".
    const bare = normalizeToBareBranch(configured.trim());
    if (bare.length > 0) return bare;
  }
  return autoDetectDefaultBranch({ cwd, env, timeout });
}

/**
 * Reduce a configured base value to a BARE branch name. Callers prepend
 * `origin/` for remote refs, so a configured `origin/main` /
 * `refs/remotes/origin/main` / `refs/heads/main` must be stripped to `main`
 * first — otherwise the worktree base double-prefixes to `origin/origin/main`.
 * A branch name that merely contains a slash (e.g. `spike/vite`) is left intact.
 */
export function normalizeToBareBranch(value: string): string {
  return value
    .replace(/^refs\/remotes\/origin\//, "")
    .replace(/^refs\/heads\//, "")
    .replace(/^origin\//, "");
}
