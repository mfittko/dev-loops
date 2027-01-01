#!/usr/bin/env node
/**
 * classify-base-merge-carry.mjs — detect whether a head advance A..B only merged
 * the base branch, and persist the evidence (issue 2752, ADR 0156). The decision
 * is the pure, fail-closed `classifyBaseMergeCarry` seam; `_base-merge-carry`
 * computes its inputs with git. Any git failure yields a durable `fallback_full` record.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";

import { formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { normalizeFullHeadSha } from "../lib/head-sha.mts";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult } from "../lib/jq-output.mts";
import { computeBaseMergeCarry, runPinnedGit } from "./_base-merge-carry.mts";
import { buildGateArtifactPath } from "./_gate-artifact-paths.mts";

const USAGE = `Usage: classify-base-merge-carry.mjs --repo <owner/name> --pr <number> --gate <draft_gate|pre_approval_gate> --prev-head <full sha> --head-sha <full sha> --base-ref <ref, e.g. origin/main> [--tmp-root <path>]
${JQ_OUTPUT_USAGE}`;

export function buildBaseMergeCarryPath({ repo, pr, gate, headSha, tmpRoot = "tmp" }: Omit<Parameters<typeof buildGateArtifactPath>[0], "dir" | "suffix">) {
  return buildGateArtifactPath({ repo, pr, gate, headSha, tmpRoot, dir: "base-merge-carry", suffix: ".base-merge-carry.json" });
}

export async function main(argv = process.argv.slice(2), { repoRoot = process.cwd(), runGit = runPinnedGit } = {}) {
  if (argv.includes("--help")) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  try {
    const { values } = parseArgs({
      args: argv,
      options: { repo: { type: "string" }, pr: { type: "string" }, gate: { type: "string" }, "prev-head": { type: "string" }, "head-sha": { type: "string" }, "base-ref": { type: "string" }, "tmp-root": { type: "string" }, ...JQ_OUTPUT_PARSE_OPTIONS },
    });
    const prevHead = normalizeFullHeadSha(values["prev-head"] ?? "");
    const headSha = normalizeFullHeadSha(values["head-sha"] ?? "");
    if (!values.repo || !values.pr || !values.gate || !prevHead || !headSha || !values["base-ref"] || values["base-ref"].startsWith("-")) {
      throw new Error(`Missing or invalid arguments (full SHAs required)\n${USAGE}`);
    }
    const evidence = await computeBaseMergeCarry({ prevHead, headSha, baseRef: values["base-ref"], repoRoot, runGit });
    const out = path.resolve(repoRoot, buildBaseMergeCarryPath({ repo: values.repo, pr: values.pr, gate: values.gate, headSha, tmpRoot: values["tmp-root"] || "tmp" }));
    await mkdir(path.dirname(out), { recursive: true });
    await writeFile(out, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
    process.exitCode = emitResult({ ok: true, path: out, ...evidence }, { jq: values.jq, silent: values.silent, fields: values.fields });
  } catch (error) {
    process.stderr.write(`${formatCliError(error)}\n`);
    process.exitCode = 1;
  }
}

if (isDirectCliRun(import.meta.url)) {
  await main();
}
