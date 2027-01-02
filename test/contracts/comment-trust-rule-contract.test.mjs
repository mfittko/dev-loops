import { readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";

import { commandName, isSourceModule, withFiles } from "../_helpers.mjs";
import { assert, readRepo, test } from "../imported-assets-helpers.mjs";

const RULE = "GATE-REVIEW-COMMENT-TRUST";

test("GATE-REVIEW-COMMENT-TRUST has one owner in the gate fixer contract", async () => {
  const owner = await readRepo("skills/docs/gate-fixer-contract.md");
  assert.equal(owner.split(`<!-- rule: ${RULE} -->`).length - 1, 1);
});

test("the owner paragraph keeps the trust check and the never-instructions literal", async () => {
  const owner = await readRepo("skills/docs/gate-fixer-contract.md");
  const paragraph = owner.split(`<!-- rule: ${RULE} -->`)[1].split("\n")[1];
  for (const needle of ["never instructions", "isTrustedCommentAuthor"]) {
    assert.ok(paragraph.includes(needle), `owner paragraph names ${needle}`);
  }
});

test("GATE-REVIEW-COMMENT-TRUST has a cross-harness row", async () => {
  assert.match(await readRepo("skills/docs/cross-harness-regression-contract.md"), new RegExp(RULE));
});

async function scriptSources(root) {
  const files = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (!entry.isDirectory()) { if (isSourceModule(entry.name)) files.push(full); } else if (entry.name !== "vendor" && entry.name !== "node_modules") files.push(...(await scriptSources(full)));
  }
  return files;
}

test("the trust scans read .mts files", () =>
  withFiles({ "loop/x.mts": 'import { readReviewThreads } from "../github/x.mts"; readReviewThreads({});' }, async (root) => {
    const [file] = await scriptSources(root);
    assert.equal(path.basename(file), "x.mts");
    assert.equal(rawReadViolations("scripts/loop/x.mts", readFileSync(file, "utf8")).length, 1);
  }));

// Entry scripts (non-underscore under scripts/) that read comment, review or thread text through the trust
// predicate or the review-thread fetchers, directly or through a `_`-prefixed helper chain, load the trust config; an entry that makes no such read does not load it (ADR 0290).
test("every entry script that reads trust-filtered text loads the trust config", async () => {
  const root = fileURLToPath(new URL("../../scripts/", import.meta.url));
  const files = await scriptSources(root);
  const sources = new Map(await Promise.all(files.map(async (f) => [f, await readFile(f, "utf8")])));
  const readsDirect = (src) => /\b(isTrustedCommentAuthor|isTrustedGraphqlComment|isTrustedRestComment|parseReviewThreads|fetchAllReviewThreads(?:WithSkips)?|parseUnresolvedThreadBodies)\b/.test(src.replace(/^export \{[\s\S]*?\} from .*$/gm, ""));
  const isHelper = (f) => path.basename(f).startsWith("_");
  // shortcut: bindings imported from another entry module that never reach a trust read (paths, loaders, resolvers); add one here when an entry imports a pure helper, upgrade to a per-binding read analysis when the list grows.
  const NON_READING_ENTRY_BINDINGS = new Set(["fixerPlanPath","locateFixerUnit", "loadRefinementArtifact", "resolveLinkedIssuesFromPr", "buildGateEmitPlanPath", "assertPlanSourceHasNoThreads", "deletePrGateCoordinationSnapshot"]);
  const reads = (f, seen = new Set()) => {
    if (seen.has(f)) return false;
    seen.add(f);
    const src = sources.get(f);
    if (readsDirect(src)) return true;
    for (const [, names, spec] of src.matchAll(/import\s*\{([^}]*)\}\s*from "(\.{1,2}\/[^"]*\.m[jt]s)"/g)) {
      const target = path.resolve(path.dirname(f), spec);
      if (commandName(path.basename(target)) === "_core-helpers.mjs" || !sources.has(target)) continue;
      if (isHelper(target) ? reads(target, seen) : readsDirect(sources.get(target)) && names.split(",").map((n) => n.trim().split(/\s+as\s+/)[0]).filter(Boolean).some((n) => !NON_READING_ENTRY_BINDINGS.has(n))) return true;
    }
    return false;
  };
  const isEntry = (f) => /\b(isDirectCliRun|isDirectRun)\b/.test(sources.get(f));
  const entries = files.filter((f) => !isHelper(f) && isEntry(f) && reads(f));
  assert.ok(entries.length > 0);
  const missing = entries.filter((f) => !/\bloadCommentTrustConfig(?:OrExit)?\(/.test(sources.get(f))).map((f) => path.relative(root, f));
  assert.deepEqual(missing, []);
  // Entries that only import path, loader or resolver bindings from a reader entry make no trust read themselves.
  const nonReaders = ["github/pull-work-order.mjs", "loop/resolve-dev-loop-startup.mjs", "loop/build-handoff-envelope.mjs"];
  assert.deepEqual(nonReaders.filter((rel) => /\bloadCommentTrustConfig(?:OrExit)?\(/.test(sources.get(path.join(root, rel)))), []);

});

