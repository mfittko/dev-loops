#!/usr/bin/env node
// Reports the dotted config key paths a PR head's OWN schema accepts in its own
// `.devloops` (docs/decisions/0234). Runs in the credential-less
// `head-declared-keys` job of .github/workflows/gate-evidence.yml. Its stdout is
// treated as data by the trusted detector. Fails closed: any problem prints an
// empty set and exits 0.
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { isDirectCliRun } from "../lib/direct-run.mts";

function collectKeyPaths(value: unknown, prefix: string, out: string[]) {
  // Arrays recurse with the numeric index as the path segment, matching the zod issue path of the base schema.
  if (value === null || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    const keyPath = prefix ? `${prefix}.${key}` : key;
    out.push(keyPath);
    collectKeyPaths(child, keyPath, out);
  }
}

export async function reportHeadDeclaredKeys(headRoot: string) {
  try {
    const root = path.resolve(headRoot);
    // Report read: a broken file declares no key, and the trusted detector then reports the load error.
    // The file list and parser below are local, because an older HEAD exports neither.
    // The HEAD's own schema decides what it declares; no export added by this fix is required.
    // Built from the extensions so that rename-to-ts.mjs does not rewrite the .mjs candidate.
    const [mjs, mts] = ["mjs", "mts"].map((ext) => path.join(root, `packages/core/src/config/config.${ext}`));
    const { loadDevLoopConfig } = await import(pathToFileURL(!existsSync(mjs) && existsSync(mts) ? mts : mjs).href);
    const { errors = [] } = await loadDevLoopConfig({ repoRoot: root });
    if (errors.some((e: any) => e.layer === "devloops" || e.layer === "merged")) return [];
    const file = ["", ".yaml", ".yml", ".json"].map((ext) => path.join(root, `.devloops${ext}`)).find((p) => existsSync(p));
    if (!file) return [];
    const { parse } = createRequire(path.join(root, "package.json"))("yaml");
    const keys: string[] = [];
    collectKeyPaths(parse(readFileSync(file, "utf8")), "", keys);
    return keys;
  } catch {
    return [];
  }
}

const USAGE = "Usage: report-head-declared-keys.mjs --head-root <path>";

if (isDirectCliRun(import.meta.url)) {
  if (process.argv.includes("--help")) {
    console.log(USAGE);
    process.exit(0);
  }
  const { values } = parseArgs({ options: { "head-root": { type: "string" } }, strict: false });
  const declaredKeys = values["head-root"] ? await reportHeadDeclaredKeys(values["head-root"] as string) : []; // cast: a valueless flag is `true`, which the function's `try` turns into the empty set.
  console.log(JSON.stringify({ declaredKeys }));
}
