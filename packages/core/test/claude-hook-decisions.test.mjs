import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "bun:test";

import { decideBashGate as decide, isIndexedEmitterVerdict, decideJudgeWriteGuard, decideWriteGuard, decideCoordinatorWriteGuard, decideSubagentStopGuard, decideWorktreeCheckoutGuard, WORKTREE_CHECKOUT_GUARD_OVERRIDE_ENV, normalizeAgentType, decideFixerWriteGuard, decideWorkerWriteGuard, decideAgentDispatch, isFixerPullAttempt, judgeVerdictRoot, parseSanctionedPullLine, isRootPullLineWithIndexEntry } from "../src/claude/hook-decisions.mjs";
import { shellWriteTargets } from "../src/loop/bash-command-classify.mjs";
import { withHookMarker } from "../src/loop/bash-gate-decisions.mjs";
import { DISPATCH_POINTER_MAX_BYTES as CORE_DISPATCH_POINTER_MAX_BYTES } from "../src/loop/work-order-digest.mjs";
import { DISPATCH_POINTER_MAX_BYTES, buildDispatchPointer } from "../../../scripts/github/_work-order-protocol.mts";

const TARGET = "mfittko/dev-loops";

test("implementation workers need their own pull pointer and a grant for the target branch", () => {
  const checkouts = [{ root: "/repo", branch: "main" }, { root: "/repo/work", branch: "topic" }];
  for (const [agentType, prefix] of [["developer", "d"], ["docs", "w"], ["quality", "q"]]) {
    const params = { agentType, checkouts, targetPath: "/repo/work/source.mjs" };
    const dispatch = { callerAgentType: "dev-loop", targetAgentType: agentType };
    assert.equal(decideAgentDispatch({ ...dispatch, prompt: "Read this prose brief" }).decision, "deny");
    const prompt = buildDispatchPointer({ workOrderRef: `${agentType}:ref`, executionIdentity: `${prefix}1-0123abcd` });
    assert.equal(decideAgentDispatch({ ...dispatch, prompt }).decision, "allow");
    assert.match(decideWorkerWriteGuard(params).reason, /WORKER_NO_GRANT/);
    assert.equal(decideWorkerWriteGuard({ ...params, grants: [{ branch: "other" }] }).decision, "deny");
    assert.equal(decideWorkerWriteGuard({ ...params, grants: [{ branch: "topic" }] }).decision, "allow");
    assert.equal(decideWorkerWriteGuard({ ...params, symlinked: true, grants: [{ branch: "topic" }] }).decision, "deny");
    assert.equal(decideWorkerWriteGuard({ ...params, targetPath: "/repo/tmp/worker-work-orders/x", grants: [{ branch: "main" }] }).decision, "deny");
    assert.equal(decideWorkerWriteGuard({ ...params, targetPath: "/outside/report" }).decision, "allow");
    const external = `otherplugin:${agentType}`;
    assert.equal(decideAgentDispatch({ ...dispatch, targetAgentType: external, prompt: "External role procedure" }).decision, "allow");
    assert.equal(decideWorkerWriteGuard({ ...params, agentType: external }).decision, "allow");
    assert.equal(decideWorkerWriteGuard({ ...params, agentType: `dev-loops:${agentType}` }).decision, "deny");
  }
});

test("worker template lookup accepts only the sanctioned role argument form", () => {
  const script = "scripts/github/pull-work-order.mjs";
  const launcher = `dev-loops-run ${script}`;
  const root = indexedRoot(mkdtempSync(path.join(tmpdir(), "worker-root-pull-")));
  const rooted = `dev-loops-run --repo-root ${root} ${script}`;
  for (const command of [
    `${launcher} --role developer`, `${launcher} --role developer d1-0123abcd`, `${launcher} d1-0123abcd`,
    `${rooted} --role developer`, `${rooted} --role judge ${ROOT_ID}`, `${rooted} ${ROOT_ID}`,
    `rg -- '--role' ${script}`, `echo '${launcher} "--role" developer'`,
    `node --check ${script}`, `node -c ${script}`, `node other.mjs ${script}`,
    `node --conditions=development --check ${script}`,
    `node --require=./setup.mjs --check ${script}`,
    `dev-loops-run --repo-root "${root}" scripts/other.mjs ${script}`,
    `bun run other.mjs ${script}`,
    `node --require ./setup.mjs other.mjs ${script}`,
  ]) {
    assert.equal(decideBashGate({ agentType: "developer", command }).decision, "allow", command);
  }
  for (const command of [
    ...["--role=developer", "--role='developer'", "--role 'developer'", '"--role" developer',
      "'--role' developer", '"--role=developer"', "'--ro'le dev'elo'per",
      String.raw`--r\ole developer`, String.raw`$'--r\x6fle' developer`].map((args) => `${launcher} ${args}`),
    `dev-loops-run '${script}' "--role" developer`,
    `dev-loops-run scripts/github/pull-'work-order'.mjs --role developer`,
    `dev-loops-run --repo-root /absolute "${script}" '--role=developer'`,
    `dev-loops-run "--repo-root" "${root}" ${script} --role developer`,
    `dev-loops-run --repo-root="${root}" ${script} --role developer`,
    `node ./${script} --role developer`,
    `${launcher} "d1-0123abcd"`,
    `${launcher} "$id"`,
    `env node --no-warnings ${script} "$id"`,
    `node $flags ${script} "$id"`,
    `node --require ./setup.mjs ${script} "$id"`,
    `node --conditions=development ${script} "$id"`,
    `node --require=./setup.mjs ${script} "$id"`,
    `node --require=./${script} --check other.mjs`,
    `bun run ${script} "$id"`,
    `dev-loops-run 2>/dev/null ${script} "$id"`,
    `dev-loops-run --repo-root "/root with spaces" ${script} "$id"`,
    `echo $(${launcher} "--role" developer)`,
    `echo \`${launcher} "--role" developer\``,
    `bash -lc '${launcher} "--role" developer'`,
    `eval '${launcher} "--role" developer'`,
  ]) {
    assert.match(decideBashGate({ agentType: "developer", command }).reason, /WORKER_PULL_LINE/, command);
  }
});

// The hook reads the root pull line's index entry and passes it in.
const decideBashGate = (facts) => decide({ ...facts, rootPullIndexed: isRootPullLineWithIndexEntry(facts.command) });

// The judge's root form of the pull line: allowed only for a safe root that holds the execution index entry.
const ROOT_ID = "j1-0123abcd";
const rootPull = (root, id = ROOT_ID) => `dev-loops-run --repo-root ${root} scripts/github/pull-work-order.mjs ${id}`;
const indexedRoot = (parent, name = "root") => {
  const root = path.join(parent, name);
  mkdirSync(path.join(root, "tmp", "work-order-executions"), { recursive: true });
  writeFileSync(path.join(root, "tmp", "work-order-executions", `${ROOT_ID}.json`), "{}");
  return root;
};

test("decideBashGate lets the judge run the root pull form with an index entry, and the plain line", () => {
  const root = indexedRoot(mkdtempSync(path.join(tmpdir(), "root-pull-")));
  assert.equal(decideBashGate({ command: rootPull(root), agentType: "judge" }).decision, "allow");
  assert.equal(decide({ command: rootPull(root), agentType: "judge" }).decision, "deny", "without the file fact the root form is denied");
  assert.equal(decideBashGate({ command: `dev-loops-run scripts/github/pull-work-order.mjs ${ROOT_ID}`, agentType: "judge" }).decision, "allow");
  const check = `dev-loops-run scripts/loop/check-judge-decision.mjs --file ${root}/tmp/gate-judge/o-r/pr-1/draft_gate-abc/${ROOT_ID}/judge-verdict.json`;
  assert.equal(decideBashGate({ command: check, agentType: "judge" }).decision, "allow");
});

test("decideBashGate denies every other root pull form for the judge with JUDGE_READ_BOUNDARY", () => {
  const parent = mkdtempSync(path.join(tmpdir(), "root-pull-"));
  const root = indexedRoot(parent);
  const spaced = indexedRoot(parent, "a b");
  const bare = path.join(parent, "bare");
  mkdirSync(bare);
  const dirEntry = path.join(parent, "dirEntry");
  mkdirSync(path.join(dirEntry, "tmp", "work-order-executions", `${ROOT_ID}.json`), { recursive: true });
  const commands = [
    rootPull(dirEntry), // the index entry path is a directory
    rootPull(spaced), // a character outside the safe pattern
    rootPull(`${root}/../root`), // a `..` segment
    rootPull(indexedRoot(parent, "round..copy")), // `..` inside a name, which the decision check line denies too
    rootPull("relative/root"), // a relative root
    rootPull(bare), // a safe root with no index entry
    `${rootPull(root)}; id`, // chaining
    `${rootPull(root)} > out.txt`, // redirection
  ];
  for (const command of commands) {
    const d = decideBashGate({ command, agentType: "judge" });
    assert.equal(d.decision, "deny", command);
    assert.match(d.reason, /JUDGE_READ_BOUNDARY/);
    assert.match(d.reason, /--repo-root <root>/);
  }
});

// ---------------------------------------------------------------------------
// decideBashGate
// ---------------------------------------------------------------------------

test("decideBashGate allows non-gated commands", () => {
  assert.equal(decideBashGate({ command: "npm test", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET }).decision, "allow");
  assert.equal(decideBashGate({ command: "gh pr list", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET }).decision, "allow");
});

test("decideBashGate denies git stash on the target repo (refs/stash is shared across worktrees)", () => {
  const d = decideBashGate({ command: "git stash", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET });
  assert.equal(d.decision, "deny");
  assert.match(d.reason, /git stash blocked/);
  assert.match(d.reason, /refs\/stash is shared/);
});

test("decideBashGate passes the policy-hook marker line through unchanged", () => {
  const d = decideBashGate({ command: "git stash", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET });
  assert.equal(d.reason.split("\n").at(-1), "policy-hook: WORKTREE-NO-STASH; compliant form: use `git diff`, a patch file or a scratch worktree");
});

test("decideBashGate allows git stash off the target repo", () => {
  assert.equal(decideBashGate({ command: "git stash pop", repoSlug: "someone/else", inManagedContext: true, managedRepoSlug: TARGET }).decision, "allow");
  assert.equal(decideBashGate({ command: "git stash pop", repoSlug: null, inManagedContext: true, managedRepoSlug: TARGET }).decision, "allow");
});

test("decideBashGate denies git stash behind env-assignment/wrapper/path/git-option prefixes", () => {
  assert.equal(decideBashGate({ command: "GIT_DIR=.git git stash", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET }).decision, "deny");
  assert.equal(decideBashGate({ command: "command git stash", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET }).decision, "deny");
  assert.equal(decideBashGate({ command: "/usr/bin/git stash", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET }).decision, "deny");
  assert.equal(decideBashGate({ command: "git -C /tmp stash", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET }).decision, "deny");
  assert.equal(decideBashGate({ command: "git -c foo=bar stash pop", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET }).decision, "deny");
});

