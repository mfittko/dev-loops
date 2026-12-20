#!/usr/bin/env node
import { lstat, readFile, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";

import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mjs";
import { requireTokenValue } from "../_cli-primitives.mjs";
import { escapeHtml } from "../loop/inspect-run-viewer/shared.mjs";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken } from "../lib/jq-output.mjs";

const USAGE = `Usage:
  dev-loops refine decision-page --run-dir <dir>
Render <dir>/decision.html from <dir>/options.json: each option's artboards in
sandboxed frames at their sizes, the numbered callouts, the counts (checked by the simplicity judge) and the costs.
Reads only --run-dir. Each refusal prints a recovery.
options.json shape: {options:[{id,title,cost,counts:{screens,states,concepts},artboards:[{screen,device,path,callouts?:[{n,text}]}]}]}

Required:
  --run-dir <dir>  Run directory (tmp/ux-refine/<issue>/<run-id>/) that holds options.json and the artboards
Optional:
  --help           Show this help

${JQ_OUTPUT_USAGE}`.trim();

const parseError = buildParseError(USAGE);

const MAX_OPTIONS = 3;
const FRAME_SIZES = { phone: [390, 844], desktop: [1280, 800] };
const RECOVERY_OPTIONS_JSON = "fix options.json in the run directory and rerun refine decision-page --run-dir <dir>";

function refuse(message, recovery = RECOVERY_OPTIONS_JSON) {
  return Object.assign(new Error(message), { recovery });
}

function expectObject(value, where, allowed) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw refuse(`${where} must be an object`);
  }
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw refuse(`${where}.${key} is an unknown field; allowed: ${allowed.join(", ")}`);
  }
  return value;
}

function expectString(value, where) {
  if (typeof value !== "string" || value.trim().length === 0) throw refuse(`${where} must be a non-empty string`);
  return value;
}

function expectCount(value, where) {
  if (!Number.isInteger(value) || value < 0) throw refuse(`${where} must be a non-negative integer`);
  return value;
}

function expectArray(value, where) {
  if (!Array.isArray(value) || value.length === 0) throw refuse(`${where} must be a non-empty array`);
  return value;
}

function validateOptions(doc) {
  expectObject(doc, "options.json", ["options"]);
  const options = expectArray(doc.options, "options");
  if (options.length > MAX_OPTIONS) {
    throw refuse(`options has ${options.length} entries; at most ${MAX_OPTIONS} are allowed`, `drop options in options.json until at most ${MAX_OPTIONS} remain, then rerun refine decision-page --run-dir <dir>`);
  }
  const seenIds = new Map();
  return options.map((option, i) => {
    const at = `options[${i}]`;
    expectObject(option, at, ["id", "title", "cost", "counts", "artboards"]);
    const counts = expectObject(option.counts, `${at}.counts`, ["screens", "states", "concepts"]);
    const id = expectString(option.id, `${at}.id`);
    if (seenIds.has(id)) throw refuse(`${at}.id "${id}" repeats options[${seenIds.get(id)}].id; the pick record names an option by its id`);
    seenIds.set(id, i);
    return {
      id,
      title: expectString(option.title, `${at}.title`),
      cost: expectString(option.cost, `${at}.cost`),
      counts: {
        screens: expectCount(counts.screens, `${at}.counts.screens`),
        states: expectCount(counts.states, `${at}.counts.states`),
        concepts: expectCount(counts.concepts, `${at}.counts.concepts`),
      },
      artboards: expectArray(option.artboards, `${at}.artboards`).map((board, j) => {
        const where = `${at}.artboards[${j}]`;
        expectObject(board, where, ["screen", "device", "path", "callouts"]);
        if (!Object.hasOwn(FRAME_SIZES, board.device)) throw refuse(`${where}.device must be one of: ${Object.keys(FRAME_SIZES).join(", ")}`);
        if (board.callouts !== undefined && !Array.isArray(board.callouts)) throw refuse(`${where}.callouts must be an array`);
        const callouts = board.callouts ?? [];
        return {
          screen: expectString(board.screen, `${where}.screen`),
          device: board.device,
          path: expectString(board.path, `${where}.path`),
          where,
          callouts: callouts.map((callout, k) => {
            expectObject(callout, `${where}.callouts[${k}]`, ["n", "text"]);
            if (!Number.isInteger(callout.n) || callout.n < 1) throw refuse(`${where}.callouts[${k}].n must be a positive integer`);
            return { n: callout.n, text: expectString(callout.text, `${where}.callouts[${k}].text`) };
          }),
        };
      }),
    };
  });
}

// shortcut: a hardlink to an outside file passes this check (it has no distinct real path); the run directory is operator-local, so accept it.
function relativeInside(realRunDir, real) {
  const rel = path.relative(realRunDir, real);
  return rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel) ? null : rel;
}

// The real path (symlinks resolved) must stay inside the real run directory; one check covers absolute paths, `..` and symlinks.
async function resolveArtboard(realRunDir, runDir, board) {
  const recovery = `point ${board.where}.path at an artboard file inside the run directory, then rerun refine decision-page --run-dir <dir>`;
  let real;
  try {
    real = await realpath(path.resolve(runDir, board.path));
  } catch (error) {
    const reason = error.code === "ENOENT" || error.code === "ENOTDIR" ? "does not exist" : `cannot be read (${error.code ?? error.message})`;
    throw refuse(`${board.where}.path "${board.path}" ${reason}`, `write the artboard file or fix ${board.where}.path, then rerun refine decision-page --run-dir <dir>`);
  }
  const rel = relativeInside(realRunDir, real);
  if (rel === null) throw refuse(`${board.where}.path "${board.path}" resolves outside the run directory`, recovery);
  if (!(await stat(real)).isFile()) throw refuse(`${board.where}.path "${board.path}" is not a regular file`, recovery);
  return rel.split(path.sep).map(encodeURIComponent).join("/");
}

