#!/usr/bin/env node
import { readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";

import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mjs";
import { requireTokenValue } from "../_cli-primitives.mjs";
import { escapeHtml } from "../loop/inspect-run-viewer/shared.mjs";

const USAGE = `Usage:
  dev-loops refine decision-page --run-dir <dir>
Render <dir>/decision.html from <dir>/options.json: each option's artboards in
sandboxed frames at their sizes, the numbered callouts, the judge counts and the costs.
Reads only --run-dir. Each refusal prints a recovery.

Required:
  --run-dir <dir>  Run directory (tmp/ux-refine/<issue>/<run-id>/) that holds options.json and the artboards
Optional:
  --help           Show this help`.trim();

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
  return options.map((option, i) => {
    const at = `options[${i}]`;
    expectObject(option, at, ["id", "title", "cost", "counts", "artboards"]);
    const counts = expectObject(option.counts, `${at}.counts`, ["screens", "states", "concepts"]);
    return {
      id: expectString(option.id, `${at}.id`),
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
        const callouts = board.callouts === undefined ? [] : expectArray(board.callouts, `${where}.callouts`);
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

// The real path (symlinks resolved) must stay inside the real run directory; one check covers absolute paths, `..` and symlinks.
async function resolveArtboard(realRunDir, runDir, board) {
  const recovery = `point ${board.where}.path at an artboard file inside the run directory, then rerun refine decision-page --run-dir <dir>`;
  let real;
  try {
    real = await realpath(path.resolve(runDir, board.path));
  } catch {
    throw refuse(`${board.where}.path "${board.path}" does not exist`, `write the artboard file or fix ${board.where}.path, then rerun refine decision-page --run-dir <dir>`);
  }
  const rel = path.relative(realRunDir, real);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw refuse(`${board.where}.path "${board.path}" resolves outside the run directory`, recovery);
  }
  return rel.split(path.sep).map(encodeURIComponent).join("/");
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
  let doc;
  try {
    doc = JSON.parse(await readFile(path.join(runDir, "options.json"), "utf8"));
  } catch (error) {
    throw refuse(`cannot read options.json in ${runDir}: ${error.message}`, "write options.json in the run directory, then rerun refine decision-page --run-dir <dir>");
  }
  const options = validateOptions(doc);
  const realRunDir = await realpath(runDir);
  const sections = [];
  for (const option of options) {
    const boards = [];
    for (const board of option.artboards) boards.push(renderBoard(board, await resolveArtboard(realRunDir, runDir, board)));
    sections.push(`<section class="option"><h2>${escapeHtml(option.title)} <small>(${escapeHtml(option.id)})</small></h2>`
      + `<p class="cost">Cost: ${escapeHtml(option.cost)}</p>`
      + `<p class="counts">Judge counts: ${option.counts.screens} screens, ${option.counts.states} states, ${option.counts.concepts} concepts</p>`
      + `<div class="boards">${boards.join("")}</div></section>`);
  }
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>UX decision page</title>`
    + `<style>.boards{display:flex;gap:16px;align-items:flex-start;overflow-x:auto}iframe{border:1px solid #888}</style></head>`
    + `<body><h1>UX decision page</h1>${sections.join("")}</body></html>\n`;
}

export function parseDecisionPageCliArgs(argv) {
  const { tokens } = parseArgs({
    args: [...argv],
    options: { help: { type: "boolean", short: "h" }, "run-dir": { type: "string" } },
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
  const output = path.join(options.runDir, "decision.html");
  await writeFile(output, html);
  const payload = { ok: true, output };
  stdout.write(`${JSON.stringify(payload)}\n`);
  return payload;
}

if (isDirectCliRun(import.meta.url)) {
  runCli().catch((error) => {
    process.stderr.write(`${formatCliError(error)}\n`);
    process.exitCode = 1;
  });
}
