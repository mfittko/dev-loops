// Merge precondition `operator_path_commit` (skills/docs/merge-preconditions.md item 18): the operator approves the final hook diff of a PR.
import { isUtf8 } from "node:buffer";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  approvalKeyPresent, ASK_APPROVAL_KEY_RECOVERY, buildHookDiffQuestion, hookDiffPath, HOOK_DIFF_OPTIONS_TEXT, readHookDiffGrant,
} from "@dev-loops/core/github/ask-merge-approval";
import { verifyFreshHumanApproval } from "@dev-loops/core/loop/merge-approval";
import { CLAUDE_SESSION_GRANT_ROUTE } from "@dev-loops/core/loop/review-round-cap";
import { scrubGitEnv, withPinnedDiff } from "./_patch-id.mts";

export const OPERATOR_PATH_CONTROL_RECOVERY = "the lane removes the control or invisible format character from the listed file or path (only tab and newline are allowed in file text) or saves the file as UTF-8, commits, pushes, re-runs the gate round at the new head, then runs the merge wrapper again; when the head no longer holds the character and only the base version does, no push clears this refusal, so the operator reviews the PR and merges it by hand";
export const OPERATOR_PATH_EVALUATION_RECOVERY = "call the merge wrapper again; when the same refusal repeats, hand it back";

const GIT_TIMEOUT_MS = 30_000;
type DiffRange = { base: string; head: string; repoRoot: string };
// Every control, format, default-ignorable (Hangul filler, variation selector), line and paragraph separator character except tab and newline.
const CONTROL_RE = /(?![\t\n])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;

// Unicode case folding (`iu`): a case variant checks out into the same file on a case-insensitive file system.
const PROTECTED_RE = /^(?:scripts\/github\/(?:merge-pr|_merge-post-steps|_merge-evidence-run|_merge-copilot-disposition)\.m[jt]s$|\.claude\/hooks(?:\/|$))/iu;

/** The protected paths of the net diff and its bytes; `bytes` is null when a path is not UTF-8 and cannot be named to git. */
function readHookDiff({ base, head, repoRoot }: DiffRange): { paths: string[]; bytes: Buffer | null } {
  return withPinnedDiff({ base, head, repoRoot, timeout: GIT_TIMEOUT_MS }, ({ diff }: { diff: (flags: string[], paths?: string[]) => Buffer }) => {
    // latin1 keeps every byte of a name. A name that is not UTF-8 is matched as latin1, where only ASCII letters fold onto these paths.
    const raw = diff(["--name-only", "-z"]).toString("latin1").split("\0").map((n: string) => Buffer.from(n, "latin1"))
      .filter((n: Buffer) => PROTECTED_RE.test(n.toString(isUtf8(n) ? "utf8" : "latin1")));
    const paths = raw.map((n: Buffer) => n.toString("utf8"));
    if (paths.length === 0 || !raw.every((n: Buffer) => isUtf8(n))) return { paths, bytes: null };
    // --full-index binds the whole old and new content. --text keeps content with a NUL byte from showing as a binary blob; no `.gitattributes` is read here.
    return { paths, bytes: diff(["--full-index", "--text"], paths.map((p: string) => `:(literal)${p}`)) };
  });
}

/** Write the bytes that the digest covers to the diff file; a partial file fails the answer-time digest check. */
export function writeProposalDiffFile({ diffFile, diffBytes }: { diffFile: string; diffBytes: Buffer }) {
  fs.mkdirSync(path.dirname(diffFile), { recursive: true });
  fs.rmSync(diffFile, { force: true }); // replace a symlink at the path instead of writing through it
  fs.writeFileSync(diffFile, diffBytes, { flag: "wx" }); // exclusive create refuses an entry that reappears after the removal
}

// The main checkout holds the diff file, because the ask hook reads it there. An inherited GIT_DIR would name another repository.
const mainCheckoutOf = (repoRoot: string) => path.dirname(execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
  cwd: repoRoot, env: scrubGitEnv(process.env), encoding: "utf8", timeout: GIT_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"],
}).trim());

// A path with a control character must not reach the terminal raw.
const quote = (p: string) => JSON.stringify(p).replace(new RegExp(CONTROL_RE, "gu"), (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`); // cast: a match holds a code point.

/**
 * Returns null, or `{ reason, recovery }`. Null when the net diff base...head holds no protected path, when a signed record holds the
 * digest of that diff, or, on a host without the hook key, when `approval` is a fresh operator approval of the merge. A git failure or
 * timeout is a refusal. `approval` is `{ approvedBy, currentPatchId, reviews, comments }`.
 */
export function resolveOperatorPathRefusal({ base, head, repoRoot, repo, pr, approval = {}, env = process.env, readDiff = readHookDiff }: DiffRange & { repo: string; pr: number; approval?: Partial<Parameters<typeof verifyFreshHumanApproval>[0]>; env?: NodeJS.ProcessEnv; readDiff?: typeof readHookDiff }) {
  try {
    const { paths, bytes } = readDiff({ base, head, repoRoot });
    if (paths.length === 0) return null;
    if (bytes?.length === 0) throw new Error("the diff of the listed protected paths is empty");
    const listed = `operator-owned paths in ${base}...${head}: ${paths.map(quote).join(", ")}`;
    if (bytes === null || !isUtf8(bytes) || CONTROL_RE.test(bytes.toString("utf8")) || paths.some((p: string) => CONTROL_RE.test(p) ||/[\t\n]/.test(p))) {
      return { reason: `${listed}; the hook diff is not valid UTF-8 or holds a control or invisible format character that the operator cannot see`, recovery: OPERATOR_PATH_CONTROL_RECOVERY };
    }
    const digest = createHash("sha256").update(bytes).digest("hex");
    const grant = readHookDiffGrant({ repo, pr, digest }, env);
    if (grant.granted) return null;
    const keyless = !approvalKeyPresent(env);
    if (keyless && verifyFreshHumanApproval({ ...approval, currentHeadSha: head }).satisfied) return null;
    const diffFile = path.join(mainCheckoutOf(repoRoot), hookDiffPath(digest));
    writeProposalDiffFile({ diffFile, diffBytes: bytes });
    const ask = `ask the operator \`${buildHookDiffQuestion({ repo, pr, digest })}\` with ${HOOK_DIFF_OPTIONS_TEXT}, in its own AskUserQuestion call, and tell the operator to open ${diffFile} first; after a Yes, run the merge wrapper again; after a No, report the blocker and do not ask again (HOOK-DIFF-ASK-APPROVAL). ${CLAUDE_SESSION_GRANT_ROUTE}`;
    const keylessExit = keyless ? `. On this host without the hook key, a fresh operator approval of the merge at this head or patch-id also satisfies this check: an APPROVED review by the operator on head ${head}, or an operator comment \`approve merge ${head}\`; a standing authorization does not` : "";
    const keyExit = grant.keyProblem ? `${ASK_APPROVAL_KEY_RECOVERY} After the key fix, run the merge wrapper again. For the hook diff, do not ask the merge approval question; ` : "";
    return {
      reason: `${listed}; diff file ${diffFile}; no signed approval of this hook diff${grant.keyProblem ? ` can be read (${grant.keyProblem})` : ""}`,
      recovery: `${keyExit}${ask}${keylessExit}`,
    };
  } catch (error) {
    return { reason: `the operator path commits could not be evaluated: ${error instanceof Error ? error.message : String(error)}`, recovery: OPERATOR_PATH_EVALUATION_RECOVERY };
  }
}