test("decideBashGate denies ungated gh pr ready in the target repo", () => {
  const d = decideBashGate({ command: "gh pr ready 17", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, gatePassed: false });
  assert.equal(d.decision, "deny");
  assert.match(d.reason, /readiness checks did not pass/);
  assert.match(d.reason, /#17/);
});

// Raw `gh pr merge` is forbidden outright — only the wrapper is sanctioned. A direct
// merge must never bypass the wrapper's mandatory approver / merge-class / fresh-approval checks.
test("decideBashGate denies a raw gh pr merge in the target repo", () => {
  const d = decideBashGate({ command: "gh pr merge 1 --squash", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, gatePassed: false });
  assert.equal(d.decision, "deny");
  assert.match(d.reason, /gh pr merge is forbidden/);
  assert.match(d.reason, /--pr 1\b/);
});

// issue #1939: raw `gh pr merge` is forbidden — the interception deny directs the caller to the
// sanctioned wrapper so a flagged raw merge names its replacement.
test("decideBashGate deny for a raw merge points to the merge-pr.mjs wrapper", () => {
  const d = decideBashGate({ command: "gh pr merge 1 --squash", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, gatePassed: false });
  assert.equal(d.decision, "deny");
  assert.match(d.reason, /scripts\/github\/merge-pr\.mjs/);
  assert.match(d.reason, /--human-approved-by/);
});

// #1172: PreToolUse blocks pre-execution, so a compound write+merge command never runs the write —
// the ledger looks like it "vanished". Hint the split when the command also writes gate evidence.
test("decideBashGate hints the write/merge split when the compound command also writes gate evidence", () => {
  const d = decideBashGate({
    command: "node scripts/loop/write-gate-findings-log.mjs --pr 1 && gh pr merge 1 --squash",
    repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET,
    gatePassed: false,
  });
  assert.equal(d.decision, "deny");
  assert.match(d.reason, /gh pr merge is forbidden/);
  assert.match(d.reason, /hooks evaluate before the command runs/);

  const d2 = decideBashGate({
    command: "node scripts/github/upsert-checkpoint-verdict.mjs --pr 1 && gh pr merge 1",
    repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET,
    gatePassed: false,
  });
  assert.equal(d2.decision, "deny");
  assert.match(d2.reason, /hooks evaluate before the command runs/);
});

test("decideBashGate keeps the standard message for a bare gh pr merge (no evidence write)", () => {
  const d = decideBashGate({ command: "gh pr merge 1 --squash", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, gatePassed: false });
  assert.equal(d.decision, "deny");
  assert.match(d.reason, /gh pr merge is forbidden/);
  assert.doesNotMatch(d.reason, /hooks evaluate before the command runs/);
});

test("decideBashGate denies a raw gh pr merge even when pre-merge evidence passed (forbidden outright)", () => {
  const d = decideBashGate({ command: "gh pr merge 1 --squash", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, gatePassed: true });
  assert.equal(d.decision, "deny");
  assert.match(d.reason, /gh pr merge is forbidden/);
  assert.match(d.reason, /merge-pr\.mjs/);
});

test("decideBashGate passes through gh pr merge for a non-target --repo", () => {
  assert.equal(
    decideBashGate({ command: "gh pr merge --repo other/repo 1", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, gatePassed: false }).decision,
    "allow",
  );
});

test("decideBashGate passes through gh pr merge outside the target repo", () => {
  assert.equal(
    decideBashGate({ command: "gh pr merge 1 --squash", repoSlug: "someone/else", inManagedContext: true, managedRepoSlug: TARGET, gatePassed: false }).decision,
    "allow",
  );
});

// Copilot review findings: compound command bypasses must be blocked.
test("decideBashGate denies gh pr merge in a later compound segment", () => {
  const d = decideBashGate({ command: "echo ok && gh pr merge 1 --squash", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, gatePassed: false });
  assert.equal(d.decision, "deny");
  assert.match(d.reason, /gh pr merge is forbidden/);
});

test("decideBashGate applies the stricter merge gate when both ready and merge appear", () => {
  // gh pr ready && gh pr merge — the merge verb (forbidden outright) is the stricter deny.
  const d = decideBashGate({ command: "gh pr ready 1 && gh pr merge 1", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, gatePassed: false });
  assert.equal(d.decision, "deny");
  assert.match(d.reason, /gh pr merge is forbidden/);
});

test("decideBashGate denies gh pr merge when PR number cannot be determined", () => {
  const d = decideBashGate({ command: "gh pr merge --squash", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, gatePassed: false });
  assert.equal(d.decision, "deny");
  assert.match(d.reason, /could not determine the PR number/);
});

test("decideBashGate denies a raw gh pr merge and still surfaces a gate error", () => {
  const d = decideBashGate({ command: "gh pr merge 42", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, gateError: "could not run the gate guard script" });
  assert.equal(d.decision, "deny");
  assert.match(d.reason, /gh pr merge is forbidden/);
  assert.match(d.reason, /gate evidence check also failed/);
});

test("decideBashGate allows gh pr ready when the draft gate passed", () => {
  assert.equal(decideBashGate({ command: "gh pr ready 17", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, gatePassed: true }).decision, "allow");
});

test("decideBashGate passes through when not in the target repo", () => {
  assert.equal(decideBashGate({ command: "gh pr ready 17", repoSlug: "someone/else", inManagedContext: true, managedRepoSlug: TARGET, gatePassed: false }).decision, "allow");
  assert.equal(decideBashGate({ command: "gh pr ready 17", repoSlug: null, inManagedContext: true, managedRepoSlug: TARGET, gatePassed: false }).decision, "allow");
});

test("decideBashGate passes through an explicit non-target --repo", () => {
  assert.equal(
    decideBashGate({ command: "gh pr ready --repo other/repo 1", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, gatePassed: false }).decision,
    "allow",
  );
});

// --- per-segment scoping: a proven-foreign leading segment must not shield a later managed
// gh pr merge/ready segment (#2193) ---

test("decideBashGate denies a later managed gh pr merge segment behind a proven-foreign leading one", () => {
  const d = decideBashGate({
    command: "gh pr merge --repo other/x 1 && gh pr merge 2",
    repoSlug: TARGET,
    inManagedContext: true,
    managedRepoSlug: TARGET,
    gatePassed: false,
  });
  assert.equal(d.decision, "deny");
  assert.match(d.reason, /gh pr merge is forbidden/);
});

test("decideBashGate denies a later managed gh pr ready segment behind a proven-foreign leading one", () => {
  const d = decideBashGate({
    command: "gh pr ready --repo other/x 1 && gh pr ready 2",
    repoSlug: TARGET,
    inManagedContext: true,
    managedRepoSlug: TARGET,
    gatePassed: false,
  });
  assert.equal(d.decision, "deny");
});

test("decideBashGate passes through when every gh pr merge segment is proven foreign", () => {
  assert.equal(
    decideBashGate({
      command: "gh pr merge --repo other/x 1 && gh pr merge --repo other/y 2",
      repoSlug: TARGET,
      inManagedContext: true,
      managedRepoSlug: TARGET,
      gatePassed: false,
    }).decision,
    "allow",
  );
});

test("decideBashGate fails closed when the managed slug is unresolvable and a segment lacks an explicit repo", () => {
  // A foreign-looking first segment must not shield a later managed one when the managed slug
  // can't be resolved — that segment can't be proven foreign, so the whole command stays gated.
  const d = decideBashGate({
    command: "gh pr merge --repo other/x 1 && gh pr merge 2",
    repoSlug: null,
    inManagedContext: true,
    managedRepoSlug: null,
    gatePassed: false,
  });
  assert.equal(d.decision, "deny");
});

// --- standalone `&` (async/background operator) must also be a segment boundary, closing the
// same shielding gap the `&&` tests above cover (Copilot review follow-up, #2193) ---

test("decideBashGate denies a later managed gh pr merge segment behind a proven-foreign leading one joined by &", () => {
  const d = decideBashGate({
    command: "gh pr merge --repo other/x 1 & gh pr merge 2",
    repoSlug: TARGET,
    inManagedContext: true,
    managedRepoSlug: TARGET,
    gatePassed: false,
  });
  assert.equal(d.decision, "deny");
  assert.match(d.reason, /gh pr merge is forbidden/);
});

test("decideBashGate denies a later managed gh pr ready segment behind a proven-foreign leading one joined by &", () => {
  const d = decideBashGate({
    command: "gh pr ready --repo other/x 1 & gh pr ready 2",
    repoSlug: TARGET,
    inManagedContext: true,
    managedRepoSlug: TARGET,
    gatePassed: false,
  });
  assert.equal(d.decision, "deny");
});

test("decideBashGate passes through when every &-joined gh pr merge segment is proven foreign", () => {
  assert.equal(
    decideBashGate({
      command: "gh pr merge --repo other/x 1 & gh pr merge --repo other/y 2",
      repoSlug: TARGET,
      inManagedContext: true,
      managedRepoSlug: TARGET,
      gatePassed: false,
    }).decision,
    "allow",
  );
});

test("decideBashGate denies raw gh pr create in the target repo", () => {
  const d = decideBashGate({ command: "gh pr create --title x --body y", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET });
  assert.equal(d.decision, "deny");
  assert.match(d.reason, /gh pr create blocked/);
  assert.match(d.reason, /dev-loops-run --repo-root <checkout> cli\/index\.mjs pr create/);
});

test("decideBashGate denies raw gh pr create --draft too (wrapper is the only path)", () => {
  // Even an explicit --draft must route through the wrapper (it also self-assigns).
  const d = decideBashGate({ command: "gh pr create --draft --fill", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET });
  assert.equal(d.decision, "deny");
});

test("decideBashGate denies gh pr create in a later compound segment", () => {
  const d = decideBashGate({ command: "git push && gh pr create --fill", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET });
  assert.equal(d.decision, "deny");
  assert.match(d.reason, /gh pr create blocked/);
});

test("decideBashGate denies gh pr create hidden behind newline/env/wrapper/path bypasses", () => {
  assert.equal(decideBashGate({ command: "echo hi\ngh pr create --fill", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET }).decision, "deny");
  assert.equal(decideBashGate({ command: "GH_TOKEN=x gh pr create --fill", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET }).decision, "deny");
  assert.equal(decideBashGate({ command: "command gh pr create", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET }).decision, "deny");
  assert.equal(decideBashGate({ command: "/usr/bin/gh pr create", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET }).decision, "deny");
  // shared root cause: ready reached via a newline is also gated
  assert.equal(decideBashGate({ command: "echo hi\ngh pr ready 5", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, gatePassed: false }).decision, "deny");
});

test("decideBashGate allows the create-pr.mjs wrapper (not a raw gh pr create)", () => {
  assert.equal(
    decideBashGate({ command: "node scripts/github/create-pr.mjs --title x --fill", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET }).decision,
    "allow",
  );
  // wrapper still passes through even with a leading env assignment
  assert.equal(
    decideBashGate({ command: "GH_TOKEN=x node scripts/github/create-pr.mjs --fill", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET }).decision,
    "allow",
  );
});

test("decideBashGate passes through gh pr create outside the target repo", () => {
  assert.equal(decideBashGate({ command: "gh pr create --fill", repoSlug: "someone/else", inManagedContext: true, managedRepoSlug: TARGET }).decision, "allow");
  assert.equal(decideBashGate({ command: "gh pr create --fill", repoSlug: null, inManagedContext: true, managedRepoSlug: TARGET }).decision, "allow");
});

test("decideBashGate passes through gh pr create with an explicit non-target --repo", () => {
  assert.equal(
    decideBashGate({ command: "gh pr create --repo other/repo --fill", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET }).decision,
    "allow",
  );
  // From any cwd, an explicit non-target repo stays out of our concern.
  assert.equal(
    decideBashGate({ command: "gh pr create --repo other/repo --fill", repoSlug: null, inManagedContext: true, managedRepoSlug: TARGET }).decision,
    "allow",
  );
});

test("decideBashGate denies gh pr create --repo targeting the repo regardless of cwd (#1047)", () => {
  // Explicit --repo at the target still opens a ready PR bypassing the draft-first wrapper,
  // even run from outside the repo (repoSlug null or a non-target repo).
  const outside = decideBashGate({ command: `gh pr create --repo ${TARGET} --fill`, repoSlug: null, inManagedContext: true, managedRepoSlug: TARGET });
  assert.equal(outside.decision, "deny");
  assert.match(outside.reason, /gh pr create blocked/);
  assert.equal(
    decideBashGate({ command: `gh pr create --repo ${TARGET} --fill`, repoSlug: "someone/else", inManagedContext: true, managedRepoSlug: TARGET }).decision,
    "deny",
  );
});

test("decideBashGate evaluates each gh pr create segment's scope (multi-create bypass)", () => {
  // The bypass: a leading out-of-scope create must not shield a later in-scope raw create.
  const bypass = decideBashGate({ command: "gh pr create --repo other/repo && gh pr create --fill", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET });
  assert.equal(bypass.decision, "deny");
  assert.match(bypass.reason, /gh pr create blocked/);
  // Reverse order — the in-scope create leads — also denies.
  assert.equal(
    decideBashGate({ command: "gh pr create --fill && gh pr create --repo other/repo", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET }).decision,
    "deny",
  );
  // Every create segment carries an explicit non-target --repo → none in scope even when
  // cwd is the target, so this passes through (locks the per-segment semantics).
  assert.equal(
    decideBashGate({ command: "gh pr create --repo other/repo && gh pr create --repo another/repo", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET }).decision,
    "allow",
  );
});

// --- subagent-scoped external-write guard (#1051) ---

const SUB = "dev-loop"; // any non-null agent_type = subagent context

test("decideBashGate denies raw gh issue create from a subagent on the target repo with the terminal stop", () => {
  const d = decideBashGate({ command: "gh issue create --title x --body y", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, agentType: SUB });
  assert.equal(d.decision, "deny");
  assert.match(d.reason, /stop: escalate; SUBAGENT_EXTERNAL_WRITE/);
});

test("decideBashGate denies raw gh issue create from the MAIN agent (agentType null) through RAW-GH-WRAPPER-ONLY", () => {
  const d = decideBashGate({ command: "gh issue create --title x --body y", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET });
  assert.equal(d.decision, "deny");
  assert.match(d.reason, /RAW-GH-WRAPPER-ONLY/);
  assert.equal(
    decideBashGate({ command: "gh issue create --title x", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, agentType: null }).decision,
    "deny",
  );
});

test("decideBashGate denies raw gh issue/pr comment from a subagent on the target repo", () => {
  assert.equal(
    decideBashGate({ command: "gh issue comment 5 --body hi", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, agentType: SUB }).decision,
    "deny",
  );
  assert.equal(
    decideBashGate({ command: "gh pr comment 5 --body hi", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, agentType: SUB }).decision,
    "deny",
  );
});

test("decideBashGate denies raw gh issue edit from a subagent on the target repo", () => {
  assert.equal(
    decideBashGate({ command: "gh issue edit 5 --body-file x", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, agentType: SUB }).decision,
    "deny",
  );
});

test("decideBashGate denies raw gh issue edit and create with a non-target --repo for the main agent and a subagent", () => {
  for (const agentType of [null, SUB]) {
    for (const command of ["gh issue edit 5 --repo other/repo --body-file x", "gh issue create --repo other/repo --title x"]) {
      const d = decideBashGate({ command, repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, agentType });
      assert.equal(d.decision, "deny", `${agentType} ${command}`);
      // A subagent's raw issue create stops terminally for every repo.
      const expected = agentType && command.startsWith("gh issue create") ? /SUBAGENT_EXTERNAL_WRITE/ : /RAW-GH-WRAPPER-ONLY/;
      assert.match(d.reason, expected);
    }
  }
});

test("decideBashGate denies subagent gh issue create --repo targeting the repo regardless of cwd", () => {
  assert.equal(
    decideBashGate({ command: `gh issue create --repo ${TARGET} --title x`, repoSlug: null, inManagedContext: true, managedRepoSlug: TARGET, agentType: SUB }).decision,
    "deny",
  );
  assert.equal(
    decideBashGate({ command: `gh issue create --repo ${TARGET} --title x`, repoSlug: "someone/else", inManagedContext: true, managedRepoSlug: TARGET, agentType: SUB }).decision,
    "deny",
  );
});

test("decideBashGate denies subagent gh issue create redirected via inline GH_REPO= to the target (#1074)", () => {
  // GH_REPO= (no --repo flag) targets the repo → the off-cwd redirect hole is closed.
  assert.equal(
    decideBashGate({ command: `GH_REPO=${TARGET} gh issue create --title x`, repoSlug: "someone/else", inManagedContext: true, managedRepoSlug: TARGET, agentType: SUB }).decision,
    "deny",
  );
  assert.equal(
    decideBashGate({ command: `GH_REPO=${TARGET} gh issue create --title x`, repoSlug: null, inManagedContext: true, managedRepoSlug: TARGET, agentType: SUB }).decision,
    "deny",
  );
  // quoted GH_REPO value is normalized before the scope compare.
  assert.equal(
    decideBashGate({ command: `GH_REPO='${TARGET}' gh issue create --title x`, repoSlug: "someone/else", inManagedContext: true, managedRepoSlug: TARGET, agentType: SUB }).decision,
    "deny",
  );
});

test("decideBashGate: explicit --repo wins over GH_REPO; non-target GH_REPO passes through (#1074)", () => {
  // flag precedence: --repo other/repo overrides GH_REPO=target → off-target → allow.
  assert.equal(
    decideBashGate({ command: `GH_REPO=${TARGET} gh issue comment 5 --repo other/repo --body x`, repoSlug: "someone/else", inManagedContext: true, managedRepoSlug: TARGET, agentType: SUB }).decision,
    "allow",
  );
  // GH_REPO=non-target from a non-target cwd → off-target → allow.
  assert.equal(
    decideBashGate({ command: "GH_REPO=other/repo gh issue comment 5 --body x", repoSlug: "someone/else", inManagedContext: true, managedRepoSlug: TARGET, agentType: SUB }).decision,
    "allow",
  );
});

test("decideBashGate allows the comment-issue.mjs wrapper even from a subagent", () => {
  assert.equal(
    decideBashGate({ command: "node scripts/github/comment-issue.mjs 5 --body hi", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, agentType: SUB }).decision,
    "allow",
  );
  assert.equal(
    decideBashGate({ command: "node scripts/github/upsert-checkpoint-verdict.mjs --pr 5", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, agentType: SUB }).decision,
    "allow",
  );
});

test("decideBashGate denies subagent external write hidden behind compound/newline/env bypasses", () => {
  assert.equal(
    decideBashGate({ command: "git push && gh issue create --title x", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, agentType: SUB }).decision,
    "deny",
  );
  assert.equal(
    decideBashGate({ command: "echo hi\ngh issue create --title x", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, agentType: SUB }).decision,
    "deny",
  );
  assert.equal(
    decideBashGate({ command: "GH_TOKEN=x gh issue comment 5 --body hi", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, agentType: SUB }).decision,
    "deny",
  );
});

test("decideBashGate passes through subagent external write off-target / no target --repo", () => {
  assert.equal(
    decideBashGate({ command: "gh issue comment 5 --body x", repoSlug: "someone/else", inManagedContext: true, managedRepoSlug: TARGET, agentType: SUB }).decision,
    "allow",
  );
  assert.equal(
    decideBashGate({ command: "gh issue comment 5 --body x", repoSlug: null, inManagedContext: true, managedRepoSlug: TARGET, agentType: SUB }).decision,
    "allow",
  );
});

test("decideBashGate does not let a leading out-of-scope external write shield a later in-scope one", () => {
  assert.equal(
    decideBashGate({ command: "gh issue create --repo other/repo && gh issue comment 5 --body hi", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, agentType: SUB }).decision,
    "deny",
  );
});

test("decideBashGate treats an EMPTY-STRING agent_type as subagent context (non-null) — denies on target (#1074)", () => {
  assert.equal(
    decideBashGate({ command: "gh issue create --title x --body y", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, agentType: "" }).decision,
    "deny",
  );
});

test("decideBashGate denies subagent gh issue create with a QUOTED target --repo (#1074)", () => {
  assert.equal(
    decideBashGate({ command: `gh issue create --repo '${TARGET}' --title x`, repoSlug: null, inManagedContext: true, managedRepoSlug: TARGET, agentType: SUB }).decision,
    "deny",
  );
  assert.equal(
    decideBashGate({ command: `gh issue create --repo "${TARGET}" --title x`, repoSlug: null, inManagedContext: true, managedRepoSlug: TARGET, agentType: SUB }).decision,
    "deny",
  );
});

test("decideBashGate denies gh pr create with a QUOTED target --repo (#1074)", () => {
  assert.equal(
    decideBashGate({ command: `gh pr create --repo '${TARGET}' --fill`, repoSlug: null, inManagedContext: true, managedRepoSlug: TARGET }).decision,
    "deny",
  );
});

test("decideBashGate does not let an out-of-scope gh pr create short-circuit ready/merge gating", () => {
  // An out-of-scope `--repo other/repo` create must not own the decision when a gated
  // ready/merge segment rides along in the same compound command — the merge/ready segment
  // is still gated below (no evidence → deny).
  assert.equal(
    decideBashGate({
      command: "gh pr create --repo other/repo && gh pr merge 5",
      repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET,
      gatePassed: false,
    }).decision,
    "deny",
  );
  assert.equal(
    decideBashGate({
      command: "gh pr create --repo other/repo && gh pr ready 5",
      repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET,
      gatePassed: false,
    }).decision,
    "deny",
  );
  // A pure out-of-scope create alone still passes through.
  assert.equal(
    decideBashGate({ command: "gh pr create --repo other/repo", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET }).decision,
    "allow",
  );
});

test("decideBashGate denies when PR number cannot be determined", () => {
  const d = decideBashGate({ command: "gh pr ready", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, gatePassed: false });
  assert.equal(d.decision, "deny");
  assert.match(d.reason, /could not determine the PR number/);
});

test("decideBashGate denies with a guard-failure reason when the gate could not run", () => {
  const d = decideBashGate({ command: "gh pr ready 5", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, gateError: "could not run the draft-gate guard script" });
  assert.equal(d.decision, "deny");
  assert.match(d.reason, /draft-gate evidence check failed/);
});

// ---------------------------------------------------------------------------
// decideBashGate — COORDINATOR-VERIFY-BOUNDARY (#2082): a coordinator verify-command
// delegation boundary gated by the SAME DEVLOOPS_COORDINATOR_READONLY flag as
// decideCoordinatorWriteGuard. Pi no-op rationale: Pi never invokes the Claude PreToolUse Bash
// gate hook (nor sets its `agent_type` payload field), so this branch — and the flag that gates
// it — is inert there; no cross-harness regression per #1086.
// ---------------------------------------------------------------------------

test("decideBashGate DENIES a coordinator running a code-verification entrypoint under strict coordinator enforcement", () => {
  const d = decideBashGate({
    command: "bun run verify",
    repoSlug: TARGET,
    inManagedContext: true,
    managedRepoSlug: TARGET,
    agentType: "dev-loop",
    enforceCoordinator: true,
  });
  assert.equal(d.decision, "deny");
  assert.match(d.reason, /COORDINATOR-VERIFY-BOUNDARY/);
  assert.match(d.reason, /targeted checks.*worker subagent/);
  assert.match(d.reason, /full-repository validation.*dev-loops-run cli\/index\.mjs gate resolve-validation/);
  assert.match(d.reason, /main-agent-contract\.md/);
});

test("decideBashGate's verify-boundary deny for a gate coordinator names its own path, not a worker dispatch", () => {
  for (const agentType of ["gate-coordinator", "dev-loops:gate-coordinator"]) {
    const d = decideBashGate({ command: "bun run verify", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, agentType, enforceCoordinator: true });
    assert.equal(d.decision, "deny");
    assert.match(d.reason, /COORDINATOR-VERIFY-BOUNDARY/);
    assert.match(d.reason, /resolve-validation/);
    assert.match(d.reason, /typed observation/);
    assert.doesNotMatch(d.reason, /worker subagent/);
  }
});

test("decideBashGate ALLOWS a worker subagent running a code-verification entrypoint under strict coordinator enforcement", () => {
  const d = decideBashGate({
    command: "bun run verify",
    repoSlug: TARGET,
    inManagedContext: true,
    managedRepoSlug: TARGET,
    agentType: "developer",
    enforceCoordinator: true,
  });
  assert.equal(d.decision, "allow");
});

test("decideBashGate ALLOWS a coordinator running a compact orchestration command under strict coordinator enforcement", () => {
  for (const command of ["dev-loops queue list", "git status --short"]) {
    const d = decideBashGate({
      command,
      repoSlug: TARGET,
      inManagedContext: true,
      managedRepoSlug: TARGET,
      agentType: "dev-loop",
      enforceCoordinator: true,
    });
    assert.equal(d.decision, "allow", `compact command "${command}" must not be denied`);
  }
});

test("decideBashGate DENIES a namespaced dev-loops:dev-loop coordinator running a code-verification entrypoint under strict coordinator enforcement (#2082 pre-PR review)", () => {
  const d = decideBashGate({
    command: "bun run verify",
    repoSlug: TARGET,
    inManagedContext: true,
    managedRepoSlug: TARGET,
    agentType: "dev-loops:dev-loop",
    enforceCoordinator: true,
  });
  assert.equal(d.decision, "deny");
  assert.match(d.reason, /COORDINATOR-VERIFY-BOUNDARY/);
});

test("decideBashGate ALLOWS a namespaced dev-loops:developer worker running a code-verification entrypoint under strict coordinator enforcement (#2082 pre-PR review)", () => {
  const d = decideBashGate({
    command: "bun run verify",
    repoSlug: TARGET,
    inManagedContext: true,
    managedRepoSlug: TARGET,
    agentType: "dev-loops:developer",
    enforceCoordinator: true,
  });
  assert.equal(d.decision, "allow");
});

test("decideBashGate ALLOWS a coordinator running a code-verification entrypoint when DEVLOOPS_COORDINATOR_READONLY is unset (fail-open)", () => {
  const d = decideBashGate({
    command: "bun run verify",
    repoSlug: TARGET,
    inManagedContext: true,
    managedRepoSlug: TARGET,
    agentType: "dev-loop",
    // enforceCoordinator omitted — defaults to false (fail-open)
  });
  assert.equal(d.decision, "allow");
});

// ---------------------------------------------------------------------------
// decideWriteGuard
// ---------------------------------------------------------------------------

test("decideWriteGuard fails open when enforcement is disabled", () => {
  assert.equal(
    decideWriteGuard({ filePath: "packages/core/src/x.mjs", isRepoMutation: true, enforce: false, env: {} }).decision,
    "allow",
  );
});

test("decideWriteGuard denies a main-agent repo mutation under strict enforcement", () => {
  const d = decideWriteGuard({ filePath: "packages/core/src/x.mjs", isRepoMutation: true, enforce: true, env: {} });
  assert.equal(d.decision, "deny");
  assert.match(d.reason, /Main-agent read-only boundary/);
  assert.match(d.reason, /x\.mjs/);
});

test("decideWriteGuard allows non-repo / gitignored paths even under enforcement", () => {
  assert.equal(
    decideWriteGuard({ filePath: "/tmp/note.md", isRepoMutation: false, enforce: true, env: {} }).decision,
    "allow",
  );
});

test("decideWriteGuard allows the dev-loop subagent context via the CA2 run id", () => {
  assert.equal(
    decideWriteGuard({ filePath: "src/x.mjs", isRepoMutation: true, enforce: true, env: { DEVLOOPS_RUN_ID: "devloops-1" } }).decision,
    "allow",
  );
});

test("decideWriteGuard allows the dev-loop subagent via agent_type", () => {
  assert.equal(
    decideWriteGuard({ filePath: "src/x.mjs", isRepoMutation: true, enforce: true, env: {}, agentType: "dev-loop" }).decision,
    "allow",
  );
});

test("decideWriteGuard denies a generic (non-dev-loop) subagent — no bypass via arbitrary agents", () => {
  for (const agentType of ["Explore", "Plan", "general-purpose"]) {
    const d = decideWriteGuard({ filePath: "src/x.mjs", isRepoMutation: true, enforce: true, env: {}, agentType });
    assert.equal(d.decision, "deny", `agent_type ${agentType} must not bypass the boundary`);
  }
});

test("decideWriteGuard allows a worker agent inside a linked worktree", () => {
  for (const agentType of ["developer", "dev-loops:fixer", "quality", "docs"]) {
    const d = decideWriteGuard({ filePath: "src/x.mjs", isRepoMutation: true, enforce: true, env: {}, agentType, inLinkedWorktree: true });
    assert.equal(d.decision, "allow", `worker ${agentType} may write inside a linked worktree`);
  }
});

test("decideWriteGuard denies a worker whose target is not in a linked worktree (main checkout)", () => {
  for (const agentType of ["developer", "dev-loops:fixer", "quality", "docs"]) {
    for (const extra of [{}, { inLinkedWorktree: false }]) {
      const d = decideWriteGuard({ filePath: "src/x.mjs", isRepoMutation: true, enforce: true, env: {}, agentType, ...extra });
      assert.equal(d.decision, "deny", `worker ${agentType} must not write the main checkout`);
    }
  }
});

test("decideWriteGuard denies a foreign-plugin namesake worker even inside a linked worktree", () => {
  for (const agentType of ["otherplugin:docs", "otherplugin:developer", "Explore", null]) {
    const d = decideWriteGuard({ filePath: "src/x.mjs", isRepoMutation: true, enforce: true, env: {}, agentType, inLinkedWorktree: true });
    assert.equal(d.decision, "deny", `agent_type ${agentType} is not a worker`);
  }
  assert.equal(
    decideWriteGuard({ filePath: "src/x.mjs", isRepoMutation: true, enforce: true, env: {}, agentType: "dev-loops:docs", inLinkedWorktree: true }).decision,
    "allow",
  );
});

// ---------------------------------------------------------------------------
// decideCoordinatorWriteGuard (#2082) — coordinator→worker delegation boundary.
// The INVERSE of decideWriteGuard, one level down: the dev-loop COORDINATOR (agent_type
// "dev-loop") must not mutate tracked repo files directly; WORKER subagents (developer/fixer/
// quality/docs) may. Pi no-op rationale: this decider — and the DEVLOOPS_COORDINATOR_READONLY
// flag that gates it — only fires when agent_type === "dev-loop" under the Claude write-guard
// hook; Pi never sets Claude's `agent_type` payload field and does not invoke this hook, so the
// boundary is inert there (no cross-harness regression per #1086).
// ---------------------------------------------------------------------------

test("decideCoordinatorWriteGuard fails open when enforcement is disabled", () => {
  assert.equal(
    decideCoordinatorWriteGuard({ filePath: "packages/core/src/x.mjs", isRepoMutation: true, enforce: false, agentType: "dev-loop" }).decision,
    "allow",
  );
});

test("decideCoordinatorWriteGuard denies a coordinator tracked-file mutation under strict enforcement", () => {
  const d = decideCoordinatorWriteGuard({ filePath: "packages/core/src/x.mjs", isRepoMutation: true, enforce: true, agentType: "dev-loop" });
  assert.equal(d.decision, "deny");
  assert.match(d.reason, /Coordinator→worker delegation boundary/);
  assert.match(d.reason, /x\.mjs/);
});

test("decideCoordinatorWriteGuard's deny for a gate coordinator names its own path, not a worker dispatch", () => {
  for (const agentType of ["gate-coordinator", "dev-loops:gate-coordinator"]) {
    const d = decideCoordinatorWriteGuard({ filePath: "packages/core/src/x.mjs", isRepoMutation: true, enforce: true, agentType });
    assert.equal(d.decision, "deny");
    assert.match(d.reason, /x\.mjs/);
    assert.match(d.reason, /typed observation/);
    assert.doesNotMatch(d.reason, /worker subagent/);
  }
});

test("decideCoordinatorWriteGuard allows a worker subagent tracked-file mutation under strict enforcement", () => {
  for (const agentType of ["developer", "fixer", "quality", "docs"]) {
    const d = decideCoordinatorWriteGuard({ filePath: "packages/core/src/x.mjs", isRepoMutation: true, enforce: true, agentType });
    assert.equal(d.decision, "allow", `worker agent_type ${agentType} must not be denied by the coordinator boundary`);
  }
});

test("decideCoordinatorWriteGuard allows a coordinator writing a non-repo/gitignored path (tmp/scratchpad) under strict enforcement", () => {
  assert.equal(
    decideCoordinatorWriteGuard({ filePath: "tmp/scratch.txt", isRepoMutation: false, enforce: true, agentType: "dev-loop" }).decision,
    "allow",
  );
});

test("decideCoordinatorWriteGuard allows a null agent_type (main agent — the other boundary's job, not this one)", () => {
  assert.equal(
    decideCoordinatorWriteGuard({ filePath: "packages/core/src/x.mjs", isRepoMutation: true, enforce: true, agentType: null }).decision,
    "allow",
  );
});

test("decideCoordinatorWriteGuard denies a namespaced dev-loops:dev-loop coordinator tracked-file mutation under strict enforcement (#2082 pre-PR review)", () => {
  const d = decideCoordinatorWriteGuard({ filePath: "packages/core/src/x.mjs", isRepoMutation: true, enforce: true, agentType: "dev-loops:dev-loop" });
  assert.equal(d.decision, "deny");
  assert.match(d.reason, /Coordinator→worker delegation boundary/);
});

test("decideCoordinatorWriteGuard allows a namespaced dev-loops:developer worker tracked-file mutation under strict enforcement (#2082 pre-PR review)", () => {
  const d = decideCoordinatorWriteGuard({ filePath: "packages/core/src/x.mjs", isRepoMutation: true, enforce: true, agentType: "dev-loops:developer" });
  assert.equal(d.decision, "allow");
});

// ---------------------------------------------------------------------------
// normalizeAgentType (#2082 pre-PR review) — plugin-namespaced agent_type discriminator
// ---------------------------------------------------------------------------

test("normalizeAgentType strips a plugin-name: prefix and passes bare/null/non-string values through", () => {
  assert.equal(normalizeAgentType("dev-loops:dev-loop"), "dev-loop");
  assert.equal(normalizeAgentType("dev-loops:developer"), "developer");
  assert.equal(normalizeAgentType("dev-loop"), "dev-loop");
  assert.equal(normalizeAgentType(null), null);
  assert.equal(normalizeAgentType(undefined), undefined);
});

// ---------------------------------------------------------------------------
// decideSubagentStopGuard (#1619)
// ---------------------------------------------------------------------------

const WT = "/Users/mfittko/github/dev-loops/tmp/worktrees/dev-loops/issue-1619";

// Mutation anchor: if the guard is reverted (no block on dirty porcelain), this fails. The
// refusal names LOCAL-COMMIT-BEFORE-EXIT (#1619 AC).
test("decideSubagentStopGuard blocks a subagent stop with a dirty worktree under tmp/worktrees/, naming LOCAL-COMMIT-BEFORE-EXIT and the dirty paths", () => {
  const porcelain = [" M packages/core/src/claude/hook-decisions.mjs", "?? .claude/hooks/subagent-stop-uncommitted-guard.mjs"].join("\n");
  const d = decideSubagentStopGuard({ cwd: WT, porcelain });
  assert.equal(d.decision, "block");
  assert.match(d.reason, /LOCAL-COMMIT-BEFORE-EXIT/);
  assert.match(d.reason, /hook-decisions\.mjs/);
  assert.match(d.reason, /subagent-stop-uncommitted-guard\.mjs/);
});

// Edited-path source (#3801): the cwd is outside tmp/worktrees/, the dirty lines come from the worktrees the
// subagent edited through absolute paths.
const MAIN_CWD = "/Users/mfittko/github/dev-loops";
const EDITED = [`${WT}: M  a.mjs`];

test("decideSubagentStopGuard blocks an editing role on editedDirty with a cwd outside tmp/worktrees/ (#3801)", () => {
  const d = decideSubagentStopGuard({ cwd: MAIN_CWD, porcelain: "", editedDirty: EDITED, stopHookActive: false, agentType: "developer" });
  assert.equal(d.decision, "block");
  assert.match(d.reason, /LOCAL-COMMIT-BEFORE-EXIT/);
  assert.match(d.reason, /issue-1619: M {2}a\.mjs/);
  assert.match(d.reason, /or delete it\. Dirty paths \(1\)/);
});

test("decideSubagentStopGuard allows with an advisory on a second stop that has only editedDirty (#3801)", () => {
  const d = decideSubagentStopGuard({ cwd: MAIN_CWD, porcelain: "", editedDirty: EDITED, stopHookActive: true, agentType: "developer" });
  assert.equal(d.decision, "allow");
  assert.equal(d.advisory, true);
  assert.match(d.reason, /a\.mjs/);
});

test("decideSubagentStopGuard allows the cwd check, alone or with edited paths, when stopHookActive is true", () => {
  const both = decideSubagentStopGuard({ cwd: WT, porcelain: "?? x.txt", editedDirty: EDITED, stopHookActive: true, agentType: "developer" });
  assert.equal(both.decision, "allow");
  assert.equal(both.advisory, true);
  assert.match(both.reason, /x\.txt/);
  assert.match(both.reason, /a\.mjs/);
  assert.match(both.reason, /Dirty paths \(2\)/);
  const cwdOnly = decideSubagentStopGuard({ cwd: WT, porcelain: "?? x.txt", stopHookActive: true, agentType: "developer" });
  assert.equal(cwdOnly.decision, "allow");
  assert.equal(cwdOnly.advisory, true);
  assert.match(cwdOnly.reason, /x\.txt/);
});

test("decideSubagentStopGuard lists every dirty path in the continued-stop advisory, past the refusal's 50-path limit", () => {
  const foreign = Array.from({ length: 60 }, (_, i) => `?? foreign-${i}.txt`);
  const d = decideSubagentStopGuard({ cwd: WT, porcelain: foreign.join("\n"), editedDirty: EDITED, stopHookActive: true, agentType: "developer" });
  assert.equal(d.decision, "allow");
  assert.equal(d.advisory, true);
  assert.match(d.reason, /Dirty paths \(61\)/);
  assert.deepEqual(d.reason.split("\n").slice(1), [...foreign, ...EDITED].map((p) => `  ${p}`));
});

test("decideSubagentStopGuard gives a non-editing role the advisory allow on editedDirty, and honors the commit-auth exemption (#3801)", () => {
  const judge = decideSubagentStopGuard({ cwd: MAIN_CWD, porcelain: "", editedDirty: EDITED, agentType: "judge" });
  assert.equal(judge.decision, "allow");
  assert.equal(judge.advisory, true);
  assert.equal(decideSubagentStopGuard({ cwd: MAIN_CWD, porcelain: "", editedDirty: EDITED, agentType: "developer", pendingCommitAuthorization: true }).decision, "allow");
  assert.deepEqual(decideSubagentStopGuard({ cwd: MAIN_CWD, porcelain: "", editedDirty: [], agentType: "developer" }), { decision: "allow" });
});

test("decideSubagentStopGuard allows a clean worktree (empty porcelain)", () => {
  assert.equal(decideSubagentStopGuard({ cwd: WT, porcelain: "" }).decision, "allow");
});

test("decideSubagentStopGuard allows a clean worktree (whitespace-only porcelain)", () => {
  assert.equal(decideSubagentStopGuard({ cwd: WT, porcelain: "   \n  " }).decision, "allow");
});

test("decideSubagentStopGuard allows a non-string porcelain (git error) — fail safe, allow the stop", () => {
  assert.equal(decideSubagentStopGuard({ cwd: WT, porcelain: undefined }).decision, "allow");
});

test("decideSubagentStopGuard is unaffected by a cwd outside tmp/worktrees/ (main checkout)", () => {
  const d = decideSubagentStopGuard({ cwd: "/Users/mfittko/github/dev-loops", porcelain: " M src/x.mjs" });
  assert.equal(d.decision, "allow");
});

test("decideSubagentStopGuard is unaffected by a cwd outside tmp/worktrees/ (arbitrary path)", () => {
  assert.equal(decideSubagentStopGuard({ cwd: "/tmp", porcelain: " M x" }).decision, "allow");
});

test("decideSubagentStopGuard exempts an interactive session awaiting commit authorization", () => {
  // Same dirty porcelain + worktree cwd that would otherwise block, but the pending-commit-
  // authorization exemption (set by the interactive coordination path) allows the stop.
  const d = decideSubagentStopGuard({
    cwd: WT,
    porcelain: " M src/x.mjs\n?? y",
    pendingCommitAuthorization: true,
  });
  assert.equal(d.decision, "allow");
});

test("decideSubagentStopGuard blocks when pendingCommitAuthorization is false (non-interactive dispatched subagent)", () => {
  const d = decideSubagentStopGuard({ cwd: WT, porcelain: " M src/x.mjs", pendingCommitAuthorization: false });
  assert.equal(d.decision, "block");
  assert.match(d.reason, /LOCAL-COMMIT-BEFORE-EXIT/);
});

// #1936: the #1786 `orchestratorOwnsCommit` env-var exemption was REMOVED. The "edit here,
// commit there" split it enabled hard-deadlocked an editing subagent under a task-scoped
// no-commit instruction: the guard demanded a commit the session then denied, then re-blocked
// the exit. Editing sub-delegates now commit their own work, so the guard stays the enforcer.
test("decideSubagentStopGuard ignores a removed orchestratorOwnsCommit flag — no env-var escape (#1936)", () => {
  // Passing the (now-unused) flag must NOT exempt: a dirty editing dispatch still blocks, so the
  // only resolution is to commit its own work — never a denied-commit deadlock loop. This is the
  // mutation anchor for the removed exemption: reintroducing an `orchestratorOwnsCommit` allow
  // branch would flip this to "allow" and re-open the deadlock seam.
  const d = decideSubagentStopGuard({ cwd: WT, porcelain: " M src/x.mjs", orchestratorOwnsCommit: true });
  assert.equal(d.decision, "block");
  assert.match(d.reason, /LOCAL-COMMIT-BEFORE-EXIT/);
});

test("decideSubagentStopGuard treats a non-string cwd as out-of-scope (allow)", () => {
  assert.equal(decideSubagentStopGuard({ cwd: undefined, porcelain: " M x" }).decision, "allow");
});

// Read-only role exemption (#1925): a judge/review subagent's contract forbids commits, so a
// dirty tracked edit in its worktree is foreign (orchestrator-owned). The guard must not force
// the read-only role to commit it, and its message must name the orchestrator as responsible.
for (const role of ["judge", "review", "gate-coordinator", "dev-loops:judge", "dev-loops:review", "dev-loops:gate-coordinator"]) {
  test(`decideSubagentStopGuard exempts a read-only "${role}" role from committing foreign uncommitted work (#1925)`, () => {
    const d = decideSubagentStopGuard({ cwd: WT, porcelain: " M src/gate-fanin.mjs", agentType: role });
    assert.equal(d.decision, "allow");
    assert.equal(d.advisory, true);
    assert.match(d.reason, /ORCHESTRATOR/);
    assert.match(d.reason, new RegExp(role));
    // Not re-blocked: the verdict-only role is never told to commit.
    assert.doesNotMatch(d.reason, /Commit your work before stopping/);
  });
}

// Editing roles stay enforced (the allowlist, not a blanket agentType-based allow), AND the block resolves without a denied-commit deadlock because the actionable escape is to
// commit the role's OWN work — never a task-scoped no-commit instruction the session then denies.
for (const role of ["developer", "fixer", "docs", "quality", "general-purpose", "dev-loop", "dev-loops:developer", "dev-loops:fixer", "dev-loops:docs", "dev-loops:quality", "dev-loops:dev-loop", "dev-loops: developer"]) {
  test(`decideSubagentStopGuard blocks an editing "${role}" role with a dirty worktree and points it at self-commit (#1925 non-goal, #1936)`, () => {
    const d = decideSubagentStopGuard({ cwd: WT, porcelain: " M src/x.mjs", agentType: role });
    assert.equal(d.decision, "block");
    assert.match(d.reason, /LOCAL-COMMIT-BEFORE-EXIT/);
    // The resolution is deadlock-free: commit your own work (no orchestrator-owned-commit split).
    assert.match(d.reason, /Commit your work before stopping/);
    assert.match(d.reason, /exit\. Committing prevents data loss/);
    assert.doesNotMatch(d.reason, /cleanup-worktree\.mjs runs/);
  });
}

// An empty or prefix-only agent type fails closed like null.
for (const role of ["", " ", "dev-loops:"]) {
  test(`decideSubagentStopGuard blocks an empty agentType ${JSON.stringify(role)} with a dirty worktree`, () => {
    const d = decideSubagentStopGuard({ cwd: WT, porcelain: " M src/x.mjs", agentType: role });
    assert.equal(d.decision, "block");
  });
}

// Allowlist (#3792): a role in neither list gets the advisory allow, so it cannot loop with no exit.
for (const role of ["refiner", "Explore", "Plan", "claude-code-guide", "dev-loops:refiner"]) {
  test(`decideSubagentStopGuard allows a non-editing "${role}" role with a dirty worktree and an advisory (#3792)`, () => {
    const d = decideSubagentStopGuard({ cwd: WT, porcelain: " M src/x.mjs", agentType: role });
    assert.equal(d.decision, "allow");
    assert.equal(d.advisory, true);
    assert.match(d.reason, new RegExp(role));
    assert.doesNotMatch(d.reason, /Commit your work before stopping/);
  });
}

test("decideSubagentStopGuard still blocks a null agentType (main-agent / unknown dispatch) with a dirty worktree (#1925)", () => {
  const d = decideSubagentStopGuard({ cwd: WT, porcelain: " M src/x.mjs", agentType: null });
  assert.equal(d.decision, "block");
  assert.match(d.reason, /LOCAL-COMMIT-BEFORE-EXIT/);
});

test("decideSubagentStopGuard allows a read-only role with a CLEAN worktree without an advisory (#1925)", () => {
  const d = decideSubagentStopGuard({ cwd: WT, porcelain: "", agentType: "judge" });
  assert.equal(d.decision, "allow");
  assert.notEqual(d.advisory, true);
});

test("decideSubagentStopGuard caps the enumerated dirty paths at 50, reports the full count, and preserves porcelain order", () => {
  // Descending index order (not ascending/sorted) so the assertions can tell "preserves
  // porcelain order" apart from "sorts the paths" — git porcelain lists tracked
  // staged/modified paths before untracked ones, and a sort creeping into the decider would
  // displace the higher-data-loss-risk entries out of the first 50 shown.
  const lines = Array.from({ length: 120 }, (_, i) => `?? file-${String(119 - i).padStart(3, "0")}.txt`);
  const d = decideSubagentStopGuard({ cwd: WT, porcelain: lines.join("\n") });
  assert.equal(d.decision, "block");
  assert.match(d.reason, /Dirty paths \(120\):/);
  assert.match(d.reason, /file-119\.txt/);
  assert.match(d.reason, /file-070\.txt/);
  assert.doesNotMatch(d.reason, /file-069\.txt/);
  assert.match(d.reason, /… and 70 more/);
  const firstListedPath = d.reason.split("\n")[1].trim();
  assert.equal(firstListedPath, lines[0], "first listed path must be the first porcelain line verbatim (order preserved, not sorted)");
});

test("decideSubagentStopGuard lists all paths with no truncation summary at exactly the 50-path cap", () => {
  const lines = Array.from({ length: 50 }, (_, i) => `?? file-${String(i).padStart(3, "0")}.txt`);
  const d = decideSubagentStopGuard({ cwd: WT, porcelain: lines.join("\n") });
  assert.equal(d.decision, "block");
  assert.match(d.reason, /Dirty paths \(50\):/);
  assert.match(d.reason, /file-049\.txt/);
  assert.doesNotMatch(d.reason, /… and/);
});

test("decideSubagentStopGuard adds a one-more truncation summary at 51 dirty paths (smallest over-cap input)", () => {
  const lines = Array.from({ length: 51 }, (_, i) => `?? file-${String(i).padStart(3, "0")}.txt`);
  const d = decideSubagentStopGuard({ cwd: WT, porcelain: lines.join("\n") });
  assert.equal(d.decision, "block");
  assert.match(d.reason, /Dirty paths \(51\):/);
  assert.match(d.reason, /file-049\.txt/);
  assert.doesNotMatch(d.reason, /file-050\.txt/);
  assert.match(d.reason, /… and 1 more/);
});

// ---------------------------------------------------------------------------
// decideBashGate — the six guard rules enforced at one seam (#1622)
// ---------------------------------------------------------------------------

test("decideBashGate denies inline interpreters actor-independently on the target repo (OPS-NO-INLINE-INTERPRETER)", () => {
  const d = decideBashGate({ command: 'node -e "console.log(1)"', repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET });
  assert.equal(d.decision, "deny");
  assert.match(d.reason, /OPS-NO-INLINE-INTERPRETER/);
  // actor-independent: denied from the main agent too (agentType null)
  const dMain = decideBashGate({ command: "python3 -c 'print(1)'", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, agentType: null });
  assert.equal(dMain.decision, "deny");
  assert.match(dMain.reason, /OPS-NO-INLINE-INTERPRETER/);
});

test("decideBashGate names incomplete tokenization in the OPS-NO-INLINE-INTERPRETER deny reason (#2442)", () => {
  const ctx = { repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET };
  const d = decideBashGate({ command: 'echo "$(gh pr view 5', ...ctx });
  assert.equal(d.decision, "deny");
  assert.match(d.reason, /incomplete tokenization/);
  const dTick = decideBashGate({ command: "echo `gh pr view 5", ...ctx });
  assert.equal(dTick.decision, "deny");
  assert.match(dTick.reason, /incomplete tokenization/);
  assert.match(dTick.reason, /backtick/);
  assert.doesNotMatch(decideBashGate({ command: 'node -e "x"', ...ctx }).reason, /incomplete tokenization/);
});

test("decideBashGate allows a heredoc write whose body only names a wait script and denies a backgrounded probe (#2442)", () => {
  const ctx = { repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET };
  const write = "cat > tmp/f <<'EOF'\nnode scripts/loop/detect-copilot-loop-state.mjs & then node -e 'x'\nEOF";
  assert.equal(decideBashGate({ command: write, ...ctx }).decision, "allow");
  assert.equal(decideBashGate({ command: "node scripts/loop/probe-copilot-review.mjs --pr 5 --timeout-ms 1000 &", ...ctx }).decision, "deny");
});

test("decideBashGate allows sanctioned node/python script invocations and off-target inline interpreters", () => {
  assert.equal(decideBashGate({ command: "node scripts/github/comment-issue.mjs 5", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET }).decision, "allow");
  assert.equal(decideBashGate({ command: 'node -e "console.log(1)"', repoSlug: "someone/else", inManagedContext: true, managedRepoSlug: TARGET }).decision, "allow");
});

test("decideBashGate denies sub_issues ad-hoc writes naming SUBISSUE-NO-ADHOC-BYPASS (actor-independent)", () => {
  const d = decideBashGate({ command: "gh api -X POST repos/mfittko/dev-loops/issues/5/sub_issues -f child=6", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, agentType: null });
  assert.equal(d.decision, "deny");
  assert.match(d.reason, /SUBISSUE-NO-ADHOC-BYPASS/);
  // a read passes; the sanctioned wrapper passes
  assert.equal(decideBashGate({ command: "gh api repos/mfittko/dev-loops/issues/5/sub_issues", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET }).decision, "allow");
  assert.equal(decideBashGate({ command: "node scripts/github/manage-sub-issues.mjs --repo x", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET }).decision, "allow");
});

test("decideBashGate denies thread-reply bypasses naming COPILOT-FOLLOWUP-REPLY-RESOLVE-HELPER", () => {
  const rest = decideBashGate({ command: "gh api -X POST repos/mfittko/dev-loops/pulls/5/comments/10/replies -f body=hi", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, agentType: null });
  assert.equal(rest.decision, "deny");
  assert.match(rest.reason, /COPILOT-FOLLOWUP-REPLY-RESOLVE-HELPER/);
  const gql = decideBashGate({ command: "gh api graphql -f query='mutation { resolveReviewThread }'", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, agentType: null });
  assert.equal(gql.decision, "deny");
  assert.match(gql.reason, /COPILOT-FOLLOWUP-REPLY-RESOLVE-HELPER/);
  // graphql resolveReviewThread is scoped to the target repo (cwd)
  assert.equal(decideBashGate({ command: "gh api graphql -f query='mutation { resolveReviewThread }'", repoSlug: "someone/else", inManagedContext: true, managedRepoSlug: TARGET, agentType: null }).decision, "allow");
  assert.equal(decideBashGate({ command: "node scripts/github/reply-resolve-review-thread.mjs --thread 5", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET }).decision, "allow");
});

test("decideBashGate lets every actor but the judge run unresolve-review-thread (ADR 4121)", () => {
  const command = "dev-loops-run scripts/github/unresolve-review-thread.mjs --repo mfittko/dev-loops --pr 5 --thread-id T1";
  const gate = (agentType) => decideBashGate({ command, repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, agentType });
  for (const agentType of [null, "dev-loop", "fixer", "review", "dev-loops:fixer", "developer", "gate-coordinator"]) {
    assert.equal(gate(agentType).decision, "allow", String(agentType));
  }
  const judge = gate("judge");
  assert.equal(judge.decision, "deny");
  assert.match(judge.reason, /JUDGE_READ_BOUNDARY/);
  const raw = "gh api graphql -f query='mutation { unresolveReviewThread(input:{threadId:\"T1\"}) { thread { id } } }'";
  for (const agentType of [null, "dev-loop", "fixer"]) {
    const d = decideBashGate({ command: raw, repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, agentType });
    assert.equal(d.decision, "deny");
    assert.match(d.reason, /unresolve-review-thread\.mjs/);
  }
});

test("decideBashGate allows every unresolve invocation form for the fixer (ADR 4121)", () => {
  const args = "--repo o/r --pr 5 --thread-id T1";
  for (const command of [
    `node scripts/github/unresolve-review-thread.mjs ${args}`,
    `dev-loops-run scripts/github/unresolve-review-thread.mjs ${args}`,
    `bun scripts/github/unresolve-review-thread.mjs ${args}`,
    `cd x && node scripts/github/unresolve-review-thread.mjs ${args}`,
    `/usr/local/bin/node scripts/github/unresolve-review-thread.mjs ${args}`,
    `/opt/dev-loops/bin/dev-loops-run scripts/github/unresolve-review-thread.mjs ${args}`,
    `echo \`node scripts/github/unresolve-review-thread.mjs ${args}\``,
    `./scripts/github/unresolve-review-thread.mjs ${args}`,
    `cd /repo && scripts/github/unresolve-review-thread.mjs ${args}`,
    `cd /repo\nscripts/github/unresolve-review-thread.mjs ${args}`,
    `node scripts/github/unresolve-review-thread.mjs>/dev/null ${args}`,
    `node scripts/github/unresolve-review-thread.mjs</dev/null ${args}`,
    `node "scripts/github/unresolve-review-thread.mjs" ${args}`,
    `node 'scripts/github/unresolve-review-thread.mjs' ${args}`,
    `bun -c bunfig.toml scripts/github/unresolve-review-thread.mjs ${args}`,
  ]) {
    assert.equal(decideBashGate({ command, repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, agentType: "fixer" }).decision, "allow", command);
  }
});

test("decideBashGate denies Copilot review-request bypasses naming COPILOT-FOLLOWUP-REQUEST-HELPER-ONLY", () => {
  const api = decideBashGate({ command: "gh api -X POST repos/mfittko/dev-loops/pulls/5/requested_reviewers -f reviewers[]=copilot-swe-agent", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, agentType: null });
  assert.equal(api.decision, "deny");
  assert.match(api.reason, /COPILOT-FOLLOWUP-REQUEST-HELPER-ONLY/);
  // a bare /copilot comment summon is refused even from the main agent (actor-independent)
  const summon = decideBashGate({ command: 'gh pr comment 5 --body "/copilot re-review"', repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, agentType: null });
  assert.equal(summon.decision, "deny");
  assert.match(summon.reason, /COPILOT-FOLLOWUP-REQUEST-HELPER-ONLY/);
  assert.equal(decideBashGate({ command: "node scripts/github/request-copilot-review.mjs --pr 5", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET }).decision, "allow");
});

// #2065: the detached-wait gate is now ACTOR-INDEPENDENT — the coordinator/main agent (agentType
// null) is the actor that leaves backgrounded poll loops / bare-`&` probe shells orphaned under
// Claude Code, so the gate denies its backgrounding too, not only a subagent's.
test("decideBashGate denies detached wait tools for BOTH the coordinator and a subagent (COPILOT-FOLLOWUP-WAIT-TOOLS, #2065)", () => {
  // #1622: a detach mechanism (here nohup) denies UNCONDITIONALLY — no wait/probe FAMILY reference
  // is required (see the dedicated family-less regression test below). The command here also names
  // `probe-copilot-review.mjs`, so it denies under both the #1622 detach-wrapper rule and the #2065
  // family rule.
  const detached = "nohup node scripts/github/probe-copilot-review.mjs --pr 5 > /tmp/x.log 2>&1 &";
  const sub = decideBashGate({ command: detached, repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, agentType: "dev-loop" });
  assert.equal(sub.decision, "deny");
  assert.match(sub.reason, /COPILOT-FOLLOWUP-WAIT-TOOLS/);
  // coordinator/main agent (no agent_type) is NO LONGER exempt (#2065)
  const main = decideBashGate({ command: detached, repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, agentType: null });
  assert.equal(main.decision, "deny");
  assert.match(main.reason, /COPILOT-FOLLOWUP-WAIT-TOOLS/);
  // off-target passes through (both actors)
  assert.equal(decideBashGate({ command: detached, repoSlug: "someone/else", inManagedContext: true, managedRepoSlug: TARGET, agentType: "dev-loop" }).decision, "allow");
  assert.equal(decideBashGate({ command: detached, repoSlug: "someone/else", inManagedContext: true, managedRepoSlug: TARGET, agentType: null }).decision, "allow");
  // the refusal body names the bounded FOREGROUND probe path and the banned detach forms, uncorrupted
  const reason = decideBashGate({ command: detached, repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, agentType: null }).reason;
  assert.match(reason, /gh run watch/);
  assert.match(reason, /nohup\/disown\/tmux\/screen/);
  assert.match(reason, /probe-copilot-review\.mjs/);
  assert.doesNotMatch(reason, /NaN/);
});

// #2317: a bare FILE-MARKER poll loop (no gh/loop-state call) is a separate orphan pattern — a
// `<tasks>/<id>.done` sentinel Claude Code never writes, so the loop never exits and, once
// backgrounded, orphans with no async wake to reap it. Actor-independent, verb-independent.
test("decideBashGate denies bare file-marker poll loops for BOTH the coordinator and a subagent (#2317)", () => {
  const whileLoop = 'while [ ! -f "$T/$A.done" ]; do sleep 5; done';
  const untilLoop = "until [ -e /tmp/a.done ]; do sleep 10; done";
  for (const cmd of [whileLoop, untilLoop]) {
    for (const agentType of [null, "dev-loop"]) {
      const d = decideBashGate({ command: cmd, repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, agentType });
      assert.equal(d.decision, "deny", `expected deny for agentType=${agentType}, command=${cmd}`);
      assert.match(d.reason, /COPILOT-FOLLOWUP-WAIT-TOOLS/);
    }
    // off-target passes through (both actors)
    assert.equal(decideBashGate({ command: cmd, repoSlug: "someone/else", inManagedContext: true, managedRepoSlug: TARGET, agentType: "dev-loop" }).decision, "allow");
    assert.equal(decideBashGate({ command: cmd, repoSlug: "someone/else", inManagedContext: true, managedRepoSlug: TARGET, agentType: null }).decision, "allow");
  }
  // False-positive allow at the gate: a quoted --body payload merely mentioning while/sleep/done is
  // not a real loop construct. Use agentType: null (main agent) — a subagent `gh issue create` is
  // denied for a DIFFERENT reason (the external-write ban), which would mask the poll-loop fix.
  const quotedBody = decideBashGate({
    command: 'gh search issues "while [ -f x.done ]; do sleep 5; done"',
    repoSlug: TARGET,
    inManagedContext: true,
    managedRepoSlug: TARGET,
    agentType: null,
  });
  assert.equal(quotedBody.decision, "allow");
});

// H3 (#2317 Copilot follow-up regression): a double-quoted command substitution ($(...)) must not be
// blanked by stripQuotedLiterals — its content executes regardless of the surrounding quotes, so a
// natural poll idiom `while [ "$(gh pr view 5)" != MERGED ]; do sleep 5; done` must still be denied
// by the pre-existing gh/loop-state ban, for both the coordinator/main agent and a subagent.
test("decideBashGate denies a command-substitution poll loop for BOTH the coordinator and a subagent (COPILOT-FOLLOWUP-WAIT-TOOLS, #2317 regression)", () => {
  const cmdSubstLoop = 'while [ "$(gh pr view 5)" != MERGED ]; do sleep 5; done';
  for (const agentType of [null, "dev-loop"]) {
    const d = decideBashGate({ command: cmdSubstLoop, repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, agentType });
    assert.equal(d.decision, "deny", `expected deny for agentType=${agentType}`);
    assert.match(d.reason, /COPILOT-FOLLOWUP-WAIT-TOOLS/);
  }
});

// H1 (#2317 follow-up): stripQuotedLiterals's `-c` exemption was too narrow — only a bare `-c`
// preserved its quoted payload, so `bash -lc '…'` blanked its REAL shell payload and a genuine
// gh poll loop wrapped in it slipped through the gate undetected. Actor-independent, gate-level
// no-regression guard for the widened exemption.
test("decideBashGate denies a bash -lc-wrapped gh poll loop for BOTH the coordinator and a subagent (H1, #2317)", () => {
  const cmd = "bash -lc 'until gh pr view 5; do sleep 5; done'";
  for (const agentType of [null, "dev-loop"]) {
    const d = decideBashGate({ command: cmd, repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, agentType });
    assert.equal(d.decision, "deny", `expected deny for agentType=${agentType}`);
    assert.match(d.reason, /COPILOT-FOLLOWUP-WAIT-TOOLS/);
  }
});

// H2 (#2317 follow-up): stripQuotedLiterals's `-c`-cluster exemption required `c` to be the LAST
// character of the short-flag cluster, but bash executes the quoted payload for ANY cluster
// CONTAINING `-c`, regardless of position (`bash -cl '…'` executes the payload too). Actor-
// independent, gate-level no-regression guard for the widened exemption.
test("decideBashGate denies a bash -cl-wrapped gh poll loop for BOTH the coordinator and a subagent (H2, #2317)", () => {
  const cmd = "bash -cl 'until gh pr view 5; do sleep 5; done'";
  for (const agentType of [null, "dev-loop"]) {
    const d = decideBashGate({ command: cmd, repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, agentType });
    assert.equal(d.decision, "deny", `expected deny for agentType=${agentType}`);
    assert.match(d.reason, /COPILOT-FOLLOWUP-WAIT-TOOLS/);
  }
});

// #1622 regression guard: the #2065 OPTION-C rework must NOT narrow the pre-existing unconditional
// detach-wrapper ban to "detach AND family reference". A family-less nohup/disown/tmux/screen
// detach still denies outright, for both the main/coordinator (agentType null) and a subagent.
test("decideBashGate denies a family-less nohup detach wrapper for BOTH the coordinator and a subagent (#1622 regression)", () => {
  const familyLess = "nohup node scripts/foo.mjs > /tmp/x.log 2>&1 &";
  for (const agentType of [null, "dev-loop"]) {
    const d = decideBashGate({ command: familyLess, repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, agentType });
    assert.equal(d.decision, "deny", `expected deny for agentType=${agentType}`);
    assert.match(d.reason, /COPILOT-FOLLOWUP-WAIT-TOOLS/);
  }
  // off-target passes through (both actors)
  assert.equal(decideBashGate({ command: familyLess, repoSlug: "someone/else", inManagedContext: true, managedRepoSlug: TARGET, agentType: "dev-loop" }).decision, "allow");
  assert.equal(decideBashGate({ command: familyLess, repoSlug: "someone/else", inManagedContext: true, managedRepoSlug: TARGET, agentType: null }).decision, "allow");
});

// #2065 AC2: both a backgrounded probe script AND a sleep-poll wait loop are denied for a
// main/coordinator invocation (no agent_type) AND a subagent invocation.
test("decideBashGate denies a bare-& backgrounded probe and a sleep-poll loop for coordinator and subagent (#2065)", () => {
  const bgProbe = "node scripts/github/probe-copilot-review.mjs --repo mfittko/dev-loops --pr 5 --timeout-ms 300000 &";
  const pollLoop = "until gh pr view 5 --json state; do sleep 5; done";
  for (const agentType of [null, "dev-loop"]) {
    const p = decideBashGate({ command: bgProbe, repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, agentType });
    assert.equal(p.decision, "deny", `backgrounded probe (agentType=${agentType})`);
    assert.match(p.reason, /COPILOT-FOLLOWUP-WAIT-TOOLS/);
    const l = decideBashGate({ command: pollLoop, repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, agentType });
    assert.equal(l.decision, "deny", `sleep-poll loop (agentType=${agentType})`);
    assert.match(l.reason, /COPILOT-FOLLOWUP-WAIT-TOOLS/);
  }
  // A bounded FOREGROUND probe (no background &) is allowed for both actors.
  const fg = "node scripts/github/probe-copilot-review.mjs --repo mfittko/dev-loops --pr 5 --timeout-ms 300000";
  assert.equal(decideBashGate({ command: fg, repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, agentType: null }).decision, "allow");
  assert.equal(decideBashGate({ command: fg, repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, agentType: "dev-loop" }).decision, "allow");
});

test("decideBashGate denies an until grep -q sleep loop (#3028)", () => {
  const d = decideBashGate({ command: "until grep -q x f; do sleep 3; done", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, agentType: null });
  assert.equal(d.decision, "deny");
  assert.match(d.reason, /COPILOT-FOLLOWUP-WAIT-TOOLS/);
});

// Copilot review (#2065): the detached-wait deny is evaluated BEFORE the gh pr create/ready/merge
// classification, so a compound command cannot short-circuit past it via a lifecycle-verb ALLOW path.
test("decideBashGate denies a backgrounded probe even when paired with a lifecycle verb (no compound short-circuit)", () => {
  // out-of-scope create (would take the create ALLOW path) chained with a backgrounded probe
  const withForeignCreate = "gh pr create --repo other/repo --fill && node scripts/github/probe-copilot-review.mjs --pr 5 &";
  const d1 = decideBashGate({ command: withForeignCreate, repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, agentType: null });
  assert.equal(d1.decision, "deny");
  assert.match(d1.reason, /COPILOT-FOLLOWUP-WAIT-TOOLS/);
  // gh pr ready (a gated verb) chained with a backgrounded probe
  const withReady = "gh pr ready 5 && node scripts/github/wait-pr-checks.mjs --pr 5 &";
  const d2 = decideBashGate({ command: withReady, repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, agentType: "dev-loop" });
  assert.equal(d2.decision, "deny");
  assert.match(d2.reason, /COPILOT-FOLLOWUP-WAIT-TOOLS/);
});

test("decideBashGate denies an &-detached wait-for-units call and allows the foreground call for the gate coordinator", () => {
  const base = "dev-loops-run cli/index.mjs gate wait-for-units --emit-plan /r/tmp/p.json --tmp-root /w/tmp";
  const common = { repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, agentType: "gate-coordinator" };
  const detached = decideBashGate({ command: `${base} > /tmp/w.log 2>&1 &`, ...common });
  assert.equal(detached.decision, "deny");
  assert.match(detached.reason, /COPILOT-FOLLOWUP-WAIT-TOOLS/);
  assert.equal(decideBashGate({ command: base, ...common }).decision, "allow");
  for (const script of ["dev-loops-run scripts/loop/wait-for-gate-units.mjs", "node /pkg/scripts/loop/wait-for-gate-units.mjs"]) {
    const direct = `${script} --emit-plan /r/tmp/p.json --tmp-root /w/tmp`;
    const denied = decideBashGate({ command: `${direct} > /tmp/w.log 2>&1 &`, ...common });
    assert.equal(denied.decision, "deny");
    assert.match(denied.reason, /COPILOT-FOLLOWUP-WAIT-TOOLS/);
    assert.equal(decideBashGate({ command: direct, ...common }).decision, "allow");
  }
});

// #2065 AC2/AC3 (OPTION-C, prevention-only): the coarse fail-closed classifier denies a
// backgrounded wait/probe command through every wrapper form below — none can hide the
// wait/probe FAMILY reference from the coarse whole-string scan — for BOTH a main/coordinator
// invocation (no agent_type) AND a subagent invocation. A sleep-poll wait loop is denied
// outright (AC3: fails closed on an ambiguous/wrapped wait command rather than allowing it).
test("decideBashGate denies every wrapper form of a backgrounded wait/probe, for coordinator AND subagent (#2065 AC2/AC3)", () => {
  const commands = [
    // bare backgrounded probe
    "node scripts/github/probe-copilot-review.mjs --repo mfittko/dev-loops --pr 5 &",
    // timeout-wrapped
    "timeout 600 node scripts/github/probe-copilot-review.mjs --repo mfittko/dev-loops --pr 5 &",
    // nohup-wrapped
    "nohup node scripts/github/probe-copilot-review.mjs --repo mfittko/dev-loops --pr 5 &",
    // sh -c wrapped (a naive exec-position parser cannot see inside the quoted subshell)
    "sh -c 'node scripts/github/probe-copilot-review.mjs --repo mfittko/dev-loops --pr 5 &'",
    // a value-taking node loader flag ahead of the script path
    "node --require ./loader.mjs scripts/github/probe-copilot-review.mjs --repo mfittko/dev-loops --pr 5 &",
    // ambiguous/wrapped sleep-poll wait loop (AC3: fails closed rather than allowing it)
    "timeout 600 sh -c 'until gh pr view 5 --json state; do sleep 5; done'",
  ];
  for (const command of commands) {
    for (const agentType of [null, "dev-loop"]) {
      const d = decideBashGate({ command, repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, agentType });
      assert.equal(d.decision, "deny", `expected deny for agentType=${agentType}: ${command}`);
      assert.match(d.reason, /COPILOT-FOLLOWUP-WAIT-TOOLS/);
    }
  }
  // the sanctioned bounded FOREGROUND probe (no backgrounding) remains allowed for both actors
  const fg = "node scripts/github/probe-copilot-review.mjs --repo mfittko/dev-loops --pr 5 --timeout-ms 0";
  assert.equal(decideBashGate({ command: fg, repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, agentType: null }).decision, "allow");
  assert.equal(decideBashGate({ command: fg, repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, agentType: "dev-loop" }).decision, "allow");
});

test("decideBashGate gates relative-endpoint gh api writes to the target repo", () => {
  // bare relative endpoint (resolved against the cwd repo) is denied in the target repo
  const d = decideBashGate({ command: "gh api -X POST issues/5/sub_issues -f child=6", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, agentType: null });
  assert.equal(d.decision, "deny");
  assert.match(d.reason, /SUBISSUE-NO-ADHOC-BYPASS/);
  // the same relative write outside the target repo is NOT this repo's bypass
  assert.equal(decideBashGate({ command: "gh api -X POST issues/5/sub_issues -f child=6", repoSlug: "someone/else", inManagedContext: true, managedRepoSlug: TARGET, agentType: null }).decision, "allow");
  // --repo-targeted relative writes to the target repo are denied
  assert.equal(decideBashGate({ command: "gh api --repo mfittko/dev-loops pulls/5/requested_reviewers -X POST", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, agentType: null }).decision, "deny");
});

test("decideBashGate refuses gh pr merge under humanMergeOnly, actor-independently (STOP-HUMAN-MERGE-001)", () => {
  const d = decideBashGate({ command: "gh pr merge 1 --squash", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, humanMergeOnly: true, gatePassed: true, agentType: null });
  assert.equal(d.decision, "deny");
  assert.match(d.reason, /STOP-HUMAN-MERGE-001/);
  // refusal holds regardless of gate evidence (the human-merge invariant overrides)
  const dNoEvidence = decideBashGate({ command: "gh pr merge 1 --squash", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, humanMergeOnly: true, gatePassed: false, agentType: null });
  assert.equal(dNoEvidence.decision, "deny");
  assert.match(dNoEvidence.reason, /STOP-HUMAN-MERGE-001/);
  // without humanMergeOnly a raw merge is still forbidden outright (route through the wrapper)
  const dNoHumanOnly = decideBashGate({ command: "gh pr merge 1 --squash", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, humanMergeOnly: false, gatePassed: true, agentType: null });
  assert.equal(dNoHumanOnly.decision, "deny");
  assert.match(dNoHumanOnly.reason, /gh pr merge is forbidden/);
  // non-target repo is unaffected by this repo's humanMergeOnly invariant
  assert.equal(decideBashGate({ command: "gh pr merge 1 --squash", repoSlug: "someone/else", inManagedContext: true, managedRepoSlug: TARGET, humanMergeOnly: true, gatePassed: true, agentType: null }).decision, "allow");
});

// ---------------------------------------------------------------------------
// decideBashGate — managed-repo predicate (#2187): the guard suite must apply in ANY
// dev-loops-managed consumer repo, not just the hardcoded mfittko/dev-loops slug, and must fail
// CLOSED (guards still apply) when the managed identity can't be resolved inside a managed context.
// ---------------------------------------------------------------------------

const CONSUMER = "acme/widgets";
const CONSUMER_CTX = { inManagedContext: true, managedRepoSlug: CONSUMER, repoSlug: CONSUMER };

test("decideBashGate denies a raw gh pr merge in a non-mfittko managed repo (RAW-GH-PR-MERGE-BYPASS)", () => {
  const d = decideBashGate({ command: "gh pr merge 5", ...CONSUMER_CTX });
  assert.equal(d.decision, "deny");
  assert.match(d.reason, /gh pr merge is forbidden/);
});

test("decideBashGate denies gh pr ready without gate evidence in a non-mfittko managed repo", () => {
  const d = decideBashGate({ command: "gh pr ready 5", ...CONSUMER_CTX, gatePassed: false });
  assert.equal(d.decision, "deny");
  assert.match(d.reason, /readiness checks did not pass/);
});

test("decideBashGate refuses gh pr merge under humanMergeOnly in a non-mfittko managed repo (STOP-HUMAN-MERGE-001)", () => {
  const d = decideBashGate({ command: "gh pr merge 5", ...CONSUMER_CTX, humanMergeOnly: true, gatePassed: true });
  assert.equal(d.decision, "deny");
  assert.match(d.reason, /STOP-HUMAN-MERGE-001/);
});

test("decideBashGate denies an inline interpreter in a non-mfittko managed repo (OPS-NO-INLINE-INTERPRETER)", () => {
  const d = decideBashGate({ command: 'node -e "console.log(1)"', ...CONSUMER_CTX });
  assert.equal(d.decision, "deny");
  assert.match(d.reason, /OPS-NO-INLINE-INTERPRETER/);
});

test("decideBashGate denies sub-issue ad-hoc writes (absolute + bare relative) in a non-mfittko managed repo", () => {
  const abs = decideBashGate({ command: "gh api -X POST repos/acme/widgets/issues/5/sub_issues -f child=6", ...CONSUMER_CTX });
  assert.equal(abs.decision, "deny");
  assert.match(abs.reason, /SUBISSUE-NO-ADHOC-BYPASS/);
  const rel = decideBashGate({ command: "gh api -X POST issues/5/sub_issues -f child=6", ...CONSUMER_CTX });
  assert.equal(rel.decision, "deny");
  assert.match(rel.reason, /SUBISSUE-NO-ADHOC-BYPASS/);
});

test("decideBashGate denies reply-resolve bypasses in a non-mfittko managed repo", () => {
  const d = decideBashGate({
    command: "gh api -X POST repos/acme/widgets/pulls/5/comments/9/replies -f body=hi",
    ...CONSUMER_CTX,
  });
  assert.equal(d.decision, "deny");
  assert.match(d.reason, /COPILOT-FOLLOWUP-REPLY-RESOLVE-HELPER/);
});

test("decideBashGate denies Copilot review-request bypasses in a non-mfittko managed repo", () => {
  const d = decideBashGate({
    command: "gh api -X POST repos/acme/widgets/pulls/5/requested_reviewers -f reviewers[]=copilot-swe-agent",
    ...CONSUMER_CTX,
  });
  assert.equal(d.decision, "deny");
  assert.match(d.reason, /COPILOT-FOLLOWUP-REQUEST-HELPER-ONLY/);
});

test("decideBashGate denies git stash in a non-mfittko managed repo", () => {
  const d = decideBashGate({ command: "git stash", ...CONSUMER_CTX });
  assert.equal(d.decision, "deny");
  assert.match(d.reason, /git stash blocked/);
});

test("decideBashGate denies a detached wait tool from the dev-loop agent in a non-mfittko managed repo", () => {
  // COARSE + FAIL-CLOSED (#2065 OPTION-C): a bare backgrounded wait/probe family reference denies
  // outright — no detach mechanism (nohup) is even needed once the command carries the family token.
  const d = decideBashGate({ command: "node scripts/github/probe-copilot-review.mjs --pr 1 &", ...CONSUMER_CTX, agentType: "dev-loop" });
  assert.equal(d.decision, "deny");
  assert.match(d.reason, /COPILOT-FOLLOWUP-WAIT-TOOLS/);
});

test("decideBashGate passes an explicit non-managed --repo through, even in a managed context (AC3)", () => {
  assert.equal(
    decideBashGate({ command: "gh pr merge --repo other/repo 5", ...CONSUMER_CTX }).decision,
    "allow",
  );
});

test("decideBashGate does not match a foreign repo's absolute sub-issue path against the managed slug (AC3)", () => {
  assert.equal(
    decideBashGate({ command: "gh api -X POST repos/other/repo/issues/5/sub_issues -f child=6", ...CONSUMER_CTX }).decision,
    "allow",
  );
});

test("decideBashGate fails closed when the managed context's identity is unresolvable (AC4)", () => {
  const ambiguous = { inManagedContext: true, managedRepoSlug: null, repoSlug: null };
  assert.equal(decideBashGate({ command: "gh pr merge 5", ...ambiguous }).decision, "deny");
  assert.equal(decideBashGate({ command: "gh pr ready 5", ...ambiguous, gatePassed: false }).decision, "deny");
  assert.equal(decideBashGate({ command: 'node -e "x"', ...ambiguous }).decision, "deny");
});

test("decideBashGate allows everything in a non-managed context (dev-loops does not manage this repo)", () => {
  const unmanaged = { inManagedContext: false, managedRepoSlug: null, repoSlug: CONSUMER };
  assert.equal(decideBashGate({ command: "gh pr merge 5", ...unmanaged }).decision, "allow");
  assert.equal(decideBashGate({ command: "gh pr ready 5", ...unmanaged, gatePassed: false }).decision, "allow");
  assert.equal(
    decideBashGate({ command: "gh pr merge 5", ...unmanaged, humanMergeOnly: true, gatePassed: true }).decision,
    "allow",
  );
  assert.equal(decideBashGate({ command: 'node -e "x"', ...unmanaged }).decision, "allow");
  assert.equal(
    decideBashGate({ command: "gh api -X POST repos/acme/widgets/issues/5/sub_issues -f child=6", ...unmanaged }).decision,
    "allow",
  );
  assert.equal(
    decideBashGate({ command: "gh api -X POST issues/5/sub_issues -f child=6", ...unmanaged }).decision,
    "allow",
  );
  assert.equal(
    decideBashGate({
      command: "gh api -X POST repos/acme/widgets/pulls/5/comments/9/replies -f body=hi",
      ...unmanaged,
    }).decision,
    "allow",
  );
  assert.equal(
    decideBashGate({
      command: "gh api -X POST repos/acme/widgets/pulls/5/requested_reviewers -f reviewers[]=copilot-swe-agent",
      ...unmanaged,
    }).decision,
    "allow",
  );
  assert.equal(decideBashGate({ command: "git stash", ...unmanaged }).decision, "allow");
  assert.equal(
    decideBashGate({ command: "nohup sleep 1 &", ...unmanaged, agentType: "dev-loop" }).decision,
    "allow",
  );
});

// ---------------------------------------------------------------------------
// decideWorktreeCheckoutGuard
// ---------------------------------------------------------------------------

const WCG_WT = "/repo/tmp/worktrees/dev-loops/issue-1994";

test("decideWorktreeCheckoutGuard allows when no worktree is active (main/orchestrator context, AC3)", () => {
  assert.equal(
    decideWorktreeCheckoutGuard({ filePath: "/repo/scripts/x.mjs", activeWorktreeRoot: null, isMainCheckoutTracked: true }).decision,
    "allow",
  );
});

test("decideWorktreeCheckoutGuard allows a legitimate in-worktree edit (AC2)", () => {
  // isMainCheckoutTracked:true makes this discriminating — the allow MUST come
  // from the isTargetUnderActiveWorktree branch, not the later !tracked branch,
  // so removing the in-worktree branch would flip this to deny.
  assert.equal(
    decideWorktreeCheckoutGuard({
      filePath: `${WCG_WT}/scripts/x.mjs`,
      activeWorktreeRoot: WCG_WT,
      isTargetUnderActiveWorktree: true,
      isMainCheckoutTracked: true,
    }).decision,
    "allow",
  );
});

test("decideWorktreeCheckoutGuard denies a main-checkout write while a worktree is active (AC1)", () => {
  const d = decideWorktreeCheckoutGuard({
    filePath: "/repo/scripts/x.mjs",
    activeWorktreeRoot: WCG_WT,
    isTargetUnderActiveWorktree: false,
    isMainCheckoutTracked: true,
    suggestedWorktreePath: `${WCG_WT}/scripts/x.mjs`,
  });
  assert.equal(d.decision, "deny");
  assert.match(d.reason, /WORKTREE-WRONG-CHECKOUT-GUARD: wrong-checkout mutation blocked/);
  // the fix names the worktree-local path to use instead
  assert.match(d.reason, new RegExp(`${WCG_WT}/scripts/x\\.mjs`));
  assert.match(d.reason, /DEVLOOPS_ALLOW_MAIN=1/);
});

test("decideWorktreeCheckoutGuard fails safe on an unresolvable/ambiguous context (AC4)", () => {
  // The hook sets isMainCheckoutTracked=true when tracked-status is unresolvable
  // (e.g. git check-ignore errored) — an ambiguous active-worktree context must
  // not silently allow a wrong-checkout write.
  const d = decideWorktreeCheckoutGuard({
    filePath: "/repo/scripts/x.mjs",
    activeWorktreeRoot: WCG_WT,
    isTargetUnderActiveWorktree: false,
    isMainCheckoutTracked: true,
  });
  assert.equal(d.decision, "deny");
});

test("decideWorktreeCheckoutGuard allows a deliberate main-checkout edit under the override (AC3)", () => {
  assert.equal(
    decideWorktreeCheckoutGuard({
      filePath: "/repo/scripts/x.mjs",
      activeWorktreeRoot: WCG_WT,
      isTargetUnderActiveWorktree: false,
      isMainCheckoutTracked: true,
      allowMainCheckout: true,
    }).decision,
    "allow",
  );
});

test("decideWorktreeCheckoutGuard allows an outside-repo / gitignored scratch write while a worktree is active", () => {
  assert.equal(
    decideWorktreeCheckoutGuard({
      filePath: "/tmp/note.md",
      activeWorktreeRoot: WCG_WT,
      isTargetUnderActiveWorktree: false,
      isMainCheckoutTracked: false,
    }).decision,
    "allow",
  );
});

test("WORKTREE_CHECKOUT_GUARD_OVERRIDE_ENV reuses the default-branch-guard override (one operator flag)", () => {
  assert.equal(WORKTREE_CHECKOUT_GUARD_OVERRIDE_ENV, "DEVLOOPS_ALLOW_MAIN");
});

// ---------------------------------------------------------------------------
// decideFixerWriteGuard (ADR 0107, #2420 F5)
// ---------------------------------------------------------------------------

const FX_MAIN = "/repo";
const FX_WT = "/repo/tmp/worktrees/dev-loops/issue-1";
const FX_CHECKOUTS = [{ root: FX_MAIN, branch: "main" }, { root: FX_WT, branch: "issue-1" }];
const FX_OUTPUT = `${FX_MAIN}/tmp/gate-fixer/o-r/pr-1/f1-0000abcd/fixer-disposition.json`;
const FX_GRANT = { branch: "issue-1", allowedPaths: ["src", "test/a.test.mjs"], outputRef: FX_OUTPUT };
const fixer = (targetPath, over = {}) => decideFixerWriteGuard({ agentType: "fixer", targetPath, checkouts: FX_CHECKOUTS, grants: [FX_GRANT], ...over });

test("decideFixerWriteGuard allows the outputRef and in-authority paths of a current pull", () => {
  assert.equal(fixer(FX_OUTPUT).decision, "allow");
  assert.equal(fixer(`${FX_WT}/src/x.mjs`).decision, "allow");
  assert.equal(fixer(`${FX_WT}/test/a.test.mjs`).decision, "allow");
  assert.equal(fixer(`${FX_WT}/src/x.mjs`, { agentType: "dev-loops:fixer" }).decision, "allow");
  assert.equal(fixer(`${FX_WT}/README.md`, { grants: [{ ...FX_GRANT, allowedPaths: ["."] }] }).decision, "allow");
});

test("decideFixerWriteGuard with empty selectors permits only the exact output in a checkout", () => {
  const grants = [{ ...FX_GRANT, allowedPaths: [] }];
  assert.equal(fixer(FX_OUTPUT, { grants }).decision, "allow");
  for (const target of [`${FX_WT}/src/a.mjs`, `${FX_MAIN}/tmp/src/act.json`,
    `${FX_MAIN}/tmp/work-order-receipts/x.json`, `${FX_OUTPUT}.other`]) {
    assert.equal(fixer(target, { grants }).decision, "deny", target);
  }
});

test("decideFixerWriteGuard denies every in-checkout write without a current pull", () => {
  const d = fixer(`${FX_WT}/src/x.mjs`, { grants: [] });
  assert.equal(d.decision, "deny");
  assert.match(d.reason, /`dev-loops-run scripts\/github\/pull-work-order\.mjs <executionIdentity>`/);
  assert.match(d.reason, /no current fixer work-order pull/);
  assert.match(d.reason, /A pull line run with a prefix, suffix, redirect or `cd` records no grant; run the exact dispatched pull line again, alone/);
});

test("decideFixerWriteGuard no-grant deny names the emitter and its three sources; a grant on another path keeps its text", () => {
  const { reason } = fixer(`${FX_WT}/src/x.mjs`, { grants: [] });
  assert.match(reason, /dev-loops-run scripts\/loop\/emit-fixer-work-order\.mjs/);
  for (const source of ["--act-list-file <path> --gate <gate>", "--threads-file <path>", "--review-id <review node id>", "--ci-file <path>"]) assert.ok(reason.includes(source), source);
  assert.doesNotMatch(fixer(`${FX_WT}/test/b.test.mjs`).reason, /emit-fixer-work-order/);
});

test("decideFixerWriteGuard appends the dropped entries to every deny and nothing for an empty list (ADR 3961)", () => {
  const dropped = [{ executionIdentity: "f1-0000abcd", reason: "round_retired; only the outputRef stays writable" }, { executionIdentity: null, reason: "not_bound" }];
  const sentence = "Dropped grants: f1-0000abcd: round_retired; only the outputRef stays writable | (no execution identity): not_bound.";
  for (const [target, over] of [[`${FX_MAIN}/tmp/x.json`, {}], [`${FX_WT}/src/x.mjs`, { grants: [] }], [`${FX_WT}/test/b.test.mjs`, {}]]) {
    const d = fixer(target, { ...over, dropped });
    assert.equal(d.decision, "deny", target);
    assert.ok(d.reason.includes(sentence), target);
    assert.doesNotMatch(fixer(target, over).reason, /Dropped grants/, target);
  }
  assert.match(fixer(`${FX_WT}/src/x.mjs`, { grants: [], dropped }).reason, /FIXER_NO_GRANT/);
  assert.match(fixer(`${FX_MAIN}/tmp/x.json`, { dropped }).reason, /FIXER_MUTATION_BOUNDARY/);
});

test("decideFixerWriteGuard never widens authority: other path, branch, checkout or evidence roots stay denied", () => {
  assert.equal(fixer(`${FX_WT}/test/b.test.mjs`).decision, "deny");
  assert.equal(fixer(`${FX_WT}/srcx/y.mjs`).decision, "deny");
  assert.equal(fixer(`${FX_MAIN}/src/x.mjs`).decision, "deny");
  assert.equal(fixer(`${FX_MAIN}/tmp/work-order-receipts/abc.json`).decision, "deny");
  assert.equal(fixer(`${FX_MAIN}/tmp/gate-fixer/o-r/pr-1/fixer-emit-plan.json`).decision, "deny");
  const grantMain = { ...FX_GRANT, branch: "main", allowedPaths: ["."] };
  assert.equal(fixer(`${FX_MAIN}/tmp/work-order-receipts/abc.json`, { grants: [grantMain] }).decision, "deny");
  for (const rel of ["tmp/src/act.json", "tmp/gate-findings/x.json", "tmp/gate-fixer/o-r/pr-1/f1-0000abcd/other.json"]) {
    assert.equal(fixer(`${FX_MAIN}/${rel}`, { grants: [grantMain] }).decision, "deny", rel);
  }
  assert.equal(fixer(`${FX_MAIN}/src/x.mjs`, { grants: [grantMain] }).decision, "allow");
  assert.equal(fixer(FX_OUTPUT, { grants: [{ ...grantMain, outputRef: `${FX_OUTPUT}.other` }] }).decision, "deny", "only the exact outputRef");
  assert.match(fixer(`${FX_WT}/test/b.test.mjs`).reason, /"test\/b\.test\.mjs" on branch "issue-1"/);
});

test("decideFixerWriteGuard allows scratch outside every checkout and fails closed on unresolvable input", () => {
  assert.equal(fixer("/private/tmp/scratch.txt", { grants: [] }).decision, "allow");
  assert.equal(fixer(null).decision, "deny");
  assert.equal(fixer("src/x.mjs").decision, "deny");
  assert.equal(fixer(`${FX_WT}/src/x.mjs`, { symlinked: true }).decision, "deny");
  assert.equal(fixer("/private/tmp/scratch.txt", { checkouts: [] }).decision, "deny");
});

test("decideFixerWriteGuard leaves every non-fixer agent to the other boundaries", () => {
  for (const agentType of [null, "developer", "dev-loop", "judge"]) {
    assert.equal(decideFixerWriteGuard({ agentType, targetPath: `${FX_MAIN}/src/x.mjs`, checkouts: [], grants: [] }).decision, "allow");
  }
});

test("decideBashGate lets the judge run only the sanctioned work-order pull, fail-closed (ADR 0106)", () => {
  const pull = "dev-loops-run scripts/github/pull-work-order.mjs j1790000000000-abcdef12";
  assert.equal(decideBashGate({ command: pull, agentType: "judge" }).decision, "allow");
  assert.equal(decideBashGate({ command: ` ${pull}\n`, agentType: "dev-loops:judge" }).decision, "allow");
  const threeFlag = "dev-loops-run scripts/github/pull-work-order.mjs --ref judge:o/r#7:draft_gate:abc:j1-abcdef12 --digest ab12 --execution j1-abcdef12";
  for (const command of [undefined, "ls", threeFlag, "bun test", `${threeFlag}; echo "EXIT $?"`, `${threeFlag} | tee x`, "node scripts/github/pull-work-order.mjs j1-abcdef12", `${pull}; echo "EXIT $?"`, `${pull} | tee x`, `${pull} \`id\``, `${pull} --tmp-root /x`]) {
    const d = decideBashGate({ command, agentType: "judge" });
    assert.equal(d.decision, "deny", String(command));
    assert.match(d.reason, /`dev-loops-run scripts\/github\/pull-work-order\.mjs <executionIdentity>`/);
  }
  assert.equal(decideBashGate({ command: "bun test", agentType: "review" }).decision, "allow");
  assert.equal(decideBashGate({ command: "dev-loops-run scripts/github/pull-work-order.mjs r1-abcdef12-u0 > /dev/null", agentType: "review" }).decision, "allow");
  assert.equal(decideBashGate({ command: "dev-loops-run scripts/github/pull-work-order.mjs f1-abcdef12; echo x", agentType: "general-purpose" }).decision, "allow");
});

test("decideBashGate lets the judge run read-only search commands and refuses writers (issue 3092)", () => {
  for (const command of ["grep -n GATE-EXEC-LOW-ROUND-FLOOR skills/docs/gate-review-sub-loop-contract.md", "rg -n 'foo|bar' scripts/loop", "rg -n 'foo$' f", "grep -n 'a|b$' f", `grep -n "a\\|b" -A6 skills/docs/x.md`, "git show abc123:packages/core/src/a.mjs", "git diff abc123..def456 -- scripts/loop/x.mjs", "git diff origin/main...HEAD", "git diff origin/main HEAD", "git diff HEAD~1 HEAD -- x", "rg -n 'a*b' packages", "grep -n 'x?' file.mjs", "git show HEAD:agents/judge.agent.md"]) {
    for (const agentType of ["judge", "dev-loops:judge"]) assert.equal(decideBashGate({ command, agentType }).decision, "allow", command);
  }
  for (const command of ["grep -n x f > out.txt", "grep -n x f >> out.txt", "rg -n x | tee out.txt", "grep -n x f; rm f", "grep -n x f && ls", "grep -n $(id) f", "grep -n `id` f", "grep -n \"$HOME\" f", "grep -n x$ f", "grep -n \"a`b\" f", "grep -n x f\nls",
    "rg -n x --pre ./evil.sh", "git diff --output=out.patch", "git diff --ext-diff", "git show --textconv x", "git log -p", "git -c core.pager=x diff", "grep -n 'unterminated f", "cat f", "sed -n 1,5p f", "grep -n x f < in", "git diff *", "rg -n x *", "grep -n x file?.mjs", "rg -n x [a-z]*", "rg -n x {--pre=./e.sh,f}", "git diff {--output=/x,a..b}", "git diff HEAD agents/judge.agent.md", "git diff", "git diff HEAD", "git diff -- agents/judge.agent.md", "git diff HEAD -- agents/judge.agent.md", "git diff agents/../agents", "git diff HEAD a/../b", "git diff ../x..y", "git diff -S HEAD..HEAD", "git diff -O HEAD..HEAD", "git diff -G HEAD..HEAD", "git diff --output-indicator-new HEAD..HEAD", "git diff -S HEAD main", "git diff '-S' HEAD..main", "git diff \"--word-diff-regex\" HEAD..HEAD", "git diff '--cached' HEAD..main", "git diff '-G' HEAD..HEAD", "git diff \"-O\" HEAD..HEAD",`grep -n "a\\"b" ;rm "c"`]) {
    assert.equal(decideBashGate({ command, agentType: "judge" }).decision, "deny", command);
  }
  assert.equal(decideBashGate({ command: "grep -n x f > out.txt", agentType: "review" }).decision, "allow");
});

test("the judge runs grep and rg with read-only flags in any order", () => {
  for (const command of ["grep -rn x .", "grep -rnE 'a|b' src --include='*.mjs'", "grep -rln x src", "grep -c x f", "rg -l x src", "rg --files src", "rg x -g '*.mjs'"]) {
    for (const agentType of ["judge", "dev-loops:judge"]) assert.equal(decideBashGate({ command, agentType }).decision, "allow", command);
  }
});

test("the judge search check refuses every denied flag and every operator after grep -rn", () => {
  const denied = ["--output=x", "--ext-diff", "--textconv", "--pre=./e.sh", "--hostname-bin=x", "--filter='*:cat %'", "--save-config=x"];
  for (const command of [
    ...denied.flatMap((flag) => [`grep -rn x ${flag} f`, `rg x ${flag} f`]),
    "grep -rn x . > out", "grep -rn x . | head", "grep -rn x .; ls", "grep -rn $(id) .",
  ]) {
    const d = decideBashGate({ command, agentType: "judge" });
    assert.equal(d.decision, "deny", command);
    assert.match(d.reason.split("\n").at(-1), /^policy-hook: JUDGE_READ_BOUNDARY;/);
  }
});

test("the judge search check sees through quoted flags and matches exact option names (issue 3092)", () => {
  for (const command of ["git diff '--output=/x'", "rg -n x '--pre=./e.sh' f", "git diff '--ext-diff'", "git show '--textconv' x", `git diff "--output=/x"`, "git diff --output", "git diff --hostname-bin x"]) {
    assert.equal(decideBashGate({ command, agentType: "judge" }).decision, "deny", command);
  }
  for (const command of ["git show --pretty=format:%H HEAD", "grep -n --extended-regexp x f", "git diff --output-indicator-new=+ abc123..def456"]) {
    assert.equal(decideBashGate({ command, agentType: "judge" }).decision, "allow", command);
  }
});

test("the judge search check denies abbreviated writer options of 3+ characters and allows a bare --text (issue 3092)", () => {
  for (const command of ["git show --out=/tmp/judge.patch HEAD", "git diff --out=/tmp/judge.patch HEAD~1 HEAD", "git show --ext-dif HEAD", "git show --textc HEAD", "git show --pre HEAD", "git diff --host x HEAD~1 HEAD", "git -C /wt show HEAD"]) {
    assert.equal(decideBashGate({ command, agentType: "judge" }).decision, "deny", command);
  }
  for (const command of ["git show --text HEAD", "git show --pretty=short HEAD", "grep -n --extended-regexp x f"]) {
    assert.equal(decideBashGate({ command, agentType: "judge" }).decision, "allow", command);
  }
});

test("the judge refusal names Read, its offset and limit and the allowed search commands, never Grep or Glob (issue 3092)", () => {
  const { reason } = decideBashGate({ command: "ls", agentType: "judge" });
  assert.match(reason, /`Read`/);
  assert.match(reason, /offset and limit/);
  for (const cmd of ["`grep`", "`rg`", "git show", "git diff"]) assert.ok(reason.includes(cmd), cmd);
  assert.match(reason, /single quotes/);
  assert.match(reason, /`git diff` only as a range such as `origin\/main\.\.\.<headSha>` or two revisions/);
  assert.match(reason, /glob characters/);
  assert.ok(reason.includes("git show <headSha>:<path>"));
  assert.ok(reason.includes("without `-C`"));
  assert.match(reason, /`Read` at its absolute path under the evidence read.s `worktree:` line/);
  assert.doesNotMatch(reason, /Grep|Glob/);
});

test("parseSanctionedPullLine accepts only the exact trimmed short pull line", () => {
  assert.deepEqual(parseSanctionedPullLine(" dev-loops-run scripts/github/pull-work-order.mjs r1-abcdef12-u3\n"), { executionIdentity: "r1-abcdef12-u3" });
  for (const command of [null, "dev-loops-run scripts/github/pull-work-order.mjs --ref fixer:o/r#7:x --digest sha256:ab --execution f1-abcdef12", "dev-loops-run scripts/github/pull-work-order.mjs x1-abcdef12", "dev-loops-run scripts/github/pull-work-order.mjs f1-abcdef12 f2-abcdef12", "dev-loops-run scripts/github/pull-work-order.mjs f1-abcdef12;id"]) {
    assert.equal(parseSanctionedPullLine(command), null, String(command));
  }
  assert.equal(isFixerPullAttempt("cd /w && dev-loops-run scripts/github/pull-work-order.mjs f1-abcdef12"), true);
  assert.equal(isFixerPullAttempt("dev-loops-run scripts/github/pull-work-order.mjs r1-abcdef12-u0; echo"), false);
  assert.equal(isFixerPullAttempt("echo f1-abcdef12"), false);
});

test("decideBashGate denies a fixer pull that is not the exact sanctioned line and prints the line to run", () => {
  const id = "f1790630175394-a189d082";
  const pull = `dev-loops-run scripts/github/pull-work-order.mjs ${id}`;
  for (const agentType of ["fixer", "dev-loops:fixer"]) {
    assert.equal(decideBashGate({ command: pull, agentType }).decision, "allow");
    const threeFlag = `dev-loops-run scripts/github/pull-work-order.mjs --ref fixer:o/r#7:${"a".repeat(40)}:${id} --digest sha256:ab --execution ${id}`;
    for (const command of [threeFlag, `${pull}; echo "EXIT $?"`, `cd /tmp/worktrees/w && ${pull}`, `${pull} >/dev/null`, `node scripts/github/pull-work-order.mjs ${id}`, `${threeFlag}; echo "EXIT $?"`]) {
      const d = decideBashGate({ command, agentType });
      assert.equal(d.decision, "deny", command);
      assert.ok(d.reason.includes(`\`${pull}\``), d.reason);
      assert.match(d.reason, /alone, with no prefix, suffix, redirect/);
      assert.doesNotMatch(d.reason, /3-flag/);
    }
  }
  assert.equal(decideBashGate({ command: "bun test", agentType: "fixer" }).decision, "allow");
});

test("decideJudgeWriteGuard lets the judge write only its verdict files under an anchored gate-judge root, fail-closed (ADR 0106)", () => {
  const gateJudgeRoots = ["/r/tmp/gate-judge", "/r/tmp/worktrees/w/tmp/gate-judge"];
  const dir = "/r/tmp/gate-judge/o-r/pr-7/draft_gate-abc/j1-aa";
  for (const agentType of ["judge", "dev-loops:judge"]) {
    assert.equal(decideJudgeWriteGuard({ agentType, targetPath: `${dir}/judge-verdict.json`, gateJudgeRoots }).decision, "allow");
    assert.equal(decideJudgeWriteGuard({ agentType, targetPath: `${dir}/spec-authority-verdict.json`, gateJudgeRoots }).decision, "allow");
  }
  assert.equal(decideJudgeWriteGuard({ agentType: "judge", targetPath: "/r/tmp/worktrees/w/tmp/gate-judge/o-r/x/judge-verdict.json", gateJudgeRoots }).decision, "allow");
  for (const targetPath of [null, "", "tmp/gate-judge/o-r/judge-verdict.json", "/r/scripts/github/pull-work-order.mjs", "/r/package.json",
    `${dir}/package.json`, `${dir}/judge-emit-plan.json`, "/r/tmp/gate-judge/judge-verdict.json", `${dir}/../../../../../scripts/judge-verdict.json`,
    "/r/gate-judge/o-r/pr-7/x/judge-verdict.json", "/r/tmp/gate-context/o-r/pr-7/x/judge-verdict.json",
    "/private/tmp/gate-judge/z/judge-verdict.json", "/r/scripts/tmp/gate-judge/z/judge-verdict.json", "/r/tmp/gate-judge-x/z/judge-verdict.json"]) {
    assert.equal(decideJudgeWriteGuard({ agentType: "judge", targetPath, gateJudgeRoots }).decision, "deny", String(targetPath));
  }
  assert.equal(decideJudgeWriteGuard({ agentType: "judge", targetPath: `${dir}/judge-verdict.json` }).decision, "deny", "no roots denies");
  assert.equal(decideJudgeWriteGuard({ agentType: "judge", targetPath: `${dir}/judge-verdict.json`, gateJudgeRoots, symlinked: true }).decision, "deny", "symlink denies");
  assert.equal(decideJudgeWriteGuard({ agentType: "developer", targetPath: "/r/package.json" }).decision, "allow");
  assert.equal(decideJudgeWriteGuard({ agentType: null, targetPath: null }).decision, "allow");
});

test("decideJudgeWriteGuard allows a verdict file in the emitter layout under an indexed safe root and denies every other shape", () => {
  const parent = mkdtempSync(path.join(tmpdir(), "judge-write-"));
  const root = indexedRoot(parent);
  const bare = path.join(parent, "bare");
  const layout = (r, identity = ROOT_ID, file = "judge-verdict.json", extra = "") => `${r}/tmp/gate-judge/o-r/pr-7/draft_gate-abc${extra}/${identity}/${file}`;
  const decide = (targetPath, symlinked = false) => decideJudgeWriteGuard({ agentType: "judge", targetPath, gateJudgeRoots: [], symlinked, layoutVerdictIndexed: isIndexedEmitterVerdict(targetPath) });
  assert.equal(judgeVerdictRoot(layout(root)), root);
  assert.equal(judgeVerdictRoot(`${root}/tmp/gate-judge/o-r/pr-7/judge-verdict.json`), null);
  assert.equal(decide(layout(root)).decision, "allow");
  assert.equal(decide(layout(root, ROOT_ID, "spec-authority-verdict.json")).decision, "allow");
  assert.equal(judgeVerdictRoot("rel/tmp/gate-judge/a/b/c/d/e.json"), null);
  assert.equal(judgeVerdictRoot(null), null);
  assert.equal(isRootPullLineWithIndexEntry(undefined), false);
  writeFileSync(path.join(root, "tmp", "work-order-executions", "r1-0123abcd.json"), "{}");
  const denied = [
    layout(root, "r1-0123abcd"), // an indexed reviewer identity, not a judge identity
    layout(root, "notanid"), // not an execution identity
    layout(bare), // a root with no index entry for the identity
    layout(root, ROOT_ID, "notes.json"), // not a verdict file
    layout(root, "j9-0123abcd"), // another identity under the same root
    layout(root, ROOT_ID, "judge-verdict.json", "/extra"), // one directory level more
    `${root}/tmp/gate-judge/o-r/draft_gate-abc/${ROOT_ID}/judge-verdict.json`, // one directory level less
    layout(`${parent}/a b`), // a root outside the safe pattern
  ];
  for (const targetPath of denied) {
    const d = decide(targetPath);
    assert.equal(d.decision, "deny", targetPath);
    assert.match(d.reason, /JUDGE_WRITE_BOUNDARY/);
  }
  const symlinked = decide(layout(root), true);
  assert.equal(symlinked.decision, "deny");
  assert.match(symlinked.reason, /JUDGE_WRITE_BOUNDARY/);
});

// ---------------------------------------------------------------------------
// decideAgentDispatch: only the gate coordinator dispatches the round's
// review and judge agents, and only with the emitted dispatchPrompt verbatim.
// ---------------------------------------------------------------------------

const IDENTITIES = { review: "r1790000000000-abcdef12-u3", judge: "j1790000000000-abcdef12", fixer: "f1790000000000-abcdef12" };
const pointer = (role) => buildDispatchPointer({ workOrderRef: `${role}:o/r#7:draft_gate:abc123:u1`, executionIdentity: IDENTITIES[role] });
const shortPointer = (role) => `Run \`dev-loops-run scripts/github/pull-work-order.mjs ${IDENTITIES[role]}\`; follow its printed work order exactly. Exit 1: report its JSON verbatim, stop.`;
const dispatch = (callerAgentType, targetAgentType, prompt = "anything") => decideAgentDispatch({ callerAgentType, targetAgentType, prompt });
const REVIEW_POINTER = pointer("review");
const WRAPPED_PULL_PROMPTS = [`${REVIEW_POINTER}\n`, ` ${REVIEW_POINTER}`, `cd /w && ${REVIEW_POINTER}`, `${REVIEW_POINTER} Also check the docs.`, pointer("judge"), "Run `dev-loops-run scripts/github/pull-work-order.mjs r1790650082544-67ff78cc-u0`; follow it.",
  "dev-loops-run scripts/github/pull-work-order.mjs --digest ab12cd --ref review:o/r#7:draft_gate:abc123:u1 --execution x1-aa",
  "dev-loops-run scripts/github/pull-work-order.mjs --ref=review:o/r#7:draft_gate:abc123:u1 --digest ab12cd --execution x1-aa",
  "dev-loops-run 'scripts/github/pull-work-order.mjs' --ref review:o/r#7:draft_gate:abc123:u1 --digest ab12cd --execution x1-aa",
  "dev-loops-run scripts/github/pull-work-order.mjs \\\n  --ref review:o/r#7:draft_gate:abc123:u1 --digest ab12cd --execution x1-aa",
  "Pull your unit: $W/pull-work-order.mjs --ref \"judge:o/r#7:draft_gate:abc123:j1\"",
];
const SHORT_POINTER_PROMPTS = [shortPointer("review"), `cd /w && ${shortPointer("judge")}`, "Run `dev-loops-run scripts/github/pull-work-order.mjs r1-abcdef12-u0` now.", "pull-work-order.mjs f2-abcdef12"];
const PRE_PR_PROSE_PROMPTS = [
  "Pre-PR full review of branch issue-7 against origin/main.",
  "Pre-PR review of the fix: git diff abc123..def456.",
  "Pre-PR review: the fix edits scripts/github/pull-work-order.mjs; check its --ref parsing.",
  "Pre-PR review of changes to pull-work-order.mjs and its tests.",
  "Pre-PR review of act item 3 (fingerprint 4caee3321a4f9d3a) at head e20270eebd9144c0c2a793ab1766011cc436adc6.",
  "Check that the review agent definition names the judge: role and the fixer: boundary.",
  "Pre-PR review of act item 1: judgeRationale cites review:o/r#7:draft_gate:abc123:u1 and execution r1790650082544-67ff78cc.",
  "",
  null,
];
const MAIN_SESSION_FORM = "run `dev-loops-run scripts/loop/emit-coordinator-work-order.mjs --entry fresh --harness <claude|pi|codex> --repo <owner/name> --pr <n> --review` and dispatch its printed `dispatchPayload` unchanged to the `dev-loop` coordinator";

test("decideAgentDispatch denies gate-pointer review and judge dispatches from the dev-loop coordinator", () => {
  for (const caller of ["dev-loop", "dev-loops:dev-loop"]) {
    for (const target of ["review", "judge", "dev-loops:review"]) {
      const d = dispatch(caller, target, pointer("review"));
      assert.equal(d.decision, "deny", `${caller} -> ${target}`);
      assert.match(d.reason, /^GATE_COORDINATOR_REQUIRED/);
      assert.match(d.reason, /GATE-EXEC-GATE-COORDINATOR/);
      assert.match(d.reason, /`gate-coordinator` agent/);
      assert.match(d.reason, /dev-loops-run --repo-root <worktree> scripts\/loop\/emit-gate-coordinator-work-order\.mjs.*`dispatchPayload`.*unchanged/);
    }
  }
});

test("decideAgentDispatch denies every judge dispatch from the dev-loop coordinator, pointer or not", () => {
  for (const caller of ["dev-loop", "dev-loops:dev-loop"]) {
    for (const prompt of [pointer("judge"), "Judge PR 7.", "", null]) {
      const d = dispatch(caller, "judge", prompt);
      assert.equal(d.decision, "deny", `${caller} ${JSON.stringify(prompt)}`);
      assert.match(d.reason, /^GATE_COORDINATOR_REQUIRED/);
    }
  }
});

test("decideAgentDispatch lets the dev-loop coordinator dispatch only an emitted standalone review-gate judge pointer", () => {
  const reviewJudge = shortPointer("judge");
  const REVIEW_JUDGE_REF = "judge:o/r#7:review:abc123:j1790000000000-abcdef12";
  const dispatchJudge = (caller, prompt, judgeWorkOrderRef) => decideAgentDispatch({ callerAgentType: caller, targetAgentType: "judge", prompt, judgeWorkOrderRef });
  for (const caller of ["dev-loop", "dev-loops:dev-loop"]) {
    assert.equal(dispatchJudge(caller, reviewJudge, REVIEW_JUDGE_REF).decision, "allow", caller);
    for (const prompt of [`cd /w && ${reviewJudge}`, `${reviewJudge} extra`, "Judge PR 7 review:", null]) {
      assert.equal(dispatchJudge(caller, prompt, REVIEW_JUDGE_REF).decision, "deny", JSON.stringify(prompt));
    }
    assert.equal(dispatchJudge(caller, reviewJudge, REVIEW_JUDGE_REF.replace(":review:", ":external_threads:")).decision, "allow", `${caller} thread mode`);
    assert.equal(dispatchJudge(caller, reviewJudge, REVIEW_JUDGE_REF.replace(":review:", ":issue_triage:")).decision, "allow", `${caller} triage mode`);
    // A lifecycle-gate ref and an unresolved (absent or empty) ref stay denied.
    for (const ref of ["judge:o/r#7:draft_gate:abc123:j1790000000000-abcdef12", "judge:o/r#7:pre_approval_gate:abc123:j1790000000000-abcdef12", "", null, undefined]) {
      const d = dispatchJudge(caller, reviewJudge, ref);
      assert.equal(d.decision, "deny", String(ref));
      assert.match(d.reason, /^GATE_COORDINATOR_REQUIRED/);
    }
    assert.equal(dispatch(caller, "review", reviewJudge).decision, "deny", "the exemption is judge-only");
  }
});

test("decideAgentDispatch denies the former 3-flag standalone-review judge pointer from the dev-loop coordinator", () => {
  const old = `Run \`dev-loops-run scripts/github/pull-work-order.mjs --ref judge:o/r#7:review:${"a".repeat(40)}:scope --digest sha256:${"b".repeat(64)} --execution j1790000000000-abcdef12\`; follow its printed work order exactly. Exit 1: report its JSON verbatim, stop.`;
  for (const caller of ["dev-loop", "dev-loops:dev-loop"]) {
    const d = decideAgentDispatch({ callerAgentType: caller, targetAgentType: "judge", prompt: old, judgeWorkOrderRef: "judge:o/r#7:review:abc123:j1790000000000-abcdef12" });
    assert.equal(d.decision, "deny", caller);
    assert.match(d.reason, /^GATE_COORDINATOR_REQUIRED/);
  }
});

test("decideAgentDispatch denies a dev-loop review dispatch that carries a wrapped work-order pull", () => {
  for (const caller of ["dev-loop", "dev-loops:dev-loop"]) {
    for (const target of ["review", "dev-loops:review"]) {
      for (const prompt of WRAPPED_PULL_PROMPTS) {
        const d = dispatch(caller, target, prompt);
        assert.equal(d.decision, "deny", `${caller} -> ${target} ${JSON.stringify(prompt)}`);
        assert.match(d.reason, /^GATE_COORDINATOR_REQUIRED/);
      }
    }
  }
});

test("decideAgentDispatch denies a dev-loop review dispatch that carries a short pointer of any EXECUTION_IDENTITY_RE shape", () => {
  for (const prompt of SHORT_POINTER_PROMPTS) {
    const d = dispatch("dev-loop", "review", prompt);
    assert.equal(d.decision, "deny", JSON.stringify(prompt));
    assert.match(d.reason, /^GATE_COORDINATOR_REQUIRED/);
  }
});

test("decideAgentDispatch allows the dev-loop coordinator's prose-briefed pre-PR review dispatches", () => {
  for (const caller of ["dev-loop", "dev-loops:dev-loop"]) {
    for (const target of ["review", "dev-loops:review"]) {
      for (const prompt of PRE_PR_PROSE_PROMPTS) {
        assert.equal(dispatch(caller, target, prompt).decision, "allow", `${caller} -> ${target} ${JSON.stringify(prompt)}`);
      }
    }
  }
});

test("decideAgentDispatch denies a main-session review or judge dispatch that carries a work-order pull", () => {
  const expectedLast = withHookMarker("GATE_COORDINATOR_REQUIRED", "", MAIN_SESSION_FORM).slice(1);
  for (const caller of [null, undefined, ""]) {
    for (const target of ["review", "dev-loops:review", "otherplugin:review", "judge", "dev-loops:judge"]) {
      for (const prompt of [...WRAPPED_PULL_PROMPTS, ...SHORT_POINTER_PROMPTS]) {
        const label = `${JSON.stringify(caller)} -> ${target} ${JSON.stringify(prompt)}`;
        const d = dispatch(caller, target, prompt);
        assert.equal(d.decision, "deny", label);
        assert.match(d.reason, /^GATE_COORDINATOR_REQUIRED/, label);
        assert.match(d.reason, /from the main session/, label);
        // The recovery is the emitter, whose typed startup field carries the route flags; a prose dispatch is no recovery.
        assert.ok(d.reason.includes("scripts/loop/emit-coordinator-work-order.mjs --entry fresh --harness <claude|pi|codex> --repo <owner/name> --pr <n> --review"), label);
        assert.ok(d.reason.includes("(plus `--auto` when the operator gave it)"), label);
        assert.ok(!d.reason.includes("state `--auto` in the dispatch prompt"), label);
        const lines = d.reason.split("\n");
        assert.equal(lines.at(-1), expectedLast, label);
        assert.equal(lines.filter((l) => /^(?:policy-hook|stop):/.test(l)).length, 1, label);
      }
    }
  }
});

test("decideAgentDispatch denies a main-session judge pointer whether or not the execution index resolves it", () => {
  for (const target of ["judge", "dev-loops:judge"]) {
    for (const judgeWorkOrderRef of [null, "judge:o/r#7:review:abc123:j1790000000000-abcdef12"]) {
      const d = decideAgentDispatch({ callerAgentType: null, targetAgentType: target, prompt: shortPointer("judge"), judgeWorkOrderRef });
      assert.equal(d.decision, "deny", `${target} ${judgeWorkOrderRef}`);
      assert.match(d.reason, /^GATE_COORDINATOR_REQUIRED/);
    }
  }
});

test("decideAgentDispatch names the prose-brief recovery when a main-session prose brief quotes a work-order ref", () => {
  const d = dispatch(null, "review", "Simplicity review of this spec: the hook denies a prompt that names pull-work-order with a judge:o/r#7:review: ref.");
  assert.equal(d.decision, "deny");
  assert.match(d.reason, /^GATE_COORDINATOR_REQUIRED/);
  assert.ok(d.reason.includes("pass the text by file path or remove the token"));
});

test("decideAgentDispatch allows main-session prose review and judge dispatches and other main-session targets", () => {
  for (const caller of [null, undefined]) {
    for (const target of ["review", "dev-loops:review", "judge"]) {
      for (const prompt of PRE_PR_PROSE_PROMPTS) {
        assert.equal(dispatch(caller, target, prompt).decision, "allow", `${JSON.stringify(caller)} -> ${target} ${JSON.stringify(prompt)}`);
      }
    }
  }
  assert.equal(dispatch(null, "Explore", REVIEW_POINTER).decision, "allow");
});

test("decideAgentDispatch keeps the dev-loop coordinator deny reason and marker", () => {
  const d = dispatch("dev-loop", "review", REVIEW_POINTER);
  assert.ok(!d.reason.includes("main session"));
  assert.equal(d.reason.split("\n").at(-1), withHookMarker("GATE_COORDINATOR_REQUIRED", "").slice(1));
});

test("decideAgentDispatch allows the gate coordinator to relay an emitted pointer of the same role", () => {
  for (const caller of ["gate-coordinator", "dev-loops:gate-coordinator"]) {
    assert.equal(dispatch(caller, "review", pointer("review")).decision, "allow");
    assert.equal(dispatch(caller, "judge", pointer("judge")).decision, "allow");
    assert.equal(dispatch(caller, "dev-loops:judge", pointer("judge")).decision, "allow");
  }
});

test("decideAgentDispatch denies a gate-coordinator relay that is not the emitted pointer verbatim", () => {
  const p = pointer("review");
  for (const prompt of [
    `Review PR 7 carefully.\n${p}`,
    `${p}\nAlso check the tests.`,
    `cd /tmp/worktrees/pr-7 && ${p}`,
    pointer("judge"),
    `${p} --same-head-retry`,
    "",
    null,
  ]) {
    const d = dispatch("gate-coordinator", "review", prompt);
    assert.equal(d.decision, "deny", JSON.stringify(prompt));
    assert.match(d.reason, /^GATE_DISPATCH_NOT_VERBATIM/);
  }
  assert.equal(dispatch("gate-coordinator", "judge", pointer("review")).decision, "deny");
  assert.equal(dispatch("gate-coordinator", "judge", shortPointer("review")).decision, "deny");
  assert.equal(dispatch("gate-coordinator", "judge", shortPointer("fixer")).decision, "deny");
  for (const pointerText of [p, shortPointer("review")]) {
    const padded = pointerText.replace("r1790000000000", `r1${"0".repeat(DISPATCH_POINTER_MAX_BYTES)}`);
    const d = dispatch("gate-coordinator", "review", padded);
    assert.ok(Buffer.byteLength(padded) > DISPATCH_POINTER_MAX_BYTES);
    assert.equal(d.decision, "deny");
    assert.match(d.reason, /^GATE_DISPATCH_NOT_VERBATIM/);
  }
});

test("decideAgentDispatch allows the short pointer of every role; the core byte limit is the protocol's", () => {
  assert.equal(CORE_DISPATCH_POINTER_MAX_BYTES, DISPATCH_POINTER_MAX_BYTES);
  assert.equal(dispatch("gate-coordinator", "review", shortPointer("review")).decision, "allow");
  assert.equal(dispatch("gate-coordinator", "judge", shortPointer("judge")).decision, "allow");
  // The fixer's own guard is its Bash pull-line binding: each fixer pointer's backtick command parses to
  // the fixer identity, and a suffixed line parses to nothing.
  for (const p of [pointer("fixer"), shortPointer("fixer")]) {
    assert.equal(dispatch("dev-loop", "fixer", p).decision, "allow");
    const command = p.match(/`([^`]+)`/)[1];
    assert.equal(parseSanctionedPullLine(command)?.executionIdentity, IDENTITIES.fixer, command);
    assert.equal(parseSanctionedPullLine(`${command} ; echo "EXIT $?"`), null, command);
  }
});

test("decideAgentDispatch denies every other target from the gate coordinator", () => {
  for (const target of ["fixer", "developer", "dev-loop", "general-purpose", "gate-coordinator", null]) {
    const d = dispatch("gate-coordinator", target, pointer("review"));
    assert.equal(d.decision, "deny", String(target));
    assert.match(d.reason, /^GATE_COORDINATOR_DISPATCH_SCOPE/);
  }
});

test("decideAgentDispatch does not block other dispatches", () => {
  for (const target of ["general-purpose"]) {
    assert.equal(dispatch("dev-loop", target).decision, "allow", target);
  }
  for (const target of ["review", "judge"]) {
    assert.equal(dispatch(null, target, "Review PR 7 with the correctness angle.").decision, "allow", `main session -> ${target}`);
    assert.equal(dispatch(undefined, target).decision, "allow");
  }
  assert.equal(dispatch("developer", "review").decision, "allow");
});

// One pointer-dispatch rule for every role (ADR 2482, A9): the dispatcher of each role allows its own pointer, plain or `--repo-root`, and denies the rest.
const POINTER_ID = { review: "r1790000000000-abcdef12-u3", judge: IDENTITIES.judge, fixer: IDENTITIES.fixer, refiner: "s1790000000000-abcdef12", "dev-loop": "c1790000000000-abcdef12", "gate-coordinator": "g1790000000000-abcdef12" };
const POINTER_DISPATCHERS = { review: "gate-coordinator", judge: "gate-coordinator", fixer: "dev-loop", refiner: null, "dev-loop": null, "gate-coordinator": "dev-loop" };
const PREFIX_OF = { review: "r", judge: "j", fixer: "f", refiner: "s", "dev-loop": "c", "gate-coordinator": "g" };
const pointerOf = (target, root = "") => `Run \`dev-loops-run ${root}scripts/github/pull-work-order.mjs ${POINTER_ID[target]}\`; follow its printed work order exactly. Exit 1: report its JSON verbatim, stop.`;

for (const target of Object.keys(POINTER_ID)) {
  test(`decideAgentDispatch allows the ${target} pointer and denies prose, a suffix, a wrong prefix and an oversized prompt from its dispatcher`, () => {
    const caller = POINTER_DISPATCHERS[target];
    for (const prompt of [pointerOf(target), pointerOf(target, "--repo-root /work/repo "), `${pointerOf(target)}\n`]) {
      assert.equal(dispatch(caller, target, prompt).decision, "allow", JSON.stringify(prompt));
    }
    const wrongPrefix = pointerOf(target).replace(POINTER_ID[target], `${PREFIX_OF[target] === "c" ? "d" : "c"}${POINTER_ID[target].slice(1)}`);
    const oversized = pointerOf(target).replace(POINTER_ID[target], `${PREFIX_OF[target]}1${"0".repeat(DISPATCH_POINTER_MAX_BYTES)}${POINTER_ID[target].slice(1)}`);
    for (const prompt of ["Run the work for PR 7.", `${pointerOf(target)} Also check the docs.`, `cd /w && ${pointerOf(target)}`, wrongPrefix, oversized, "", null]) {
      const d = dispatch(caller, target, prompt);
      assert.equal(d.decision, "deny", JSON.stringify(prompt)?.slice(0, 80));
      assert.match(d.reason, /^GATE_(?:DISPATCH_NOT_VERBATIM|COORDINATOR_REQUIRED)/);
    }
  });
}

test("refiner dispatch requires the emitted pointer from both the main session and a delegating role", () => {
  for (const caller of [null, "dev-loop"]) {
    for (const target of ["refiner", "dev-loops:refiner"]) {
      const { decision, reason } = dispatch(caller, target, "Refine the issue.");
      assert.equal(decision, "deny");
      assert.match(reason, /emit-worker-work-order\.mjs --role refiner/);
      assert.equal(dispatch(caller, target, pointerOf("refiner")).decision, "allow");
    }
  }
  assert.equal(dispatch(null, "another-plugin:refiner").decision, "allow");
});

test("a prose gate-coordinator dispatch is denied and names its emitter, from the dev-loop coordinator and the plugin namespace alike", () => {
  for (const target of ["gate-coordinator", "dev-loops:gate-coordinator"]) {
    const { decision, reason } = dispatch("dev-loop", target, "Run the draft_gate round for PR 7.");
    assert.equal(decision, "deny", target);
    assert.match(reason, /dev-loops-run --repo-root <worktree> scripts\/loop\/emit-gate-coordinator-work-order\.mjs --harness claude --repo <owner\/name> --pr <n> --gate/);
    assert.equal(dispatch("dev-loop", target, pointerOf("gate-coordinator")).decision, "allow", target);
  }
});

test("decideAgentDispatch denies a main-session fresh dev-loop dispatch that is not the pointer and names the emitter command", () => {
  for (const caller of [null, undefined, ""]) {
    for (const target of ["dev-loop", "dev-loops:dev-loop"]) {
      const d = dispatch(caller, target, "Start the loop for issue 7: run `loop startup --issue 7`.");
      assert.equal(d.decision, "deny", `${caller} -> ${target}`);
      assert.match(d.reason, /^GATE_DISPATCH_NOT_VERBATIM/);
      assert.ok(d.reason.includes("scripts/loop/emit-coordinator-work-order.mjs --entry fresh"), d.reason);
      assert.ok(d.reason.includes("--entry queue|direct --input"), d.reason);
      assert.equal(dispatch(caller, target, pointerOf("dev-loop")).decision, "allow");
    }
  }
});

test("the review-route recovery chain ends in an allow: the denied prose dispatch names the emitter, and the pointer it prints is allowed from the main session", () => {
  const denied = dispatch(null, "review", WRAPPED_PULL_PROMPTS[0]);
  assert.equal(denied.decision, "deny");
  const command = /Run `(dev-loops-run scripts\/loop\/emit-coordinator-work-order\.mjs [^`]+)`/.exec(denied.reason)?.[1];
  assert.ok(command, denied.reason);
  // The named command is the fresh-entry form with the review route; it takes the flags the emitter validates.
  assert.match(command, /^dev-loops-run scripts\/loop\/emit-coordinator-work-order\.mjs --entry fresh --harness <claude\|pi\|codex> --repo <owner\/name> --pr <n> --review$/);
  // The prose dispatch it replaces is denied with the same emitter in the coordinator denial, and the emitted pointer passes.
  const prose = dispatch(null, "dev-loop", "Run `loop startup --pr 7 --review`, and --auto.");
  assert.equal(prose.decision, "deny");
  assert.ok(prose.reason.includes("(--issue <n> [--lightweight | --ux-refine] | --pr <n> [--review | --ui-review] | --spike <path> | --plan-file <path> | --lightweight --lightweight-text <text>) [--auto]"), prose.reason);
  for (const target of ["dev-loop", "dev-loops:dev-loop"]) assert.equal(dispatch(null, target, pointerOf("dev-loop")).decision, "allow", target);
});

test("decideAgentDispatch names the fixer emitter when the dev-loop coordinator dispatches a prose fixer", () => {
  const d = dispatch("dev-loop", "fixer", "Fix the findings.");
  assert.equal(d.decision, "deny");
  assert.ok(d.reason.includes("scripts/loop/emit-fixer-work-order.mjs"), d.reason);
  assert.equal(dispatch("developer", "fixer", "Fix the findings.").decision, "allow", "other callers keep their path");
});

test("decideFixerWriteGuard names the context pull, then the template pull, in the no-grant denial", () => {
  const d = decideFixerWriteGuard({ agentType: "fixer", targetPath: "/r/x", checkouts: [{ root: "/r", branch: "main" }], grants: [] });
  assert.equal(d.decision, "deny");
  assert.ok(d.reason.includes("pull-work-order.mjs <executionIdentity>`), then its role template (`dev-loops-run scripts/github/pull-work-order.mjs --role fixer <executionIdentity>`)"), d.reason);
});

