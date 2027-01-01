#!/usr/bin/env node
// Fetches the head-declared-keys artifact uploaded by a pull_request run and prints
// `{"declaredKeys":[...]}` (docs/decisions/0234). Runs trusted default-branch
// code only, on issue_comment events. Every failure prints the empty set and exits 0.
import { parseArgs } from "node:util";
import { isDirectCliRun } from "../_core-helpers.mts";
import { fetchHeadDeclaredKeys } from "./_head-declared-keys.mts";

const USAGE = "Usage: fetch-head-declared-keys.mjs --repo <owner/name> --pr <number> --head-sha <full sha>";

if (isDirectCliRun(import.meta.url)) {
  if (process.argv.includes("--help")) {
    console.log(USAGE);
    process.exit(0);
  }
  const { values } = parseArgs({
    options: { repo: { type: "string" }, pr: { type: "string" }, "head-sha": { type: "string" } },
    strict: false,
  });
  // Casts: the guard is truthiness only, and a valueless flag is `true`. fetchHeadDeclaredKeys validates
  // each value inside its `try`, so such a value yields the empty set.
  const declaredKeys = values.repo && values.pr && values["head-sha"]
    ? await fetchHeadDeclaredKeys({ repo: values.repo as string, pr: values.pr as string, headSha: values["head-sha"] as string })
    : [];
  console.log(JSON.stringify({ declaredKeys }));
}
