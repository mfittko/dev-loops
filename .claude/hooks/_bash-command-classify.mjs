// GENERATED from packages/core/src/loop/bash-command-classify.mjs by scripts/claude/generate-claude-assets.mjs — do not edit; edit the source and regenerate.
/**
 * Pure classification of shell command strings for the dev-loop gate boundary.
 *
 * Shared by the Pi extension (`extension/`, which imports them) and the Claude Code PreToolUse
 * Bash hook. Keeping one source of truth means the `gh pr ready` / merge detection is identical
 * across harnesses.
 *
 * Pure and side-effect free.
 */

import path from "node:path";

/**
 * The dev-loops repo itself. Retained ONLY for the Pi extension's
 * (`extension/post-merge-update.ts`) dev-loops-repo SELF-UPDATE scoping (`markPendingUpdate` /
 * `queueIfEligible`), which is legitimately anchored to this one repo, not to whatever repo the
 * harness happens to run in. Both harness guard suites — the Claude PreToolUse Bash gate
 * (`decideBashGate` in `hook-decisions.mjs`) and the Pi extension's `gh pr ready`/`gh pr merge`
 * guards (`post-merge-update.ts`) — now resolve the managed repo dynamically via
 * `deriveInManagedRepo` below instead of comparing against this hardcoded slug, so every guard
 * also applies in a dev-loops-managed consumer repo.
 */
export const TARGET_REPO_SLUG = "mfittko/dev-loops";

/** `.devloops` config file extensions checked (in order) to decide whether a repo root is
 * dev-loops-managed. Shared by every harness that resolves `inManagedContext` from the
 * filesystem (`fs.existsSync(path.join(repoRoot, \`.devloops${ext}\`))`). */
export const DEVLOOPS_CONFIG_VARIANTS = ["", ".yaml", ".yml", ".json"];

/**
 * Whether the current repo counts as "managed" for guard-gating purposes: inside a
 * dev-loops-managed context (a `.devloops` config exists at its root) AND, when the managed
 * repo's identity resolves, the cwd repo IS that managed repo. FAIL CLOSED: inside a managed
 * context whose identity can't be resolved (`managedRepoSlug` null), the guard suite still
 * applies rather than silently allowing everything.
 * @param {Object} [params]
 * @param {boolean} [params.inManagedContext] - Whether a `.devloops` config exists at the repo root.
 * @param {string|null} [params.managedRepoSlug] - Resolved owner/name of the managed repo, or null.
 * @param {string|null} [params.repoSlug] - Resolved owner/name of the cwd repo, or null.
 * @returns {boolean}
 */
export function deriveInManagedRepo({ inManagedContext = false, managedRepoSlug = null, repoSlug = null } = {}) {
  const managedSlug = (managedRepoSlug ?? "").trim().toLowerCase() || null;
  const cwdSlug = (repoSlug ?? "").trim().toLowerCase() || null;
  return Boolean(inManagedContext) && (managedSlug === null || cwdSlug === managedSlug);
}

/**
 * Whether an explicit `--repo`/`-R` (or `GH_REPO=`) target is PROVABLY a different repo than the
 * managed one — both slugs must resolve and differ. An unresolvable managed slug never proves
 * foreign-ness (fail closed: the guard stays active rather than waving an explicit flag through).
 * @param {string|null} explicitRepo
 * @param {string|null} managedRepoSlug
 * @returns {boolean}
 */
export function explicitRepoProvenForeign(explicitRepo, managedRepoSlug) {
  const managedSlug = (managedRepoSlug ?? "").trim().toLowerCase() || null;
  const explicit = (explicitRepo ?? "").trim().toLowerCase() || null;
  if (managedSlug === null || explicit === null) {
    return false;
  }
  // Both sides must be clean owner/name identities before we can prove foreign: a
  // managed slug that bypassed the normalizer (e.g. a hostile `acme/widgets;id` test
  // double) can't be trusted to prove anything about the explicit `--repo` — fail
  // closed (the managed-repo guard still applies) rather than wave it through.
  // A `.git` suffix may spell the managed repo, so such a name proves nothing.
  if (!isCleanRepoSlug(managedSlug) || !isCleanRepoSlug(explicit) || explicit.endsWith(".git")) {
    return false;
  }
  return explicit !== managedSlug;
}

/** Flags known to take a value argument for `gh pr ready` (not boolean flags). */
export const FLAGS_THAT_TAKE_VALUE = new Set(["-r", "--repo"]);

/**
 * Shell command separators that terminate one segment and begin the next.
 * Newline (`\n`) and carriage return (`\r`) are full command terminators in bash
 * (equivalent to `;`), and the Claude Code Bash tool accepts multi-line command
 * strings — so a segment must break on them too, else `echo hi\ngh pr create` evades
 * the gate. Used by all segment-splitting sites (DRY).
 * A `&` that belongs to a redirection (`2>&1`, `>&2`, `&>f`) is not a separator. This changes
 * segmentation for every gate that uses this regex (merge, stash, detached-wait, PR-number and
 * repo-flag extraction, and the Pi extension via extension/post-merge-update.ts). It is needed so
 * a redirection before a heredoc (`python3 -I 2>&1 <<EOF`) still reaches the interpreter scan.
 */
const SHELL_SEGMENT_SEPARATOR = /\s*(?:&&|\|\||;|\||(?<!(?<!\\)[<>])&(?!>)|\n|\r)\s*/;

/**
 * Strip a single balanced surrounding quote pair (`'…'` or `"…"`) from a shell arg value.
 * A repo flag value may reach us quoted (`--repo 'owner/name'`); the scope check compares against
 * the bare slug, so quotes must be normalized or a quoted on-target repo evades the guard.
 * ponytail: single balanced pair only — no full shell tokenization (mismatched/partial quotes stay).
 * @param {string|null} value @returns {string|null}
 */
function stripSurroundingQuotes(value) {
  if (value == null || value.length < 2) return value;
  const first = value[0];
  if ((first === "'" || first === '"') && value[value.length - 1] === first) {
    return value.slice(1, -1);
  }
  return value;
}

/**
 * Read an inline `GH_REPO=<value>` env-assignment prefix on a single command segment.
 * `gh` resolves its target repo from the `GH_REPO` env var, and a segment may set it inline
 * (`GH_REPO=owner/name gh issue create …`) — same targeting intent as `--repo owner/name`, so the
 * scope check must treat it the same or an off-cwd redirect evades the guard. Only the
 * FIRST leading env assignment matching `GH_REPO=` is read (env assignments precede the executable);
 * the value is quote-normalized. Ambient `process.env.GH_REPO` is out of scope — this is a static
 * command-string classifier, so only the inline assignment in the string is considered.
 * @param {string} segment @returns {string|null}
 */
function extractGhRepoEnvAssignment(segment) {
  if (!segment) return null;
  for (const token of segment.trim().split(/\s+/)) {
    const assign = token.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!assign) break; // first non-assignment token ends the env-assignment prefix
    if (assign[1] === "GH_REPO") {
      return trimToNull(stripSurroundingQuotes(assign[2]));
    }
  }
  return null;
}

/** @param {string|null|undefined} value @returns {string|null} */
export function trimToNull(value) {
  const trimmed = `${value ?? ""}`.trim();
  return trimmed ? trimmed : null;
}

/**
 * Strict GitHub owner/name identity shape: each of the two path segments is
 * `[A-Za-z0-9._-]+` — the character set GitHub itself allows in an owner or repo name. A slug
 * outside this shape (a shell metacharacter, whitespace, path traversal, or an extra `/` segment)
 * can never be a real GitHub identity.
 */
const CLEAN_REPO_SLUG_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

/**
 * Whether `slug` is a clean `owner/name` GitHub identity (see `CLEAN_REPO_SLUG_RE`). Exported so a
 * sink that interpolates a repo slug into a shell command string (e.g. the Pi extension's
 * `gateCommand` in `extension/post-merge-update.ts`) can defense-in-depth guard the interpolation,
 * on top of `normalizeGitHubRepoSlug` already enforcing this shape at the source.
 * @param {string|null|undefined} slug @returns {boolean}
 */
export function isCleanRepoSlug(slug) {
  return typeof slug === "string" && CLEAN_REPO_SLUG_RE.test(slug);
}

/**
 * Normalize a git remote URL into an `owner/name` slug (lowercased), or null.
 * A hostile remote (e.g. `git@github.com:acme/widgets;id`) never yields a slug carrying the
 * injected metacharacters — the extracted candidate must match `CLEAN_REPO_SLUG_RE` or this
 * returns null instead, so every caller (both harnesses' managed-repo scope checks, and any sink
 * that interpolates the slug into a shell command) sees either a real GitHub identity or null,
 * never shell-metacharacter-bearing text.
 * @param {string} remoteUrl
 * @returns {string|null}
 */
export function normalizeGitHubRepoSlug(remoteUrl) {
  const normalized = trimToNull(remoteUrl);
  if (!normalized) {
    return null;
  }

  const patterns = [
    /^git@github\.com:([^\s]+?)(?:\.git)?$/i,
    /^https?:\/\/github\.com\/([^\s]+?)(?:\.git)?$/i,
    /^ssh:\/\/git@github\.com\/([^\s]+?)(?:\.git)?$/i,
    /^git:\/\/github\.com\/([^\s]+?)(?:\.git)?$/i,
    /^git:github\.com\/([^\s]+?)(?:\.git)?$/i,
  ];

  for (const pattern of patterns) {
    const match = normalized.match(pattern);
    if (!match) {
      continue;
    }
    const slug = trimToNull(match[1])?.toLowerCase() ?? null;
    return isCleanRepoSlug(slug) ? slug : null;
  }

  return null;
}

function segmentIsGhPrMerge(segment) {
  if (!/^gh\s+pr\s+merge(?:\s|$)/i.test(segment)) {
    return false;
  }
  const remainder = segment.replace(/^gh\s+pr\s+merge(?:\s|$)/i, "").trim();
  if (!remainder) {
    return true;
  }
  const firstArg = remainder.match(/^(\S+)/)?.[1]?.toLowerCase() ?? "";
  return !["--help", "-h"].includes(firstArg);
}

function isGitMergeCompletionCommand(segment) {
  if (!/^git\s+merge(?:\s|$)/i.test(segment)) {
    return false;
  }
  const remainder = segment.replace(/^git\s+merge(?:\s|$)/i, "").trim();
  if (!remainder) {
    return true;
  }
  const firstArg = remainder.match(/^(\S+)/)?.[1]?.toLowerCase() ?? "";
  return !["--abort", "--continue", "--quit", "--help", "-h"].includes(firstArg);
}

/** @param {string} command @returns {boolean} */
export function isMergeCapableCommand(command) {
  const normalized = command.trim();
  if (!normalized) {
    return false;
  }
  return normalized
    .split(SHELL_SEGMENT_SEPARATOR)
    .some((segment) => segmentIsGhPrMerge(segment) || isGitMergeCompletionCommand(segment));
}

/** @param {string} command @returns {string} */
export function firstShellSegment(command) {
  return command.trim().split(SHELL_SEGMENT_SEPARATOR)[0]?.trim() ?? "";
}

/** Split at every separator, also inside quotes. The inline-interpreter scan keeps this split. */
function rawShellSegments(command) {
  return command.trim().split(SHELL_SEGMENT_SEPARATOR).map((s) => s.trim()).filter(Boolean);
}

/**
 * Split a compound shell command into its individual segments.
 * A separator inside a quoted word of a search segment splits nothing (`maskSearchPatterns`).
 */
export function shellSegments(command) {
  const text = command.trim();
  const view = maskSearchPatterns(text);
  const out = [];
  let last = 0;
  for (const m of view.matchAll(new RegExp(SHELL_SEGMENT_SEPARATOR, "g"))) {
    out.push(text.slice(last, m.index));
    last = m.index + m[0].length;
  }
  out.push(text.slice(last));
  return out.map((s) => s.trim()).filter(Boolean);
}

/** Each entry of `shellSegments(command)` with its start in `command`. @returns {{ segment: string, offset: number }[]} */
function locatedShellSegments(command) {
  let end = 0;
  return shellSegments(command).map((segment) => {
    const offset = command.indexOf(segment, end);
    end = offset + segment.length;
    return { segment, offset };
  });
}

/** The filters a search may pipe into: none of them runs its input. */
const SEARCH_OUTPUT_FILTERS = /^(?:cut|grep|rg|cat|head|tail|wc)$/;

const plainWords = (seg) => seg.words.filter((w) => !w.op).map((w) => w.value);

/** A `grep`, `rg` or `git [-C <dir>] grep` segment, by bare command word, with no option that runs a program. */
function isSearchSegment(seg) {
  const words = plainWords(seg);
  if (words[0] === "grep") return true;
  if (words[0] === "rg") return !rgRunsProgram(seg) && !words.some((w) => w.startsWith("--hostname-bin"));
  const at = words[1] === "-C" ? 3 : 1;
  return words[0] === "git" && words[at] === "grep" && !words.slice(at + 1).some((w) => /^-[A-Za-z0-9]*O|^--op/.test(w));
}

/**
 * A redirect that writes a file other than `/dev/null`. A digit or `-` target names a descriptor only behind a bare `>&`
 * (zsh writes a file for `>>&`, `>&|`, `>&!`). Bash reads `>! /dev/null` as a write to the file `!`.
 */
const redirectsToFile = (w) => Boolean(w.op) && w.op.includes(">") && (w.target !== "/dev/null" || w.op.endsWith("!")) && !(/^\d*>&$/.test(w.op) && /^\d+-?$|^-$/.test(w.target));

