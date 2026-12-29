#!/usr/bin/env node
/**
 * Verify explicit operator release approval for a STABLE release (fail closed).
 *
 * This check is the fail-closed gate at the release boundary: a STABLE version
 * (npm dist-tag `latest`) may only proceed when an explicit, per-release
 * operator approval record exists — an issue comment authored by the operator
 * (repo owner) stating `approve release v<version>` (or the operator running
 * the publish commands themselves, which is the operator acting directly and
 * outside this check's scope). Blanket merge authorizations and generic
 * "continue" instructions never satisfy it. A prerelease (rc/next/beta/…)
 * is out of scope here — its publishing flow is unchanged. With
 * `--package gh-wire` the only accepted record is
 * `approve release gh-wire v<version>`.
 *
 * Usage (release.yml / npm-publish.yml; gh-wire-release.yml adds
 * `--package gh-wire`):
 *
 *   node scripts/release/verify-release-approval.mjs \
 *     --version "${VERSION}" --repo "${GITHUB_REPOSITORY}"
 *
 * `--operator <login>` overrides the operator identity (default: the repo
 * owner, taken from the `--repo` slug's owner part). Exit 0 when the gate passes (approved or
 * not applicable), 1 on a named refusal or any gh failure (fail closed — a
 * flaky/forbidden lookup must never pass the gate), 2 on usage/parse error.
 *
 * No third-party/npm dependencies: this script runs in the release workflows
 * before `npm ci`, but it may import sibling repo scripts (scripts/lib/release-versions.mts,
 * jq-output.mjs).
 */
import { execFileSync, type ExecFileSyncOptions } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JQ_OUTPUT_USAGE, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import { resolveNpmDistTag } from "../lib/release-versions.mts";
import { isDirectCliRun } from "../lib/direct-run.mts";

const USAGE = `Usage: verify-release-approval.mjs --version <semver> --repo <owner/name> [--package gh-wire] [--operator <login>] [--release-commit-date <iso>] [--jq <filter>] [--silent]
Fail-closed operator-approval gate for STABLE releases (#1901, #1941). A stable
version requires a top-level issue comment by the operator stating "approve
release v<version>" — not quoted in a code span / handoff text, not negated, and
posted AFTER the release commit being tagged (default: git HEAD committer date;
override with --release-commit-date). With --package gh-wire the only
accepted text is "approve release gh-wire v<version>". Prereleases pass through
unchanged. Exit 0 pass, 1 refusal/gh failure, 2 usage.
${JQ_OUTPUT_USAGE}`;

interface Comment {
  author: string;
  body: string;
  createdAt?: string;
}

/** `execFileSync` or a test fake of it; a gh call answers text. */
type RunChild = (command: string, args: string[], options: ExecFileSyncOptions) => unknown;