test("the gate coordinator keeps the dev-loop coordinator boundaries under strict mode", () => {
  for (const agentType of ["gate-coordinator", "dev-loops:gate-coordinator"]) {
    assert.equal(decideCoordinatorWriteGuard({ filePath: "packages/core/src/x.mjs", isRepoMutation: true, enforce: true, agentType }).decision, "deny");
    const d = decideBashGate({ command: "bun run verify", repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, agentType, enforceCoordinator: true });
    assert.equal(d.decision, "deny");
    assert.match(d.reason, /COORDINATOR-VERIFY-BOUNDARY/);
  }
});

test("decideBashGate denies raw PR-body writes naming the sanctioned writers (ADR-TRIPWIRE-STANDING-WAIVER)", () => {
  const gate = (command) => decideBashGate({ command, repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET });
  for (const command of [
    "gh pr edit 5 --body-file pr.md",
    "gh pr edit 5 --repo mfittko/dev-loops --body 'adr-tripwire:allow because'",
    `gh api -X PATCH repos/${TARGET}/pulls/5 -f body=@pr.md`,
    `gh api --method PATCH repos/${TARGET}/pulls/5 -F body=@pr.md`,
  ]) {
    const d = gate(command);
    assert.equal(d.decision, "deny", command);
    assert.match(d.reason, /ADR-TRIPWIRE-STANDING-WAIVER/);
    assert.match(d.reason, /dev-loops-run cli\/index\.mjs pr edit/);
    assert.match(d.reason, /decision record.*GitHub UI/);
  }
});

