// GENERATED from packages/core/src/github/ask-merge-approval.mjs by scripts/claude/generate-claude-assets.mjs — do not edit; edit the source and regenerate.
/**
 * Ask-dialog merge approval (MERGE-ASK-APPROVAL, ADR 0315). The Claude PostToolUse hook turns an
 * operator's yes answer to one approval question into a harness-signed record and a marked
 * `approve merge` comment. Once this machine holds the hook key, the merge wrapper accepts an
 * approve-merge comment only with a matching record. Without the key (Pi, other harnesses) the
 * plain comment path is unchanged.
 *
 * Integrity proof: an HMAC-SHA256 over the canonical record, keyed by a 32-byte random key in the
 * approval directory (key mode 0600, directory mode 0700, both owned by this user, no symlinks).
 * The directory sits outside every checkout (resolved from the account database, not $HOME). The
 * PreToolUse guard hook denies the tool calls it can judge (named paths, case-folded and
 * realpath-resolved) and this repository's project settings add permission and sandbox read denies
 * (a plugin consumer gets the guard hook alone). A process
 * that bypasses the hooks can still read the key. The patch-id is optional end to end.
 * Two more record kinds live in the same directory: the grant of one past-cap gate round (GATE-EXEC-CAP-BRAKES, `readRoundGrant`)
 * and the operator's light-track grant for one issue or PR (GATE-EXEC-PROPORTIONALITY, `readLightTrackGrant`).
 * Each reader accepts only a record whose signed question parses as its own template.
 * A fourth question, the Copilot body disposition (ADR 3300), posts a marker comment and writes no record.
 * A fifth question approves the hook diff of a PR (HOOK-DIFF-ASK-APPROVAL, `readHookDiffGrant`) and writes the fourth record kind.
 * A sixth and a seventh question confirm a start or a filing (ARTIFACT-TRIAGE-START-ORDER, `readOperatorYes`) and write the fifth record kind.
 * The question texts and the merge-owner grant have their own files, re-exported here. Only node: imports and those files,
 * which the hook bundle vendors next to this file.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildApprovalQuestion, buildCopilotDispositionQuestion, buildGrantQuestion, buildHookDiffQuestion, buildLightTrackQuestion,
  COPILOT_OPTION_DESCRIPTIONS, GRANT_OPTION_DESCRIPTIONS, HOOK_DIFF_OPTION_DESCRIPTIONS, LIGHT_TRACK_OPTION_DESCRIPTIONS, OPTION_DESCRIPTIONS,
} from "./_ask-question-texts.mjs";

export {
  buildApprovalQuestion, buildCopilotDispositionQuestion, buildGrantQuestion, buildHookDiffQuestion, buildLightTrackQuestion, hookDiffPath,
  COPILOT_DISPOSITION_OPTIONS_TEXT, COPILOT_DISPOSITION_QUESTION_TEMPLATE, GRANT_OPTIONS_TEXT, GRANT_QUESTION_TEMPLATE,
  HOOK_DIFF_OPTIONS_TEXT, HOOK_DIFF_QUESTION_TEMPLATE, LIGHT_TRACK_OPTIONS_TEXT, LIGHT_TRACK_QUESTION_TEMPLATE,
} from "./_ask-question-texts.mjs";
export { consumeMergeOwnerGrant, writeMergeOwnerGrant } from "./_merge-owner-grant.mjs";

export const APPROVAL_DIR_ENV = "DEVLOOPS_APPROVAL_DIR";
// The directory override applies only when this flag is "1": an agent-set variable cannot redirect the verifier.
export const APPROVAL_TEST_FLAG_ENV = "DEVLOOPS_APPROVAL_TEST_MODE";
export const APPROVAL_DIR_NAME = "merge-approvals";
export const COMMENT_MARKER_PREFIX = "<!-- dev-loops:ask-approval id=";
const MARKER_RE = /<!-- dev-loops:ask-approval id=([0-9a-f]{64}) -->/u;
const APPROVE_LINE_RE = /^[ \t>*-]*approve[ \t]+merge\b/gimu;
const RECOVERY = "Recovery: ask the operator the approval question again with the current facts and the options Yes (description `Approve this merge`) and No (description `Do not merge`), with no other option field: `Approve merge of <owner/name> PR #<n> at head <40-hex> with patch-id <40-hex>?` (leave out ` with patch-id <40-hex>` when the merge check prints no patch-id). The hook then records the yes answer and posts the line.";
// Pi has no ask dialog and no hook, so a Pi session on a machine that holds the key needs one of these (ADR 0315, H1).
const NO_DIALOG_RECOVERY = "Without the ask dialog (Pi): an APPROVED review by the operator on the current head satisfies the approval, or run the merge under Claude Code.";
const KEY_RECOVERY = "Recovery: the approval key or directory is unusable. For a wrong-size, symlinked or foreign-owned key, the operator removes `<approval directory>/.key` (the default directory is `~/.config/dev-loops/merge-approvals`), then answers the approval question again so the hook creates a fresh key. For a loose mode, the operator removes the group and other bits from `.key` and sets the directory mode to 0700, then answers again. If the directory cannot be read at all, run the merge where the verifier can read the approval directory (Claude Code outside a sandbox that denies it).";
const ASK_AGAIN = `${RECOVERY} ${NO_DIALOG_RECOVERY}`;
export const APPROVAL_PARENT_NAME = ".config/dev-loops";

/**
 * The verifier runs with the real process environment and ignores the directory override there: only
 * an injected env object (tests, the hooks' own copy) can redirect it, and only with the test flag.
 */
