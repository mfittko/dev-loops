// GENERATED from packages/core/src/github/ask-hook-commit.mjs by scripts/claude/generate-claude-assets.mjs — do not edit; edit the source and regenerate.
/**
 * Ask-dialog hook commit (HOOK-COMMIT-ASK-APPROVAL, ADR 4002). The operator reviews one proposed
 * diff of `.claude/hooks/` and the merge wrapper in the ask dialog. A `Yes` makes the Claude PostToolUse hook commit
 * exactly that diff through a temporary index and a conditional ref update. The commit is the
 * durable outcome: it writes no record, key or trailer. Only node: imports, so the hook bundle
 * vendors this file unchanged. The ADR 0315 limits apply unchanged: a process that bypasses the
 * hooks can still answer for the operator.
 */
import { isUtf8 } from "node:buffer";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const HOOK_COMMIT_SUBJECT = "chore(hooks): commit operator-approved hook diff";
const PROPOSED_PATHS = [".claude/hooks", "scripts/github/merge-pr.mjs"]; // the only pathspecs a proposal covers
const PROPOSED_NAMES = [`${PROPOSED_PATHS[0]}/`, PROPOSED_PATHS[1]];
const GIT_TIMEOUT_MS = 30_000;
const SCAN_TIMEOUT_MS = 120_000;
const MAX_BUFFER = 64 * 1024 * 1024;
const LANE_RE = /^(?:issue|pr)-[1-9]\d{0,14}$/u;
const SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const QUESTION_RE = /^Approve hook commit for (\S+) lane (\S+) on branch (\S+) at parent ([0-9a-f]{40}) with diff (sha256:[0-9a-f]{64})\?$/u;
const CONTROL_RE = /(?![\t\n])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u; // every control, format, default-ignorable (Hangul filler, variation selector), line and paragraph separator character except tab and newline
const OPTION_DESCRIPTIONS = { Yes: "Commit this hook diff", No: "Do not commit" };
// The Yes description is this text, a blank line, then the canonical proposal: the dialog shows descriptions, and some builds refuse an option `preview` (ADR 4002 amendment).
const YES_PREFIX = `${OPTION_DESCRIPTIONS.Yes}\n\n`;
const PROPOSE = "dev-loops-run --repo-root <checkout> cli/index.mjs loop hook-commit-proposal --lane <kind>-<n>";
export const SCRIPT_ROUTE = `Without the Claude Code ask dialog (Pi, Codex, or a dialog the harness refuses) the commit is an operator action: operator: review the --lane output, then run --commit <digest> in a terminal (\`${PROPOSE} --commit <digest>\`).`;
const SCANNER_MISSING_RECOVERY = `operator: review the --lane diff of the proposal, then commit the listed paths with a plain \`git commit\` in the lane worktree, with the subject "${HOOK_COMMIT_SUBJECT}". The paths stay uncommitted and fail-closed until then.`;
export const HOOK_COMMIT_STALE_RECOVERY = `Recovery: the proposal changed after it was shown. Run \`${PROPOSE}\` again and ask the printed question once.`;

/** A refusal with a stable code and the recovery step that follows it. */
export class HookCommitRefusal extends Error {
  constructor(code, message, recovery) {
    super(message);
    this.code = code;
    this.recovery = recovery;
  }
}

const childEnv = (extra = {}) => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))), ...extra });
// LC_ALL=C keeps git's error text English; proposalIn matches it.
const git = (cwd, args, env = {}) => execFileSync("git", args, { cwd, env: childEnv({ LC_ALL: "C", ...env }),timeout: GIT_TIMEOUT_MS, maxBuffer: MAX_BUFFER, stdio: ["ignore", "pipe", "pipe"] });
const gitText = (cwd, args, env) => git(cwd, args, env).toString("utf8").trim();
const firstLine = (error) => String(error?.stderr?.toString?.().trim() || error?.message || error).split("\n")[0];

/** The main checkout of the repository that holds `cwd` (a main checkout or any linked worktree). */
export function resolveMainCheckout(cwd) {
  return path.dirname(gitText(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]));
}

/** True when `git check-ref-format --branch` accepts the name. */
export function isValidBranchName(name) {
  if (typeof name !== "string" || name === "") return false;
  try { git(process.cwd(), ["check-ref-format", "--branch", name]); return true; } catch { return false; }
}

export const buildHookCommitQuestion = ({ repo, lane, branch, parentSha, digest }) => `Approve hook commit for ${repo} lane ${lane} on branch ${branch} at parent ${parentSha} with diff ${digest}?`;