/** Syntax the tokenizer does not read the way bash does, or that hands the pattern on (`$_`, `${ cmd; }`). */
const UNMODELLED_SYNTAX = /\\\r?\n|\$\$|\$\{|\$_|<</;

/**
 * Whether no output in SEGMENTS can reach a program: every pipe leads into a plain text filter, no segment writes a file
 * other than `/dev/null`, no word is `function`, `coproc` or `case` (the tokenizer does not read `case` patterns), and no
 * word holds an unquoted `(` besides `$(` (subshell, function, process substitution).
 */
function outputStaysText(segments) {
  return segments.every((seg, i) => {
    if (writeTargets(seg).some((t) => t !== "/dev/null") || seg.words.some(redirectsToFile)) return false;
    if (seg.words.some((w) => /^(?:function|coproc|case)$/.test(w.raw) || unquotedText(w.raw).replaceAll("$(", "").includes("("))) return false;
    const next = segments[i + 1];
    if (seg.pipedOut && !(next && SEARCH_OUTPUT_FILTERS.test(plainWords(next)[0] ?? "") && !rgRunsProgram(next))) return false;
    // A substitution in a piped stage inherits the pipe as stdin.
    if (seg.pipedOut && next.words.some((w) => w.subs.length > 0 || w.raw.includes("`"))) return false;
    return seg.words.every((w) => w.subs.every((sub) => outputStaysText(sub.segments)));
  });
}

/**
 * COMMAND with the separators inside quoted search words replaced, at unchanged length. A span with `$(` or a backtick stays.
 * A comment that holds a quote keeps COMMAND: the shell may not read it as a comment (`$[ #a ]`, an array subscript).
 */
function maskSearchPatterns(command) {
  if (!/["']/.test(command) || UNMODELLED_SYNTAX.test(command)) return command;
  const { segments, spans, comments, incomplete } = tokenizeShellCommand(command);
  if (incomplete || comments.some((text) => /["']/.test(text)) || !outputStaysText(segments)) return command;
  const words = segments.filter(isSearchSegment).flatMap((seg) => seg.words).filter((w) => w.subs.length === 0);
  let out = command;
  for (const { start, end } of spans) {
    const span = command.slice(start, end);
    if (/\$\(|`/.test(span) || !words.some((w) => w.start <= start && end <= w.end)) continue;
    out = out.slice(0, start) + span.replace(/[|;&\n\r]/g, "_") + out.slice(end);
  }
  return out;
}

/** A run of leading `NAME=value` env assignments. */
const ENV_ASSIGNMENT_RUN = "(?:[A-Za-z_][A-Za-z0-9_]*=\\S*\\s+)*";

/**
 * The `env` wrapper word plus any trailing run (any order/count) of `NAME=value` assignments and the
 * common `env` options: `-i`/`--ignore-environment`, `-u <NAME>`/`--unset=<NAME>`, `-C <dir>`/
 * `--chdir=<dir>`, `-S <str>`/`--split-string=<str>`, `--` and a bare `-`. A short option also
 * takes its argument attached (`-C/w`, `-uX`), and a long option also takes it after a space
 * (`--chdir /w`), as GNU `env` accepts. Shared by
 * `SHELL_EXEC_PREFIX` and `VERIFY_EXEC_PREFIX` so both see the same `env` forms.
 * Ceilings: an `-S` string is one token and is not split into words; any other `env` option is
 * not covered. The `-C <dir>` target is not resolved, so the caller's repo scoping applies
 * (fails closed for a managed context).
 */
const ENV_WRAPPER =
  "env(?:\\s+(?:[A-Za-z_][A-Za-z0-9_]*=\\S*|-i|--ignore-environment|-u\\s*\\S+|--unset(?:=|\\s+)\\S+|-C\\s*\\S+|--chdir(?:=|\\s+)\\S+|-S\\s*\\S+|--split-string(?:=|\\s+)\\S+|--|-))*\\s+";

/**
 * Leading prefix a command segment may carry before its real executable: a run of `NAME=value`
 * env assignments, zero or more `ENV_WRAPPER` (`env` plus its options/assignments) or
 * `command`/`exec` wrapper words, and an absolute/relative path on the binary (`/usr/bin/gh`,
 * `/usr/bin/git`). Shared by every classifier in this file that must catch its verb behind these
 * forms (`gh pr <verb>`, `git stash`, `env -C /w node -e ...`, ...). See `ENV_WRAPPER` for the
 * `env` option ceilings.
 *
 * Note: this is a pragmatic normalizer, not a full shell tokenizer. Subshell
 * `(gh pr create)`, `{ …; }` group, `-R=value` short-flag, and backslash-escaped
 * `\gh` forms are deliberately out of scope.
 */
const SHELL_EXEC_PREFIX = `${ENV_ASSIGNMENT_RUN}(?:${ENV_WRAPPER}|(?:command|exec)\\s+)*(?:\\S*/)?`;

/**
 * Leading prefix a code-verification/build command may carry before its real executable: the
 * shared `SHELL_EXEC_PREFIX` (env assignments, `ENV_WRAPPER`, `command`/`exec` wrapper words, binary path)
 * plus `nice`/`timeout` process wrappers, scoped to this classifier only so the sibling `gh`/`git`
 * classifiers above are not broadened by wrapper forms they never need to tolerate. Covers bare
 * `nice`, `nice -n <N>`, bare `timeout <duration>`, and `timeout` carrying `-s <sig>`/`-k <dur>`/
 * `--signal=<sig>`/`--kill-after=<dur>`/`--preserve-status`/`--foreground` before the duration —
 * the wrapper forms the coordinator's daily verify/build commands are routinely run behind
 * (`timeout 600 bun run verify`, `nice -n 10 bun run verify`). Not a full flag parser: other
 * `timeout`/`nice` flags are a known, deliberately uncovered ceiling.
 *
 * The `env` forms come from the shared `ENV_WRAPPER` (`env CI=1 bun run verify`,
 * `env -u DEVLOOPS_COORDINATOR_READONLY bun run verify`, `env -u FOO CI=1 npm test`).
 * `command`/`exec` do not get the trailing-assignment/option tolerance — no known daily
 * invocation shape needs it, and adding it would only widen the pattern without a use case.
 */
const VERIFY_EXEC_PREFIX =
  `${ENV_ASSIGNMENT_RUN}(?:${ENV_WRAPPER}|(?:command|exec)\\s+|nice(?:\\s+-n\\s+\\S+)?\\s+|timeout(?:\\s+(?:-s\\s+\\S+|-k\\s+\\S+|--signal=\\S+|--kill-after=\\S+|--preserve-status|--foreground))*\\s+\\S+\\s+)*(?:\\S*/)?`;

/** Reuse the existing wrapper boundary for pure validation classification. */
export function verificationCommandSegments(command) {
  const prefix = new RegExp(`^${VERIFY_EXEC_PREFIX}`, "i");
  return shellSegments(command).map((segment) => segment.replace(prefix, ""));
}

/**
 * Build the `gh <subcmd> <verb>` prefix matcher (subcmd = "pr" | "issue").
 * Tolerates a leading env-assignment/wrapper/path prefix so `GH_TOKEN=x gh pr create`,
 * `command gh issue create`, and `/usr/bin/gh pr create` are all matched. The same regex
 * is reused to strip the matched prefix (`segment.replace(re, "")`), so remainder
 * extraction stays consistent across all matcher/extractor call sites. The `gh` prefix
 * requirement means node-wrapper commands (`node scripts/github/comment-issue.mjs …`) never
 * match — their first token is `node`, not `gh`.
 */
function ghSubcmdVerbRegex(subcmd, verb) {
  return new RegExp(`^${SHELL_EXEC_PREFIX}gh\\s+${subcmd}\\s+${verb}(?:\\s|$)`, "i");
}

/**
 * A run of git global options that may appear between `git` and the subcommand: `-C <path>`,
 * `-c <name>=<value>` (each consumes the following token as its value), `--git-dir=<path>`,
 * `--work-tree=<path>`, or any other bare flag (`-x`, `--long-option`) that takes no value.
 * Pragmatic normalizer, not a full git CLI parser.
 */
const GIT_GLOBAL_OPTION_RUN =
  "(?:(?:-C|-c)\\s+\\S+\\s+|--(?:git-dir|work-tree)=\\S+\\s+|--?[A-Za-z][\\w-]*\\s+)*";

/**
 * Whether `command` contains a `git stash` invocation (any subcommand: bare,
 * `push`, `pop`, `apply`, `save`, ...; the read-only `list` and `show` are allowed) in ANY shell segment —
 * including behind an env-assignment/wrapper/path prefix and git global
 * options between `git` and `stash` (mirrors the `gh` classifiers' tolerance
 * in this file). Anchored per-segment, so `git stashed` or a path literal
 * containing "git stash" never match. `refs/stash` is shared by every
 * worktree over this repo's one `.git` directory, so a stash from one
 * worktree can pop into another's — the PreToolUse gate blocks it outright
 * (see `skills/docs/worktree-guidance.md#never-git-stash-in-a-shared-git-layout`).
 * @param {string} command @returns {boolean}
 */
export function commandContainsGitStash(command) {
  const re = new RegExp(`^${SHELL_EXEC_PREFIX}git\\s+${GIT_GLOBAL_OPTION_RUN}stash(?!\\s+(?:list|show)(?:\\s|$))(?:\\s|$)`, "i");
  return shellSegments(command).some((segment) => re.test(segment));
}

/** Build the `gh pr <verb>` prefix matcher — delegates to the generic subcmd matcher (DRY). */
function ghPrVerbRegex(verb) {
  return ghSubcmdVerbRegex("pr", verb);
}

/** A help request puts -h/--help first after the verb; gh reads a later -h as a flag value. */
function isHelpRemainder(remainder) {
  return ["--help", "-h"].includes(remainder.split(/\s+/)[0]);
}

/**
 * Return the first segment in the command that is a `gh <subcmd> <verb>` call (ignoring
 * --help/-h), or null. Scans ALL segments so compound commands are caught.
 */
function findGhSubcmdVerbSegment(command, subcmd, verb) {
  const re = ghSubcmdVerbRegex(subcmd, verb);
  for (const segment of shellSegments(command)) {
    if (!re.test(segment)) continue;
    const remainder = segment.replace(re, "").trim();
    if (!remainder) return segment;
    if (!isHelpRemainder(remainder)) return segment;
  }
  return null;
}

/**
 * Whether `command` has a `gh <subcmd> <verb>` call (ignoring --help/-h) in ANY shell segment.
 * @param {string} command @param {string} subcmd @param {string} verb @returns {boolean}
 */
export function commandContainsGhSubcmdVerb(command, subcmd, verb) {
  return findGhSubcmdVerbSegment(command, subcmd, verb) !== null;
}

/**
 * Extract the `--repo`/`-R` flag value from an already-isolated `gh <subcmd> <verb>` segment.
 * @param {string} segment @param {string} subcmd @param {string} verb @returns {string|null}
 */
function extractRepoFlagFromSubcmdSegment(segment, subcmd, verb) {
  const re = ghSubcmdVerbRegex(subcmd, verb);
  if (!segment || !re.test(segment)) return null;
  const remainder = segment.replace(re, "").trim();
  if (!remainder) return null;
  const tokens = remainder.split(/\s+/);
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const lower = token.toLowerCase();
    if (lower === "-r" || lower === "--repo") {
      if (i + 1 < tokens.length && !tokens[i + 1].startsWith("-")) return stripSurroundingQuotes(tokens[i + 1]);
    }
    const repoEqMatch = token.match(/^(?:--repo|-R)=(.+)$/i);
    if (repoEqMatch) return stripSurroundingQuotes(repoEqMatch[1]);
  }
  // No explicit --repo/-R flag: fall back to an inline GH_REPO= env assignment (flag wins,
  // mirroring gh's own precedence). This closes the GH_REPO repo-targeting bypass.
  return extractGhRepoEnvAssignment(segment);
}

/**
 * The repository one `gh <subcmd> <verb>` call names: the last `--repo`/`-R`, then an inline `GH_REPO=`.
 * A pull request or issue URL anywhere in a word that is no flag or flag text must name the same repository
 * (`create` takes no URL). Any other URL yields null, so a URL alone never proves a repository foreign.
 * A call that cannot be read yields null or a value that is no clean owner/name, so it is never proven foreign.
 * @param {string} command - The whole command, so a quoted separator cannot cut the call short.
 * @param {string} segment - The call's segment, as `shellSegments` returns it.
 * @param {number} offset - Where `segment` starts in `command`. @param {string} subcmd @param {string} verb
 * @returns {string|null}
 */
function readGhTargetRepo(command, segment, offset, subcmd, verb) {
  const text = command.slice(offset);
  const { segments, spans, incomplete, incompleteAt } = tokenizeShellCommand(text);
  if (!segments[0] || (incomplete && incompleteAt <= segments[0].end)) {
    const raw = extractRepoFlagFromSubcmdSegment(segment, subcmd, verb);
    return isCleanRepoSlug(raw) ? null : raw;
  }
  const call = segments[0].words;
  // gh never receives here-string text, a heredoc delimiter or the words of a process substitution (`<(`, `>(`, zsh `=(`).
  // Blank the tokenizer's quote spans at equal length: a regex mispairs the quotes nested in `"$(...)"`.
  const bare = spans.reduce((t, { start, end }) => t.slice(0, start) + " ".repeat(end - start) + t.slice(end), text);
  if (call.some((w) => unquotedText(bare.slice(w.start, w.end)).replaceAll("$(", "").includes("("))) return null;
  const words = call.filter((w, i) => !w.op && !["<<", "<<<"].includes(call[i - 1]?.op)).map((w) => w.value);
  let flag = null;
  const urlRepos = [];
  // Only the verb's flags without a value can precede another flag letter in a cluster; other letters start a value.
  const boolLetters = verb === "merge" ? "[dmrs]*" : "[defw]*";
  const attachedRepoFlag = new RegExp(`^-${boolLetters}R`);
  // Every other flag that takes a value: its next word is neither a flag nor a pull request argument.
  const valueLetters = verb === "merge" ? "[AbFt]" : "[aBbFHlmprTt]";
  const valueFlag = new RegExp(`^(?:-${boolLetters}${valueLetters}|--(?:author-email|body|body-file|match-head-commit|subject|title|attach|base|head|milestone|parent|recover|template|type|(?:(?:add|remove)-)?(?:assignee|blocked-by|blocking|label|project|reviewer|sub-issue)))$`);
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (word === "--repo" || word === "-R") flag = words[++i] ?? "";
    else if (/^(?:--repo|-R)=/.test(word)) flag = word.slice(word.indexOf("=") + 1);
    // An attached or clustered -R value.
    else if (attachedRepoFlag.test(word)) return null;
    else if (valueFlag.test(word)) i++;
    else if (verb !== "create" && !word.startsWith("-")) {
      for (const url of word.matchAll(/https?:\/\/[^/]+\/([^/]+\/[^/]+)\/(?:pull|issues)\/\d+/gi)) urlRepos.push(url[1].toLowerCase());
    }
  }
  const repo = flag === null ? extractGhRepoEnvAssignment(segment) : trimToNull(flag);
  return urlRepos.every((urlRepo) => urlRepo === repo?.toLowerCase()) ? repo : null;
}

/** The repository of the first `gh pr <verb>` call in any shell segment, or null. */
function readRepoOfFirstGhPrCall(command, verb) {
  return extractRepoFlagsFromGhSubcmdVerbSegments(command, "pr", verb)[0]?.explicitRepo ?? null;
}

/**
 * Return one `{ segment, explicitRepo }` entry for EVERY `gh <subcmd> <verb>` segment (ignoring
 * --help/-h). Mirrors `extractRepoFlagsFromGhPrCreateSegments`.
 * @param {string} command @param {string} subcmd @param {string} verb
 * @returns {{ segment: string, explicitRepo: string|null }[]}
 */
function extractRepoFlagsFromGhSubcmdVerbSegments(command, subcmd, verb) {
  const re = ghSubcmdVerbRegex(subcmd, verb);
  const out = [];
  for (const { segment, offset } of locatedShellSegments(command)) {
    if (!re.test(segment)) continue;
    const remainder = segment.replace(re, "").trim();
    if (isHelpRemainder(remainder)) continue;
    out.push({ segment, explicitRepo: readGhTargetRepo(command, segment, offset, subcmd, verb) });
  }
  return out;
}

/**
 * The raw external-write verb forms that must be blocked when originating from a subagent:
 * ad-hoc GitHub issue/PR creation, comments, and edits run directly via `gh` (not the sanctioned
 * node wrappers). Each entry is `[subcmd, verb]`.
 */
const EXTERNAL_WRITE_VERB_FORMS = Object.freeze([
  ["issue", "create"],
  ["issue", "new"],
  ["issue", "comment"],
  ["issue", "edit"],
  ["pr", "comment"],
]);

/**
 * Whether `command` contains a raw `gh issue create`, `gh issue comment`, `gh issue edit`, or
 * `gh pr comment` invocation in ANY shell segment (ignoring --help/-h). PreToolUse gate use only — the gate
 * blocks these when they originate from a subagent context. Node-wrapper commands
 * (`node scripts/github/comment-issue.mjs …`) never match (first token is `node`, not `gh`).
 * @param {string} command @returns {boolean}
 */
export function commandContainsRawExternalWrite(command) {
  return EXTERNAL_WRITE_VERB_FORMS.some(([subcmd, verb]) => findGhSubcmdVerbSegment(command, subcmd, verb) !== null);
}

/**
 * Return `{ segment, explicitRepo }` for every raw external-write segment across all four verb
 * forms (`gh issue create` / `gh issue comment` / `gh issue edit` / `gh pr comment`). PreToolUse gate use only —
 * lets the gate decide in-scope-ness per segment so a leading out-of-scope write can't shield a
 * later in-scope one. See `readGhTargetRepo` for the value of `explicitRepo`.
 * @param {string} command @returns {{ segment: string, explicitRepo: string|null }[]}
 */
export function extractRepoFlagsFromExternalWriteSegments(command) {
  return EXTERNAL_WRITE_VERB_FORMS.flatMap(([subcmd, verb]) =>
    extractRepoFlagsFromGhSubcmdVerbSegments(command, subcmd, verb),
  );
}

/**
 * Return the first segment in the command that is a `gh pr <verb>` call (ignoring --help/-h),
 * or null. Scans ALL segments so compound commands (`echo ok && gh pr merge 1`) are caught.
 */
function findGhPrVerbSegment(command, verb) {
  return findGhSubcmdVerbSegment(command, "pr", verb);
}

/**
 * Generic `gh pr <verb>` detector — checks the FIRST shell segment only.
 *
 * Used by the Pi extension's post-execute handler (`onUserBash`) to record that `gh pr ready`
 * actually ran. First-segment-only is correct for that use: `false && gh pr ready 42` short-
 * circuits so ready never executes, and the extension should not record a spurious invocation.
 *
 * For the Claude Code PreToolUse gate (block before execution), use
 * `commandContainsGhPrReady`/`commandContainsGhPrMerge` instead — those scan ALL segments.
 */
function isGhPrVerbCommand(command, verb) {
  const re = ghPrVerbRegex(verb);
  const segment = firstShellSegment(command);
  if (!segment || !re.test(segment)) return false;
  const remainder = segment.replace(re, "").trim();
  if (!remainder) return true;
  return !isHelpRemainder(remainder);
}

/** Extract PR number from a single already-isolated segment (shared by both first- and all-segment paths). */
function extractPrNumberFromSegment(segment, verb) {
  const re = ghPrVerbRegex(verb);
  if (!segment || !re.test(segment)) return null;
  const remainder = segment.replace(re, "").trim();
  if (!remainder) {
    return null;
  }
  const tokens = remainder.split(/\s+/);
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.startsWith("-")) {
      const flagName = token.replace(/=.*$/, "").toLowerCase();
      if (!token.includes("=") && FLAGS_THAT_TAKE_VALUE.has(flagName)) {
        i++;
      }
      continue;
    }
    if (/^\d+$/.test(token)) {
      const num = Number(token);
      if (num > 0) {
        return num;
      }
    }
    return null;
  }
  return null;
}

/** First-segment extractor for `gh pr <verb>` PR number — Pi extension public API. */
function extractPrNumberFromGhPrVerb(command, verb) {
  return extractPrNumberFromSegment(firstShellSegment(command), verb);
}

/** First-segment reader of the target repository of a `gh pr <verb>` call — Pi extension public API. */
function extractRepoFlagFromGhPrVerb(command, verb) {
  const segment = firstShellSegment(command);
  return ghPrVerbRegex(verb).test(segment) ? readGhTargetRepo(command.trim(), segment, 0, "pr", verb) : null;
}

/** @param {string} command @returns {boolean} */
export function isGhPrReadyCommand(command) {
  return isGhPrVerbCommand(command, "ready");
}

/** @param {string} command @returns {number|null} */
export function extractPrNumberFromGhPrReady(command) {
  return extractPrNumberFromGhPrVerb(command, "ready");
}

/** @param {string} command @returns {string|null} */
export function extractRepoFlagFromGhPrReady(command) {
  return extractRepoFlagFromGhPrVerb(command, "ready");
}

/**
 * Whether `command` contains a `gh pr ready` invocation in ANY shell segment.
 * For use in the Claude Code PreToolUse gate only — blocks the whole command pre-emptively
 * regardless of shell short-circuit semantics (`false && gh pr ready 42` is still blocked).
 * @param {string} command @returns {boolean}
 */
export function commandContainsGhPrReady(command) {
  return findGhPrVerbSegment(command, "ready") !== null;
}

/**
 * Whether `command` contains a `gh pr merge` invocation in ANY shell segment.
 * For the Claude Code PreToolUse gate (blocks the whole command pre-emptively) and the Pi
 * extension (raw merge check, and the warning after a typed merge ran).
 * @param {string} command @returns {boolean}
 */
export function commandContainsGhPrMerge(command) {
  return findGhPrVerbSegment(command, "merge") !== null;
}

/** Extract PR number from `gh pr ready` in any shell segment — PreToolUse gate use only. */
export function extractPrNumberFromGhPrReadyAnywhere(command) {
  return extractPrNumberFromSegment(findGhPrVerbSegment(command, "ready"), "ready");
}

/** Extract PR number from `gh pr merge` in any shell segment — PreToolUse gate and Pi post-merge hook. */
export function extractPrNumberFromGhPrMergeAnywhere(command) {
  return extractPrNumberFromSegment(findGhPrVerbSegment(command, "merge"), "merge");
}

/** @param {string} command @returns {string|null} */
export function extractRepoFlagFromGhPrMergeAnywhere(command) {
  return readRepoOfFirstGhPrCall(command, "merge");
}

/**
 * Whether `command` contains a raw `gh pr create` invocation in ANY shell segment.
 * PreToolUse gate use only — blocks raw `gh pr create` so PR creation flows through the
 * canonical wrapper (`scripts/github/create-pr.mjs` / `dev-loops pr create`), which always
 * creates a draft and self-assigns. The wrapper runs `gh pr create` inside a node child
 * process, so its Bash command string (`node …/create-pr.mjs …`) never matches this — only a
 * literal `gh pr create` in the agent's shell command does.
 * @param {string} command @returns {boolean}
 */
export function commandContainsGhPrCreate(command) {
  return findGhPrVerbSegment(command, "create") !== null;
}

/**
 * Return one `{ segment, explicitRepo }` entry for EVERY `gh pr create` segment (ignoring
 * --help/-h), not just the first. PreToolUse gate use only: the create-scope decision must
 * consider every create segment, so a leading out-of-scope create can't shield a later
 * in-scope raw create (`gh pr create --repo other/repo && gh pr create --fill`).
 * See `readGhTargetRepo` for the value of `explicitRepo`.
 * @param {string} command @returns {{ segment: string, explicitRepo: string|null }[]}
 */
export function extractRepoFlagsFromGhPrCreateSegments(command) {
  return extractRepoFlagsFromGhSubcmdVerbSegments(command, "pr", "create");
}

/**
 * Return `{ segment, explicitRepo }` for every `gh pr merge` segment (ignoring --help/-h) —
 * For the PreToolUse gate scope check, so a proven-foreign leading segment can't shield a later
 * managed one, and for the Pi post-merge hook, which names each further merge of a typed command.
 * Mirrors `extractRepoFlagsFromGhPrCreateSegments`.
 * @param {string} command @returns {{ segment: string, explicitRepo: string|null }[]}
 */
export function extractRepoFlagsFromGhPrMergeSegments(command) {
  return extractRepoFlagsFromGhSubcmdVerbSegments(command, "pr", "merge");
}

/**
 * Return `{ segment, explicitRepo }` for every `gh pr ready` segment (ignoring --help/-h) —
 * PreToolUse gate scope check use only. Mirrors `extractRepoFlagsFromGhPrCreateSegments`.
 * @param {string} command @returns {{ segment: string, explicitRepo: string|null }[]}
 */
export function extractRepoFlagsFromGhPrReadySegments(command) {
  return extractRepoFlagsFromGhSubcmdVerbSegments(command, "pr", "ready");
}

// ---------------------------------------------------------------------------
// gh api URL-path matchers + the six guard-rule classifiers.
// These make the six rules that describe operations the Bash gate could refuse
// enforceable at one seam (decideBashGate in hook-decisions.mjs), where raw
// `gh api` shapes were previously unclassified (anything expressed as a raw API
// call was invisible to the gate).
// ---------------------------------------------------------------------------

/** gh api value-taking flags (short forms); each consumes the following token. Lowercase-compared,
 * covering every value-taking short flag gh api accepts so a flag placed BEFORE the endpoint skips
 * its value and the real endpoint is still read: -X/--method, -m/--method, -f/--field, -F/--raw-field
 * (both case-fold to -f), -q/--jq, -p/--preview, -t/--template, -r/--repo. `-h` (help) is EXCLUDED —
 * it takes no value, and folding it with `-H` (header) would let a mid-command `-h` swallow the real
 * endpoint and bypass the write-path deny. `-H` stays an exact-token value-taking flag
 * despite the case-fold. */
const GH_API_VALUE_FLAGS = new Set(["-x", "-m", "-f", "-r", "-q", "-p", "-t"]);
/** gh api value-taking flags (long forms). Each consumes the following token. */
const GH_API_VALUE_LONG_FLAGS = new Set([
  "--method", "--field", "--raw-field", "--header", "--repo", "--jq", "--preview",
  "--template", "--hostname", "--input", "--cache", "--cache-ttl", "--unix-socket",
]);
const GH_API_BOOLEAN_FLAGS = new Set(["--help", "-h", "--include", "-i", "--paginate", "--silent", "--slurp", "--verbose"]);

function ghApiEndpoint(args, requireKnownFlags = false) {
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === "--") return args[i + 1] ?? null;
    if (!token.startsWith("-") || token === "-") return token;
    const flag = token.split("=", 1)[0];
    if (flag === "-H" || GH_API_VALUE_FLAGS.has(flag.toLowerCase()) || GH_API_VALUE_LONG_FLAGS.has(flag.toLowerCase())) {
      if (token === flag) i++;
      continue;
    }
    if (/^-[HxXmFfrqpt]./.test(token) || GH_API_BOOLEAN_FLAGS.has(flag)) continue;
    if (requireKnownFlags) return null;
  }
  return null;
}

function ghApiRegex() {
  return new RegExp(`^${SHELL_EXEC_PREFIX}gh\\s+api(?:\\s|$)`, "i");
}

/**
 * Return one `{ segment, endpoint }` entry for EVERY `gh api <endpoint>` call (ignoring --help/-h).
 * `endpoint` is the first positional (non-flag) token after `gh api`, skipping value-taking flags and
 * their values (`gh api -X POST repos/...`, `gh api --method POST repos/...`). Env-assignment /
 * `command`/`env`/`exec` wrapper / binary-path prefixes are tolerated via the shared SHELL_EXEC_PREFIX
 * (`GH_TOKEN=x gh api ...`, `/usr/bin/gh api ...`). Node-wrapper commands (`node scripts/...`) never
 * match — first token is `node`, not `gh`. The endpoint may be a full URL, a `repos/OWNER/REPO/...`
 * path (gh api prefixes a bare path with `https://api.github.com/`), or `graphql`.
 * @param {string} command @returns {{ segment: string, endpoint: string|null }[]}
 */
export function extractGhApiEndpointSegments(command) {
  const re = ghApiRegex();
  const out = [];
  for (const segment of shellSegments(command)) {
    if (!re.test(segment)) continue;
    const remainder = segment.replace(re, "").replace(/(?:--help|-h)\s*$/i, "").trim();
    if (!remainder) continue;
    const words = tokenizeShellCommand(remainder).segments[0]?.words ?? [];
    out.push({ segment, endpoint: ghApiEndpoint(words.map((w) => w.value)) });
  }
  return out;
}

/** The `gh api` segments whose endpoint is the dev-loops-managed repo's URL path. Matches the
 * absolute slug-embedded form (`repos/<managedSlug>/...`) when `managedSlug` resolves, plus the
 * bare relative form (`issues/...`), which gh api resolves against the cwd repo — the
 * decideBashGate call site gates the relative form on `inManagedRepo`. When `managedSlug` is null
 * (the managed repo's identity could not be resolved in a managed context — AC4's fail-closed
 * case), the absolute arm matches ANY owner/repo rather than a specific slug: identity is unknown,
 * so an absolute write must be denied regardless of which repo it targets, not waved through for
 * lack of a slug to compare against. The absolute arm fully regex-escapes a resolved slug (a `.`
 * in a legitimate repo name must match literally, not as a wildcard) and matches
 * case-insensitively (GitHub repo identity is case-insensitive). */
function managedGhApiPathRegex(suffix, managedSlug) {
  if (!managedSlug) {
    return new RegExp(`(?:repos/[^/]+/[^/]+/|^)${suffix}`, "i");
  }
  const slug = managedSlug.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  return new RegExp(`(?:repos/${slug}/|^)${suffix}`, "i");
}

/** Strip a `scheme://host` prefix from an absolute gh api URL endpoint (`https://api.github.com/...`),
 * yielding the bare `/repos/<slug>/…` path that the write-path anchors match. gh api accepts both a
 * bare `repos/<slug>/…`/`issues/…` path and an absolute https:// URL, so both must reach the same
 * anchors or an absolute-URL write bypasses the deny. */
function normalizeGhApiEndpoint(endpoint) {
  if (!endpoint) return endpoint;
  return endpoint.replace(/^https?:\/\/[^/]+/, "").replace(/^\//, "").replace(/\/+$/, "");
}

/** Whether any `gh api` segment targets the `graphql` endpoint. */
function ghApiGraphqlSegments(command) {
  return extractGhApiEndpointSegments(command).filter(({ endpoint }) => endpoint && /^graphql$/i.test(endpoint));
}

/** Whether a `gh api` segment names an explicit write method (POST/PUT/PATCH/DELETE). gh api
 * defaults to GET, so the ad-hoc-write predicates require an explicit write method to refuse. */
function ghApiSegmentHasWriteMethod(segment) {
  const re = ghApiRegex();
  if (!re.test(segment)) return false;
  const tokens = segment.replace(re, "").trim().split(/\s+/).filter(Boolean);
  for (let i = 0; i < tokens.length; i++) {
    // Only a method FLAG (`--method`, `-X`/`-m`, or an inline `=POST`) declares an explicit write
    // method. A method-looking token inside a FIELD VALUE (`-F 'body=--method DELETE'`) is data, not
    // the method flag, so the read gets no write-method deny (token-scoped, not segment-scoped).
    const m = tokens[i].match(/^(?:--method|-X|-m)(?:=([A-Za-z]+)|([A-Za-z]+))?$/i);
    if (!m) continue;
    const inline = m[1] ?? m[2];
    const value = (inline ?? tokens[i + 1] ?? "").replace(/^["']|["']$/g, "");
    if (/^(?:POST|PUT|PATCH|DELETE)\b/i.test(value)) return true;
  }
  return false;
}

/**
 * SUBISSUE-NO-ADHOC-BYPASS: raw `gh api` WRITE to `.../issues/<n>/sub_issues[/priority]` on the
 * dev-loops-managed repo — the ad-hoc sub-issue mutation that must flow through the sanctioned
 * `manage-sub-issues` wrapper instead. Actor-independent (the issue's decided policy): the main
 * agent gets no reserved direct path to sub-issue writes. Anchored on the managed repo's URL path
 * segment AND an explicit write method, so a `gh api` read or another repo's `sub_issues` write
 * passes through (no false deny).
 * @param {string} command @param {string|null} [managedSlug] - Resolved managed-repo slug, or
 *   null when unresolvable (both the relative and any absolute repos/<owner>/<repo>/ form match then, fail closed).
 * @returns {boolean}
 */
export function commandContainsSubIssueAdHocBypass(command, managedSlug = null) {
  const re = managedGhApiPathRegex(`issues/\\d+/sub_issues(?:/priority)?(?:\\s|$)`, managedSlug);
  return extractGhApiEndpointSegments(command).some(
    ({ segment, endpoint }) => Boolean(endpoint) && re.test(normalizeGhApiEndpoint(endpoint)) && ghApiSegmentHasWriteMethod(segment),
  );
}

/**
 * COPILOT-FOLLOWUP-REPLY-RESOLVE-HELPER (REST half): raw `gh api` POST to
 * `.../pulls/<n>/comments/<m>/replies` on the dev-loops-managed repo — the ad-hoc thread reply
 * that must flow through `reply-resolve-review-thread(s).mjs`. Actor-independent: no reserved
 * direct reply path.
 * @param {string} command @param {string|null} [managedSlug] - Resolved managed-repo slug, or
 *   null when unresolvable (both the relative and any absolute repos/<owner>/<repo>/ form match then, fail closed).
 * @returns {boolean}
 */
export function commandContainsReplyResolveBypass(command, managedSlug = null) {
  const re = managedGhApiPathRegex(`pulls/\\d+/comments/\\d+/replies(?:\\s|$)`, managedSlug);
  return extractGhApiEndpointSegments(command).some(
    ({ segment, endpoint }) => Boolean(endpoint) && re.test(normalizeGhApiEndpoint(endpoint)) && ghApiSegmentHasWriteMethod(segment),
  );
}

/**
 * COPILOT-FOLLOWUP-REPLY-RESOLVE-HELPER (GraphQL half): a raw `gh api graphql` that carries a
 * `resolveReviewThread` mutation — the ad-hoc GraphQL thread-resolution bypass, which must also flow
 * through `reply-resolve-review-thread(s).mjs`. `graphql` has no path-host repo (gh api graphql
 * resolves against the cwd repo), so the surrounding decideBashGate scopes it to the target repo.
 * @param {string} command @returns {boolean}
 */
export function commandContainsGraphqlResolveReviewThread(command) {
  return ghApiGraphqlSegments(command).some(({ segment }) => /resolveReviewThread/.test(segment));
}

/**
 * COPILOT-FOLLOWUP-REQUEST-HELPER-ONLY (REST half): raw `gh api` write to
 * `.../pulls/<n>/requested_reviewers` on the dev-loops-managed repo — the ad-hoc Copilot review
 * request that must flow through `scripts/github/request-copilot-review.mjs`. Actor-independent.
 * @param {string} command @param {string|null} [managedSlug] - Resolved managed-repo slug, or
 *   null when unresolvable (both the relative and any absolute repos/<owner>/<repo>/ form match then, fail closed).
 * @returns {boolean}
 */
export function commandContainsCopilotRequestBypass(command, managedSlug = null) {
  const re = managedGhApiPathRegex(`pulls/\\d+/requested_reviewers(?:\\s|$)`, managedSlug);
  return extractGhApiEndpointSegments(command).some(
    ({ segment, endpoint }) => Boolean(endpoint) && re.test(normalizeGhApiEndpoint(endpoint)) && ghApiSegmentHasWriteMethod(segment),
  );
}

/** `gh` global repo flags that may sit between `gh` and the subcommand: `-R <slug>`, `-R<slug>`,
 * `--repo <slug>`, `--repo=<slug>`. */
const GH_GLOBAL_REPO_FLAGS = "(?:(?:(?:-R|--repo)(?:=|\\s+)|-R)\\S+\\s+)*";

/** `gh [global repo flags] <subcmd> <verb>` prefix matcher; the same regex strips the prefix. */
function ghBodyWriterRegex(subcmd) {
  return new RegExp(`^${SHELL_EXEC_PREFIX}gh\\s+${GH_GLOBAL_REPO_FLAGS}${subcmd}\\s+edit(?:\\s|$)`, "i");
}

/** A `gh pr edit` literal anywhere in a command string, quoted or not. */
const GH_BODY_WRITER_LITERAL = new RegExp(`\\bgh\\s+${GH_GLOBAL_REPO_FLAGS}pr\\s+edit(?=[\\s"'\`]|$)`, "i");

/** Runners can interpret arguments or stdin as shell text. `env -S` also splits a quoted argument into a command. */
const BODY_WRITE_RUNNER_RE = /(?:^|[\s;&|(<>`])(?:[^\s;&|()<>]*\/)?(?:(?:ba|z|da|k|fi|t?c|a|mk|ya)?sh|eval|xargs|source)(?=$|[\s;&|()<>`])|(?:^|[\s;&|(<>`])(?:[^\s;&|()<>]*\/)?env\s+[^;&|\n]*?(?:-[A-Za-z]*S|--split-string)/;

function hasBodyWriteRunner(view) {
  return BODY_WRITE_RUNNER_RE.test(view.replace(/['"]/g, "")) ||
    tokenizeShellCommand(view).segments.some(({ words }) => receiverOf(words) === ".");
}

/** Strip data for body matching while retaining quoted command words, flags and structured API fields. */
function rawBodyWriteCommandView(command) {
  const tok = tokenizeShellCommand(command);
  if (tok.incomplete) return command;
  const words = allWords(tok.segments);
  const view = stripQuotedLiterals(command, true, false, (body, start) => {
    const owner = words.findLast(({ w }) => w.start <= start && start < w.end);
    if (owner && TEXT_CONSUMER_RE.test(receiverOf(owner.words))) return false;
    if (owner && receiverOf(owner.words) === "git" &&
      /^(?:-m|--message)$/.test(owner.words[owner.k - 1]?.value) &&
      owner.words.slice(0, owner.k).some((w) => w.value === "commit")) return false;
    const prefix = command.slice(0, start);
    if (/(?:^|\s)(?:--title|-t)(?:=|\s+)$/.test(prefix) &&
      tok.segments.some((s) => s.start <= start && start < s.end && segmentHead(s) === "dev-loops-run")) return false;
    return !/\s/.test(body) || /^(?:--(?:body(?:-file)?|(?:raw-)?field|input|split-string)=|-[bFf]|-[A-Za-z]*S)/.test(body) ||
      (/^(?:body|query)=/.test(body) && tok.segments.some(({ words }) => words.some((w, i) =>
        w.start === start && /^(?:-[Ff]|--(?:raw-)?field)$/.test(words[i - 1]?.value) ||
        w.start < start && start < w.end && /^(?:-[Ff]|--(?:raw-)?field=)/.test(w.value)))) ||
      /query=$/.test(prefix);
  });
  return hasBodyWriteRunner(view) ? command : view;
}

/** Keep shell payloads together, including data piped into a runner. */
function rawBodyWriteSegments(command) {
  const { segments, incomplete, ticks } = tokenizeShellCommand(command);
  if (incomplete || ticks.length || segments.length < 2 || hasBodyWriteRunner(rawBodyWriteCommandView(command)) ||
    segments.some((s) => s.heredocs.length || s.words.some((w) => w.subs.length))) return [command];
  return segments.map(({ words }) => command.slice(words[0].start, words.at(-1).end));
}

/** The hook can exempt a body-shaped API call only when the endpoint is provably a different literal path. */
function rawBodyWriteApiTargetsProtectedPath(command) {
  const { segments, incomplete, ticks } = tokenizeShellCommand(command);
  if (incomplete || ticks.length || segments.length !== 1) return true;
  const { words, heredocs } = segments[0];
  if (heredocs.length > 1 || heredocs.some((h) => !h.closed || !h.quoted) ||
    words.some((w) => w.subs.length || (w.op && w.op !== "<<" && !w.target))) return true;
  if (heredocs.length) {
    const i = words.findIndex((w) => w.op === "<<");
    // An attached fd isn't an operand, and a backslash-newline alone doesn't quote a delimiter.
    if (words[i - 1]?.end === words[i].start && /^\d+$/.test(words[i - 1].value)) return true;
    if (words[i + 1].raw.includes("\\\n")) return true;
  }
  // File redirects include their target, but a heredoc delimiter occupies the next word.
  const operands = words.filter((w, i) => !w.op && words[i - 1]?.op !== "<<");
  const first = operands.findIndex((w) => !ENV_ASSIGNMENT_WORD_RE.test(w.raw));
  const [exe, verb, ...args] = operands.slice(first).map((word) => word.value);
  if (exe?.split("/").at(-1)?.toLowerCase() !== "gh" || verb?.toLowerCase() !== "api") return true;
  const endpoint = ghApiEndpoint(args, true)?.replace(/\?[a-z\d_.~%=&-]*$/i, "");
  if (!endpoint || !/^(?:https?:\/\/[a-z\d.-]+\/)?\/?[a-z\d_.-]+(?:\/[a-z\d_.-]+)*\/?$/i.test(endpoint)) return true;
  const apiPath = normalizeGhApiEndpoint(endpoint);
  return /(?:^|\/)(?:pulls|issues)\/(?:\d+)(?:\/|$)|^graphql$/i.test(apiPath) ||
    apiPath.split("/").some((part) => part === "." || part === "..");
}

// Token deny: the body check reads each part that `rawBodyWriteSegments` returns (one segment, or the
// whole command when it cannot be split). A part is a body write when its tokens, in any order, hold `gh`, `pr`, `edit|create` and a body flag (`--body*`, or a short cluster with
// `b`/`F`: `-b`, `-bx`, `-b=x`, `-Fwaiver.md`, `-db`), or hold `gh`, `api` and a body field (`-f body=`,
// `-F body=`, `--field body=`, `--raw-field body=`) or `--input`, or `gh`, `api`, `graphql` and `updatePullRequest`/`updateIssue`/`body`. `$(`, `)`, backticks, braces and commas split tokens so a
// command substitution or comma brace group is seen (a sequence group `{x..y}` stays literal), a `${VAR:-gh}` default counts as a token, and `gh` matches by basename (`/usr/bin/gh`). No head, wrapper or echo exemption: fails closed.
// A process wrapper needs no parser: the rules read every token of the command.
// Comment writes use the same token model: `comment` with a body or editor flag, `pr review` with a body flag, `close|reopen` with a comment flag, and graphql comment or review mutations.
// `--{body,x}` expands to `--body`, `--x`: one innermost comma group per pass; a comma-less group nested in it stays literal.
// The product of the group sizes is exponential, so a word past BRACE_EXPANSION_CAP returns null and the body check then denies a segment that holds `gh`.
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
  // Both limits decide only the body pass (`bodyCommand`), so a comment write keeps its own rule. An undecoded string can hide `gh`, so this limit returns before the `gh` check.
  if (overCap && bodyCommand !== null) return "body";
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
  if (!has((t) => /^(?:-[a-z]*s)?gh$/.test(t.split("/").pop()))) return null;
  const bodyFlag = () => has((t) => t.startsWith("--body") || /^-[^-]*[bf]/.test(t));
  const isPrBody = has((t) => t === "pr") && has((t) => t === "edit" || t === "create") && bodyFlag();
  const isApiBody = has((t) => t === "api") && (has((t) => t.startsWith("--input")) ||
      (has((t) => /^(?:-f|--(?:raw-)?field)$/.test(t)) && has((t) => t === "body")) || has((t) => /^-fbody$/.test(t)) ||
      (has((t) => t === "graphql") && has((t) => /update(?:pullrequest|issue)/.test(t) || t === "body")));
  if (bodyCommand !== null) return overCap || isPrBody || (isApiBody && rawBodyWriteApiTargetsProtectedPath(bodyCommand)) ? "body" : null;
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

/**
 * The raw GitHub write that `command` (script names read with `readScriptNames`) holds: "comment", "body" or null.
 * Comment matching reads the original text. Body matching may discard data and exempt literal API endpoints.
 * @param {string} command @returns {"comment"|"body"|null}
 */
export function rawGhWriteKind(command) {
  if (segmentWriteKind(command) === "comment") return "comment";
  return rawBodyWriteSegments(command).some((part) => segmentWriteKind(rawBodyWriteCommandView(part), part)) ? "body" : null;
}

/**
 * Shell-word unquoting for flag tokens: the shell strips the quotes, so `'--body'`, `"-F"` and
 * `-f "body"=x` reach gh as `--body`, `-F` and `-f body=x`. Only a quoted token that is a bare
 * flag name (or the `body` field name before `=`) is unquoted; quoted values stay quoted.
 * @param {string} segment @returns {string}
 */
function unquoteFlagTokens(segment) {
  return segment.replace(/(['"])(-{1,2}[A-Za-z][\w-]*(?:=(?:(?!\1).)*)?)\1/g, "$2").replace(/(['"])body\1(?==)/g, "body");
}

/**
 * ADR-TRIPWIRE-STANDING-WAIVER (CLI half): a raw `gh pr edit` that sets the body
 * (`--body`, `--body-file`, `-b`, `-F`), with or without `gh` global repo flags before the subcommand
 * (`gh -R o/n pr edit ...`). A body write is the path that carries an `adr-tripwire:allow` waiver
 * line, so it must flow through the launcher's `pr edit`. Quoted values are
 * blanked first, so a flag-looking word inside a title does not match. A `gh pr edit`
 * literal inside `bash -c`/`sh -c`/`eval`/`xargs` is denied outright: the wrapper hides the real
 * flags from segment inspection, so the literal itself is the signal (fail closed). An explicit
 * `--repo`/`-R` that is provably not `managedSlug` passes through (direct, unwrapped forms only).
 * @param {string} command @param {string|null} [managedSlug] @returns {boolean}
 */
export function commandContainsRawPrBodyEdit(command, managedSlug = null) {
  const view = rawBodyWriteCommandView(command);
  if (!GH_BODY_WRITER_LITERAL.test(view)) return false;
  if (hasBodyWriteRunner(view)) return true;
  const res = [ghBodyWriterRegex("pr")];
  return locatedShellSegments(command).some(({ segment: raw, offset }) =>
    res.some((re) => {
      const segment = unquoteFlagTokens(raw);
      if (!re.test(segment)) return false;
      // Out of scope only when the first flag and `readGhTargetRepo` both name a provably foreign repo (fail closed otherwise).
      const repoFlag = hasQuotePairingHazard(segment) ? null : /(?:^|\s)(?:--repo|-R)(?:=|\s+)(\S+)/.exec(stripQuotedLiterals(segment));
      if (repoFlag && [repoFlag[1], readGhTargetRepo(command, raw, offset, "pr", "edit")].every((repo) => explicitRepoProvenForeign(repo, managedSlug))) return false;
      const flags = blankQuotedForFlags(segment.replace(re, " "));
      return /(?:^|\s)(?:--body(?:-file)?(?=[=\s]|$)|-[bF](?=[=\s]|\S|$))/.test(flags);
    }));
}

/**
 * ADR-TRIPWIRE-STANDING-WAIVER (API half): a raw `gh api` write to `.../pulls/<n>` or
 * `.../issues/<n>` on the managed repo that carries a `body` field (`-f`/`-F`/`--field`/
 * `--raw-field body=...`) or an `--input` payload, or a `gh api graphql` call carrying an
 * `updatePullRequest` mutation. The endpoint may be a bare path, an absolute URL, carry a query
 * string (`pulls/5?x=1`), or use gh's `{owner}/{repo}` placeholders. A write to a sub-path
 * (`pulls/<n>/comments`, `issues/<n>/comments`) or without a body field passes through.
 * @param {string} command @param {string|null} [managedSlug] @returns {boolean}
 */
export function commandContainsRawPrBodyApiWrite(command, managedSlug = null) {
  // A `gh api` literal inside `bash -c`/`eval`/`xargs` hides its flags from segment inspection: mirror the
  // CLI half and deny the literal when it names a pull/issue path with a body field or `--input`, or `updatePullRequest`.
  const view = rawBodyWriteCommandView(command);
  if (!/\bgh\s+api\b/.test(view)) return false;
  const segments = extractGhApiEndpointSegments(command);
  if (hasBodyWriteRunner(view)
    && (/updatePullRequest/.test(command) || (/(?:pulls|issues)\/(?:\d+|\{\})/.test(command) && /body=|--input/.test(command)))) return true;
  const owner = managedSlug ? `(?:${managedSlug.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}|\\{owner\\}/\\{repo\\})` : "[^/]+/[^/]+";
  const re = new RegExp(`^(?:repos/${owner}/)?(?:pulls|issues)/\\d+$`, "i");
  return segments.map((e) => ({ ...e, segment: unquoteFlagTokens(e.segment) })).some(({ segment, endpoint }) => {
    if (endpoint && /^graphql$/i.test(endpoint)) return /updatePullRequest/.test(segment);
    if (!endpoint || !re.test(normalizeGhApiEndpoint(endpoint).replace(/\?.*$/, ""))) return false;
    // `--input` supplies the whole payload, so it is a write without a method flag (gh then POSTs).
    if (/(?:^|\s)--input(?:=|\s)/.test(blankQuotedForFlags(segment))) return true;
    // gh defaults to POST when a field is present, so only an explicit GET/HEAD makes a body field a read.
    if (!hasQuotePairingHazard(segment) && /(?:^|\s)(?:--method|-X|-m)(?:=|\s*)["']?(?:GET|HEAD)\b/i.test(stripQuotedLiterals(segment))) return false;
    // Not quote-stripped: the field is usually quoted (`-f "body=..."`), so blanking would hide it.
    return /(?:^|\s)(?:-[fF]|--(?:raw-)?field)(?:=|\s*)["']?body=/.test(segment);
  });
}

/**
 * COPILOT-FOLLOWUP-REQUEST-HELPER-ONLY (comment-summon half): a raw `gh pr comment` body carrying a
 * bare Copilot summon (`/copilot` or `/copilot re-review`). The agent MUST request Copilot via
 * `request-copilot-review.mjs`, never by posting a literal `/copilot` comment. Actor-independent: even
 * the main agent (which may otherwise post `gh pr comment`) must not summon Copilot by comment.
 * @param {string} command @returns {boolean}
 */
export function commandContainsCopilotSummonComment(command) {
  if (!findGhSubcmdVerbSegment(command, "pr", "comment")) return false;
  // A summon is `/copilot`/`/copilot re-review` anchored at the START of the quoted body — a
  // trailing prose mention (`--body "see /copilot"`) or in-prose `/copilot re-review` never
  // matches. The `re-review` form allows trailing modifiers (`/copilot re-review now`) so
  // appending a word cannot defeat the deny. Only `gh pr comment` segments reach here.
  return /(["'])\s*\/copilot(?:\s+re-review\b(?:\s+[^\s"']+)*|\s*(?:["']|$))/i.test(command);
}

/**
 * Flag-lookup view of COMMAND: `stripQuotedLiterals`, except that on a quote-pairing hazard (where it returns the raw text)
 * every quote character becomes a space, so retained quotes cannot defeat a flag lookahead (`--body""` stays `--body`).
 * @param {string} command @returns {string}
 */
function blankQuotedForFlags(command) {
  return hasQuotePairingHazard(command) ? command.replace(/['"]/g, " ") : stripQuotedLiterals(command);
}

/**
 * Blank the CONTENTS of quoted string literals ('...' and "...") to a space (a command with a quote-pairing hazard is returned unchanged), EXCEPT a quote that is
 * the payload of an executable-code flag — a short-flag cluster CONTAINING `c` ANYWHERE in the
 * cluster (`sh -c '…'`, `bash -c '…'`, `bash -lc '…'`, `bash -ec '…'`, `bash -cl '…'`, `bash -ci '…'`,
 * `bash -cx '…'`) — bash treats ANY `-c`-containing short-flag cluster as command-execution
 * regardless of where `c` sits in the cluster, not only one that ENDS in `c` — optionally followed by
 * a `--` terminator (`bash -c -- '…'`), a long `--command` flag, or `eval` — that payload is REAL
 * shell syntax to be executed, not inert data, so blanking it would hide an actual poll-loop
 * construct wrapped in one of these forms. A real poll loop's structural tokens
 * (`while`/`until`/`for`/`do`/`sleep`/`done`, a `[ -f … ]` file test) are UNQUOTED shell syntax; a
 * quoted issue body, `--body` payload, or quoted example that merely mentions them carries them
 * INSIDE quotes as inert data. Blanking those quoted contents is what lets the poll-loop matchers key
 * on an actual loop CONSTRUCT rather than the token sequence appearing anywhere in a command
 * (`gh issue create --body "while … sleep … done"` must not be flagged). Default mode matches spans with a
 * dotAll pattern, so a MULTI-LINE quoted `--body` (a real issue body commonly spans lines) is stripped in full.
 * A quoted string that itself contains a command substitution (`$(...)`) or a backtick (`` `...` ``)
 * is executable code, not inert data — its inner command runs regardless of the surrounding quotes.
 * Blanking it would hide a real poll loop such as `while [ "$(gh pr view 5)" != MERGED ]; do sleep 5;
 * done` that the gh/loop-state ban already denies, so such a quoted literal is PRESERVED (fail-closed
 * direction) ahead of the `-c`/`--command`/`eval` exemption check below.
 *
 * Default mode only: the `-c`-cluster/`--command`/`eval` exemption is intentionally coarse in the fail-closed direction:
 * it looks only for a `c` anywhere in a preceding short-flag cluster (or `--command`/`eval`), not for
 * a shell-interpreter anchor. A non-shell command carrying `-c` (e.g. `grep -ci '<loop text>'`,
 * `wc -c`) may therefore have its quoted argument preserved too and get over-denied — an accepted
 * benign false positive, because tightening the exemption to a shell-interpreter anchor would risk a
 * fail-open (missing a real `sh -c` poll loop), the worse direction.
 *
 * Two modes. The default (PR-body predicates) is strictly fail-closed against the frozen differential oracle: when
 * `hasQuotePairingHazard(command)` is true it returns the command unchanged, because a caller that would read the unblanked
 * text as more permissive (a foreign `--repo`, an explicit `-X GET`) must not. `precise` (wait and poll predicates) trusts the
 * tokenizer instead of that coarse guard, which removes the hazard false positives. It also blanks the bodies that
 * `blankDataHeredocs` finds to be data, treats a single-quoted or ANSI-C `$(`/backtick as inert, and keeps every
 * quoted span inside a payload word (`isPayloadWord`, see `payloadFrom`). Text from an
 * unterminated quote, `$(` or heredoc onward is left as raw executable text in both modes (deny direction). Accepted ceiling, default mode
 * only: a deliberately quoted structural keyword (e.g. `"sleep"`) placed inside a real UNQUOTED loop is blanked like any other quoted
 * literal and can evade the ban.
 * `waitView` (the detached-wait operator view) also keeps a quoted span visible unless every segment around it passes `inertQuoteSegment`. The poll predicates use the default mode, as on origin/main.
 * @param {string} command @param {boolean} [precise] @param {boolean} [waitView] @returns {string}
 */
function stripQuotedLiterals(command, precise = false, waitView = false, keepQuote = null) {
  const tok = tokenizeShellCommand(command);
  if (!precise && hasQuotePairingHazard(command)) return command;
  const text = precise ? blankDataHeredocs(command, tok) : command;
  const all = precise ? allWords(tok.segments) : [];
  const payloads = all.filter(({ words, k }) => isPayloadWord(words, k)).map(({ w }) => w);
  const limit = tok.incompleteAt < 0 ? text.length : tok.incompleteAt;
  let out = "";
  let pos = 0;
  for (const { start, end, kind } of [...tok.spans].sort((a, b) => a.start - b.start)) {
    if (start < pos || start >= limit) continue; // nested in a span already handled, or in the unterminated tail (kept as a guard: a backtick span can start past the opener without a quote)
    const body = text.slice(start + 1, end - 1);
    const subst = /\$\(|`/.test(body);
    const kept = precise
      ? keepQuote?.(body, start) || (subst && kind === "double") || (waitView && all.some(({ w, seg }) => w.start <= start && end <= w.end && !inertQuoteSegment(tok, seg))) || payloads.some((w) => w.start <= start && end <= w.end)
      : subst || // executable code in quotes: preserve (fail-closed)
        /(?:^|\s)(?:-[A-Za-z]*c[A-Za-z]*(?:\s+--)?|--command|eval)\s*$/.test(text.slice(0, start)); // -c/eval payload: real shell syntax
    out += text.slice(pos, start) + (kept ? text.slice(start, end) : " ");
    pos = end;
  }
  return out + text.slice(pos);
}

/** @returns {{w: object, words: object[], k: number, seg: object}[]} every word in SEGMENTS with its segment's words and index, nested substitutions included. */
function allWords(segments, out = []) {
  for (const seg of segments) seg.words.forEach((w, k) => { out.push({ w, words: seg.words, k, seg }); for (const sub of w.subs) allWords(sub.segments, out); });
  return out;
}
const EXEC_FLAG_RE = /^(?:-[a-z]*c[a-z]*|--command)$/i;
const ENV_ASSIGNMENT_WORD_RE = /^[A-Za-z_]\w*=/;
/** Programs that only read their text (`-c` counts or selects bytes, a here-string is stdin data, an operand is a file name). */
const TEXT_CONSUMER_RE = /^(?:echo|printf|grep|rg|wc|cat|tee|head|tail|cut|sort|uniq|tr|od|jq|read)$/;
/** Basename of the program that receives a segment's input and arguments after assignments and launchers. */
function receiverOf(words) {
  const w = words.filter((x) => !x.op && !ENV_ASSIGNMENT_WORD_RE.test(x.raw));
  let i = 0;
  while (/^(?:env|command|exec)$/.test(w[i]?.value.split("/").pop() ?? "")) {
    const launcher = w[i++].value.split("/").pop();
    while (w[i]?.value.startsWith("-")) {
      const flag = w[i++].value;
      if (flag === "--") break;
      if (LAUNCHER_VALUE_FLAG_RE[launcher]?.test(flag) || (launcher === "exec" && flag === "-a")) i++;
    }
  }
  return w[i]?.value.split("/").pop() ?? "";
}
/** Index of the first payload word of a segment: every word after `eval` or a `-c`-containing short-flag cluster (origin/main's coarse rule) is executable text. Also every argument of `watch`/`trap`, and the value of `git -x`/`--exec`. A TEXT_CONSUMER_RE head has no payload (`-c` counts bytes, `eval` is an argument). */
const payloadFrom = (words) => {
  const hi = words.findIndex((w) => !ENV_ASSIGNMENT_WORD_RE.test(w.raw) && !w.op);
  const base = receiverOf(words);
  const run = words.findIndex((w, i) => i >= hi && (i === hi || /^(?:sudo|timeout|nice|nohup|env|exec|command)$/.test(base)) && /^(?:watch|trap)$/.test(w.value.split("/").pop()));
  if (run >= 0) return run + 1; // every argument of `watch`/`trap` (also behind a wrapper) is command text the shell runs
  if (TEXT_CONSUMER_RE.test(base)) return words.length; // literal-text consumers: `-c` counts bytes, `eval` is an argument
  const at = words.findIndex((w) => !w.op && (w.value === "eval" || EXEC_FLAG_RE.test(w.value) || (base === "git" && /^(?:-x|--exec(?:=.*)?)$/.test(w.value))));
  return at < 0 ? words.length : at + (words[at].value.startsWith("--exec=") ? 0 : 1);
};
/** Words that the shell executes as command text: the words `payloadFrom` selects (`-c`/`--command`/`eval`, `watch`/`trap`, `git -x`/`--exec`), or the target of a `<<<` here-string whose consumer is not a text reader. */
export const isPayloadWord = (words, k) => k >= payloadFrom(words) || (words[k - 1]?.op === "<<<" && !TEXT_CONSUMER_RE.test(receiverOf(words)));

const rawHead = (seg) => seg.words.find((w) => !ENV_ASSIGNMENT_WORD_RE.test(w.raw) && !w.op)?.value ?? "";
const segmentHead = (seg) => rawHead(seg).split("/").pop();
/** The file a redirect operator word writes, or null: an input redirect, an fd or `-` target, or a process substitution names none. The `<>` operator counts as a write. */
const redirectWriteTarget = (w) => (w.op && w.target && />/.test(w.op) && !/^\d+$|^-$/.test(w.target) ? w.target : null);
/** Words a `cat`/`tee` segment writes to: the target of any `>`, `>>`, `>|`, `>&`, `&>`, `&>>` or `<>` operator word, and every `tee` operand. `>&2`/`>&-` duplicate a descriptor and write no file. */
function writeTargets(seg) {
  const targets = seg.words.map((w, k) => redirectWriteTarget(w) ?? (segmentHead(seg) === "tee" && k > 0 && !w.op && !w.value.startsWith("-") && !/^[<>]\(/.test(w.value) ? w.value : null));
  return targets.filter((t) => t && !/^\d+$|^-$/.test(t)).map((t) => t.replace(/^\.\//, ""));
}

export const UNRESOLVABLE_WORD_RE =/[$`*?[{]|^~/;
/** Wrapper binaries whose first argument is the real command to classify. */
const WRAPPER_BINARIES = new Set(["sudo", "env", "xargs", "time", "nice", "command", "nohup", "exec", "stdbuf", "setsid", "ionice", "busybox"]);
// One list owns wrapper heads: WRAPPER_BINARIES plus the timeouts and `builtin`.
const LAUNCHER_NAMES = new Set([...WRAPPER_BINARIES, "timeout", "gtimeout", "builtin"]);
const LAUNCHER_RE = { test: (name) => LAUNCHER_NAMES.has(name) };
/** Launcher flags that take the next word as their value. */
const LAUNCHER_VALUE_FLAG_RE = {
  env: /^(?:-[uCS]|--(?:unset|chdir|split-string))$/,
  sudo: /^-[ughpCDRTU]$/,
  timeout: /^-[sk]$/,
  gtimeout: /^-[sk]$/,
  xargs: /^(?:-[InPLsdEa]|--(?:max-args|max-procs|delimiter|arg-file))$/,
  nice: /^-n$/,
  ionice: /^-[cnp]$/,
};
export const SCRIPT_VALUE_FLAG_RE = /^(?:--import|--require|-r|--loader|--experimental-loader|--cwd|--repo-root|--env-file|--conditions|-C)$/;
const EXEC_FLAG_WORD_RE = /^-(?:exec|execdir|ok|okdir)$/;

const SED_IN_PLACE_RE = /^(?:-[a-zA-Z]*i|--in-place)/;
const PERL_IN_PLACE_RE = /^-[0-9pnalswWtTuUSc]*i/;
const TMP_SCRIPT_RE = /(?:^|\/)tmp\//;
const PYTHON_HEAD_RE = /^python(?:\d+(?:\.\d+)*)?$/;
// Flags after which the run has no script word: inline code, `-m` and stdin (`-`).
const NO_SCRIPT_PYTHON_RE = /^-(?:$|[bBdEiIOPqRsStuvx]*[cm])/;
const NO_SCRIPT_JS_RE = /^-(?:$|[pe]+$|-(?:eval|print)(?:=|$))/;
/** The script word of a direct `node`/`bun`/`python` run (ADR 3600), or undefined. */
function directScriptWord(head, args) {
  const noScript = PYTHON_HEAD_RE.test(head) ? NO_SCRIPT_PYTHON_RE : NO_SCRIPT_JS_RE;
  let ran = false;
  for (let j = 0; j < args.length && !noScript.test(args[j]); j++) {
    if (SCRIPT_VALUE_FLAG_RE.test(args[j]) || args[j] === "-W" || args[j] === "-X") j++;
    else if (args[j].startsWith("-")) continue;
    else if (head === "bun" && args[j] === "run" && !ran) ran = true;
    // A bare bun word is a subcommand or package script, so it ends the search with no script.
    else return head !== "bun" || /[./]/.test(args[j]) ? args[j] : undefined;
  }
}
/** A raw word without its quoted and escaped characters, which are data. */
const unquotedText = (raw) => raw.replace(/'[^']*'|"(?:\\.|[^"\\])*"|\\./g, "");
/** Unquoted `(` count minus unquoted `)` count of a raw word. */
const parenDelta = (raw) => {
  const bare = unquotedText(raw);
  return bare.split("(").length - bare.split(")").length;
};

/**
 * Write targets of one segment: the targets of the tokenizer's redirect operator words (a quoted `">"` is data, no operator word) and the program's own operands.
 * `place` joins a word to the `cd` of the `&&` chain that reaches it and flags it unresolvable when the `cd` may not apply. shortcut: `cp`/`mv -t DIR` and `dd of=`, `install`, `ln`, `touch` are not read; extend when a lane shows one.
 */
function segmentWriteTargets(seg, place) {
  const out = [];
  const operands = [];
  // Only the unquoted leading `(` run of the raw word opens a subshell; a quoted `(` stays in the value.
  const unparen = (w) => w.value.slice(/^\(*/.exec(w.raw)[0].length).replace(/\)+$/, "");
  // `close` ends the raw word with unescaped characters (an even run of backslashes before it).
  const closes = (raw, close) => raw.endsWith(close) && (raw.slice(0, -close.length).match(/\\*$/)[0].length % 2 === 0);
  // A `(( ... ))` or `[[ ... ]]` group that opens at command position and closes in this segment holds comparisons, so its `>` is no redirect. An unclosed `((` stays visible (it may be a subshell).
  // A `((` group is arithmetic only when its unquoted parens never go below zero before a closing `))` at a word end; otherwise bash reads nested subshells (`((cat) > f < <(x))`).
  const arithEnd = (from) => {
    let depth = 0;
    for (let j = from; j < seg.words.length; j++) {
      const x = seg.words[j];
      const raw = j === from ? x.raw.slice(2) : x.raw;
      let q = null;
      for (let k = 0; k < raw.length; k++) {
        const c = raw[k];
        if (q === "'") { if (c === "'") q = null; continue; }
        if (c === "\\") { k++; continue; }
        if (q === '"') { if (c === '"') q = null; continue; }
        if (c === "'" || c === '"') q = c;
        else if (c === "(") depth++;
        else if (c === ")") {
          if (depth > 0) depth--;
          else return raw[k + 1] === ")" && k + 2 === raw.length ? j : -1;
        }
      }
    }
    return -1;
  };
  const noTests = [];
  let atCommand = true;
  for (let i = 0; i < seg.words.length; i++) {
    const w = seg.words[i];
    const end = !atCommand || w.op ? -1 : w.raw.startsWith("((") ? arithEnd(i) : w.raw === "[[" ? seg.words.findIndex((x, j) => j > i && closes(x.raw, "]]")) : -1;
    if (end >= 0) i = end;
    else {
      noTests.push(w);
      atCommand &&= !w.op && (ENV_ASSIGNMENT_WORD_RE.test(w.raw) || /^(?:!|if|elif|while|until|do|then|else)$/.test(w.raw));
    }
  }
  // The words of a `>(cmd args)` / `<(cmd args)` process substitution after its opening word are a command, not operands.
  // The text after the unquoted `)` that brings `depth` to zero is outside the substitution (`<(a)>f`), so a redirect there is still read.
  const afterClose = (raw, depth) => {
    let q = null;
    for (let k = 0; k < raw.length; k++) {
      const c = raw[k];
      if (q === "'") { if (c === "'") q = null; continue; }
      if (c === "\\") { k++; continue; }
      if (q === '"') { if (c === '"') q = null; continue; }
      if (c === "'" || c === '"') q = c;
      else if (c === "(") depth++;
      else if (c === ")" && --depth === 0) return { depth, rest: raw.slice(k + 1) };
    }
    return { depth, rest: null };
  };
  let substDepth = 0;
  const words = noTests.flatMap((w) => {
    if (substDepth > 0) {
      const { depth, rest } = afterClose(w.raw, substDepth);
      substDepth = depth;
      return rest ? [{ raw: rest, value: tokenizeShellCommand(rest).segments[0]?.words[0]?.value ?? rest }] : [];
    }
    if (!w.op && /^\d*[<>]\(/.test(w.raw)) substDepth = Math.max(0, parenDelta(w.raw));
    return [w];
  });
  // A value is literal when every word that spells it is fully single-quoted, so `'tmp/a[1].md'` is no glob while `tmp/a[1].md` is.
  // A redirect operator word is its op text, optional blanks, then the raw target.
  const literal = new Map();
  for (const w of words) {
    const [value, raw] = w.op ? [redirectWriteTarget(w)?.replace(/\)+$/, ""), w.raw.slice(w.op.length).trimStart()] : [unparen(w), w.raw];
    if (value) literal.set(value, (literal.get(value) ?? true) && /^'[^']*'$/.test(raw));
  }
  const at = (value) => place(value, literal.get(value) === true);
  for (let k = 0; k < words.length; k++) {
    const w = words[k];
    // A heredoc or here-string operator is followed by its delimiter or text word, which is no operand.
    if (w.op === "<<" || w.op === "<<<") { k++; continue; }
    const named = redirectWriteTarget(w);
    // A redirect target never starts with an unquoted `(`, so only trailing `)` of an enclosing subshell is stripped.
    const target = named?.replace(/\)+$/, "");
    if (target) out.push({ ...at(target), op: "write" });
    else if (!w.op && !/^\d*>\(/.test(w.raw)) operands.push({ ...w, value: unparen(w) });
  }
  let i = 0;
  let launched = false;
  const base = (o) => o?.value.split("/").pop() ?? "";
  while (operands[i] && ENV_ASSIGNMENT_WORD_RE.test(operands[i].raw)) i++;
  for (;;) {
    const name = base(operands[i]);
    if (name === "find") {
      // The command after `-exec`/`-execdir` runs up to its `;` or `+` terminator.
      const e = operands.findIndex((o, j) => j > i && EXEC_FLAG_WORD_RE.test(o.value));
      if (e < 0) break;
      const end = operands.findIndex((o, j) => j > e && /^[;+]$/.test(o.value));
      operands.splice(end < 0 ? operands.length : end);
      i = e + 1;
      launched = true;
    } else if (LAUNCHER_RE.test(name)) {
      launched ||= name === "xargs";
      for (i++; operands[i]?.value.startsWith("-") || ENV_ASSIGNMENT_WORD_RE.test(operands[i]?.raw ?? ""); i++) if (LAUNCHER_VALUE_FLAG_RE[name]?.test(operands[i].value)) i++;
      if (name === "timeout" || name === "gtimeout") i++;
    } else break;
  }
  const head = base(operands[i]);
  const args = operands.slice(i + 1).map((o) => o.value);
  const flags = args.filter((a) => a.startsWith("-"));
  const dashes = args.indexOf("--");
  // A `-e`/`-f` flag takes the next word as its script, not as a file.
  // sed's letter run stops before `i` (the rest is a backup suffix); only perl reads `-E` as a script flag.
  const scriptFlag = head === "perl" ? "[efE]" : "[ef]";
  const flagRun = head === "sed" ? "[a-hj-zA-Z]*" : "[a-zA-Z]*";
  const attachedScriptRe = new RegExp(`^-${flagRun}${scriptFlag}.`);
  const takesScript = (a) => (head === "sed" || head === "perl") && (new RegExp(`^-${flagRun}${scriptFlag}$`).test(a) || /^--(?:expression|file)$/.test(a));
  const positional = args.filter((a, j) => a && (!a.startsWith("-") || (dashes >= 0 && j > dashes)) && !takesScript(args[j - 1] ?? ""));
  const add = (value, op) => out.push({ ...at(value), op });
  if (head === "tee") positional.forEach((p) => add(p, "write"));
  else if (head === "sed" || head === "perl") {
    // Without `-e`/`-f` the first positional is the script; with one, every positional is a file.
    if (flags.some((f) => (head === "sed" ? SED_IN_PLACE_RE : PERL_IN_PLACE_RE).test(f))) {
      const files = positional.slice(flags.some((f) => takesScript(f) || /^--(?:expression|file)=/.test(f) || attachedScriptRe.test(f)) ? 0 : 1);
      files.forEach((p) => add(p, "write"));
      // An in-place edit behind `xargs` or `find -exec` takes its files from the pipe, so no literal file means an unresolvable target.
      if (launched && !files.length) out.push({ path: "<stdin>", unresolvable: true, op: "write" });
    }
  } else if (head === "cp" || head === "mv") {
    // shortcut: `-t DIR` / `--target-directory` puts the destination first and is not read.
    if (positional.length >= 2 && !flags.some((f) => /^-[a-zA-Z]*t$|^--target-directory/.test(f))) {
      if (head === "mv") positional.slice(0, -1).forEach((p) => add(p, "remove"));
      out.push({ ...at(positional.at(-1)), op: "copy", sources: positional.slice(0, -1) });
    }
  } else if (head === "rm") positional.forEach((p) => add(p, "remove"));
  else if (/^(?:dev-loops-run|node|bun)$/.test(head)) {
    // The script word: skip flags, their values and `run`; a placed path with a `tmp/` segment is a candidate for the hook to confirm.
    const script = args.find((a, j) => !a.startsWith("-") && a !== "run" && !SCRIPT_VALUE_FLAG_RE.test(args[j - 1] ?? ""));
    const placed = script && at(script);
    // `dev-loops-run` resolves a relative script against a checkout root, never the shell cwd, so a `tmp/` script word needs no `cd` join or cwd check (`launcher`).
    if (head === "dev-loops-run" && script && /^(?:\.\/)?tmp\//.test(script)) out.push({ path: script.replace(/^\.\//, ""), unresolvable: false, op: "run", launcher: true });
    // A `dev-loops-run` script word is tested as written: the `cd` join would turn `cli/index.mjs` after `cd <worktree under tmp/>` into a `tmp/` script.
    else if (placed && TMP_SCRIPT_RE.test(head === "dev-loops-run" ? script : placed.path)) out.push({ ...placed, op: "run" });
  }
  // `direct`: the hook also denies this script outside every repository and its toolchain root.
  if (head === "node" || head === "bun" || PYTHON_HEAD_RE.test(head)) {
    const script = directScriptWord(head, args);
    const placed = script && at(script);
    if (placed && !placed.unresolvable) {
      const same = out.find((t) => t.op === "run" && t.path === placed.path);
      if (same) same.direct = true;
      else out.push({ ...placed, op: "run", direct: true });
    }
  }
  return out;
}

/**
 * OPS-EDITOR-TOOL-WRITES: the files a shell command writes, as `{ path, op, unresolvable }` in command order.
 * `op` is `write` (redirect, `tee`, `sed -i`, `perl -i`), `copy` (a `cp`/`mv` destination), `remove` (an `rm`/`mv` source) or `run` (a `dev-loops-run`/`node`/`bun` script under `tmp/`, or the literal script of a direct `node`/`bun`/`python` run, marked `direct`).
 * Walks the tokenizer's segments, so heredoc bodies and quoted data yield no target, and recurses into payload words (`bash -c`, `eval`) and substitutions.
 * A relative path joins a literal `cd` only along an `&&` chain: a `cd` followed by any other separator (`;`, `||`, `|`, `|&`, `&`, a newline) keeps the joined path but marks it `unresolvable`, because the `cd` may have failed or run in a subshell. A `pushd`, a `popd`, a `(cd` group and a `builtin cd` or `command cd` make every later relative path `unresolvable` (`docs/decisions/3744-merge-owner-literal-allowlist-and-redirect-tokens.md`).
 * A bare `cd` reached after `||`, `|` or `|&`, a segment after a `cd` that closes a group (`(true; cd tmp) && ...`), an `eval`, `source`, `.`, `function` or `trap` segment, a segment with an unquoted `(` followed only by blanks and `)` (a function definition), a zsh `cd` with two operands or a `+N`/`-N` argument, and a relative `cd` (other than `./` or `../`) in a command that names `CDPATH` also make later relative paths `unresolvable`.
 * A word holding `$`, a backtick, a glob character or a leading `~` (unless the word is fully single-quoted), or a relative path after a `cd` with a non-literal argument, is `unresolvable`.
 * A `copy` entry also carries `sources`, the `cp`/`mv` source words; the hook resolves a directory destination to `<dir>/<basename(source)>` with them.
 * The caller resolves the remaining relative paths against its cwd and judges them.
 * @param {string} command @returns {{ path: string, op: "write"|"copy"|"remove"|"run", unresolvable: boolean, sources?: string[], launcher?: boolean, direct?: boolean }[]} `sources` is present for `op: "copy"`; `launcher` marks a `dev-loops-run` script resolved against a checkout root.
 */
export function shellWriteTargets(command) {
  const out = [];
  // A CDPATH setting anywhere in the command can send a relative `cd` to another directory.
  const cdpath = /\b(?:CDPATH|cdpath)\b/.test(command);
  const walk = (segments, state) => {
    let prevSep;
    for (const seg of segments) {
      const place = (value, literal = false) => {
        const unresolvable = !literal && UNRESOLVABLE_WORD_RE.test(value);
        if (path.posix.isAbsolute(value)) return { path: value, unresolvable };
        if (state.cdBad) return { path: value, unresolvable: true };
        return { path: state.cd ? path.posix.join(state.cd, value) : value.replace(/^\.\//, ""), unresolvable: unresolvable || state.loose };
      };
      const { ws, i: headAt } = resolveCommandHead(seg.words);
      const head = ws[headAt]?.value ?? "";
      if (rawHead(seg) === "cd") {
        const cdAt = seg.words.findIndex((w) => !ENV_ASSIGNMENT_WORD_RE.test(w.raw) && !w.op);
        const cdArgs = seg.words.slice(cdAt + 1).filter((w) => !w.op);
        const operands = cdArgs.filter((w) => !w.value.startsWith("-"));
        const arg = operands[0]?.value.replace(/\)+$/, "");
        // zsh reads two operands as a path substitution and `+N`/`-N` as a directory stack entry.
        if (!arg || arg === "-" || operands.length > 1 || cdArgs.some((w) => /^[+-]\d+$/.test(w.value)) || UNRESOLVABLE_WORD_RE.test(arg)) state.cdBad = true;
        else if (path.posix.isAbsolute(arg)) Object.assign(state, { cd: arg, cdBad: false, loose: false });
        else if (cdpath && !/^\.\.?\//.test(arg)) state.cdBad = true;
        else state.cd = state.cd ? path.posix.join(state.cd, arg) : arg;
        // A `cd` reached after `||` or a pipe may not run in this shell.
        if (["||", "|", "|&"].includes(prevSep)) state.loose = true;
      } else if (/^(?:pushd|popd|cd)$/.test(head)) state.cdBad = true;
      // A segment that closes a group (`(true; cd tmp) && ...`) ends every `cd` made inside it; a `$(...)` closed inside a word does not count.
      if (state.cd && seg.words.reduce((d, w) => d + parenDelta(w.raw), 0) < 0) state.cdBad = true;
      out.push(...segmentWriteTargets(seg, place));
      seg.words.forEach((w, k) => {
        if (!w.op && isPayloadWord(seg.words, k)) walk(tokenizeShellCommand(w.value).segments, { ...state });
        for (const sub of w.subs) walk(sub.segments, { ...state });
      });
      // `eval`, `source`, `.`, a function definition and a `trap` can change the directory outside the walk.
      const unquoted = seg.words.filter((w) => !w.op && !w.single && !w.double && !w.ansi).map((w) => w.raw).join(" ");
      if (/^(?:eval|source|\.|function|trap)$/.test(head) || /\(\s*\)/.test(unquoted)) state.cdBad = true;
      if (seg.sep !== "&&" && state.cd) state.loose = true;
      prevSep = seg.sep;
    }
  };
  walk(tokenizeShellCommand(command).segments, { cd: null, cdBad: false, loose: false });
  return out;
}

const SHELL_KEYWORD_RE =/^(?:then|do|else|elif|while|until|if|!|\{)$/;

const ANSI_SIMPLE = { a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };
// ANSI-C `$'...'` decoding: simple escapes, \xHH, \nnn, \uHHHH, \UHHHHHHHH; an unknown escape keeps its backslash.
const decodeAnsiC = (text) => text.replace(/\\(x[0-9a-fA-F]{1,2}|[0-7]{1,3}|u[0-9a-fA-F]{1,4}|U[0-9a-fA-F]{1,8}|.)/gs, (m, e) => {
  if (e in ANSI_SIMPLE) return ANSI_SIMPLE[e];
  if (/^[xuU]/.test(e) && e.length > 1) {
    const cp = parseInt(e.slice(1), 16);
    return cp > 0x10ffff ? m : String.fromCodePoint(cp); // out of range: keep the escape text instead of throwing
  }
  if (/^[0-7]/.test(e)) return String.fromCharCode(parseInt(e, 8) & 0xff);
  return /^[\\'"?]$/.test(e) ? e : m;
});

/**
 * COMMAND with each `.mts` script extension read as `.mjs`, so the Bash guard decides both names alike and its patterns name only `.mjs`. A non-string passes through.
 * The guard reads shell write targets from the raw command, because those name real files.
 * The one exception: the decision recorder is canonical only as written with `.mjs`, the spelling its `permissions.ask` rule matches.
 * Quotes (also `$"` and `$'`), backslashes and line continuations after the dot do not hide the extension (`x.m"ts"`, `x.\mts`); they stay in the result.
 * ponytail: ceiling: a letter written as an escape code (`x.m$'\x74's`) or assembled at run time is not rewritten.
 * @param {string} command @returns {string}
 */
export function readScriptNames(command) {
  return typeof command === "string" ? command.replace(SPLIT_MTS_T, (t) => (t === "T" ? "J" : "j")) : command;
}

/** The characters a shell removes from inside a word: line continuations, quotes, backslashes and the `$` of `$'...'` or `$"..."`. */
const WORD_NOISE = String.raw`(?:\\\n|\$(?=["'])|["'\\])*`;
const SPLIT_MTS_T = new RegExp(String.raw`(?<=\.${WORD_NOISE}m${WORD_NOISE})t(?=${WORD_NOISE}s(?![\w-]|\.\w))`, "gi");

/**
 * Whether the command text names `merge-pr` (`docs/decisions/3744-merge-owner-literal-allowlist-and-redirect-tokens.md`, which restores the raw-text test of ADR 0297).
 * Each backslash-newline is deleted. Two views of that text are checked: the plain text, and the text with each `$'...'` span replaced with its body decoded by the tokenizer's `decodeAnsiC` (`merge$'\x2d'pr`).
 * In each view every `\`, `'` and `"` and every `$` before a quote are removed, and `merge-pr` at a word end matches unless it starts a `.test.mjs` file name (`test/github/merge-pr.test.mjs`).
 * The command names the script when either view matches, so a false span opened at a literal `$'` (`'$'`, `"$'"`, a comment) cannot hide a name the plain view catches.
 * No shell parsing: a run, a read, a heredoc body and a comment that name the script all match, with or without `.mjs`.
 * ponytail: ceiling: a name assembled at run time (a variable, a command substitution, a glob or a brace expansion) is not caught, and neither is a real `$'...'` escape after a false span (`echo '$'; node merge-$'\x70'r.mjs; echo ''`).
 * @param {string} command @returns {boolean}
 */
export function commandNamesMergeScript(command) {
  const joined = command.replace(/\\\n/g, "");
  const decoded = joined.replace(/\$'((?:[^'\\]|\\[\s\S])*)'/g, (_, body) => decodeAnsiC(body));
  return [joined, decoded].some((text) => /merge-pr\b(?![\w.-]*\.test\.mjs\b)/.test(text.replace(/\$(?=['"])|[\\'"]/g, "")));
}

/**
 * Whether a command word is `claude` or `pi` (bare or by path), also behind a wrapper (`env`, `timeout`, `nohup`), in `$(...)`, backticks or `-c`/`eval` text.
 * A nested harness session sends no subagent fields, so it would count as the main session (ADR 3897).
 * shortcut: a command-word check, not a boundary; the forms it misses are listed under Residual risk in ADR 3897. Extend when a lane shows one.
 * @param {string} command @returns {boolean}
 */
export function commandRunsHarnessCli(command) {
  return commandRunsWord(command, (ws) => /^(?:claude|pi)$/i.test(baseName(ws[0])));
}

/**
 * OPS-NO-PATTERN-KILL: whether the command runs `killall`, or `pkill` in any form but `pkill -P <literal pid>`.
 * shortcut: the same command-word walk as `commandRunsHarnessCli`; `xargs kill`, `kill $(pgrep ...)` and `find -exec` are left to the rule text.
 * @param {string} command @returns {boolean}
 */
export function commandKillsByPattern(command) {
  return commandRunsWord(command, (all) => {
    const ws = all.filter((w) => !/^\)+$/.test(w.raw)); // `( pkill -P 1 )`: the subshell close is no argument
    const name = baseName(ws[0]).replace(/\)+$/, "").toLowerCase();
    if (name === "killall") return true;
    return name === "pkill" && !(ws.length === 3 && ws[1].value === "-P" && /^\d+\)*$/.test(ws[2].value));
  });
}

const baseName = (w) => w?.value.split("/").pop() ?? "";

/** Whether TEST accepts the words (from the command word on) of any command that COMMAND runs. */
function commandRunsWord(command, test) {
  const tok = tokenizeShellCommand(command);
  const base = baseName;
  // The command words from the head on, launchers skipped. `env -S <text>` yields `split`, the command text it runs.
  const headOf = (words) => {
    const { ws } = resolveCommandHead(words);
    let i = 0;
    while (ws[i] && (ws[i].env || SHELL_KEYWORD_RE.test(ws[i].value) || LAUNCHER_NAMES.has(base(ws[i])))) {
      const launcher = base(ws[i++]);
      if (!LAUNCHER_NAMES.has(launcher)) continue;
      while (ws[i]?.value.startsWith("-")) {
        const flag = ws[i++].value;
        // `command -v <name>` only looks the name up.
        if (launcher === "command" && /^-[vV]$/.test(flag)) return { ws: [] };
        const split = launcher === "env" && /^(?:-[iv0]*S|--split-string(?:=|$))(.*)$/s.exec(flag);
        if (split) return { ws: [], split: [split[1] || ws[i++]?.value, ...ws.slice(i).map((w) => w.value)].join(" ") };
        if (LAUNCHER_VALUE_FLAG_RE[launcher]?.test(flag)) i++;
      }
      if (/^g?timeout$/.test(launcher) && /^\d/.test(ws[i]?.value ?? "")) i++;
    }
    return { ws: ws.slice(i) };
  };
  const walk = (segments) => segments.some((seg) => {
    const { ws, split } = headOf(seg.words);
    const head = base(ws[0]);
    if ((ws[0] && test(ws)) || (split && commandRunsWord(split, test))) return true;
    // Only these receivers run a payload word; `git -C <dir>` and `tar -czf` look like exec flags and do not.
    // A shell name anywhere counts, because an unlisted wrapper (`caffeinate`, `find -exec`) can hand it the payload.
    // `git -x` runs a command only under `rebase` (`git clean -x` does not).
    const has = (re) => ws.some((w) => re.test(w.value));
    const runsPayload = seg.words.some((w) => !w.op && /^(?:(?:ba|z|da|k|c|tc|mk|a)?sh|fish)$/i.test(base(w))) ||
      ws[0]?.value.startsWith("$") || /^(?:su|script|flock|eval|watch|trap)$/.test(head) ||
      (head === "git" && (has(/^--exec(?:=.*)?$/) || (has(/^-x$/) && has(/^rebase$/))));
    return seg.words.some((w, k) =>
      (runsPayload && !w.op && isPayloadWord(seg.words, k) && commandRunsWord(w.value.replace(/^--exec=/, ""), test)) || walk(w.subs.flatMap((sub) => sub.segments)));
  });
  return tok.ticks.some((t) => commandRunsWord(t.slice(1, -1), test)) || walk(tok.segments);
}

// git accepts any unique prefix of a long option: `--de`..`--delete` (`--d` also names `--dry-run`) and `--no-v`..`--no-verify`.
const DELETE_SRC = "--de(?:l(?:e(?:te?)?)?)?";
const NO_VERIFY_SRC = "--no-v(?:e(?:r(?:i(?:fy?)?)?)?)?";
const HISTORY_PUSH_OPTION_RE = new RegExp(`^(?:--force.*|${DELETE_SRC}|-[^-]*[fd].*)$`);
const NO_VERIFY_OPTION_RE = new RegExp(`^${NO_VERIFY_SRC}$`);
// `git -c core.hooksPath=<dir>` (also attached, `-ccore.hooksPath=<dir>`) swaps the pre-push hook for another directory.
const HOOKS_PATH_CONFIG_RE = /^(?:-c)?core\.hookspath=/i;
/**
 * The words of a segment with the command head resolved: env assignments, LAUNCHER_NAMES words, shell keywords, the duration after `timeout`/`gtimeout` and a leading `(` are skipped.
 * Returns `{ ws, i }`: the non-operator words (a leading unquoted `(` stripped) and the index of the command word.
 * @returns {{ ws: {raw:string,value:string,env:boolean,word:object}[], i: number }} `word` is the tokenizer word.
 */
export function resolveCommandHead(words) {
  const ws = words.filter((w) => !w.op).map((w) => ({ word: w, raw: w.raw, value: w.single || w.double || w.ansi ? w.value : w.value.replace(/^\(+/, ""), env: ENV_ASSIGNMENT_WORD_RE.test(w.raw), quoted: w.single || w.double || w.ansi })).filter((w) => w.quoted || w.value);
  let i = 0;
  while (i < ws.length && (ws[i].env || SHELL_KEYWORD_RE.test(ws[i].value) || LAUNCHER_NAMES.has(ws[i].value))) {
    i += /^g?timeout$/.test(ws[i].value) && /^\d/.test(ws[i + 1]?.value) ? 2 : 1;
  }
  return { ws, i };
}
/**
 * WORKTREE-SUBAGENT-PUSH-GUARD: whether the command runs a `git push` that rewrites or deletes remote history, skips hooks, or overrides the default-branch guard
 * (`--force*`, a single-dash option word with `f` or `d`, `--delete`, `--no-verify`, a `git -c core.hooksPath=<dir>` override, a `+` or `:` refspec, a `DEVLOOPS_ALLOW_MAIN=` assignment).
 * Judged on shell words, so quoted text and heredoc bodies never match. Recurses into `$(...)` and backticks. The value after `git -C` or `-c` is skipped.
 * An unterminated quote, backtick or `$(` fails closed on the raw text.
 * shortcut: the raw-text fallback may over-deny a malformed command that only quotes a push, and `bash -c`, `eval`, aliases, a variable-assembled command, an earlier `export DEVLOOPS_ALLOW_MAIN=1`, a wrapper with options (`env -u X`, `nice -n 5`) and `git --git-dir <path>` with a space are not seen; the `GIT_CONFIG_PARAMETERS` and `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_<n>` env forms that set `core.hooksPath`, a `git config core.hooksPath` run in an earlier segment or call, and a `$(git push ...)` inside an unquoted heredoc body are not seen either; the raw-text fail-closed path also applies to the main agent bypass check; extend when a lane shows one.
 * @param {string} command @returns {boolean}
 */
export function commandContainsGuardedGitPush(command) {
  return scanGitPush(command, true);
}

/**
 * MAIN-AGENT-ORCHESTRATOR-PUSH: whether the command runs a `git push` that bypasses the default-branch guard
 * (a `DEVLOOPS_ALLOW_MAIN=` assignment, a `git -c core.hooksPath=<dir>` override, `--no-verify` or a unique prefix of it).
 * Same tokenizer walk, recursion, fail-closed raw-text path and documented limits as `commandContainsGuardedGitPush`; a force, delete or `+`/`:` refspec alone does not match.
 * @param {string} command @returns {boolean}
 */
export function commandContainsGuardBypassGitPush(command) {
  return scanGitPush(command, false);
}

/** Shared walk of `commandContainsGuardedGitPush` and `commandContainsGuardBypassGitPush`: `history` adds the history-rewriting predicate to the always-counted bypass predicate. */
function scanGitPush(command, history) {
  const tok = tokenizeShellCommand(command);
  if (tok.incomplete) {
    const pushed = "\\bgit\\b[^;&|\\n]*\\bpush\\b[^;&|\\n]*";
    const raw = [
      `${pushed}\\s${NO_VERIFY_SRC}(?![\\w-])|\\bgit\\b[^;&|\\n]*\\s(?:-c\\s*)?core\\.hookspath=[^;&|\\n]*\\bpush\\b|DEVLOOPS_ALLOW_MAIN=[^;&|\\n]*\\bgit\\b[^;&|\\n]*\\bpush\\b`,
      history && `${pushed}(?:\\s--force|\\s${DELETE_SRC}(?![\\w-])|\\s-[^-\\s]*[fd]|\\s[+:]\\S)`,
    ].filter(Boolean).join("|");
    return new RegExp(raw, "i").test(command);
  }
  const guarded = (words) => {
    const { ws, i: head } = resolveCommandHead(words);
    let i = head;
    const allowMain = ws.slice(0, i).some((w) => w.value.startsWith("DEVLOOPS_ALLOW_MAIN="));
    if (ws[i]?.value.split("/").pop() !== "git") return false;
    i++;
    let hooksPath = false;
    while (i < ws.length && ws[i].value.startsWith("-")) {
      hooksPath ||= HOOKS_PATH_CONFIG_RE.test(ws[i].value) || (ws[i].value === "-c" && HOOKS_PATH_CONFIG_RE.test(ws[i + 1]?.value ?? ""));
      i += /^-[Cc]$/.test(ws[i].value) ? 2 : 1;
    }
    if (ws[i]?.value !== "push") return false;
    const rest = ws.slice(i + 1);
    const isBypass = allowMain || hooksPath || rest.some((w) => NO_VERIFY_OPTION_RE.test(w.value));
    const isHistory = rest.some((w) => HISTORY_PUSH_OPTION_RE.test(w.value) || /^[+:]/.test(w.value));
    return isBypass || (history && isHistory);
  };
  const walk = (segments) => segments.some((seg) => guarded(seg.words) || seg.words.some((w) => walk(w.subs.flatMap((sub) => sub.segments))));
  return tok.ticks.some((t) => scanGitPush(t.slice(1, -1), history)) || walk(tok.segments);
}

/**
 * RAW-GH-PR-MERGE-BYPASS (`gh api` half): a `gh api` call to `pulls/<n>/merge` on the managed repo (bare path, `repos/<slug>/` path or absolute URL, any method, query ignored),
 * or the REST `merges` endpoint, or a `gh api graphql` call carrying `mergePullRequest`, `enablePullRequestAutoMerge`, `enqueuePullRequest` or `mergeBranch`. Each slug segment also takes gh's `{owner}`/`:owner` and `{repo}`/`:repo` placeholders. A path that names a proven-foreign repo passes.
 * Only the words of the `gh api graphql` call itself are read (quote-aware, so a multi-line query is one word); other segments of a compound command never match, and `$(...)` and backticks are searched.
 * shortcut: a GraphQL query read from a file (`-F query=@file`, `--input`) and a `bash -c` wrapper are not seen; an unterminated quote, backtick or `$(` fails closed on the whole-command regex and can over-deny a malformed command; extend when a lane shows one.
 * @param {string} command @param {string|null} [managedSlug] @returns {boolean}
 */
export function commandContainsGhApiMerge(command, managedSlug = null) {
  // gh fills each placeholder (`{owner}`, `:owner`, `{repo}`, `:repo`) on its own, so each slug segment takes its own alternation.
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  const [slugOwner, ...slugRepo] = managedSlug ? managedSlug.split("/") : [];
  const owner = managedSlug ? `(?:${esc(slugOwner)}|\\{owner\\}|:owner)/(?:${esc(slugRepo.join("/"))}|\\{repo\\}|:repo)` : "[^/]+/[^/]+";
  // `merges` is the REST branch-merge endpoint (a base/head merge, which can land a branch on main).
  const re = new RegExp(`(?:repos/${owner}/|^)(?:pulls/\\d+/merge|merges)/?$`, "i");
  const isMergeEndpoint = ({ endpoint }) => Boolean(endpoint) && re.test(normalizeGhApiEndpoint(endpoint).replace(/\?.*$/, ""));
  const segments = extractGhApiEndpointSegments(command);
  const mutationRe = /mergePullRequest|enablePullRequestAutoMerge|enqueuePullRequest|mergeBranch/i;
  const isGraphqlWord = (word) => /^graphql$/i.test(normalizeGhApiEndpoint(word ?? "")); // `graphql` or an absolute `https://api.github.com/graphql`
  const tok = tokenizeShellCommand(command);
  // Fail closed on a malformed command: test the whole text when the graphql call cannot be isolated.
  if (tok.incomplete) {
    if (segments.some(({ endpoint }) => isGraphqlWord(endpoint)) && mutationRe.test(command)) return true;
  } else {
    const graphqlCallHasMutation = (segs) => segs.some((seg) => {
      const { ws, i } = resolveCommandHead(seg.words);
      const isGraphql = ws[i]?.value.split("/").pop() === "gh" && ws[i + 1]?.value === "api" && ws.slice(i + 2).some((w) => isGraphqlWord(w.value));
      return isGraphql && mutationRe.test(ws.map((w) => w.value).join(" "));
    });
    // `$(...)` runs: search each substitution's text as its own command (it holds its own nested substitutions).
    const subTexts = tok.segments.flatMap((seg) => seg.words.flatMap((w) => w.subs.map((sub) => command.slice(sub.start + 2, sub.end - 1))));
    // The REST call reads the same resolved command head as the graphql call: a keyword or `(` before `gh` still runs, a quoted heredoc body stays data.
    const restCallIsMerge = (segs) => segs.some((seg) => {
      const { ws, i } = resolveCommandHead(seg.words);
      if (ws[i]?.value.split("/").pop() !== "gh" || ws[i + 1]?.value !== "api") return false;
      const call = [ws[i].value, ...ws.slice(i + 1).map((w) => w.raw)].join(" ").replace(/\)+$/, "");
      return extractGhApiEndpointSegments(call).some(isMergeEndpoint);
    });
    const dataBodies = new Set(dataHeredocs(tok.segments));
    const execHeredocBodies = tok.segments.flatMap((seg) => seg.heredocs.filter((h) => !dataBodies.has(h)).map((h) => h.body));
    return tok.ticks.some((t) => commandContainsGhApiMerge(t.slice(1, -1), managedSlug)) || subTexts.some((t) => commandContainsGhApiMerge(t, managedSlug))
      || execHeredocBodies.some((b) => commandContainsGhApiMerge(b, managedSlug)) || graphqlCallHasMutation(tok.segments) || restCallIsMerge(tok.segments);
  }
  return segments.some(isMergeEndpoint);
}

const TEXT_FLAG_RE = /^(?:-m|--message|--body|--title|--notes)$/;
const TEXT_FLAG_ATTACHED_RE = /^--(?:message|body|title|notes)=/;
/** A `git commit` segment whose head is the bare name: the only host whose text flag value is inert. `gh` hosts are excluded. */
const isTextHost = (seg) => seg.words[0]?.value === "git" && seg.words[1]?.value === "commit";
/** Whether the substitution in word K of SEG (a `isTextHost` segment) is inert text: the value of a text flag, never an env-assignment word. */
function substitutionIsInert(seg, k) {
  const { raw: w } = seg.words[k];
  const attached = TEXT_FLAG_ATTACHED_RE.exec(w);
  return !overridesConfig(seg) && isTextHost(seg) && /^(?:\$\(.*\)|"\$\(.*\)")$/s.test(attached ? w.slice(attached[0].length) : w) && (attached !== null || TEXT_FLAG_RE.test(seg.words[k - 1]?.value ?? ""));
}

/** A `-c`/`--config` override or `alias.` word (any case): git/gh run a shell alias from it. */
const overridesConfig = (seg) => seg.words.some((w) => /^(?:-c|--config)|alias\./i.test(w.value));

/**
 * Heredocs whose body is data (issue 2442 item 8): a `cat` or `tee` heredoc that is closed, whose delimiter is quoted or whose body has no
 * `$(`/backtick, whose segment is not piped onward, and that sits in no `-c`/`eval`/here-string payload.
 * Structural rule, counted over the whole tree: the command is exactly one `cat`/`tee` heredoc segment, or one root `git commit` segment (bare head) holding exactly one substitution that holds exactly one `cat` segment that writes no file. A top-level `git commit -F -` is not a host. Anything else keeps every heredoc body visible, so a later segment or substitution that runs a written file never sees a blanked body.
 * The host must write no file, carry no env-assignment word and no `-c`/alias override (`substitutionIsInert`); `echo`/`printf` are not hosts. The `cat`/`tee` head is the bare name or a `/bin/` or `/usr/bin/` path, with no env-assignment word and no `<(`/`>(` anywhere in a word.
 * Every other body executes and stays visible.
 * @returns {object[]}
 */
function dataHeredocs(segments) {
  if (segments.length !== 1) return []; // multi-segment: a later segment may run what the heredoc writes
  const seg = segments[0];
  const dataBody = (s) => { // closed, not piped onward, no process-substitution word (`>(sh)`, a `(`-target)
    if (s.pipedOut || s.words.some((w) => /[<>]\(/.test(w.raw) || /[<>]\(/.test(w.value))) return [];
    if (!/^(?:\/bin\/|\/usr\/bin\/)?(?:cat|tee)$/.test(rawHead(s)) ||s.words.some((w) => ENV_ASSIGNMENT_WORD_RE.test(w.raw))) return []; // not cat/tee, or a path-prefixed or PATH-overridden `cat`, is an unknown program
    return s.heredocs.filter((x) => x.closed && (x.quoted || !/\$\(|`|\$\{[\s|]/.test(x.body.replace(/\\\n/g, ""))));
  };
  const subs = seg.words.flatMap((w, k) => w.subs.map((sub) => ({ sub, k })));
  if (subs.length === 0) return dataBody(seg);
  // exactly one inert git commit text-flag substitution holding exactly one substitution-free, file-writing-free cat segment
  if (subs.length !== 1 || seg.pipedOut || writeTargets(seg).length !== 0 || seg.words.some((w) => ENV_ASSIGNMENT_WORD_RE.test(w.raw))) return [];
  const { sub, k } = subs[0];
  const [inner] = sub.segments;
  return !isPayloadWord(seg.words, k) && substitutionIsInert(seg, k) && sub.segments.length === 1 && segmentHead(inner) === "cat" && writeTargets(inner).length === 0 && inner.words.every((w) => w.subs.length === 0) ? dataBody(inner) : [];
}

/** COMMAND with the data heredoc bodies blanked to same-length whitespace (newlines kept), so offsets still index the input. Incomplete input is returned unchanged. */
function blankDataHeredocs(command, tok) {
  if (tok.incomplete) return command;
  let out = command;
  for (const h of dataHeredocs(tok.segments)) out = out.slice(0, h.bodyStart) + out.slice(h.bodyStart, h.bodyEnd).replace(/[^\n]/g, " ") + out.slice(h.bodyEnd);
  return out;
}

/**
 * Coarse text hazards used by the default (PR-body) mode of `stripQuotedLiterals` and by `blankQuotedForFlags`; the wait and
 * poll predicates no longer use them (they trust the tokenizer). A caller that would read unblanked text as more permissive
 * (a foreign `--repo`, an explicit `-X GET`) must not.
 * ponytail: coarse text hazards (an escaped quote anywhere, a `#` comment with a quote, a quoted heredoc body, an unmatched quote inside a backtick span).
 * @param {string} command @returns {boolean}
 */
function hasQuotePairingHazard(command) {
  const { segments, ticks, comments, spans, incompleteAt } = tokenizeShellCommand(command);
  const quoteAfterIncomplete = incompleteAt >= 0 && /['"]/.test(command.slice(incompleteAt + 1)); // the tokenizer records no spans past an unterminated opener, but the old regex still paired quotes there
  const nestedQuote = spans.some(({ start, end, kind }) => {
    const inner = command.slice(start + 1, end - 1);
    return kind === "double" && /\$\(|`/.test(inner) && /['"]/.test(inner); // a substitution holding a nested quote the old regex mispaired
  });
  return quoteAfterIncomplete || nestedQuote || /\\['"]/.test(command) || ticks.some((span) => /['"]/.test(span)) || comments.some((text) => /['"]/.test(text)) || segmentsHaveQuotedHeredoc(segments);
}

/** Whether any heredoc body (including inside `$(...)`) contains a quote character. */
function segmentsHaveQuotedHeredoc(segments) {
  return segments.some((s) => s.heredocs.some((h) => /['"]/.test(h.body)) || s.words.some((w) => segmentsHaveQuotedHeredoc(w.subs.flatMap((x) => x.segments))));
}

/**
 * Shell-word tokenizer for the classifier. Returns `{ segments, spans, ticks, comments, incomplete, incompleteAt }`.
 * A segment ends at an unquoted `;`, `&&`, `||`, `|`, `|&`, `&` or newline (`>|`, `>&`, `&>` are
 * redirects). Each segment has `words` (`raw`, unquoted `value`, `single`/`double`/`ansi` quoting
 * flags, `subs` for `$(...)`, `op` for `<<`/`<<<` operator words; an unquoted redirect operator is one operator word with `op` (fd digits included), `target` (the attached rest of the word or the next word) and `value` = `op` + `target`) and `heredocs` (`delimiter`,
 * `quoted`, `stripTabs`, `body`, `start`, `segment` index). Models single/double/ANSI-C quotes, backslash
 * escapes, word-start `#` comments, here-strings, heredocs and `$(...)`/backtick substitutions.
 * `spans` lists every terminated quote span (`start`/`end` offsets in COMMAND). `ticks` lists the texts of terminated backtick substitutions and `comments` the texts of real unquoted `#` comments. Substitution nesting deeper than 64 levels sets `incomplete`. An unterminated
 * quote, `$(`, backtick or heredoc sets `incomplete`; `incompleteAt` is the offset of the earliest
 * unclosed opener, and callers treat the text from there on as unquoted executable text.
 * A heredoc record also carries `closed`, `bodyStart` and `bodyEnd` (offsets of the body in COMMAND) once its delimiter line is found; a segment
 * carries `pipedOut` when an unquoted `|`/`|&` follows it, and `sep` (`&&`, `||`, `|`, `|&`, `;`, `&` or `\n`) when a separator ends it. A heredoc operator at the end of input with no
 * newline has no body to hide and is complete; a `<<` with no delimiter word, or a body that never reaches its delimiter line, is incomplete.
 * `$((expr))` with a plain expression is read as arithmetic text (so `1<<2` is no heredoc);
 * inside `$(...)` a line `DELIM)` followed only by whitespace or the substitution's closing double quote closes the heredoc and the substitution together.
 * ponytail: `${...}` quoting, subshell grouping and arithmetic holding a substitution or quote are not modelled; the last fails closed.
 * @param {string} command
 * @returns {{ segments: object[], spans: {start:number,end:number,kind:string}[], ticks: string[], comments: string[], incomplete: boolean, incompleteAt: number }}
 */
export function tokenizeShellCommand(command) {
  const n = command.length;
  const spans = [];
  const ticks = []; // terminated backtick substitutions the tokenizer actually reads (not inert backticks in quotes' literals or comments)
  const comments = []; // texts of real unquoted `#` comments
  let depth = 0;
  let i = 0;
  let incompleteAt = -1;
  const fail = (at) => { incompleteAt = incompleteAt < 0 ? at : Math.min(incompleteAt, at); i = n; };

  const readTicks = () => {
    const start = i;
    for (i++; i < n && command[i] !== "`"; i += command[i] === "\\" ? 2 : 1);
    if (i >= n) { fail(start); return command.slice(start); }
    i++;
    ticks.push(command.slice(start, i));
    return command.slice(start, i);
  };
  // `$((expr))` with a plain expression is arithmetic text (`1<<2` is a shift, not a heredoc). Anything that could hold a command or quote falls back to the `$(` reader.
  const readArith = () => {
    if (command[i + 2] !== "(") return null;
    let level = 2;
    for (let j = i + 3; j < n; j++) {
      if (command[j] === "(") level++;
      else if (command[j] === ")") {
        level--;
        if (level === 1 && command[j + 1] !== ")") return null; // bash (chk_arithsub): parens must stay balanced up to the final `))`; `$((a) > >(b))` is a substitution of subshells
        if (level === 0) {
          if (/\$\(|[`'"\\]/.test(command.slice(i + 3, j - 1))) return null;
          const text = command.slice(i, j + 1);
          i = j + 1;
          return text;
        }
      }
    }
    return null;
  };
  const readSub = (word) => {
    const start = i;
    const arith = readArith();
    if (arith !== null) return arith;
    if (depth >= 64) { fail(start); return command.slice(start); } // bounded recursion: past the cap the input is incomplete, so the gate denies
    i += 2;
    depth++;
    const { segments, closed } = parseSeq(true);
    depth--;
    if (!closed) fail(start);
    word.subs.push({ start, end: i, segments });
    return command.slice(start, i);
  };
  const readDouble = (word) => {
    const start = i;
    let value = "";
    word.double = true;
    for (i++; i < n;) {
      const c = command[i];
      if (c === '"') { i++; spans.push({ start, end: i, kind: "double" }); return value; }
      if (c === "\\") { const d = command[i + 1] ?? ""; value += /["\\$`]/.test(d) ? d : c + d; i += 2; }
      else if (c === "$" && command[i + 1] === "(") value += readSub(word);
      else if (c === "`") value += readTicks();
      else { value += c; i++; }
    }
    fail(start);
    return value;
  };

  function parseSeq(inSub) {
    const pending = []; // heredocs queued in THIS sequence: a newline inside a substitution must not consume its parent's heredoc
    const segments = [];
    let seg = { words: [], heredocs: [], start: i, end: i };
    let word = null;
    const newWord = () => ({ raw: "", value: "", start: i, end: i, single: false, double: false, ansi: false, subs: [] });
    const endWord = () => {
      if (!word) return;
      word.end = i;
      word.raw = command.slice(word.start, i);
      seg.words.push(word);
      word = null;
    };
    const endSeg = (sep) => {
      endWord();
      if (seg.words.length || seg.heredocs.length) { seg.end = i; if (sep) seg.sep = sep; segments.push(seg); }
      seg = { words: [], heredocs: [], start: i, end: i };
    };
    const operator = (op, len) => {
      endWord();
      word = { ...newWord(), value: op, op };
      i += len;
      endWord();
    };
    // An unquoted redirect operator (an output base `>`, `>>`, `&>`, `&>>`, `>&` or `>>&` with an optional `|` or zsh `!` clobber mark, or an input `<`, `<>`, `<&`, with leading fd digits) is one operator word that absorbs its target: the rest of the word or the next word.
    const redirect = () => {
      const bare = /^(?:(?:&>>?|>>?&?)[|!]?|<[>&]?)/.exec(command.slice(i, i + 4))[0];
      const fd = word && bare[0] !== "&" && !word.single && !word.double && !word.ansi && /^\d+$/.test(word.value) && command.slice(word.start, i) === word.value ? word : null;
      if (fd) word = null;
      else endWord();
      const start = fd ? fd.start : i;
      const op = (fd?.value ?? "") + bare;
      i += bare.length;
      while (command[i] === " " || command[i] === "\t" || (command[i] === "\\" && command[i + 1] === "\n")) i += command[i] === "\\" ? 2 : 1;
      if (/^[<>]\(/.test(command.slice(i, i + 2))) { word = null; } // a process substitution stays its own word
      else while (i < n && !/[ \t\n;&|()<>]/.test(command[i])) wordUnit();
      const target = word;
      word = null;
      seg.words.push({ ...newWord(), start, end: i, raw: command.slice(start, i), value: op + (target?.value ?? ""), op, target: target?.value ?? "", subs: target?.subs ?? [] });
    };
    const wordUnit = () => {
      word ??= newWord();
      const c = command[i];
      const next = command[i + 1];
      if (c === "\\") { if (next !== "\n") word.value += next ?? ""; i += 2; }
      else if (c === "'") {
        const end = command.indexOf("'", i + 1);
        word.single = true;
        if (end < 0) { word.value += command.slice(i + 1); fail(i); return; }
        word.value += command.slice(i + 1, end);
        spans.push({ start: i, end: end + 1, kind: "single" });
        i = end + 1;
      } else if (c === "$" && next === "'") {
        let j = i + 2;
        while (j < n && command[j] !== "'") j += command[j] === "\\" ? 2 : 1;
        word.ansi = true;
        if (j >= n) { word.value += command.slice(i + 2); fail(i); return; }
        word.value += decodeAnsiC(command.slice(i + 2, j));
        spans.push({ start: i + 1, end: j + 1, kind: "ansi" });
        i = j + 1;
      } else if (c === "$" && next === '"') i++; // locale quoting `$"..."`: bash drops the `$`
      else if (c === '"') word.value += readDouble(word);
      else if (c === "$" && next === "(") word.value += readSub(word);
      else if (c === "`") word.value += readTicks();
      else { word.value += c; i++; }
    };
    const readHeredocBodies = () => {
      for (const h of pending.splice(0)) {
        const bodyStart = i;
        let found = false;
        for (let lineStart = i; lineStart < n && !found;) {
          let eol = command.indexOf("\n", lineStart);
          if (eol < 0) eol = n;
          const line = command.slice(lineStart, eol);
          // A delimiter line at end of input needs no trailing newline (bash accepts it). Inside `$(...)`, `EOF)` closes the heredoc and the substitution together; outside one it is not a delimiter, so the heredoc stays incomplete.
          const text = h.stripTabs ? line.replace(/^\t+/, "") : line;
          const closesSub = inSub && text.startsWith(`${h.delimiter})`) && /^\s*"?\s*$/.test(text.slice(h.delimiter.length + 1)); // only whitespace or the substitution's closing quote may follow
          if (text === h.delimiter || closesSub) {
            h.bodyStart = bodyStart;
            h.bodyEnd = Math.max(bodyStart, lineStart - 1);
            h.body = command.slice(h.bodyStart, h.bodyEnd);
            h.closed = true;
            i = closesSub ? lineStart + line.length - text.length + h.delimiter.length : Math.min(eol + 1, n);
            found = true;
          }
          lineStart = eol + 1;
        }
        if (!found) { h.body = command.slice(bodyStart); fail(h.start); }
      }
    };

    while (i < n) {
      const c = command[i];
      const next = command[i + 1];
      if (inSub && c === ")") { endSeg(); if (pending.length) fail(pending[0].start); i++; return { segments, closed: true }; }
      if (c === " " || c === "\t") { endWord(); i++; }
      else if (c === "\n") { endSeg("\n"); i++; readHeredocBodies(); }
      else if (c === "#" && !word) { const at = i; while (i < n && command[i] !== "\n") i++; comments.push(command.slice(at, i)); }
      else if (c === "&" && next === "&") { endSeg("&&"); i += 2; }
      else if (c === "|" && next === "|") { endSeg("||"); i += 2; }
      else if (c === "|" && next === "&") { seg.pipedOut = true; endSeg("|&"); i += 2; }
      else if (c === ";" || c === "|" || (c === "&" && next !== ">")) { if (c === "|") seg.pipedOut = true; endSeg(c); i++; }
      else if (c === "<" && command.startsWith("<<<", i)) operator("<<<", 3);
      else if (c === "<" && next === "<") {
        const start = i;
        const stripTabs = command[i + 2] === "-";
        operator("<<", stripTabs ? 3 : 2);
        while (command[i] === " " || command[i] === "\t") i++;
        while (i < n && !/[ \t\n;&|()<>]/.test(command[i])) wordUnit();
        const delimiter = word;
        endWord();
        if (!delimiter) { fail(start); continue; }
        const heredoc = { delimiter: delimiter.value, quoted: delimiter.single || delimiter.double || delimiter.ansi || delimiter.raw.includes("\\"), stripTabs, body: "", start, segment: segments.length };
        seg.heredocs.push(heredoc);
        pending.push(heredoc);
      } else if (((c === "<" || c === ">") && next !== "(") || (c === "&" && next === ">")) redirect();
      else wordUnit();
    }
    endSeg();
    return { segments, closed: false };
  }

  const { segments } = parseSeq(false);
  return { segments, spans, ticks, comments, incomplete: incompleteAt >= 0, incompleteAt };
}

/** A loop keyword as a whole word that no hyphen touches (`git for-each-ref` is not a loop). */
const LOOP_KEYWORD_RE = /(?<![\w-])(?:while|until|for|repeat|select|foreach)(?![\w-])/i;

const SLEEP_LOOP_SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);

/**
 * Whether COMMAND holds a `while`/`until`/`for`/`repeat`/`select`/`foreach` loop whose body runs `sleep`, whatever the loop condition.
 * Reads tokenizer segments, so quoted literals and data heredoc bodies (`dataHeredocs`) never count; an executed heredoc body, `eval` and `sh|bash|zsh -c`
 * payloads are checked again as shell. An incomplete parse fails closed on raw text.
 * A `sh|bash|zsh|dash|ksh [flags] -c` payload is found after wrappers only, so `env -i`, `nice -n` and `xargs -I{}` do not hide it and `echo bash -c ...` is text.
 * A loop opened after `{` (function body) or inside `<(`/`>(` counts, and a `for((` head counts. A sleep behind `nohup`, `nice -n`, `stdbuf`, `exec` counts.
 * A command after an unquoted `)` (a case label, a zsh word list such as `for x (...)`, an arithmetic header such as `for ((...))`) is read as a body segment.
 * There an `eval` counts a loop or a sleep from its text, and after a word that is no `case` label no head runs a written script. ADR 4267 states the ceiling.
 * Heads are normalized first: `!`/`if`/`else`/`elif`, a glued `(`, wrappers (`timeout`, `env`, `sudo`, ...) and
 * path prefixes (`/bin/sleep`) are stripped; a `sleep` right after a loop keyword counts as a sleep head.
 * ponytail: the check is whole-command (a loop head anywhere plus a sleep head anywhere), so
 * `for f in a; do echo $f; done; sleep 1` is denied; split the call. A backtick substitution body is read as shell too.
 * @param {string} command @returns {boolean}
 */
export function commandIsSleepLoop(command) {
  const { segments, incomplete, ticks } = tokenizeShellCommand(command);
  if (incomplete) return LOOP_KEYWORD_RE.test(command) && /\bsleep\b/.test(command);
  const heads = [];
  const SKIP = /^(?:do|then|\{|command|builtin|!|else|elif|if|\()$/;
  // Index past SKIP words, assignments and leading redirections (`2>/dev/null`, `> f`) at or after k.
  const skipPrefix = (words, k) => {
    for (;;) {
      const w = words[k];
      if (w === undefined) return k;
      const r = redirectionSkip(w);
      if (r) k += r;
      else if (SKIP.test(w) || /^[A-Za-z_]\w*=/.test(w) || (w === "-p" && words[k - 1] === "command") || (w === "--" && (/^(?:command|builtin)$/.test(words[k - 1]) || (words[k - 1] === "-p" && words[k - 2] === "command")))) k++;
      else return k;
    }
  };
  // Index of the normalized head word at or after k, and the head itself.
  const headAt = (words, k) => {
    k = skipPrefix(words, k);
    if (k >= words.length) return { j: k, head: undefined };
    const w = [words[k].replace(/^(?:do|then|else)(?=\()/, "").replace(/^\(+/, ""), ...words.slice(k + 1)]; // `do(sleep`: the keyword glued to a subshell
    const rest = stripLeadingWrappers(w.join(" "));
    const all = w.join(" ");
    const blank = all.length - all.trimEnd().length;
    let j = 0;
    for (let i = w.length - 1, len = -1; i >= 0; i--) {
      len += w[i].length + 1;
      // stripLeadingWrappers trims, then never lengthens, so a suffix shorter than rest after the trailing blank cannot match
      if (len - blank >= rest.length && stripLeadingWrappers(w.slice(i).join(" ")) === rest) {
        j = i;
        break;
      }
    }
    const head = rest.split(/\s+/, 1)[0];
    // zsh `repeat <n> cmd` may keep the body in the same segment: mark the loop and read the word after the count as the head.
    // A line continuation leaves an empty word, so both reads skip empty words.
    if (head === "repeat") {
      const next = (i) => { while (words[i] === "") i++; return i; };
      const count = next(k + j + 1);
      const body = next(count + 1);
      if (count < words.length && (body < words.length || moreSegments)) {
        heads.push("while");
        return headAt(words, body);
      }
    }
    // `select`/`foreach` open a loop only with their header: a name, then `in`, `(`, the body or the end of a non-final segment.
    const header = LIST_LOOP_HEADERS.get(head)?.exec(words.slice(k + j + 1).filter(Boolean).join(" "));
    if (header && (header[1] === undefined || moreSegments)) heads.push("while");
    return { j: k + j, head };
  };
  let moreSegments = false;
  const LIST_LOOP_HEADERS = new Map([
    ["select", /^\w+(?: \(| (?:in|do|\{)(?!\w)|($))/], // group 1 marks the segment-end match
    ["foreach", /^\w+(?: \w+)*?(?: ?\(| (?:in|do|\{)(?!\w)|($))/], // zsh takes several names
  ]);
  const base = (w) => w.replace(/^[<>]?\(+/, "").replace(/^.*\//, "");
  const LOOP = /^(?:while|until|for)(?:$|\()/;
  const scanned = new Set(); // body reads repeat each other's payloads, so scan each payload once
  const quiet = new Set(); // `heads` indexes read after a `)` that is no `case` label: they run no written script
  // `body` marks the read of the text after an unquoted `)`. It starts no further body read.
  const flat = (segs, text, body = false) => {
    for (const seg of segs) {
      if (!body) moreSegments = seg !== segs.at(-1);
      const words = seg.words.map((w) => w.value);
      const { j, head } = headAt(words, 0);
      heads.push(LOOP.test(head ?? "") ? "while" : head);
      // The condition runs as a command: scan it like a body command (wrappers, `sh -c` and `eval` payloads).
      if (/^(?:while|until)$/.test(head ?? "") && j + 1 < words.length) flat([{ ...seg, words: seg.words.slice(j + 1) }], text, body);
      // A loop opened mid-segment: after a `{` (function body) or inside `<(` / `>(` (process substitution).
      words.forEach((w, i) => {
        if (body && i > 1) return; // the outer segment scans these words; a glued `)` tail can replace only word 0
        const open = i > 0 && (words[i - 1] === "{" || /^[\w.-]+\(\)\{$/.test(words[i - 1])) && !seg.words[i - 1].single && !seg.words[i - 1].double && !seg.words[i - 1].ansi; // a quoted `{` is text
        if ((open || /^[<>]\(/.test(w)) && LOOP.test(w.replace(/^[<>]?\(+/, ""))) heads.push("while");
        if (open) heads.push(headAt(words, i).head); // a sleep inside a function body
        if (/^[<>]\(/.test(w) && !seg.words[i].single && !seg.words[i].double) heads.push(headAt([w.replace(/^[<>]\(+/, ""), ...words.slice(i + 1)], 0).head); // `<(sleep 5)`: the executable head
      });
      // The text after an unquoted `)` is a body: a `case` arm label, a zsh word list `for x (...)` or an arithmetic header `for ((...))`.
      if (!body) words.forEach((w, i) => {
        const { raw } = seg.words[i];
        const label = /^\(?[^\s()$`]*\)$/.test(w) && /(?<!\\)\)$/.test(raw); // a `case` arm label
        if (!raw.replace(/\$'(?:[^'\\]|\\.)*'|'[^']*'|"(?:[^"\\]|\\.)*"|\\./gs, "").includes(")")) return;
        const tail = w.slice(w.lastIndexOf(")") + 1);
        const rest = seg.words.slice(i + 1);
        const [from, more] = [heads.length, moreSegments];
        flat([{ ...seg, words: tail ? [{ ...seg.words[i], value: tail }, ...rest] : rest }], text, true);
        moreSegments = more; // the body's payloads set it
        if (!label) for (let h = from; h < heads.length; h++) quiet.add(h);
      });
      const payloads = [];
      if (head === "eval") {
        const p = words.slice(j + 1 + +(words[j + 1] === "--")).join(" ");
        if (!body) payloads.push(p);
        else { // body payloads are suffixes of each other: only test the text, so the cost stays low
          const bare = p.replace(/\\\n|['"\\]/g, "");
          if (LOOP_KEYWORD_RE.test(bare)) heads.push("while");
          if (/\bsleep\b/.test(bare)) heads.push("sleep");
        }
      }
      // A shell in command position (found by headAt through stripLeadingWrappers, so `echo bash -c '...'` stays text):
      // every argument, heredoc body, here-string and pipe producer feeding it is payload.
      if (SLEEP_LOOP_SHELLS.has(base(head ?? ""))) {
        for (const w of words.slice(j + 1)) payloads.push(w);
        for (const h of seg.heredocs) payloads.push(h.body);
        for (let cur = seg; cur; ) {
          const prev = segs[segs.indexOf(cur) - 1];
          if (!prev || !/(?:^|[^|])\|(?!\|)|\|&/.test(text?.slice(cur.start, cur.words[0].start) ?? "")) break;
          for (const w of prev.words) payloads.push(w.value);
          for (const h of prev.heredocs) payloads.push(h.body);
          cur = prev;
        }
      }
      // The payload's own heads join the outer list, so `while true; do sh -c 'sleep 5'; done` counts.
      for (const p of payloads) {
        if (scanned.has(p)) continue;
        scanned.add(p);
        const t = tokenizeShellCommand(p);
        if (!t.incomplete) {
          flat(t.segments, p);
          flatTicks(t.ticks);
        } else if (commandIsSleepLoop(p)) heads.push("while", "sleep");
      }
      if (!body) for (const w of seg.words) for (const s of w.subs) flat(s.segments, text);
    }
  };
  // The tokenizer keeps a backtick substitution as text: read its body, with one level of `\` escapes removed, as shell.
  const flatTicks = (list) => {
    for (const tick of list) {
      const raw = tick.slice(1, -1);
      // Inside double quotes the shell also removes the `\` of `\"`, unquoted it does not: read both ways.
      for (const body of new Set([raw.replace(/\\([`$\\])/g, "$1"), raw.replace(/\\([`$\\"])/g, "$1")])) {
        const t = tokenizeShellCommand(body);
        if (!t.incomplete) {
          flat(t.segments, body);
          flatTicks(t.ticks);
        }
        if (commandIsSleepLoop(body)) heads.push("while", "sleep"); // also covers an executed heredoc in the body
      }
    }
  };
  flat(segments, command);
  flatTicks(ticks);
  // An executed heredoc body (anything `dataHeredocs` does not find to be data: a grouped or piped `cat`, an unquoted `$(...)`, a written script) runs as shell text, so its loop counts. A bash 5.3 `${ cmd; }` funsub is read as `$(`: its `}` leaves the parse incomplete, which fails closed on raw text.
  const dataBodies = new Set(dataHeredocs(segments));
  // In a multi-segment command `dataHeredocs` finds no data, so a closed cat/tee heredoc (not piped onward, no process-substitution word, quoted or substitution-free) is data on its own unless a segment heads a shell, `source`, `.` or `eval` that could run what it wrote, or heads the very path a cat/tee heredoc segment wrote (run by path).
  // A segment head that names the file a cat/tee heredoc segment writes (`/tmp/x.sh`, `./x.sh`) runs that script too.
  const unDot = (p) => p.replace(/^.*\//, ""); // heads lose their path prefix, so compare basenames (shortcut: two scripts of one name in different dirs)
  const writtenFiles = segments.filter((seg) => seg.heredocs.length && /^(?:\/bin\/|\/usr\/bin\/)?(?:cat|tee)$/.test(rawHead(seg))).flatMap((seg) => writeTargets(seg).map(unDot));
  const runnerHeads = heads.some((h, i) => !quiet.has(i) && (SLEEP_LOOP_SHELLS.has(base(h ?? "")) || /^(?:source|\.|eval)$/.test(h ?? "") || writtenFiles.includes(unDot(h ?? ""))));
  const segmentData = (seg, h) => !runnerHeads && !seg.pipedOut && /^(?:\/bin\/|\/usr\/bin\/)?(?:cat|tee)$/.test(rawHead(seg)) && !seg.words.some((w) => ENV_ASSIGNMENT_WORD_RE.test(w.raw) || /[<>]\(/.test(w.raw) || /[<>]\(/.test(w.value))
    && h.closed && (h.quoted || !/\$\(|`|\$\{[\s|]/.test(h.body.replace(/\\\n/g, "")));
  // Only top-level segments get the per-segment data rule: a `cat` heredoc inside a substitution may write a hook that runs later.
  const executedBodies = (segs, top = true) => segs.flatMap((seg) => [...seg.heredocs.filter((h) => !dataBodies.has(h) && !(top && segmentData(seg, h))).map((h) => h.body.replace(/\$\{[\s|]/g, "$( ")), ...seg.words.flatMap((w) => w.subs.flatMap((s) => executedBodies(s.segments, false)))]);
  if (executedBodies(segments).some((body) => commandIsSleepLoop(body))) heads.push("while", "sleep");
  return heads.some((h) => LOOP.test(h ?? "")) && heads.includes("sleep");
}

/** The heads a bounded sleep loop may run; none of them can reach GitHub, so a GitHub poll stays denied. */
const BOUNDED_LOOP_HEADS = new Set(["for", "break", "sleep", "test", "[", "grep", "pgrep", "jq", "echo"]);

/**
 * Whether COMMAND holds exactly one `for <letter> in {a..b}` loop whose sleep time is at most 170 seconds: rounds times the sum of all
 * integer `sleep` arguments. Refused: an incomplete parse, any character outside tab, newline and printable ASCII, any `$`, parenthesis,
 * backtick or backslash-newline, a `{` other than the one of the brace range, a heredoc, an assignment, a bare `&`, a redirection other than
 * `>/dev/null`, `2>/dev/null` and `2>&1`, a redirection without a command word (`done` with a redirection included), an unlisted head, a `test`
 * or `[` argument `-v`, `-t`, `=~`, `-regex-match` or `-pcre-match` or with `*`, `?`, `[`, `^`, `#` or a non-leading `~`, a `grep` argument that
 * starts with `-` and is not `-` plus letters and digits, a `break` or `sleep` argument that is no positive integer, and a brace endpoint over 9 digits.
 * The bound covers sleep time only; a body command that blocks is not bounded. Residual: a glob in a `grep` argument can expand to a file name
 * that starts with `-` and holds a long option, such as `--filter=...` or `-q-filter=...`, which matters only where `grep` is ugrep without the
 * harness wrapper.
 * @param {string} command @returns {boolean}
 */
export function commandIsBoundedSleepLoop(command) {
  const { segments, incomplete } = tokenizeShellCommand(command);
  // `$`, a second `{` and backslash-newline can make the shell run or assign what the tokenizer does not see.
  // The shell and the tokenizer can split words differently on a character outside tab, newline and printable ASCII.
  if (incomplete || /[^\t\n -~]|[()`$]|\\\n/.test(command) || command.split("{").length !== 2) return false;
  let loops = 0;
  let rounds = 0;
  let slept = 0;
  for (const seg of segments) {
    if (seg.sep === "&") return false;
    if (seg.words.some((w) => ENV_ASSIGNMENT_WORD_RE.test(w.value)|| (w.op !== undefined && !/^(?:2?>\/dev\/null|2>&1)$/.test(w.value)))) return false;
    let words = seg.words.filter((w) => w.op === undefined);
    if (words[0]?.raw === "do") words = words.slice(1);
    else if (words.length === 1 && words[0].raw === "done") words = [];
    // zsh runs $NULLCMD for a redirection without a command word.
    if (!words.length) {
      if (seg.words.some((w) => w.op !== undefined)) return false;
      continue;
    }
    const [head, ...args] = words.map((w) => w.value);
    if (!BOUNDED_LOOP_HEADS.has(head)) return false;
    // A glob (zsh extendedglob included) can expand to `-t` or `-v`; zsh assigns MATCH for a regex match (`=~` has a non-leading `~`).
    if ((head === "test" || head === "[") && args.some((a) => /[*?[^#]|.~|^-(?:regex|pcre)-match$/.test(a))) return false;
    // `grep` may be ugrep, whose long options run commands.
    if (head === "grep" && args.some((a) => a.startsWith("-") && !/^-[A-Za-z0-9]+$/.test(a))) return false;
    // `test -v`/`-t` and `break` evaluate an argument as arithmetic, which assigns.
    if ((head === "test" || head === "[") && args.some((a) => a === "-v" || a === "-t")) return false;
    if (head === "break" && args.some((a) => !/^[1-9]\d*$/.test(a))) return false;
    if (head === "sleep") {
      if (args.length !== 1 || !/^[1-9]\d*$/.test(args[0])) return false;
      slept += Number(args[0]);
    } else if (head === "for") {
      const range = /^\{(-?\d{1,9})\.\.(-?\d{1,9})\}$/.exec(words[3]?.raw);
      if (++loops > 1 || words.length !== 4 || !/^[a-z]$/.test(args[0]) || words[2].raw !== "in" || !range) return false;
      rounds = Math.abs(Number(range[2]) - Number(range[1])) + 1;
    }
  }
  return loops === 1 && rounds * slept <= 170;
}

/**
 * The probe commands of every `loop wait-until` call in COMMAND (`cli/index.mjs loop wait-until` and `scripts/loop/wait-until.mjs` spellings): the words after the literal `--`, joined as shell text.
 * `loop wait-until` runs that argv itself, so no segment head names it; the Bash gate classifies each probe as its own command (the way a wrapper head such as `xargs` is unwrapped).
 * An incomplete parse fails closed on the raw text after the first ` -- `.
 * @param {string} command @returns {string[]}
 */
export function waitUntilProbeCommands(command) {
  const { segments, incomplete } = tokenizeShellCommand(command);
  if (incomplete) {
    const raw = /wait-until(?:\.mjs)?\b[^\n]*?\s--\s+([^\n]+)/.exec(command)?.[1];
    return raw ? [raw] : [];
  }
  const probes = [];
  const walk = (segs) => {
    for (const seg of segs) {
      const words = seg.words;
      const at = words.findIndex((w, i) => /(?:^|\/)wait-until\.mjs$/.test(w.value) || (w.value === "wait-until" && words[i - 1]?.value === "loop"));
      const sep = at < 0 ? -1 : words.findIndex((w, i) => i > at && w.value === "--");
      if (sep >= 0 && sep + 1 < words.length) probes.push(words.slice(sep + 1).map((w) => w.raw).join(" "));
      for (const w of words) for (const s of w.subs) walk(s.segments);
    }
  };
  walk(segments);
  return probes;
}

/**
 * Whether COMMAND contains a bare `&` backgrounding control operator — not `&&` (logical AND) and
 * not a redirection (`2>&1`, `>&2`, `&>file`, `&>>file`). A coarse whole-string check (no shell
 * parse): redirection forms are stripped first, then any surviving lone `&` (not immediately
 * preceded or followed by another `&`) counts.
 * @param {string} command @returns {boolean}
 */
function commandHasBareBackgroundOperator(command) {
  const withoutRedir = command
    .replace(/\d*>&\d*-?/g, " ") // 2>&1, 1>&2, >&2, >&-
    .replace(/&>>?/g, " "); // &>file, &>>file
  return /(?<!&)&(?!&)/.test(withoutRedir);
}

/**
 * The wait/probe helper FAMILY: the Copilot/CI wait tools that MUST run as a bounded FOREGROUND
 * probe — the `.mjs` helpers (`probe-copilot-review`, `wait-pr-checks`, `detect-copilot-loop-state`,
 * `run-watch-cycle`, `probe-ci-status` — the sanctioned `ci-status`/`watch-ci` CI-status wait,
 * skills/dev-loop/SKILL.md's "PR checks/status" entry), `gh run watch`, and the
 * `dev-loops`/`dev-loops-run` `watch-cycle`/`watch-ci`/`watch-initial`/`gate probe-copilot` CLI
 * verbs. A coarse ANYWHERE-in-the-string substring/family match (deliberately NOT exec-position
 * anchored) — see `commandContainsDetachedWaitTool`'s JSDoc for the fail-closed rationale.
 */
const WAIT_PROBE_FAMILY_RE = new RegExp(
  [
    "probe-copilot-review\\.mjs",
    "wait-pr-checks\\.mjs",
    "detect-copilot-loop-state\\.mjs",
    "run-watch-cycle\\.mjs",
    "probe-ci-status\\.mjs",
    "gh\\s+run\\s+watch",
    "watch-cycle",
    "watch-ci",
    "watch-initial",
    "probe-copilot",
    "wait-for-units",
    "wait-for-gate-units\\.mjs",
  ].join("|"),
  "i",
);

/**
 * COPILOT-FOLLOWUP-WAIT-TOOLS: a banned detached/polling wait. This is a UNION of three
 * independent deny conditions — NOT one big AND (an AND-condition here would inadvertently
 * narrow the unconditional detach-wrapper ban below to "detach AND family reference", wrongly
 * allowing a family-less `nohup node build.mjs &`):
 *
 *   (1) `nohup`/`disown`/`tmux new-session`/`screen -dm` anywhere in a command segment — denied
 *       UNCONDITIONALLY, with NO wait/probe-family requirement.
 *   (2) Any loop that sleeps (`commandIsSleepLoop`), whatever its condition, except a bounded `for` loop
 *       (`commandIsBoundedSleepLoop`). A data heredoc body never counts.
 *   (3) OPTION-C, prevention-only scope: a bare `&` background (`commandHasBareBackgroundOperator`,
 *       including a `timeout …`/`env …`/`sh -c` wrapper of it) that ALSO references the wait/probe
 *       FAMILY anywhere in the command string (`WAIT_PROBE_FAMILY_RE`) — a coarse substring/family
 *       match, deliberately NOT exec-position anchored.
 *
 * Because (3)'s family match is coarse (anywhere in the string, not the executed token), NO wrapper
 * can hide the reference from it: `timeout N … &`, `env … &`, `sh -c '… &'`, or a node loader flag
 * (`node -r ./loader.mjs …/probe-copilot-review.mjs &`, `--require`/`--loader`/`--import`) all still
 * carry the family token in the backgrounded command text, so all are denied. This trades precision
 * for guaranteed coverage: a background command that merely MENTIONS a family name as an unrelated
 * argument (`echo "see probe-copilot-review.mjs" &`) is also denied — a benign false positive,
 * sanctioned by the issue's non-goals (this is a prevention gate, not an exec-position parser; a
 * denied benign command simply falls back to the sanctioned foreground path). The precise
 * exec-position parser this replaced (and the SubagentStop background-shell reaper it fed) is
 * deferred to a follow-up safety-net effort.
 *
 * Actor-independent at the decideBashGate call site: the coordinator/main agent — not only a
 * subagent — is the actor that leaves these orphaned under Claude Code (no async wake to join a
 * backgrounded wait), so the gate catches its backgrounding too.
 * @param {string} command @returns {boolean}
 */
export function commandContainsDetachedWaitTool(command) {
  const whole = command.trim();
  // Operators are read on the view with data heredoc bodies and inert quoted text blanked (`stripQuotedLiterals`, precise); the family name is matched on the raw text, so a quoted script path still counts.
  const view = stripQuotedLiterals(whole, true, true);

  // (1) Unconditional detach-wrapper ban — no wait/probe-family requirement.
  const hasDetachWrapper = shellSegments(view).some((segment) => {
    // `nohup`/`disown` only detach when they head a command. The segments are already split at every
    // shell operator, so a bare mention (`cat nohup.out`, a quoted search pattern) is not a detach.
    if (/^(?:nohup|disown)\b/.test(segment)) return true;
    if (/^tmux\s+new-session\b/i.test(segment)) return true;
    if (/^screen\s+-dm/i.test(segment)) return true;
    return false;
  });
  if (hasDetachWrapper) {
    return true;
  }

  // (2) Sleep-loop ban: any loop that sleeps, except a bounded `for` loop.
  if (commandIsSleepLoop(whole) && !commandIsBoundedSleepLoop(whole)) {
    return true;
  }

  // (3) OPTION-C: bare-`&` background AND a wait/probe family reference.
  if (!commandHasBareBackgroundOperator(view)) {
    return false;
  }
  return WAIT_PROBE_FAMILY_RE.test(whole);
}

/**
 * A `timeout [options] <duration>` shell wrapper in front of a sanctioned dev-loops command
 * (`dev-loops`, `dev-loops-run`, or a dev-loops `scripts/<family>/…` entrypoint). The wrapped head no longer starts
 * with `dev-loops-run`, so operator allow rules such as `Bash(dev-loops-run scripts/github/*)` stop
 * matching. Sanctioned wait tools bound themselves with `--timeout <seconds>` instead (issue 2755).
 * @param {string} command @returns {boolean}
 */
const TIMEOUT_DURATION = "(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?[smhd]?";
const TIMEOUT_WRAPPER_RE = new RegExp(
  `^${ENV_ASSIGNMENT_RUN}(?:(?:env|command|sudo|nice)\\s+(?:(?:-\\S+|[A-Za-z_]\\w*=\\S*)\\s+)*)*` +
    `(?:\\S*/)?g?timeout\\s+(?:-{1,2}[\\w-]+(?:=\\S+|\\s+(?:${TIMEOUT_DURATION}|[A-Za-z]+))?\\s+)*${TIMEOUT_DURATION}\\s+` +
    "(?:(?:node|bun)\\s+(?:-\\S+\\s+)*)?['\"]?(\\S+)",
);
const SANCTIONED_HEAD_RE = /^(?:\S*\/)?dev-loops(?:-run)?['"]?$/;
// The wrapped head is checked on one captured token, not in the big regex, so `\S*` stretches cannot backtrack.
// Only the dev-loops script families count; a consumer's own script does not.
const SANCTIONED_SCRIPT_RE = /(?:^|[/'"])scripts\/(?:github|loop|lib|docs|claude|projects)\/\S*\.mjs/;
function isSanctionedHead(token) {
  return SANCTIONED_HEAD_RE.test(token) || token.includes("cli/index.mjs") || SANCTIONED_SCRIPT_RE.test(token);
}
export function commandContainsTimeoutWrappedSanctionedTool(command) {
  return shellSegments(command).some((segment) => {
    const head = TIMEOUT_WRAPPER_RE.exec(segment)?.[1];
    return head !== undefined && isSanctionedHead(head);
  });
}

// A bare wrapper flag (`-n`, `--user`) takes the next word as its argument, unless that word is itself the command.
const WRAPPER_FLAG_TARGETS = new Set([...WRAPPER_BINARIES, ...SLEEP_LOOP_SHELLS, "timeout", "gtimeout", "sleep"]);
// The decision-recorder scan also keeps a launcher word after a bare wrapper flag (`sudo -n node ...`). The shared set leaves it out so `sudo -u node node -e` still shifts the user name.
const LAUNCHER_FLAG_TARGETS = new Set([...WRAPPER_FLAG_TARGETS, "node", "bun", "dev-loops-run", "dev-loops"]);

/**
 * Strip prefixes that hide the real command head, fail-closed (over-report is
 * fine, under-report is the bug):
 *   - leading `NAME=value ` env-assignment tokens (any number)
 *   - leading wrapper binaries (`sudo`, `env`, `xargs`, ...) — recurse on the rest
 *   - a path-prefixed binary (`./x/gh`, `/usr/bin/python3`) → reduce head to its basename
 * Returns the segment with a bare, classifiable command head.
 */
export function stripLeadingWrappers(segment, flagTargets = WRAPPER_FLAG_TARGETS) {
  let s = segment.trim();
  // (a) strip leading env-assignment tokens: NAME=value. The value may be
  //   unquoted (`X=1`) or a single/double-quoted string that itself contains
  //   spaces (`X="a b"`); match the quoted form first so the space inside the
  //   quotes is not mistaken for the token separator (would under-report).
  const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+(?=\S)/;
  while (ENV_ASSIGN.test(s)) {
    s = s.replace(ENV_ASSIGN, "");
  }
  // (c) reduce a path-prefixed head to its basename so `.../gh` → `gh`
  s = s.replace(/^(\S*\/)([^/\s]+)/, "$2");
  // (d) strip `timeout [options] <duration>` (e.g. `timeout -k 5 60 gh ...`), then re-normalize
  const DURATION = String.raw`(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?[smhd]?`;
  const TIMEOUT_PREFIX = new RegExp(String.raw`^g?timeout\s+(?:-{1,2}[\w-]+(?:=\S+|\s+(?:${DURATION}|[A-Z]+))?\s+)*${DURATION}\s+(?=\S)`, "i");
  if (TIMEOUT_PREFIX.test(s)) return stripLeadingWrappers(s.replace(TIMEOUT_PREFIX, ""), flagTargets);
  // (b) strip a leading wrapper binary, then re-normalize the remainder
  const head = s.split(/\s+/, 1)[0];
  if (WRAPPER_BINARIES.has(head)) {
    const words = s.slice(head.length).trim().split(/\s+/).filter(Boolean);
    while (/^-/.test(words[0] ?? "")) {
      const bare = /^(?:-[A-Za-z]|--[\w-]+)$/.test(words[0]);
      words.shift();
      if (bare && words.length > 1 && !flagTargets.has(words[0].replace(/^.*\//, ""))) words.shift();
    }
    if (words.length > 0) return stripLeadingWrappers(words.join(" "), flagTargets);
  }
  return s;
}

/** Build a `node`/`python`/`python3` command-head matcher (env/wrapper/path prefix tolerated). */
function interpreterRegex(bin) {
  return new RegExp(`^${SHELL_EXEC_PREFIX}${bin}(?:\\s|$)`, "i");
}

// Bare `-` stdin script, or a heredoc token (`<<EOF`, `-<<EOF`, or one attached to a flag: `-I<<EOF`).
const isStdinScriptToken = (t) => /^-[)`"]*$/.test(t) || t.startsWith("<<") || (t.startsWith("-") && t.includes("<<")) || (REDIRECTION_RE.test(t) && t.includes("<<"));
// A redirection token (`2>&1`, `2>/dev/null`, `>out`, `&>x`) between flags and the heredoc is not the script path. Returns how many tokens to skip: 0 (not a redirection), 1, or 2 (operator alone, its target is the next token).
const REDIRECTION_RE = /^(?:\d*(?:>>?|<|>&)|&>>?)/;
const REDIRECTION_OPERATOR_ONLY_RE = /^(?:\d*(?:>>?|<|>&)|&>>?)$/;
const redirectionSkip = (t) => (!t.includes("<<") && REDIRECTION_RE.test(t) ? (REDIRECTION_OPERATOR_ONLY_RE.test(t) ? 2 : 1) : 0);
const QUOTE_AWARE_TOKEN_RE = /(?:\\.|\$'(?:\\.|[^'\\])*'|[^\s'"\\]|'[^']*'|"(?:\\.|[^"\\])*")+/g; // `\\.` first: an escaped character never opens or closes a quoted span
// The shell removes quotes and backslash escapes before the interpreter sees an argument, so `'-e'`, `"--eval"` and `\-e` are the flags `-e`/`--eval`. Normalize each token the same way before any flag or stdin check.
const unshellToken = (t) => t.replace(/\\(.)|\$'((?:\\.|[^'\\])*)'|'([^']*)'|"((?:\\.|[^"\\])*)"/g, (_m, a, d, b, c) => a ?? d?.replace(/\\(.)/g, "$1") ?? b ?? c.replace(/\\(.)/g, "$1")); // `$'...'` is ANSI-C quoting: one word, backslash escapes unescaped
const unshellTokens = (code) => (code.match(QUOTE_AWARE_TOKEN_RE) ?? []).map(unshellToken);
const SCRIPT_EXT_RE = /\.(?:[cm]?js|[cm]?ts)$/;
// Closed allow-list of known boolean node flags: the token after one is the script, not a value. Any unlisted `--flag` is treated as value-taking (the refusing direction), so a new value-taking flag can never slip through as boolean.
const NODE_BOOLEAN_FLAGS = new Set(["--no-warnings", "--no-deprecation", "--trace-warnings", "--trace-deprecation", "--trace-uncaught", "--enable-source-maps", "--experimental-vm-modules", "--experimental-strip-types", "--experimental-transform-types", "--experimental-detect-module", "--experimental-require-module", "--experimental-websocket", "--experimental-sqlite", "--experimental-permission", "--permission", "--watch", "--expose-gc", "--abort-on-uncaught-exception", "--pending-deprecation", "--throw-deprecation", "--no-experimental-fetch"]);

/**
 * Blank literal shell text with same-length spaces so offsets in `out` index the input: comments,
 * backslash-escaped characters and single-quoted/ANSI-C (`$'...'`, where a backslash escapes the
 * next character) spans. `quoted[i]` is true when char i sits in a quote or comment outside any `$(...)` (a literal context); `open` is
 * true when a single quote is left unclosed.
 * @param {string} text @returns {{ out: string, quoted: boolean[], open: boolean }}
 */
function scanShellText(text) {
  const out = [];
  const quoted = [];
  let quote = "";
  let subDepth = 0; // open `$(` count inside the current double quotes: a live command context
  const emit = (ch, q) => { out.push(ch); quoted.push(q); };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote === "'" || quote === "$'") {
      if (c === "\\" && quote === "$'") { emit(" ", true); if (i + 1 < text.length) emit(" ", true); i++; }
      else if (c === "'") { quote = ""; emit("'", true); }
      else emit(" ", true);
    } else if (c === "#" && quote === "" && (i === 0 || /[\s;&|(]/.test(text[i - 1]))) { // an unquoted `#` at word start is a comment up to the end of the line
      for (; i < text.length && text[i] !== "\n"; i++) emit(" ", true);
      i--;
    } else if (c === "\\") { emit(" ", true); if (i + 1 < text.length) emit(" ", true); i++; }
    else if (c === "'" && quote === "") { quote = out[out.length - 1] === "$" ? "$'" : "'"; emit("'", true); }
    else {
      if (c === '"') { quote = quote === '"' ? "" : '"'; subDepth = 0; }
      else if (quote === '"') subDepth += c === "(" && text[i - 1] === "$" ? 1 : c === ")" && subDepth > 0 ? -1 : 0;
      emit(c, c === '"' || (quote === '"' && subDepth === 0));
    }
  }
  return { out: out.join(""), quoted, open: quote === "'" || quote === "$'" };
}

/**
 * OPS-NO-INLINE-INTERPRETER: an inline interpreter — `node -e`/`--eval`/`-p`, `python3 -c`, or a
 * heredoc fed to node/python (`node - <<EOF`, `python3 - <<EOF`). Sanctioned output parsing uses
 * `--jq`/`--silent`, never an inline interpreter. Actor-independent (bars both coordinator and
 * agent flows). A script-path head (running a `.mjs` file, `python3 script.py`) does not match by itself, but a non-data heredoc body it reads is scanned.
 * Malformed input (`tokenizeShellCommand(...).incomplete`) fails closed. Data heredoc
 * bodies (`dataHeredocs`) are blanked before the scan, and quoted text is inert only in a segment that passes `inertQuoteSegment`.
 * @param {string} command @returns {boolean}
 */
export function commandContainsInlineInterpreter(command) {
  // Checked on the whole command only: the recursive substitution slices below are cut mid-construct on purpose.
  const tok = tokenizeShellCommand(command);
  return tok.incomplete || scanInlineInterpreter(blankDataHeredocs(command, tok));
}

/** Sentence (with a leading space) for the deny reason when the cause is malformed input, else "": it names the class so the agent can fix the quoting. */
export function inlineInterpreterDenyDetail(command) {
  return tokenizeShellCommand(command).incomplete
    ? " The command has an unterminated quote, $( or backtick substitution, heredoc, or substitution nesting that is too deep (incomplete tokenization), so the gate cannot tell data from code. Close the construct or write the file with the editor tool."
    : "";
}

/** Whether segment X is an `rg` command with an option that runs a program: `--pre[=]`, `--pre-glob[=]`, `--search-zip`, or `-z` (alone or in a short cluster of letters or digits such as `-nz` or `-0z`). */
function rgRunsProgram(x) {
  const words = x.words.filter((w) => !w.op).map((w) => w.value);
  return words[0] === "rg" && words.some((w) => /^--pre(?:-glob)?(?:=|$)|^--search-zip$|^-[A-Za-z0-9]*z/.test(w));
}

/**
 * Whether the quoted words of segment S are inert text. A quoted word is inert only behind a text head or a repo script runner; any other head keeps its quoted words visible (origin/main's raw split), so `git bisect run 'x; node -e y'` is still seen.
 * The head must be the bare name (no path, no env prefix) and the command must define no function, since either can rebind the name to a program that runs its quoted words.
 * One structural rule: the command must be a single top-level segment (no `;`, `&&`, `||`, `|`, newline), so no earlier segment can rebind PATH, define a function, or source a file, and no later segment can run what this one writes. The first word is the head, so an assignment word (`PATH=x grep …`) is never a text head.
 * One exception: a pure pipeline, where every separator is `|` and every stage is a `grep`, `rg`, `cat`, `head`, `tail` or `wc` that passes the same per-stage checks and is not an `rg` stage that runs a program (`rgRunsProgram`), so no stage runs its arguments.
 */
function inertQuoteSegment(tok, s) {
  const stageOk = (x) => writeTargets(x).length === 0 && !x.words.some((w) => /\$\(|`|[<>]\(|\$\{[\s|]/.test(w.raw.replaceAll("\\\n", "")));
  const headOf = (x) => x.words.filter((w) => !w.op).map((w) => w.value);
  const [h = "", arg = ""] = headOf(s);
  if (tok.segments.length > 1) {
    const last = tok.segments.length - 1;
    return tok.segments.every((x, j) => Boolean(x.pipedOut) === (j < last) && stageOk(x) && /^(?:grep|rg|cat|head|tail|wc)$/.test(headOf(x)[0] ?? "") && !rgRunsProgram(x));
  }
  return !s.pipedOut && stageOk(s) && !rgRunsProgram(s) && !h.includes("/") && (/^(?:echo|printf|cat|tee|grep|rg|head|tail|wc|sort|test|dev-loops-run)$/.test(h) || (/^(?:node|bun)$/.test(h) && arg.startsWith("scripts/")));
}

/**
 * Command segments and nested texts for the interpreter scan. A complete tokenization yields one text per unquoted-separator segment plus
 * the executable nested texts (payload words after `-c`/`--command`/`eval` or a `<<<` here-string, and every heredoc body, which is blank
 * when `blankDataHeredocs` removed it). Incomplete input (mid-construct slices) falls back to the line/operator split.
 */
function interpreterScanParts(command) {
  const tok = tokenizeShellCommand(command);
  if (tok.incomplete) return { segments: rawShellSegments(command), nested: [] };
  const segments = tok.segments.filter((s) => s.words.length).flatMap((s) => { const text = command.slice(s.words[0].start, s.words.at(-1).end); return inertQuoteSegment(tok, s) ? [text] : rawShellSegments(text); });
  const nested = [];
  const bodies = (segs) => segs.forEach((seg) => { seg.heredocs.forEach((h) => nested.push(h.body)); seg.words.forEach((w) => w.subs.forEach((sub) => bodies(sub.segments))); }); // the substitution slices cut quoted-delimiter bodies out, so read every heredoc body from the token tree
  bodies(tok.segments);
  for (const seg of tok.segments) seg.words.forEach((w, k) => { if (isPayloadWord(seg.words, k) || (!w.op && k > 0 && !w.value.startsWith("-") && rgRunsProgram(seg))) nested.push(w.value); }); // an `rg` that runs a program may run its operand words: scan each as a command text
  return { segments, nested };
}

/**
 * The token-level interpreter scan (no incomplete-input check; `commandContainsInlineInterpreter` adds that and the data-heredoc blanking).
 * Shared with the retro-tooling transcript check, which calls it per transcript segment.
 * @param {string} command @returns {boolean}
 */
export function scanInlineInterpreter(command) {
  // Token-level, not a shell parser: text after each `$(` and inside backtick pairs is checked as a command too.
  // Literal text is blanked for this scan only (the per-segment check below keeps the raw text): quoted-delimiter heredoc bodies in this regex pass (the nested pass in `interpreterScanParts` rescans every body `dataHeredocs` does not classify as data), single-quoted spans outside double quotes, and backslash-escaped characters.
  // ponytail: ceiling: nested quote context inside `$(...)`, process substitution `<(...)` and subshell `(...)` are not covered; stripLeadingWrappers skips a bare wrapper flag plus its argument by heuristic, so a flag whose argument is not the next word (`env -i grep sleep`, `sudo -E echo sleep` inside a loop) is denied (fails closed, known ceiling).
  // An unquoted-delimiter heredoc body keeps `$(` live but its quotes and `#` are literal: blank them so apostrophes never pair.
  // The delimiter is any unquoted shell word. A heredoc operator these regexes do not consume (a second heredoc on one line, an unusual delimiter) fails closed below.
  // A heredoc operator counts as consumed only when it is unquoted and outside a comment (`echo "<<'EOF'"` and `# <<'EOF'` are literal text): any other `<<` fails closed below.
  // Quote state is scanned over the text already emitted (earlier heredoc bodies removed), so a quote character inside an earlier body never desynchronizes a later operator.
  const replaceUnquoted = (text, re, onMatch) => {
    let out = "";
    let last = 0;
    for (const m of text.matchAll(re)) {
      out += text.slice(last, m.index);
      out += scanShellText(`${out}<`).quoted[out.length] ? m[0] : (consumed++, onMatch(m));
      last = m.index + m[0].length;
    }
    return out + text.slice(last);
  };
  let consumed = 0;
  // One left-to-right pass handles both forms, so a quote character in an earlier unquoted-delimiter body never desynchronizes the quote state of a later operator.
  // Bash closes `<<` on an unindented delimiter line; `<<-` strips leading tabs only. Each form has its own alternatives (groups 1-6 for `<<-`, 7-12 for `<<`; quoted head/quote/delimiter, then unquoted head/delimiter/body).
  const heredocForm = (g, op, ind) => `((?<!<)<<${op}\\s*(['"])([^\\s'"<>|;&()\\\\]+)\\${g + 2}[^\\n]*\\n)(?:[\\s\\S]*?\\n)??${ind}\\${g + 3}(?=\\)|\\n|$)|((?<!<)<<${op}\\s*([^\\s'"<>|;&()\\\\]+)[^\\n]*\\n)([\\s\\S]*?)(?=(?:(?<=\\n)|\\n)${ind}\\${g + 5}(?:\\)|\\n|$))`;
  const blank = (s) => s.replace(/\\\n/g, "").replace(/['"#]/g, " "); // an unquoted heredoc joins backslash-newline lines, so `$\` + newline + `(` is a live `$(`
  const noHeredoc = replaceUnquoted(command, new RegExp(`${heredocForm(0, "-", "\\t*")}|${heredocForm(6, "(?!-)", "")}`, "g"), (m) => m[1] ?? (m[4] === undefined ? m[7] ?? m[10] + blank(m[12]) : m[4] + blank(m[6]))); // quoted: body optional, an empty body closes on the first terminator line
  // An operator with no later newline has no body to hide, so a single-line mention (quoted text, arithmetic) keeps the blanked scan. ponytail: a multi-line command that quotes `<<` still fails closed.
  const heredocOperators = (noHeredoc.match(/(?<!<)<<(?!<)(?=[^\n]*\n)/g) ?? []).length;
  // `unquoted` has the same length as `base`, so offsets found in it slice `base` (the text with quotes intact).
  let base = noHeredoc;
  const scanned = scanShellText(noHeredoc);
  let unquoted = scanned.out;
  if (heredocOperators > consumed) base = unquoted = command; // an unconsumed heredoc operator (nested/second heredoc): fail closed, scan the raw text
  else if (scanned.open) unquoted = noHeredoc; // unclosed single quote (nested quote context): fail closed, scan the unblanked text
  const starts = [];
  for (let i = unquoted.indexOf("$("); i !== -1; i = unquoted.indexOf("$(", i + 2)) starts.push(i + 2);
  const ticks = [];
  for (let i = unquoted.indexOf("`"); i !== -1; i = unquoted.indexOf("`", i + 1)) ticks.push(i);
  const subs = [
    ...starts.map((s, k) => base.slice(s, k + 1 < starts.length ? starts[k + 1] - 2 : undefined)),
    ...ticks.filter((_, k) => k % 2 === 0).map((t, k) => base.slice(t + 1, ticks[2 * k + 1]).replace(/\\([`$\\])/g, "$1")), // bash unescapes \` \$ \\ in a backtick body
  ];
  if (subs.some((sub) => scanInlineInterpreter(sub))) return true;
  const { segments, nested } = interpreterScanParts(command);
  if (nested.some((text) => scanInlineInterpreter(text))) return true;
  // The raw head keeps the env-option forms; the stripped head adds sudo/xargs/timeout.
  return segments.flatMap((segment) => [segment, stripLeadingWrappers(segment)]).some((s) => {
    if (interpreterRegex("node").test(s)) {
      const code = s.replace(interpreterRegex("node"), "").trim();
      const tokens = unshellTokens(code); // quote-aware: a quoted option value with spaces stays one token
      // ponytail: closed list of value flags. an unlisted `--long value` flag fails closed: a non-flag token that follows a `--flag` (not `--`, no `=`) is skipped as its value and the scan continues, unless it ends in a script extension (.js/.mjs/.cjs/.ts/.mts/.cts) and so is the script. A relative path-like token (starts with `.` or has a non-leading `/`) is the script, not a value. Path-valued flags (--report-dir, --diagnostic-dir, --cpu-prof-dir, ...) are on the closed list so a relative value is skipped. Ceiling: a relative path value after an UNLISTED path-valued long flag is read as the script (fail-open); a bare extensionless name or absolute path after a boolean long flag is still read as a value.
      // Node value-taking flags (short + long) each consume the following token. Consuming them lets
      // a value-taking flag BEFORE the interpreter flag (`node --require ./setup.js -e "..."`) route
      // on to `-e`/`--eval`/`-p` instead of breaking the scan at the flag's value.
      const NODE_VALUE_FLAGS = new Set(["-r", "--require", "--import", "--loader", "--experimental-loader", "--env-file", "--conditions", "-C", "--cwd", "--input-type", "--title", "--disable-warning", "--watch-path", "--redirect-warnings", "--env-file-if-exists", "--test-reporter", "--report-dir", "--diagnostic-dir", "--cpu-prof-dir", "--heap-prof-dir", "--snapshot-blob", "--test-reporter-destination", "--localstorage-file", "--openssl-config", "--icu-data-dir", "--tls-keylog", "--experimental-config-file", "--experimental-sea-config", "--trace-event-file-pattern"]);
      for (let i = 0; i < tokens.length; i++) {
        const t = tokens[i];
        if (isStdinScriptToken(t)) return true;
        // `-e`/`-p` may be directly attached to the code (`node -e"console.log(1)"`), which a
        // prefix match catches; break at the first non-flag token so a later `-e` on a script path
        // is a script argument.
        if (t === "-e" || t.startsWith("-e") || t === "--eval" || t.startsWith("--eval=") || t === "-p" || t.startsWith("-p")) return true;
        const skip = redirectionSkip(t);
        if (skip) { if (skip === 2 && tokens[i + 1]?.includes("<<")) return true; i += skip - 1; continue; }
        if (!t.startsWith("-")) {
          const prev = tokens[i - 1];
          if (prev?.startsWith("--") && prev !== "--" && !prev.includes("=") && !NODE_BOOLEAN_FLAGS.has(prev) &&!SCRIPT_EXT_RE.test(stripSurroundingQuotes(t.split("<<")[0])) && !/^\.|^[^/]+\//.test(t)) { if (t.includes("<<")) return true; continue; } // unlisted `--flag value`: skip the value token and keep scanning, so chained unlisted value flags still reach `-`/heredoc
          break; // script path reached — a later `-e` is a script argument
        }
        if (NODE_VALUE_FLAGS.has(t)) { if (tokens[i + 1]?.includes("<<")) return true; i += 1; continue; } // skip the flag's value token
      }
    }
    if (interpreterRegex("python3?").test(s)) {
      const code = s.replace(interpreterRegex("python3?"), "").trim();
      const tokens = unshellTokens(code); // quote-aware: a quoted option value with spaces stays one token
      const PYTHON_VALUE_FLAGS = new Set(["-W", "-X", "--check-hash-based-pycs"]);
      for (let i = 0; i < tokens.length; i++) {
        const t = tokens[i];
        if (isStdinScriptToken(t)) return true;
        if (t === "-c" || t.startsWith("-c") || /^-[BEIOPRSUVbdhiqsuvx]+c/.test(t)) return true; // boolean-flag cluster ending in c (-Ic, -IEc); -W/-X value flags are not in the set
        const skip = redirectionSkip(t);
        if (skip) { if (skip === 2 && tokens[i + 1]?.includes("<<")) return true; i += skip - 1; continue; }
        if (!t.startsWith("-")) break; // script path reached — a later `-c` is a script argument
        if (PYTHON_VALUE_FLAGS.has(t) || /^-[A-Za-z]*[WX]$/.test(t)) { if (tokens[i + 1]?.includes("<<")) return true; i += 1; continue; } // skip the flag's value token
      }
    }
    if (interpreterRegex("bun").test(s)) {
      const tokens = unshellTokens(s.replace(interpreterRegex("bun"), "").trim());
      const BUN_VALUE_FLAGS = new Set(["--cwd", "--env-file", "-r", "--preload", "--require", "--import", "-c", "--config", "--tsconfig-override", "--define", "-d", "--loader", "-l", "--port", "--conditions"]);
      const BUN_BOOLEAN_FLAGS = new Set(["--silent", "--bun", "--watch", "--hot", "--smol", "--no-install", "--if-present", "--no-clear-screen"]); // the token after one is the script/subcommand, not a value
      for (let i = 0; i < tokens.length; i++) {
        const t = tokens[i];
        if (isStdinScriptToken(t)) return true;
        if (/^(?:-e|-p|--eval|--print)(?:=|$)/.test(t) || /^-[ep]./.test(t)) return true;
        const skip = redirectionSkip(t);
        if (skip) { if (skip === 2 && tokens[i + 1]?.includes("<<")) return true; i += skip - 1; continue; }
        if (!t.startsWith("-")) {
          const prev = tokens[i - 1];
          if (t === "run") continue; // `bun run` takes the same flags: keep scanning so `-e`/`-p`/`--bun -` after it are caught
          // ponytail: unlisted `--flag value` fails closed like node: skip the value token unless it is a script or path-like.
          if (prev?.startsWith("--") && prev !== "--" && !prev.includes("=") && !BUN_BOOLEAN_FLAGS.has(prev) && !SCRIPT_EXT_RE.test(stripSurroundingQuotes(t.split("<<")[0])) && !/^\.|^[^/]+\//.test(t)) { if (t.includes("<<")) return true; continue; }
          break; // subcommand or script path reached (`bun run x`, `bun test`)
        }
        if (BUN_VALUE_FLAGS.has(t)) { if (tokens[i + 1]?.includes("<<")) return true; i += 1; continue; }
      }
    }
    return false;
  });
}

/**
 * A package-manager `test`/`verify`/`build` script/task invocation, the `run` keyword optional
 * (`npm test`, `npm run test`, `bun run verify`, `yarn build`, `pnpm run build`, ...). Anchored on
 * the executable HEAD (env-assignment/wrapper/path/nice/timeout prefix tolerated via
 * `VERIFY_EXEC_PREFIX`) so a path that merely contains the word "test" (`cat test/foo.test.mjs`)
 * never matches — the head token must literally be one of these four package-manager binaries.
 *
 * Tolerates a run of binary flags between the binary and `run`/the script name (`bun --bun run
 * verify`), and a `:`-namespaced sub-script (`test:extension`, `test:core`, `verify:docs`, ...) —
 * the tail is `(?:[:\s]|$)` rather than `(?:\s|$)` so `npm run test:unit` / `yarn test:ci` match
 * while `npm run build-docs` (hyphen form, a genuinely different script name) still does not.
 */
const PACKAGE_MANAGER_VERIFY_RUN_RE = new RegExp(
  `^${VERIFY_EXEC_PREFIX}(?:bun|npm|yarn|pnpm)(?:\\s+--\\S+)*\\s+(?:run\\s+)?(?:test|verify|build)(?:[:\\s]|$)`,
  "i",
);

/**
 * `vitest` run directly (any args: `vitest`, `vitest run`, `vitest --coverage`), or via the
 * `npx`/`bunx` package-runner (`npx vitest run`, `bunx vitest`) or `bun`'s `x` subcommand
 * (`bun x vitest`).
 */
const VITEST_RE = new RegExp(`^${VERIFY_EXEC_PREFIX}(?:(?:npx|bunx)\\s+|bun\\s+x\\s+)?vitest(?:\\s|$)`, "i");

/** The sanctioned test wrapper `dev-loops-run [--repo-root <wt>] scripts/run-bun-test.mjs`, which runs the same checks as `bun test`. */
const RUN_BUN_TEST_RE = new RegExp(`^${VERIFY_EXEC_PREFIX}dev-loops-run\\s+(?:--repo-root\\s+\\S+\\s+)?(?:\\S*/)?scripts/run-bun-test\\.mjs(?:\\s|$)`, "i");

/**
 * COORDINATOR-VERIFY-BOUNDARY: whether `command` contains a known code-verification/
 * build entrypoint in ANY shell segment — `bun test`/`bun run verify`/`bun run build`, `vitest`,
 * `npm test`/`npm run test`/`npm run build`, and the `yarn`/`pnpm` `test`/`build` equivalents
 * (with or without the `run` keyword). PreToolUse gate use only: the dev-loop COORDINATOR must
 * delegate these to a fresh WORKER subagent instead of running them inline; a worker subagent may
 * run them freely (the actor scoping lives in `decideBashGate`, not here).
 *
 * Compact orchestration commands the coordinator MAY still run inline never match — their head
 * token is not a package-manager binary or `vitest` (`dev-loops queue list`, `gh pr checks --json
 * --jq`, `detect-checkpoint-evidence`, `git log --oneline -1`, `git status --short`).
 * @param {string} command @returns {boolean}
 */
export function commandContainsCodeVerificationEntrypoint(command) {
  return shellSegments(command).some((segment) => PACKAGE_MANAGER_VERIFY_RUN_RE.test(segment) || VITEST_RE.test(segment) || RUN_BUN_TEST_RE.test(segment));
}

/**
 * Decision-recorder classification (OPERATOR-DECISION-RECORDER). Fails closed on literal spellings only (ADR 0344). A segment names the recorder when,
 * after quotes and backslashes are stripped and backslash-newline continuations are joined, it holds a word ending
 * in `record-operator-decision.mjs`, or the words `decision record` directly after a launcher word (`dev-loops`,
 * `dev-loops-run`, or an `index.mjs` entrypoint under any runner; decision record `recorder-matcher-adjacency`). `canonical` is true only for a raw segment
 * that starts byte for byte with `dev-loops-run cli/index.mjs decision record ` (single spaces, no continuation).
 * The `--repo-root` spelling is never canonical: its `permissions.ask` pattern is unverified in a live session.
 * Returns null when no segment names the recorder.
 * shortcut: a quoted `cli/index.mjs decision record` inside another command's data counts as a mention, so a note that quotes
 * the command is denied too, unless the segment is a plain file command (`grep`, `git commit -m`) with no nested run; judging quotes would need the full tokenizer.
 * @param {string} command @returns {{canonical: boolean}|null}
 */
export function classifyDecisionRecorderCommand(command) {
  const continued = /\\\r?\n/.test(command);
  // A joined text keeps the raw split: bash joins no lines after a comment or an escaped backslash, so the quotes may differ.
  const segments = (continued ? rawShellSegments : shellSegments)(command.replace(/\\\r?\n/g, ""));
  let found = /** @type {{canonical: boolean}|null} */ (null);
  for (const segment of segments) {
    const stripped = [stripLeadingWrappers(segment), stripLeadingWrappers(segment, LAUNCHER_FLAG_TARGETS)];
    // Lowercase: a case-insensitive filesystem runs `Record-Operator-Decision.mjs` or `CLI/Index.mjs`. Only `canonical` below stays byte-exact.
    // The shell ends a word at `<` or `>`, so an attached redirection becomes its own word (`index.mjs>out`). A digit stays: `2>&1` is one redirection.
    const words = segment.replace(/['"\\]/g, "").replace(/(?<=[^\s\d&<>{}])(?=&?[<>])/g, " ").toLowerCase().split(/\s+/);
    // A file command (`git add`, `rg`) that only names the recorder source is no recorder spelling (ADR 0295: the path under a runner).
    // shortcut: an allow-list of plain file commands, not of runners, so `bash -c 'node ...'` and `xargs` stay denied as before; widen it when another plain file command is blocked.
    // A nested run keeps the segment a recorder spelling: command or process substitution, or a git exec option (`--exec`, `bisect run`, `-c key=value`, `--pre`, `--extcmd`, `--ext-diff`, `submodule foreach`, `filter-branch`, `--open-files-in-pager`, a `--*-cmd` option, `--upload-pack`, `--receive-pack`, a `GIT_*=` or `*PAGER=` env prefix).
    // Flags match case-sensitively and each long option is a whole word; git subcommand names match case-insensitively, since a case-insensitive filesystem runs `git SUBMODULE foreach` (ADR 3355). The accepted residuals are listed in ADR 3355.
    const nestedRun = /\$\(|`|[<>]\(|--exec(?![\w-])|alias\.[^\s=]*=["']?!|\s-c\s+\S+=|--pre(?![\w-])|--extcmd(?![\w-])|--ext-diff(?![\w-])|--open-files-in-pager(?![\w-])|--[\w-]*-cmd(?![\w-])|--(?:upload|receive)-pack(?![\w-])|^\s*(?:\w+=\S*\s+)*(?:GIT_\w*|\w*PAGER)=/.test(segment)
      || /\bbisect\s+run\b|\bsubmodule\s+foreach\b|\bfilter-branch\b/i.test(segment);
    const fileCommand = !nestedRun && stripped.some((s) => /^(?:git|rg|grep|cat|ls|head|tail|wc|diff|stat|sed|find)$/.test(s.split(/\s+/)[0].replace(/['"\\]/g, "").toLowerCase().replace(/^.*\//, "")));
    const script = !fileCommand && words.some((w) => w.endsWith("record-operator-decision.mjs"));
    // The CLI reads namespace and subcommand at a fixed position, so only the two words directly after a launcher or entrypoint word count.
    // The shell removes a redirection before the CLI reads its arguments, so the walk back to the entrypoint word skips redirections.
    // It also skips the `--` of `npm exec dev-loops --`, and Node runs `index.mjs/` and `index.mjs/.` as the entrypoint.
    const cli = !fileCommand && words.some((w, i) => {
      if (w !== "decision" || words[i + 1] !== "record") return false;
      let j = i - 1;
      for (;;) {
        // Operator plus target first: a separate target may itself be `--` or look like a redirection.
        if (redirectionSkip(words[j - 1] ?? "") === 2) j -= 2;
        else if (words[j] === "--" || redirectionSkip(words[j] ?? "") === 1) j -= 1;
        else return /(?:^|\/)(?:dev-loops(?:-run)?|index\.mjs)(?:\/\.?)*$/.test(words[j] ?? "");
      }
    });
    if (!script && !cli) continue;
    const canonical = !script && !continued && segments.length === 1 && segment.startsWith("dev-loops-run cli/index.mjs decision record ");
    found = { canonical: found?.canonical !== false && canonical };
  }
  return found;
}

