#!/usr/bin/env node
/**
 * check-refusal-recovery
 *
 * RECOVERY-COMMAND-REQUIRED: every `ok: false` refusal object in scripts/github,
 * scripts/loop, scripts/lib, cli, lib, packages/core/src and packages/gh-wire/src must carry a `recovery` field.
 * Existing sites without one are tolerated through the per-file baseline in
 * docs/refusal-recovery-baseline.json. The baseline is a ratchet: a file whose count of
 * sites without `recovery` rises fails the check; the local run rewrites a fallen count, and CI fails until it is committed.
 *
 * Usage: check-refusal-recovery.mjs [--write-baseline | --help]
 * shortcut: a `/` starts a regex when the previous token is an operator, open bracket or keyword; upgrade to a parser if a false hit appears.
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseCommandArgs } from "../_cli-primitives.mts";
import { isDirectCliRun } from "../lib/direct-run.mts";
import { runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";

interface Site {
  file: string;
  line: number;
  recovery: boolean;
}

const repoRoot = () => join(fileURLToPath(import.meta.url), "..", "..", "..");
const DIRS = ["scripts/github", "scripts/loop", "scripts/lib", "cli", "lib", "packages/core/src", "packages/gh-wire/src"];
const BASELINE = "docs/refusal-recovery-baseline.json";

function* walk(dir: string): Generator<string> {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const e of entries) {
    if (e.name === "node_modules" || e.name === "vendor") continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (/\.(?:mjs|mts|ts)$/.test(e.name) && !e.name.includes(".test.")) yield p;
  }
}

const REGEX_PREV = new Set([..."(,=:[!&|?{;+-*%<>~^"]);
const REGEX_KEYWORDS = new Set(["return", "typeof", "case", "in", "of", "delete", "void", "throw", "new", "else", "do", "yield", "await"]);

/** Length of the quote literal at `i` (string quote `q`), escapes honored. */
function quoteEnd(src: string, i: number, q: string) {
  let end = i + 1;
  while (end < src.length && src[end] !== q) end += src[end] === "\\" ? 2 : 1;
  return Math.min(end + 1, src.length);
}

/** End of the regex literal at `i`, or -1 when the line ends first (then `/` is a division). */
function regexEnd(src: string, i: number) {
  let inClass = false;
  for (let j = i + 1; j < src.length && src[j] !== "\n"; j++) {
    if (src[j] === "\\") j++;
    else if (src[j] === "[") inClass = true;
    else if (src[j] === "]") inClass = false;
    else if (src[j] === "/" && !inClass) {
      j++;
      while (/[a-z]/.test(src[j] ?? "")) j++;
      return j;
    }
  }
  return -1;
}

/**
 * Blank string, regex, comment and template text (same length, newlines kept) so scanning sees code only.
 * `${...}` template expressions stay code; their `${` and closing `}` are blanked to keep braces balanced.
 */
export function stripLiterals(src: string) {
  let out = "";
  const blank = (a: number, b: number) => { out += src.slice(a, b).replace(/[^\n]/g, " "); };
  const stack: number[] = []; // brace depth of the code context that a template expression interrupted
  let depth = 0;
  let last = ""; // last significant code char; "v" after a literal (value, so `/` divides)
  let word = "";
  const templateText = (from: number) => {
    let j = from;
    while (j < src.length && src[j] !== "`" && !(src[j] === "$" && src[j + 1] === "{")) j += src[j] === "\\" ? 2 : 1;
    j = Math.min(j, src.length);
    blank(from, j);
    if (src[j] === "$") { blank(j, j + 2); stack.push(depth); depth = 0; return j + 2; }
    blank(j, j + 1);
    last = "v";
    return j + 1;
  };
  for (let i = 0; i < src.length; ) {
    const c = src[i];
    if (c === "/" && src[i + 1] === "/") {
      const nl = src.indexOf("\n", i);
      const end = nl < 0 ? src.length : nl;
      blank(i, end);
      i = end;
    } else if (c === "/" && src[i + 1] === "*") {
      const e = src.indexOf("*/", i + 2);
      const end = e < 0 ? src.length : e + 2;
      blank(i, end);
      i = end;
    } else if (c === '"' || c === "'") {
      const end = quoteEnd(src, i, c);
      blank(i, end);
      i = end;
      last = "v";
    } else if (c === "`") {
      blank(i, i + 1);
      i = templateText(i + 1);
    } else if (c === "/" && (REGEX_PREV.has(last) || last === "" || (last === "w" && REGEX_KEYWORDS.has(word))) && regexEnd(src, i) > 0) {
      const end = regexEnd(src, i);
      blank(i, end);
      i = end;
      last = "v";
    } else if (c === "}" && depth === 0 && stack.length) {
      blank(i, i + 1);
      depth = stack.pop() ?? 0;
      i = templateText(i + 1);
    } else {
      if (c === "{") depth++;
      else if (c === "}") depth--;
      out += c;
      i++;
      if (/[\w$]/.test(c)) { word = /[\w$]/.test(src[i - 2] ?? "") ? word + c : c; last = "w"; }
      else if (!/\s/.test(c)) { word = ""; last = c; }
    }
  }
  return out;
}