test("decideBashGate lets non-body PR edits, the sanctioned CLI and other repos through the PR-body deny", () => {
  const gate = (command, repoSlug = TARGET) => decideBashGate({ command, repoSlug, inManagedContext: true, managedRepoSlug: TARGET });
  assert.equal(gate("gh pr edit 5 --add-assignee me").decision, "allow");
  assert.equal(gate(`gh api -X PATCH repos/${TARGET}/pulls/5 -f title=new`).decision, "allow");
  assert.equal(gate("dev-loops-run cli/index.mjs pr edit --repo mfittko/dev-loops --pr 5 --body-file pr.md").decision, "allow");
  assert.equal(gate("gh pr edit 5 --body-file pr.md", "someone/else").decision, "allow");
});

test("decideBashGate denies hardened raw body-write forms in launcher-only wording (ADR-TRIPWIRE-STANDING-WAIVER)", () => {
  const gate = (command) => decideBashGate({ command, repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET });
  for (const command of [
    `gh -R ${TARGET} pr edit 5 --body-file pr.md`,
    `gh api -X PATCH repos/${TARGET}/issues/5 -f body=x`,
    `gh api repos/${TARGET}/pulls/5 -f body=x`,
    `gh api -X PATCH repos/${TARGET}/pulls/5 --input p.json`,
    "gh api -X PATCH repos/{owner}/{repo}/pulls/5 -f body=x",
    "gh api -X PATCH pulls/5?x=1 -f body=x",
    `gh api graphql -f query='mutation { updatePullRequest(input:{pullRequestId:"X", body:"b"}) { clientMutationId } }'`,
    `bash -c "gh pr edit 5 --body x"`,
  ]) {
    const d = gate(command);
    assert.equal(d.decision, "deny", command);
    assert.match(d.reason, /ADR-TRIPWIRE-STANDING-WAIVER/, command);
    assert.match(d.reason, /dev-loops-run cli\/index\.mjs pr edit/, command);
  }
  for (const command of [
    `gh pr edit 5 --title "fix --body flag"`,
    "gh pr edit 5 --add-assignee me",
    `gh api -X POST repos/${TARGET}/pulls/5/comments -f body=x`,
    `gh api -X PATCH repos/${TARGET}/issues/5 -f title=x`,
  ]) {
    assert.equal(gate(command).decision, "allow", command);
  }
});

