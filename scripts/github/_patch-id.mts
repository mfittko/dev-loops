import { execFileSync } from "node:child_process";
import type { ExecFileSyncOptions } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os, { tmpdir } from "node:os";
import path from "node:path";

/** The pinned diff and the scratch git that `withPinnedDiff` passes to its callback. */
export interface PinnedDiff {
  diff: (extra?: string[], paths?: string[], options?: { headAttributes?: boolean }) => Buffer;
  git: (args: string[], opts?: ExecFileSyncOptions) => string | Buffer;
}

// Every inherited GIT_* key can redirect or reshape a git call (GIT_LITERAL_PATHSPECS empties a `:(literal)` diff).
export const scrubGitEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith("GIT_")));

/**
 * Run `use({ diff, git })` against the diff of `base...head` with pinned options, so the output is a function of the commits only.
 * `diff(extra, paths, { headAttributes })` returns the diff bytes as a Buffer; `git` runs git in the same scratch environment. Throws on any git error.
 * The scratch git dir reads the repo's objects only, so no replace ref, graft, attributes file or config of the checkout reaches the diff.
 */
export function withPinnedDiff<T>({ base, head, repoRoot, timeout = 120_000 }: { base: string; head: string; repoRoot: string; timeout?: number }, use: (pinned: PinnedDiff) => T): T {
  let scratch: string | null = null;
  try {
    const env = { ...scrubGitEnv(process.env), GIT_ATTR_NOSYSTEM: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: os.devNull, GIT_ADVICE: "0", GIT_TERMINAL_PROMPT: "0" };
    const inRepo = (args: string[]) => execFileSync("git", args, { cwd: repoRoot, env, timeout, encoding: "utf8", stdio: "pipe" }).trim();
    const [baseSha, headSha] = [base, head].map((rev) => inRepo(["rev-parse", "--verify", `${rev}^{commit}`]));
    // Resolved in the checkout because only it knows a shallow boundary; no merge base throws.
    const mergeBase = inRepo(["merge-base", baseSha, headSha]);
    const objects = inRepo(["rev-parse", "--path-format=absolute", "--git-path", "objects"]);
    // A scratch git dir over the repo's objects has no info/attributes, which --attr-source cannot override. With `headAttributes`, attributes then come from the head tree only (ADR 0279); --attr-source needs git 2.41, so a caller that does not need it leaves it off and no attributes are read.
    scratch = mkdtempSync(path.join(tmpdir(), "patch-id-"));
    execFileSync("git", ["init", "-q", "--bare", "--template=", scratch], { cwd: repoRoot, env, timeout, stdio: "pipe" }); // --template= keeps a global init.templateDir from seeding info/attributes
    // No ambient config reaches the diff: global and system files are off and scrubGitEnv dropped every GIT_CONFIG_* entry.
    const scratchEnv = { ...env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_DIR: scratch, GIT_ALTERNATE_OBJECT_DIRECTORIES: objects };
    // cast: `mkdtempSync` set `scratch` above.
    const git = (args: string[], opts?: ExecFileSyncOptions) => execFileSync("git", args, { cwd: scratch!, env: scratchEnv, timeout, maxBuffer: 512 * 1024 * 1024, stdio: "pipe", ...opts });
    const diff = (extra: string[] = [], paths: string[] = [], { headAttributes = false } = {}) => git([...(headAttributes ? [`--attr-source=${headSha}`] : []), "-c","core.attributesFile=/dev/null", "-c", "core.precomposeunicode=false", "-c", "core.quotePath=true", "-c", "diff.interHunkContext=0", "-c", "diff.indentHeuristic=true", "-c", "diff.suppressBlankEmpty=false", "diff", "-U3", "--submodule=short", "--ignore-submodules=none", "--no-color", "--no-ext-diff", "--no-textconv", "--binary", "--no-renames", "--diff-algorithm=myers", "--src-prefix=a/", "--dst-prefix=b/", ...extra, mergeBase, headSha!, "--", ...paths]) as Buffer; // cast: no encoding is set, and both revisions resolved.
    return use({ diff, git });
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
}

// The verbatim patch-id of origin/<base>...<head> (whitespace and binary changes count), or null on any error (fail closed to head-only approval).
// The diff pins context (-U3 binds line position), prefixes, renames, algorithm and quoting, and stays a Buffer so no byte is lost.
export function defaultComputePatchId({ base, head, repoRoot }: { base: string; head: string; repoRoot: string }): string | null {
  try {
    return withPinnedDiff({ base, head, repoRoot }, ({ diff, git }) =>
      (git(["patch-id", "--verbatim"], { input: diff([], [], { headAttributes: true }), encoding: "utf8" }) as string).trim().split(/\s+/)[0] || null); // cast: the utf8 encoding gives a string.
  } catch {
    return null;
  }
}

// The patch-id counts only when the head contains the base tip (ADR 0279); any git error or a head that lacks the base tip yields null (head-only approval).
export function computePatchIdWhenIntegrated({ base, head, repoRoot, computePatchId = defaultComputePatchId }: { base: string; head: string; repoRoot: string; computePatchId?: typeof defaultComputePatchId }) {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", base, head], { cwd: repoRoot, env: scrubGitEnv(process.env), stdio: "ignore" });
    return computePatchId({ base, head, repoRoot });
  } catch {
    return null;
  }
}