/** The bound facts of a question that equals the template exactly, else null. */
export function parseHookCommitQuestion(text) {
  const m = typeof text === "string" ? QUESTION_RE.exec(text) : null;
  if (!m) return null;
  const facts = { repo: m[1], lane: m[2], branch: m[3], parentSha: m[4], digest: m[5] };
  if (!SLUG_RE.test(facts.repo) || facts.repo.split("/").some((s) => s === "." || s === "..") || !LANE_RE.test(facts.lane)) return null;
  return buildHookCommitQuestion(facts) === text ? facts : null;
}

/** The diff file of a proposal, named by the real main checkout path, the lane and the digest. */
const diffFilePath = (mainCheckout, lane, digest) => path.join(fs.realpathSync(mainCheckout), "tmp", "hook-commit-proposals", `${lane}-${digest.slice("sha256:".length)}.diff`);

/** The canonical proposal text. The `Yes` description holds it after a fixed prefix; the hook recomputes it and compares byte for byte. The diff itself lives in `diffFile`. */
export function buildHookCommitPreview({ repo, lane, branch, parentSha, digest, paths, diffFile }) {
  return `Repository: ${repo}\nLane: ${lane}\nBranch: ${branch}\nParent: ${parentSha}\nDigest: ${digest}\nPaths:\n${paths.map((p) => `- ${p}`).join("\n")}\n\nDiff file: ${diffFile}`;
}

