#!/usr/bin/env node
/**
 * PreToolUse Bash gate hook (#773).
 *
 * An allowed main-session call that names the merge script also writes the one-use merge-owner grant
 * that the merge wrapper consumes (ADR 3897).
 *
 * Blocks these commands on the target repo; everything else passes through:
 *   - `gh pr create` — blocked outright (no gate evidence to check): PR creation must flow through
 *     the canonical wrapper scripts/github/create-pr.mjs (dev-loops pr create), which always drafts
 *     and self-assigns. Closes the hole where raw `gh pr create` opens a ready PR (draft-first breach).
 *   - `gh pr ready` — needs a clean draft_gate verdict (via scripts/loop/pre-pr-ready-gate.mjs).
 *   - `gh pr merge` — blocked outright; use scripts/github/merge-pr.mjs. Its gate evidence check
 *     requires a clean draft_gate transition record + current-head pre_approval_gate
 *     (GATE-COMMENT-DRAFT-REQUIREMENTS in skills/docs/gate-review-comment-contract.md).
 *   - `decideBashGate` and the token rules below decide every command; the hook has no separate pre-check list.
 *   - in a managed repo the whole command is denied for EVERY actor (`OPERATOR-OWNED-LINE`) when its tokens hold
 *     `gh`, `issue|pr`, `comment` and a body flag or an editor flag (`--editor`, `--edit*`, a short cluster with `e`);
 *     `gh`, `pr`, `review` and a body flag; `gh`, `issue|pr`, `close|reopen` and `--comment*` or a short cluster with `c`
 *     (a `-c` directly after a shell word such as `sh` is the shell's flag and is ignored); or `gh`, `api`, `graphql`
 *     and a token holding `addComment`, `updateIssueComment` or `addPullRequestReview`, or `gh`, `api` and an
 *     `issues/<n>/comments` or `issues/comments/<id>` write (`segmentWriteKind`). The substring match denies
 *     `addPullRequestReviewComment` and `addPullRequestReviewThread` on purpose. A `$'...'` (ANSI-C) word in a command
 *     that holds `gh` and also `issue|pr` with `comment|review|close|reopen`, or `api graphql`, is denied too (fail closed:
 *     the decoded flag is not judged); a `$'...'` word in any other `gh` command (a read) passes. The deny reason names the sanctioned
 *     writers (comment-issue.mjs and edit-comment.mjs) even when the decider also denies the command.
 *   - `RAW-GH-WRAPPER-ONLY` — in a managed context, for every actor and any `--repo`, a raw `gh issue create|edit|close|reopen` or
 *     `gh label create` is denied (a `--help` form passes); a raw `gh issue view`, `gh issue list` or `gh pr view` passes;
 *     the deny names the sanctioned wrapper (`RAW_GH_WRAPPERS` in the shared module).
 *     A subagent's raw `gh run rerun` is denied too; role null keeps it.
 *     A subagent's raw `gh issue create` is checked first by the subagent external-write deny and keeps its terminal
 *     `SUBAGENT_EXTERNAL_WRITE` stop; role null gets the `create-issue.mjs` marker.
 *   - in a managed repo the whole command is denied when its tokens (any segment, any order; comma brace groups and
 *     `${VAR:-x}` forms split; a sequence group `{x..y}` stays outside the token model) hold `gh`, `pr`, `edit|create` and a body flag, or `gh`, `api` and a body
 *     field or `--input` on a pull, issue, GraphQL or unresolved endpoint, or `gh`, `api`, `graphql` and
 *     `updatePullRequest`, `updateIssue` or `body` (`segmentWriteKind`). Reads through shell wrappers and
 *     fails closed on incomplete input. Quoted and heredoc data are blanked for body matching.
 *   - raw `gh pr edit` body writes (`--body`/`--body-file`/`-b`/`-F`; `gh pr create` is covered by the token rule above only) and `gh api` body writes to
 *     `pulls/<n>` or `issues/<n>` (a `body` field via `-f`/`-F`/`--field`/`--raw-field`, an
 *     `--input` payload, or a `gh api graphql` `updatePullRequest`) — blocked actor-independently
 *     (`ADR-TRIPWIRE-STANDING-WAIVER`): the sanctioned launcher writers are the only route for these
 *     `gh pr` and `gh api` body writes, because they refuse a hand-written `adr-tripwire:allow` line.
 *     A process wrapper in front of the write cannot hide it: in a managed repo the whole-command token
 *     rule above also denies `gh`, `api` and a body field (`-f`/`-F`/`--field`/`--raw-field` `body=`) or
 *     `--input` on a protected endpoint, in any order and behind any wrapper.
 *     The raw `gh issue edit <n> --body`/`--body-file` command line form is NOT covered by this deny;
 *     `RAW-GH-WRAPPER-ONLY` denies it.
 *   - `timeout N <sanctioned command>` — blocked outright: the wrapper hides the `dev-loops-run`
 *     head from operator allow rules. Run the command bare; wait/probe tools bound themselves.
 *   - `git stash` — blocked outright: `refs/stash` is shared across every worktree over this
 *     repo's one `.git` directory (skills/docs/worktree-guidance.md#never-git-stash-in-a-shared-git-layout).
 *   - `bun run verify` / `bun test` / `vitest` / `npm test` / `npm run test` / `bun run build` /
 *     `npm run build` (and yarn/pnpm equivalents) — blocked ONLY from the dev-loop COORDINATOR
 *     (agent_type "dev-loop" or "gate-coordinator"), opt-in via `DEVLOOPS_COORDINATOR_READONLY=1` (#2082). Worker
 *     subagents (developer/fixer/quality/review) may run these freely.
 *   - the `fixer` agent passes through, and its exact sanctioned work-order pull line
 *     records its agent_id as the binding the Write/Edit guard checks (ADR 0107); a modified
 *     fixer pull line (prefix, suffix, redirect, `cd`) is denied with the exact line to run.
 *     The fixer Bash commit/push boundary is owned by issue 2534.
 *   - a shell write to a repository file (`OPS-EDITOR-TOOL-WRITES`, issue 2683): a redirect, `tee`, `sed -i`, `perl -i`, a `cp`/`mv`/`rm`
 *     target, or a `tmp/` script run, from a coordinator (`DEVLOOPS_COORDINATOR_READONLY=1`) or a developer or fixer (always on).
 *     `shellWriteTargets` reads the targets; the hook classifies each with `classifyRepoMutation`; `decideBashGate` applies the role table.
 *   - a subagent command with the word `commit` while the merge wrapper file or index entry differs from the HEAD blob in any
 *     worktree of the project or cwd repository, or while git cannot report it in time (ADR 4299). The operator commits that edit.
 *     A filter, encoding or ident attribute on the wrapper and a worktree without `.git` count as dirty. With clean worktrees,
 *     a commit that uses git plumbing (`GIT_DIR`, `--work-tree`, `commit-tree` and the like) is still denied.
 *   - every command from the read-only `judge` subagent except its sanctioned work-order pull
 *     (`dev-loops-run scripts/github/pull-work-order.mjs <executionIdentity>`, ADR 0106, ADR 0115, or its
 *     `--repo-root <root>` form when the safe root holds the execution index entry, ADR 3887, or its template
 *     pull forms `--role <role> <executionIdentity>` and `--role <role>`, ADR 2482),
 *     its decision check (`check-judge-decision.mjs`) and its read-only search commands (ADR 0269).
 */
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { decideBashGate, FIXER_AGENT_TYPE, isFixerPullAttempt, normalizeAgentType, parseRoleTemplatePullLine, parseRootContextPullLine, workerContextRole } from "./_hook-decisions.mjs";
import { withHookMarker } from "./_bash-gate-decisions.mjs";
import { gitEnv, indexedPullBinding, listCheckouts, parseFixerPullCommand, parseTemplatePullBinding, parseWorkerContextPull, recordFixerAgentBinding } from "./_fixer-grants.mjs";
import {
  commandContainsGhPrMerge,
  commandNamesCommit,
  commandNamesMergeScript,
  extractPrNumberFromGhPrReadyAnywhere,
  extractPrNumberFromGhPrMergeAnywhere,
  normalizeGitHubRepoSlug,
  rawBodyWriteApiTargetsProtectedPath,
  rawBodyWriteCommandView,
  rawBodyWriteSegments,
  shellWriteTargets,
  tokenizeShellCommand,
  UNRESOLVABLE_WORD_RE,
} from "./_bash-command-classify.mjs";
import { classifyRepoMutation } from "./_worktree-guard.mjs";
import { writeMergeOwnerGrant } from "./_ask-merge-approval.mjs";

