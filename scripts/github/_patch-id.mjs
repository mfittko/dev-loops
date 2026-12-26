import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os, { tmpdir } from "node:os";
import path from "node:path";

const scrubGitEnv = (env) => ({ ...env, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_COMMON_DIR: undefined, GIT_DIFF_OPTS: undefined });

/**
 * Run `use({ diff, git })` against the diff of `base...head` with pinned options, so the output is a function of the commits only.
 * `diff(extra, paths)` returns the diff bytes as a Buffer; `git` runs git in the same scratch environment. Throws on any git error.
 * The scratch git dir reads the repo's objects only, so no replace ref, graft, attributes file or config of the checkout reaches the diff.
 */
export function withPinnedDiff({ base, head, repoRoot, timeout = 120_000 }, use) {
  let scratch = null;
  try {
    const env = { ...scrubGitEnv(process.env), GIT_ATTR_NOSYSTEM: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: os.devNull, GIT_ADVICE: "0", GIT_TERMINAL_PROMPT: "0" };
    const inRepo = (args) => execFileSync("git", args, { cwd: repoRoot, env, timeout, encoding: "utf8", stdio: "pipe" }).trim();
    const [baseSha, headSha] = [base, head].map((rev) => inRepo(["rev-parse", "--verify", `${rev}^{commit}`]));
    const objects = inRepo(["rev-parse", "--path-format=absolute", "--git-path", "objects"]);
    // A scratch git dir over the repo's objects has no info/attributes, which --attr-source cannot override; attributes then come from the head tree only (ADR 0279).
    scratch = mkdtempSync(path.join(tmpdir(), "patch-id-"));
    execFileSync("git", ["init", "-q", "--bare", "--template=", scratch], { cwd: repoRoot, env, timeout, stdio: "pipe" }); // --template= keeps a global init.templateDir from seeding info/attributes
    // No ambient config reaches the diff: global and system files are off and every GIT_CONFIG_PARAMETERS / GIT_CONFIG_COUNT / GIT_CONFIG_KEY_n / GIT_CONFIG_VALUE_n entry is dropped.
    const ambient = Object.fromEntries(Object.entries(env).filter(([key]) => !/^GIT_CONFIG_(PARAMETERS|COUNT|KEY_\d+|VALUE_\d+)$/.test(key)));
    const scratchEnv = { ...ambient, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_DIR: scratch, GIT_ALTERNATE_OBJECT_DIRECTORIES: objects };
    const git = (args, opts) => execFileSync("git", args, { cwd: scratch, env: scratchEnv, timeout, maxBuffer: 512 * 1024 * 1024, stdio: "pipe", ...opts });
    const diff = (extra = [], paths = []) => git([`--attr-source=${headSha}`, "-c", "core.attributesFile=/dev/null", "-c", "core.quotePath=true", "-c", "diff.interHunkContext=0", "-c", "diff.indentHeuristic=true", "-c", "diff.suppressBlankEmpty=false", "diff", "-U3", "--submodule=short", "--ignore-submodules=none", "--no-color", "--no-ext-diff", "--no-textconv", "--binary", "--no-renames", "--diff-algorithm=myers", "--src-prefix=a/", "--dst-prefix=b/", ...extra, `${baseSha}...${headSha}`, "--", ...paths]);
    return use({ diff, git });
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
}

// The verbatim patch-id of origin/<base>...<head> (whitespace and binary changes count), or null on any error (fail closed to head-only approval).
// The diff pins context (-U3 binds line position), prefixes, renames, algorithm and quoting, and stays a Buffer so no byte is lost.
export function defaultComputePatchId({ base, head, repoRoot }) {
  try {
    return withPinnedDiff({ base, head, repoRoot }, ({ diff, git }) =>
      git(["patch-id", "--verbatim"], { input: diff(), encoding: "utf8" }).trim().split(/\s+/)[0] || null);
  } catch {
    return null;
  }
}

// The patch-id counts only when the head contains the base tip (ADR 0279); any git error or a head that lacks the base tip yields null (head-only approval).
export function computePatchIdWhenIntegrated({ base, head, repoRoot, computePatchId = defaultComputePatchId }) {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", base, head], { cwd: repoRoot, env: scrubGitEnv(process.env), stdio: "ignore" });
    return computePatchId({ base, head, repoRoot });
  } catch {
    return null;
  }
}