function laneContext(mainCheckout, lane) {
  if (typeof lane !== "string" || !LANE_RE.test(lane)) throw new HookCommitRefusal("lane_not_found", `lane ${JSON.stringify(lane)} is not <kind>-<n> with kind issue or pr`, "Pass --lane issue-<n> or --lane pr-<n>.");
  const worktree = path.join(mainCheckout, "tmp", "worktrees", "dev-loops", lane);
  const notFound = new HookCommitRefusal("lane_not_found", `no lane worktree at ${worktree}`, "Create the worktree with scripts/loop/ensure-worktree.mjs, or pass the lane the worker used.");
  let branch;
  let repoSlug;
  try {
    if (fs.realpathSync(gitText(worktree, ["rev-parse", "--path-format=absolute", "--git-common-dir"])) !== fs.realpathSync(path.join(mainCheckout, ".git"))) throw notFound;
    repoSlug = /[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/u.exec(gitText(worktree, ["remote", "get-url", "origin"]))?.[1];
  } catch (error) {
    throw error instanceof HookCommitRefusal ? error : notFound;
  }
  if (!repoSlug) throw new HookCommitRefusal("lane_not_found", "the origin remote has no owner/name slug", "Set the origin remote to the GitHub repository.");
  try { branch = gitText(worktree, ["symbolic-ref", "-q", "--short", "HEAD"]); } catch (error) {
    // `symbolic-ref -q` exits 1 on a detached HEAD; any other failure is not a detached HEAD.
    if (error?.status !== 1) throw new HookCommitRefusal("branch_unreadable", `git could not read the lane branch (${firstLine(error)})`, "Retry once. If it repeats, check the lane worktree with `git status`.");
    branch = null;
  }
  // commit-tree and update-ref skip the pre-commit guard, so this is the only default-branch check: fail closed without origin/HEAD.
  let defaultBranch;
  try { defaultBranch = gitText(worktree, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]).replace(/^origin\//u, ""); } catch {
    throw new HookCommitRefusal("branch_refused", "git cannot read the default branch (refs/remotes/origin/HEAD is missing)", "Run `git remote set-head origin --auto` in the main checkout, then run the proposal again.");
  }
  if (!branch || ["main", "master", defaultBranch].includes(branch)) {
    throw new HookCommitRefusal("branch_refused", `the lane is on ${branch ? `the default branch ${branch}` : "a detached HEAD"}`, "Check out the lane feature branch before the hook diff is proposed.");
  }
  return { worktree, branch, repo: repoSlug, lane, mainCheckout };
}

/** Run `fn(env)` with a randomly named temporary index; the real index is never touched. */
function withTempIndex(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "devloops-hook-commit-"));
  try { return fn({ GIT_INDEX_FILE: path.join(dir, "index") }); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

// The proposed tree is parent plus the worktree content of every proposed path. Staged changes elsewhere never enter it.
function proposalIn(ctx, env) {
  const { worktree } = ctx;
  const parentSha = gitText(worktree, ["rev-parse", "HEAD"]);
  git(worktree, ["read-tree", parentSha], env);
  // One `git add` per pathspec: a single call with an unmatched path (no merge wrapper) stages nothing.
  for (const spec of PROPOSED_PATHS) {
    try { git(worktree, ["add", "-A", "--", spec], env); } catch (error) {
      if (!String(error?.stderr).includes("did not match any files")) throw error;
    }
  }
  const tree = gitText(worktree, ["write-tree"], env);
  const names = git(worktree, ["diff-tree", "-r", "--name-only", "--no-renames", "-z", parentSha, tree]).toString("utf8").split("\0").filter(Boolean).sort();
  // A hook killed between update-ref and the index reset leaves the real index at the parent content: a staged revert.
  // Only a proposed path whose index entry equals HEAD~1 while HEAD differs counts, and only right after a hook commit; a staged edit does not.
  if (git(worktree, ["log", "-1", "--no-show-signature", "--format=%s", "HEAD"]).toString("utf8").trim() === HOOK_COMMIT_SUBJECT) {
    const blob = (spec) => { try { return gitText(worktree, ["rev-parse", "--verify", "-q", spec]); } catch { return ""; } };
    const reverted = gitText(worktree, ["diff", "--cached", "--name-only", "-z", "HEAD", "--", ...PROPOSED_PATHS]).split("\0").filter(Boolean).sort().filter((n) => blob(`:${n}`) === blob(`HEAD~1:${n}`));
    if (reverted.length > 0) throw new HookCommitRefusal("index_revert_staged", `the real index holds ${reverted.join(", ")} at the parent content, which would revert the committed hook change`, `Run \`git reset -q -- ${reverted.map((n) => `'${n.replaceAll("'", "'\\''")}'`).join(" ")}\` in the lane worktree, then resume the lane.`);
  }
  if (names.length === 0) throw new HookCommitRefusal("no_hook_changes", `the lane has no change under ${PROPOSED_NAMES.join(" or ")}`, "Resume the lane: the hook diff is already committed or was never made.");
  const diff = git(worktree, ["diff-tree", "-r", "-p", "--binary", "--full-index", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", parentSha, tree]);
  // Decoding turns an invalid byte such as a lone C1 CSI into U+FFFD, which CONTROL_RE passes, while the diff file keeps the raw byte.
  if (!isUtf8(diff)) throw new HookCommitRefusal("control_characters", "the hook diff is not valid UTF-8, so a byte in it could act as a terminal control character", "Save the hook file as UTF-8, then run the proposal again.");
  const diffText = diff.toString("utf8");
  // A terminal escape or carriage return can hide a line in the ask dialog while the hook still commits it.
  const badPath = names.find((n) => CONTROL_RE.test(n) || n.includes("\n"));
  if (badPath !== undefined || CONTROL_RE.test(diffText)) throw new HookCommitRefusal("control_characters", `the hook ${badPath === undefined ? "diff" : `path ${JSON.stringify(badPath)}`} holds a terminal control character that the approval dialog could hide`, "Remove the control characters from the hook file (only tab and newline are allowed), then run the proposal again.");
  const facts = { repo: ctx.repo, lane: ctx.lane, branch: ctx.branch, parentSha, digest: `sha256:${createHash("sha256").update(diff).digest("hex")}` };
  const diffFile = diffFilePath(ctx.mainCheckout, ctx.lane, facts.digest);
  const preview = buildHookCommitPreview({ ...facts, paths: names, diffFile });
  return { ...facts, paths: names, diff: diffText, diffBytes: diff, diffFile, tree, preview, yesDescription: `${YES_PREFIX}${preview}` };
}

/** Write the raw diff bytes that the digest covers to the proposal's diff file; a partial file fails the answer-time digest check. */
export function writeProposalDiffFile({ diffFile, diffBytes }) {
  fs.mkdirSync(path.dirname(diffFile), { recursive: true });
  fs.rmSync(diffFile, { force: true }); // replace a symlink at the path instead of writing through it
  fs.writeFileSync(diffFile, diffBytes, { flag: "wx" }); // exclusive create refuses an entry that reappears after the removal
}

/**
 * Proposal for a lane that writes nothing: the facts, the diff, the diff file path and the exact AskUserQuestion input.
 * @returns {{ ok: true, repo, lane, branch, parentSha, paths, digest, diff, diffBytes, diffFile, ask, tree, preview, yesDescription }}
 */
export function computeProposal(mainCheckout, lane) {
  const ctx = laneContext(mainCheckout, lane);
  const p = withTempIndex((env) => proposalIn(ctx, env));
  const options = [{ label: "Yes", description: p.yesDescription }, { label: "No", description: OPTION_DESCRIPTIONS.No }];
  return { ok: true, ...p, ask: { questions: [{ question: buildHookCommitQuestion(p), header: "Hook commit", multiSelect: false, options }] } };
}

// The operator sees the option text, so the agent may not reword it: Yes carries the proposal in its description (no `preview` key), No carries nothing else.
const isOption = (o, label) => o !== null && typeof o === "object" && o.label === label && Object.keys(o).sort().join() === "description,label";
function hookCommitOptions(q) {
  const o = q?.options;
  if (q?.multiSelect === true || !Array.isArray(o) || o.length !== 2) return null;
  const yes = o.find((x) => x?.label === "Yes");
  const no = o.find((x) => x?.label === "No");
  return isOption(yes, "Yes") && typeof yes.description === "string" && yes.description.startsWith(YES_PREFIX) && isOption(no, "No") && no.description === OPTION_DESCRIPTIONS.No ? { yesDescription: yes.description } : null;
}

/** True when the payload carries a question that equals the hook commit template, whatever its options. */
export function hasHookCommitQuestion(payload) {
  const questions = payload?.tool_input?.questions;
  return Array.isArray(questions) && questions.some((q) => parseHookCommitQuestion(q?.question) !== null);
}

/** "approved" (with facts and the Yes description), "declined", "malformed_options" (Yes to non-fixed options), "unknown_shape" or "other"; null without a hook commit question. */
export function classifyHookCommitAnswer(payload) {
  const questions = payload?.tool_input?.questions;
  const q = Array.isArray(questions) ? questions.find((x) => parseHookCommitQuestion(x?.question) !== null) : undefined;
  if (!q) return null;
  const answers = payload?.tool_response?.answers;
  const answer = answers !== null && typeof answers === "object" && !Array.isArray(answers) ? answers[q.question] : undefined;
  if (typeof answer !== "string") return { outcome: "unknown_shape" };
  const options = hookCommitOptions(q);
  if (answer === "Yes" && options) return { outcome: "approved", facts: parseHookCommitQuestion(q.question), yesDescription: options.yesDescription };
  if (answer === "Yes") return { outcome: "malformed_options" };
  return { outcome: answer === "No" && options ? "declined" : "other" };
}

function scanApprovedDiff(ctx, env, scanScript) {
  // A consumer project has no dev-loops scanner; fail closed and point at the route that works there.
  if (!fs.existsSync(scanScript)) throw new HookCommitRefusal("scanner_missing", `the staged secret scanner ${scanScript} does not exist`, SCANNER_MISSING_RECOVERY);
  try {
    execFileSync(process.execPath, [scanScript], { cwd: ctx.worktree, env: childEnv(env), timeout: SCAN_TIMEOUT_MS, maxBuffer: MAX_BUFFER, stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    let hits;
    try { hits = JSON.parse(String(error?.stderr).trim()).hits; } catch { /* a scan error carries no hit list */ }
    if (Array.isArray(hits) && hits.length > 0) {
      const named = hits.map((h) => `${h?.file}:${h?.line} ${h?.ruleId}`).join("; ");
      throw new HookCommitRefusal("secret_scan_hit", `the staged secret scan found ${named}`, "Remove and rotate the credential, or add a same-line `secret-scan:allow <reason>` marker for a public value, then run the proposal again.");
    }
    throw new HookCommitRefusal("secret_scan_error", `the staged secret scan did not run (${String(error?.message ?? error).split("\n")[0]})`, "Fix the scanner (run `bun install --frozen-lockfile` in the main checkout), then run the proposal again.");
  }
}

/**
 * Commit the approved diff. Recomputes the proposal and commits only when every bound fact and the
 * Yes description equal it. The ref update names the approved parent as its old value.
 * @returns {{ sha: string, branch: string, paths: string[] }}
 */
export function commitApprovedHookDiff({ facts, yesDescription, mainCheckout, scanScript = path.join(mainCheckout, "scripts", "security", "scan-staged-diff.mjs") }) {
  if (!isValidBranchName(facts.branch)) throw new HookCommitRefusal("invalid_branch", `the branch name ${JSON.stringify(facts.branch)} is not a valid ref name`, HOOK_COMMIT_STALE_RECOVERY);
  const ctx = laneContext(mainCheckout, facts.lane);
  return withTempIndex((env) => {
    let p;
    try { p = proposalIn(ctx, env); } catch (error) {
      if (error?.code === "no_hook_changes") throw new HookCommitRefusal("stale_proposal", "stale proposal: the lane has no remaining hook diff, so it was committed or changed since the question", "Resume the lane. If hook changes remain, run the proposal again.");
      throw error;
    }
    if (p.repo !== facts.repo || p.branch !== facts.branch || p.parentSha !== facts.parentSha || p.digest !== facts.digest || p.yesDescription !== yesDescription) {
      throw new HookCommitRefusal("stale_proposal", "stale proposal: the branch, parent, paths or diff changed since the question", HOOK_COMMIT_STALE_RECOVERY);
    }
    scanApprovedDiff(ctx, env, scanScript);
    const sha = gitText(ctx.worktree, ["commit-tree", p.tree, "-p", p.parentSha, "-m", HOOK_COMMIT_SUBJECT]);
    try { git(ctx.worktree, ["update-ref", "-m", HOOK_COMMIT_SUBJECT, `refs/heads/${p.branch}`, sha, p.parentSha]); } catch (error) {
      throw new HookCommitRefusal("stale_proposal", `stale proposal: the branch moved before the commit (${firstLine(error)})`, HOOK_COMMIT_STALE_RECOVERY);
    }
    // The real index entries of the approved paths now equal the new HEAD. Other staged paths and the worktree stay as they were.
    try { git(ctx.worktree, ["reset", "-q", "--", ...p.paths]); } catch (error) {
      throw new HookCommitRefusal("index_sync_failed", `committed ${sha} on ${p.branch} but the index did not sync (${firstLine(error)})`, `Run \`git reset -q -- ${PROPOSED_PATHS.join(" ")}\` in the lane worktree.`);
    }
    return { sha, branch: p.branch, paths: p.paths };
  });
}

/** The hook's `additionalContext` for a payload that carries a hook commit question; null for any other payload. */
export function hookCommitOutcome(payload, { mainCheckout, scanScript }) {
  const answer = classifyHookCommitAnswer(payload);
  if (!answer) return null;
  const tag = "HOOK-COMMIT-ASK-APPROVAL:";
  if (answer.outcome === "declined") return `${tag} the operator declined. Nothing committed and the hook diff stays in the worktree. Do not ask again; report the decline and wait for the operator.`;
  if (answer.outcome === "malformed_options") return `${tag} nothing committed. The operator answered "Yes", but the question did not carry the fixed Yes (with the proposal in its description, no \`preview\`) and No options, single select. Ask the unchanged \`ask\` input printed by \`${PROPOSE}\` once.`;
  if (answer.outcome !== "approved") return `${tag} nothing committed. The answer was not exactly "Yes" to a question with the fixed Yes (with the proposal in its description) and No options, single select, or the payload has an unknown shape. Asking again cannot help. ${SCRIPT_ROUTE}`;
  try {
    // The operator read the diff in this file, so its bytes must still hash to the answered digest.
    let fileDigest = null;
    const diffFile = diffFilePath(mainCheckout, answer.facts.lane, answer.facts.digest);
    try { fileDigest = `sha256:${createHash("sha256").update(fs.readFileSync(diffFile)).digest("hex")}`; } catch (error) {
      // Only a missing file is a stale proposal; any other errno refuses with its own text.
      if (error?.code !== "ENOENT") throw new HookCommitRefusal("diff_file_unreadable", `the diff file ${diffFile} cannot be read (${error?.code ?? error})`, `Recovery: remove whatever sits at ${diffFile}, then run \`${PROPOSE}\` again and ask the printed question once.`);
    }
    if (fileDigest !== answer.facts.digest) throw new HookCommitRefusal("stale_proposal", "stale proposal: the diff file is missing or differs from the answered digest", HOOK_COMMIT_STALE_RECOVERY);
    const { sha, branch, paths } = commitApprovedHookDiff({ ...answer, mainCheckout, ...(scanScript ? { scanScript } : {}) });
    const under = PROPOSED_NAMES.filter((_, i) => paths.some((p) => p === PROPOSED_PATHS[i] || p.startsWith(`${PROPOSED_PATHS[i]}/`))).join(" and ");
    return `${tag} committed ${sha} on ${branch} (${paths.length} path${paths.length === 1 ? "" : "s"} under ${under}). Nothing was pushed. Resume the lane.`;
  } catch (error) {
    // index_sync_failed is thrown after the ref moved: the commit exists.
    if (error?.code === "index_sync_failed") return `${tag} ${error.message}. ${error.recovery}`;
    return `${tag} nothing committed (${error?.code ?? "error"}): ${error?.message ?? error}. ${error?.recovery ?? ""}`.trim();
  }
}