import { readHookInput, emitDeny, emitAllow, denyOnThrow } from "./_hook-io.mjs";

denyOnThrow();

const input = readHookInput();
const command = input?.tool_input?.command;
// Claude exposes `agent_type` only inside a subagent; null in the main agent. Scopes the
// external-write guard (raw `gh issue comment` etc. is blocked only from a subagent).
const agentType = typeof input?.agent_type === "string" ? input.agent_type : null;

const cwd = typeof input?.cwd === "string" && input.cwd ? input.cwd : process.cwd();

// Fixer grant binding (ADR 0107): the sanctioned pull line binds the pull's grant to this fixer's
// agent_id (see _fixer-grants.mjs); the Write/Edit guard honors only a bound grant. The bound template
// pull `--role fixer <executionIdentity>`, plain or with `--repo-root`, records a second, template binding (ADR 2482).
const isFixer = normalizeAgentType(agentType) === FIXER_AGENT_TYPE;
// Bound template pulls record any role. Editing workers record both pulls.
const fixerAttempt = isFixer && isFixerPullAttempt(command);
const workerContext = parseWorkerContextPull(command, agentType);
const templatePull = parseRoleTemplatePullLine(command);
// A pull that names `--repo-root` lists the checkouts of that repository, which may differ from the session's.
const namedRoot = workerContext?.root ?? templatePull?.root ?? (fixerAttempt ? parseRootContextPullLine(command)?.root : null) ?? null;
const checkouts = fixerAttempt || workerContext || templatePull?.executionIdentity ? listCheckouts(namedRoot ?? cwd) : [];
const mainRoot = checkouts[0]?.root ?? null;
const binding = fixerAttempt ? parseFixerPullCommand(command, mainRoot)
  : workerContext ? indexedPullBinding(workerContext, checkouts) : parseTemplatePullBinding(command, checkouts, agentType);