test("decideBashGate denies a timeout wrapper in front of a sanctioned command and names --timeout (issue 2755)", () => {
  const gate = (command, agentType) => decideBashGate({ command, repoSlug: TARGET, inManagedContext: true, managedRepoSlug: TARGET, agentType });
  for (const agentType of [null, "dev-loop"]) {
    const denied = gate("timeout 300 dev-loops-run scripts/github/wait-pr-checks.mjs --repo mfittko/dev-loops --pr 5", agentType);
    assert.equal(denied.decision, "deny");
    assert.match(denied.reason, /--timeout/);
    assert.equal(gate("dev-loops-run scripts/github/wait-pr-checks.mjs --repo mfittko/dev-loops --pr 5 --timeout 300", agentType).decision, "allow");
  }
  assert.equal(decideBashGate({ command: "timeout 300 dev-loops-run scripts/github/merge-pr.mjs", repoSlug: "someone/else", inManagedContext: true, managedRepoSlug: TARGET, agentType: null }).decision, "allow");
});

test("decideAgentDispatch (#3199): a gate-coordinator relay ignores leading and trailing whitespace only", () => {
  for (const target of ["review", "judge"]) {
    for (const wrap of [(p) => p, (p) => `${p}\n`, (p) => `${p} `, (p) => `${p}\r\n`, (p) => ` ${p}`]) {
      assert.equal(dispatch("gate-coordinator", target, wrap(pointer(target))).decision, "allow", `${target} ${JSON.stringify(wrap("x"))}`);
    }
    const d = dispatch("gate-coordinator", target, `Context line\n${pointer(target)}`);
    assert.equal(d.decision, "deny");
    assert.match(d.reason, /^GATE_DISPATCH_NOT_VERBATIM/);
  }
});