function escapeRegExp(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Negating verbs/markers that refuse an otherwise-matching approval phrase.
 * Natural-language refusals are not always adjacent to the phrase
 * ("do not want to approve", "never said approve", "cannot in good conscience
 * approve", "no need to approve", "without approval"), so a fixed
 * adjacent-form blocklist fails open. A negating marker within the same clause
 * as the phrase (see negatesApproval) refuses the comment. Fail closed: a
 * comment that both negates and approves in the same clause is refused — the
 * operator should post an unambiguous approval. A bare `no` is deliberately
 * omitted so a trailing "approve release v1.0.0, no further changes needed"
 * still approves; the specific denial forms `no need (to)` and
 * `without approval` catch "no need to approve …" without that false refusal.
 * (`not required` is already covered by the `not` marker.)
 */
const NEGATION_MARKER = /\b(?:not|never|cannot|decline[sd]?|refuse[sd]?|reject[sd]?|don['’]?t|won['’]?t|can['’]?t|shouldn['’]?t|mustn['’]?t)\b|no\s+need\b(?:\s+to\b)?|without\s+approval\b/i;

// A sentence/clause boundary: sentence-ending punctuation followed by
// whitespace. Used to scope the BEFORE scan to the clause that actually
// contains the approval phrase (so a negation in a prior sentence does not
// override a clear approval).
const CLAUSE_SPLIT = /[.!?;]\s+/;

// A hard sentence end (period/exclamation/question, not semicolon/comma) for
// the AFTER scan: a trailing "approve release …; do not proceed" or
// "approve release …, do not publish" is a same-sentence retraction and must
// refuse, while "approve release …. I will not be available" is a separate
// statement and the approval stands.
const HARD_SENTENCE_END = /[.!?]\s+/;

/**
 * Instructional/handoff verbs that make an occurrence of the phrase a REFERENCE
 * to the approval act rather than the act itself: "post approve release
 * v…", "requires a comment stating approve release v…", "the runbook instructs
 * approve release v…". Scoped to the clause BEFORE the phrase (see
 * instructsApproval), same mechanism as the negation scan. The real-world
 * false positives all quoted the phrase in a code span (handled by
 * stripNonAssertionMarkdown below); this catches the un-quoted handoff form
 * too. Fail closed: an instructional occurrence never counts as an approval —
 * the operator posts an unambiguous top-level "approve release v<version>".
 */
const INSTRUCTIONAL_MARKER = /\b(?:posts?|posted|posting|stating|states|requires?|required|instruct\w*)\b/i;

/**
 * Remove the markdown contexts where the approval phrase is being QUOTED or
 * referenced rather than asserted.
 * Removes, in order: fenced code blocks (backtick/tilde, incl. an unterminated
 * fence to end-of-text), inline code spans (any backtick form, coarsely — see
 * the inline-strip note in the body), indented code blocks (4+ spaces / tab
 * lead), and block-quote lines (`> …`). An agent-authored handoff/summary
 * comment that quotes the phrase inside any of these is not a genuine top-level
 * operator approval, so it must not satisfy the gate. Each stripped span becomes
 * a space so surrounding words never fuse into a false phrase match. The strip
 * only ever refuses more (fail-closed): it can never expose a quoted phrase as a
 * genuine one.
 */
export function stripNonAssertionMarkdown(body: unknown) {
  let s = String(body ?? "");
  // Fenced code blocks first (paired ``` / ~~~), then any unterminated fence to
  // end-of-text — an unterminated fence still means "everything after is code".
  s = s.replace(/^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t]*\1[ \t]*$/gm, " ");
  s = s.replace(/^[ \t]*(?:`{3,}|~{3,})[\s\S]*$/m, " ");
  // Inline code spans: strip everything from the FIRST
  // to the LAST backtick on each line, then blank any lone leftover backtick.
  // This is deliberately coarser than a precise `(`+)…\1` code-span matcher and
  // strictly more fail-closed: a phrase quoted in ANY backtick form — including
  // a CommonMark longer-delimiter span whose content itself contains backticks
  // (`` `x` approve release v… ``), which a precise matcher could leave for the
  // leftover-backtick blanking to re-expose as prose (a fail-OPEN) — is removed.
  // The only cost is over-stripping a phrase sandwiched BETWEEN two separate
  // code spans on one line; that refuses a contrived approval (fail-closed),
  // never accepts a quoted one. A phrase entirely before the first or after the
  // last backtick (a genuine assertion with an unrelated inline code span) still
  // survives.
  s = s.replace(/`[^\n]*`/g, " ");
  s = s.replace(/`/g, " ");
  // Indented code blocks: a line led by 4+ spaces or a tab
  // renders as a code block on GitHub, so a phrase quoted that way is code, not
  // a top-level assertion. Blanking such a line is fail-closed-safe: a genuine
  // one-line "approve release v<version>" is never indented, so this can only
  // ever refuse a quoted occurrence, never a real approval.
  s = s.replace(/^(?: {4,}|\t+).*$/gm, " ");
  // Block-quote lines (`>` at line start, optional leading whitespace).
  s = s.replace(/^[ \t]*>.*$/gm, " ");
  return s;
}

/**
 * True when a negating marker appears in the SAME clause as the approval
 * phrase (before) or immediately trailing it in the same sentence (after).
 * The BEFORE scan is clause-scoped so an intervening-word refusal
 * ("do not want to approve", "never said approve", "cannot in good conscience
 * approve") is refused while a negation in a distant prior sentence
 * ("this is not a prerelease; approve release …") does not override a clear
 * approval. The AFTER scan catches a same-sentence retraction
 * ("approve release …; do not proceed") without treating a later separate
 * statement as a retraction.
 */
function negatesApproval(body: string, pattern: RegExp) {
  const m = body.match(pattern);
  if (!m) return false;
  const start = m.index!;
  const end = start + m[0].length;
  const beforeClause = body.slice(0, start).split(CLAUSE_SPLIT).pop() ?? "";
  if (NEGATION_MARKER.test(beforeClause)) return true;
  const afterClause = body.slice(end).split(HARD_SENTENCE_END)[0] ?? "";
  return NEGATION_MARKER.test(afterClause);
}

/**
 * True when an instructional/handoff verb governs the phrase (the phrase is
 * being referenced, not asserted). Clause-scoped to the text BEFORE the phrase,
 * same mechanism as negatesApproval.
 */
function instructsApproval(body: string, pattern: RegExp) {
  const m = body.match(pattern);
  if (!m) return false;
  const beforeClause = body.slice(0, m.index).split(CLAUSE_SPLIT).pop() ?? "";
  return INSTRUCTIONAL_MARKER.test(beforeClause);
}

/**
 * A genuine top-level approval assertion: the phrase appears in prose (after
 * stripping code spans / fenced blocks / block quotes), is not negated in its
 * clause, and is not governed by an instructional/handoff verb. This is the
 * single text-genuineness gate the approval decision uses.
 */
function isGenuineApprovalAssertion(body: string, pattern: RegExp) {
  const prose = stripNonAssertionMarkdown(body);
  return pattern.test(prose) && !negatesApproval(prose, pattern) && !instructsApproval(prose, pattern);
}

/**
 * The only accepted approval record: a comment by the operator whose body
 * states `approve release v<version>` (leading `v` optional, case-insensitive,
 * whitespace-tolerant), or, with `packageName`,
 * `approve release <packageName> v<version>` (`v` required). Anything else — a blanket merge authorization, a
 * generic "continue", an approval for a DIFFERENT version (including a
 * prerelease of the same X.Y.Z, e.g. `v1.0.0-rc.7` ≠ `v1.0.0`), or a comment
 * by anyone else — does not match, so the gate fails closed.
 */
function approvalPattern(version: string, packageName: string | null | undefined) {
  // A package release has its own text, `approve release <package> v<version>`, with a required `v`.
  // Neither form matches the other, so one approval never releases both.
  const target = packageName ? `${escapeRegExp(packageName)}\\s+v` : "v?";
  // The trailing boundary refuses version extensions: another digit, a
  // `.digit` (v1.0.0.1), a `-` prerelease continuation (v1.0.0-rc.7), or any
  // word character glued to the version. The leading `\b` refuses the
  // unapprove/disapprove prefixes ("unapprove release …" has no word boundary
  // before "approve").
  return new RegExp(`\\bapprove\\s+release\\s+${target}${escapeRegExp(version)}(?![\\w-])(?!\\.\\d)`, "i");
}

/**
 * Pure gate decision over already-fetched comments.
 *
 * A comment satisfies the gate only when ALL hold (fail closed on each):
 *  - authored by the operator (case-insensitive login compare)
 *  - a genuine top-level approval assertion — the phrase is in prose, not
 *    inside a code span / fenced block / block quote, not negated, and not
 *    governed by an instructional/handoff verb (isGenuineApprovalAssertion)
 *  - created strictly AFTER the release commit being tagged (`releaseRef`), so
 *    an approval carried over from a prior/reverted cut cannot authorize a
 *    later one. A comment with a missing/unparseable `createdAt` cannot be
 *    verified as fresh and is refused.
 *
 * @param {object} p
 * @param {string} p.version — SemVer version (no leading `v`)
 * @param {string} p.operator — operator login (case-insensitive compare)
 * @param {Array<{author: string, body: string, createdAt?: string}>} p.comments — candidate comments
 * @param {string} p.releaseRef — ISO timestamp of the release commit being approved
 * @param {string | null} [p.packageName] — package with its own approval text (null: dev-loops)
 * @returns {{ applies: boolean, approved: boolean, refusal: string | null }}
 */
export function resolveApprovalState({ version, operator, comments, releaseRef, packageName = null }: { version: string; operator: string; comments: Comment[]; releaseRef: string; packageName?: string | null }) {
  if (typeof version !== "string" || version.trim().length === 0) {
    throw new Error("version must be a non-empty string");
  }
  if (typeof operator !== "string" || operator.trim().length === 0) {
    throw new Error("operator must be a non-empty string");
  }
  const distTag = resolveNpmDistTag(version); // throws on garbage (fail closed)
  if (distTag !== "latest") {
    return { applies: false, approved: false, refusal: null };
  }
  // A stable release REQUIRES a resolvable release-commit reference: without it
  // the staleness check cannot run, so fail closed rather than skip it.
  const releaseEpoch = Date.parse(releaseRef);
  if (!Number.isFinite(releaseEpoch)) {
    throw new Error("releaseRef must be a parseable ISO timestamp of the release commit being approved — fail closed");
  }
  const pattern = approvalPattern(version, packageName);
  const release = releaseName(version, packageName);
  const operatorLower = operator.trim().toLowerCase();
  const genuine = (Array.isArray(comments) ? comments : []).filter(
    (c) =>
      c &&
      typeof c.author === "string" &&
      typeof c.body === "string" &&
      c.author.trim().toLowerCase() === operatorLower &&
      isGenuineApprovalAssertion(c.body, pattern),
  );
  // Post-date: a genuine assertion counts only when its createdAt is parseable
  // AND strictly after the release commit. Partition the non-approving remainder
  // so the refusal is accurate: a parseable-but-earlier
  // timestamp is STALE; an absent/unparseable timestamp is UNVERIFIABLE — both
  // fail closed, but they are distinct operator-facing situations.
  const stale: Comment[] = [];
  const unverifiable: Comment[] = [];
  let approved = false;
  for (const c of genuine) {
    const created = Date.parse(c.createdAt ?? "");
    if (!Number.isFinite(created)) unverifiable.push(c);
    else if (created > releaseEpoch) approved = true;
    else stale.push(c);
  }
  if (approved) {
    return { applies: true, approved: true, refusal: null };
  }
  // Prefer the stale message when any matching approval carried a real,
  // too-early timestamp (the carried-over/reverted-cut hole); fall back to the
  // unverifiable message when the only matches lack a parseable created_at.
  let refusal;
  if (stale.length > 0) {
    refusal = `stable release ${release} blocked: the only matching operator approval(s) predate the release commit being tagged (stale). `
      + `An approval carried over from a prior or reverted cut does NOT authorize this release; `
      + `the operator (@${operator}) must post a fresh "approve release ${release}" AFTER the current release commit.`;
  } else if (unverifiable.length > 0) {
    refusal = `stable release ${release} blocked: a matching operator approval was found but its freshness cannot be verified — the comment has no parseable created_at timestamp, `
      + `so the gate cannot confirm it post-dates the release commit. Fail closed: the operator (@${operator}) must post a fresh "approve release ${release}" whose timestamp is resolvable.`;
  } else {
    refusal = `stable release ${release} blocked: no explicit operator release approval record found. `
      + `Expected an issue comment by the operator (@${operator}) stating "approve release ${release}" `
      + `(as a top-level assertion, not quoted in a code span or handoff text, posted after the release commit), `
      + `or the operator running the publish commands themselves. Blanket merge authorizations and `
      + `generic continue instructions do NOT satisfy this gate.`;
  }
  return { applies: true, approved: false, refusal };
}

/**
 * Append one record to the shared gh call log (same path and fields as @dev-loops/core's recordGhCall).
 * Zero-dependency copy: this script runs before `npm ci`. Swallows every error.
 */
function recordGhCall(args: string[], { durationMs, status, stderr = null }: { durationMs: number; status: number; stderr?: string | null }) {
  try {
    const override = String(process.env.DEVLOOPS_GH_CALL_LOG ?? "").trim();
    let file = override && path.isAbsolute(override) ? override : null;
    if (file === null) {
      const listing = execFileSync("git", ["worktree", "list", "--porcelain"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 });
      const main = /^worktree (.+)$/mu.exec(listing)?.[1];
      if (!main) return;
      file = path.join(main, "tmp", "gh-calls.jsonl");
    }
    // Mirror core describeGhCall/extractPr for the `gh api <endpoint>` shapes this script uses.
    const words: string[] = [];
    for (const arg of args.slice(0, 3)) {
      if (arg.startsWith("-") || /^\d+$/u.test(arg)) break;
      words.push(arg);
    }
    const subcommand = words.join(" ");
    const valueFlags = new Set(["-F", "-f", "--field", "--raw-field", "-H", "--header", "--jq", "-q", "-X", "--method", "--input", "-t", "--template", "--hostname", "--cache", "-p", "--preview"]);
    const endpoint = args[0] === "api" ? args.slice(1).find((a, i, rest) => !a.startsWith("-") && !valueFlags.has(rest[i - 1]!)) : undefined;
    const prMatch = endpoint === undefined ? null : /\/(?:pulls|issues)\/(\d+)(?:\/|$)/u.exec(endpoint);
    const pr = prMatch ? Number(prMatch[1]) : null;
    mkdirSync(path.dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify({ timestamp: new Date().toISOString(), script: path.basename(process.argv[1] ?? ""), pr, kind: args[0] === "api" && args[1] !== "graphql" ? "rest" : "graphql", subcommand, durationMs, status, rateLimited: stderr === null ? (status === 0 ? false : null) : status !== 0 && /rate limit|was submitted too quickly/i.test(String(stderr)) })}\n`);
  } catch { /* swallow */ }
}

/** `execFileSync` that records `gh` calls. Rethrows the original error. */
function execFileSyncRecorded(command: string, args: string[], options: ExecFileSyncOptions) {
  if (command !== "gh") return execFileSync(command, args, options);
  const started = Date.now();
  try {
    const out = execFileSync(command, args, options);
    recordGhCall(args, { durationMs: Date.now() - started, status: 0 });
    return out;
  } catch (err) {
    const { status, stderr } = err as { status?: unknown; stderr?: unknown };
    recordGhCall(args, { durationMs: Date.now() - started, status: typeof status === "number" ? status : 1, stderr: stderr == null ? null : String(stderr) });
    throw err;
  }
}

// Release scripts import nothing from @dev-loops/core (import-closure test), so the shared gh throttle
// is reached by running its slot child by path. A failed slot fails closed. The 60_000 timeout mirrors SYNC_SLOT_TIMEOUT_MS (gh-wire/src/gh-throttle.ts), which the closure rule keeps this script from importing.
const ghSlotScript = () => fileURLToPath(new URL("../../packages/gh-wire/src/gh-throttle-slot.ts", import.meta.url));
function ghExecFileSync(command: string, args: string[], options: ExecFileSyncOptions) {
  if (command === "gh") {
    try {
      execFileSync(process.execPath, [ghSlotScript()], { stdio: ["ignore", "ignore", "pipe"], timeout: 60_000 });
    } catch (error) {
      const { stderr, message } = error as Error & { stderr?: unknown };
      throw Object.assign(new Error(`gh throttle unavailable: ${String(stderr ?? message).trim()}`), { code: "GH_THROTTLE_UNAVAILABLE", cause: error });
    }
  }
  return execFileSyncRecorded(command, args, options);
}

/** Run a bounded `gh` call; throws (fail closed) on any non-zero exit. */
function runGh(args: string[], { ghCommand = "gh", runChild = ghExecFileSync }: { ghCommand?: string; runChild?: RunChild } = {}) {
  const stdout = runChild(ghCommand, args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  return stdout;
}

/**
 * Candidate comments: every issue and PR comment of the repository updated since
 * the release commit date, all pages. Search is not used because its index lags.
 * The author, text and freshness checks stay in resolveApprovalState.
 * Raw `gh api` output is parsed in-script via `JSON.parse` (not `gh --jq`), so
 * the gate's decision never depends on jq parsing behavior.
 */
function fetchApprovalCandidates({ repo, since, ghCommand, runChild }: { repo: string; since: string; ghCommand?: string; runChild?: RunChild }): Comment[] {
  const body = runGh(
    ["api", "-X", "GET", `repos/${repo}/issues/comments`, "-f", `since=${since}`, "-f", "per_page=100", "--paginate", "--slurp"],
    { ghCommand, runChild },
  );
  let parsed;
  try {
    parsed = JSON.parse(String(body));
  } catch {
    throw new Error(`release-approval comment fetch returned non-JSON output — fail closed`);
  }
  // --slurp wraps every page into one array of page-arrays. created_at is
  // required downstream: a comment without it can never verify as fresh.
  return [parsed]
    .flat(2)
    .filter((c) => typeof c?.user?.login === "string" && typeof c?.body === "string")
    .map((c) => ({ author: c.user.login, body: c.body, createdAt: c.created_at }));
}

/**
 * Resolve the release commit's committer date (ISO) — the reference the
 * post-date/staleness check compares approval comments against. Both
 * release workflows check out the tag commit at HEAD (`fetch-depth: 0`), so
 * HEAD is the release commit being approved. `--release-commit-date` overrides
 * it (tests, or a caller that already resolved the tag date). Fail closed: an
 * unresolvable date throws so the gate cannot silently skip the staleness
 * check.
 */
export function resolveReleaseCommitDate({ override = null, gitCommand = "git", runChild = execFileSync }: { override?: string | null; gitCommand?: string; runChild?: RunChild } = {}) {
  if (typeof override === "string" && override.trim().length > 0) {
    if (!Number.isFinite(Date.parse(override.trim()))) {
      throw new Error(`--release-commit-date "${override}" is not a parseable timestamp — fail closed`);
    }
    return override.trim();
  }
  const out = runChild(gitCommand, ["show", "-s", "--format=%cI", "HEAD"], { encoding: "utf8" });
  const date = String(out ?? "").trim();
  if (!Number.isFinite(Date.parse(date))) {
    throw new Error("could not resolve the release commit date from git HEAD (%cI) — fail closed");
  }
  return date;
}

/** `v<version>`, or `<package> v<version>`: the words after `approve release`. */
function releaseName(version: string, packageName: string | null | undefined) {
  return packageName ? `${packageName} v${version}` : `v${version}`;
}

export function verifyReleaseApproval({ version, repo, packageName = null, operator = null, releaseCommitDate = null, ghCommand = "gh", runChild = ghExecFileSync, runGit = execFileSync }: { version: string; repo: string; packageName?: string | null; operator?: string | null; releaseCommitDate?: string | null; ghCommand?: string; runChild?: RunChild; runGit?: RunChild }) {
  version = version.trim();
  const distTag = resolveNpmDistTag(version); // throws on garbage -> usage error upstream
  if (distTag !== "latest") {
    return { ok: true, applies: false, message: `prerelease v${version} publishes under dist-tag "${distTag}"; the stable-release operator-approval gate does not apply (prerelease flow unchanged).` };
  }
  // git resolution uses runGit (default execFileSync), kept distinct from the
  // gh runChild so an injected gh fake is never mistaken for a git response.
  const releaseRef = resolveReleaseCommitDate({ override: releaseCommitDate, runChild: runGit });
  // The operator is the repo owner, which the `--repo` slug already names
  // (owner/name). Derive it from `--repo` so the gate honors its own `--repo`
  // argument instead of depending on the CWD's git remote (`gh api repo`), which
  // fails closed from outside a checkout — or against a different repo than CWD —
  // even when approval exists.
  const operatorLogin = (operator ?? repo.split("/")[0]).trim();
  if (!operatorLogin) {
    throw new Error("operator login could not be resolved (repo slug has no owner) — fail closed");
  }
  const comments = fetchApprovalCandidates({ repo, since: releaseRef, ghCommand, runChild });
  const decision = resolveApprovalState({ version, operator: operatorLogin, comments, releaseRef, packageName });
  if (!decision.approved) {
    return { ok: false, applies: true, refusal: decision.refusal };
  }
  return { ok: true, applies: true, message: `operator release approval for ${releaseName(version, packageName)} verified (comment by @${operatorLogin}).` };
}

interface Args extends OutputOptions {
  version?: string;
  repo?: string;
  packageName?: string;
  operator?: string;
  releaseCommitDate?: string;
}

// A hand parser: the release workflows run this file before any install.
function parseArgs(argv: string[]): Args {
  if (argv.length === 0) throw new Error("no arguments: --version and --repo are required");
  const options: Args = { silent: false };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--version") {
      options.version = argv[++i];
    } else if (token === "--repo") {
      options.repo = argv[++i];
    } else if (token === "--package") {
      // Only a name the operator-line registry covers; any other value must not fall back to the dev-loops text.
      options.packageName = argv[++i] ?? "";
      if (options.packageName !== "gh-wire") throw new Error("--package accepts only gh-wire");
    } else if (token === "--operator") {
      options.operator = argv[++i];
    } else if (token === "--release-commit-date") {
      options.releaseCommitDate = argv[++i];
    } else if (token === "--jq") {
      options.jq = argv[++i];
      if (options.jq == null) throw new Error("--jq requires a filter");
    } else if (token === "--silent" || token === "-s") {
      options.silent = true;
    } else if (token === "--help" || token === "-h") {
      return { help: true };
    } else {
      throw Object.assign(new Error(`Unknown argument: ${token}`), { recovery: `Rerun without ${token} and any value given with it; run the script with --help to list the accepted flags.` });
    }
  }
  if (!options.version) throw new Error("--version is required (the workflows always pass it)");
  if (!options.repo) throw new Error("--repo <owner/name> is required");
  if (!/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(options.repo)) throw new Error(`--repo must be owner/name shape: ${options.repo}`);
  resolveNpmDistTag(options.version); // a version that is no SemVer is a usage error
  return options;
}

interface Result {
  ok: boolean;
  applies?: boolean;
  message?: string;
  error?: string | null;
}

// A gh or network failure and a refusal are results with ok false, so --jq and --silent apply to them.
function checkApproval({ version, repo, packageName, operator, releaseCommitDate }: Args): Result {
  let result;
  try {
    result = verifyReleaseApproval({ version: version!, repo: repo!, packageName, operator, releaseCommitDate });
  } catch (err) {
    return { ok: false, error: `operator-approval check failed closed: ${(err as Error)?.message ?? err}` };
  }
  if (!result.ok) {
    process.stderr.write(`::error::${result.refusal}\n`);
    return { ok: false, error: result.refusal };
  }
  return result;
}

const SHELL: CommandShell<Args, Result> = {
  usage: `${USAGE}\n`,
  parse: parseArgs,
  argumentExit: 2,
  formatArgumentError: (error) => {
    const { message, recovery } = error as Error & { recovery?: string };
    return JSON.stringify({ ok: false, error: message, recovery, usage: USAGE });
  },
  operate: checkApproval,
  strictPaths: false,
  // A clean --jq false must not mask a refusal.
  exitCode: (result, _options, code) => (!result.ok && code === 0 ? 1 : code),
};

export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