if (binding) {
  const receiptRoot = workerContextRole(agentType) ? mainRoot : binding.root ?? mainRoot;
  recordFixerAgentBinding(receiptRoot, { agentId: input?.agent_id, ...binding });
}

// Token deny: the whole command is a body write when its tokens, across all segments and pipes and
// in any order, hold `gh`, `pr`, `edit|create` and a body flag (`--body*`, or a short cluster with
// `b`/`F`: `-b`, `-bx`, `-b=x`, `-Fwaiver.md`, `-db`), or hold `gh`, `api` and a body field (`-f body=`,
// `-F body=`, `--field body=`, `--raw-field body=`) or `--input`, or `gh`, `api`, `graphql` and `updatePullRequest`/`updateIssue`/`body`. `$(`, `)`, backticks, braces and commas split tokens so a
// command substitution or comma brace group is seen (a sequence group `{x..y}` stays literal), a `${VAR:-gh}` default counts as a token, and `gh` matches by basename (`/usr/bin/gh`). No head, wrapper or echo exemption: fails closed.
// A process wrapper needs no parser: the rules read every token of the command.
// Comment writes use the same token model: `comment` with a body or editor flag, `pr review` with a body flag, `close|reopen` with a comment flag, and graphql comment or review mutations.
// `--{body,x}` expands to `--body`, `--x`: one innermost comma group per pass; a comma-less group nested in it stays literal.
// The product of the group sizes is exponential, so a word past BRACE_EXPANSION_CAP returns null and the caller fails closed.
const BRACE_EXPANSION_CAP = 64;
function braceExpansions(value) {
  let words = [value];
  for (;;) {
    let expanded = false;
    let total = 0;
    let over = false;
    words = words.flatMap((word) => {
      if (over) return [];
      // Linear scan for the first innermost `{...,...}` group; a regex here backtracks quadratically on an unclosed `{`.
      // A stack keeps the enclosing group when a comma-less group closes inside it (`--bo{dy,x{y}}`).
      const stack = [];
      let open = -1;
      let end = -1;
      for (let k = 0; k < word.length && end < 0; k++) {
        const c = word[k];
        if (c === "{") stack.push({ at: k, comma: false });
        else if (c === ",") { if (stack.length) stack[stack.length - 1].comma = true; }
        else if (c === "}") {
          const group = stack.pop();
          if (group?.comma) { open = group.at; end = k; }
        }
      }
      if (end < 0) { total++; return [word]; }
      expanded = true;
      // Count the alternatives before building them: the cap holds before allocation, not after the pass.
      let alts = 1;
      for (let k = word.indexOf(",", open); k >= 0 && k < end; k = word.indexOf(",", k + 1)) alts++;
      total += alts;
      if (total > BRACE_EXPANSION_CAP) { over = true; return []; }
      return word.slice(open + 1, end).split(",").map((alt) => word.slice(0, open) + alt + word.slice(end + 1));
    });
    if (over) return null;
    if (!expanded) return words;
  }
}