test("decideAgentDispatch (#3199): a dev-loop judge pointer with a trailing newline is allowed for a review-gate ref", () => {
  const ref = "judge:o/r#7:review:abc123:j1790000000000-abcdef12";
  assert.equal(decideAgentDispatch({ callerAgentType: "dev-loop", targetAgentType: "judge", prompt: `${shortPointer("judge")}\n`, judgeWorkOrderRef: ref }).decision, "allow");
});

test("decideAgentDispatch (#3199): deny reasons carry a bounded diagnostic", () => {
  const unindexed = decideAgentDispatch({ callerAgentType: "dev-loop", targetAgentType: "judge", prompt: shortPointer("judge"), judgeWorkOrderRef: null });
  assert.match(unindexed.reason, /^GATE_COORDINATOR_REQUIRED/);
  assert.match(unindexed.reason, /received \d+ bytes \(cap \d+\); pointer shape after trim: match; execution identity not resolved/);
  const lifecycle = decideAgentDispatch({ callerAgentType: "dev-loop", targetAgentType: "judge", prompt: shortPointer("judge"), judgeWorkOrderRef: "judge:o/r#7:draft_gate:abc123:j1790000000000-abcdef12" });
  assert.match(lifecycle.reason, /resolved to gate draft_gate/);
  const long = "x".repeat(500);
  const d = dispatch("gate-coordinator", "review", long);
  assert.match(d.reason, /^GATE_DISPATCH_NOT_VERBATIM/);
  assert.match(d.reason, /received 500 bytes \(cap \d+\); pointer shape after trim: no match/);
  assert.ok(d.reason.includes(JSON.stringify("x".repeat(120))));
  assert.ok(!d.reason.includes("x".repeat(121)));
  const dotDot = dispatch("gate-coordinator", "review", shortPointer("review").replace("dev-loops-run ", "dev-loops-run --repo-root /x/../y "));
  assert.match(dotDot.reason, /pointer shape after trim: no match/);
});