/** True when the object text carries a `recovery` key at depth 1 (`recovery:` or shorthand) in key position. */
function hasRecoveryKey(obj: string) {
  let depth = 0;
  let top = "";
  for (const ch of obj) {
    if (ch === "{" || ch === "[" || ch === "(") depth++;
    top += depth === 1 ? ch : " ";
    if (ch === "}" || ch === "]" || ch === ")") depth--;
  }
  return /[{,]\s*recovery\s*(?::|(?=[,}]))/.test(top);
}

/** Return the enclosing `{...}` object text of the match at `idx`, or "" when unbalanced. */
function enclosingObject(src: string, idx: number) {
  let depth = 0;
  let start = -1;
  for (let i = idx; i >= 0; i--) {
    if (src[i] === "}") depth++;
    else if (src[i] === "{" && depth-- === 0) { start = i; break; }
  }
  if (start < 0) return "";
  depth = 0;
  for (let i = start; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) return src.slice(start, i + 1);
  }
  return "";
}

export function scanRefusals(rootDir = repoRoot()) {
  const sites: Site[] = [];
  for (const d of DIRS) {
    let files: string[];
    try {
      files = [...walk(join(rootDir, d))];
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
    for (const file of files) {
      const src = stripLiterals(readFileSync(file, "utf8"));
      for (const m of src.matchAll(/\bok:\s*false\b/g)) {
        sites.push({
          // The baseline keys a moved file by its `.mjs` name.
          file: relative(rootDir, file).replace(/\.mts$/, ".mjs"),
          line: src.slice(0, m.index).split("\n").length,
          recovery: hasRecoveryKey(enclosingObject(src, m.index)),
        });
      }
    }
  }
  return sites;
}

/** Per-file count of refusal sites without `recovery`, keys in scan order. */
export function missingCounts(sites: Site[]) {
  const counts: Record<string, number> = {};
  for (const s of sites) if (!s.recovery) counts[s.file] = (counts[s.file] ?? 0) + 1;
  return counts;
}

/** Ratchet: errors only for a file whose count rose above its baseline (or has no entry). A fall is not an error. */
export function checkAgainstBaseline(sites: Site[], baseline: Record<string, number>) {
  const errors: string[] = [];
  for (const [f, b] of Object.entries(baseline)) {
    if (!Number.isInteger(b) || b < 0) errors.push(`${f}: baseline value ${JSON.stringify(b)} is not a non-negative integer`);
  }
  for (const [f, n] of Object.entries(missingCounts(sites))) {
    const b = baseline[f];
    if (b !== undefined && !(Number.isInteger(b) && b >= 0)) continue;
    if (b === undefined) errors.push(`${f}: ${n} refusal site(s) without \`recovery\` and no baseline entry`);
    else if (n > b) errors.push(`${f}: ${n} refusal site(s) without \`recovery\`, baseline caps it at ${b}; add \`recovery\` to the new site`);
  }
  return errors;
}

const USAGE = "Usage: check-refusal-recovery.mjs [--write-baseline | --help]";

const OPTIONS: Record<string, OptionSpec> = {
  help: { type: "boolean", inline: "refuse" },
  "write-baseline": { type: "boolean", inline: "refuse" },
};

interface Options extends OutputOptions {
  writeBaseline?: boolean;
}

interface Result {
  ok: boolean;
  text: string;
  recovery?: string;
}

function operate({ writeBaseline }: Options): Result {
  const root = repoRoot();
  const sites = scanRefusals(root);
  const write = (counts: Record<string, number>) => writeFileSync(join(root, BASELINE), `${JSON.stringify(counts, null, 2)}\n`);
  if (writeBaseline) {
    write(missingCounts(sites));
    return { ok: true, text: "" };
  }
  let baseline: Record<string, number>;
  try {
    baseline = JSON.parse(readFileSync(join(root, BASELINE), "utf8"));
  } catch (error) {
    throw new Error(`${BASELINE}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const errors = checkAgainstBaseline(sites, baseline);
  if (errors.length) {
    const recovery = `Add \`recovery\` to each listed refusal site and set each listed bad baseline value in ${BASELINE} to a non-negative integer, then run scripts/loop/check-refusal-recovery.mjs again.`;
    return { ok: false, recovery, text: `RECOVERY-COMMAND-REQUIRED violations:\n${errors.join("\n")}\n${recovery}\n` };
  }
  const counts = missingCounts(sites);
  let text = `refusal recovery check passed (${sites.length} sites)\n`;
  if (JSON.stringify(counts) !== JSON.stringify(baseline)) {
    write(counts);
    text = `${BASELINE} lowered to the current counts; commit it\n${text}`;
  }
  return { ok: true, text };
}

const SHELL: CommandShell<Options, Result> = {
  usage: `${USAGE}\n`,
  parse: (argv) => parseCommandArgs<Options>(argv, OPTIONS, null, { positionalLabel: null }),
  operate,
  formatArgumentError: (error) => `${(error as Error).message}\n${USAGE}`,
  formatError: (error) => (error instanceof Error ? error.message : String(error)),
  render: (result) => result.text,
  outputToStderr: (result) => !result.ok,
  exitCode: (result) => (result.ok ? 0 : 1),
};

async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { runCli };