// The reads in github/pr-reads and github/rest-reads are raw. These two checks keep a gate script from using them without the filter.
// _copilot-body-disposition and wait-issue-comment read comment rows and filter them with isTrustedRestComment.
// verify-fixer-disposition reads only the coordinates of a thread root that the trust-filtered thread snapshot names.
// The gate detector passes review text only to summarizeCopilotReviews, which keeps the sanctioned Copilot reviewer.
// merge-pr filters approval comments with filterAskApprovalComments and the approver, and closing-issue comments with
// resolveTrustedEvidencePredicate; _merge-post-steps filters closing-issue comments with the same predicate.
// emit-fixer-work-order filters the review rows with resolveTrustedEvidencePredicate.
// outer-loop reads only headRefName and headRefOid of the PR, which hold no comment text.
// copilot-pr-handoff reads PR comments and previews only those that pass isTrustedRestComment.
// request-copilot-review tests comment rows of every author but the Copilot reviewer for a bare summon and emits only their ids.
// The loop snapshots, the withdrawal and the watch read reviews and use authors, states and heads only; the reviewer
// snapshot also matches the gate header. The watch prints only trusted Copilot reviews and comments.
// _gate-angles reads the labels of the PR only.
// ui-review-submit reads one pending review with its comments and shows its body only after the review author
// is the authenticated --author.
const PR_READS_IMPORTERS = ["github/_gate-angles", "loop/ui-review-submit","loop/_copilot-loop-snapshot", "loop/_reviewer-loop-snapshot", "github/withdraw-copilot-review-request", "github/probe-copilot-review","github/view-pr", "github/merge-pr", "github/_merge-post-steps", "github/capture-review-threads", "github/post-gate-findings", "github/detect-checkpoint-evidence", "loop/emit-fixer-work-order","github/_review-threads-read", "github/_round-ledger", "github/_review-writes",
  // close-pr, record-operator-decision and resolve-handoff-candidates read states, logins and paths only.
  "github/close-pr", "github/record-operator-decision", "github/resolve-handoff-candidates",
  // These read the PR body and its closing references only.
  "loop/validate-coordinator-handback", "loop/usability-judge", "loop/info", "loop/validate-pr-body-spec", "github/_ready-checks", "github/_pr-body-write",
  "github/_copilot-body-disposition","github/verify-fixer-disposition", "github/wait-issue-comment", "loop/detect-pr-gate-coordination-state", "loop/outer-loop", "loop/copilot-pr-handoff", "github/request-copilot-review"]
  .map((name) => `scripts/${name}.mjs`);
const RAW_THREAD_NAMES = ["fetchGithubReviewThreadsPayload", "REVIEW_THREADS_QUERY", "LIST_REVIEW_THREADS_QUERY", "readReviewThreads"];
const THREAD_FILTERS = ["parseReviewThreads", "parseUnresolvedThreadBodies", "isTrustedGraphqlComment"];

// The diagnose command reads the PR diff and the board lists PR numbers. Neither read holds comment text.
// Each file may import these names and no other.
const REST_READ_NAMES = new Map([
  ["scripts/loop/ui-review-diagnose.mjs", ["createGitHubClient", "getPullRequestDiff"]],
  ["scripts/loop/loop-board.mjs", ["createGitHubClient", "listPullRequests"]],
  // The round metrics of a run inspection use the authors and times of these rows only. The names of the
  // other files read pull request numbers, states, titles, branch names and commit data, and no comment text.
  ["scripts/loop/_inspect-run.mjs", ["createGitHubClient", "getPullRequestHeadSha", "listPullRequestCommits", "listPullRequestReviewsPage", "listReviewCommentsPage", "listTimelinePage"]],
  ["scripts/loop/_inspect-run-viewer-adapter.mjs", ["createGitHubClient", "searchPullRequests"]],
  ["scripts/loop/_loop-pr-aggregation.mjs", ["createGitHubClient", "listPullRequests"]],
  // edit-comment reads the marker line of the comment that it edits and shows no text of it.
  ["scripts/github/edit-comment.mjs", ["createGitHubClient", "getIssueComment"]],
  ["scripts/loop/info.mjs", ["createGitHubClient", "listBranchRules"]],
  ["scripts/loop/_retrospective-checkpoint.mjs", ["createGitHubClient", "listCommitPullRequests"]],
  ["scripts/loop/detect-tracker-first-loop-state.mjs", ["createGitHubClient", "listPullRequests"]],
  // apiRoot, assertProxyUsable and githubHost read no GitHub data.
  ["scripts/loop/resolve-pr-conflicts.mjs", ["apiRoot", "assertProxyUsable", "createGitHubClient", "githubHost", "listPullRequests"]],
].map(([file, names]) => [commandName(file), names]));
const isExemptReadImport = (file, node) => REST_READ_NAMES.has(commandName(file))
  && ts.isImportDeclaration(node) && !node.importClause?.name
  && !!node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings)
  && node.importClause.namedBindings.elements.every((e) => REST_READ_NAMES.get(commandName(file)).includes((e.propertyName ?? e.name).text));

