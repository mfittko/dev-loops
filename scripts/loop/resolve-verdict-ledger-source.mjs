#!/usr/bin/env node
/**
 * Resolve where the gate verdict/ledger tooling should run from.
 *
 * A stale installed dev-loops CLI (e.g. rc.1) lacks the gate-evidence CI
 * exclusion that newer source (rc.4+) has, so posting a pre_approval_gate
 * verdict through the stale script blocks on WAITING_FOR_CI. Canonical fix
 * surface is the dev-loop skill's script-path resolution: prefer the
 * worktree/source-scripts layout for verdict/ledger tooling whenever the
 * installed CLI version is older than the current source.
 *
 * This helper makes that preference deterministic. It compares the installed
 * dev-loops CLI version (resolved via the same bounded candidates the dev-loop
 * entrypoint uses) against the current source/worktree version (this script's
 * own repo root by default) and reports which layout to prefer.
 *
 * VERDICT-LEDGER-SOURCE: verdict/ledger tooling (upsert-checkpoint-verdict.mjs,
 * write-gate-findings-log.mjs, detect-checkpoint-evidence.mjs) MUST resolve via
 * this helper and run from the worktree-source layout when stale === true
 * (installed version older than source); otherwise keep the canonical installed
 * layout. Non-goal: this does NOT change the gate-evidence CI exclusion
 * logic in upsert-checkpoint-verdict.mjs itself.
 *
 * Output (stdout, JSON):
 *   { "ok": true, "preferredSource": "worktree"|"installed", "stale": bool,
 *     "installedVersion": ..., "sourceVersion": ..., "reason": "<why>" }
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { compareSemver } from "../../cli/index.mjs";
import { requireTokenValue } from "../_cli-primitives.mjs";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mjs";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult } from "../lib/jq-output.mjs";

const USAGE = `Usage:
  resolve-verdict-ledger-source.mjs [--source-root <path>] [--installed-root <path>]

Compare the installed dev-loops CLI version against the current source/worktree
version and report which layout the gate verdict/ledger tooling should run from
(issue #1661). Prefer worktree-source scripts when the installed CLI is stale.

Optional:
  --source-root <path>    Path to the dev-loops source/worktree package.json.
                          Default: this script's own repo root (../..).
  --installed-root <path> Path to the installed dev-loops package (its root
                          package.json). Default: bounded candidate detection
                          (node-module resolution, ~/.pi/agent/npm, npm root -g).
  -h, --help              Show this help.

${JQ_OUTPUT_USAGE}`.trim();

const parseError = buildParseError(USAGE);

// --- Pure version logic (unit-tested) ---

// Split "1.2.3-rc.5" (or "v1.2.3", or "1.2.3") into { core:[1,2,3], pre:"rc.5"|null }.
// Returns null for anything not parseable as a version core.
export function splitVersion(value) {
  if (typeof value !== "string") return null;
  const base = value.trim().replace(/^v/i, "");
  if (!base) return null;
  const dash = base.indexOf("-");
  const coreRaw = dash === -1 ? base : base.slice(0, dash);
  const pre = dash === -1 ? null : base.slice(dash + 1) || null;
  const core = coreRaw.split(".").map((x) => (/^\d+$/.test(x) ? Number(x) : Number.NaN));
  if (core.some((x) => Number.isNaN(x))) return null;
  return { core, pre };
}

// Decide which layout to prefer for verdict/ledger tooling.
export function resolveVerdictLedgerSource({ installedVersion, sourceVersion }) {
  const ip = String(installedVersion ?? "");
  const sp = String(sourceVersion ?? "");
  // compareSemver coerces an unparseable core to 0, so the splitVersion guard keeps "unparseable is never stale".
  const stale = Boolean(splitVersion(sp) && splitVersion(ip)) && compareSemver(sp, ip) > 0; // source newer than installed
  return {
    ok: true,
    preferredSource: stale ? "worktree" : "installed",
    stale,
    installedVersion: ip,
    sourceVersion: sp,
    reason: stale
      ? `Installed dev-loops CLI (${ip}) is older than the source/worktree (${sp}); verdict/ledger tooling runs from the worktree source (has the gate-evidence CI exclusion).`
      : `Installed dev-loops CLI (${ip}) is not older than the source/worktree (${sp}); keep the canonical installed layout.`,
  };
}

// --- Installed package-root detection (bounded candidates, mirrors dev-loop entrypoint) ---

function readVersion(pkgRoot) {
  if (!pkgRoot) return null;
  const p = path.join(pkgRoot, "package.json");
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf8")).version ?? null;
  } catch {
    return null;
  }
}

async function detectInstalledRoot() {
  // 1. Node module resolution (best-effort).
  try {
    const { createRequire } = await import("node:module");
    const req = createRequire(import.meta.url);
    const entry = req.resolve("dev-loops/cli/index.mjs");
    return path.resolve(path.dirname(entry), "..");
  } catch {
    /* fall through */
  }
  // 2. Pi user-agent npm root.
  const home = process.env.HOME || os.homedir();
  const piRoot = path.join(home, ".pi/agent/npm/node_modules/dev-loops");
  if (existsSync(path.join(piRoot, "package.json"))) return piRoot;
  // 3. Global npm root.
  try {
    const g = execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim();
    const globalRoot = path.join(g, "dev-loops");
    if (existsSync(path.join(globalRoot, "package.json"))) return globalRoot;
  } catch {
    /* ignore */
  }
  return null;
}

