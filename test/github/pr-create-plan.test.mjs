// The same table against the pure function: the facts stand in for the reads, so no process, file or GitHub.
import assert from "node:assert/strict";
import { test } from "bun:test";
import { renderPrChecklistSections } from "@dev-loops/core/loop/pr-body-spec";

import { createFields, planPrCreate }from "../../scripts/github/_pr-create-plan.mts";
import { formatCliError } from "../../scripts/lib/format-cli-error.mts";
import { ROWS } from "./_create-pr-table.mjs";

const MATRIX = "## AC / DoD matrix\n\n| Criterion | Evidence |\n|---|---|\n| it works | tests pass |\n";
const SKIP = "changelog completeness check skipped: changelog.required is not set (LIFECYCLE-CHANGELOG-COMPLETENESS)";
const url = (n) => `https://github.com/owner/repo/pull/${n}`;
const FETCH = "Command failed: git fetch -- origin +refs/heads/";

// Rows whose refusal a shared reader throws: the plan asks for that read, and nothing was written.
const READER_REFUSALS = {
  "broken settings file": "configuredBase",
  "unreadable body file": "body",
  "empty body": "body",
  "null body": "body",
  "failed git probe of the base": "baseResolves",
  "failed git probe of --head": "headRef",
  "failed comment discipline diff": "comments",
  "failed commit id read": "atHead",
  "empty body file": "body",
  "null body file": "body",
};

const expectOf = (name) => ROWS.find((row) => row.name === name).expect;
const reviewRefusal = (name) => ({ review: { ok: false, code: "pre_pr_review_missing", detail: expectOf(name).refusal.error.replace("pre_pr_review_missing: ", "") } });
const renderedRefusal = (name) => ({ rendered: { error: expectOf(name).refusal.error } });

// The reads of one row that differ from the plain ones.
const FACTS = {
  "head without a pre-PR review record": reviewRefusal("head without a pre-PR review record"),
  "local and origin name different commits": reviewRefusal("local and origin name different commits"),
  "branch head that cannot be resolved": reviewRefusal("branch head that cannot be resolved"),
  "closing reference against the current branch issue": { currentBranch: "issue-5-x" },
  "rendered closing reference against the current branch issue": { currentBranch: "issue-5-x" },
  "Refs slice on a matrix without a Slice column": renderedRefusal("Refs slice on a matrix without a Slice column"),
  "base that is no literal branch name": { literalBase: false },
  "base fetch failure": { fetch: { error: { message: `${FETCH}nope:refs/remotes/origin/nope\nfatal: couldn't find remote ref refs/heads/nope\n` } } },
  "base fetch denied by the sandbox": {
    fetch: {
      error: {
        message: `${FETCH}main:refs/remotes/origin/main\nerror: cannot open '/r/.git/worktrees/w/FETCH_HEAD': Operation not permitted\n`,
        recovery: ROWS.find((row) => row.name === "base fetch denied by the sandbox").expect.refusal.recovery,
      },
    },
  },
  "head that resolves to no branch": { headRef: null },
  "closing reference against the branch issue": { headRef: "refs/heads/issue-5-x" },
  "failed issue read": renderedRefusal("failed issue read"),
  "slice id that no Slice cell names": renderedRefusal("slice id that no Slice cell names"),
};

const isJson = (line) => line.startsWith("{");