async function readOptionsDoc(runDir) {
  const file = path.join(runDir, "options.json");
  try {
    const realRunDir = await realpath(runDir);
    if (relativeInside(realRunDir, await realpath(file)) === null) {
      throw refuse("options.json resolves outside the run directory", "replace options.json with a regular file inside the run directory, then rerun refine decision-page --run-dir <dir>");
    }
    return { doc: JSON.parse(await readFile(file, "utf8")), realRunDir };
  } catch (error) {
    if (error.recovery) throw error;
    if (error instanceof SyntaxError) throw refuse(`options.json in ${runDir} is not valid JSON: ${error.message}`, RECOVERY_OPTIONS_JSON);
    const recovery = error.code === "ENOENT" ? "write options.json in the run directory, then rerun refine decision-page --run-dir <dir>" : `fix the ${error.code ?? "read"} error on options.json or the run directory, then rerun refine decision-page --run-dir <dir>`;
    throw refuse(`cannot read options.json in ${runDir}: ${error.code ?? error.message}`, recovery);
  }
}

function renderBoard(board, src) {
  const [width, height] = FRAME_SIZES[board.device];
  const callouts = board.callouts.map((c) => `<li value="${c.n}">${escapeHtml(c.text)}</li>`).join("");
  return `<figure class="artboard"><figcaption>${escapeHtml(board.screen)} (${escapeHtml(board.device)} ${width}x${height})</figcaption>`
    + `<iframe sandbox="" src="${escapeHtml(src)}" width="${width}" height="${height}" title="${escapeHtml(board.screen)}"></iframe>`
    + (callouts ? `<ol class="callouts">${callouts}</ol>` : "")
    + "</figure>";
}

export async function renderDecisionPage(runDir) {
  const { doc, realRunDir } = await readOptionsDoc(runDir);
  const options = validateOptions(doc);
  const sections = [];
  for (const option of options) {
    const boards = [];
    for (const board of option.artboards) boards.push(renderBoard(board, await resolveArtboard(realRunDir, runDir, board)));
    sections.push(`<section class="option"><h2>${escapeHtml(option.title)} <small>(${escapeHtml(option.id)})</small></h2>`
      + `<p class="cost">Cost: ${escapeHtml(option.cost)}</p>`
      + `<p class="counts">Counts (checked by the simplicity judge): ${option.counts.screens} screens, ${option.counts.states} states, ${option.counts.concepts} concepts</p>`
      + `<div class="boards">${boards.join("")}</div></section>`);
  }
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>UX decision page</title>`
    + `<style>.boards{display:flex;gap:16px;align-items:flex-start;overflow-x:auto}iframe{border:1px solid #888}</style></head>`
    + `<body><h1>UX decision page</h1>${sections.join("")}</body></html>\n`;
}

export function parseDecisionPageCliArgs(argv) {
  const { tokens } = parseArgs({
    args: [...argv],
    options: { help: { type: "boolean", short: "h" }, "run-dir": { type: "string" }, ...JQ_OUTPUT_PARSE_OPTIONS },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  const options = { help: false, runDir: undefined };
  for (const token of tokens) {
    if (token.kind === "positional") throw parseError(`Unknown argument: ${token.value}`);
    if (token.kind !== "option") continue;
    if (token.name === "help") return { ...options, help: true };
    if (token.name === "run-dir") {
      options.runDir = requireTokenValue(token, parseError, { flagPattern: /^-/u });
      continue;
    }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) continue;
    throw parseError(`Unknown argument: ${token.rawName}`);
  }
  if (!options.runDir) throw parseError("--run-dir <dir> is required");
  return options;
}

export async function runCli(argv = process.argv.slice(2), { stdout = process.stdout } = {}) {
  const options = parseDecisionPageCliArgs(argv);
  if (options.help) {
    stdout.write(`${USAGE}\n`);
    return { ok: true, help: true };
  }
  const html = await renderDecisionPage(options.runDir);
  const output = path.resolve(options.runDir, "decision.html");
  const recovery = "remove or fix decision.html in the run directory, then rerun refine decision-page --run-dir <dir>";
  try {
    const existing = await lstat(output).catch((error) => (error.code === "ENOENT" ? null : Promise.reject(error)));
    if (existing && !existing.isFile()) throw refuse(`decision.html in ${options.runDir} exists and is not a regular file`, recovery);
    await writeFile(output, html);
  } catch (error) {
    throw error.recovery ? error : refuse(`cannot write decision.html in ${options.runDir}: ${error.code ?? error.message}`, recovery);
  }
  const payload = { ok: true, output };
  process.exitCode = emitResult(payload, { jq: options.jq, silent: options.silent, fields: options.fields, stdout });
  return payload;
}

if (isDirectCliRun(import.meta.url)) {
  runCli().catch((error) => {
    process.stderr.write(`${formatCliError(error)}\n`);
    process.exitCode = 1;
  });
}