export function approvalDir(env = process.env) {
  if (env !== process.env && env[APPROVAL_TEST_FLAG_ENV] === "1" && env[APPROVAL_DIR_ENV]) return env[APPROVAL_DIR_ENV];
  const home = accountHome();
  return home ? path.join(home, ".config", "dev-loops", APPROVAL_DIR_NAME) : null;
}

/** The account home from the account database, so an agent-set $HOME cannot move the directory. Null when the UID has no passwd entry (a host with no account home has no key). */
function accountHome() {
  try { return os.userInfo().homedir || null; } catch { return null; }
}

/** Resolve symlinks of the nearest existing ancestor, then append the missing tail. */
function realResolve(target) {
  let current = path.resolve(target);
  const tail = [];
  for (;;) {
    try { return path.join(fs.realpathSync(current), ...tail.reverse()); } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(target);
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

const fold = (p) => p.toLowerCase();

/** True when `target` is the approval directory or below it (lexical or realpath-resolved, case-folded). */
export function isApprovalPath(target, env = process.env) {
  if (typeof target !== "string" || target === "") return false;
  // The default directory and its parent are always guarded, next to the injected override.
  const home = accountHome();
  const dirs = [approvalDir(env), approvalDir({}), home && path.join(home, ".config", "dev-loops")].filter(Boolean).flatMap((d) => [path.resolve(d), realResolve(d)]).map(fold);
  return [path.resolve(target), realResolve(target)].map(fold).some((abs) => dirs.some((dir) => abs === dir || abs.startsWith(`${dir}${path.sep}`)));
}

// The record signing and key functions. The module file name stays out of the scan: agents run this module's own tests.
// They match as whole identifiers (case-sensitive) and carry dev-loops-specific names, so a consumer's own `loadKey` or `createKey` stays allowed.
const SIGNING_NAMES = ["writeApprovalRecord", "createApprovalHmacKey", "loadApprovalHmacKey", "writeMergeOwnerGrant"];
const SIGNING_RES = SIGNING_NAMES.map((n) => ({ name: n, re: new RegExp(`(?<![\\w$])${n}(?![\\w$])`, "u") }));

/** The first approval name a command or argument string mentions (directory, parent, override variable, case-folded; signing function, whole identifier), else null. */
export function approvalNameHit(command, env = process.env) {
  if (typeof command !== "string") return null;
  const text = fold(command);
  const named = [APPROVAL_DIR_NAME, APPROVAL_PARENT_NAME, APPROVAL_DIR_ENV, APPROVAL_TEST_FLAG_ENV, approvalDir(env), approvalDir({})].find((n) => n && text.includes(fold(n)));
  return named ?? SIGNING_RES.find(({ re }) => re.test(command))?.name ?? null;
}

/** True when a command or argument string names the approval directory, its parent, its override variables or a record signing function. */
export const commandNamesApprovalDir = (command, env = process.env) => approvalNameHit(command, env) !== null;

export function approveMergeLine({ headSha, patchId = null }) {
  return patchId ? `approve merge ${headSha} patch-id ${patchId}` : `approve merge ${headSha}`;
}

/** Parse the bound facts out of a question. Null unless the text is exactly the approval question: one repo, a positive safe-integer PR and a head, with at most one patch-id. */
export function parseApprovalQuestion(text) {
  if (typeof text !== "string") return null;
  const repo = [...text.matchAll(/\b([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+) PR #(\d+)\b/gu)];
  const head = [...text.matchAll(/\bat head ([0-9a-f]{40})\b/gu)];
  const patch = [...text.matchAll(/\bpatch-id ([0-9a-f]{40})\b/gu)];
  if (repo.length !== 1 || head.length !== 1 || patch.length > 1) return null;
  const facts = { repo: repo[0][1], pr: Number(repo[0][2]), headSha: head[0][1], patchId: patch[0]?.[1] ?? null };
  if (!Number.isSafeInteger(facts.pr) || facts.pr <= 0 || facts.repo.split("/").some((s) => s === "." || s === "..")) return null;
  // An agent-authored question with another meaning must not record an approval.
  return text === buildApprovalQuestion(facts) ? facts : null;
}

/** Parse the bound facts out of a grant question. Null unless the text is exactly the grant question: a known gate, a positive safe-integer round and PR, a slug without `.` or `..` segments and a full lower-case head. */
export function parseGrantQuestion(text) {
  const m = typeof text === "string" ? /^Grant (draft_gate|pre_approval_gate) round (\d+) for ([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+) PR #(\d+) at head ([0-9a-f]{40})\?$/u.exec(text) : null;
  if (!m) return null;
  const facts = { gate: m[1], round: Number(m[2]), repo: m[3], pr: Number(m[4]), headSha: m[5], patchId: null };
  if (![facts.round, facts.pr].every((n) => Number.isSafeInteger(n) && n > 0) || facts.repo.split("/").some((s) => s === "." || s === "..")) return null;
  // The rebuilt text must equal the input: a leading zero or any other spelling of a number records nothing.
  return text === buildGrantQuestion(facts) ? facts : null;
}

// A question that opens like the grant question in any wording; it only triggers feedback, never a record.
const namesGrant = (text) => typeof text === "string" && /^Grant\b/u.test(text) && /\bround\b/iu.test(text) && /\bPR\b|#\d+/u.test(text);

/** Parse the bound facts out of a light-track question. Null unless the text is exactly the question: a slug without `.` or `..` segments, `issue` or `PR`, and a positive safe-integer number. */
export function parseLightTrackQuestion(text) {
  const m = typeof text === "string" ? /^Approve light track for ([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+) (issue|PR) #(\d+)\?$/u.exec(text) : null;
  if (!m) return null;
  const facts = { repo: m[1], targetType: m[2], pr: Number(m[3]), headSha: null, patchId: null };
  if (!Number.isSafeInteger(facts.pr) || facts.pr <= 0 || facts.repo.split("/").some((s) => s === "." || s === "..")) return null;
  // The rebuilt text must equal the input: a leading zero or any other spelling of a number records nothing.
  return text === buildLightTrackQuestion(facts) ? facts : null;
}

// A question that opens like the light-track question in any wording; it only triggers feedback, never a record.
const namesLightTrack = (text) => typeof text === "string" && /^Approve\b/u.test(text) && /\blight[ -]?track\b/iu.test(text);

/** Parse the bound facts out of the question. Null unless the text is exactly the question: a slug without `.` or `..` segments, a positive safe-integer PR, a `PRR_` node id and a full lower-case head. */
export function parseCopilotDispositionQuestion(text) {
  const m = typeof text === "string" ? /^Approve Copilot body disposition for ([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+) PR #(\d+) review (PRR_[A-Za-z0-9_-]+) at head ([0-9a-f]{40})\?$/u.exec(text) : null;
  if (!m) return null;
  const facts = { repo: m[1], pr: Number(m[2]), reviewId: m[3], headSha: m[4] };
  if (!Number.isSafeInteger(facts.pr) || facts.pr <= 0 || facts.repo.split("/").some((s) => s === "." || s === "..")) return null;
  // The rebuilt text must equal the input: a leading zero or any other spelling of a number records nothing.
  return text === buildCopilotDispositionQuestion(facts) ? facts : null;
}

// A question that names a Copilot body disposition in any wording; it only triggers feedback, never a post.
const namesCopilotDisposition = (text) => typeof text === "string" && /\bcopilot\b[\s-]+body[\s-]+disposition\b/iu.test(text);

/** Parse the bound facts out of a hook diff question. Null unless the text is exactly the question: a slug without `.` or `..` segments, a positive safe-integer PR and a 64-hex digest. */
export function parseHookDiffQuestion(text) {
  const m = typeof text === "string" ? /^Approve hook diff of ([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+) PR #(\d+) in tmp\/hook-diffs\/([0-9a-f]{64})\.diff\?$/u.exec(text) : null;
  if (!m) return null;
  const facts = { repo: m[1], pr: Number(m[2]), digest: m[3], headSha: null, patchId: null };
  if (!Number.isSafeInteger(facts.pr) || facts.pr <= 0 || facts.repo.split("/").some((s) => s === "." || s === "..")) return null;
  // The rebuilt text must equal the input: a leading zero or any other spelling of a number records nothing.
  return text === buildHookDiffQuestion(facts) ? facts : null;
}

// A question that opens like the hook diff question in any wording; it only triggers feedback, never a record.
const namesHookDiff = (text) => typeof text === "string" && /^Approve\b/u.test(text) && /\bhook[ -]diff\b/iu.test(text);

/** The two operator-yes questions (ARTIFACT-TRIAGE-START-ORDER) as the docs and refusals print them, and their fixed options. */
export const START_QUESTION_TEMPLATE = "Approve start of <owner/name> issue #<n>?";
export const FILING_QUESTION_TEMPLATE = "Approve filing for <owner/name> of tmp/issue-drafts/<64-hex>.md?";
export const OPERATOR_YES_OPTIONS = [{ label: "Yes", description: "Approve this action" }, { label: "No", description: "Do not approve" }];
export const OPERATOR_YES_OPTIONS_TEXT = "the options `Yes` (description `Approve this action`) and `No` (description `Do not approve`), single select, with no other option field";

/** The drafts file of a filing, below the main checkout and named by the sha256 of its bytes. */
export const issueDraftsPath = (digest) => `tmp/issue-drafts/${digest}.md`;

export const buildStartQuestion = ({ repo, issue }) => `Approve start of ${repo} issue #${issue}?`;
export const buildFilingQuestion = ({ repo, digest }) => `Approve filing for ${repo} of ${issueDraftsPath(digest)}?`;

/** Parse the bound facts out of a start or filing question. Null unless the text is exactly one of the two. A filing has no number, so its `pr` is null. */
export function parseOperatorQuestion(text) {
  if (typeof text !== "string") return null;
  const start = /^Approve start of ([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+) issue #(\d+)\?$/u.exec(text);
  const filing = /^Approve filing for ([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+) of tmp\/issue-drafts\/([0-9a-f]{64})\.md\?$/u.exec(text);
  const repo = (start ?? filing)?.[1];
  if (!repo || repo.split("/").some((s) => s === "." || s === "..")) return null;
  if (filing) return { kind: "filing", repo, digest: filing[2], pr: null, headSha: null, patchId: null };
  const pr = Number(start[2]);
  // The rebuilt text must equal the input: a leading zero or any other spelling of a number records nothing.
  if (!Number.isSafeInteger(pr) || pr <= 0 || text !== buildStartQuestion({ repo, issue: pr })) return null;
  return { kind: "start", repo, pr, headSha: null, patchId: null };
}

// A question that opens like one of the two and names an issue, a number or a repo; it only triggers feedback, never a record.
const namesOperatorQuestion = (text) => typeof text === "string" && /^Approve (?:the )?(?:start|filing)\b/iu.test(text) && /\bissue|#\d+|\b(?:of|for) [A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+/iu.test(text);
const OPERATOR_DESCRIPTIONS = Object.fromEntries(OPERATOR_YES_OPTIONS.map((o) => [o.label, o.description]));

/** The comment the hook posts on the PR: the visible line, then the `operator` marker the resolver reads. */
export function buildCopilotDispositionComment({ reviewId, headSha }) {
  return `Operator disposition for Copilot review ${reviewId} at head ${headSha}, answered Yes in the ask dialog.\n<!-- dev-loops:copilot-body-disposition review=${reviewId} head=${headSha} operator -->`;
}

// A question that mentions a merge and a PR reference in any wording; it only triggers feedback, never a record.
const namesMergeApproval = (text) => typeof text === "string" && /\bmerg(?:e|es|ed|ing)\b/iu.test(text) && /\bPR\b|\bpull request\b|#\d+/iu.test(text);

/**
 * The operator questions, in the order the PostToolUse hook tries them. The order is pinned: the near-miss patterns overlap
 * (`names` accepts a question that opens like the template in another wording).
 */
export const ASK_KINDS = Object.freeze([
  { id: "hookDiff", parse: parseHookDiffQuestion, names: namesHookDiff, descriptions: HOOK_DIFF_OPTION_DESCRIPTIONS },
  { id: "grant", parse: parseGrantQuestion, names: namesGrant, descriptions: GRANT_OPTION_DESCRIPTIONS },
  { id: "lightTrack", parse: parseLightTrackQuestion, names: namesLightTrack, descriptions: LIGHT_TRACK_OPTION_DESCRIPTIONS },
  { id: "disposition", parse: parseCopilotDispositionQuestion, names: namesCopilotDisposition, descriptions: COPILOT_OPTION_DESCRIPTIONS },
  { id: "approval", parse: parseApprovalQuestion, names: namesMergeApproval, descriptions: OPTION_DESCRIPTIONS },
  { id: "operator", parse: parseOperatorQuestion, names: namesOperatorQuestion, descriptions: OPERATOR_DESCRIPTIONS },
].map((kind) => Object.freeze(kind)));

const askKind = (id) => ASK_KINDS.find((kind) => kind.id === id);
const questionsOf = (payload) => (Array.isArray(payload?.tool_input?.questions) ? payload.tool_input.questions : []);

/** True when the payload carries a question of this kind, whatever the answer. */
export const hasAskQuestion = (payload, id) => questionsOf(payload).some((q) => askKind(id).parse(q?.question) !== null);

/**
 * What a payload with a question of this kind and no yes answer means: "declined" (the answer is exactly No),
 * "unknown_shape" (`tool_response.answers` is not a plain object or holds no string answer for the question, so asking again
 * cannot help) or "other" (any other answer or option set). "near_miss" when no question parses as the template but one opens
 * like it (the answer is never read). Null otherwise.
 */
export function classifyAskOutcome(payload, id) {
  const { parse, names, descriptions } = askKind(id);
  const questions = questionsOf(payload);
  const q = questions.find((x) => parse(x?.question) !== null);
  if (!q) return questions.some((x) => names(x?.question)) ? "near_miss" : null;
  const answers = payload?.tool_response?.answers;
  const answer = answers !== null && typeof answers === "object" && !Array.isArray(answers) ? answers[q.question] : undefined;
  if (typeof answer !== "string") return "unknown_shape";
  return answer === "No" && isYesNoSingleSelect(q, descriptions) ? "declined" : "other";
}

const isFixedOption = (o, label, descriptions) => o !== null && typeof o === "object" && o.label === label && o.description === descriptions[label] && Object.keys(o).length === 2;
const isYesNoSingleSelect = (q, descriptions) => {
  const o = q?.options;
  if (q?.multiSelect === true || !Array.isArray(o) || o.length !== 2) return false;
  return (isFixedOption(o[0], "Yes", descriptions) && isFixedOption(o[1], "No", descriptions)) || (isFixedOption(o[0], "No", descriptions) && isFixedOption(o[1], "Yes", descriptions));
};

/**
 * Extract a yes answer from a PostToolUse AskUserQuestion payload. Reads only `tool_response.answers`
 * (question text to the chosen label) and only the questions in `tool_input.questions` whose options
 * are exactly Yes and No with the fixed descriptions, single select, with the answer exactly `Yes`
 * and a text that the kind parses. The facts differ by kind: the fields its parser returns, plus `question` and `answer`.
 */
export function extractYesAnswer(payload, id) {
  const { parse, descriptions } = askKind(id);
  const answers = payload?.tool_response?.answers;
  if (answers === null || typeof answers !== "object") return null;
  for (const q of questionsOf(payload)) {
    const text = q?.question;
    if (!isYesNoSingleSelect(q, descriptions) || answers[text] !== "Yes") continue;
    const facts = parse(text);
    if (facts) return { ...facts, question: text, answer: "Yes" };
  }
  return null;
}

function canonical(record) {
  const { repo, pr, headSha, patchId, question, answer, time, session } = record;
  return JSON.stringify({ repo, pr, headSha, patchId, question, answer, time, session });
}

const ownedByMe = (st) => typeof process.getuid !== "function" || st.uid === process.getuid();

/** An error about the key or its directory: the refusal names KEY_RECOVERY, not "ask again". */
const keyProblem = (message) => Object.assign(new Error(message), { keyProblem: true });

/** Refuse a directory that is a symlink, not 0700, or not owned by this user. */
export function assertSafeDir(dir) {
  const st = fs.lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory() || (st.mode & 0o777) !== 0o700 || !ownedByMe(st)) throw keyProblem("approval directory is not a private directory owned by this user");
}

/** Read a 32-byte key file; refuse a symlink, a wrong size, a loose mode or a foreign owner. */
function readKey(keyPath) {
  const st = fs.lstatSync(keyPath);
  if (st.isSymbolicLink() || !st.isFile() || (st.mode & 0o077) !== 0 || !ownedByMe(st)) throw keyProblem("approval key file is not a private regular file owned by this user");
  const key = fs.readFileSync(keyPath);
  if (key.length !== 32) throw keyProblem(`approval key is ${key.length} bytes, not exactly 32`);
  return key;
}

/**
 * True when this machine has the hook key. Only ENOENT means absent: any other error (a denied
 * read, a sandbox, a loose parent) counts as present, so the verifier fails closed.
 */
export function approvalKeyPresent(env = process.env) {
  const dir = approvalDir(env);
  // A host with no account home has no hook key.
  if (!dir) return false;
  try { fs.lstatSync(path.join(dir, ".key")); return true; } catch (error) { return error?.code !== "ENOENT"; }
}

function createApprovalHmacKey(dir, keyPath) {
  // Write a temp file and link it into place: a partial key never appears at the key path, and link refuses an existing key.
  // A random suffix: an orphaned temp file from a crashed hook never collides with this write.
  const tmp = path.join(dir, `.key.${randomBytes(8).toString("hex")}.tmp`);
  fs.writeFileSync(tmp, randomBytes(32), { flag: "wx", mode: 0o600 });
  // Only the link may meet an existing key (EEXIST): the caller reads the winner's key.
  try { fs.linkSync(tmp, keyPath); } catch (error) { if (error?.code !== "EEXIST") throw error; } finally { fs.rmSync(tmp, { force: true }); }
}

function loadApprovalHmacKey(dir, { create }) {
  const keyPath = path.join(dir, ".key");
  try {
    if (create) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const st = fs.lstatSync(dir);
      if (!st.isSymbolicLink() && (st.mode & 0o777) !== 0o700) fs.chmodSync(dir, 0o700);
    }
    assertSafeDir(dir);
    if (create) {
      createApprovalHmacKey(dir, keyPath);
    }
    return readKey(keyPath);
  } catch (error) {
    throw error?.keyProblem ? error : keyProblem(`approval key or directory is not usable (${error?.code ?? error?.message})`);
  }
}

const sign = (key, record) => createHmac("sha256", key).update(canonical(record)).digest("hex");
const idOf = (key, mac) => createHmac("sha256", key).update(`id:${mac}`).digest("hex");

/** Write a signed record. The file name is the record id, so the comment marker names its record. */
export function writeApprovalRecord({ approval, session = null, now = new Date() }, env = process.env) {
  const dir = approvalDir(env);
  if (!dir) throw keyProblem("this account has no home directory for the approval directory");
  const key = loadApprovalHmacKey(dir, { create: true });
  const record = { repo: approval.repo, pr: approval.pr, headSha: approval.headSha, patchId: approval.patchId ?? null, question: approval.question, answer: approval.answer, time: now.toISOString(), session };
  const mac = sign(key, record);
  const id = idOf(key, mac);
  // Temp file plus rename: a crash never leaves a half-written record the merge reader could parse. `wx` refuses a planted file or link.
  const target = path.join(dir, `${id}.json`);
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ ...record, mac }, null, 2), { flag: "wx", mode: 0o600 });
  fs.renameSync(tmp, target);
  return { id, record };
}

/** Comment body the hook posts: the operator line, then the marker naming the record. */
export function buildApprovalComment({ id, headSha, patchId }) {
  return `${approveMergeLine({ headSha, patchId })}\n${COMMENT_MARKER_PREFIX}${id} -->`;
}

export const LIGHT_TRACK_COMMENT_MARKER = "<!-- dev-loops:ask-approval kind=light-track -->";

/** The audit comment the hook posts on the target: the operator line, then a marker that names no record id. */
export function buildLightTrackComment({ repo, targetType, pr }) {
  return `approve light-track ${repo} ${targetType} #${pr}\n${LIGHT_TRACK_COMMENT_MARKER}`;
}

const countApproveLines = (body) => (typeof body === "string" ? (body.match(APPROVE_LINE_RE)?.length ?? 0) : 0);

/** The `approve merge <sha> patch-id <id>` facts and the record id of a marked comment body, else null. */
export function parseMarkedComment(body) {
  if (typeof body !== "string") return null;
  const marker = MARKER_RE.exec(body);
  if (!marker) return null;
  const line = /^[ \t>*-]*approve[ \t]+merge[ \t]+([0-9a-f]{40})(?:[ \t]+patch-id[ \t]+([0-9a-f]{40}))?\b/imu.exec(body);
  return { id: marker[1], headSha: line?.[1] ?? null, patchId: line?.[2] ?? null };
}

function verifyRecord(id, { repo, pr }, env, key) {
  const dir = approvalDir(env);
  let record;
  try {
    const file = path.join(dir, `${id}.json`);
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    record = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch { return null; }
  if (typeof record?.mac !== "string") return null;
  const expected = Buffer.from(sign(key, record), "hex");
  const actual = Buffer.from(record.mac, "hex");
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
  // The record id is derived from the MAC: a record copied under another name is not valid.
  if (idOf(key, record.mac) !== id) return null;
  if (typeof record.repo !== "string" || record.repo.toLowerCase() !== String(repo).toLowerCase() || record.pr !== pr) return null;
  return record;
}

/**
 * Whether this machine holds a signed grant for one round of one gate on one PR head (GATE-EXEC-CAP-BRAKES). Only a `<id>.json` file counts
 * (a temp file from a crashed hook never does), and `verifyRecord` checks the MAC, the id derived from it, the repo and the PR. The signed
 * question must parse as the grant question for exactly these facts. A machine without the key grants nothing; an unusable key or directory
 * grants nothing and returns `keyProblem`, so the refusal names the key recovery.
 * @returns {{ granted: boolean, keyProblem: string|null }}
 */
export function readRoundGrant({ gate, round, repo, pr, headSha }, env = process.env) {
  return readAskGrant("grant", { gate, round, repo, pr, headSha: String(headSha).trim().toLowerCase() }, env);
}

/**
 * Whether this machine holds a signed light-track grant for one issue or PR (GATE-EXEC-PROPORTIONALITY). The signed question must parse as
 * the light-track question for exactly this repo (case-insensitive), target type and number; a merge approval or round grant record is no
 * light-track grant, and a light-track record is neither. Keyless and unusable-key outcomes are those of `readRoundGrant`.
 * @returns {{ granted: boolean, keyProblem: string|null }}
 */
export function readLightTrackGrant({ repo, targetType, number }, env = process.env) {
  return readAskGrant("lightTrack", { repo, targetType, pr: number }, env);
}

/**
 * Whether this machine holds a signed approval of one PR's hook diff (HOOK-DIFF-ASK-APPROVAL). The signed question must parse as the hook
 * diff question for exactly this repo (case-insensitive), PR and digest. Keyless and unusable-key outcomes are those of `readRoundGrant`.
 * @returns {{ granted: boolean, keyProblem: string|null }}
 */
export function readHookDiffGrant({ repo, pr, digest }, env = process.env) {
  return readAskGrant("hookDiff", { repo, pr, digest }, env);
}

/**
 * The one record reader of all grants: the signed question parses as the template of kind `id` and states every fact of `want`
 * (the repo case-insensitive). A `headSha` in `want` also binds the record's own head.
 */
function readAskGrant(id, want, env) {
  const { parse } = askKind(id);
  const expected = { ...want, repo: String(want.repo).toLowerCase(), pr: Number(want.pr) };
  return readSignedGrant({ repo: want.repo, pr: expected.pr }, env, (record) => {
    const facts = parse(record.question);
    return facts !== null && Object.entries(expected).every(([key, value]) => String(key === "repo" ? facts.repo.toLowerCase() : facts[key]) === String(value))
      && (!("headSha" in expected) || record.headSha === expected.headSha);
  });
}

/**
 * Whether this machine holds a signed `Yes` to exactly this start or filing question (ARTIFACT-TRIAGE-START-ORDER). The one reader
 * of both kinds: the signed question must equal the filled question. Keyless and unusable-key outcomes are those of `readRoundGrant`.
 * @returns {{ granted: boolean, keyProblem: string|null }}
 */
export function readOperatorYes(question, env = process.env) {
  const facts = parseOperatorQuestion(question);
  if (!facts) return { granted: false, keyProblem: null };
  return readSignedGrant(facts, env, (record) => record.question === question);
}

/** The shared directory reader: a verified, exact-`Yes` `<id>.json` record that `accepts` grants. */
function readSignedGrant({ repo, pr }, env, accepts) {
  const none = { granted: false, keyProblem: null };
  if (!approvalKeyPresent(env)) return none;
  try {
    const dir = approvalDir(env);
    const key = loadApprovalHmacKey(dir, { create: false });
    for (const name of fs.readdirSync(dir)) {
      const id = /^([0-9a-f]{64})\.json$/u.exec(name)?.[1];
      const record = id ? verifyRecord(id, { repo, pr }, env, key) : null;
      if (record?.answer === "Yes" && accepts(record)) return { granted: true, keyProblem: null };
    }
  } catch (error) {
    return { granted: false, keyProblem: error?.keyProblem ? error.message : `approval directory is not readable (${error?.code ?? error?.message})` };
  }
  return none;
}

/**
 * Drop every approve-merge comment that has no valid matching record. A hook-marked comment needs
 * its record. When this machine holds the hook key, an unmarked approve-merge comment (typed by hand)
 * is dropped too. A marked body with more than one approve-merge line, a record that binds another
 * head or patch-id than the comment line, and a record that matches neither the current head nor the
 * current patch-id are dropped. A reader without the key (Pi, the CI gate-evidence runner) has no
 * record to check: every comment passes through, a marked one like a plain line.
 * Each refusal names its recovery.
 * @returns {{ comments: object[], refusals: string[], codexRecovery?: string }}
 */
export function filterAskApprovalComments({ comments, repo, pr, currentHeadSha: rawHead, currentPatchId: rawPatchId = null, env = process.env }) {
  // Trim and lower-case the current facts, like verifyFreshHumanApproval does; records and comment lines hold lower-case hex.
  const norm = (v) => (typeof v === "string" ? v.trim().toLowerCase() : v);
  const currentHeadSha = norm(rawHead);
  const currentPatchId = norm(rawPatchId) || null;
  const kept = [];
  const refusals = [];
  const keyed = approvalKeyPresent(env);
  // One key load: an unusable key or directory refuses every approve-merge comment with its own recovery.
  let key = null;
  let keyError = null;
  if (keyed) {
    try { key = loadApprovalHmacKey(approvalDir(env), { create: false }); } catch (error) { keyError = error; }
  }
  const diagnoseCodex = keyed && env.GITHUB_ACTIONS !== "true" && env.CLAUDECODE !== "1"
    && typeof env.CODEX_THREAD_ID === "string" && env.CODEX_THREAD_ID.trim() !== "";
  let verifiedRecord = false;
  const refuse = (reason, recovery) => refusals.push(diagnoseCodex ? reason : `MERGE-ASK-APPROVAL: ${reason} ${recovery ?? ASK_AGAIN}`);
  for (const comment of comments) {
    const marked = parseMarkedComment(comment?.body);
    if (!marked) {
      if (keyed && countApproveLines(comment?.body) > 0) {
        if (keyError) refuse(`an approve-merge comment cannot be checked: ${keyError.message}.`, `${KEY_RECOVERY} ${NO_DIALOG_RECOVERY}`);
        else refuse("an approve-merge comment has no hook marker, and this machine requires the harness record for every approve-merge comment.");
      } else kept.push(comment);
      continue;
    }
    if (keyError) {
      refuse(`ask-approval comment ${marked.id.slice(0, 12)} cannot be checked: ${keyError.message}.`, `${KEY_RECOVERY} ${NO_DIALOG_RECOVERY}`);
      continue;
    }
    // A reader without the key (the CI gate-evidence runner, Pi) has no record to verify: a marked comment is a plain line there, as an unmarked one is.
    if (!keyed) { kept.push(comment); continue; }
    const record = verifyRecord(marked.id, { repo, pr }, env, key);
    if (countApproveLines(comment.body) > 1) {
      refuse(`ask-approval comment ${marked.id.slice(0, 12)} carries more than one approve-merge line.`);
    } else if (!record) {
      refuse(`ask-approval comment ${marked.id.slice(0, 12)} has no valid harness record for ${repo}#${pr} (forged or missing).`);
    } else if (parseApprovalQuestion(record.question) === null) {
      // Domain separation: a signed question of another kind (a round grant) is no merge approval, whatever head the comment line names.
      refuse(`ask-approval comment ${marked.id.slice(0, 12)} cites a record whose signed question is not the merge approval question.`);
    } else if (record.headSha !== marked.headSha || (record.patchId ?? null) !== marked.patchId) {
      refuse(`ask-approval comment ${marked.id.slice(0, 12)} names another head or patch-id than its record.`);
    } else if (record.headSha !== currentHeadSha && (record.patchId == null || record.patchId !== currentPatchId)) {
      refuse(`ask-approval record ${marked.id.slice(0, 12)} is for head ${record.headSha} and patch-id ${record.patchId}, not the current head ${currentHeadSha}.`);
    } else {
      kept.push(comment);
      verifiedRecord = true;
    }
  }
  return { comments: kept, refusals, ...(diagnoseCodex ? { codexRecovery: codexApprovalRecovery(keyError, verifiedRecord) } : {}) };
}

function codexApprovalRecovery(keyError, verifiedRecord) {
  const reader = keyError
    ? "The consuming reader cannot load its configured signing trust. Have the operator restore that reader's access to the existing signed trust configuration."
    : verifiedRecord
      ? "The consuming reader verified a matching signed record. This does not verify a future recorder."
      : "The consuming reader can load its signing trust. Verification of a matching signed record is unconfirmed.";
  return `MERGE-ASK-APPROVAL: For fresh consent in Codex, protected approval interaction: unverified, independent owner authentication: unverified, trusted approval recording: unverified, consuming reader verification: ${keyError ? "unavailable" : "unverified"}. ${reader} No alternate session has been verified here. Stop before requesting consent. Have the operator confirm protected interaction and independent owner authentication in the proposed session, use its trusted recorder with disposable data, and confirm that the actual gate reader verifies a signed record in an isolated test. Only after all four checks pass, obtain fresh consent through that session and rerun the affected gates.`;
}

export const ASK_APPROVAL_RECOVERY = RECOVERY;
export const ASK_APPROVAL_NO_DIALOG_RECOVERY = NO_DIALOG_RECOVERY;
export const ASK_APPROVAL_KEY_RECOVERY = KEY_RECOVERY;