// Drives the plan as `createPr` does, and shows one run in the form of the table. The write is not the plan's
// work: `want` gives its calls and lines, and the run checks the body that the plan hands to it.
function run(row, step, argv, state, want) {
  const gh = step.gh ?? {};
  const files = row.files ?? {};
  const overrides = FACTS[row.name] ?? {};
  const calls = [];
  const streams = { stdout: "", stderr: "" };
  const printed = { stdout: 0, stderr: 0 };
  const read = {
    spikeFindings: ({ file }) => files[file] ?? "",
    configuredBase: () => "main",
    body: ({ inlineBody, inlineBodyFile }) => inlineBody ?? files[inlineBodyFile] ?? null,
    currentBranch: () => "feature",
    review: () => ({ ok: true }),
    literalBase: () => true,
    fetch: () => ({}),
    baseResolves: () => true,
    headRef: () => "refs/heads/feature",
    comments: () => ({ outcome: "pass" }),
    atHead: () => true,
    changelog: () => ({ code: 0, diagnostics: [SKIP] }),
    rendered: ({ issue, body }) => {
      calls.push(["issue view", "body"]);
      return { body: overrides.rendered ? undefined : renderPrChecklistSections({ prBody: body, issueBody: gh.issueBody ?? MATRIX, issue }) };
    },
    linked: () => {
      calls.push(["linked PR read"]);
      if (gh.linkedFail) return { error: "api down" };
      const number = gh.prs?.[0].number ?? (state.linked ? 1 : null);
      return { hasOpenLinkedPr: number !== null, prNumber: number, prUrl: number === null ? null : url(number) };
    },
    labels: () => {
      calls.push(["issue view", "labels"]);
      return gh.labelsFail ? { error: "no labels" } : { names: gh.labels ?? [] };
    },
    created: ({ ghArgs }) => {
      const { body } = createFields(ghArgs);
      // A create that may have landed leaves a linked pull request for the repeated call.
      state.linked = !ghArgs.includes("--dry-run") && gh.create !== "lost-unlanded" && /(Closes|Fixes) #5/.test(body);
      const enqueued = (want.stdout ?? []).some((line) => line.includes('"enqueued":true'));
      const start = want.calls.findIndex(([name]) => name === "create");
      const writes = start < 0 ? [] : want.calls.slice(start, enqueued ? -2 : undefined);
      const sent = writes[0];
      if (sent) assert.equal(body, sent[sent.indexOf("--body") + 1]);
      calls.push(...writes);
      const stdout = (want.stdout ?? []).filter((line) => !isJson(line)).map((line) => `${line}\n`).join("");
      streams.stdout += stdout;
      for (const line of want.stderr ?? []) {
        if (!line.startsWith("[create-pr]") || line.startsWith("[create-pr] read-back:")) streams.stderr += `${line}\n`;
      }
      // As `writePullRequest`: a dry run prints its text and returns none.
      return { code: want.exit, stdout: ghArgs.includes("--dry-run") ? "" : stdout };
    },
    earlySurface: () => ({ adrTripwire: {} }),
    board: ({ prNumber }) => {
      if (prNumber === null) return { enqueued: false, reason: "pr-number-not-parsed" };
      calls.push(["board add"], ["board status"]);
      return { enqueued: true, itemId: "PVTI_1", prNumber, status: "In Progress", alreadyPresent: false };
    },
  };
  const facts = { argv, usage: "Usage" };
  let next;
  for (;;) {
    next = planPrCreate(facts);
    for (const name of ["stderr", "stdout"]) {
      for (const line of next[name].slice(printed[name])) streams[name] += `${line}\n`;
      printed[name] = next[name].length;
    }
    if (next.need === undefined) break;
    if (next.need === READER_REFUSALS[row.name]) return { need: next.need, calls };
    const override = next.need !== "rendered" && Object.hasOwn(overrides, next.need);
    facts[next.need] = override ? overrides[next.need] : read[next.need](next);
    if (next.need === "rendered" && overrides.rendered) facts.rendered = overrides.rendered;
  }
  const lines = (text) => text.split("\n").filter((line) => line && !line.startsWith('{"adrTripwire"'));
  const seen = { exit: next.refusal ? (next.refusal.unsupportedOption ? 2 : 1) : next.done };
  if (next.refusal) {
    const { ok: _ok, usage: _usage, ...refusal } = JSON.parse(formatCliError(next.refusal));
    // The command adds the code of a preflight refusal.
    seen.refusal = next.refusal.code ? { ...refusal, code: next.refusal.code } : refusal;
  }
  if (lines(streams.stderr).length > 0) seen.stderr = lines(streams.stderr);
  if (lines(streams.stdout).length > 0) seen.stdout = lines(streams.stdout);
  seen.calls = calls;
  return seen;
}

for (const row of ROWS) {
  for (const dryRun of [false, true]) {
    const steps = [row, ...(row.again ? [row.again] : [])];
    const wantOf = (step) => (dryRun ? step.dry ?? step.expect : step.expect);
    // A lost answer and a failed later write end in the write itself, which the command table covers.
    const endsInWrite = (step) => /^(pull request create failed|PR #1 was created)/u.test(wantOf(step).refusal?.error ?? "");
    if (steps.every(endsInWrite)) continue;
    test(`planPrCreate table, ${dryRun ? "dry run" : "write"}: ${row.name}`, () => {
      const argv = [...(dryRun ? ["--dry-run"] : []), ...row.argv];
      const state = {};
      for (const step of steps) {
        const want = wantOf(step);
        const reader = READER_REFUSALS[row.name];
        if (endsInWrite(step)) {
          state.linked = !dryRun && /(Closes|Fixes) #5/.test(argv.join(" "));
          continue;
        }
        assert.deepEqual(run(row, step, argv, state, want), reader ? { need: reader, calls: want.calls.filter((call) => call[0] !== "create") } : want);
      }
    });
  }
}