test("decideAgentDispatch (#3199): the diagnostic reports the byte cap separately from the trimmed shape", () => {
  const d = dispatch("gate-coordinator", "review", `${shortPointer("review")}${" ".repeat(500)}`);
  assert.match(d.reason, /received \d+ bytes \(cap 499\); pointer shape after trim: match/);
});

// ---------------------------------------------------------------------------
// OPS-EDITOR-TOOL-WRITES (issue 2683): shell writes by the coordinator and worker roles
// ---------------------------------------------------------------------------

// Stand-in for the hook's classification. Fixture tree under /x/wt: `src/a.mjs`, `bun.lock` and `.devloops` are tracked,
// `changes/x.md` is new, `tmp/` is gitignored; any other absolute path is outside every repository.
const REPO = "/x/wt/";
const TRACKED = new Set(["src/a.mjs", "bun.lock", ".devloops"]);
const classifyForTest = (command) => shellWriteTargets(command).flatMap((t) => {
  const rel = t.path.startsWith(REPO) ? t.path.slice(REPO.length) : t.path;
  const inRepo = !rel.startsWith("/") && !rel.startsWith("tmp/");
  // The hook drops a `run` of a repository script outside `tmp/`.
  return t.op === "run" && inRepo ? [] : [{ ...t, repoMutation: inRepo, existingFile: inRepo && TRACKED.has(rel) }];
});
const shellGate = (command, agentType, enforceCoordinator = false) =>
  decideBashGate({ command, agentType, enforceCoordinator, shellWrites: classifyForTest(command) });

