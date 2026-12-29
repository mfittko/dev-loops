#!/usr/bin/env node
/**
 * Check a `gh-wire-v<version>` tag before anything is built or published
 * (.github/workflows/gh-wire-release.yml). Run it in a full checkout of the tagged commit.
 * Only node: builtins and sibling scripts: the workflow runs it before any install.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isDirectCliRun } from "../lib/direct-run.mts";
import { resolveNpmDistTag } from "../lib/release-versions.mts";

const USAGE = `Usage: assert-gh-wire-release.mjs --tag <gh-wire-v<version>>
Passes when the tag version equals packages/gh-wire/package.json and HEAD is on an
allowed branch: a stable version on origin/main, a prerelease on origin/main or
origin/integration/v2. Exit 0 pass, 1 refusal/git failure, 2 usage.`;
const PREFIX = "gh-wire-v";

// Exit 0 of --is-ancestor is yes and 1 is no; anything else (missing ref, shallow clone) is no answer.
function headIsOn(branch) {
  const result = spawnSync("git", ["merge-base", "--is-ancestor", "HEAD", `refs/remotes/origin/${branch}`], { encoding: "utf8", timeout: 60_000 });
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  throw new Error(`cannot check whether HEAD is on origin/${branch}: ${result.error?.message ?? result.stderr.trim()}. Recovery: check out with full history (fetch-depth: 0) and run the workflow again; if the branch no longer exists, tag a commit of main.`);
}

function assertRelease(tag) {
  const retag = `Recovery: delete the tag (git push origin :refs/tags/${tag}; git tag -d ${tag}),`;
  if (!tag.startsWith(PREFIX)) throw new Error(`"${tag}" is not a gh-wire-v<version> tag. Recovery: push a tag of that form.`);
  const version = tag.slice(PREFIX.length);
  const manifest = JSON.parse(readFileSync("packages/gh-wire/package.json", "utf8")).version;
  if (version !== manifest) {
    throw new Error(`tag ${tag} differs from the version ${manifest} in packages/gh-wire/package.json. ${retag} then push ${PREFIX}${manifest}, or commit the version ${version} first and tag that commit.`);
  }
  if (resolveNpmDistTag(version) === "latest") {
    if (!headIsOn("main")) throw new Error(`stable ${tag} is not on main. ${retag} merge the commit into main and tag the merge commit.`);
  } else if (!headIsOn("main") && !headIsOn("integration/v2")) {
    throw new Error(`prerelease ${tag} is on neither main nor integration/v2. ${retag} merge the commit into one of them and tag the merge commit.`);
  }
  return `${tag} matches packages/gh-wire/package.json and is on an allowed branch.`;
}

function main(argv = process.argv.slice(2)) {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  if (argv.length !== 2 || argv[0] !== "--tag" || !argv[1]) {
    console.error(USAGE);
    return 2;
  }
  try {
    console.log(assertRelease(argv[1]));
    return 0;
  } catch (error) {
    console.error(`::error::${error.message}`);
    return 1;
  }
}

if (isDirectCliRun(import.meta.url)) {
  process.exitCode = main();
}
