// GENERATED from packages/core/src/github/merge-owner-grant.mjs by scripts/claude/generate-claude-assets.mjs — do not edit; edit the source and regenerate.
/**
 * Merge-owner grants: a one-use file that says a main-session Bash command is about to run the merge wrapper. The pre-execution
 * hooks (Claude Code, Pi) write it for main-session calls only, and the merge run consumes it. It binds no head or session and
 * is not signed: a same-user process that bypasses the hooks can forge it. No record reader reads this directory.
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { readScriptNames, resolveCommandHead, SCRIPT_VALUE_FLAG_RE, tokenizeShellCommand, UNRESOLVABLE_WORD_RE } from "./_bash-command-classify.mjs";
import { approvalDir, assertSafeDir } from "./_ask-merge-approval.mjs";

const MERGE_OWNER_DIR_NAME = "merge-owner";
const GRANT_NAME_RE = /^[0-9a-f]{32}$/u;
const GRANT_MAX_AGE_MS = 30_000;
const GRANT_MAX_FUTURE_MS = 5_000;

/** Write one grant holding the command text. Never creates the approval key, so a keyless host stays keyless. */
export function writeMergeOwnerGrant(command, env = process.env) {
  const base = approvalDir(env);
  if (!base) return;
  const dir = path.join(base, MERGE_OWNER_DIR_NAME);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, randomBytes(16).toString("hex")), command, { flag: "wx", mode: 0o600 });
}

/** True when the shell can rewrite the word before the script sees it: a substitution, `$` or a backtick outside single quotes, an unquoted glob or brace character, a leading `~`. */
function shellExpands({ raw, subs }) {
  // Drop single-quoted spans and escapes; a double-quoted body keeps only what still expands there.
  const bare = raw.replace(/\$'(?:\\[\s\S]|[^'\\])*'|'[^']*'|\\[\s\S]|"((?:\\[\s\S]|[^"\\])*)"/g, (_, body) => (body ?? "").replace(/\\[\s\S]|[*?[{~]/g, ""));
  return subs.length > 0 || UNRESOLVABLE_WORD_RE.test(bare);
}

/** True when one command of the grant text runs the merge wrapper with exactly ARGV: the literal words after the script word, no more and no less. */
function grantServes(text, argv) {
  const { segments, incomplete } = tokenizeShellCommand(text);
  return !incomplete && segments.some((seg) => {
    // `resolveCommandHead` drops an unquoted empty word (the rest of an indented backslash-continuation) and keeps a quoted `""`.
    const { ws, i } = resolveCommandHead(seg.words);
    let at = i;
    // The script word is the command word, or the first operand of `node`, `bun` or `dev-loops-run`.
    if (/^(?:node|bun|dev-loops-run)$/.test(ws[i]?.value.split("/").pop() ?? "")) {
      at = ws.findIndex((w, j) => j > i && !w.value.startsWith("-") && w.value !== "run" && !SCRIPT_VALUE_FLAG_RE.test(ws[j - 1].value));
      // A check, test, eval, version or help flag means the interpreter does not run the script.
      if (ws.slice(i + 1, at).some((w) => /^(?:-c|-e|-p|-pe|-v|-h|--check|--test|--eval|--print|--version|--help)(?:=|$)/.test(w.value))) return false;
    }
    if (!/(?:^|\/)merge-pr\.mjs$/u.test(readScriptNames(ws[at]?.value ?? ""))) return false;
    const rest = ws.slice(at + 1).map((w) => w.word);
    return rest.length === argv.length && rest.every((w, k) => !shellExpands(w) && w.value === argv[k]);
  });
}

/**
 * Delete one fresh grant whose command runs exactly this argv, and every stale or future grant. True when this call's
 * unlink removed one, so two runs never share a grant. Throws on an unsafe or unreadable grant directory.
 */
export function consumeMergeOwnerGrant({ now = Date.now(), argv = process.argv.slice(2) } = {}, env = process.env) {
  const base = approvalDir(env);
  if (!base) return false;
  const dir = path.join(base, MERGE_OWNER_DIR_NAME);
  try { assertSafeDir(dir); } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
  // `withFileTypes` reports a symlink as a symlink, so it never counts.
  const names = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && GRANT_NAME_RE.test(e.name)).map((e) => e.name).sort();
  const matches = [];
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      const age = now - fs.lstatSync(file).mtimeMs;
      if (age > GRANT_MAX_AGE_MS || age < -GRANT_MAX_FUTURE_MS) { fs.rmSync(file, { force: true }); continue; }
      const text = fs.readFileSync(file, "utf8");
      if (grantServes(text, argv)) matches.push(file);
    } catch (error) {
      // Another run consumed it between the listing and this read.
      if (error?.code !== "ENOENT") throw error;
    }
  }
  for (const file of matches) {
    try { fs.unlinkSync(file); return true; } catch (error) { if (error?.code !== "ENOENT") throw error; }
  }
  return false;
}
