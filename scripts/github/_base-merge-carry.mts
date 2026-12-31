/**
 * The git inputs of the base-merge carry decision (ADR 0156). The decision is the pure, fail-closed
 * `classifyBaseMergeCarry` seam; any git failure yields a `fallback_full` record.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { classifyBaseMergeCarry } from "@dev-loops/core/loop/base-merge-verdict-carry";

type GitResult = { code: number | null; stdout: Buffer; stderr: string };
type RunGit = (args: string[], options: { repoRoot?: string }) => Promise<GitResult>;

// Pinned raw-byte git runner: the child env is built ONLY from this allowlist, so no ambient GIT_*, HOME, XDG_* or LANG reaches git.
// stdout stays a Buffer; stderr is a string.
export function runPinnedGit(args: string[], { repoRoot }: { repoRoot?: string } = {}) {
  const env = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ATTR_NOSYSTEM: "1", LC_ALL: "C" };
  const r = spawnSync("git", args, { cwd: repoRoot, env, maxBuffer: 1 << 30 });
  if (r.error) throw r.error;
  return Promise.resolve({ code: r.status, stdout: r.stdout, stderr: r.stderr.toString("utf8") });
}

async function git(runGit: RunGit, repoRoot: string | undefined, args: string[], opts = {}) {
  const r = await runGit(args, { repoRoot, ...opts });
  if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr.trim()}`);
  return r.stdout;
}

const lines = (s: Buffer) => s.toString("utf8").split("\n").filter(Boolean);
// Raw tree-entry read: diff-tree --raw compares tree entries only (blob/gitlink oids and modes), so attributes, textconv, diff drivers and diff rendering config never apply.
// --no-abbrev gives full oids; --ignore-submodules=none keeps gitlink changes visible. Returns sorted `path\tmode\toid` (new side) entries.
async function rawEntries(runGit: RunGit, repoRoot: string | undefined, from: string, to: string) {
  const out = (await git(runGit, repoRoot, ["diff-tree", "-r", "--raw", "--no-renames", "--no-abbrev", "--ignore-submodules=none", "-z", from, to])).toString("latin1").split("\0").filter(Boolean);
  const entries: string[] = [];
  for (let i = 0; i < out.length; i += 2) {
    const meta = out[i]!.match(/^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) [A-Z]\d*$/); // cast: `i` is below the length.
    if (!meta || out[i + 1] === undefined) throw new Error("unparseable git diff-tree --raw output");
    entries.push(`${out[i + 1]}\t${meta[2]}\t${meta[4]}`);
  }
  return entries.sort();
}
const entryPath = (e: string) => e.split("\t").slice(0, -2).join("\t");
// Paths whose tree entry (mode or oid) differs between the two PR-own lists.
const prBlobPaths = (before: string[], after: string[]) => {
  const a = new Set(before);
  const b = new Set(after);
  return [...new Set([...a, ...b].filter((e) => !(a.has(e) && b.has(e))).map(entryPath))].sort();
};
// sha256 of the mode lines and the +/- hunk bodies of `git diff -U0 base..head -- path`; header, index and @@ lines
// (the line numbers) are dropped. Binary output has no sound digest and yields null (fail closed).
async function hunkDigest(bareGit: (args: string[]) => Promise<Buffer>, base: string, head: string, filePath: string) {
  const out = (await bareGit(["diff", "-U0", "--no-ext-diff", "--no-textconv", "--no-renames", "--binary", "--ignore-submodules=none", "--diff-algorithm=myers", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", base, head, "--", `:(literal)${filePath}`])).toString("latin1").split("\n");
  // An empty diff means the pathspec matched nothing (a non-ASCII path is latin1-decoded but sent UTF-8 encoded): no sound digest, fail closed.
  if (!out.some((l) => l.startsWith("diff --git "))) return null;
  const start = out.findIndex((l) => l.startsWith("@@ "));
  const header = start === -1 ? out : out.slice(0, start);
  if (header.some((l) => l.startsWith("Binary files ") || l === "GIT binary patch")) return null;
  const kept = [...header.filter((l) => /^(old|new|deleted file|new file) mode /.test(l)), ...(start === -1 ? [] : out.slice(start).filter((l) => /^[-+\\]/.test(l)))];
  return createHash("sha256").update(kept.join("\n")).digest("hex");
}
// Path bytes are decoded as latin1 (one-to-one), so distinct non-UTF-8 paths stay distinct.
// A criss-cross history has several merge bases; any ambiguity fails closed.
async function singleMergeBase(runGit: RunGit, repoRoot: string | undefined, baseRef: string, head: string) {
  const bases = lines(await git(runGit, repoRoot, ["merge-base", "--all", baseRef, head]));
  if (bases.length !== 1) throw new Error(`expected exactly one merge base, got ${bases.length}`);
  return bases[0]!; // cast: the length is 1.
}

/** `onUnread` runs when git does not start or a git command fails; exit 1 of `merge-base` is an answer. */
export async function computeBaseMergeCarry({ prevHead, headSha, baseRef, repoRoot, runGit: run = runPinnedGit, onUnread }: { prevHead: string; headSha: string; baseRef: string; repoRoot?: string; runGit?: RunGit; onUnread?: () => void }) {
  const runGit: RunGit = async (args, options) => {
    const r = await run(args, options).catch((error) => { onUnread?.(); throw error; });
    if (r.code !== 0 && (r.code !== 1 || args[0] !== "merge-base")) onUnread?.();
    return r;
  };
  try {
    const anc = await runGit(["merge-base", "--is-ancestor", prevHead, headSha], { repoRoot });
    if (anc.code === 1) throw new Error("prev-head is not an ancestor of head-sha");
    if (anc.code !== 0) throw new Error(`git merge-base --is-ancestor failed: ${anc.stderr.trim()}`);
    const mbA = await singleMergeBase(runGit, repoRoot, baseRef, prevHead);
    const mbB = await singleMergeBase(runGit, repoRoot, baseRef, headSha);
    const prBlobsBefore = await rawEntries(runGit, repoRoot, mbA, prevHead);
    const prBlobsAfter = await rawEntries(runGit, repoRoot, mbB, headSha);
    const baseDeltaPaths = (await rawEntries(runGit, repoRoot, mbA, mbB)).map(entryPath);
    // A merge commit's combined diff (--cc) is non-empty only when the merge hand-resolved something.
    // Check every merge commit on the PR branch line (--first-parent) in prevHead..headSha; merges that arrived from the base side are not the PR's own.
    let conflictResolutionHunks = false;
    const resolutionPaths = new Set<string>();
    const resolutionMerges: string[] = [];
    // Object.fromEntries below: a plain {} would turn a file named __proto__ into a prototype, not an own key.
    const digestEntries: [string, { before: string | null; after: string | null }][] = [];
    const merges = lines(await git(runGit, repoRoot, ["rev-list", "--merges", "--first-parent", `${prevHead}..${headSha}`]));
    const changedPaths = prBlobPaths(prBlobsBefore, prBlobsAfter);
    if (merges.length > 0 || changedPaths.length > 0) {
      // --cc and diff honor -diff/binary attributes, and .git/info/attributes cannot be switched off in the repo.
      // Read the objects through a throwaway bare git dir (alternates) that has no attribute files.
      const objects = (await git(runGit, repoRoot, ["rev-parse", "--path-format=absolute", "--git-path", "objects"])).toString("utf8").trim();
      const bare = await mkdtemp(path.join(os.tmpdir(), "bmc-cc-"));
      try {
        await git(runGit, repoRoot, ["init", "-q", "--bare", bare]);
        await writeFile(path.join(bare, "objects", "info", "alternates"), `${objects}\n`);
        const bareGit = (args: string[]) => git(runGit, repoRoot, ["--git-dir", bare, "-c", "core.attributesFile=/dev/null", ...args]);
        for (const merge of merges) {
          // --name-only would list every file both parents changed; only files with combined hunks were hand-resolved.
          const patch = (await bareGit(["-c", "core.quotePath=false", "diff-tree", "--cc", "--no-ext-diff", "--no-color", "--format=", merge])).toString("latin1");
          if (patch.trim() === "") continue;
          conflictResolutionHunks = true;
          resolutionMerges.push(merge);
          for (const line of patch.split("\n")) {
            if (!line.startsWith("diff --cc ")) continue;
            // A quoted path (control character or quote in the name) has no sound plain form: fail closed.
            if (line.startsWith('diff --cc "')) throw new Error("quoted path in combined diff");
            resolutionPaths.add(line.slice("diff --cc ".length));
          }
        }
        // Config-independent same-file method (issue 3284): a sha256 of the PR's own -U0 hunk bodies per changed file,
        // so a base edit that only shifts line numbers leaves the digest equal. No patch-id, no context lines.
        for (const p of changedPaths) {
          digestEntries.push([p, { before: await hunkDigest(bareGit, mbA, prevHead, p), after: await hunkDigest(bareGit, mbB, headSha, p) }]);
        }
      } finally { await rm(bare, { recursive: true, force: true }); }
    }
    return classifyBaseMergeCarry({
      sourceHead: prevHead, newHead: headSha, prBlobsBefore, prBlobsAfter,
      baseDeltaPaths, conflictResolutionHunks, resolutionPaths: [...resolutionPaths].sort(), resolutionMerges, prHunkDigests: Object.fromEntries(digestEntries),
    });
  } catch (error) {
    // cast: the classifier refuses a missing fact, and `detectionError` alone selects `fallback_full`.
    return classifyBaseMergeCarry({ sourceHead: prevHead, newHead: headSha, detectionError: error instanceof Error ? error.message : String(error) } as Parameters<typeof classifyBaseMergeCarry>[0]);
  }
}