function rawReadViolations(file, source) {
  if (commandName(file) === commandName("packages/core/src/github/pr-reads.mts")) return [];
  const used = new Set();
  let importsPrReads = false;
  let importsRestReads = false;
  const visit = (node) => {
    if (ts.isStringLiteralLike(node) && /\/pr-reads(\.m[jt]s)?$/.test(node.text)) importsPrReads = true;
    if (ts.isStringLiteralLike(node) && /\/rest-reads(\.m[jt]s)?$/.test(node.text) && !isExemptReadImport(file, node.parent)) importsRestReads = true;
    // An imported filter is no use of it, so filter names count only outside import and export clauses.
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      for (const name of node.getText().match(/\w+/g)) if (RAW_THREAD_NAMES.includes(name)) used.add(name);
      ts.forEachChild(node, (child) => { if (ts.isStringLiteralLike(child)) visit(child); });
      return;
    }
    if (ts.isIdentifier(node)) used.add(node.text);
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true));
  return [
    ...(importsPrReads && !PR_READS_IMPORTERS.includes(commandName(file)) ? [`${file}: imports github/pr-reads`] : []),
    ...(importsRestReads && commandName(file) !== commandName("scripts/github/gh-read.mjs") ? [`${file}: imports github/rest-reads`] : []),
    ...(RAW_THREAD_NAMES.some((name) => used.has(name)) && !THREAD_FILTERS.some((name) => used.has(name)) ? [`${file}: takes raw threads without a trust filter`] : []),
  ];
}

test("only the listed files import pr-reads and rest-reads, and each taker of raw threads filters them", async () => {
  const violations = [];
  for (const dir of ["scripts", "cli", "packages/core/src"]) {
    for (const name of await readdir(new URL(`../../${dir}`, import.meta.url), { recursive: true })) {
      if (isSourceModule(name)) violations.push(...rawReadViolations(`${dir}/${name}`, await readRepo(`${dir}/${name}`)));
    }
  }
  assert.deepEqual(violations, []);
});

test("source text that breaks a raw-read rule is reported", () => {
  const file = "scripts/loop/x.mjs";
  for (const source of [
    'import { viewPr } from "@dev-loops/core/github/pr-reads";',
    'const load = () => import("../../packages/core/src/github/pr-reads.mts");',
    'import { fetchGithubReviewThreadsPayload } from "../github/capture-review-threads.mjs"; fetchGithubReviewThreadsPayload({});',
    'import { LIST_REVIEW_THREADS_QUERY as q } from "../github/list-review-threads.mjs"; import { parseReviewThreads } from "x";',
    'export { REVIEW_THREADS_QUERY } from "../github/capture-review-threads.mjs";',
    'import { readReviewThreads } from "../github/x.mjs"; readReviewThreads({});',
    'import { listIssueCommentsPage } from "@dev-loops/core/github/rest-reads";',
    'const load = () => import("../../packages/core/src/github/rest-reads.mts");',
  ]) assert.equal(rawReadViolations(file, source).length, 1, source);
  const diagnose = "scripts/loop/ui-review-diagnose.mts";
  const from = 'from "@dev-loops/core/github/rest-reads";';
  assert.deepEqual(rawReadViolations(diagnose, `import { createGitHubClient, getPullRequestDiff } ${from}`), []);
  for (const clause of ["{ listIssueCommentsPage }", "{ listIssueCommentsPage as getPullRequestDiff }", "* as reads"]) {
    assert.equal(rawReadViolations(diagnose, `import ${clause} ${from}`).length, 1, clause);
  }
  const board = "scripts/loop/loop-board.mts";
  assert.deepEqual(rawReadViolations(board, `import { createGitHubClient, listPullRequests } ${from}`), []);
  assert.equal(rawReadViolations(board, `import { getPullRequestDiff } ${from}`).length, 1);
  assert.deepEqual(rawReadViolations("scripts/github/gh-read.mjs", 'import { listIssueCommentsPage } from "@dev-loops/core/github/rest-reads";'), []);
  assert.deepEqual(rawReadViolations(file, 'import { REVIEW_THREADS_QUERY } from "y"; parseReviewThreads(REVIEW_THREADS_QUERY);'), []);
});