function parseResolveVerdictLedgerSourceCliArgs(argv) {
  const options = { help: false, sourceRoot: undefined, installedRoot: undefined };
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      "source-root": { type: "string" },
      "installed-root": { type: "string" },
      ...JQ_OUTPUT_PARSE_OPTIONS,
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  for (const token of tokens) {
    if (token.kind === "positional") throw parseError(`Unknown argument: ${token.value}`);
    if (token.kind !== "option") continue;
    if (token.name === "help") {
      options.help = true;
      return options;
    }
    if (token.name === "source-root") {
      options.sourceRoot = requireTokenValue(token, parseError);
    } else if (token.name === "installed-root") {
      options.installedRoot = requireTokenValue(token, parseError);
    } else if (token.name === "jq") {
      options.jq = requireTokenValue(token, parseError);
    } else if (token.name === "silent") {
      options.silent = true;
    } else if (token.name === "fields") {
      options.fields = requireTokenValue(token, parseError);
    } else {
      throw parseError(`Unknown argument: ${token.rawName}`);
    }
  }
  return options;
}

export async function main(argv, io = { stdout: process.stdout, stderr: process.stderr }) {
  const values = parseResolveVerdictLedgerSourceCliArgs(argv);
  if (values.help) {
    io.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const sourceRoot =
    values.sourceRoot ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const installedRoot = values.installedRoot ?? (await detectInstalledRoot());
  const sourceVersion = readVersion(sourceRoot) ?? "unknown";
  const installedVersion = readVersion(installedRoot) ?? "unknown";
  let result;
  if (sourceVersion === "unknown" || installedVersion === "unknown") {
    result = {
      ok: true,
      preferredSource: "installed",
      stale: false,
      installedVersion,
      sourceVersion,
      reason: `Could not compare versions (source=${sourceVersion}, installed=${installedVersion}); keep the canonical installed layout.`,
    };
  } else {
    result = resolveVerdictLedgerSource({ installedVersion, sourceVersion });
  }
  return emitResult(result, {
    jq: values.jq,
    silent: values.silent,
    fields: values.fields,
    stdout: io.stdout,
    stderr: io.stderr,
  });
}

if (isDirectCliRun(import.meta.url)) {
  main(process.argv.slice(2))
    .then((code) => { process.exitCode = code; })
    .catch((error) => {
      process.stderr.write(`${formatCliError(error, { usage: USAGE })}\n`);
      process.exitCode = 1;
    });
}