const COORDINATORS = ["dev-loop", "gate-coordinator", "dev-loops:dev-loop"];
const DEVELOPERS = ["developer", "dev-loops:developer"];
const FIXERS = ["fixer", "dev-loops:fixer"];
const WORKERS = [...DEVELOPERS, ...FIXERS];

// D for every guarded role (rows 1 to 6, 9 to 11).
const DENY_FOR_ALL = [
  "sed -i '' 's/a/b/' src/a.mjs",
  "sed -i.bak 's/a/b/' src/a.mjs",
  "sed --in-place 's/a/b/' src/a.mjs",
  "sed -i '' 's/a/b/' .devloops", // PR 2902
  "perl -pi -e 's/a/b/' src/a.mjs",
  "perl -0pi -e 's/a/b/' src/a.mjs", // PR 2909
  "printf 'x' > changes/x.md", // PR 2719
  "echo x >> src/a.mjs",
  "cmd 2> src/a.mjs",
  "cmd &> src/a.mjs",
  "cmd >| src/a.mjs",
  "cat >> src/a.mjs <<EOF\nline\nEOF", // PR 2808
  "cat > src/a.mjs <<'EOF'\nline\nEOF",
  "cmd | tee src/a.mjs",
  "cmd | tee -a src/a.mjs",
  "{ a; b; } > src/a.mjs",
  "( a ) >> src/a.mjs",
  "command cp -f x src/a.mjs", // PR 2829, an existing file
  "cd /x/wt && sed -i 's/a/b/' src/a.mjs",
  "sed -i 's/a/b/' \"$f\"",
  "echo x > $out",
  "cd \"$W\" && echo x > a.md",
  "cd a && cd \"$W\" && echo x > b",
  "bash -c \"sed -i 's/a/b/' src/a.mjs\"",
  "eval \"echo x > src/a.mjs\"",
  "printf x>changes/x.md", // no space before the operator
  "echo x>src/a.mjs",
  "echo x>>src/a.mjs",
  "cat>src/a.mjs<<EOF\nline\nEOF",
  "{ echo x; }>src/a.mjs",
  "echo x&>src/a.mjs",
  "echo x 2>/dev/null>src/a.mjs",
  "git ls-files | xargs sed -i 's/a/b/'", // launchers
  "xargs -0 perl -pi -e 's/a/b/'",
  "find src -exec sed -i 's/a/b/' {} +",
  "timeout 5 sed -i 's/a/b/' src/a.mjs",
  "env -u X cp x src/a.mjs",
  "sudo -u u cp x src/a.mjs",
  "(cd /x/wt/src && echo x>a.mjs)",
];
// D for a coordinator, A for a worker (rows 7, 8, 18).
const DENY_FOR_COORDINATOR_ONLY = [
  "command cp -f x changes/x.md",
  "command mv -f src/a.mjs changes/x.md",
  "command rm -f src/a.mjs",
  "rm -f \"$f\"", // an unresolvable remove: a coordinator fails closed, a worker keeps rm
  "rm bun.lock && bun install", // PR 2720
  "dev-loops-run --repo-root /x/wt tmp/x.mjs", // issue 3395
  "node tmp/x.mjs",
  "bun tmp/x.mjs",
  "node --import tsx tmp/x.mjs",
  "cd /x/wt/tmp && node x.mjs",
];
// A for every role (rows 12 to 16).
const ALLOW_FOR_ALL = [
  "sed -i 's/a/b/' tmp/x.md",
  "printf x > tmp/x.md",
  "cmd > /dev/null 2>&1",
  "cmd 2>&1",
  "cp /dev/null /dev/null", // 2026-11-26
  "cmd 2> >(grep -v warn >&2)",
  "printf x > 'tmp/run-$1.md'",
  "sed -n '1,5p' src/a.mjs",
  "dev-loops-run --repo-root /x/wt scripts/loop/x.mjs --a b > tmp/out.json",
  "grep -n \"sed -i\" src/a.mjs",
  "rg 'perl -pi' skills",
  "git commit -m \"drop sed -i > x\"",
  "cat > tmp/x.md <<'EOF'\nsed -i s/a/b/ src/a.mjs\necho x > src/a.mjs\nEOF",
  "git apply p.patch",
  "node scripts/claude/generate-claude-assets.mjs",
  "cd \"$W\" && dev-loops-run scripts/loop/x.mjs --construct",
];

test("OPS-EDITOR-TOOL-WRITES: a coordinator is denied every D row with the delegation reason naming the first target", () => {
  for (const command of [...DENY_FOR_ALL, ...DENY_FOR_COORDINATOR_ONLY]) {
    for (const role of COORDINATORS) {
      const d = shellGate(command, role, true);
      assert.equal(d.decision, "deny", `${role}: ${command}`);
      assert.match(d.reason, /policy-hook: COORDINATOR_DELEGATION_BOUNDARY; compliant form: delegate the edit to a developer worker/, `${role}: ${command}`);
    }
  }
  const d = shellGate("printf 'x' > changes/x.md", "dev-loop", true);
  assert.match(d.reason, /changes\/x\.md/);
});

test("OPS-EDITOR-TOOL-WRITES: a developer or fixer is denied every D row, always on, naming the rule and the Edit and Write tools", () => {
  for (const command of DENY_FOR_ALL) {
    for (const role of WORKERS) {
      const d = shellGate(command, role); // no coordinator switch, no pull grant
      assert.equal(d.decision, "deny", `${role}: ${command}`);
      assert.match(d.reason, /OPS-EDITOR-TOOL-WRITES/, `${role}: ${command}`);
      assert.match(d.reason, /Edit and Write tools/, `${role}: ${command}`);
      assert.match(d.reason, /policy-hook: OPS-EDITOR-TOOL-WRITES; compliant form: write the file with the Edit or Write tool/, `${role}: ${command}`);
    }
  }
});

test("OPS-EDITOR-TOOL-WRITES: an unresolvable target is denied with the literal-path recovery", () => {
  const d = shellGate("echo x > $out", "developer");
  assert.match(d.reason, /rerun with a literal path/);
  assert.match(shellGate("echo x > $out", "dev-loop", true).reason, /rerun with a literal path/);
  // A literal relative target after a `cd` joined with `;` names the absolute-path and `&&` remedies.
  assert.match(shellGate("cd /tmp; echo x > notes.md", "developer").reason, /rerun with a literal path: an absolute path, or a relative path after a `cd` joined to the write with `&&`/);
});

test("OPS-EDITOR-TOOL-WRITES: a worker keeps copy to a new path, rename and rm; a coordinator does not (rows 7 and 8)", () => {
  for (const command of DENY_FOR_COORDINATOR_ONLY) {
    for (const role of WORKERS) assert.equal(shellGate(command, role).decision, "allow", `${role}: ${command}`);
    for (const role of COORDINATORS) assert.equal(shellGate(command, role, true).decision, "deny", `${role}: ${command}`);
  }
});

test("OPS-EDITOR-TOOL-WRITES: every A row stays allowed for every guarded role", () => {
  for (const command of ALLOW_FOR_ALL) {
    for (const role of [...WORKERS, ...COORDINATORS]) assert.equal(shellGate(command, role, true).decision, "allow", `${role}: ${command}`);
  }
});

test("OPS-EDITOR-TOOL-WRITES: the main agent, other subagents, a foreign namesake and a coordinator without the switch keep today's behavior", () => {
  for (const command of [...DENY_FOR_ALL, ...DENY_FOR_COORDINATOR_ONLY]) {
    for (const role of [null, "review", "quality", "docs", "otherplugin:developer", "otherplugin:fixer"]) {
      assert.equal(shellGate(command, role, true).decision, "allow", `${role}: ${command}`);
    }
    assert.equal(shellGate(command, "dev-loop", false).decision, "allow", `no switch: ${command}`);
  }
});

test("COORDINATOR-VERIFY-BOUNDARY: the run-bun-test wrapper line is denied to a coordinator and allowed to a worker (row 17)", () => {
  for (const command of ["dev-loops-run scripts/run-bun-test.mjs a.test.mjs", "dev-loops-run --repo-root /x/wt scripts/run-bun-test.mjs a.test.mjs"]) {
    for (const role of COORDINATORS) assert.match(shellGate(command, role, true).reason, /COORDINATOR-VERIFY-BOUNDARY/, `${role}: ${command}`);
    for (const role of [...WORKERS, null]) assert.equal(shellGate(command, role, true).decision, "allow", `${role}: ${command}`);
  }
});