function segmentWriteKind(command, bodyCommand = null) {
  let overCap = false;
  // Normalize the raw text once: delete quotes and backslash, turn substitution and shell punctuation into spaces
  // (braces and commas stay for the brace rules below), so `$(gh pr "edit" ...)` and `ed"it"` need no parser.
  // The tokenizer's decoded word values (ANSI-C `$'\x65dit'` becomes `edit`, also inside substitutions) join the set.
  // Backtick substitutions are not in `subs`: tokenize each terminated tick's text too (the text between the backticks, unescaped as bash does: \` \$ \\ lose the backslash; nested ticks recurse).
  const decodedWords = (segments) => segments.flatMap((s) => s.words.flatMap((w) => [w.value, ...decodedWords(w.subs.flatMap((x) => x.segments))]));
  // A decoded word that still holds `$'` is a nested shell string (`bash -c "gh pr reopen 5 $'\x2dc' x"`): the inner shell decodes it,
  // so tokenize its value again. Past the depth bound the command fails closed (overCap).
  const decodedOf = (text, depth = 0) => {
    const t = tokenizeShellCommand(text);
    const own = decodedWords(t.segments);
    // A value that tokenizes back to itself is raw substitution text (`$(tr $'\n' ' ')`): its inner words are already in `own`, so stop.
    if (depth > 0 && own.includes(text)) return own;
    // Returns one flat word list: own words, each tick's words and each nested string's words.
    return [...own, ...t.ticks.flatMap((k) => decodedOf(k.slice(1, -1).replace(/\\([`$\\])/g, "$1"), depth)),
      ...own.filter((v) => v.includes("$'")).flatMap((v) => depth >= 3 ? (overCap = true, []) : decodedOf(v, depth + 1))];
  };
  // A backslash-newline is a line continuation: bash joins the words (`-\<nl>c` is `-c`), so delete it before the whitespace split.
  const plainWords = command.replace(/\\\r?\n/g, "").replace(/['"\\]/g, "").replace(/[`$();|&<>\s]+/g, " ").split(" ").filter(Boolean);
  const decoded = decodedOf(command);
  const words = [...plainWords, ...decoded].filter(Boolean);
  const splitWord = (w) => w.split(/[\s=$(){},`]+/).filter(Boolean);
  const expand = (ws) => ws.flatMap((word) =>
    [...(braceExpansions(word) ?? (overCap = true, [])).flatMap((e) => [e, ...splitWord(e)]), ...splitWord(word)
      // `${G:-gh}` leaves `G:-gh`: also keep the default value. Needs a leading name, so `--body`/`-b` are untouched.
      .flatMap((t) => [t, t.replace(/^[A-Za-z_]\w*:?[-+]/, "")])]);
  const tokens = expand(words);
  // Tokens are lower-cased: on case-insensitive filesystems `GH` runs the real gh. Every pattern below is lower-case.
  const has = (test) => tokens.some((token) => test(token.toLowerCase()));
  // `-S`/`-iS` before `gh` covers `env -Sgh` / `env -iSgh`, where the split-string value joins the option cluster.
  if (overCap) return "body";
  if (!has((t) => /^(?:-[a-z]*s)?gh$/.test(t.split("/").pop()))) return null;
  const bodyFlag = () => has((t) => t.startsWith("--body") || /^-[^-]*[bf]/.test(t));
  const isPrBody = has((t) => t === "pr") && has((t) => t === "edit" || t === "create") && bodyFlag();
  const isApiBody = has((t) => t === "api") && (has((t) => t.startsWith("--input")) ||
      (has((t) => /^(?:-f|--(?:raw-)?field)$/.test(t)) && has((t) => t === "body")) || has((t) => /^-fbody$/.test(t)) ||
      (has((t) => t === "graphql") && has((t) => /update(?:pullrequest|issue)/.test(t) || t === "body")));
  if (bodyCommand !== null) return isPrBody || (isApiBody && rawBodyWriteApiTargetsProtectedPath(bodyCommand)) ? "body" : null;
  const isBody = isPrBody || isApiBody;
  const issueOrPr = has((t) => t === "issue" || t === "pr");
  // `comment` opens an editor on `-e`/`--editor` (or edits on `--edit-last`), so GH_EDITOR can supply the body: these count as body flags.
  const editorFlag = () => has((t) => t.startsWith("--edit") || /^-[^-]*e/.test(t));
  // A `-c` that directly follows a shell word (`sh -c "..."`) is the shell's own flag. The shell word is bare or an absolute path;
  // a relative path such as the branch `feat/zsh` is an argument. The shell word must also come before the first `gh` token
  // (command position): after `gh`, a bare `zsh` is a branch argument (`gh pr reopen zsh -c x`). Consecutive duplicates from the token
  // expansion collapse first, so adjacency holds. A `-c` anywhere else, or inside a short cluster, counts.
  const isGh = (t) => /^(?:-[a-z]*s)?gh$/.test(t.split("/").pop());
  const seq = expand(plainWords).map((t) => t.toLowerCase()).filter((t, i, all) => t !== all[i - 1]);
  const ghAt = seq.findIndex(isGh);
  const isShell = (t) => /^(?:\/(?:[^/]+\/)*)?(?:sh|bash|zsh|dash|ksh)$/.test(t ?? "");
  const shellFlag = (i) => isShell(seq[i - 1]) && i - 1 < ghAt;
  const closeComment = seq.some((t, i) => t.startsWith("--comment") || (/^-[^-]*c/.test(t) && !(t === "-c" && shellFlag(i))));
  // Raw comment and review writes (`OPERATOR-OWNED-LINE`): the sanctioned writers refuse an operator-owned line, a raw write does not.
  // Comment clauses win over the body clause: a graphql addComment with `-f body=...` is a comment write, not a PR-body write.
  const isComment = (issueOrPr && has((t) => t === "comment") && (bodyFlag() || editorFlag())) ||
    (has((t) => t === "pr") && has((t) => t === "review") && bodyFlag()) ||
    (issueOrPr && has((t) => t === "close" || t === "reopen") && closeComment) ||
    (has((t) => t === "api") && has((t) => t === "graphql") && has((t) => /addcomment|updateissuecomment|addpullrequestreview/.test(t))) ||
    // REST issue comment writes (`issues/<n>/comments`, `issues/comments/<id>`); `pulls/<n>/comments` stays a body write.
    (isBody && has((t) => t === "api") && has((t) => /issues\/(?:\d+\/)?comments(?:\/|$)/.test(t)));
  // An ANSI-C `$'...'` word in a comment-shaped or body-write command that runs `gh` is denied: bash decodes it to flags and words
  // the token model cannot judge (`$'\x2dc'`, `-$'c'`), so this fails closed instead of decoding and exempting.
  // A body write that holds one keeps the body reason; every other command gets the comment reason.
  // The decoded word set counts too: `eval gh pr reopen 5 \$\'\\x2dc\' x` has no literal `$'` in the raw text, but the outer shell hands eval the word `$'\x2dc'`.
  // Ceiling (`OPERATOR-OWNED-LINE`): a flag built at run time is not judged. A command substitution (`gh pr reopen zsh "$(printf '\x2dc')" x`)
  // or an eval string that composes `$'` from variables (`D=\$; Q=\'; eval "gh pr reopen zsh $D$Q\x2dc$Q x"`) leaves no literal flag or `$'`
  // in the raw text or the decoded words. The guard stops an instruction-following agent.
  // Only a command whose tokens also hold a comment, review, close or reopen word (issue|pr) or `api graphql` is denied;
  // a read or a data mention (`gh pr view 5 --jq $'.title'`) falls through to the normal return.
  const commentShaped = (issueOrPr && has((t) => /^(?:comment|review|close|reopen)$/.test(t))) ||
    (has((t) => t === "api") && has((t) => t === "graphql"));
  if ([command, ...decoded].some((w) => w.includes("$'")) && (isBody || commentShaped)) return isBody && !isComment ? "body" : "comment";
  return isComment ? "comment" : isBody ? "body" : null;
}

let repoRoot = null;
let repoSlug = null;
try {
  repoRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8" }).trim();
  const remote = execFileSync("git", ["config", "--get", "remote.origin.url"], {
    cwd: repoRoot,
    encoding: "utf8",
  }).trim();
  repoSlug = normalizeGitHubRepoSlug(remote);
} catch {
  // Not a git repo / no remote — repoSlug stays null; decider passes through.
}

// A repo is dev-loops-managed when a `.devloops` config exists at its root (the dev-loops-driven
// context) — replaces the old hardcoded-slug (`repoSlug === TARGET_REPO_SLUG`) comparison so the
// guard suite applies in any managed consumer repo, not only mfittko/dev-loops. The config loader
// (packages/core/src/config/config.mjs) accepts a bare `.devloops` file OR any of the
// `.yaml`/`.yml`/`.json` extensions; this hook is self-contained (cannot import @dev-loops/core),
// so the same small variant list is replicated inline rather than hardcoding the bare filename —
// a consumer configured via `.devloops.yaml` alone must still be recognized as managed, or every
// guard below fails open for it.
const DEVLOOPS_CONFIG_VARIANTS = ["", ".yaml", ".yml", ".json"];
const inManagedContext =
  repoRoot != null && DEVLOOPS_CONFIG_VARIANTS.some((ext) => fs.existsSync(path.join(repoRoot, `.devloops${ext}`)));
const managedRepoSlug = inManagedContext ? repoSlug : null;

const isMerge = typeof command === "string" && commandContainsGhPrMerge(command);
// Keep comment matching on the original text. Body matching may discard data and exempt literal API endpoints.
const writeKind = inManagedContext && typeof command === "string"
  ? segmentWriteKind(command) === "comment" ? "comment"
    : rawBodyWriteSegments(command).some((part) => segmentWriteKind(rawBodyWriteCommandView(part), part)) ? "body" : null
  : null;

let gatePassed = false;
let gateError = null;
let humanMergeOnly = false;
const launcher = fileURLToPath(new URL("../bin/dev-loops-run", import.meta.url));
function runHelper(script, args = [], override = null, options = {}) {
  return execFileSync(process.execPath, [...(override ? [override] : [launcher, script]), ...args], {
    cwd: repoRoot, encoding: "utf8", ...options,
  });
}
if (inManagedContext) {
  // When both verbs appear (compound command), apply the stricter merge gate.
  const pr = typeof command !== "string" ? null : isMerge ? extractPrNumberFromGhPrMergeAnywhere(command) : extractPrNumberFromGhPrReadyAnywhere(command);
  // STOP-HUMAN-MERGE-001 (#1622): resolve the repo's effective `autonomy.humanMergeOnly` via the
  // resolved toolchain (the hook bundle cannot import @dev-loops/core); fail
  // open (false) when the script is unavailable so the loop-level merge safety remains authoritative.
  if (isMerge && repoRoot) {
    try {
      humanMergeOnly = runHelper("scripts/loop/resolve-human-merge-only.mjs").trim() === "true";
    } catch {
      humanMergeOnly = false;
    }
  }
  // The gate scripts need `--repo <slug>`; when repoSlug is unresolved, skip running them and
  // leave gatePassed=false — the decider then denies ready/merge fail-closed rather than running
  // an ambiguous-repo evidence check.
  if (pr !== null && repoRoot && repoSlug) {
    // Each gate script is overridable for deterministic testing (stub instead of the
    // network-touching real guard). `gh pr ready` → draft-gate only; `gh pr merge` → the full
    // pre-merge evidence check (draft_gate + pre_approval_gate).
    const gateScript = isMerge ? "scripts/github/detect-checkpoint-evidence.mjs" : "scripts/loop/pre-pr-ready-gate.mjs";
    const override = isMerge ? process.env.DEVLOOPS_PRE_MERGE_GATE_SCRIPT : process.env.DEVLOOPS_PRE_PR_READY_GATE_SCRIPT;
    try {
      runHelper(gateScript, ["--repo", repoSlug, "--pr", String(pr)], override, { stdio: ["ignore", "ignore", "pipe"] });
      gatePassed = true;
    } catch (error) {
      const stderr = String(error?.stderr ?? "").trim();
      // Native loader/launcher diagnostics also exit 1; JSON evidence errors are not startup failures.
      const startupFailure = /^(?:dev-loops-run: (?:cannot resolve|cannot start)|Error(?: \[ERR_MODULE_NOT_FOUND\])?: Cannot find (?:module|package)|TypeError \[ERR_UNKNOWN_FILE_EXTENSION\]: Unknown file extension|Error \[ERR_UNSUPPORTED_DIR_IMPORT\]: Directory import|Error: (?:EACCES: permission denied|EPERM: operation not permitted), open |SyntaxError:)/m.test(stderr);
      // Exit 3 is TRUST_CONFIG_REFUSED_EXIT: its stderr JSON names the state and remedy, so surface it instead of a missing-verdict deny.
      if (typeof error?.status !== "number" || startupFailure || error.status === 3) {
        gateError = `could not run ${gateScript} via ${override || launcher} in consumer ${repoRoot}: ${stderr || error.message}`;
      }
    }
  }
}

// Boundary 3 (#2082): the coordinator verify-command delegation boundary, gated by the SAME flag
// as boundary 3 of pre-tool-use-write-guard.mjs (decideCoordinatorWriteGuard).
const enforceCoordinator = process.env.DEVLOOPS_COORDINATOR_READONLY === "1";

// OPS-EDITOR-TOOL-WRITES (issue 2683): resolve each shell write target against cwd and classify it with the Write guard's repo-mutation test.
// Only the guarded roles pay the git calls. An unresolvable target stays unclassified (the decider denies it fail closed).
// A `run` target counts only under the `tmp/` directory of the repository that holds the script (a worktree script is not a tmp script).
const shellWrites = typeof command === "string" && (/(?:^|:)(?:developer|fixer)$/.test(agentType ?? "") || (enforceCoordinator && /(?:^|:)(?:dev-loop|gate-coordinator)$/.test(agentType ?? "")))
  ? shellWriteTargets(command).flatMap((target) => {
    if (target.unresolvable) return [{ ...target, repoMutation: true, existingFile: false }];
    // This local catch keeps the specific shell-write deny when statSync throws here (ENAMETOOLONG, ELOOP, EACCES).
    // A launcher `run` target (`dev-loops-run tmp/...`) resolves against a checkout root, not cwd, so it needs no classification.
    if (target.launcher) return [{ ...target, repoMutation: true, existingFile: false }];
    try {
      const abs = path.resolve(cwd, target.path);
      const { isRepoMutation, targetReal, repoRoot } = classifyRepoMutation(abs);
      if (target.op === "run") return repoRoot !== null && targetReal.startsWith(`${repoRoot}/tmp/`) ? [{ ...target, repoMutation: true, existingFile: false }] : [];
      const stat = fs.statSync(abs, { throwIfNoEntry: false });
      // A copy into an existing directory lands on `<dir>/<basename(source)>`; a glob or `$` source names no file, so it is unresolvable.
      const into = target.op === "copy" && stat?.isDirectory() === true;
      if (into && isRepoMutation && (target.sources ?? []).some((s) => UNRESOLVABLE_WORD_RE.test(s))) return [{ ...target, unresolvable: true, repoMutation: true, existingFile: false }];
      const existingFile = isRepoMutation && (into ? (target.sources ?? []).some((s) => fs.existsSync(path.join(abs, path.basename(s)))) : stat !== undefined);
      return [{ ...target, repoMutation: isRepoMutation, existingFile, gitDir: targetReal.split("/").includes(".git") }];
    } catch {
      return [{ ...target, unresolvable: true, repoMutation: true, existingFile: true }];
    }
  })
  : [];

// ADR 4299: each worktree of the project repository (the root two levels above this hook) and of the cwd repository where the
// merge wrapper file or index entry differs from the HEAD blob. No worktree is inferred from the command words, because that
// inference cannot be made safe. Content is compared, because `git status` obeys skip-worktree, assume-unchanged and replace refs.
const MERGE_WRAPPER = "scripts/github/merge-pr.mjs";
// One budget for the whole check, well under the harness hook timeout (a hook that times out does not deny).
const CHECK_DEADLINE_MS = 8000;

// Raw blob ID of the worktree file, null when missing. A symlink at the file or above it never matches.
function worktreeBlobId(root, headId) {
  const file = path.join(root, MERGE_WRAPPER);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || fs.realpathSync(file) !== file) return "not a regular file";
  const bytes = fs.readFileSync(file);
  return createHash(headId?.length === 64 ? "sha256" : "sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

async function dirtyMergeScripts() {
  const deadline = Date.now() + CHECK_DEADLINE_MS;
  const left = () => Math.max(1, deadline - Date.now());
  const expired = `the merge wrapper check passed its ${CHECK_DEADLINE_MS} ms deadline`;
  const why = (error) => (Date.now() >= deadline ? expired : error.message);
  const headIds = new Map();
  const noGit = new Set();
  for (const dir of [fileURLToPath(new URL("../..", import.meta.url)), cwd]) {
    if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
    let step = "git worktree list";
    try {
      const fresh = listCheckouts(dir, { strict: true, timeout: left() }).filter(({ root, bare }) => {
        if (headIds.has(root) || !fs.statSync(root, { throwIfNoEntry: false })) return false;
        if (fs.existsSync(path.join(root, ".git"))) return true;
        // Only a bare entry is exempt: files can fake a git directory in a linked worktree.
        if (!bare) noGit.add(root);
        return false;
      });
      if (!fresh.length) continue;
      step = "git cat-file";
      const lines = execFileSync("git", ["-C", dir, "cat-file", "--batch-check"],
        { input: fresh.map(({ head }) => `${head}:${MERGE_WRAPPER}\n`).join(""), encoding: "utf8", env: gitEnv(), stdio: "pipe", timeout: left() }).split("\n");
      fresh.forEach(({ root }, i) => {
        const [id, type] = lines[i].split(" ");
        headIds.set(root, type === "blob" ? id : null);
      });
    } catch (error) {
      return [{ root: dir, error: `${step} failed: ${why(error)}` }];
    }
  }
  const queue = [...headIds];
  // Keyed by root, so the deadline reason names a root once.
  const dirty = new Map([...noGit].map((root) => [root, "the worktree directory has no .git entry"]));
  const run = promisify(execFile);
  // Each worktree has its own index and attributes, so these reads are two git calls per worktree, run in parallel.
  await Promise.all(Array.from({ length: 16 }, async () => {
    while (queue.length && Date.now() < deadline) {
      const [root, headId] = queue.shift();
      try {
        let same = worktreeBlobId(root, headId) === headId;
        if (same) {
          const read = (...args) => run("git", ["-C", root, ...args, "--", MERGE_WRAPPER], { env: gitEnv(), timeout: left() });
          const [index, attributes] = await Promise.all([read("ls-files", "-s"), read("check-attr", "filter", "working-tree-encoding", "ident")]);
          // A conversion attribute can commit content that differs from the bytes compared above.
          if (attributes.stdout.split("\n").some((line) => line && !line.endsWith(": unspecified"))) {
            dirty.set(root, "a filter, working-tree-encoding or ident attribute applies to the merge wrapper");
            continue;
          }
          // One `<mode> <id> <stage>` line. A conflict has several lines and never matches.
          const entries = index.stdout.split("\n").filter(Boolean);
          same = entries.length <= 1 && (entries[0]?.split(" ")[1] ?? null) === headId;
        }
        if (!same) dirty.set(root, null);
      } catch (error) {
        dirty.set(root, why(error));
      }
    }
  }));
  if (Date.now() >= deadline) dirty.set(cwd, expired);
  return [...dirty].map(([root, error]) => ({ root, error })).sort((a, b) => (a.root < b.root ? -1 : 1));
}

const checkMergeScript = agentType !== null && typeof command === "string" && commandNamesCommit(command);

const bashGateFacts = {
  mergeScriptDirty: checkMergeScript ? await dirtyMergeScripts() : undefined,
  command,
  shellWrites,
  repoSlug,
  managedRepoSlug,
  inManagedContext,
  gatePassed,
  gateError,
  agentType,
  humanMergeOnly,
  enforceCoordinator,
};
const COMMENT_TEXT =
  "OPERATOR-OWNED-LINE: this command holds the tokens of a raw GitHub comment or review write (gh, issue or pr, comment and a body or editor flag; pr review and a body flag; close or reopen with a comment flag; or a gh api graphql addComment, updateIssueComment or addPullRequestReview mutation, or a REST issues comment write; a `$'...'` ANSI-C word in a command that holds one of the comment, review, close or reopen words is denied too, because the decoded flag is not judged), so it is blocked for every actor. " +
  "Post a new comment with `dev-loops-run scripts/github/comment-issue.mjs --repo <owner/repo> --issue <n> --body-file <f>` and edit one with `dev-loops-run scripts/github/edit-comment.mjs`.";
const COMMENT_REASON = withHookMarker("OPERATOR-OWNED-LINE", COMMENT_TEXT);
const decision = decideBashGate(bashGateFacts);
// The decider decides first. Only the decider's raw write denies (the body-write rule, RAW-GH-WRAPPER-ONLY and the generic subagent external write deny) are replaced by the comment reason;
// a registered rule such as COPILOT-FOLLOWUP-REQUEST-HELPER-ONLY keeps its own remedy.
if (decision.decision === "deny") {
  // The decision object carries no rule ID, so the reason prefix identifies the rule.
  // The ADR-TRIPWIRE and RAW-GH-WRAPPER-ONLY denies get the recoverable comment text; the subagent ad-hoc write deny keeps its own stop marker.
  const reason = decision.reason ?? "";
  const replacement = reason.startsWith("ADR-TRIPWIRE-STANDING-WAIVER:") || reason.startsWith("RAW-GH-WRAPPER-ONLY:") ? COMMENT_REASON
    : reason.startsWith("Ad-hoc GitHub issue/PR creation") ? withHookMarker("SUBAGENT_EXTERNAL_WRITE", COMMENT_TEXT) : null;
  emitDeny(writeKind === "comment" && replacement ? replacement : decision.reason);
}
if (writeKind === "comment") {
  emitDeny(COMMENT_REASON);
}
if (writeKind === "body") {
  emitDeny(withHookMarker("ADR-TRIPWIRE-STANDING-WAIVER",
    "ADR-TRIPWIRE-STANDING-WAIVER: this command holds raw PR body-write tokens, body-write tokens for a pull, issue, GraphQL or unresolved API endpoint, or a brace expansion too large to read. " +
    "To read a body, use `dev-loops-run scripts/github/view-pr.mjs --repo <owner/repo> --pr <n> --json body`. " +
    "Write a PR body through the launcher: `dev-loops-run cli/index.mjs pr create` or `dev-loops-run cli/index.mjs pr edit` (it refuses a hand-written adr-tripwire:allow line). " +
    "Edit an issue body through `dev-loops-run cli/index.mjs issue edit`. " +
    "If a data word with many comma brace groups (a JSON or jq argument) tripped the size limit, write the data to a file and let a launcher command read it.",
  ));
}
// merge_owner_required: only a main-session call (neither subagent field) gets the one-use grant the merge wrapper consumes.
if (typeof command === "string" && !("agent_id" in input) && !("agent_type" in input) && commandNamesMergeScript(command)) {
  // A write error leaves the decision unchanged; the wrapper then refuses with its recovery.
  // A copy of the environment lets a test redirect the grant through the approval-directory override.
  try { writeMergeOwnerGrant(command, { ...process.env }); } catch {}
}
emitAllow();
