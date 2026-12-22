import assert from "node:assert/strict";
import { test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { INLINE_DENY_ROWS } from "../../../test/fixtures/bash-command-classify.inline-deny-rows.mjs";

import {
  commandContainsTimeoutWrappedSanctionedTool,
  TARGET_REPO_SLUG,
  deriveInManagedRepo,
  explicitRepoProvenForeign,
  normalizeGitHubRepoSlug,
  isCleanRepoSlug,
  isMergeCapableCommand,
  isGhPrReadyCommand,
  extractPrNumberFromGhPrReady,
  extractRepoFlagFromGhPrReady,
  isGhPrMergeCommand,
  extractPrNumberFromGhPrMerge,
  extractRepoFlagFromGhPrMerge,
  commandContainsGhPrReady,
  commandContainsGhPrMerge,
  commandContainsGhPrCreate,
  extractPrNumberFromGhPrMergeAnywhere,
  extractRepoFlagFromGhPrMergeAnywhere,
  extractRepoFlagFromGhPrCreateAnywhere,
  extractRepoFlagsFromGhPrCreateSegments,
  extractRepoFlagsFromGhPrMergeSegments,
  extractRepoFlagsFromGhPrReadySegments,
  commandContainsRawExternalWrite,
  extractRepoFlagsFromExternalWriteSegments,
  commandContainsGitStash,
  commandContainsGhApiMerge,
  commandContainsGuardedGitPush,
  extractGhApiEndpointSegments,
  commandContainsSubIssueAdHocBypass,
  commandContainsReplyResolveBypass,
  commandContainsGraphqlResolveReviewThread,
  commandContainsCopilotRequestBypass,
  commandContainsCopilotSummonComment,
  commandContainsRawPrBodyEdit,
  commandContainsRawPrBodyApiWrite,
  commandContainsDetachedWaitTool,
  commandIsBoundedSleepLoop,
  commandContainsInlineInterpreter,
  commandContainsCodeVerificationEntrypoint,
  commandNamesMergeScript,
  shellWriteTargets,
  tokenizeShellCommand,
} from "../src/loop/bash-command-classify.mjs";
import { decideBashGate } from "../src/claude/hook-decisions.mjs";

test("TARGET_REPO_SLUG is the dev-loops repo", () => {
  assert.equal(TARGET_REPO_SLUG, "mfittko/dev-loops");
});

// Fixture managed slug for the `commandContains{SubIssueAdHocBypass,ReplyResolveBypass,
// CopilotRequestBypass}` tests below — mirrors what the hook resolves as `managedRepoSlug`.
const MANAGED_SLUG = "mfittko/dev-loops";

test("normalizeGitHubRepoSlug handles ssh/https/http/git/git+ssh forms", () => {
  assert.equal(normalizeGitHubRepoSlug("git@github.com:mfittko/dev-loops.git"), "mfittko/dev-loops");
  assert.equal(normalizeGitHubRepoSlug("https://github.com/mfittko/dev-loops"), "mfittko/dev-loops");
  assert.equal(normalizeGitHubRepoSlug("http://github.com/mfittko/dev-loops.git"), "mfittko/dev-loops");
  assert.equal(normalizeGitHubRepoSlug("git://github.com/mfittko/dev-loops.git"), "mfittko/dev-loops");
  assert.equal(normalizeGitHubRepoSlug("ssh://git@github.com/mfittko/dev-loops.git"), "mfittko/dev-loops");
  assert.equal(normalizeGitHubRepoSlug("git:github.com/MFITTKO/Dev-Loops"), "mfittko/dev-loops");
  assert.equal(normalizeGitHubRepoSlug("not a url"), null);
});

test("normalizeGitHubRepoSlug rejects a slug carrying shell metacharacters (fail closed)", () => {
  // A hostile `remote.origin.url` (e.g. an attacker-controlled fork/mirror) must never yield a
  // slug that reaches a shell-command interpolation site carrying injected metacharacters.
  assert.equal(normalizeGitHubRepoSlug("git@github.com:acme/widgets;id"), null);
  assert.equal(normalizeGitHubRepoSlug("git@github.com:a/b|c"), null);
  assert.equal(normalizeGitHubRepoSlug("git@github.com:a/b$(x)"), null);
  assert.equal(normalizeGitHubRepoSlug("git@github.com:a/b`x`"), null);
  assert.equal(normalizeGitHubRepoSlug("git@github.com:acme/wid gets"), null);
  // A normal slug still normalizes cleanly.
  assert.equal(normalizeGitHubRepoSlug("git@github.com:acme/widgets.git"), "acme/widgets");
});

test("isCleanRepoSlug enforces the strict owner/name charset", () => {
  assert.equal(isCleanRepoSlug("acme/widgets"), true);
  assert.equal(isCleanRepoSlug("acme.widgets-1/widgets_2.x"), true);
  assert.equal(isCleanRepoSlug("acme/widgets;id"), false);
  assert.equal(isCleanRepoSlug("acme/widgets/extra"), false);
  assert.equal(isCleanRepoSlug("acme/../widgets"), false);
  assert.equal(isCleanRepoSlug(null), false);
});

test("isGhPrReadyCommand recognizes gh pr ready and ignores --help", () => {
  assert.equal(isGhPrReadyCommand("gh pr ready 17"), true);
  assert.equal(isGhPrReadyCommand("gh pr ready"), true);
  assert.equal(isGhPrReadyCommand("gh pr ready --help"), false);
  assert.equal(isGhPrReadyCommand("gh pr view 17"), false);
});

test("extractPrNumberFromGhPrReady skips value-flags and returns the PR number", () => {
  assert.equal(extractPrNumberFromGhPrReady("gh pr ready 17"), 17);
  assert.equal(extractPrNumberFromGhPrReady("gh pr ready --repo mfittko/dev-loops 42"), 42);
  assert.equal(extractPrNumberFromGhPrReady("gh pr ready"), null);
});

test("extractRepoFlagFromGhPrReady reads -r/--repo and --repo=value", () => {
  assert.equal(extractRepoFlagFromGhPrReady("gh pr ready --repo other/repo 1"), "other/repo");
  assert.equal(extractRepoFlagFromGhPrReady("gh pr ready --repo=other/repo 1"), "other/repo");
  assert.equal(extractRepoFlagFromGhPrReady("gh pr ready 1"), null);
});

test("isGhPrMergeCommand (first-segment, Pi extension) recognizes gh pr merge and ignores --help", () => {
  assert.equal(isGhPrMergeCommand("gh pr merge 1023 --squash"), true);
  assert.equal(isGhPrMergeCommand("gh pr merge"), true);
  assert.equal(isGhPrMergeCommand("gh pr merge --help"), false);
  assert.equal(isGhPrMergeCommand("gh pr ready 17"), false);
  // First-segment-only: merge in later segment is NOT detected (correct for post-execute use).
  assert.equal(isGhPrMergeCommand("echo ok && gh pr merge 1 --squash"), false);
});

test("commandContainsGhPrReady (all-segments, PreToolUse gate) detects ready in any segment", () => {
  assert.equal(commandContainsGhPrReady("gh pr ready 17"), true);
  assert.equal(commandContainsGhPrReady("echo ok && gh pr ready 17"), true);
  assert.equal(commandContainsGhPrReady("false && gh pr ready 42"), true);
  assert.equal(commandContainsGhPrReady("gh pr merge 1"), false);
});

test("a -h value after a gh value flag does not exempt the segment; first-arg help stays allowed", () => {
  assert.equal(commandContainsGhPrMerge("gh pr merge 42 --squash --body -h"), true);
  assert.equal(commandContainsGhPrMerge("gh pr merge --help"), false);
  assert.equal(commandContainsGhPrMerge("gh pr merge -h"), false);
  for (const flag of ["--body", "-b", "--subject", "--title"]) {
    assert.equal(commandContainsGhPrMerge(`gh pr merge 42 ${flag} -h`), true, flag);
    assert.equal(commandContainsRawExternalWrite(`gh pr comment 42 ${flag} -h`), true, flag);
  }
  assert.equal(commandContainsRawExternalWrite("gh pr comment --help"), false);
  assert.equal(commandContainsGhPrCreate("gh pr create -H feat --fill"), true);
  assert.equal(isGhPrMergeCommand("gh pr merge 42 --body -h"), true);
  const flagged = extractRepoFlagsFromGhPrMergeSegments("gh pr merge 42 --repo o/r --body -h");
  assert.equal(flagged.length, 1);
  assert.equal(flagged[0].explicitRepo, "o/r");
  assert.deepEqual(extractRepoFlagsFromGhPrMergeSegments("gh pr merge --help"), []);
});

test("commandContainsGhPrMerge (all-segments, PreToolUse gate) detects merge in any segment", () => {
  assert.equal(commandContainsGhPrMerge("gh pr merge 1 --squash"), true);
  assert.equal(commandContainsGhPrMerge("echo ok && gh pr merge 1 --squash"), true);
  assert.equal(commandContainsGhPrMerge("gh pr ready 1 && gh pr merge 1"), true);
  assert.equal(commandContainsGhPrMerge("gh pr ready 17"), false);
});

test("extractPrNumberFromGhPrMergeAnywhere finds merge PR number in any segment", () => {
  assert.equal(extractPrNumberFromGhPrMergeAnywhere("echo ok && gh pr merge 42 --squash"), 42);
  assert.equal(extractRepoFlagFromGhPrMergeAnywhere("echo ok && gh pr merge --repo other/repo 1"), "other/repo");
});

test("extractPrNumber/RepoFlag FromGhPrMerge mirror the ready extractors", () => {
  assert.equal(extractPrNumberFromGhPrMerge("gh pr merge 1023 --squash"), 1023);
  assert.equal(extractPrNumberFromGhPrMerge("gh pr merge --repo mfittko/dev-loops 42"), 42);
  assert.equal(extractPrNumberFromGhPrMerge("gh pr merge --squash"), null);
  assert.equal(extractRepoFlagFromGhPrMerge("gh pr merge --repo other/repo 1"), "other/repo");
  assert.equal(extractRepoFlagFromGhPrMerge("gh pr merge --repo=other/repo 1"), "other/repo");
  assert.equal(extractRepoFlagFromGhPrMerge("gh pr merge 1"), null);
});

test("isMergeCapableCommand detects gh pr merge / git merge, ignores aborts and help", () => {
  assert.equal(isMergeCapableCommand("gh pr merge 17 --squash"), true);
  assert.equal(isMergeCapableCommand("git merge origin/main"), true);
  assert.equal(isMergeCapableCommand("echo hi && gh pr merge 1"), true);
  assert.equal(isMergeCapableCommand("git merge --abort"), false);
  assert.equal(isMergeCapableCommand("gh pr merge --help"), false);
  assert.equal(isMergeCapableCommand("npm test"), false);
  // a redirection `&` stays inside its segment; a plain background `&` still splits
  assert.equal(isMergeCapableCommand("gh pr merge 5 2>&1"), true);
  assert.equal(isMergeCapableCommand("gh pr merge 5 &>/dev/null"), true);
  assert.equal(isMergeCapableCommand("echo hi & gh pr merge 5"), true);
  // merge-pr.mjs runs the post-merge steps itself; the hooks must not re-run them.
  assert.equal(isMergeCapableCommand("node scripts/github/merge-pr.mjs --repo o/r --pr 5 --human-approved-by mfittko"), false);
});

test("commandContainsGhPrCreate (all-segments, PreToolUse gate) detects create in any segment", () => {
  assert.equal(commandContainsGhPrCreate("gh pr create --fill"), true);
  assert.equal(commandContainsGhPrCreate("gh pr create --draft --title x"), true);
  assert.equal(commandContainsGhPrCreate("git push && gh pr create --fill"), true);
  assert.equal(commandContainsGhPrCreate("gh pr create --help"), false);
  // The canonical wrapper runs `gh pr create` inside node, so its Bash string never matches.
  assert.equal(commandContainsGhPrCreate("node scripts/github/create-pr.mjs --fill"), false);
  assert.equal(commandContainsGhPrCreate("gh pr merge 1"), false);
  assert.equal(commandContainsGhPrCreate("gh pr ready 1"), false);
});

test("extractRepoFlagFromGhPrCreateAnywhere reads --repo across segments", () => {
  assert.equal(extractRepoFlagFromGhPrCreateAnywhere("gh pr create --repo other/repo --fill"), "other/repo");
  assert.equal(extractRepoFlagFromGhPrCreateAnywhere("git push && gh pr create --repo=other/repo"), "other/repo");
  assert.equal(extractRepoFlagFromGhPrCreateAnywhere("gh pr create --fill"), null);
});

test("extractRepoFlagsFromGhPrCreateSegments returns every create segment's --repo", () => {
  assert.deepEqual(
    extractRepoFlagsFromGhPrCreateSegments("gh pr create --repo other/repo && gh pr create --fill"),
    [
      { segment: "gh pr create --repo other/repo", explicitRepo: "other/repo" },
      { segment: "gh pr create --fill", explicitRepo: null },
    ],
  );
  // --help segments are excluded; non-create segments ignored.
  assert.deepEqual(
    extractRepoFlagsFromGhPrCreateSegments("git push && gh pr create --help && gh pr create --repo=a/b"),
    [{ segment: "gh pr create --repo=a/b", explicitRepo: "a/b" }],
  );
  assert.deepEqual(extractRepoFlagsFromGhPrCreateSegments("echo hi"), []);
});

test("extractRepoFlagsFromGhPrMergeSegments returns every merge segment's --repo", () => {
  assert.deepEqual(
    extractRepoFlagsFromGhPrMergeSegments("gh pr merge --repo other/x 1 && gh pr merge 2"),
    [
      { segment: "gh pr merge --repo other/x 1", explicitRepo: "other/x" },
      { segment: "gh pr merge 2", explicitRepo: null },
    ],
  );
  // --help segments are excluded; non-merge segments ignored.
  assert.deepEqual(
    extractRepoFlagsFromGhPrMergeSegments("git push && gh pr merge --help && gh pr merge --repo=a/b 3"),
    [{ segment: "gh pr merge --repo=a/b 3", explicitRepo: "a/b" }],
  );
  assert.deepEqual(extractRepoFlagsFromGhPrMergeSegments("echo hi"), []);
});

test("extractRepoFlagsFromGhPrMergeSegments treats a standalone & as a segment boundary (#2193)", () => {
  // A lone `&` (async/background operator) must split into two segments, same as `&&` — a
  // proven-foreign leading segment must not shield a later managed one via `&`.
  assert.deepEqual(
    extractRepoFlagsFromGhPrMergeSegments("gh pr merge --repo other/x 1 & gh pr merge 2"),
    [
      { segment: "gh pr merge --repo other/x 1", explicitRepo: "other/x" },
      { segment: "gh pr merge 2", explicitRepo: null },
    ],
  );
  // `&&` must still be consumed as ONE two-character boundary, not tokenized into two lone `&`
  // boundaries (which would otherwise produce a spurious empty segment between them).
  assert.deepEqual(
    extractRepoFlagsFromGhPrMergeSegments("gh pr merge --repo other/x 1 && gh pr merge 2"),
    [
      { segment: "gh pr merge --repo other/x 1", explicitRepo: "other/x" },
      { segment: "gh pr merge 2", explicitRepo: null },
    ],
  );
});

test("extractRepoFlagsFromGhPrReadySegments returns every ready segment's --repo", () => {
  assert.deepEqual(
    extractRepoFlagsFromGhPrReadySegments("gh pr ready --repo other/x 1 && gh pr ready 2"),
    [
      { segment: "gh pr ready --repo other/x 1", explicitRepo: "other/x" },
      { segment: "gh pr ready 2", explicitRepo: null },
    ],
  );
  // --help segments are excluded; non-ready segments ignored.
  assert.deepEqual(
    extractRepoFlagsFromGhPrReadySegments("git push && gh pr ready --help && gh pr ready --repo=a/b 3"),
    [{ segment: "gh pr ready --repo=a/b 3", explicitRepo: "a/b" }],
  );
  assert.deepEqual(extractRepoFlagsFromGhPrReadySegments("echo hi"), []);
});

test("commandContainsRawExternalWrite detects raw issue/pr create+comment in any segment", () => {
  assert.equal(commandContainsRawExternalWrite("gh issue create --title x --body y"), true);
  assert.equal(commandContainsRawExternalWrite("gh issue comment 5 --body hi"), true);
  assert.equal(commandContainsRawExternalWrite("gh issue edit 5 --body-file x"), true);
  assert.equal(commandContainsRawExternalWrite("gh pr comment 5 --body hi"), true);
  assert.equal(commandContainsRawExternalWrite("git push && gh issue create --title x"), true);
  assert.equal(commandContainsRawExternalWrite("echo ok && gh issue edit 5 --body-file x"), true);
  // --help is not a write
  assert.equal(commandContainsRawExternalWrite("gh issue create --help"), false);
  assert.equal(commandContainsRawExternalWrite("gh issue comment --help"), false);
  assert.equal(commandContainsRawExternalWrite("gh issue edit --help"), false);
  // node wrappers never match — first token is `node`, not `gh`
  assert.equal(commandContainsRawExternalWrite("node scripts/github/comment-issue.mjs 5 --body hi"), false);
  assert.equal(commandContainsRawExternalWrite("node scripts/github/edit-issue.mjs 5 --body-file x"), false);
  assert.equal(commandContainsRawExternalWrite("node scripts/github/upsert-checkpoint-verdict.mjs"), false);
  // pr create / issue view etc. are not external-write forms here
  assert.equal(commandContainsRawExternalWrite("gh pr create --fill"), false);
  assert.equal(commandContainsRawExternalWrite("gh issue view 5"), false);
});

test("commandContainsRawExternalWrite catches newline/env/wrapper/path prefixes", () => {
  assert.equal(commandContainsRawExternalWrite("echo hi\ngh issue create --title x"), true);
  assert.equal(commandContainsRawExternalWrite("GH_TOKEN=x gh issue create --title x"), true);
  assert.equal(commandContainsRawExternalWrite("command gh pr comment 5 --body hi"), true);
  assert.equal(commandContainsRawExternalWrite("/usr/bin/gh issue comment 5 --body hi"), true);
});

test("extractRepoFlagsFromExternalWriteSegments returns per-segment --repo across all verb forms", () => {
  assert.deepEqual(
    extractRepoFlagsFromExternalWriteSegments("gh issue create --repo other/repo && gh issue comment 5 --body hi"),
    [
      { segment: "gh issue create --repo other/repo", explicitRepo: "other/repo" },
      { segment: "gh issue comment 5 --body hi", explicitRepo: null },
    ],
  );
  assert.deepEqual(
    extractRepoFlagsFromExternalWriteSegments("gh pr comment 5 --repo=a/b --body hi"),
    [{ segment: "gh pr comment 5 --repo=a/b --body hi", explicitRepo: "a/b" }],
  );
  // short `-R` form (bare + `=`) is honored just like `--repo`
  assert.deepEqual(
    extractRepoFlagsFromExternalWriteSegments("gh issue create -R other/repo --title x"),
    [{ segment: "gh issue create -R other/repo --title x", explicitRepo: "other/repo" }],
  );
  assert.deepEqual(
    extractRepoFlagsFromExternalWriteSegments("gh pr comment 5 -R=other/repo --body hi"),
    [{ segment: "gh pr comment 5 -R=other/repo --body hi", explicitRepo: "other/repo" }],
  );
  // --help excluded; wrapper ignored
  assert.deepEqual(
    extractRepoFlagsFromExternalWriteSegments("gh issue create --help && node scripts/github/comment-issue.mjs 5"),
    [],
  );
  assert.deepEqual(extractRepoFlagsFromExternalWriteSegments("echo hi"), []);
});

test("repo extractors strip a single surrounding quote pair from the --repo value (#1074)", () => {
  // external-write extractor (shared subcmd path)
  assert.deepEqual(
    extractRepoFlagsFromExternalWriteSegments("gh issue create --repo 'other/repo' --title x"),
    [{ segment: "gh issue create --repo 'other/repo' --title x", explicitRepo: "other/repo" }],
  );
  assert.deepEqual(
    extractRepoFlagsFromExternalWriteSegments(`gh issue create --repo "other/repo" --title x`),
    [{ segment: `gh issue create --repo "other/repo" --title x`, explicitRepo: "other/repo" }],
  );
  assert.deepEqual(
    extractRepoFlagsFromExternalWriteSegments("gh pr comment 5 -R='other/repo' --body hi"),
    [{ segment: "gh pr comment 5 -R='other/repo' --body hi", explicitRepo: "other/repo" }],
  );
  // pr create/ready/merge extractor (the other tokenizer)
  assert.equal(extractRepoFlagFromGhPrReady("gh pr ready --repo 'other/repo' 1"), "other/repo");
  assert.equal(extractRepoFlagFromGhPrReady(`gh pr ready --repo="other/repo" 1`), "other/repo");
  assert.equal(extractRepoFlagFromGhPrCreateAnywhere("gh pr create --repo 'other/repo' --fill"), "other/repo");
  // mismatched / partial quotes are NOT stripped (single balanced pair only)
  assert.deepEqual(
    extractRepoFlagsFromExternalWriteSegments(`gh issue create --repo 'other/repo" --title x`),
    [{ segment: `gh issue create --repo 'other/repo" --title x`, explicitRepo: `'other/repo"` }],
  );
  assert.equal(extractRepoFlagFromGhPrReady("gh pr ready --repo 'other/repo 1"), "'other/repo");
});

test("repo extractors honor an inline GH_REPO= env assignment as the effective repo (#1074)", () => {
  // external-write path: GH_REPO= (no --repo flag) is the segment's effective repo.
  assert.deepEqual(
    extractRepoFlagsFromExternalWriteSegments("GH_REPO=mfittko/dev-loops gh issue create --title x"),
    [{ segment: "GH_REPO=mfittko/dev-loops gh issue create --title x", explicitRepo: "mfittko/dev-loops" }],
  );
  // quoted GH_REPO value is normalized.
  assert.deepEqual(
    extractRepoFlagsFromExternalWriteSegments("GH_REPO='mfittko/dev-loops' gh issue create --title x"),
    [{ segment: "GH_REPO='mfittko/dev-loops' gh issue create --title x", explicitRepo: "mfittko/dev-loops" }],
  );
  // explicit --repo/-R wins over GH_REPO (gh's own precedence — the flag overrides the env).
  assert.deepEqual(
    extractRepoFlagsFromExternalWriteSegments("GH_REPO=mfittko/dev-loops gh issue create --repo other/repo --title x"),
    [{ segment: "GH_REPO=mfittko/dev-loops gh issue create --repo other/repo --title x", explicitRepo: "other/repo" }],
  );
  // pr create/ready/merge tokenizer gets GH_REPO too (shared root-cause fix).
  assert.equal(extractRepoFlagFromGhPrCreateAnywhere("GH_REPO=mfittko/dev-loops gh pr create --fill"), "mfittko/dev-loops");
  assert.equal(extractRepoFlagFromGhPrReady("GH_REPO=other/repo gh pr ready 1"), "other/repo");
  // flag wins here as well.
  assert.equal(extractRepoFlagFromGhPrCreateAnywhere("GH_REPO=mfittko/dev-loops gh pr create --repo other/repo"), "other/repo");
});

test("gate detects gh pr create behind a newline separator", () => {
  assert.equal(commandContainsGhPrCreate("echo hi\ngh pr create --fill"), true);
  assert.equal(commandContainsGhPrCreate("echo hi\r\ngh pr create --fill"), true);
  // shared root cause: newline separator also caught for ready/merge
  assert.equal(commandContainsGhPrReady("echo hi\ngh pr ready 5"), true);
  assert.equal(commandContainsGhPrMerge("echo hi\ngh pr merge 5 --squash"), true);
});

test("gate detects gh pr create behind env-assignment/wrapper/path prefixes", () => {
  assert.equal(commandContainsGhPrCreate("GH_TOKEN=x gh pr create --fill"), true);
  assert.equal(commandContainsGhPrCreate("command gh pr create"), true);
  assert.equal(commandContainsGhPrCreate("env gh pr create"), true);
  assert.equal(commandContainsGhPrCreate("exec gh pr create"), true);
  assert.equal(commandContainsGhPrCreate("/usr/bin/gh pr create"), true);
  // remainder extraction stays consistent through the normalized prefix
  assert.equal(extractRepoFlagFromGhPrCreateAnywhere("GH_TOKEN=x gh pr create --repo other/repo"), "other/repo");
  // shared root cause: prefixes also caught for ready/merge
  assert.equal(commandContainsGhPrReady("GH_TOKEN=x gh pr ready 5"), true);
  assert.equal(commandContainsGhPrMerge("/usr/bin/gh pr merge 5"), true);
});

test("gate normalization does not over-match the wrapper or --help", () => {
  // wrapper must never match — first token `node` is neither env-assign nor `gh`
  assert.equal(commandContainsGhPrCreate("node scripts/github/create-pr.mjs --fill"), false);
  assert.equal(commandContainsGhPrCreate("GH_TOKEN=x node scripts/github/create-pr.mjs --fill"), false);
  // --help still exempts even behind a prefix
  assert.equal(commandContainsGhPrCreate("gh pr create --help"), false);
  assert.equal(commandContainsGhPrCreate("command gh pr create --help"), false);
});

test("commandContainsGitStash detects bare stash and subcommands anywhere in the command", () => {
  assert.equal(commandContainsGitStash("git stash"), true);
  assert.equal(commandContainsGitStash("git stash pop"), true);
  assert.equal(commandContainsGitStash("git stash push -m wip"), true);
  assert.equal(commandContainsGitStash("git diff && git stash apply"), true);
  assert.equal(commandContainsGitStash("git status"), false);
  assert.equal(commandContainsGitStash("git stash-list-alias"), false);
});

test("commandContainsGitStash catches the same env-assignment/wrapper/path prefixes as the gh classifiers", () => {
  assert.equal(commandContainsGitStash("GIT_DIR=.git git stash"), true);
  assert.equal(commandContainsGitStash("command git stash"), true);
  assert.equal(commandContainsGitStash("env git stash"), true);
  assert.equal(commandContainsGitStash("exec git stash"), true);
  assert.equal(commandContainsGitStash("/usr/bin/git stash"), true);
});

test("commandContainsGitStash catches git global options between `git` and `stash`", () => {
  assert.equal(commandContainsGitStash("git -C /tmp stash"), true);
  assert.equal(commandContainsGitStash("git -c foo=bar stash pop"), true);
  assert.equal(commandContainsGitStash("git --git-dir=/foo/.git stash"), true);
  assert.equal(commandContainsGitStash("git --work-tree=/foo stash"), true);
  // combined prefix + global option
  assert.equal(commandContainsGitStash("/usr/bin/git -C /tmp stash"), true);
});

test("commandContainsGitStash does not false-positive on stashed/quoted/embedded occurrences", () => {
  assert.equal(commandContainsGitStash("git stashed"), false);
  assert.equal(commandContainsGitStash('git commit -m "git stash"'), false);
  assert.equal(commandContainsGitStash('echo "/tmp/git stash notes.txt"'), false);
});

test("commandContainsGitStash allows the read-only list and show, and denies every other form", () => {
  for (const c of ["git stash list", "git stash show -p", "git -C /tmp stash list", "git stash  list"]) assert.equal(commandContainsGitStash(c), false, c);
  assert.equal(commandContainsGitStash("git stash list; git stash pop"), true);
  for (const c of ["git stash", "git stash push", "git stash pop", "git stash apply", "git stash drop", "git stash clear", "git stash save x"]) {
    assert.equal(commandContainsGitStash(c), true, c);
  }
});

test("commandContainsGuardedGitPush matches the history-rewrite, delete, hook-bypass and main-override forms", () => {
  for (const c of [
    "git push --force origin b", "git push --force-with-lease origin b", "git push --force-with-lease=b:abc origin b",
    "git push --force-if-includes origin b", "git push -f origin b", "git push -d origin b", "git push -fu origin b",
    "git push --delete origin b", "git push --no-verify origin b", "git push origin +b", "git push origin :b",
    "DEVLOOPS_ALLOW_MAIN=1 git push origin HEAD:main", "env DEVLOOPS_ALLOW_MAIN=1 git push origin main",
    "git -C /x push --force origin b", "echo $(git push -f origin b)", "git status && git push --force origin b",
    'git push "--force" origin b', 'git push --force "unterminated',
    "time git push --force origin x", "nohup git push -f origin x", "nice git push -f origin x", "sudo git push -f origin x",
    "echo `git push -f origin x`", "command git push --force origin x", "exec git push --force origin x",
    'DEVLOOPS_ALLOW_MAIN=1 git push origin main "',
    "if true; then git push --force origin b; fi", "{ git push -f origin b; }", "! git push -f origin b", "(git push --force origin b)",
    "timeout 120 git push --force-with-lease origin b", "stdbuf git push -f origin b", "setsid git push --force origin b",
  ]) assert.equal(commandContainsGuardedGitPush(c), true, c);
});

test("commandContainsGuardedGitPush matches every unique git prefix of --delete and --no-verify", () => {
  for (const c of [
    "git push --de origin b", "git push --del origin b", "git push --dele origin b", "git push --delet origin b",
    "git push --no-v origin b", "git push --no-ve origin b", "git push --no-ver origin b", "git push --no-veri origin b", "git push --no-verif origin b",
    'git push --dele "unterminated', 'git push --no-veri "unterminated',
  ]) assert.equal(commandContainsGuardedGitPush(c), true, c);
  for (const c of ["git push --d origin b", "git push --dr origin b", "git push --dry-run origin b", "git push --no-thin origin b", "git push --no-n origin b"]) {
    assert.equal(commandContainsGuardedGitPush(c), false, c);
  }
});

test("commandContainsGuardedGitPush denies --delete and --no-verify before an operator when the tokenizer is incomplete", () => {
  for (const c of [
    "git push --no-verify; cat <<'EOF'\nx", "git push --delete; cat <<'EOF'\nx", "git push --no-verify&cat <<'EOF'\nx",
    "git push --no-verify|cat <<'EOF'\nx", "(git push --delete) ; cat <<'EOF'\nx", "git push origin b --no-verify; cat <<'EOF'\nx",
  ]) assert.equal(commandContainsGuardedGitPush(c), true, c);
  for (const c of ["git push --dry-run; cat <<'EOF'\nx", "git push --no-thin; cat <<'EOF'\nx"]) assert.equal(commandContainsGuardedGitPush(c), false, c);
});

test("commandContainsGuardedGitPush matches a core.hooksPath override and leaves other -c values alone", () => {
  for (const c of [
    "git -c core.hooksPath=/x push origin b", "git -c core.hookspath=/x push origin b", "git -ccore.hooksPath=/x push origin b",
    "git -C /x -c core.hooksPath=/x push origin b", "git -c core.hooksPath=/x push -u origin b",
    'git -c core.hooksPath=/x push "unterminated',
  ]) assert.equal(commandContainsGuardedGitPush(c), true, c);
  for (const c of ["git -c core.editor=vim push origin b", "git -c core.hooksPath=/x status", "git -c k=core.hooksPath push origin b"]) {
    assert.equal(commandContainsGuardedGitPush(c), false, c);
  }
});

test("commandContainsGuardedGitPush leaves the legitimate push forms and quoted text alone", () => {
  for (const c of [
    "git push origin b", "git push -u origin b", "git push -q origin HEAD", "git push", "git -C /x push origin b",
    "git push origin abc123:refs/heads/b", "git push origin HEAD:b", "DEVLOOPS_ALLOW_MAIN=1 git commit -m x",
    "cat > f <<'EOF'\ngit push --force origin v1\nEOF", 'git commit -m "git push --force"', "git -c k=-f push origin b",
    "git log --force", "echo git push --force",
    "if true; then git push origin b; fi", "(git push origin b)", "timeout 120 git push origin b", "stdbuf git push origin b", "setsid git push -u origin b",
  ]) assert.equal(commandContainsGuardedGitPush(c), false, c);
});

test("commandContainsGhApiMerge matches the merge endpoint and the two GraphQL merge mutations", () => {
  for (const c of [
    "gh api -X PUT repos/o/r/pulls/5/merge", "gh api pulls/5/merge", "gh api https://api.github.com/repos/o/r/pulls/5/merge",
    "gh api repos/o/r/pulls/5/merge?x=1", "gh api graphql -f query='mutation { mergePullRequest(input:{}) { id } }'",
    "gh api graphql -f query='mutation { enablePullRequestAutoMerge(input:{}) { id } }'",
    "gh api graphql -f query='mutation { MERGEPULLREQUEST }'",
    "gh api graphql -f query='\nmutation {\n  mergePullRequest(input:{pullRequestId:\"x\"}) { clientMutationId }\n}'",
    "gh api -X PUT repos/{owner}/{repo}/pulls/1/merge", "gh api repos/o/r/pulls/1/merge/?x=1",
    "command gh api graphql -f query='mutation { mergePullRequest(input:{pullRequestId:1}) { clientMutationId } }'",
    "env gh api graphql -f query='mutation { enablePullRequestAutoMerge(input:{pullRequestId:1}) { clientMutationId } }'",
    "gh api https://api.github.com/graphql -f query='mutation { mergePullRequest(input:{pullRequestId:1}) { clientMutationId } }'",
    "x=$(gh api -X PUT repos/o/r/pulls/5/merge)",
    "gh api graphql -f query='mutation { mergePullRequest",
    "echo $(gh api graphql -f query='mutation { mergePullRequest }')",
    "echo `gh api graphql -f query='mutation { mergePullRequest }'`",
  ]) assert.equal(commandContainsGhApiMerge(c, "o/r"), true, c);
  assert.equal(commandContainsGhApiMerge("gh api -X PUT repos/x/y/pulls/5/merge", null), true);
});

test("commandContainsGhApiMerge resolves the REST call head after a keyword or subshell and leaves quoted heredoc data alone", () => {
  for (const c of [
    "if true; then gh api -X PUT repos/o/r/pulls/5/merge; fi", "(gh api -X PUT repos/o/r/pulls/5/merge)",
    "{ gh api repos/o/r/merges -f base=a -f head=b; }", "time gh api -X PUT repos/o/r/pulls/5/merge",
    "bash <<EOF\ngh api -X PUT repos/o/r/pulls/5/merge\nEOF",
  ]) assert.equal(commandContainsGhApiMerge(c, "o/r"), true, c);
  for (const c of [
    "cat > f <<'EOF'\ngh api -X PUT repos/o/r/pulls/5/merge\nEOF",
    "if true; then gh api repos/other/x/pulls/5/merge; fi",
  ]) assert.equal(commandContainsGhApiMerge(c, "o/r"), false, c);
});

test("commandContainsGhApiMerge accepts gh's placeholders for each slug segment on its own", () => {
  for (const c of [
    "gh api -X PUT repos/{owner}/r/pulls/5/merge", "gh api -X PUT repos/o/{repo}/pulls/5/merge",
    "gh api -X PUT repos/:owner/:repo/pulls/5/merge", "gh api -X PUT repos/:owner/r/pulls/5/merge", "gh api -X PUT repos/o/:repo/pulls/5/merge",
    "gh api -X PUT repos/{owner}/:repo/pulls/5/merge", "gh api -X PUT repos/:owner/{repo}/pulls/5/merge",
  ]) assert.equal(commandContainsGhApiMerge(c, "o/r"), true, c);
});

test("commandContainsGhApiMerge matches the REST merges endpoint and the enqueuePullRequest mutation", () => {
  for (const c of [
    "gh api repos/o/r/merges -f base=a -f head=b", "gh api -X POST repos/{owner}/{repo}/merges", "gh api merges -f base=a -f head=b",
    "gh api https://api.github.com/repos/o/r/merges", "gh api repos/o/r/merges/?x=1",
    "gh api graphql -f query='mutation { enqueuePullRequest(input:{pullRequestId:1}) { clientMutationId } }'",
    "gh api graphql -f query='mutation { ENQUEUEPULLREQUEST }'", "gh api graphql -f query='mutation { enqueuePullRequest",
  ]) assert.equal(commandContainsGhApiMerge(c, "o/r"), true, c);
});

test("commandContainsGhApiMerge leaves a foreign repo with a placeholder and other merges paths alone", () => {
  for (const c of [
    "gh api repos/other/{repo}/pulls/5/merge", "gh api repos/{owner}/other/pulls/5/merge", "gh api repos/other/:repo/pulls/5/merge",
    "gh api repos/other/x/merges", "gh api repos/o/r/merges/abc", "gh api repos/o/r/pulls/5/merges",
    `gh api graphql -f query='{viewer{login}}'; git commit -m "mention enqueuePullRequest"`,
  ]) assert.equal(commandContainsGhApiMerge(c, "o/r"), false, c);
});

test("commandContainsGhApiMerge leaves reads and a proven-foreign repo alone", () => {
  for (const c of [
    "gh api repos/o/r/pulls/5", "gh api repos/o/r/pulls/5/reviews", "gh api graphql -f query='{ viewer { login } }'",
    "gh api repos/other/x/pulls/5/merge",
    "command gh api graphql -f query='query { viewer { login } }'", "gh api https://api.github.com/graphql -f query='query { viewer { login } }'",
    "x=$(gh api repos/o/r/pulls/5)",
    "gh api graphql -f query='{viewer{login}}' && rg mergePullRequest src/",
    `gh api graphql -f query='{viewer{login}}'; git commit -m "mention enablePullRequestAutoMerge"`,
  ]) assert.equal(commandContainsGhApiMerge(c, "o/r"), false, c);
});

// ---------------------------------------------------------------------------
// gh api URL-path matchers + the six guard-rule classifiers (#1622)
// ---------------------------------------------------------------------------

test("extractGhApiEndpointSegments reads the endpoint from gh api calls, skipping value-taking flags", () => {
  assert.equal(extractGhApiEndpointSegments("gh api repos/mfittko/dev-loops/issues/5/sub_issues")[0].endpoint,
    "repos/mfittko/dev-loops/issues/5/sub_issues");
  assert.equal(extractGhApiEndpointSegments("gh api -X POST repos/mfittko/dev-loops/pulls/5/requested_reviewers")[0].endpoint,
    "repos/mfittko/dev-loops/pulls/5/requested_reviewers");
  assert.equal(extractGhApiEndpointSegments("gh api --method POST repos/mfittko/dev-loops/pulls/5/requested_reviewers")[0].endpoint,
    "repos/mfittko/dev-loops/pulls/5/requested_reviewers");
  assert.equal(extractGhApiEndpointSegments("gh api graphql -f query=x")[0].endpoint, "graphql");
  // full-url endpoint (gh api accepts an absolute URL)
  assert.equal(extractGhApiEndpointSegments("gh api https://api.github.com/repos/mfittko/dev-loops/issues/5/sub_issues")[0].endpoint,
    "https://api.github.com/repos/mfittko/dev-loops/issues/5/sub_issues");
  // compound command — scans all segments
  assert.equal(extractGhApiEndpointSegments("echo hi && gh api repos/mfittko/dev-loops/pulls/5/requested_reviewers")[0].endpoint,
    "repos/mfittko/dev-loops/pulls/5/requested_reviewers");
  // a value-taking flag whose quoted value spans whitespace (header before endpoint) must not
  // mis-read the endpoint as the value's remainder
  assert.equal(
    extractGhApiEndpointSegments('gh api -X POST -H "Accept: application/vnd.github+json" repos/mfittko/dev-loops/pulls/5/requested_reviewers')[0].endpoint,
    "repos/mfittko/dev-loops/pulls/5/requested_reviewers");
  assert.equal(
    extractGhApiEndpointSegments('gh api -H "Accept: application/vnd.github+json" repos/mfittko/dev-loops/issues/5/sub_issues')[0].endpoint,
    "repos/mfittko/dev-loops/issues/5/sub_issues");
  // every gh api value-taking flag (short + long) placed before the endpoint skips its value so
  // the real endpoint is still read — -q/--jq, -p/--preview, -t/--template, --hostname, --input
  assert.equal(extractGhApiEndpointSegments("gh api --jq .data repos/mfittko/dev-loops/issues/5/sub_issues -X POST -f child=6")[0].endpoint,
    "repos/mfittko/dev-loops/issues/5/sub_issues");
  assert.equal(extractGhApiEndpointSegments("gh api -X POST -q '.node_id' repos/mfittko/dev-loops/pulls/5/requested_reviewers")[0].endpoint,
    "repos/mfittko/dev-loops/pulls/5/requested_reviewers");
  assert.equal(extractGhApiEndpointSegments("gh api --hostname github.com repos/mfittko/dev-loops/pulls/5/requested_reviewers -X POST")[0].endpoint,
    "repos/mfittko/dev-loops/pulls/5/requested_reviewers");
  assert.equal(extractGhApiEndpointSegments("gh api -t '{{.title}}' -X POST repos/mfittko/dev-loops/pulls/5/requested_reviewers")[0].endpoint,
    "repos/mfittko/dev-loops/pulls/5/requested_reviewers");
  assert.equal(extractGhApiEndpointSegments("gh api --preview nebula-preview repos/mfittko/dev-loops/issues/5/sub_issues -X POST")[0].endpoint,
    "repos/mfittko/dev-loops/issues/5/sub_issues");
  assert.equal(extractGhApiEndpointSegments("gh api --jq . graphql")[0].endpoint, "graphql");
  assert.equal(extractGhApiEndpointSegments("npm test").length, 0);
});

test("extractGhApiEndpointSegments tolerates env/wrapper/path prefixes and does not over-match wrappers or --help", () => {
  assert.equal(extractGhApiEndpointSegments("GH_TOKEN=x gh api repos/mfittko/dev-loops/pulls/5/requested_reviewers")[0].endpoint,
    "repos/mfittko/dev-loops/pulls/5/requested_reviewers");
  assert.equal(extractGhApiEndpointSegments("/usr/bin/gh api repos/mfittko/dev-loops/issues/5/sub_issues")[0].endpoint,
    "repos/mfittko/dev-loops/issues/5/sub_issues");
  assert.equal(extractGhApiEndpointSegments("gh api --help").length, 0);
  assert.equal(extractGhApiEndpointSegments("node scripts/github/manage-sub-issues.mjs --repo x").length, 0);
});

test("commandContainsSubIssueAdHocBypass detects target-repo sub_issues WRITES incl. /priority, scoped to the target repo", () => {
  assert.equal(commandContainsSubIssueAdHocBypass("gh api -X POST repos/mfittko/dev-loops/issues/5/sub_issues -f child=6", MANAGED_SLUG), true);
  assert.equal(commandContainsSubIssueAdHocBypass("gh api repos/mfittko/dev-loops/issues/5/sub_issues/priority -X POST -f child=6", MANAGED_SLUG), true);
  assert.equal(commandContainsSubIssueAdHocBypass("echo ok && gh api -X POST repos/mfittko/dev-loops/issues/5/sub_issues -f child=6", MANAGED_SLUG), true);
  assert.equal(commandContainsSubIssueAdHocBypass("gh api --method PUT repos/mfittko/dev-loops/issues/5/sub_issues/priority", MANAGED_SLUG), true);
  // other repo's sub_issues write passes through (scoped to target repo path)
  assert.equal(commandContainsSubIssueAdHocBypass("gh api -X POST repos/other/repo/issues/5/sub_issues -f child=6", MANAGED_SLUG), false);
  // value flags placed before the endpoint must still route to the real endpoint and be denied
  assert.equal(commandContainsSubIssueAdHocBypass("gh api --jq .data repos/mfittko/dev-loops/issues/5/sub_issues -X POST -f child=6", MANAGED_SLUG), true);
  assert.equal(commandContainsSubIssueAdHocBypass("gh api --hostname github.com repos/mfittko/dev-loops/issues/5/sub_issues -X POST -f child=6", MANAGED_SLUG), true);
  // absolute-URL endpoint form (gh api accepts https://api.github.com/...) is normalized and denied
  assert.equal(commandContainsSubIssueAdHocBypass("gh api -X POST https://api.github.com/repos/mfittko/dev-loops/issues/5/sub_issues -f child=6", MANAGED_SLUG), true);
  assert.equal(commandContainsSubIssueAdHocBypass("gh api --jq .data repos/other/repo/issues/5/sub_issues -X POST", MANAGED_SLUG), false);
  // a READ of the sub_issues list is not the ad-hoc write bypass
  assert.equal(commandContainsSubIssueAdHocBypass("gh api repos/mfittko/dev-loops/issues/5/sub_issues", MANAGED_SLUG), false);
  assert.equal(commandContainsSubIssueAdHocBypass("gh api repos/mfittko/dev-loops/issues/5/sub_issues -X GET", MANAGED_SLUG), false);
  // the sanctioned wrapper never matches (first token is `node`)
  assert.equal(commandContainsSubIssueAdHocBypass("node scripts/github/manage-sub-issues.mjs --repo x", MANAGED_SLUG), false);
  // gh api's bare relative endpoint form (resolved against the cwd repo) and explicit --repo targeting
  assert.equal(commandContainsSubIssueAdHocBypass("gh api issues/5/sub_issues -X POST -f child=6", MANAGED_SLUG), true);
  assert.equal(commandContainsSubIssueAdHocBypass("gh api --repo mfittko/dev-loops issues/5/sub_issues -X POST -f child=6", MANAGED_SLUG), true);
  // a quoted endpoint is stripped of its quotes before the write-path regex matches
  assert.equal(commandContainsSubIssueAdHocBypass('gh api "repos/mfittko/dev-loops/issues/5/sub_issues" -X POST -f child=6', MANAGED_SLUG), true);
  assert.equal(commandContainsSubIssueAdHocBypass("gh api issues/5/sub_issues -X GET", MANAGED_SLUG), false);
  // trailing-slash endpoint forms (GitHub serves the same resource) are normalized and denied
  assert.equal(commandContainsSubIssueAdHocBypass("gh api -X POST repos/mfittko/dev-loops/issues/5/sub_issues/ -f child=6", MANAGED_SLUG), true);
  assert.equal(commandContainsSubIssueAdHocBypass("gh api -X POST repos/mfittko/dev-loops/issues/5/sub_issues/priority/ -f child=6", MANAGED_SLUG), true);
  assert.equal(commandContainsSubIssueAdHocBypass("gh api issues/5/sub_issues/ -X POST -f child=6", MANAGED_SLUG), true);
  // a mid-command boolean `-h` (help) must not swallow the endpoint and bypass the write deny
  assert.equal(commandContainsSubIssueAdHocBypass("gh api -h issues/5/sub_issues -X POST -f child=6", MANAGED_SLUG), true);
  // a method-looking token inside a FIELD VALUE is data, not an explicit write method (no deny)
  assert.equal(commandContainsSubIssueAdHocBypass("gh api repos/mfittko/dev-loops/issues/5/sub_issues -F 'body=--method DELETE'", MANAGED_SLUG), false);
  assert.equal(commandContainsSubIssueAdHocBypass("gh api repos/mfittko/dev-loops/issues/5/sub_issues -f body='--method POST'", MANAGED_SLUG), false);
});

test("commandContainsReplyResolveBypass detects target-repo replies POSTs (write method required)", () => {
  assert.equal(commandContainsReplyResolveBypass("gh api -X POST repos/mfittko/dev-loops/pulls/5/comments/10/replies -f body=hi", MANAGED_SLUG), true);
  assert.equal(commandContainsReplyResolveBypass("gh api -X POST repos/mfittko/dev-loops/pulls/5/comments/10/replies", MANAGED_SLUG), true);
  // a GET of the replies list is a read, not the ad-hoc reply bypass
  assert.equal(commandContainsReplyResolveBypass("gh api repos/mfittko/dev-loops/pulls/5/comments/10/replies", MANAGED_SLUG), false);
  assert.equal(commandContainsReplyResolveBypass("gh api -X POST repos/other/repo/pulls/5/comments/10/replies", MANAGED_SLUG), false);
  // absolute-URL endpoint form is normalized and denied
  assert.equal(commandContainsReplyResolveBypass("gh api -X POST https://api.github.com/repos/mfittko/dev-loops/pulls/5/comments/10/replies -f body=hi", MANAGED_SLUG), true);
  assert.equal(commandContainsReplyResolveBypass("node scripts/github/reply-resolve-review-thread.mjs --thread 5", MANAGED_SLUG), false);
  // trailing-slash endpoint form is normalized and denied
  assert.equal(commandContainsReplyResolveBypass("gh api -X POST repos/mfittko/dev-loops/pulls/5/comments/10/replies/ -f body=hi", MANAGED_SLUG), true);
});

test("commandContainsGraphqlResolveReviewThread detects resolveReviewThread on the graphql endpoint", () => {
  assert.equal(commandContainsGraphqlResolveReviewThread("gh api graphql -f query='mutation { resolveReviewThread(c id: 1) }'"), true);
  assert.equal(commandContainsGraphqlResolveReviewThread("gh api graphql -f query=mutation --jq ."), false);
  // resolveReviewThread via a path (non-graphql) endpoint is not the graphql bypass
  assert.equal(commandContainsGraphqlResolveReviewThread("gh api repos/mfittko/dev-loops/pulls/5"), false);
});

test("commandContainsCopilotRequestBypass detects target-repo requested_reviewers WRITES (write method required)", () => {
  assert.equal(commandContainsCopilotRequestBypass("gh api -X POST repos/mfittko/dev-loops/pulls/5/requested_reviewers -f reviewers[]=copilot-swe-agent", MANAGED_SLUG), true);
  assert.equal(commandContainsCopilotRequestBypass("gh api -X POST repos/mfittko/dev-loops/pulls/5/requested_reviewers", MANAGED_SLUG), true);
  // a GET of requested_reviewers is a read; the sanctioned read is gh pr view --json reviewRequests
  assert.equal(commandContainsCopilotRequestBypass("gh api repos/mfittko/dev-loops/pulls/5/requested_reviewers", MANAGED_SLUG), false);
  assert.equal(commandContainsCopilotRequestBypass("gh api -X POST repos/other/repo/pulls/5/requested_reviewers", MANAGED_SLUG), false);
  // value flag -q/--jq before the endpoint must still route to the real endpoint and be denied
  assert.equal(commandContainsCopilotRequestBypass("gh api -X POST -q '.node_id' repos/mfittko/dev-loops/pulls/5/requested_reviewers", MANAGED_SLUG), true);
  // absolute-URL endpoint form is normalized and denied
  assert.equal(commandContainsCopilotRequestBypass("gh api -X POST https://api.github.com/repos/mfittko/dev-loops/pulls/5/requested_reviewers", MANAGED_SLUG), true); // secret-scan:allow public GitHub API URL fixture, not a credential
  assert.equal(commandContainsCopilotRequestBypass("node scripts/github/request-copilot-review.mjs --pr 5", MANAGED_SLUG), false);
  // attached-form and --repo-targeted shapes gh's flag parser accepts must still be detected
  assert.equal(commandContainsCopilotRequestBypass("gh api --method=POST repos/mfittko/dev-loops/pulls/5/requested_reviewers", MANAGED_SLUG), true);
  assert.equal(commandContainsCopilotRequestBypass("gh api -XPOST repos/mfittko/dev-loops/pulls/5/requested_reviewers", MANAGED_SLUG), true);
  assert.equal(commandContainsCopilotRequestBypass("gh api --repo mfittko/dev-loops pulls/5/requested_reviewers -X POST", MANAGED_SLUG), true);
  // trailing-slash endpoint form is normalized and denied
  assert.equal(commandContainsCopilotRequestBypass("gh api -X POST repos/mfittko/dev-loops/pulls/5/requested_reviewers/ -f reviewers[]=x", MANAGED_SLUG), true);
});

test("commandContainsCopilotSummonComment detects bare /copilot summons in gh pr comment bodies", () => {
  assert.equal(commandContainsCopilotSummonComment('gh pr comment 5 --body "/copilot"'), true);
  assert.equal(commandContainsCopilotSummonComment('gh pr comment 5 --body "/copilot re-review"'), true);
  assert.equal(commandContainsCopilotSummonComment('gh pr comment 5 --body "please take a look"'), false);
  // a trailing word after the explicit re-review summon must not defeat the deny
  assert.equal(commandContainsCopilotSummonComment('gh pr comment 5 --body "/copilot re-review now"'), true);
  assert.equal(commandContainsCopilotSummonComment('gh pr comment 5 --body "/copilot re-review please"'), true);
  // only relevant for gh pr comment (not a bare echo of the string)
  assert.equal(commandContainsCopilotSummonComment('echo "/copilot"'), false);
  // prose mentions of /copilot are NOT a bare summon
  assert.equal(commandContainsCopilotSummonComment('gh pr comment 5 --body "see /copilot for more"'), false);
  assert.equal(commandContainsCopilotSummonComment('gh pr comment 5 --body "see /copilot docs"'), false);
  // a trailing/leading prose mention where /copilot is the LAST token is still NOT a bare summon
  assert.equal(commandContainsCopilotSummonComment('gh pr comment 5 --body "see /copilot"'), false);
  assert.equal(commandContainsCopilotSummonComment("gh pr comment 5 --body 'thanks /copilot'"), false);
  // an in-prose `/copilot re-review` is not a summon either (only the body-start form is)
  assert.equal(commandContainsCopilotSummonComment('gh pr comment 5 --body "see /copilot re-review in docs"'), false);
  assert.equal(commandContainsCopilotSummonComment('gh pr comment 5 --body "take a look /copilot"'), false);
});

test("commandContainsDetachedWaitTool detects banned detach/poll wrappers", () => {
  // #1622: a detach mechanism (nohup/disown/tmux/screen) is denied UNCONDITIONALLY — no wait/probe
  // FAMILY reference required. #2065 OPTION-C's coarse AND-condition had inadvertently narrowed
  // this to "detach AND family reference"; restored to the pre-#2065 unconditional ban (regression
  // guard, main/coordinator context — subagent context is covered separately below).
  assert.equal(commandContainsDetachedWaitTool("nohup node scripts/foo.mjs > /tmp/x.log 2>&1 &"), true);
  for (const c of ["echo 'node scripts/loop/probe-copilot-review.mjs --pr 5 &' | bash", "git rebase -x 'node scripts/loop/probe-copilot-review.mjs --pr 5 &' HEAD~1", "git rebase --exec='node scripts/loop/probe-copilot-review.mjs --pr 5 &' HEAD~1", "export PATH=tmp:$PATH; grep -ec 'node scripts/loop/probe-copilot-review.mjs --pr 5 &'", "source tmp/f.sh; grep 'node scripts/loop/probe-copilot-review.mjs --pr 5 &'", "echo $(echo 'x; nohup node scripts/loop/probe-copilot-review.mjs --pr 5 &')", "echo `echo 'x; nohup y'`"]) assert.equal(commandContainsDetachedWaitTool(c), true, c);
  for (const c of ['echo "while" "sleep" gh', "grep -c 'node -e x' README.md", "echo eval 'node -e x'"]) assert.equal(commandContainsDetachedWaitTool(c) || commandContainsInlineInterpreter(c), false, c);
  assert.equal(commandContainsDetachedWaitTool("disown"), true);
  assert.equal(commandContainsDetachedWaitTool("tmux new-session -d -s loop"), true);
  assert.equal(commandContainsDetachedWaitTool("screen -dmS loop"), true);
  // paired with a wait/probe family reference, the same detach mechanisms still deny.
  assert.equal(commandContainsDetachedWaitTool("nohup node scripts/github/probe-copilot-review.mjs --pr 5 > /tmp/x.log 2>&1"), true);
  assert.equal(commandContainsDetachedWaitTool("tmux new-session -d -s loop 'node scripts/github/wait-pr-checks.mjs --pr 5'"), true);
  assert.equal(commandContainsDetachedWaitTool("while ! gh pr view 1 --json state --jq .state; do sleep 5; done"), true);
  assert.equal(commandContainsDetachedWaitTool("npm test"), false);
  assert.equal(commandContainsDetachedWaitTool("gh pr view 1"), false);
  assert.equal(commandContainsDetachedWaitTool("sleep 5"), false);
  // bare mentions / reads that merely name the words are not detaches
  assert.equal(commandContainsDetachedWaitTool("cat nohup.out"), false);
  assert.equal(commandContainsDetachedWaitTool('echo "nohup banned"'), false);
  assert.equal(commandContainsDetachedWaitTool("echo disown is a shell builtin"), false);
  // a polling loop with a LEADING expression is still a polling loop
  assert.equal(commandContainsDetachedWaitTool("gh pr view 1 && while ! gh pr view 1; do sleep 5; done"), true);
  // AC1 of #3028 widened the ban, so a loop that sleeps is denied whatever its body calls.
  assert.equal(commandContainsDetachedWaitTool("for i in $(seq 1 3); do sleep 1; grep gh-notes x; done"), true);
  // until/seq loop forms are detected too
  assert.equal(commandContainsDetachedWaitTool("until gh pr view 1; do sleep 5; done"), true);
  assert.equal(commandContainsDetachedWaitTool("seq 1 10 | while read i; do sleep 1; gh pr view 1; done"), true);
  // a for-based poll is now caught (previously only while|until|seq heads matched)
  assert.equal(commandContainsDetachedWaitTool("for i in 1 2 3; do sleep 1; gh pr view 1; done"), true);
  // a bare `seq` sequence-generator (not a loop head) is NOT a polling loop
  assert.equal(commandContainsDetachedWaitTool("seq 1 5 > /tmp/f; sleep 2; gh pr view 1"), false);
  // loop-state must be a command-head CALL, not a substring of a grep/echo target
  // AC1 of #3028 widened the ban: any loop containing sleep is denied.
  assert.equal(commandContainsDetachedWaitTool("for i in $(seq 1 3); do sleep 1; grep loop-state x; done"), true);
  assert.equal(commandContainsDetachedWaitTool("while true; do sleep 1; loop-state status; done"), true);
});

// #2317: a bare FILE-MARKER poll loop is an orphan pattern under Claude Code: a `<tasks>/<id>.done`
// sentinel Claude Code never writes, so the loop never exits and, once backgrounded, orphans with no async wake to reap it.
test("commandContainsDetachedWaitTool denies bare file-marker poll loops, verb-independent (#2317)", () => {
  // DENY: two distinct loop verbs (verb-independence) plus [[ ]] and `test -f` forms.
  const whileLoop = 'while [ ! -f "$TASKS/$AGENT.done" ]; do sleep 5; done';
  const untilLoop = "until [ -e /tmp/agent.done ]; do sleep 10; done";
  const forLoop = 'for i in $(seq 1 720); do [ -f done.marker ] && break; sleep 5; done';
  const doubleBracket = "while [[ -f /tmp/x.done ]]; do sleep 5; done";
  const testForm = "while test -f /tmp/x.done; do sleep 5; done";
  for (const cmd of [whileLoop, untilLoop, forLoop, doubleBracket, testForm]) {
    assert.equal(commandContainsDetachedWaitTool(cmd), true, `commandContainsDetachedWaitTool: ${cmd}`);
  }

  // ALLOW: quoted bodies/examples that merely MENTION the tokens are not a real loop construct.
  const quotedBody = 'gh issue create --title x --body "while [ -f x.done ]; do sleep 5; done"';
  const bodyFile = "gh issue create --body-file /tmp/issue-body.md";
  const quotedExample = 'echo "poll: while [ -f done ]; do sleep 1; done"';
  for (const cmd of [quotedBody, bodyFile, quotedExample]) {
    assert.equal(commandContainsDetachedWaitTool(cmd), false, `commandContainsDetachedWaitTool: ${cmd}`);
  }

  // A quoted body containing while/sleep/done never denies (it blocked filing issue #2317 itself).
  assert.equal(commandContainsDetachedWaitTool('gh issue create --title x --body "spin: while gh ...; do sleep 5; done"'), false);
});

// H1 (#2317 follow-up): the `-c` exemption in stripQuotedLiterals was too narrow — only a bare `-c`
// preserved its quoted payload, so `bash -lc '…'`, `bash -ec '…'`, `bash -c -- '…'`, `bash --command
// '…'`, and `eval '…'` all blanked their REAL shell payload, letting a genuine poll loop wrapped in
// one of these forms slip through the ban undetected. Widened to any short-flag cluster ending in
// `c`, an optional `--` terminator, `--command`, or `eval`.
test("H1: stripQuotedLiterals no-regression — bash -lc/-ec/eval poll-loop payloads are still denied", () => {
  const lcLoop = "bash -lc 'until gh pr view 5 --json state; do sleep 5; done'";
  assert.equal(commandContainsDetachedWaitTool(lcLoop), true);

  const evalLoop = "eval 'until gh pr view 5; do sleep 5; done'";
  assert.equal(commandContainsDetachedWaitTool(evalLoop), true);

  const fileMarkerLcLoop = "bash -lc 'while [ -f x.done ]; do sleep 5; done'";
  assert.equal(commandContainsDetachedWaitTool(fileMarkerLcLoop), true);

  // --command (long flag) and -c -- (short flag + terminator) are separate alternatives in the
  // exemption regex — untested until now, so a regression to either one would silently blank the
  // real payload and let the loop slip the deny (fail OPEN).
  const commandFlagLoop = "bash --command 'until gh pr view 5; do sleep 5; done'";
  assert.equal(commandContainsDetachedWaitTool(commandFlagLoop), true);

  const cDashDashLoop = "bash -c -- 'until gh pr view 5; do sleep 5; done'";
  assert.equal(commandContainsDetachedWaitTool(cDashDashLoop), true);

  const fileMarkerCDashDashLoop = "bash -c -- 'while [ -f x.done ]; do sleep 5; done'";
  assert.equal(commandContainsDetachedWaitTool(fileMarkerCDashDashLoop), true);
});

// H2 (#2317 follow-up): the H1 widening still required the short-flag cluster to END in `c`
// (`-[A-Za-z]*c`), but bash executes the quoted payload for ANY cluster CONTAINING `-c`, regardless
// of position — `bash -cl '…'`, `bash -ci '…'`, `bash -cx '…'` all execute the payload too. Widened
// to `-[A-Za-z]*c[A-Za-z]*` so `c` may appear anywhere in the cluster.
test("H2: stripQuotedLiterals no-regression — -c-not-last short-flag clusters (-cl/-ci) still deny", () => {
  const clLoop = "bash -cl 'until gh pr view 5; do sleep 5; done'";
  assert.equal(commandContainsDetachedWaitTool(clLoop), true);

  const fileMarkerClLoop = "bash -cl 'while [ -f x.done ]; do sleep 5; done'";
  assert.equal(commandContainsDetachedWaitTool(fileMarkerClLoop), true);

  const ciLoop = "bash -ci 'until gh pr view 5; do sleep 5; done'";
  assert.equal(commandContainsDetachedWaitTool(ciLoop), true);
});

// An open `case` with one `<label>) eval "$<LABEL>";;` arm per label.
const evalArms = (labels) => `case $x in ${[...labels].map((l) => `${l}) eval "$${l.toUpperCase()}";;`).join(" ")}`;

test("commandContainsDetachedWaitTool denies any loop containing sleep, whatever the condition (#3028)", () => {
  for (const cmd of [
    'until grep -q "x" f; do sleep 3; done',
    'until ! pgrep -f "bun test test/github" > /dev/null; do sleep 5; done; tail f',
    "while true; do ls; sleep 5; done",
    "for i in 1 2 3; do ls; sleep 5; done",
    "until [ -f f ]; do sleep 5; done",
    "eval 'until grep -q x f; do sleep 3; done'",
    "while curl -s u; do sleep 2; done",
    "timeout 600 bash -c 'until grep -q X f; do sleep 3; done'",
    "env FOO=1 sh -c 'while true; do sleep 1; done'",
    "bash -c 'while true; do sleep 1; done' _",
    "sh -c 'while true; do sleep 1; done' sh arg",
    "while sleep 5; do cat out.txt; done",
    "until sleep 1; grep -q x f; do :; done",
    "( while true; do sleep 1; done )",
    "(while true; do sleep 1; done)",
    "time until grep -q x f; do sleep 3; done",
    "while true; do /bin/sleep 5; done",
    "while true; do timeout 10 sleep 5; done",
    "echo $(while true; do sleep 1; done)",
    "while true; do nohup sleep 5; done",
    "while true; do nice -n 10 sleep 5; done",
    "while true; do stdbuf -o0 sleep 5; done",
    "while true; do exec sleep 5; done",
    "for((i=0;i<3;i++)); do sleep 1; done",
    "while(true); do sleep 1; done",
    "until(false); do sleep 1; done",
    "timeout --signal KILL 5 bash -c 'while true; do sleep 1; done'",
    "sudo --user root bash -c 'while true; do sleep 1; done'",
    "timeout 0.5 bash -c 'while true; do sleep 1; done'",
    "while true; do env -i gtimeout 5 sleep 1; done",
    "sudo -u root timeout 0.5 bash -c 'while true; do sleep 1; done'",
    "nice -n 10 timeout 0.5 bash -c 'while true; do sleep 1; done'",
    "f() { while true; do sleep 1; done; }; f",
    "cat <(while true; do sleep 1; done)",
    "env -u FOO bash -c 'while true; do sleep 1; done'",
    "nice -n 10 sh -c 'while true; do sleep 1; done'",
    "sudo -u x bash -c 'while true; do sleep 1; done'",
    "dash -c 'while true; do sleep 1; done'",
    "ksh -c 'while true; do sleep 1; done'",
    "env -i PATH=/bin bash -c 'while true; do sleep 1; done'",
    "xargs -I{} sh -c 'while true; do sleep 1; done'",
    'while true; do sleep 1; done; echo "x',
    "bash -o pipefail -c 'while true; do sleep 1; done'",
    "bash -O extglob -c 'while true; do sleep 1; done'",
    "bash -euo pipefail -c 'while true; do sleep 1; done'",
    "for i in 1;do(sleep 0);done",
    "while true; do case x in 'x') sleep 1;; esac; done",
    "f(){ while true; do sleep 1; done; }; f",
    "bash -o pipefail <<'EOF'\nwhile true; do sleep 1; done\nEOF",
    "bash > out <<'EOF'\nwhile true; do sleep 1; done\nEOF",
    "echo \"$(echo 'while true; do sleep 1; done' | bash)\"",
    "while sh -c 'sleep 0; exit 1'; do :; done",
    "while true; do sudo -u x sleep 5; done",
    "while true; do sh -c 'sleep 5'; done",
    "while true; do eval sleep 5; done",
    "while true; do 2>/dev/null sleep 1; done",
    "while true; do >/dev/null sleep 1; done",
    "while true; do case $x in a) sleep 1;; esac; done",
    "while true; do builtin sleep 1; done",
    "until grep -q x f; do sleep 5; done",
    "bash <<'EOF'\nwhile true; do sleep 1; done\nEOF",
    "bash -s <<'EOF'\nwhile true; do sleep 1; done\nEOF",
    "echo 'while true; do sleep 1; done' | bash",
    "while true; do command -p sleep 1; done",
    "while true; do command sleep 1; done",
    "s() { sleep 1; }; while true; do s; done",
    "while true; do s() { sleep 1; }; s; done",
    "bash -c -- 'while true; do sleep 1; done'",
    "sh -c -- 'until false; do sleep 2; done'",
    "for f in a; do echo $f; done; sleep 1",
    "until grep -q x f; do command -- sleep 5; done",
    "until grep -q x f; do command -p -- sleep 5; done",
    "while true; do cat <(sleep 5); done",
    "while true; do sudo --user root sleep 1; done",
    "eval -- 'until grep -q x f; do sleep 3; done'",
    "bash -s -- arg <<'EOF'\nwhile true; do sleep 1; done\nEOF",
    "bash <<< 'while true; do sleep 1; done'",
    "cat <<'EOF' | bash\nwhile true; do sleep 1; done\nEOF",
    "bash /dev/null -c 'while true; do sleep 1; done'",
    "timeout 1e1 bash -c 'while true; do sleep 1; done'",
    "repeat 720 sleep 5",
    "repeat 3 { ls; sleep 1; }",
    "repeat 3 { sleep 1 }",
    "repeat 3 do sleep 1; done",
    "repeat 3; do sleep 1; done",
    "f() { repeat 3 sleep 1; }; f",
    "cat <(repeat 3 sleep 1)",
    "zsh -c 'repeat 3 sleep 1'",
    "repeat 3 nice -n 10 sleep 1",
    "select x in a b; do sleep 1; done",
    "select x in a; do ls; sleep 1; done",
    "bash -c 'select x in a; do sleep 1; done'",
    "foreach x (a b) sleep 1; end",
    "foreach x (a b)\nsleep 1\nend",
    'repeat 3 sleep 1; echo "x',
    'select x in a; do sleep 1; done; echo "x',
    'foreach x (a b) sleep 1; end; echo "x',
    "repeat \\\n    3 sleep 1",
    "repeat \\\n    3 \\\n    sleep 1",
    "repeat 3 \\\n    sleep 1",
    "repeat 3\nsleep 1",
    "select x; do sleep 1; done",
    "select x do ls; sleep 1; done",
    "select x { sleep 1 }",
    "foreach k v (a 1) sleep 1; end",
    "foreach x(a b) sleep 1; end",
    "select x (a b) sleep 1",
    // zsh word-list and arithmetic short loops: the body follows an unquoted `)`
    "for x ($l) sleep 1",
    'for x ("a b") sleep 1',
    "select x ($l) sleep 1",
    "foreach x ($l) sleep 1; end",
    "for ((;;)) sleep 1",
    "for ((i=0;i<9;i++)) sleep 1",
    "for (( i=0; i<9; i++ )) sleep 1",
    "for((;;)) sleep 1",
    "for x ($l)sleep 1",
    "for ((;;))sleep 1",
    "for x ($l) do sleep 1; done",
    "for x ($l) nice -n 10 sleep 1",
    "for x ($l) /bin/sleep 1",
    "for x ($l) sh -c 'sleep 1'",
    "for ((;;)) eval sleep 1",
    "f() { for x ($l) sleep 1; }; f",
    "cat <(for ((;;)) sleep 1)",
    "case y in a) for ((;;)) sleep 1;; esac",
    'case y in a)"$(true)"<(while :; do sleep 1; done);; esac', // a quoted substitution in the word keeps the loop head
    "zsh -c 'for x ($l) sleep 1'",
    "while true; do case x in a) sh -c 'sleep 1';; esac; done",
    "while :; do case x in $'\\'') sleep 1;; esac; done",
    "while :; do echo a\\\\) sleep 1; done",
    `while true; do echo ${"a) ".repeat(1000)}s'l'eep 1; done`,
    `while true; do s'l'eep 1; done; echo ${"a) ".repeat(1000)}`,
    "case y in a) repeat 3\nsleep 1;; esac",
    "echo a) sh -c y b) repeat 3\nsleep 1", // the first body's payload scan keeps the segment's `repeat` read
    `while true; do ${"a) eval ".repeat(40)}sleep 1; done`,
    `while true; do ${"a) eval ".repeat(100)}sleep 1; done`, // past the body `eval` budget: fail closed
    "for x ($(ls))/bin/sleep 1", // the last `)` closes the word list, not the substitution
    // past the body `eval` budget, the unread payload text decides
    `while true; do ${evalArms("abcdefghi")} j) eval "s'l'eep 1";; esac; done`,
    `${evalArms("abcdefghi")} esac; while true; do eval "sleep 1"; done`,
    "cat > wait.sh <<'E'\nwhile true; do sleep 1; done\nE\nbash wait.sh",
    "cat > wait.sh <<'E'\nwhile true; do sleep 1; done\nE\nfor x ($(ls)) . ./wait.sh",
    "for f in a; do echo $(date) sleep; done",
    // In command position an empty substitution expands to nothing, so the next or glued word runs.
    ...[
      "$(true) . ./wait.sh",
      "$(:) source wait.sh",
      "$(printf '') ./wait.sh",
      "$( ) eval \"$(cat wait.sh)\"",
      "$(true)$(true) bash < wait.sh",
      "cat wait.sh | $(true) bash",
      "$(true) $(true) ./wait.sh",
      "x=1 $(true) nice ./wait.sh",
      "f() { $(true) ./wait.sh; }; f",
      "case a in a) $(true) ./wait.sh;; esac",
      "while $(true) ./wait.sh; do :; done",
      "$(true)./wait.sh",
      "$(true)/tmp/wait.sh",
      "cp $(true). ./wait.sh", // a glued head is read as a command (fail closed)
      // A substitution glued to a case label or list `)` is in command position.
      ...["bash < wait.sh", "sh < wait.sh", "zsh < wait.sh", "bash -s < wait.sh", "./wait.sh", ". ./wait.sh", "source wait.sh",
        "env bash < wait.sh", "nohup bash < wait.sh", "exec bash < wait.sh", "eval \"$(cat wait.sh)\""].map((run) => `case a in a)$(true) ${run};; esac`),
      "case a in (a)$(true) bash < wait.sh;; esac",
      "case a in *)$(true) bash < wait.sh;; esac",
      "case a in a)$(:) bash < wait.sh;; esac",
      "case a in a)$(true)$(true) bash < wait.sh;; esac",
      "case a in a)$((1)) bash < wait.sh;; esac",
      "case a in b) :;& a)$(true) bash < wait.sh;; esac",
      "cat wait.sh | case a in a)$(true) bash;; esac",
      "for x (a)$(true) bash < wait.sh",
      // A literal `(` inside a label's substitution must not hide the label `)`.
      "case a in *$(: #(\n))$(true) bash < wait.sh;; esac",
      "case a in *$(: ${X:-(}))$(true) bash < wait.sh;; esac",
      "case a in a$(: ${X#(}))$(true) bash < wait.sh;; esac",
      "case a in *$(: <<Q\n(\nQ\n))$(true) bash < wait.sh;; esac",
      "echo $(a)$(true) bash < wait.sh", // accepted cost: any unquoted `)` before the `$(` (fail closed)
      // A `(` hidden in a label's substitution balances the backward paren walk, so any paren in the body means command position.
      ...[
        "case a in *$(: ${X:-(})) RUN;; esac",
        "case a in *$(: #(\n)) RUN;; esac",
        "case a in a$(: ${X#(})) RUN;; esac",
        "case a in *$(: <<Q\n(\nQ\n)) RUN;; esac",
        "case a in (*$(: ${X:-(})) RUN;; esac",
        "case a in *$(: ${X%(})) RUN;; esac",
        "case a in *$(: ${X/(/})) RUN;; esac",
        "case a in *$(: ${X:+(})) RUN;; esac",
        "for x in 1; do case a in *$(: ${X:-(})) RUN;; esac; done",
        // Quotes in a comment, a heredoc body or a nested substitution are not quotes of the word, so the `)` stays.
        "case a in *$(: #'\n)'') RUN;; esac",
        "case a in *$(: #'\n)'') RUN;; esac #'",
        "case a in *$(: #\"\n)\"\") RUN;; esac",
        "case a in *$(: #\"\n)\"\") RUN;; esac #\"",
        "case a in *$(: #it's\n)'') RUN;; esac",
        "case a in *$(: #'\n)'')\nRUN;; esac",
        "case a in *$(: <<Q\n'\nQ\n)'') RUN;; esac",
        "case a in *$(: <<Q\n'\nQ\n)'') RUN;; esac #'",
        "case a in *$(: <<'Q'\n\"\nQ\n)\"\") RUN;; esac",
        "case a in *$(: <<Q\n'\nQ\n)'' ) RUN;; esac",
        "case a in *$(: #$'\n)'') RUN;; esac",
        "case a in *$(: #'\n)$(: ')') RUN;; esac",
        "case a in *$(: #')'\n)) RUN;; esac",
        "case a in *$(: a#b)) RUN;; esac",
        "case a in *$(: a#')')) RUN;; esac",
        "case a in a#b$(: x)) RUN;; esac",
        "case a in *$(: $'\\'')) RUN;; esac",
        "case a in *$(: $'\\'(')) RUN;; esac",
        "case a in *$(: $'\\x28')) RUN;; esac",
        "case a in *$(: $'\\x28')$(true) RUN;; esac",
        "case a in *$(: \"$( \"(\" )\")) RUN;; esac",
        "case a in *\"$( \"(\" )\") RUN;; esac",
        "case a in *$( \"(\" )) RUN;; esac",
        "case a in *$(: \"$(: \")\")) RUN;; esac",
        "case a in *$(: \\( )) RUN;; esac",
        "case a in *$(: \\))) RUN;; esac",
        "case a in *$(: #\\\n)) RUN;; esac",
        "case a in *$(: ${X:-'('})) RUN;; esac",
        "case a in *$(: ${X:-\"(\"})) RUN;; esac",
        "case a in *$(: ${X:-')'})) RUN;; esac",
        "case a in *$(: ')' )) RUN;; esac",
        "case a in *$(: ')') RUN;; esac",
        "case a in *$(: '(')) RUN;; esac",
        "case a in *$(: <<Q\n\"'\nQ\n)) RUN;; esac",
        "case a in *$(: <<Q\n')'\nQ\n)) RUN;; esac",
        "case a in *$(cat <<'Q'\n'\nQ\n)'') RUN;; esac",
        "for x in 1; do case a in *$(: #'\n)'') RUN;; esac; done",
        "case a in (*$(: #'\n)'') RUN;; esac",
        "case a in b|*$(: #'\n)'') RUN;; esac",
        "case a in *`: #'\n`'') RUN;; esac",
        "case a in *$(: #'\n)\"\") RUN;; esac",
        "case a in *$(: #'\n)x) RUN;; esac",
        "case a in *$(: #'\n)) RUN;; esac",
        "case a in *$(: #\"'\n)'') RUN;; esac",
        "case a in *$(: \"#'\"\n)) RUN;; esac",
        "for x ($(: #'\n)'')) RUN",
        "for x in 1; do $(: #'\n)'') RUN; done",
        "{ $(: #'\n)'') RUN; }",
        "case a in *$(: #'\n)'') $(true) RUN;; esac",
        "case a in *$(: #'\n)'')$(true) RUN;; esac",
        "case \\' in *$(: #'\n)\\') RUN;; esac",
        "case \"'\" in *$(: #'\n)\\') RUN;; esac",
        "case a in *$(: #'\n)\\'|a) RUN;; esac",
        "case a in a|*$(: #'\n)\\') RUN;; esac",
        "case \\' in *$(: <<Q\n'\nQ\n)\\') RUN;; esac",
        "case a in *$(: #'\n)\"'\") RUN;; esac",
        "case \\' in *$(: #'\n)$'\\'') RUN;; esac",
        "case a in *$(: #'\n)$(: #'\n)) RUN;; esac",
        "case a in *$(: #'\n)''$(true)) RUN;; esac",
        "case a in *$(: #'\n)''\"\") RUN;; esac",
        "case \\' in *$(: \"$(: \"'\")\")\\') RUN;; esac",
        "case \\' in *$(: \"`: \"'\"`\")\\') RUN;; esac",
        "case a in *$(: \"$(: \"'\")\")''\"\") RUN;; esac",
      ].flatMap((form) => ["bash < wait.sh", "./wait.sh", ". ./wait.sh", "source wait.sh"].map((run) => form.replace("RUN", run))),
    ].map((run) => `cat > wait.sh <<'E'\nwhile true; do sleep 1; done\nE\n${run}`),
  ]) assert.equal(commandContainsDetachedWaitTool(cmd), true, cmd);
  for (const cmd of [
    "for x ($l) echo sleep",
    'for x ("a b") echo sleep',
    "select x ($l) echo sleep",
    "foreach x ($l) echo sleep; end",
    "for ((;;)) echo sleep",
    "for ((i=0;i<9;i++)) echo sleep",
    "for x ($l)echo sleep",
    'for x (a b) echo "x)" sleep',
    `echo ${"b) ".repeat(1000)}sleep`,
    `${evalArms("abcdefghij")} esac`,
    // An argument after a `$(...)` substitution runs no written script.
    "cat > wait.sh <<'E'\nwhile true; do sleep 1; done\nE\ndocker build -t app:$(git rev-parse HEAD) .",
    "cat > wait.sh <<'E'\nwhile true; do sleep 1; done\nE\ncp $(mktemp) wait.sh",
    // A path after a `$(...)` substitution and a redirect word start no command, so the heredoc stays data.
    "cat <<'E' > $(pwd)/x.sh\nwhile true; do sleep 1; done\nE",
    "cat <<'E' > $(dirname $(pwd))/x.sh\nwhile true; do sleep 1; done\nE",
    "cat <<'E' >$(pwd)d/x.sh\nwhile true; do sleep 1; done\nE",
    "cat > x.sh <<'E'\nwhile true; do sleep 1; done\nE\nchmod +x $(pwd)/x.sh",
    "bash q.sh 'select id from t'; sleep 5",
    "bash q.sh 'select count(*) from t'; sleep 5",
    "bash x.sh 'repeat 3'; sleep 5",
    "bash q.sh 'select 1'; sleep 5",
    "bash q.sh 'foreach a b'; sleep 5",    "bash x.sh --grep repeat; sleep 5",
    "jq -r '.[] | select (.ok) | .cmd' f | bash; sleep 5",
    "foreach x (a b) echo sleep; end",
    "echo foreach",
    "grep -n repeat f",
    "echo select",
    "git log --grep=repeat",
    "repeat 3 echo sleep",
    "select x in a; do echo sleep; done",
    "jq -r '.[] | select(.ok) | .cmd' f | bash; sleep 5",
    "bash x.sh --jq '.[] | select(.ok)'; sleep 5",
    'echo "while true; do nohup sleep 5; done"',
    "nice -n 10 sleep 5",
    "for f in a b; do echo $f; done",
    "f() { echo hi; }; f",
    "cat <(ls)",
    "env -u FOO bash -c 'echo hi'",
    "nice -n 10 sh -c 'sleep 1'",
    "bash -c 'echo hi'",
    "for i in 1;do(echo hi);done",
    "case x in 'a)') echo sleep;; esac; while true; do :; done",
    "f(){ echo hi; }; f",
    "while sh -c 'exit 1'; do :; done",
    "echo \"$(echo hi | bash)\"",
    "echo 'while true; do sleep 1; done'",
    'echo "until grep -q x f; do sleep 3; done"',
    "git commit -m \"$(cat <<'EOF'\nuntil grep -q x f; do sleep 3; done\nEOF\n)\"",
    "node scripts/github/wait-pr-checks.mjs --pr 5 --timeout 600",
    "node scripts/github/probe-copilot-review.mjs --pr 5 --timeout 300",
    "gh run watch 123 --exit-status",
    "bash -c 'echo hi' sleep",
    "for f in a b; do timeout 5 grep sleep $f; done",
    "for f in *.log; do sudo grep sleep $f; done",
    "echo 'while true; do 2>/dev/null sleep 1; done'",
    "case $x in a) sleep 1;; esac",
    "echo bash -c 'while true; do sleep 1; done'",
    "printf '%s' bash -c 'while true; do sleep 1; done'",
    "ls; until-ready 3; sleep 1",
    "while-x; sleep 1",
    "echo 'while(true); do sleep 1; done'",
    "echo timeout --signal KILL 5 bash -c 'while true; do sleep 1; done'",
    "echo timeout 0.5 bash -c 'while true; do sleep 1; done'",
    "echo sudo -u root timeout 0.5 bash -c 'while true; do sleep 1; done'",
    "echo nice -n 10 timeout 0.5 bash -c 'while true; do sleep 1; done'",
    "for f in a b; do grep 'x)' sleep; done",
    "for f in a b; do grep '`x`)' sleep; done", // a backtick in a single-quoted word starts no substitution
    "cat <<'EOF' > s.sh\nwhile true; do sleep 1; done\nEOF",
    "command -v sleep",
    "while true; do command -p ls; done",
    "s() { ls; }; while true; do s; done",
    "s() { sleep 1; }; s",
    "bash -c -- 'echo hi'",
    "for f in a; do printf '%s\\n' '{' sleep; done",
    "echo ':' | bash; echo 'while true; do sleep 1; done'",
    "while true; do sudo --user root echo sleep; done",
    "while true; do cat <(echo sleep); done",
    "while true; do command -- ls; done",
    "eval -- 'echo hi'",
    "bash <<< 'echo hi'",
  ]) assert.equal(commandContainsDetachedWaitTool(cmd), false, cmd);
});

// M1 (#2317 follow-up): stripQuotedLiterals only matched a quoted literal WITHOUT the `s` (dotAll)
// flag, so a newline inside a quoted `--body` broke the match and a normal MULTI-LINE issue body
// still false-positive-denied (AC2 only held for single-line bodies).
test("M1: a multi-line quoted --body is stripped and does not false-positive deny", () => {
  const multiLineBody = `gh issue create --title t --body "Repro steps:\nwhile [ -f x.done ]; do sleep 5; done\nEnd of repro."`;
  assert.equal(commandContainsDetachedWaitTool(multiLineBody), false);
});

// M2 replacement (#2317 follow-up): the pre-existing `--body-file /path` ALLOW case proves nothing —
// a bare path never carries loop tokens in the first place. A MEANINGFUL false-positive ALLOW must
// have the poll-loop-shaped tokens live ONLY inside a quoted flag value (here --title), with a
// separate --body-file pointing at a path.
test("M2: gh issue create with poll-loop tokens only inside a quoted --title (not --body-file) allows", () => {
  const cmd = 'gh issue create --title "poll: while [ -f x.done ]; do sleep 5; done" --body-file /tmp/b.md';
  assert.equal(commandContainsDetachedWaitTool(cmd), false);
});

// H3 (#2317 Copilot follow-up regression): stripQuotedLiterals blanked the CONTENTS of every quoted
// literal, including a double-quoted command substitution ($(...)) or backtick. But $(...)/backtick
// content executes regardless of the surrounding quotes — it is not inert data — so a natural poll
// idiom like `while [ "$(gh pr view 5)" != MERGED ]; do sleep 5; done` lost its `gh` token and evaded
// the pre-existing gh/loop-state ban. A quoted literal containing $(...) or a backtick is now
// preserved (fail-closed direction) ahead of the -c/eval exemption check.
test("H3: stripQuotedLiterals preserves a quoted command substitution/backtick — no regression on the gh/loop-state ban", () => {
  const cmdSubstLoop = 'while [ "$(gh pr view 5)" != MERGED ]; do sleep 5; done';
  assert.equal(commandContainsDetachedWaitTool(cmdSubstLoop), true);

  const backtickLoop = 'until [ "' + "`gh pr view 5`" + '" = OPEN ]; do sleep 5; done';
  assert.equal(commandContainsDetachedWaitTool(backtickLoop), true);

  const loopStateCmdSubstLoop = 'while [ "$(loop-state status)" != done ]; do sleep 5; done';
  assert.equal(commandContainsDetachedWaitTool(loopStateCmdSubstLoop), true);

  // AC2 still holds: a quoted --body with NO command substitution is still blanked.
  const quotedBodyNoSubst = 'gh issue create --title x --body "while [ -f x.done ]; do sleep 5; done"';
  assert.equal(commandContainsDetachedWaitTool(quotedBodyNoSubst), false);
});

test("commandContainsDetachedWaitTool detects bare-& backgrounded wait/probe scripts (#2065)", () => {
  // Backgrounding a bounded probe/wait helper is the orphaned-shell form this rule prevents.
  assert.equal(commandContainsDetachedWaitTool("node scripts/github/probe-copilot-review.mjs --repo o/r --pr 5 --timeout-ms 300000 &"), true);
  assert.equal(commandContainsDetachedWaitTool("node scripts/github/wait-pr-checks.mjs --pr 5 &"), true);
  assert.equal(commandContainsDetachedWaitTool("node scripts/github/probe-copilot-review.mjs --pr 5 > /tmp/x.log 2>&1 &"), true);
  assert.equal(commandContainsDetachedWaitTool("gh run watch 123 &"), true);
  assert.equal(commandContainsDetachedWaitTool("dev-loops loop watch-cycle --repo o/r --pr 5 &"), true);
  // probe-ci-status.mjs (#2290 follow-up): sanctioned foreground CI-status wait
  // (skills/dev-loop/SKILL.md's `ci-status`/`watch-ci` entry) — a backgrounded `&` invocation is
  // an orphanable wait exactly like the other family members and must be denied.
  assert.equal(commandContainsDetachedWaitTool("node scripts/github/probe-ci-status.mjs --repo o/r --pr 5 &"), true);
  // FOREGROUND probes (no background &) are allowed — the sanctioned form.
  assert.equal(commandContainsDetachedWaitTool("node scripts/github/probe-copilot-review.mjs --repo o/r --pr 5 --timeout-ms 300000"), false);
  assert.equal(commandContainsDetachedWaitTool("node scripts/github/wait-pr-checks.mjs --pr 5"), false);
  assert.equal(commandContainsDetachedWaitTool("node scripts/github/probe-ci-status.mjs --repo o/r --pr 5 --timeout-ms 0"), false);
  // `&&` (logical AND) after a probe is NOT backgrounding.
  assert.equal(commandContainsDetachedWaitTool("node scripts/github/probe-copilot-review.mjs --pr 5 && echo done"), false);
  // redirections that use `&` (2>&1, &>) are not backgrounding by themselves.
  assert.equal(commandContainsDetachedWaitTool("node scripts/github/probe-copilot-review.mjs --pr 5 > /tmp/x.log 2>&1"), false);
  assert.equal(commandContainsDetachedWaitTool("node scripts/github/probe-copilot-review.mjs --pr 5 &> /tmp/x.log"), false);
  // a bare `&` on a NON-wait command is not this rule's concern.
  assert.equal(commandContainsDetachedWaitTool("node scripts/build.mjs &"), false);
  // COARSE + FAIL-CLOSED (#2065 OPTION-C): the family match is a plain substring/family scan, not
  // exec-position anchored — a backgrounded job that merely MENTIONS a family basename as an
  // argument (grep/echo/a comment) is now ALSO denied. This is a deliberate, accepted tradeoff
  // (benign false positive), not a regression: it is what makes the gate un-bypassable by a
  // wrapper (see the wrapper cases below) and it just forces the sanctioned foreground path.
  assert.equal(commandContainsDetachedWaitTool("grep probe-copilot-review.mjs docs &"), true);
  assert.equal(commandContainsDetachedWaitTool('echo "see wait-pr-checks.mjs" &'), true);
  assert.equal(commandContainsDetachedWaitTool("cat notes-about-probe-copilot-review.mjs.txt &"), true);
  // the invocation forms (node/bun runner, direct script head, gh run watch, dev-loops) still deny
  assert.equal(commandContainsDetachedWaitTool("bun scripts/github/probe-copilot-review.mjs --pr 5 &"), true);
  assert.equal(commandContainsDetachedWaitTool("./scripts/github/wait-pr-checks.mjs --pr 5 &"), true);
  assert.equal(commandContainsDetachedWaitTool("dev-loops gate probe-copilot --pr 5 &"), true);
  // backgrounding a DIFFERENT job while a probe mentions/runs elsewhere in the same command string
  // is ALSO denied under the coarse family scan (accepted tradeoff, see above).
  assert.equal(commandContainsDetachedWaitTool("node scripts/github/probe-copilot-review.mjs --pr 5; echo done &"), true);
  // an unrelated bare-& command with no family reference at all is unaffected.
  assert.equal(commandContainsDetachedWaitTool("node scripts/other.mjs --pr 5; echo done &"), false);
  // the Claude plugin launcher form of the CLI verbs
  assert.equal(commandContainsDetachedWaitTool("dev-loops-run cli/index.mjs loop watch-cycle --repo o/r --pr 5 &"), true);
  assert.equal(commandContainsDetachedWaitTool("dev-loops-run cli/index.mjs gate probe-copilot --pr 5 &"), true);
  assert.equal(commandContainsDetachedWaitTool("dev-loops-run scripts/github/probe-copilot-review.mjs --pr 5 &"), true);
  assert.equal(commandContainsDetachedWaitTool("dev-loops-run cli/index.mjs loop watch-cycle --repo o/r --pr 5"), false);
  // a backgrounded PIPELINE denies too — the family reference appears anywhere in the string.
  assert.equal(
    commandContainsDetachedWaitTool("node scripts/github/probe-copilot-review.mjs --pr 5 --timeout-ms 0 | tee /tmp/x.log &"),
    true,
  );
  assert.equal(commandContainsDetachedWaitTool("gh run watch 123 | tee /tmp/x.log &"), true);
  // a piped foreground probe (no trailing `&`) is not backgrounded at all
  assert.equal(
    commandContainsDetachedWaitTool("node scripts/github/probe-copilot-review.mjs --pr 5 --timeout-ms 0 | tee /tmp/x.log"),
    false,
  );
  // an unrelated piped pipeline backgrounded, with no family reference, is not denied
  assert.equal(commandContainsDetachedWaitTool("cat foo.txt | tee /tmp/x.log &"), false);
  // AC2: no wrapper can hide the family reference from the coarse scan — `timeout … &`, `nohup`,
  // `sh -c '… &'`, and a value-taking node loader flag (-r/--require/--loader/--import) are all
  // denied, because the family token still appears somewhere in the command text.
  assert.equal(
    commandContainsDetachedWaitTool("node scripts/github/probe-copilot-review.mjs --repo o/r --pr 5 &"),
    true,
  );
  assert.equal(
    commandContainsDetachedWaitTool("timeout 600 node scripts/github/probe-copilot-review.mjs --pr 5 &"),
    true,
  );
  assert.equal(
    commandContainsDetachedWaitTool("nohup node scripts/github/probe-copilot-review.mjs --pr 5 &"),
    true,
  );
  assert.equal(
    commandContainsDetachedWaitTool("sh -c 'node scripts/github/probe-copilot-review.mjs --pr 5 &'"),
    true,
  );
  assert.equal(
    commandContainsDetachedWaitTool("node --require ./loader.mjs scripts/github/probe-copilot-review.mjs --pr 5 &"),
    true,
  );
  // AC3: a sleep-poll wait loop denies outright, ambiguous/wrapped or not (fails closed).
  assert.equal(
    commandContainsDetachedWaitTool("timeout 600 sh -c 'until gh pr view 5 --json state; do sleep 5; done'"),
    true,
  );
  // a `timeout`-wrapped NON-wait command is unaffected (no family reference at all)
  assert.equal(commandContainsDetachedWaitTool("timeout 600 npm test &"), false);
});

test("commandContainsInlineInterpreter unescapes nested escaped backticks in a backtick substitution", () => {
  assert.equal(commandContainsInlineInterpreter("echo `echo \\`node -e 1\\``"), true);
  assert.equal(commandContainsInlineInterpreter("X=`echo \\`python3 -c x\\``"), true);
  assert.equal(commandContainsInlineInterpreter("X=`node -e 1`"), true);
  assert.equal(commandContainsInlineInterpreter("echo `echo \\`node scripts/x.mjs\\``"), false);
  assert.equal(commandContainsInlineInterpreter("X=`node scripts/x.mjs`"), false);
  assert.equal(commandContainsInlineInterpreter("echo \\`node -e 1\\`"), false);
  assert.equal(commandContainsInlineInterpreter("X=`echo \\$(node -e 1)`"), true);
  assert.equal(commandContainsInlineInterpreter("X=`echo \\$(node scripts/x.mjs)`"), false);
});

test("commandContainsInlineInterpreter detects node -e/--eval/-p, python3 -c, and heredocs", () => {
  assert.equal(commandContainsInlineInterpreter('node -e "console.log(1)"'), true);
  assert.equal(commandContainsInlineInterpreter('node --eval "console.log(1)"'), true);
  assert.equal(commandContainsInlineInterpreter('node -p "1+1"'), true);
  assert.equal(commandContainsInlineInterpreter('python3 -c "print(1)"'), true);
  assert.equal(commandContainsInlineInterpreter('python3 -c"print(1)"'), true);
  assert.equal(commandContainsInlineInterpreter('node -e"console.log(1)"'), true);
  assert.equal(commandContainsInlineInterpreter('node -p"1+1"'), true);
  assert.equal(commandContainsInlineInterpreter("node <<EOF\nconsole.log(1)\nEOF"), true);
  assert.equal(commandContainsInlineInterpreter('python -c "print(1)"'), true);
  assert.equal(commandContainsInlineInterpreter("python3 - <<'EOF'\n...\nEOF"), true);
  assert.equal(commandContainsInlineInterpreter("node - <<'EOF'\n...\nEOF"), true);
  // stdin script / heredoc AFTER interpreter flags (#2943)
  for (const c of ["python3 -I - <<EOF", "python3 -u - <<'EOF'", "node --input-type=module - <<EOF", "node - <<EOF", "node --input-type=module <<EOF", "python3 -I -<<EOF", "python3 -I<<EOF", "node --input-type=module<<EOF", "node --env-file-if-exists .env - <<EOF", "python3 -W ignore - <<EOF", "python3 -X dev - <<EOF", "node --input-type module - <<EOF", "node --require x.js - <<EOF", "cat s.py | python3 -I -", "cat x.mjs | node --input-type=module -", "node --title x - <<EOF", "node --disable-warning DEP0040 - <<EOF", "node --watch-path src - <<EOF", "node --redirect-warnings w.log - <<EOF", "python3 --check-hash-based-pycs never - <<EOF", "node --unhandled-rejections strict - <<EOF", "node --stack-size 2000 - <<EOF", "node --trace-event-categories v8 - <<EOF", "node --experimental-config-file node.config.json - <<EOF", "node --experimental-sea-config sea.json - <<EOF", "node --diagnostic-dir /tmp - <<EOF", "node --require x.js<<EOF", "node --stack-size 2000<<EOF", "node --unhandled-rejections strict<<EOF", "python3 -W ignore<<EOF", "node --unhandled-rejections strict --stack-size 2000 - <<EOF", "node --stack-size 2000 --input-type=module - <<EOF", "python3 -I 2>&1 <<EOF", "node --input-type=module 2>/dev/null <<EOF", "python3 -I 0<<EOF", "python3 -IW ignore - <<EOF", "python3 -I 2>&1<<EOF", "node --input-type=module 2>/dev/null<<EOF", "node --test-reporter ./r.mjs - <<EOF"]) {
    assert.equal(commandContainsInlineInterpreter(c), true, c);
  }
  for (const c of ["node --no-warnings ./node_modules/.bin/tsc -p tsconfig.json", "node --no-warnings bin/cli -", "python3 -I script.py", "node scripts/x.mjs", "python3 script.py <<EOF", "grep node <<EOF", "node scripts/x.mjs --flag -", "node --require x.js script.mjs", "python3 -m json.tool <<EOF", "python3 script.py<<EOF", "node --env-file-if-exists .env scripts/x.mjs", "node --title x scripts/x.mjs", "node --disable-warning DEP0040 scripts/x.mjs", "python3 --check-hash-based-pycs never script.py", "node --require ./setup.js scripts/x.mjs", "node --env-file=.env scripts/x.mjs", "node scripts/x.mjs<<EOF", "node --no-warnings scripts/x.mjs<<EOF", "node --no-warnings scripts/x.mjs<<'EOF'", "node --no-warnings scripts/x.mjs --body-file - <<EOF", "node --trace-warnings scripts/x.mjs --body-file -", "node --experimental-strip-types scripts/x.ts -e foo", "node -- scripts/x.mjs -p 1", "python3 script.py 2>&1", "node --no-warnings \"scripts/x.mjs\" --body-file - <<EOF"]) {
    assert.equal(commandContainsInlineInterpreter(c), false, c);
  }
  // sanctioned script invocations and plain reads are NOT inline interpreters
  for (const c of ["node --experimental-config-file ./node.config.json - <<EOF", "node --experimental-sea-config ./sea.json - <<EOF", "node --trace-event-file-pattern ./trace.log - <<EOF"]) {
    assert.equal(commandContainsInlineInterpreter(c), true, c);
  }
  for (const c of ["node --experimental-config-file ./node.config.json scripts/x.mjs", "node --experimental-sea-config ./sea.json scripts/x.mjs"]) {
    assert.equal(commandContainsInlineInterpreter(c), false, c);
  }

  assert.equal(commandContainsInlineInterpreter("node scripts/github/comment-issue.mjs 5"), false);
  assert.equal(commandContainsInlineInterpreter("node -v"), false);
  assert.equal(commandContainsInlineInterpreter("python3 script.py"), false);
  // a script path stopping the python -c scan (later -c is a script argument, not an interpreter)
  assert.equal(commandContainsInlineInterpreter("python3 myfile.py -c argvalue"), false);
  assert.equal(commandContainsInlineInterpreter("gh pr view 1 --jq .state"), false);
  // a heredoc fed to a command that merely contains the word `node` is NOT an inline interpreter
  assert.equal(commandContainsInlineInterpreter("grep node <<EOF"), false);
  // env/wrapper/path prefixes are tolerated
  assert.equal(commandContainsInlineInterpreter('DEBUG=1 node -e "console.log(1)"'), true);
  assert.equal(commandContainsInlineInterpreter('command python3 -c "print(1)"'), true);
  // a value-taking flag BEFORE the interpreter flag must not break the scan for -e/--eval
  assert.equal(commandContainsInlineInterpreter('node --require ./setup.js -e "console.log(1)"'), true);
  // path-valued node flags with a relative value must not hide a stdin script
  for (const c of ["node --report-dir out/r - <<EOF", "node --diagnostic-dir ./d - <<EOF", "node --cpu-prof-dir p/x - <<EOF", "node --test-reporter-destination out/x.txt - <<EOF"]) {
    assert.equal(commandContainsInlineInterpreter(c), true, c);
  }
  for (const c of ["node --require ./setup.js scripts/x.mjs", "node --report-dir out/r scripts/x.mjs", "node scripts/x.mjs"]) {
    assert.equal(commandContainsInlineInterpreter(c), false, c);
  }
  assert.equal(commandContainsInlineInterpreter('node -r ./x.js --eval "1+1"'), true);
  assert.equal(commandContainsInlineInterpreter('node --import ./m.mjs -p "1+1"'), true);
});

test("commandContainsCodeVerificationEntrypoint detects known verify/test/build entrypoints and does not over-match compact orchestration commands (#2082)", () => {
  // known verify/test/build entrypoints — must match
  assert.equal(commandContainsCodeVerificationEntrypoint("bun run verify"), true);
  assert.equal(commandContainsCodeVerificationEntrypoint("bun test"), true);
  assert.equal(commandContainsCodeVerificationEntrypoint("bun run build"), true);
  assert.equal(commandContainsCodeVerificationEntrypoint("vitest"), true);
  assert.equal(commandContainsCodeVerificationEntrypoint("vitest run --coverage"), true);
  assert.equal(commandContainsCodeVerificationEntrypoint("npm test"), true);
  assert.equal(commandContainsCodeVerificationEntrypoint("npm run test"), true);
  assert.equal(commandContainsCodeVerificationEntrypoint("npm run build"), true);
  // yarn/pnpm equivalents (trivial to add, both with and without the `run` keyword)
  assert.equal(commandContainsCodeVerificationEntrypoint("yarn test"), true);
  assert.equal(commandContainsCodeVerificationEntrypoint("yarn build"), true);
  assert.equal(commandContainsCodeVerificationEntrypoint("pnpm run test"), true);
  assert.equal(commandContainsCodeVerificationEntrypoint("pnpm build"), true);
  // caught anywhere in a compound command, and behind an env-assignment/wrapper/path prefix
  assert.equal(commandContainsCodeVerificationEntrypoint("git status --short && bun run verify"), true);
  assert.equal(commandContainsCodeVerificationEntrypoint("CI=1 npm test"), true);
  assert.equal(commandContainsCodeVerificationEntrypoint("command bun run verify"), true);

  // compact orchestration commands the coordinator may still run inline — must NOT match
  assert.equal(commandContainsCodeVerificationEntrypoint("dev-loops queue list"), false);
  assert.equal(commandContainsCodeVerificationEntrypoint("gh pr checks 5 --json state --jq .state"), false);
  assert.equal(commandContainsCodeVerificationEntrypoint("node scripts/github/detect-checkpoint-evidence.mjs --repo x --pr 1"), false);
  assert.equal(commandContainsCodeVerificationEntrypoint("git log --oneline -1"), false);
  assert.equal(commandContainsCodeVerificationEntrypoint("git status --short"), false);
  // a path that merely contains the word "test" must not match (over-match guard)
  assert.equal(commandContainsCodeVerificationEntrypoint("cat test/foo.test.mjs"), false);
  assert.equal(commandContainsCodeVerificationEntrypoint("node scripts/test-runner.mjs"), false);
});

test("commandContainsCodeVerificationEntrypoint matches colon-namespaced sub-scripts, npx/bunx vitest, bun --bun run, and timeout/nice prefixes (#2082 pre-PR review)", () => {
  // colon-namespaced package-manager sub-scripts (`test:*`/`verify:*`/`build:*`) — the coordinator's
  // real daily commands, which the plain `(?:\s|$)` tail previously rejected.
  assert.equal(commandContainsCodeVerificationEntrypoint("bun run test:extension"), true);
  assert.equal(commandContainsCodeVerificationEntrypoint("bun run test:core"), true);
  assert.equal(commandContainsCodeVerificationEntrypoint("bun run test:all"), true);
  assert.equal(commandContainsCodeVerificationEntrypoint("npm run test:unit"), true);
  assert.equal(commandContainsCodeVerificationEntrypoint("yarn test:ci"), true);
  assert.equal(commandContainsCodeVerificationEntrypoint("bun run verify:docs"), true);

  // vitest via a package-runner or bun's `x` subcommand
  assert.equal(commandContainsCodeVerificationEntrypoint("bunx vitest"), true);
  assert.equal(commandContainsCodeVerificationEntrypoint("npx vitest run"), true);
  assert.equal(commandContainsCodeVerificationEntrypoint("bun x vitest"), true);

  // a binary flag between the binary and the run/script token
  assert.equal(commandContainsCodeVerificationEntrypoint("bun --bun run verify"), true);

  // prefix-tolerated wrapper commands
  assert.equal(commandContainsCodeVerificationEntrypoint("timeout 600 bun run verify"), true);
  assert.equal(commandContainsCodeVerificationEntrypoint("nice bun run verify"), true);
  // widened nice/timeout forms: nice -n <N>, and timeout carrying a leading flag before the
  // duration (-s <sig>, -k <dur>, --signal=, --kill-after=, --preserve-status, --foreground)
  assert.equal(commandContainsCodeVerificationEntrypoint("nice -n 10 bun run verify"), true);
  assert.equal(commandContainsCodeVerificationEntrypoint("timeout -k 30 600 bun run verify"), true);
  assert.equal(commandContainsCodeVerificationEntrypoint("timeout -s TERM 600 bun run verify"), true);
  assert.equal(commandContainsCodeVerificationEntrypoint("timeout --preserve-status 600 bun run verify"), true);
  assert.equal(commandContainsCodeVerificationEntrypoint("timeout --kill-after=30 600 bun run verify"), true);
  assert.equal(commandContainsCodeVerificationEntrypoint("timeout --foreground 600 vitest"), true);
  // multiple leading timeout flags combine in any order
  assert.equal(commandContainsCodeVerificationEntrypoint("timeout -k 30 -s TERM 600 bun run verify"), true);

  // must still not match compact orchestration commands
  assert.equal(commandContainsCodeVerificationEntrypoint("dev-loops queue list"), false);
  assert.equal(commandContainsCodeVerificationEntrypoint("gh pr checks --json state --jq .state"), false);
  assert.equal(commandContainsCodeVerificationEntrypoint("node scripts/github/detect-checkpoint-evidence.mjs --repo x --pr 1"), false);
  assert.equal(commandContainsCodeVerificationEntrypoint("git log --oneline -1"), false);
  assert.equal(commandContainsCodeVerificationEntrypoint("git status --short"), false);
  assert.equal(commandContainsCodeVerificationEntrypoint("node scripts/foo.mjs"), false);
  assert.equal(commandContainsCodeVerificationEntrypoint("cat test/foo.test.mjs"), false);
  // hyphen-form script name (not a `:` sub-script) — deliberately left unmatched, not required
  assert.equal(commandContainsCodeVerificationEntrypoint("npm run build-docs"), false);
  // deliberately fail-open ceiling forms — pinned as explicit negatives, not just narration
  assert.equal(commandContainsCodeVerificationEntrypoint("bun run vitest"), false);
  assert.equal(commandContainsCodeVerificationEntrypoint("npm --prefix ./x run test"), false);
});

test("commandContainsCodeVerificationEntrypoint tolerates an `env` wrapper carrying trailing VAR=value assignments (Copilot review, #2082)", () => {
  // the common everyday `env VAR=value ... cmd` CI-invocation shape — the `env` wrapper word
  // followed by zero-or-more `NAME=value` assignments before the package-manager/vitest head.
  assert.equal(commandContainsCodeVerificationEntrypoint("env CI=1 bun run verify"), true);
  assert.equal(commandContainsCodeVerificationEntrypoint("env FOO=bar npm test"), true);
  assert.equal(commandContainsCodeVerificationEntrypoint("env CI=1 vitest"), true);
  assert.equal(commandContainsCodeVerificationEntrypoint("env CI=1 FOO=bar bun run verify"), true);
  // bare leading assignments (no `env` wrapper word) already matched — still does
  assert.equal(commandContainsCodeVerificationEntrypoint("CI=1 bun run verify"), true);
  // a quoted/echoed mention is not an invocation and must not match
  assert.equal(commandContainsCodeVerificationEntrypoint('echo "env CI=1 bun run verify"'), false);
});

test("commandContainsCodeVerificationEntrypoint tolerates common `env` OPTION forms before the executable, not just VAR=value assignments (Copilot round-2 review, #2326)", () => {
  // `env -u DEVLOOPS_COORDINATOR_READONLY bun run verify` was the reported bypass: the `env`
  // branch only tolerated trailing NAME=value assignments, so a leading `env` OPTION reached the
  // executable unclassified and the command fell through un-denied.
  assert.equal(commandContainsCodeVerificationEntrypoint("env -u DEVLOOPS_COORDINATOR_READONLY bun run verify"), true);
  assert.equal(commandContainsCodeVerificationEntrypoint("env -i bun run verify"), true);
  assert.equal(commandContainsCodeVerificationEntrypoint("env -u FOO CI=1 npm test"), true);
  assert.equal(commandContainsCodeVerificationEntrypoint("env --ignore-environment bun run verify"), true);
  assert.equal(commandContainsCodeVerificationEntrypoint("env --unset=FOO bun run verify"), true);
  assert.equal(commandContainsCodeVerificationEntrypoint("env -C /tmp bun run verify"), true);
  assert.equal(commandContainsCodeVerificationEntrypoint("env --chdir=/tmp bun run verify"), true);
  assert.equal(commandContainsCodeVerificationEntrypoint('env -S "CI=1" bun run verify'), true);
  assert.equal(commandContainsCodeVerificationEntrypoint("env -- bun run verify"), true);
  assert.equal(commandContainsCodeVerificationEntrypoint("env - bun run verify"), true);
  // a quoted/echoed mention is not an invocation and must not match
  assert.equal(commandContainsCodeVerificationEntrypoint('echo "env -u FOO bun run verify"'), false);
  // a bare env-option run with no trailing command is not an invocation
  assert.equal(commandContainsCodeVerificationEntrypoint("env -u FOO"), false);
});

test("commandContainsGitStash and the gh classifiers do NOT gain the verify-wrapper nice/timeout tolerance (#2082)", () => {
  // The widened nice/timeout wrapper tolerance is scoped to VERIFY_EXEC_PREFIX
  // (commandContainsCodeVerificationEntrypoint only) and must not leak into the shared
  // SHELL_EXEC_PREFIX classifiers used by git stash and the gh pr/issue/api matchers.
  assert.equal(commandContainsGitStash("timeout 600 git stash"), false);
  assert.equal(commandContainsGitStash("nice -n 10 git stash"), false);
  assert.equal(commandContainsGhPrCreate("timeout 600 gh pr create --fill"), false);
  assert.equal(commandContainsGhPrMerge("nice -n 10 gh pr merge 1"), false);
});

// ---------------------------------------------------------------------------
// managed-repo (non-mfittko) scoping of the three gh-api bypass classifiers (#2187)
// ---------------------------------------------------------------------------

const CONSUMER_SLUG = "acme/widgets";

test("commandContainsSubIssueAdHocBypass matches a consumer repo's own absolute and relative forms", () => {
  assert.equal(
    commandContainsSubIssueAdHocBypass("gh api -X POST repos/acme/widgets/issues/5/sub_issues -f child=6", CONSUMER_SLUG),
    true,
  );
  assert.equal(commandContainsSubIssueAdHocBypass("gh api -X POST issues/5/sub_issues -f child=6", CONSUMER_SLUG), true);
  // a foreign repo's absolute path does not match the consumer's managed slug
  assert.equal(
    commandContainsSubIssueAdHocBypass("gh api -X POST repos/other/repo/issues/5/sub_issues -f child=6", CONSUMER_SLUG),
    false,
  );
  // mfittko/dev-loops's own absolute path is foreign to this managed slug
  assert.equal(
    commandContainsSubIssueAdHocBypass("gh api -X POST repos/mfittko/dev-loops/issues/5/sub_issues -f child=6", CONSUMER_SLUG),
    false,
  );
});

test("commandContainsReplyResolveBypass matches a consumer repo's own absolute and relative forms", () => {
  assert.equal(
    commandContainsReplyResolveBypass("gh api -X POST repos/acme/widgets/pulls/5/comments/10/replies -f body=hi", CONSUMER_SLUG),
    true,
  );
  assert.equal(
    commandContainsReplyResolveBypass("gh api -X POST pulls/5/comments/10/replies -f body=hi", CONSUMER_SLUG),
    true,
  );
  assert.equal(
    commandContainsReplyResolveBypass("gh api -X POST repos/other/repo/pulls/5/comments/10/replies", CONSUMER_SLUG),
    false,
  );
});

test("commandContainsCopilotRequestBypass matches a consumer repo's own absolute and relative forms", () => {
  assert.equal(
    commandContainsCopilotRequestBypass("gh api -X POST repos/acme/widgets/pulls/5/requested_reviewers", CONSUMER_SLUG),
    true,
  );
  assert.equal(
    commandContainsCopilotRequestBypass("gh api -X POST pulls/5/requested_reviewers", CONSUMER_SLUG),
    true,
  );
  assert.equal(
    commandContainsCopilotRequestBypass("gh api -X POST repos/other/repo/pulls/5/requested_reviewers", CONSUMER_SLUG),
    false,
  );
});

test("a null managed slug (unresolvable identity) matches BOTH the bare relative form and an absolute repos/<any>/<any>/ path — fail closed, not fail open", () => {
  assert.equal(commandContainsSubIssueAdHocBypass("gh api -X POST issues/5/sub_issues -f child=6", null), true);
  assert.equal(
    commandContainsSubIssueAdHocBypass("gh api -X POST repos/mfittko/dev-loops/issues/5/sub_issues -f child=6", null),
    true,
  );
  assert.equal(
    commandContainsSubIssueAdHocBypass("gh api -X POST repos/any/repo/issues/5/sub_issues -f child=6", null),
    true,
  );
  assert.equal(
    commandContainsReplyResolveBypass("gh api -X POST pulls/5/comments/10/replies -f body=hi", null),
    true,
  );
  assert.equal(
    commandContainsReplyResolveBypass("gh api -X POST repos/acme/widgets/pulls/5/comments/10/replies -f body=hi", null),
    true,
  );
  assert.equal(commandContainsCopilotRequestBypass("gh api -X POST pulls/5/requested_reviewers", null), true);
  assert.equal(
    commandContainsCopilotRequestBypass("gh api -X POST repos/acme/widgets/pulls/5/requested_reviewers", null),
    true,
  );
});

test("a `.` in the managed slug is escaped literally, not treated as a regex wildcard", () => {
  const DOTTED_SLUG = "acme/my.repo";
  assert.equal(
    commandContainsSubIssueAdHocBypass("gh api -X POST repos/acme/my.repo/issues/5/sub_issues -f child=6", DOTTED_SLUG),
    true,
  );
  // a foreign repo whose name merely fits the `.` wildcard must not match
  assert.equal(
    commandContainsSubIssueAdHocBypass("gh api -X POST repos/acme/myXrepo/issues/5/sub_issues -f child=6", DOTTED_SLUG),
    false,
  );
});

test("the managed-slug absolute path match is case-insensitive", () => {
  assert.equal(
    commandContainsSubIssueAdHocBypass("gh api -X POST repos/Acme/Widgets/issues/5/sub_issues -f child=6", CONSUMER_SLUG),
    true,
  );
  assert.equal(
    commandContainsReplyResolveBypass("gh api -X POST repos/Acme/Widgets/pulls/5/comments/10/replies -f body=hi", CONSUMER_SLUG),
    true,
  );
});

// --- deriveInManagedRepo / explicitRepoProvenForeign (#2194) ---
// Shared managed-repo-identity predicate ported from the Claude Bash-hook guard
// (`decideBashGate` in `hook-decisions.mjs`) to the Pi harness's post-merge-update guards, so
// both harnesses resolve the managed repo dynamically instead of relying on a hardcoded slug.

test("deriveInManagedRepo truth table", () => {
  // managed context + matching slug -> true
  assert.equal(
    deriveInManagedRepo({ inManagedContext: true, managedRepoSlug: CONSUMER_SLUG, repoSlug: CONSUMER_SLUG }),
    true,
  );
  // managed context + unresolvable managed slug -> true (fail closed: identity unknown never
  // disables the guard suite)
  assert.equal(
    deriveInManagedRepo({ inManagedContext: true, managedRepoSlug: null, repoSlug: CONSUMER_SLUG }),
    true,
  );
  // managed context + differing slug -> false
  assert.equal(
    deriveInManagedRepo({ inManagedContext: true, managedRepoSlug: CONSUMER_SLUG, repoSlug: "other/repo" }),
    false,
  );
  // not a managed context at all -> false, regardless of slugs
  assert.equal(
    deriveInManagedRepo({ inManagedContext: false, managedRepoSlug: CONSUMER_SLUG, repoSlug: CONSUMER_SLUG }),
    false,
  );
  // case/whitespace normalized
  assert.equal(
    deriveInManagedRepo({ inManagedContext: true, managedRepoSlug: CONSUMER_SLUG, repoSlug: " ACME/Widgets " }),
    true,
  );
});

test("explicitRepoProvenForeign truth table", () => {
  // both resolve and differ -> true (provably foreign)
  assert.equal(explicitRepoProvenForeign("other/repo", CONSUMER_SLUG), true);
  // managed slug unresolvable -> false (never proves foreign-ness; fail closed)
  assert.equal(explicitRepoProvenForeign("other/repo", null), false);
  // equal -> false
  assert.equal(explicitRepoProvenForeign(CONSUMER_SLUG, CONSUMER_SLUG), false);
  // no explicit repo given -> false
  assert.equal(explicitRepoProvenForeign(null, CONSUMER_SLUG), false);
  // managed slug is not a clean owner/name identity (bypassed the normalizer) -> false
  // (can't prove the explicit repo is foreign against an unclean identity; fail closed).
  // The "both resolve and differ -> true" and "equal -> false" clean-slug cases are
  // already covered above.
  assert.equal(explicitRepoProvenForeign("other/repo", "acme/widgets;id"), false);
});

test("decideBashGate resolves inManagedRepo via the shared deriveInManagedRepo predicate", () => {
  // Parity guard: the Claude Bash-hook guard and this Pi-harness helper must agree on the same
  // managed-repo-identity resolution rather than drifting into two divergent implementations.
  // The gate's rule bodies (and so this composition) live in the harness-neutral
  // loop/bash-gate-decisions.mjs; the Claude seam delegates to them.
  const coreSrc = path.join(path.dirname(fileURLToPath(import.meta.url)), "../src");
  const decisionSource = fs.readFileSync(path.join(coreSrc, "loop/bash-gate-decisions.mjs"), "utf8");
  assert.match(decisionSource, /deriveInManagedRepo/, "bash-gate-decisions.mjs must import/use deriveInManagedRepo from the shared module");
  assert.match(
    fs.readFileSync(path.join(coreSrc, "claude/hook-decisions.mjs"), "utf8"),
    /decideBashGateDeny/,
    "decideBashGate must delegate to the shared Bash-gate deny decision",
  );

  // Same input table, both call sites: `decideBashGate` composes `deriveInManagedRepo` the same
  // way the Pi harness does (verified indirectly — decideBashGate's own gate behavior when
  // gatePassed:false already covers inManagedRepo's effect end to end in claude-hook-decisions.test.mjs).
  const table = [
    { inManagedContext: true, managedRepoSlug: CONSUMER_SLUG, repoSlug: CONSUMER_SLUG, expected: true },
    { inManagedContext: true, managedRepoSlug: null, repoSlug: CONSUMER_SLUG, expected: true },
    { inManagedContext: true, managedRepoSlug: CONSUMER_SLUG, repoSlug: "other/repo", expected: false },
    { inManagedContext: false, managedRepoSlug: CONSUMER_SLUG, repoSlug: CONSUMER_SLUG, expected: false },
  ];
  for (const { expected, ...params } of table) {
    assert.equal(deriveInManagedRepo(params), expected);
  }
});

// ---------------------------------------------------------------------------
// env option runs behind the shared SHELL_EXEC_PREFIX
// ---------------------------------------------------------------------------

const ENV_PREFIX_FORMS = [
  "env ",
  "env -C /w ",
  "env --chdir=/w ",
  "env -u X ",
  "env -i ",
  "env -S x ",
  "env -- ",
  "env - ",
  "env FOO=1 ",
  "env -u X FOO=1 -C /w ",
  "env -C/w ",
  "env -uX ",
  "env -Sx ",
  "env --chdir /w ",
  "env --unset X ",
  "env --split-string x ",
];

const ENV_PREFIX_CONSUMERS = [
  ["commandContainsGhPrReady", (p) => commandContainsGhPrReady(`${p}gh pr ready 1`)],
  ["commandContainsGhPrMerge", (p) => commandContainsGhPrMerge(`${p}gh pr merge 1`)],
  ["commandContainsGhPrCreate", (p) => commandContainsGhPrCreate(`${p}gh pr create --fill`)],
  ["commandContainsRawExternalWrite (gh issue)", (p) => commandContainsRawExternalWrite(`${p}gh issue comment 1 --body x`)],
  ["commandContainsGitStash", (p) => commandContainsGitStash(`${p}git stash`)],
  ["extractGhApiEndpointSegments", (p) => extractGhApiEndpointSegments(`${p}gh api repos/o/r/pulls`)[0]?.endpoint === "repos/o/r/pulls"],
  ["commandContainsInlineInterpreter (node)", (p) => commandContainsInlineInterpreter(`${p}node -e 'x'`)],
  ["commandContainsInlineInterpreter (python)", (p) => commandContainsInlineInterpreter(`${p}python3 -c 'x'`)],
];

test("every SHELL_EXEC_PREFIX consumer matches behind each env prefix form (#2550)", () => {
  for (const prefix of ENV_PREFIX_FORMS) {
    for (const [name, matches] of ENV_PREFIX_CONSUMERS) {
      assert.equal(matches(prefix), true, `${name} behind ${JSON.stringify(prefix)}`);
    }
  }
});

test("the four guarded matchers return true for env -C /w <command> (#2550)", () => {
  assert.equal(commandContainsInlineInterpreter("env -C /w node -e 'x'"), true);
  assert.equal(commandContainsGitStash("env -C /w git stash"), true);
  assert.equal(commandContainsGhPrMerge("env -C /w gh pr merge 1"), true);
  assert.equal(commandContainsGhPrReady("env -C /w gh pr ready 1"), true);
});

test("env prefix forms add no false positives (#2550)", () => {
  assert.equal(commandContainsInlineInterpreter("env -C /w node script.mjs"), false);
  const quoted = 'echo "env -C /w gh pr merge 1"';
  const quotedAttached = 'echo "env -C/w gh pr merge 1"';
  for (const cmd of [quoted, quotedAttached, "env -u FOO", "env -uFOO"]) {
    assert.equal(commandContainsGhPrMerge(cmd), false, cmd);
    assert.equal(commandContainsGhPrReady(cmd), false, cmd);
    assert.equal(commandContainsGhPrCreate(cmd), false, cmd);
    assert.equal(commandContainsGitStash(cmd), false, cmd);
    assert.equal(commandContainsInlineInterpreter(cmd), false, cmd);
    assert.equal(commandContainsRawExternalWrite(cmd), false, cmd);
    assert.deepEqual(extractGhApiEndpointSegments(cmd), [], cmd);
  }
});

test("decideBashGate denies the env -C forms (#2550)", () => {
  const ctx = { repoSlug: TARGET_REPO_SLUG, inManagedContext: true, managedRepoSlug: TARGET_REPO_SLUG };
  for (const [extra, reason] of [
    [{ command: "env -C /w gh pr merge 1", humanMergeOnly: true, gatePassed: true }, /^STOP-HUMAN-MERGE-001:/],
    [{ command: "env -C /w git stash" }, /^git stash blocked:/],
    [{ command: "env -C /w node -e 'x'" }, /^OPS-NO-INLINE-INTERPRETER:/],
  ]) {
    const result = decideBashGate({ ...ctx, ...extra });
    assert.equal(result.decision, "deny", extra.command);
    assert.match(result.reason, reason, extra.command);
  }
});

test("commandContainsRawPrBodyEdit detects gh pr edit body writes (--body, --body-file, -b, -F)", () => {
  for (const cmd of [
    "gh pr edit 5 --body-file pr.md",
    "gh pr edit 5 --body 'text'",
    "gh pr edit 5 --body='text'",
    "gh pr edit 5 --repo o/n -b 'text'",
    "gh pr edit 5 -F pr.md",
    "echo ok && gh pr edit 5 --body-file -",
  ]) {
    assert.equal(commandContainsRawPrBodyEdit(cmd), true, cmd);
  }
});

test("commandContainsRawPrBodyEdit passes non-body edits, other verbs and flag-looking words in quotes", () => {
  for (const cmd of [
    "gh pr edit 5 --add-assignee me",
    "gh pr edit 5 --title 'fix -b handling'",
    "gh pr edit 5 --base main",
    "gh pr view 5 --json body",
    "gh pr edit --help",
    "node scripts/github/edit-pr.mjs --repo o/n --pr 5 --body-file pr.md",
    "dev-loops-run cli/index.mjs pr edit --repo o/n --pr 5 --body-file pr.md",
  ]) {
    assert.equal(commandContainsRawPrBodyEdit(cmd), false, cmd);
  }
});

test("commandContainsRawPrBodyApiWrite detects a gh api write of a body field to pulls/<n>", () => {
  for (const cmd of [
    "gh api -X PATCH repos/mfittko/dev-loops/pulls/5 -f body='text'",
    "gh api --method PATCH repos/mfittko/dev-loops/pulls/5 -F body=@pr.md",
    "gh api -X PATCH repos/mfittko/dev-loops/pulls/5 --raw-field body=text",
    "gh api -X PATCH repos/mfittko/dev-loops/pulls/5 --field body=@pr.md",
    "gh api -X PATCH https://api.github.com/repos/mfittko/dev-loops/pulls/5 -f 'body=text'",
    "gh api -X PATCH pulls/5 -f body=text",
    'bash -c "gh api -X PATCH repos/mfittko/dev-loops/pulls/5 -f body=x"',
    'eval "gh api repos/mfittko/dev-loops/pulls/5 -f body=x"',
    "echo 5 | xargs -I{} gh api -X PATCH repos/mfittko/dev-loops/pulls/{} -f body=x",
  ]) {
    assert.equal(commandContainsRawPrBodyApiWrite(cmd, MANAGED_SLUG), true, cmd);
  }
});

test("commandContainsRawPrBodyApiWrite passes reads, non-body fields, sub-paths and another repo", () => {
  for (const cmd of [
    "gh api repos/mfittko/dev-loops/pulls/5",
    "gh api -X PATCH repos/mfittko/dev-loops/pulls/5 -f title=new",
    "gh api -X POST repos/mfittko/dev-loops/pulls/5/comments -f body=text",
    "gh api -X PATCH repos/other/repo/pulls/5 -f body=text",
    "gh api -X POST repos/mfittko/dev-loops/issues/5/comments -f body=text",
  ]) {
    assert.equal(commandContainsRawPrBodyApiWrite(cmd, MANAGED_SLUG), false, cmd);
  }
});

test("commandContainsRawPrBodyEdit denies global-flag and wrapped literal forms", () => {
  for (const cmd of [
    "gh -R o/n pr edit 5 --body-file pr.md",
    "gh --repo o/n pr edit 5 --body 'x'",
    "gh --repo=o/n pr edit 5 -b x",
    "gh -Ro/n pr edit 5 -F pr.md",
    `bash -c "gh pr edit 5 --body-file pr.md"`,
    `eval "gh pr edit 5 --body x"`,
    "echo 5 | xargs -I{} gh pr edit {} --body-file pr.md",
  ]) {
    assert.equal(commandContainsRawPrBodyEdit(cmd), true, cmd);
  }
});

test("commandContainsRawPrBodyEdit keeps passing title, assignee and read forms", () => {
  for (const cmd of [
    `gh pr edit 5 --title "fix --body flag"`,
    "gh -R o/n pr edit 5 --add-assignee me",
    "gh issue edit 5 --add-label bug",
    "gh issue edit 5 --body-file i.md",
    "gh issue edit 5 --title 'a -b b'",
    "gh -R o/n pr view 5",
    `bash -c "echo hi"`,
    "git commit -m 'gh pr edit notes'",
  ]) {
    assert.equal(commandContainsRawPrBodyEdit(cmd), false, cmd);
  }
});

test("commandContainsRawPrBodyApiWrite denies issues/<n>, --input, placeholder, query and graphql forms", () => {
  for (const cmd of [
    "gh api -X PATCH repos/mfittko/dev-loops/issues/5 -f body=text",
    "gh api repos/mfittko/dev-loops/pulls/5 -f body=text",
    "gh api repos/mfittko/dev-loops/issues/5 -F body=@i.md",
    "gh api repos/mfittko/dev-loops/pulls/5 --field body=x",
    "gh api repos/mfittko/dev-loops/pulls/5 --raw-field body=x",
    "gh api --method PUT repos/mfittko/dev-loops/issues/5 -F body=@i.md",
    "gh api -X PATCH repos/mfittko/dev-loops/pulls/5 --input payload.json",
    "gh api repos/mfittko/dev-loops/issues/5 --input=payload.json",
    "gh api -X PATCH repos/{owner}/{repo}/pulls/5 -f body=x",
    "gh api -X PATCH 'repos/mfittko/dev-loops/pulls/5?x=1' -f body=x",
    "gh api -X PATCH pulls/5?x=1 -f body=x",
    "gh api -X PATCH repos/{owner}/{repo}/issues/5 --input p.json",
    `gh api graphql -f query='mutation { updatePullRequest(input:{pullRequestId:"X", body:"b"}) { clientMutationId } }'`,
  ]) {
    assert.equal(commandContainsRawPrBodyApiWrite(cmd, MANAGED_SLUG), true, cmd);
  }
});

test("commandContainsRawPrBodyApiWrite keeps passing comments, title-only and graphql reads", () => {
  for (const cmd of [
    "gh api -X POST repos/mfittko/dev-loops/pulls/5/comments -f body=text",
    "gh api -X POST repos/mfittko/dev-loops/issues/5/comments -f body=text",
    "gh api -X PATCH repos/mfittko/dev-loops/issues/5 -f title=new",
    "gh api -X GET repos/mfittko/dev-loops/pulls/5 -f body=x",
    "gh api repos/mfittko/dev-loops/issues/5",
    "gh api repos/{owner}/{repo}/pulls/5?x=1",
    "gh api graphql -f query='query { viewer { login } }'",
    "gh api -X PATCH repos/other/repo/issues/5 -f body=text",
  ]) {
    assert.equal(commandContainsRawPrBodyApiWrite(cmd, MANAGED_SLUG), false, cmd);
  }
});

test("raw PR body denies see through quoted flag tokens", () => {
  assert.equal(commandContainsRawPrBodyEdit("gh pr edit 5 '--body' 'adr-tripwire:allow x'"), true);
  assert.equal(commandContainsRawPrBodyEdit("gh pr edit 5 '--body=adr-tripwire:allow x'"), true);
  assert.equal(commandContainsRawPrBodyEdit('gh pr edit 5 "--body=x"'), true);
  assert.equal(commandContainsRawPrBodyEdit('gh pr edit 5 "-F" body.md'), true);
  assert.equal(commandContainsRawPrBodyApiWrite('gh api -X PATCH repos/o/n/pulls/5 -f "body"=x'), true);
  assert.equal(commandContainsRawPrBodyEdit("gh pr edit 5 --title 'a title'"), false);
});

test("commandContainsTimeoutWrappedSanctionedTool flags timeout in front of sanctioned dev-loops commands only", () => {
  for (const cmd of [
    "timeout 300 dev-loops-run scripts/github/merge-pr.mjs --repo o/r --pr 5",
    "timeout -k 5 60 dev-loops loop startup",
    "timeout 90s node scripts/github/wait-pr-checks.mjs --repo o/r --pr 5",
    "timeout --signal=KILL -k 5 60 dev-loops-run scripts/github/merge-pr.mjs",
    "gtimeout 1.5 dev-loops-run scripts/loop/wait-for-gate-units.mjs",
    "FOO=1 timeout 10 dev-loops-run scripts/github/probe-ci-status.mjs",
    "cd x && timeout 30 dev-loops-run scripts/github/merge-pr.mjs",
    "timeout 60 node packages/cli/index.mjs loop startup",
    "timeout 60 bun /w/cli/index.mjs loop startup",
    "/usr/bin/timeout 60 dev-loops-run x",
    "env timeout 60 dev-loops-run x",
    "timeout 60 node scripts/projects/remove-queue-item.mjs --repo o/r",
    "command timeout 60 dev-loops-run x",
    "sudo timeout 60 dev-loops-run x",
    "nice timeout 60 dev-loops-run x",
    "timeout .5 dev-loops-run x",
    "timeout 1e3 dev-loops-run x",
    "timeout 60 'dev-loops-run' x",
    'timeout 60 "dev-loops-run" x',
    "timeout 60 dev-loops-run",
    "timeout 60 node scripts/github/probe-ci-status.mjs --pr 1",
    "timeout 60 dev-loops gate probe-copilot --pr 1",
    "timeout 60 node --no-warnings scripts/github/merge-pr.mjs",
    "timeout -s kill 60 dev-loops-run x",
  ]) {
    assert.equal(commandContainsTimeoutWrappedSanctionedTool(cmd), true, cmd);
  }
  for (const cmd of [
    "dev-loops-run scripts/github/merge-pr.mjs --repo o/r --pr 5",
    "timeout 90 bun test foo.test.mjs",
    "echo timeout 300 dev-loops-run x",
    "timeout 60 node scripts/build.mjs",
    "timeout 30 node scripts/seed-db.mjs",
    "timeout 30 node ./scripts/build.mjs",
  ]) {
    assert.equal(commandContainsTimeoutWrappedSanctionedTool(cmd), false, cmd);
  }
});

test("the sleep-loop body read stays fast on a long run of substitution words", () => {
  const started = performance.now();
  assert.equal(commandContainsDetachedWaitTool(`echo ${"$(x) ".repeat(2000)}`), false);
  assert.ok(performance.now() - started < 1000, "one body read per `)` word must not rescan the segment");
});

test("commandContainsTimeoutWrappedSanctionedTool stays linear on long path-like heads (no regex blowup)", () => {
  const started = Date.now();
  assert.equal(commandContainsTimeoutWrappedSanctionedTool(`timeout 5 ${"scripts/".repeat(5000)}!`), false);
  assert.equal(commandContainsTimeoutWrappedSanctionedTool(`timeout 5 ${"a/".repeat(5000)}!`), false);
  assert.equal(commandContainsTimeoutWrappedSanctionedTool(`timeout 5 ${"scripts/github/".repeat(5000)}x.mjs`), true);
  assert.ok(Date.now() - started < 1000, "classification must not backtrack catastrophically");
});

test("review fixes (#2943): escaped redirect operator, spaced redirection heredoc, boolean node flag", () => {
  // an escaped `\>` is a literal, so the following `&` still separates the merge command
  assert.equal(commandContainsGhPrMerge("echo \\>& gh pr merge 5"), true);
  assert.equal(isMergeCapableCommand("echo \\>& gh pr merge 5"), true);
  // a real `>&` redirection is still not a separator
  assert.equal(commandContainsGhPrMerge("echo hi >&2"), false);
  // a spaced redirection operator whose target carries the heredoc
  for (const c of ["python3 -I 2> /dev/null<<EOF", "node --input-type=module 2> /dev/null<<EOF"]) {
    assert.equal(commandContainsInlineInterpreter(c), true, c);
  }
  // a script name after a boolean long flag is the script, not a flag value
  for (const c of ["node --no-warnings tool -p 1", "node --no-warnings /tmp/tool --body-file -"]) {
    assert.equal(commandContainsInlineInterpreter(c), false, c);
  }
});

test("quoted option values with spaces stay one token for node and python (#2964)", () => {
  for (const c of ["node --require '/tmp/a b.js' -e x", "python3 -W 'a b' -c x"]) {
    assert.equal(commandContainsInlineInterpreter(c), true, c);
  }
  for (const c of ["node --require '/tmp/a b.js' script.mjs -e x", "python3 -W 'a b' script.py -c x"]) {
    assert.equal(commandContainsInlineInterpreter(c), false, c);
  }
});

test("escaped quotes never open or close a quoted span (#2964)", () => {
  for (const c of ["node --title a\\' -e 'console.log(1)'", "python3 -W a\\' -c 'print(1)'", "bun --cwd a\\' -e 'console.log(1)'", "node --title \"a\\\" b\" -e x"]) {
    assert.equal(commandContainsInlineInterpreter(c), true, c);
  }
  for (const c of ["node --title 'a b' script.mjs -e x", "node --title a\\ b script.mjs -e x", "python3 -W \"a b\" script.py -c x"]) {
    assert.equal(commandContainsInlineInterpreter(c), false, c);
  }
});

test("a plain heredoc closes only on an unindented delimiter, `<<-` on tab-indented (#2967)", () => {
  for (const c of ["cat <<EOF\n EOF\n'$(node -e 1)'\nEOF", "cat <<EOF\n\tEOF\n$(node -e 1)\nEOF", "cat <<'EOF'\n EOF\nEOF\n$(node -e 1)", "cat <<-EOF\n  EOF\n$(node -e 1)\nEOF"]) {
    assert.equal(commandContainsInlineInterpreter(c), true, c);
  }
  for (const c of ["cat <<-EOF\n\ttext\n\tEOF\necho ok", "cat <<EOF\n$(echo hi)\nEOF\necho ok", "cat <<'EOF'\n $(node -e 1)\nEOF"]) {
    assert.equal(commandContainsInlineInterpreter(c), false, c);
  }
});

const words = (command, s = 0) => tokenizeShellCommand(command).segments[s].words.map((w) => w.value);

test("tokenizeShellCommand: quoting forms (#2442)", () => {
  const t = (c) => tokenizeShellCommand(c);
  assert.deepEqual(words("echo 'a b' \"c d\""), ["echo", "a b", "c d"]);
  assert.equal(t("echo 'a b'").segments[0].words[1].single, true);
  assert.deepEqual(words('echo "a \\" $(echo "x y") b"'), ["echo", 'a " $(echo "x y") b']);
  assert.equal(t('echo "a"').segments[0].words[1].double, true);
  assert.deepEqual(words("echo $'a\\'b'"), ["echo", "a'b"]);
  assert.equal(t("echo $'a'").segments[0].words[1].ansi, true);
  assert.deepEqual(words("echo it\\'s"), ["echo", "it's"]);
  assert.deepEqual(words("echo x\\ y"), ["echo", "x y"]);
  assert.deepEqual(words('echo a$"b"'), ["echo", "ab"]);
  assert.deepEqual(words("echo a # don't\necho b", 0), ["echo", "a"]);
  assert.equal(t("echo a # don't\necho b").incomplete, false);
  assert.equal(t("echo a # don't\necho b").segments.length, 2);
});

test("tokenizeShellCommand: segment separators and redirects (#2442)", () => {
  const t = (c) => tokenizeShellCommand(c).segments.length;
  assert.equal(t("a; b && c || d | e |& f & g\nh"), 8);
  assert.equal(t("a 'x; y && z' b"), 1);
  assert.equal(t("cat >| f"), 1);
  assert.equal(t("a 2>&1 | b &> f"), 2);
});

test("tokenizeShellCommand: here-strings and heredocs (#2442)", () => {
  const ops = (c) => tokenizeShellCommand(c).segments[0].words.map((w) => w.op ?? w.value);
  assert.deepEqual(ops('bash <<< "a b"\'c\''), ["bash", "<<<", "a bc"]);
  assert.deepEqual(ops("bash<<<'x'"), ["bash", "<<<", "x"]);
  const heredoc = (c, i = 0) => tokenizeShellCommand(c).segments[0].heredocs[i];
  assert.deepEqual([heredoc("cat <<'EOF'\nb\nEOF").delimiter, heredoc("cat <<'EOF'\nb\nEOF").quoted, heredoc("cat <<'EOF'\nb\nEOF").body], ["EOF", true, "b"]);
  assert.equal(heredoc('cat <<"EOF"\nb\nEOF').quoted, true);
  assert.equal(heredoc("cat <<\\EOF\nb\nEOF").quoted, true);
  assert.equal(heredoc("cat <<EOF\nb\nEOF").quoted, false);
  assert.equal(heredoc("cat <<-EOF\n\tb\n\tEOF").stripTabs, true);
  assert.equal(heredoc("cat <<-EOF\n\tb\n\tEOF").body, "\tb");
  const two = tokenizeShellCommand("cat <<A <<B\n1\nA\n2\nB");
  assert.deepEqual(two.segments[0].heredocs.map((h) => [h.delimiter, h.body]), [["A", "1"], ["B", "2"]]);
  assert.equal(two.incomplete, false);
  const segs = tokenizeShellCommand("true; cat <<EOF\nb\nEOF\ntrue").segments;
  assert.equal(segs[1].heredocs[0].segment, 1);
  assert.equal(segs[0].heredocs.length, 0);
  const sub =tokenizeShellCommand("git commit -m \"$(cat <<'EOF'\nmsg\nEOF\n)\"");
  assert.equal(sub.incomplete, false);
  assert.equal(sub.segments.length, 1);
  assert.equal(sub.segments[0].words[3].subs[0].segments[0].heredocs[0].body, "msg");
  const herestr = tokenizeShellCommand("bash <<< \"$(cat <<'EOF'\nx\nEOF\n)\"");
  assert.equal(herestr.segments[0].words[2].subs[0].segments[0].heredocs[0].delimiter, "EOF");
  const piped = tokenizeShellCommand("cat <<'EOF' | bash\nx\nEOF");
  assert.deepEqual(piped.segments.map((s) => s.words[0].value), ["cat", "bash"]);
  assert.equal(piped.segments[0].heredocs[0].body, "x");
  const clobberCommand = "cat >| out.txt <<'EOF'\nx\nEOF";
  assert.equal(tokenizeShellCommand(clobberCommand).segments.length, 1);
});

test("tokenizeShellCommand: malformed input is incomplete and the classifier denies it (#2442)", () => {
  for (const c of ["node -e 'x", 'echo "$(gh pr view 5', "cat > tmp/x <<'EOF'\nnode -e y", "cat <<", "echo $(echo `x"]) {
    assert.equal(tokenizeShellCommand(c).incomplete, true, c);
  }
  for (const c of ["node -e 'x", 'echo "$(gh pr view 5', "cat > tmp/x <<'EOF'\nnode -e y"]) {
    assert.equal(commandContainsInlineInterpreter(c), true, c);
  }
  // an unterminated quote leaves the rest of the command unquoted for the poll-loop classifiers
  assert.equal(commandContainsDetachedWaitTool("echo 'x; while true; do gh pr view 5; sleep 5; done"), true);
  assert.equal(commandContainsDetachedWaitTool("echo 'x' ; while true; do gh pr view 5; sleep 5; done"), true);
  // a terminated quote span after the earliest unclosed opener stays raw executable text
  assert.equal(commandContainsDetachedWaitTool("echo $(echo 'while true; do gh pr view 5; sleep 5; done'"), true);
  assert.equal(commandContainsDetachedWaitTool("cat <<EOF 'while true; do gh pr view 5; sleep 5; done'\nx"), true);
  // a single-quoted loop is text to the tokenizer, even when a later eval, sh -c, script or sed expression re-runs it (ADR 0244 accepts that gap)
  for (const c of ["echo 'while [ \"`gh pr view 5`\" != MERGED ]; do sleep 5; done'; eval \"$_\"", "echo 'while [ \"$(gh pr view 5)\" != MERGED ]; do sleep 5; done' > l.sh; bash l.sh", "perl -e 'system q(while [ \"$(gh pr view 5)\" != MERGED ]; do sleep 5; done)'", "sed -n 's/`gh pr view 5`/while sleep 5/e' f", "echo 'while [ \"$(gh pr view 5)\" != MERGED ]; do sleep 5; done'"]) assert.equal(commandContainsDetachedWaitTool(c), false, c);
  assert.equal(commandContainsDetachedWaitTool("gh issue create --body 'while true; do sleep 5; gh pr view 5; done'"), false);
  // a quote pair after an unclosed opener keeps the permissive callers (-X GET, foreign --repo) from allowing
  assert.equal(commandContainsRawPrBodyApiWrite(`gh api repos/mfittko/dev-loops/pulls/5 -f body=x -f "title=$(echo ' -X GET ' ; true)"`, "mfittko/dev-loops"), true);
  assert.equal(commandContainsRawPrBodyEdit(`gh pr edit 5 --body x --title "$(echo ' --repo other/x ' ; true)"`, "mfittko/dev-loops"), true);
  // the same pairing after an unterminated plain quote
  assert.equal(commandContainsRawPrBodyEdit(`gh pr edit 5 --body x --title "a ' --repo other/x ' b ; c"`, "mfittko/dev-loops"), true);
  assert.equal(commandContainsRawPrBodyApiWrite(`gh api repos/mfittko/dev-loops/pulls/5 -f body=x -f "a ' -X GET ' b ; c"`, "mfittko/dev-loops"), true);
});

test("tokenizeShellCommand: CRLF heredoc, real comments and nesting cap (#2442)", () => {
  assert.equal(tokenizeShellCommand("cat <<'EOF'\r\nx\r\nEOF\r\n").incomplete, false);
  assert.equal(tokenizeShellCommand("cat <<'EOF'\r\nx\r\n").incomplete, true);
  const cmdText = "echo a # it's\ngh pr edit 5 --body \"Closes #12\"";
  const parsed = tokenizeShellCommand(cmdText);
  assert.deepEqual(parsed.comments, ["# it's"]);
  assert.equal(commandContainsDetachedWaitTool('git commit -m "docs: never poll (#12): while true; do gh pr view; sleep 5; done"'), false);
  const nested = "node -e 'evil'\n: \"" + "$(".repeat(5000);
  assert.equal(tokenizeShellCommand(nested).incomplete, true);
  assert.equal(commandContainsInlineInterpreter(nested), true);
});

test("stripQuotedLiterals is built on tokenizeShellCommand and the regex pairing is gone (#2442)", () => {
  const source = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../src/loop/bash-command-classify.mjs"), "utf8");
  assert.equal(source.includes("/(['\"])((?:(?!\\1).)*)\\1/gs"), false);
  assert.equal(source.includes("neutralizeQuoteNoise"), false);
  assert.match(source, /function stripQuotedLiterals\(command[^)]*\) \{\s*const tok = tokenizeShellCommand\(command\)/);
});

test("stripQuotedLiterals callers keep their decisions on tokenizer-backed quoting (#2442)", () => {
  // a quoted literal is data; an apostrophe inside a double-quoted word or comment does not pair across it
  assert.equal(commandContainsDetachedWaitTool('gh issue create --body "while true; do gh pr view 5; sleep 5; done"'), false);
  assert.equal(commandContainsDetachedWaitTool("# don't\nwhile true; do gh pr view 5; sleep 5; done # it's"), true);
  assert.equal(commandContainsDetachedWaitTool('while [ "$(gh pr view 5)" != MERGED ]; do sleep 5; done'), true);
  assert.equal(commandContainsDetachedWaitTool("bash -c 'while true; do gh pr view 5; sleep 5; done'"), true);
  assert.equal(commandContainsDetachedWaitTool("echo \"it's\"; while [ ! -f tmp/done ]; do sleep 2; done"), true);
  assert.equal(commandContainsDetachedWaitTool("echo 'while [ ! -f tmp/done ]; do sleep 2; done'"), false);
});

test("the wait predicate trusts the tokenizer near former quote-pairing hazards (#2442 slice 2)", () => {
  const LOOP = "while true; do gh pr view 5; sleep 5; done";
  // the same hazard text around a real loop stays denied
  for (const c of [`# it's\n${LOOP}`, `echo it\\'s; ${LOOP}`, `echo "a \\" b"; ${LOOP}`, `cat <<'EOF'\nit's\nEOF\n${LOOP}`]) assert.equal(commandContainsDetachedWaitTool(c), true, c);
});

test("an unmatched quote inside an unquoted backtick span still leaves the real loop denied (#2442)", () => {
  assert.equal(commandContainsDetachedWaitTool("while :; do `true '`; 'sleep' 5; gh pr view 5; done"), true);
  // an escaped backtick before the span must not shift the span pairing
  assert.equal(commandContainsDetachedWaitTool("echo \\` ; while :; do `true '`; 'sleep' 5; gh pr view 5; done"), true);
  // a quoted loop beside a quote-free backtick span is data
  assert.equal(commandContainsDetachedWaitTool("echo 'while :; do gh pr view 5; sleep 5; done' `b`"), false);
  assert.equal(commandContainsDetachedWaitTool("while :; do `true`; sleep 5; gh pr view 5; done"), true);
});

test("review fixes: hazard text keeps the body flag visible, nested quotes are a hazard, heredoc queue is per sequence, ANSI-C delimiters decode", () => {
  // accepted: the frozen classifier denies both; retained quotes must not defeat the --body lookahead
  assert.equal(commandContainsRawPrBodyEdit('gh pr edit 5 --body"" x # it\'s', "mfittko/dev-loops"), true);
  assert.equal(commandContainsRawPrBodyEdit('gh pr edit 5 --body x --title "$(echo "x") --repo other/x "', "mfittko/dev-loops"), true);
  // rejected form: a plain quoted title without --body stays allowed
  assert.equal(commandContainsRawPrBodyEdit("gh pr edit 5 --title 'a'", "mfittko/dev-loops"), false);
  // a newline inside a substitution does not consume the parent's heredoc
  assert.equal(commandContainsInlineInterpreter(": <<EOF $(printf x\n)\nbody\nEOF"), false);
  assert.equal(commandContainsInlineInterpreter(": <<EOF $(cat <<EOF2)\nbody\nEOF"), true);
  // ANSI-C delimiter decoding
  assert.equal(commandContainsInlineInterpreter(": <<$'\\x45OF'\nbody\nEOF"), false);
  assert.equal(commandContainsInlineInterpreter(": <<$'EO\\x46'\nbody\nEOF"), false);
});

const PROBE = "scripts/loop/probe-copilot-review.mjs";

test("slice 2: the wait predicate ignores operators and names in data, and still denies real waits (#2442)", () => {
  for (const c of [
    "cat > tmp/f <<'EOF'\nnode scripts/loop/detect-copilot-loop-state.mjs & more\nEOF",
    'echo "detect-copilot-loop-state.mjs & more"',
  ]) assert.equal(commandContainsDetachedWaitTool(c), false, c);
  for (const c of [
    `node ${PROBE} --pr 5 --timeout-ms 1000 &`,
    `node "${PROBE}" &`,
    `bash <<'EOF'\nnode ${PROBE} &\nEOF`,
    `bash <<< 'node ${PROBE} &'`,
    `bash -c -e 'node ${PROBE} &'`,
    "# don't\nwhile [ \"$(gh pr view 5)\" != MERGED ]; do sleep 5; done # it's",
    `cat > tmp/r.sh <<'EOF'\nnode ${PROBE} &\nEOF\nbash tmp/r.sh`,
    "while :; do `true '`; 'sleep' 5; gh pr view 5; done", // a quoted whole-word keyword still runs
  ]) assert.equal(commandContainsDetachedWaitTool(c), true, c);
});

test("slice 2: a sleep loop in an executed heredoc (written script run later, grouped pipe to sh, unquoted substitution, process substitution) is denied, a data heredoc is allowed, and the nohup and inline-interpreter rows still deny (#2442)", () => {
  const LOOP = "while true; do gh pr view 5; sleep 5; done";
  for (const c of [
    `cat > tmp/l.sh <<'EOF'\n${LOOP}\nEOF\nnohup /abs/tmp/l.sh`,
    `echo "$(cat <<'EOF'\n${LOOP}\nEOF)rest"`,
    `{\ncat <<'EOF'\n${LOOP}\nEOF\n} | sh`,
    `cat > tmp/x <<EOF\n$(${LOOP})\nEOF`,
    `tee >(sh) <<'EOF'\n${LOOP}\nEOF`,
    `cat > tmp/l.sh <<'EOF'\n${LOOP}\nEOF\nbash tmp/l.sh`,
    // `>|` and `>&` are write operators; the written file run by path stays denied
    `cat >| x.sh <<'EOF'\n${LOOP}\nEOF\n./x.sh`,
    `cat >|x.sh <<'EOF'\n${LOOP}\nEOF\n./x.sh`,
    `cat >&x.sh <<'EOF'\n${LOOP}\nEOF\n./x.sh`,
    `cat >| /tmp/x.sh <<'EOF'\n${LOOP}\nEOF\n/tmp/x.sh`,
  ]) assert.equal(commandContainsDetachedWaitTool(c), true, c);
  // `>&2` duplicates a descriptor and writes no file, so the heredoc stays data
  assert.equal(commandContainsDetachedWaitTool(`cat >&2 <<'EOF'\n${LOOP}\nEOF\n./x.sh`), false);
  for (const c of ["while ! gh pr view 5; do sleep 5; done", "while [ ! -f tmp/done ]; do sleep 2; done"]) assert.equal(commandContainsDetachedWaitTool(`cat > f.md <<'EOF'\n${c}\nEOF`), false, c);
  for (const c of INLINE_DENY_ROWS) assert.equal(commandContainsInlineInterpreter(c), true, c);
});

test("slice 2: the sanctioned single-segment shapes stay visible when an executor hides inside them, and executor arguments are payloads (#2442)", () => {
  assert.equal(commandContainsInlineInterpreter("git commit -m \"$(cat <<'EOF'\nnode -e 'x'\nEOF\n)\""), false);
  assert.equal(commandContainsInlineInterpreter("gh pr create --body \"$(cat <<'EOF'\nnode -e 'x'\nEOF\n)\""), true); // gh is no text host: the heredoc body stays visible
});

test("slice 2: quoted literals and cat/tee heredoc bodies that name an interpreter are data; payloads stay visible (#2442)", () => {
  for (const c of [
    "cat > tmp/f <<'EOF'\nnode -e 'x'\nEOF",
    "cat > tmp/f <<'EOF'\npython3 -c x\nEOF",
    "cat > tmp/f <<'EOF'\ndetect-copilot-loop-state.mjs &\nEOF",
    "tee tmp/f <<EOF\nnode -e x\nEOF",
    "git commit -m \"$(cat <<'EOF'\nuse node -e and sed -i here\nEOF\n)\"",
    'node scripts/loop/x.mjs --notes "11 were python3 or node -e; python3 -c denied"',
    'node scripts/loop/x.mjs --notes "a | node -e b"',
    "node scripts/loop/x.mjs --notes 'perl -0pi -e & ruby -e'",
    "node scripts/loop/x.mjs --notes 'tee src/a.mjs <<EOF'",
    'grep -n "sed -i" README.md',
  ]) assert.equal(commandContainsInlineInterpreter(c), false, c);
  for (const c of [
    `bash <<< "a b"'; node -e y'`,
    `bash -c "a b"'; node -e y'`,
    `bash -c -e 'x; node -e y'`,
    `bash -c $'x; node -e y'`,
    `eval $'x; node -e y'`,
    `bash<<<'x; node -e y'`,
    `bash <<<$'x; node -e y'`,
    "# don't\nnode -e 'console.log(1)'",
    "git commit -F - <<'MSG'\ndon't\nMSG\nnode -e 'x'",
    "cat <<'EOF' | sh\nnode -e 'x'\nEOF",
    "bash <<'EOF'\nnode -e 'x'\nEOF",
    "node - <<'EOF'\nx\nEOF",
    "python3 - <<'EOF'\nx\nEOF",
    "cat > tmp/r.sh <<'EOF'\nnode -e 'x'\nEOF\nbash tmp/r.sh",
    "cat > tmp/x <<EOF\n$(node -e 'x')\nEOF",
    "bash <<< \"$(cat <<'EOF'\nnode -e 'x'\nEOF\n)\"",
  ]) assert.equal(commandContainsInlineInterpreter(c), true, c);
});

test("slice 2: a heredoc closed by EOF) outside a substitution is incomplete (#2442)", () => {
  assert.equal(tokenizeShellCommand("cat <<'EOF'\nbody\nEOF)").incomplete, true);
});

test("tokenizeShellCommand: $((expr)) is arithmetic and DELIM) closes a heredoc inside $(...) (#2442)", () => {
  for (const c of ["echo $((1<<2))", "x=$((a<<b)); echo $x"]) assert.equal(commandContainsInlineInterpreter(c), false, c);
  assert.equal(tokenizeShellCommand(": $((1<<2))").incomplete, false);
  assert.equal(tokenizeShellCommand(": $(( $(date) << 2 ))").incomplete, true); // arithmetic holding a substitution falls back to the `$(` reader: fail closed
  for (const c of [": $((true);(gh pr merge 5))", ": $((true) | (cmd))", ": $((p);(q))", ": $((true)\n(gh pr merge 5))", ": $((p)&(q))", ": $((p) > >(q))", ": $((r) | (s))"]) {
    const parsed = tokenizeShellCommand(c);
    // read as a substitution (visible), not opaque arithmetic
    assert.equal(parsed.segments[0].words[1].subs.length, 1, c);
  }
  assert.equal(commandContainsInlineInterpreter(": $((1<<2))\nnode - <<EOF\nconsole.log(1)\nEOF"), true);
  assert.equal(commandContainsInlineInterpreter(": $((`node -e 1`<<2))"), true); // the backtick alternative of the readArith guard
  assert.equal(tokenizeShellCommand(': $(("1"<<2))').incomplete, true); // the quote alternative
  assert.equal(tokenizeShellCommand(": $((1<<2").incomplete, true);
  assert.equal(tokenizeShellCommand(": $(( (1<<2) ))").incomplete, false);
  for (const c of ["EOF)rest", "EOF) && node -e 1"]) assert.equal(tokenizeShellCommand(`X=$(cat <<'EOF'\nbody\n${c}`).incomplete, true, c);
  const tabbed = "X=$(cat <<-'EOF'\n\tbody\n\tEOF)";
  assert.equal(tokenizeShellCommand(tabbed).incomplete, false);
  const subs = tokenizeShellCommand(tabbed).segments[0].words[0].subs;
  assert.equal(subs[0].segments[0].heredocs[0].body, "\tbody", "<<- body kept");
  assert.ok(!subs[0].segments.some((s) => s.words.some((w) => w.value === "F")), "no stray word F");
  const closed = "echo \"$(cat <<'EOF'\nbody\nEOF)\"";
  assert.equal(tokenizeShellCommand(closed).incomplete, false);
  assert.equal(tokenizeShellCommand("cat <<'EOF'\nbody\nEOF)").incomplete, true); // outside a substitution `EOF)` is no delimiter
  assert.equal(commandContainsInlineInterpreter("gh pr comment 1 --body \"$(cat <<'EOF'\nuse `node -e 1` here\nEOF)\""), true); // gh is no text host
});

test("round 3: a shell reached through env/command/exec or `<(`, a joined heredoc line and text consumers (#2442)", () => {
  // thread 1: process substitution into a shell keeps quoted words visible
  assert.equal(commandContainsDetachedWaitTool(`bash <(printf '%s\\n' 'node ${PROBE} --pr 5 &')`), true);
  // thread 2: the receiving shell is found behind env/command/exec
  assert.equal(commandContainsInlineInterpreter("{\necho 'true; node -e y'\n} | env sh"), true);
  assert.equal(commandContainsDetachedWaitTool(`echo 'node ${PROBE} --pr 5 &' | env bash`), true);
  assert.equal(commandContainsDetachedWaitTool(`echo 'node ${PROBE} --pr 5 &' | grep x`), true); // multi-segment keeps origin/main's split
  // thread 3: backslash-newline joins before the unquoted-heredoc check
  assert.equal(commandContainsInlineInterpreter("cat <<EOF\n$\\\n(true; node -e x)\nEOF"), true);
  assert.equal(commandContainsInlineInterpreter("cat <<'EOF'\n$\\\n(true; node -e x)\nEOF"), false);
  // thread 5: a here-string or `-c` counts as payload only for a consumer that executes text
  for (const c of ["cat <<< 'node -e x'", "head -c 100 'node -e x'", "env head -c 100 'node -e x'", 'echo "${HOME}"']) assert.equal(commandContainsInlineInterpreter(c), false, c);
  for (const c of ["bash <<< 'node -e x'", "env bash <<< 'node -e x'", "exec sh -c 'node -e x'"]) assert.equal(commandContainsInlineInterpreter(c), true, c);
});

test("commandContainsInlineInterpreter shifts a wrapper flag value that is named like a launcher", () => {
  for (const c of ["sudo -u node node -e 'x'", "sudo -u node python3 -c 'x'", "sudo -u bun node -e 'x'", "sudo -u dev-loops node -e 'x'", "sudo -u dev-loops-run python3 -c x"]) assert.equal(commandContainsInlineInterpreter(c), true, c);
});

// OPS-EDITOR-TOOL-WRITES (issue 2683): shellWriteTargets, one case per command form of the rows 1 to 18 table.
const w = (path, op = "write", unresolvable = false, sources) => ({ path, op, unresolvable, ...(sources && { sources }) });
const SHELL_WRITE_CASES = [
  // row 1
  ["sed -i '' 's/a/b/' src/a.mjs", [w("src/a.mjs")]],
  ["sed -i.bak 's/a/b/' src/a.mjs", [w("src/a.mjs")]],
  ["sed --in-place 's/a/b/' src/a.mjs", [w("src/a.mjs")]],
  ["sed -i -e 's/a/b/' src/a.mjs", [w("src/a.mjs")]],
  ["sed -i -e's/a/b/' src/a.mjs", [w("src/a.mjs")]],
  ["sed -i -es/a/b/ src/a.mjs", [w("src/a.mjs")]],
  ["sed -isafe 's/a/b/' src/a.mjs", [w("src/a.mjs")]],
  ["sed -E -i 's/a/b/' src/a.mjs", [w("src/a.mjs")]],
  ["sed -n '1,5p' src/a.mjs", []],
  ["setsid sed -i 's/a/b/' src/a.mjs", [w("src/a.mjs")]],
  ["gtimeout 5 sed -i 's/a/b/' src/a.mjs", [w("src/a.mjs")]],
  ["busybox sed -i 's/a/b/' src/a.mjs", [w("src/a.mjs")]],
  ["ionice -c3 sed -i 's/a/b/' src/a.mjs", [w("src/a.mjs")]],
  ["setsid sed -n '1,5p' src/a.mjs", []],
  ["gtimeout 5 grep -n 'sed -i' src/a.mjs", []],
  ["sed -i 's/a/b/' tmp/x.md", [w("tmp/x.md")]],
  ["sed -isafe 's/a/b/' tmp/x.md", [w("tmp/x.md")]],
  ["sed -E -i 's/a/b/' tmp/x.md", [w("tmp/x.md")]],
  ["sed -i '' 's/a/b/' .devloops", [w(".devloops")]],
  // row 2
  ["perl -pi -e 's/a/b/' src/a.mjs", [w("src/a.mjs")]],
  ["perl -0pi -e 's/a/b/' src/a.mjs", [w("src/a.mjs")]],
  ["perl -pi -e's/a/b/' src/a.mjs", [w("src/a.mjs")]],
  ["perl -0pi -e's/a/b/' src/a.mjs", [w("src/a.mjs")]],
  ["perl -pi -E's/a/b/' src/a.mjs", [w("src/a.mjs")]],
  ["perl -0pi -E's/a/b/' src/a.mjs", [w("src/a.mjs")]],
  ["perl -pi -Esay src/a.mjs", [w("src/a.mjs")]],
  // row 3
  ["printf 'x' > changes/x.md", [w("changes/x.md")]],
  ["echo x >> src/a.mjs", [w("src/a.mjs")]],
  ["cmd 2> src/a.mjs", [w("src/a.mjs")]],
  ["cmd &> src/a.mjs", [w("src/a.mjs")]],
  ["cmd >| src/a.mjs", [w("src/a.mjs")]],
  ["printf x >changes/x.md", [w("changes/x.md")]],
  // row 4
  ["cat >> src/a.mjs <<EOF\nline\nEOF", [w("src/a.mjs")]],
  ["cat > src/a.mjs <<'EOF'\nline\nEOF", [w("src/a.mjs")]],
  // row 5
  ["cmd | tee src/a.mjs", [w("src/a.mjs")]],
  ["cmd | tee -a src/a.mjs", [w("src/a.mjs")]],
  // a `tee` operand inside `>(...)` is the substitution's command, not a file
  ["bun test 2>&1 | tee >(grep -c fail) tmp/log", [w("tmp/log")]],
  ["cmd | tee >(wc -l) /dev/null", [w("/dev/null")]],
  // `>` inside `(( ))` and `[[ ]]` is a comparison, not a redirect
  ["(( i > n )) && echo y", []],
  ["[[ \"$a\" > \"$b\" ]]", []],
  ["for f in a b; do (( i > n )) && break; done", []],
  ["((i>n)) && echo y > src/a.mjs", [w("src/a.mjs")]],
  // a group opens only at command position: a `[[` argument is a plain word, and an escaped `))` closes no `((` group
  ["echo [[ > src/a.mjs ]]", [w("src/a.mjs")]],
  ["((echo hi) > src/a.mjs 2>x\\))", [w("src/a.mjs"), w("x")]],
  ["if [[ \"$a\" > \"$b\" ]]; then echo y; fi", []],
  // quoted and escaped parens in `<(...)` do not count toward its depth
  ["cat <(echo '(') > src/a.mjs", [w("src/a.mjs")]],
  ["cat <(echo \\() > src/a.mjs", [w("src/a.mjs")]],
  ["cat <(echo \"(\") > src/a.mjs", [w("src/a.mjs")]],
  ["((echo hi) > src/a.mjs)", [w("src/a.mjs")]],
  // a `((` group is arithmetic only while its parens stay balanced up to the closing `))`; otherwise bash reads nested subshells
  ["((cat) > src/a.mjs < <(echo))", [w("src/a.mjs")]],
  ["((echo hi) > src/a.mjs 2> >(cat))", [w("src/a.mjs")]],
  // a redirect glued after the `)` that closes a process substitution is still read
  ["cat <(echo hi)>src/a.mjs", [w("src/a.mjs")]],
  ["cmd | tee >(grep x)>src/a.mjs", [w("src/a.mjs")]],
  ["{ a; b; } > src/a.mjs", [w("src/a.mjs")]],
  ["( a ) >> src/a.mjs", [w("src/a.mjs")]],
  // row 6, 7, 8
  ["command cp -f x src/a.mjs", [w("src/a.mjs", "copy", false, ["x"])]],
  ["command cp -f x changes/x.md", [w("changes/x.md", "copy", false, ["x"])]],
  ["command mv -f src/a.mjs changes/x.md", [w("src/a.mjs", "remove"), w("changes/x.md", "copy", false, ["src/a.mjs"])]],
  ["cp x src/", [w("src/", "copy", false, ["x"])]],
  ["cp a b src/", [w("src/", "copy", false, ["a", "b"])]],
  ["cp -t dir src", []],
  ["cp --target-directory=dir src", []],
  ["command rm -f src/a.mjs", [w("src/a.mjs", "remove")]],
  ["rm bun.lock && bun install", [w("bun.lock", "remove")]],
  // row 9: the target joins the last literal cd
  ["cd /x/wt && sed -i 's/a/b/' src/a.mjs", [w("/x/wt/src/a.mjs")]],
  ["cd sub && cd deeper && echo x > a.md", [w("sub/deeper/a.md")]],
  ["cd sub && echo x > /abs/a.md", [w("/abs/a.md")]],
  // row 10: unresolvable targets
  ["sed -i 's/a/b/' \"$f\"", [w("$f", "write", true)]],
  ["echo x > $out", [w("$out", "write", true)]],
  ["cd \"$W\" && echo x > a.md", [w("a.md", "write", true)]],
  ["cd a && cd \"$W\" && echo x > b", [w("b", "write", true)]],
  ["echo x > docs/*.md", [w("docs/*.md", "write", true)]],
  // row 11: payload words
  ["bash -c \"sed -i 's/a/b/' src/a.mjs\"", [w("src/a.mjs")]],
  ["eval \"echo x > src/a.mjs\"", [w("src/a.mjs")]],
  // row 12: targets the hook classifies as outside every repository or ignored
  ["sed -i 's/a/b/' tmp/x.md", [w("tmp/x.md")]],
  ["sed -isafe 's/a/b/' tmp/x.md", [w("tmp/x.md")]],
  ["sed -E -i 's/a/b/' tmp/x.md", [w("tmp/x.md")]],
  ["printf x > tmp/x.md", [w("tmp/x.md")]],
  ["cmd > /dev/null 2>&1", [w("/dev/null")]],
  ["cmd 2>&1", []],
  ["cp /dev/null /dev/null", [w("/dev/null", "copy", false, ["/dev/null"])]],
  ["sed -n '1,5p' src/a.mjs", []],
  // row 13
  ["dev-loops-run --repo-root /x/wt scripts/loop/x.mjs --a b > tmp/out.json", [w("tmp/out.json")]],
  // row 14
  ["grep -n \"sed -i\" src/a.mjs", []],
  ["rg 'perl -pi' skills", []],
  ["git commit -m \"drop sed -i > x\"", []],
  ["echo \"> x\"", []],
  // row 15
  ["cat > tmp/x.md <<'EOF'\nsed -i s/a/b/ src/a.mjs\necho x > src/a.mjs\nEOF", [w("tmp/x.md")]],
  // row 16
  ["git apply p.patch", []],
  ["node scripts/claude/generate-claude-assets.mjs", []],
  ["cd \"$W\" && dev-loops-run scripts/loop/x.mjs --construct", []],
  // row 18: a script under tmp/
  ["dev-loops-run --repo-root /x/wt tmp/x.mjs", [{ ...w("tmp/x.mjs", "run"), launcher: true }]],
  ["cd packages && dev-loops-run tmp/x.mjs", [{ ...w("tmp/x.mjs", "run"), launcher: true }]],
  ["cd packages && dev-loops-run scripts/loop/x.mjs", []],
  ["node tmp/x.mjs", [w("tmp/x.mjs", "run")]],
  ["bun tmp/x.mjs", [w("tmp/x.mjs", "run")]],
  ["bun run tmp/x.mjs", [w("tmp/x.mjs", "run")]],
  ["cd /x/wt && node tmp/x.mjs", [w("/x/wt/tmp/x.mjs", "run")]],
  ["node --import tsx tmp/x.mjs", [w("tmp/x.mjs", "run")]],
  ["cd tmp && node x.mjs", [w("tmp/x.mjs", "run")]],
  ["node /x/wt/tmp/x.mjs", [w("/x/wt/tmp/x.mjs", "run")]],
  ["node scripts/x.mjs", []],
  // a redirect operator embedded in a word, with no space
  ["printf x>changes/x.md", [w("changes/x.md")]],
  ["echo x>src/a.mjs", [w("src/a.mjs")]],
  ["echo x>>src/a.mjs", [w("src/a.mjs")]],
  ["cat>src/a.mjs<<EOF\nline\nEOF", [w("src/a.mjs")]],
  ["{ echo x; }>src/a.mjs", [w("src/a.mjs")]],
  ["echo x&>src/a.mjs", [w("src/a.mjs")]],
  ["echo x 2>/dev/null>src/a.mjs", [w("/dev/null"), w("src/a.mjs")]],
  ["echo x 2>&1>src/a.mjs", [w("src/a.mjs")]],
  ["echo \"a>b\" 'c>d' e\\>f", []],
  // launchers: xargs, find -exec and value-taking flags
  ["git ls-files | xargs sed -i 's/a/b/'", [w("<stdin>", "write", true)]],
  ["xargs -0 perl -pi -e 's/a/b/'", [w("<stdin>", "write", true)]],
  ["xargs -I{} sed -i 's/a/b/' {}", [w("{}", "write", true)]],
  ["find src -exec sed -i 's/a/b/' {} +", [w("{}", "write", true)]],
  ["find src -execdir sed -i 's/a/b/' {} \\;", [w("{}", "write", true)]],
  ["find src -name x -exec echo {} \\;", []],
  ["timeout 5 sed -i 's/a/b/' src/a.mjs", [w("src/a.mjs")]],
  ["env -u X cp x src/a.mjs", [w("src/a.mjs", "copy", false, ["x"])]],
  ["sudo -u u cp x src/a.mjs", [w("src/a.mjs", "copy", false, ["x"])]],
  // a fully single-quoted path is literal; an unquoted or double-quoted metacharacter is not
  ["echo x > 'tmp/a[1].md'", [w("tmp/a[1].md")]],
  ["printf x > 'tmp/run-$1.md'", [w("tmp/run-$1.md")]],
  ["echo x > \"$f\"", [w("$f", "write", true)]],
  ["echo x > tmp/*.md", [w("tmp/*.md", "write", true)]],
  ["echo x > \"tmp/$x.md\"", [w("tmp/$x.md", "write", true)]],
  // a process substitution writes no file
  ["cmd 2> >(grep x)", []],
  ["cmd > >(tee f)", []],
  ["bun test 2> >(grep -v warn >&2)", []],
  // an input redirect and a subshell group
  ["tee out < in", [w("out")]],
  ["(cd a && echo x>c)", [w("c", "write", true)]],
  ["(cd a && echo x > c)", [w("c", "write", true)]],
];

test("shellWriteTargets returns each write target with its operation (issue 2683 rows 1 to 18)", () => {
  for (const [command, expected] of SHELL_WRITE_CASES) {
    assert.deepEqual(shellWriteTargets(command), expected, command);
  }
});

test("commandContainsCodeVerificationEntrypoint matches the run-bun-test wrapper line, with or without --repo-root (issue 2683 row 17)", () => {
  assert.equal(commandContainsCodeVerificationEntrypoint("dev-loops-run scripts/run-bun-test.mjs packages/core/test/a.test.mjs"), true);
  assert.equal(commandContainsCodeVerificationEntrypoint("dev-loops-run --repo-root /x/wt scripts/run-bun-test.mjs a.test.mjs"), true);
  assert.equal(commandContainsCodeVerificationEntrypoint("dev-loops-run scripts/loop/other.mjs"), false);
});

test("a dev-loops-run script word is not joined to a cd target under tmp/ (issue 3786 B10)", () => {
  assert.deepEqual(shellWriteTargets("cd /r/tmp/worktrees/x && dev-loops-run --repo-root /r/tmp/worktrees/x cli/index.mjs loop startup").filter((t) => t.op === "run"), []);
  assert.deepEqual(shellWriteTargets("cd tmp && node x.mjs").filter((t) => t.op === "run").map((t) => t.path), ["tmp/x.mjs"]);
  assert.deepEqual(shellWriteTargets("dev-loops-run tmp/x.mjs").filter((t) => t.op === "run").map((t) => [t.path, t.launcher]), [["tmp/x.mjs", true]]);
  assert.deepEqual(shellWriteTargets("dev-loops-run /r/tmp/x.mjs").filter((t) => t.op === "run").map((t) => t.path), ["/r/tmp/x.mjs"]);
});

test("commandNamesMergeScript is true for every command that names the script, data heredocs included (issue 3744)", () => {
  const body = "see scripts/github/merge-pr.mjs\nfor details";
  for (const c of [
    `cat <<'EOF'\n${body}\nEOF`,
    `tee tmp/x.md <<'EOF'\n${body}\nEOF`,
    `jq . <<'EOF'\n${body}\nEOF`,
    `git commit -m "$(cat <<'EOF'\nfix: mention scripts/github/merge-pr.mjs\nEOF\n)"`,
    "sed -n 1,20p scripts/github/merge-pr.mjs",
    "sed -i s/a/b/ scripts/github/merge-pr.mjs",
    "sed -n -i.bak p scripts/github/merge-pr.mjs",
    `cat <<'EOF' | bash\n${body}\nEOF`,
    `bash <<'EOF'\n${body}\nEOF`,
    `cat <<EOF\n$(node scripts/github/merge-pr.mjs)\nEOF`,
    `cat <<'EOF'\n${body}\nEOF\nbash tmp/x.md`,
  ]) assert.equal(commandNamesMergeScript(c), true, c);
});

test("a hyphenated word such as git for-each-ref is not a loop keyword; a real for loop still is (issue 3471)", () => {
  assert.equal(commandContainsDetachedWaitTool("git for-each-ref refs/heads; sleep 1; gh pr view 5"), false);
  assert.equal(commandContainsDetachedWaitTool("for i in 1 2; do gh pr view 5; sleep 1; done"), true);
});

test("a data heredoc body that names a polling loop does not trigger the wait ban; a loop fed to a shell does", () => {
  for (const c of [
    "cat > f.md <<'EOF'\nwhile ! gh pr view 5; do sleep 5; done\nEOF",
    "cat > f.md <<'EOF'\nit's: while ! gh pr view 5; do sleep 5; done\nEOF",
    "cat > f.md <<'EOF'\nwhile [ ! -f tmp/done ]; do sleep 2; done\nEOF",
    "cat > f.md <<'EOF'\nit's: while [ -f tmp/done ]; do sleep 2; done\nEOF",
    "cat > notes.md <<'EOF'\nuntil grep -q x f; do sleep 3; done\nEOF\ngit add notes.md",
    "cat > notes.md <<'EOF' && git add notes.md\nuntil grep -q x f; do sleep 3; done\nEOF",
    "cat > notes.md <<'EOF'; echo ok\nwhile ! gh pr view 5; do sleep 5; done\nEOF",
    "cat > l.sh <<'EOF'\nuntil grep -q x f; do sleep 3; done\nEOF\n./other.sh", // a written script that nothing runs stays data
  ]) assert.equal(commandContainsDetachedWaitTool(c), false, c);
  for (const c of [
    "bash <<'EOF'\nwhile ! gh pr view 5; do sleep 5; done\nEOF",
    "cat <<'EOF' | bash\nwhile ! gh pr view 5; do sleep 5; done\nEOF",
    "cat <<'EOF' | bash\nuntil grep -q x f; do sleep 3; done\nEOF",
    "cat > l.sh <<'EOF'\nuntil grep -q x f; do sleep 3; done\nEOF\nbash l.sh",
    "cat > /tmp/x.sh <<'EOF'\nuntil grep -q x f; do sleep 3; done\nEOF\n/tmp/x.sh",
    "cat > x.sh <<'EOF'\nuntil grep -q x f; do sleep 3; done\nEOF\n./x.sh",
    "tee x.sh <<'EOF'\nuntil grep -q x f; do sleep 3; done\nEOF\n./x.sh",
    'while [ "$(gh pr view 5)" != MERGED ]; do sleep 5; done',
  ]) assert.equal(commandContainsDetachedWaitTool(c), true, c);
});

test("shellWriteTargets reads every `<>` redirect form (issue 3744)", () => {
  for (const command of ["echo x <> scripts/a.mjs", "echo x 1<>scripts/a.mjs", "cat x <>scripts/a.mjs"]) {
    assert.deepEqual(shellWriteTargets(command), [{ path: "scripts/a.mjs", op: "write", unresolvable: false }], command);
  }
});

test("tokenizeShellCommand reads redirect operators as operator words (issue 3744)", () => {
  const words = (command) => tokenizeShellCommand(command).segments[0].words;
  const pick = (command) => words(command).map((w) => [w.op, w.target]);
  assert.deepEqual(pick("cmd 2>/dev/null"), [[undefined, undefined], ["2>", "/dev/null"]]);
  const lead = words("> f cmd");
  assert.deepEqual([lead.length, lead[0].op, lead[0].target, lead[1].value], [2, ">", "f", "cmd"]);
  assert.deepEqual(pick("cmd >|f"), [[undefined, undefined], [">|", "f"]]);
  assert.deepEqual(pick("cmd <>f"), [[undefined, undefined], ["<>", "f"]]);
  assert.deepEqual(pick("cmd &>>f"), [[undefined, undefined], ["&>>", "f"]]);
  assert.deepEqual(pick("cmd >&2"), [[undefined, undefined], [">&", "2"]]);
  for (const command of ["cmd '>'f", "cmd <(x)"]) assert.equal(words(command)[1].op, undefined, command);
  assert.equal(words("cmd '>'f")[1].value, ">f");
});

test("the readers of redirect operator words keep their results (issue 3744)", () => {
  for (const command of ["[[ a > b ]]", "[[ a>b ]]", "((x>y))"]) assert.deepEqual(shellWriteTargets(command), [], command);
  for (const command of ["while true; do 2>/dev/null sleep 1; done", "while true; do > tmp/x sleep 1; done"]) assert.equal(commandContainsDetachedWaitTool(command), true, command);
  for (const command of ["gh api -X PUT repos/mfittko/dev-loops/pulls/5/merge > tmp/out.json", "gh api repos/mfittko/dev-loops/pulls/5/merge -X PUT 2>&1"]) assert.equal(commandContainsGhApiMerge(command, MANAGED_SLUG), true, command);
});

test("shellWriteTargets reads escaped operators, process-substitution operands, continuations and quoted parens (issue 3744)", () => {
  assert.deepEqual(shellWriteTargets("echo x\\>|tee src/a.mjs"), [w("src/a.mjs")]);
  assert.deepEqual(shellWriteTargets("echo x\\>&rm src/a.mjs"), [w("src/a.mjs", "remove")]);
  assert.deepEqual(shellWriteTargets("cp <(printf x) src/a.mjs"), [w("src/a.mjs", "copy", false, ["<(printf"])]);
  assert.deepEqual(shellWriteTargets("sed -i -f <(echo s/a/b/) src/a.mjs"), [w("src/a.mjs")]);
  assert.deepEqual(shellWriteTargets("bun test 2>&1 | tee >(grep -c fail) tmp/log"), [w("tmp/log")]);
  assert.deepEqual(shellWriteTargets("echo x > \\\n src/a.mjs"), [w("src/a.mjs")]);
  assert.deepEqual(shellWriteTargets("echo x > '('/../src/a.mjs"), [w("(/../src/a.mjs")]);
  for (const command of ["2>/dev/null cd packages/core && echo x > ../../README.md", "X=1 cd packages/core && echo x > ../../README.md"]) {
    assert.deepEqual(shellWriteTargets(command).filter((t) => t.path.endsWith("README.md")), [w("README.md")], command);
  }
});

test("tokenizeShellCommand keeps a digit before `&>` a plain word (issue 3744)", () => {
  const words = tokenizeShellCommand("cmd 2&>f").segments[0].words;
  assert.deepEqual(words.map((x) => [x.value, x.op]), [["cmd", undefined], ["2", undefined], ["&>f", "&>"]]);
});

test("shellWriteTargets joins a cd only along an && chain (issue 3744)", () => {
  for (const command of [
    "cd /nonexistent || true; echo x > a.mjs",
    "(cd /tmp) ; echo x > scripts/a.mjs",
    "cd /tmp | true; echo x > scripts/a.mjs",
    "cd /tmp\necho x > a.mjs",
    "pushd /tmp && echo x > ../a.mjs",
    "popd; echo x > a.mjs",
    "builtin cd /tmp && echo x > ../a.mjs",
    "command cd /tmp && echo x > ../a.mjs",
  ]) {
    const targets = shellWriteTargets(command);
    assert.equal(targets.length, 1, command);
    assert.equal(targets[0].unresolvable, true, command);
  }
  for (const command of ["true || cd tmp && echo x > src/a.mjs", "echo | cd tmp && echo x > src/a.mjs", "(true; cd tmp) && echo x > src/a.mjs"]) {
    const targets = shellWriteTargets(command);
    assert.equal(targets.length, 1, command);
    assert.equal(targets[0].unresolvable, true, command);
  }
  assert.deepEqual(shellWriteTargets("cd /tmp && echo x > a.mjs"), [{ path: "/tmp/a.mjs", op: "write", unresolvable: false }]);
  assert.deepEqual(shellWriteTargets("cd tmp && node x.mjs").filter((t) => t.op === "run").map((t) => [t.path, t.unresolvable]), [["tmp/x.mjs", false]]);
  assert.deepEqual(shellWriteTargets("cd tmp; node x.mjs").filter((t) => t.op === "run").map((t) => [t.path, t.unresolvable]), [["tmp/x.mjs", true]]);
});

test("shellWriteTargets fails closed on a group close, eval, function, trap, CDPATH and zsh cd forms after a cd", () => {
  for (const command of [
    "(true && cd /tmp && true) && echo x > src/a.mjs",
    "(true; cd \"/tmp\") && echo x > src/a.mjs",
    "eval cd packages/core && echo x > ../../README.md",
    "CDPATH=packages cd core && echo x > ../../README.md",
    "export CDPATH=packages; cd core && echo x > ../../README.md",
    "cd dev-loops dev-loops/packages/core && echo x > ../../README.md",
    "cd +1 && echo x > ../../README.md",
    "f() { cd tmp; }; f; echo x > ../src/a.mjs",
    "function f { cd tmp; }; f; echo x > ../src/a.mjs",
    "trap 'cd tmp' EXIT; echo x > ../src/a.mjs",
  ]) {
    const targets = shellWriteTargets(command).filter((t) => t.path.endsWith("a.mjs") || t.path.endsWith("README.md"));
    assert.deepEqual(targets.map((t) => t.unresolvable), [true], command);
  }
  // A `$(...)` closed inside a word closes no group.
  assert.deepEqual(shellWriteTargets("cd /tmp && x=$(pwd) && echo x > a.mjs"), [w("/tmp/a.mjs")]);
});

test("shellWriteTargets keeps a quoted leading `(` in an operand and reads the zsh clobber redirects", () => {
  assert.deepEqual(shellWriteTargets("echo x | tee '('/../src/a.mjs"), [w("(/../src/a.mjs")]);
  assert.deepEqual(shellWriteTargets("cp tmp/x '('/../src/a.mjs"), [w("(/../src/a.mjs", "copy", false, ["tmp/x"])]);
  for (const op of [">!", ">>!", "&>!"]) {
    assert.deepEqual(shellWriteTargets(`cd tmp && echo x ${op} ../src/a.mjs`), [w("src/a.mjs")], op);
  }
});

test("shellWriteTargets reads every output redirect base with a trailing `|` or `!` clobber mark", () => {
  for (const op of [">>|", ">>&", ">&|", "&>|", "&>>|", ">>&|", ">!", "&>>!"]) {
    assert.deepEqual(shellWriteTargets(`echo x ${op} src/a.mjs`), [w("src/a.mjs")], op);
  }
  assert.deepEqual(shellWriteTargets("echo x >| f; rm src/a.mjs"), [w("f"), w("src/a.mjs", "remove")]);
  for (const command of ["echo x >&2", "echo x 2>&1", "echo x >&-"]) assert.deepEqual(shellWriteTargets(command), [], command);
});

const BOUNDED_EXAMPLE = "for i in {1..40}; do test -s result.json && break; sleep 4; done";

test("commandContainsDetachedWaitTool allows a for loop with literal rounds and sleeps up to 170 seconds", () => {
  for (const cmd of [
    BOUNDED_EXAMPLE,
    "for i in {1..170}; do test -f f && break; sleep 1; done",
    "for i in {5..1}; do pgrep -x foo || break; sleep 2; done",
    "for i in {1..30}; do grep -q done log.txt 2>/dev/null && break; sleep 5; done",
    "for i in {1..3}\ndo\n  echo i >/dev/null 2>&1\n  sleep 1\ndone",
    "for i in {1..3}; do test -f f && break 1; sleep 1; done",
    "for i in {1..3}; do test -s ~/f && break; sleep 1; done",
    "for i in {1..3}; do\n\tgrep -q -E done ~/log && break; sleep 1; done",
    "for i in {1..3}; do [ -s f ] && break; sleep 1; done",
    "for i in {1..3}; do jq -e .ok f && break; sleep 1; done",
  ]) assert.equal(commandContainsDetachedWaitTool(cmd), false, cmd);
});

test("commandContainsDetachedWaitTool keeps the deny for every sleep loop that is not bounded", () => {
  const body = (inner) => `for i in {1..3}; do ${inner}; sleep 1; done`;
  for (const cmd of [
    "for i in $(seq 1 40); do sleep 1; done",
    "for i in 1 2 3; do sleep 1; done",
    "for ((i=0;i<3;i++)); do sleep 1; done",
    "for i in {1..40..2}; do sleep 1; done",
    "for i in {1..$n}; do sleep 1; done",
    "for i in {1..3}; do sleep $d; done",
    "for i in {1..3}; do sleep 4s; done",
    "for i in {1..3}; do sleep 1 2; done",
    "for i in {1..10}; do [ -s f ] && break; sleep 0.5; done",
    "for i in {1..1000000}; do sleep 0.0001; done",
    "for i in {1..171}; do sleep 1; done",
    "for i in {1..43}; do sleep 4; done",
    "for i in {1..3}; do sleep 9999; done",
    "for i in {1..40}; do test -f f && break; sleep 4; done; sleep 1",
    "for i in {1..3}; do for j in {1..3}; do sleep 1; done; done",
    body("sh -c 'sleep 1'"),
    body("echo `date`"),
    "for i in {1..3}; do gh pr view 5 && break; sleep 1; done",
    body("curl -s u"),
    body("git ls-remote o"),
    body("node scripts/x.mjs"),
    body("dev-loops-run --repo-root . scripts/loop/path-exists.mjs --path f"),
    body("timeout 5 sleep 1"),
    body("printf -v PATH x"),
    body('[ "$(gh pr view 5)" = MERGED ]'),
    body("grep -q x <(gh pr view 5)"),
    body("ls /tmp(e:'gh pr view 5':)"),
    body("[[ 'a[$(gh pr view 5)]' -eq 0 ]]"),
    body("echo x > >(gh pr view 5)"),
    body("echo x > out"),
    body("test $'\\x28' = x"),
    `PATH=/x; ${BOUNDED_EXAMPLE}`,
    "for path in {1..3}; do sleep 1; done",
    "for i in {1..3}; do sleep 1; done &",
    "for i in {1..3}; do sleep 1; done <<'EOF'\nx\nEOF",
    // Any `$` can hide, run or assign what the tokenizer does not see.
    body('test -v "$_{$\'\'{functions[echo]::=print x}:+1}"'),
    body("echo $i[PATH=5]; grep x f"),
    body("echo $i"),
    // A second `{` is another zsh brace form that can write a file or assign.
    body("echo {PATH}/dev/null"),
    body("test {-v,'path[PATH=5]'}"),
    // `-v` and `-t` evaluate their operand as arithmetic, which assigns.
    body("test -v 'path[PATH=5]'"),
    body("test -t '1,PATH=5'"),
    body("[ -v 'path[PATH=5]' ]"),
    body("test '-t' 1"),
    // A filename glob in a `test` or `[` argument can expand to `-t` or `-v`.
    body("test -[t] '1,i=5'"),
    body("[ -? x ]"),
    body("test *"),
    body("test -[t] '1,PATH=5'"),
    body("test -[v] 'PWD[PATH=5]'"),
    // grep may be ugrep, whose long options run commands.
    body("grep --filter='*:gh pr view 5' x f"),
    body("grep -@ x f"),
    // zsh assigns MATCH for a regex match.
    body("[ a =~ b ]"),
    body("test a -regex-match b"),
    body("test a -pcre-match b"),
    // zsh extendedglob can expand `^`, `#` and a non-leading `~`.
    body("test ^zzz x"),
    body("test a#b x"),
    body("test -t~x x"),
    body("[ ~/a~b ]"),
    // A character outside tab, newline and printable ASCII, such as a non-ASCII blank.
    body("test -f\u00a0f"),
    "for i in {1..3}; do sleep 1; done >/dev/null",
    // A redirection without a command word: zsh runs $NULLCMD for it.
    body(">/dev/null"),
    body("2>&1"),
    "for i in {1..3}; do >/dev/null; sleep 1; done",
    // `break` evaluates its argument as arithmetic.
    "for i in {1..3}; do break '1+0*PATH=5'; sleep 1; done",
    "for i in {1..3}; do break 0; sleep 1; done",
    `for i in {1..3}; do echo "\${x%"'"}"; gh pr view 5 && break; echo \\'; sleep 1; done`,
    body('[ "${ gh pr view 5; }" = MERGED ]'),
    body("echo ${PATH::=/x}"),
    body("echo $[1]"),
    // A backslash-newline before `#'` makes the tokenizer read a shell comment as a quote.
    "for i in {1..3}; do echo \\\n#'\ngh pr view 5 && break\necho \\\n#'\nsleep 1; done",
    // Endpoints above 2^53 lose precision.
    "for i in {9223372036854775000..9223372036854775200}; do sleep 170; done",
  ]) assert.equal(commandContainsDetachedWaitTool(cmd), true, cmd);
  assert.equal(commandIsBoundedSleepLoop(`echo \`${BOUNDED_EXAMPLE}\``), false);
});

test("commandContainsDetachedWaitTool denies a sleep loop inside a backtick substitution", () => {
  for (const cmd of [
    `echo \`${BOUNDED_EXAMPLE}\``,
    "echo `while true; do sleep 1; done`",
    "x=`until false; do sleep 1; done`",
    'echo "`while true; do sleep 1; done`"',
    "echo $(echo `while true; do sleep 1; done`)",
    "echo `echo \\`while true; do sleep 1; done\\``",
    "bash -c 'echo `while true; do sleep 1; done`'",
    "while true; do echo `sleep 1`; done",
    // Inside double quotes the shell removes the `\` of `\"` in a backtick body.
    'echo "`bash -c \\"while true; do sleep 1; done\\"`"',
    // A complete backtick body gets the executed-heredoc check.
    "echo `cat > l.sh <<'EOF'\nwhile true; do sleep 1; done\nEOF\nbash l.sh`",
    // Unquoted, `\"` stays a literal quote and the loop runs.
    'echo `echo \\"; while true; do sleep 1; done; echo \\"`',
  ]) assert.equal(commandContainsDetachedWaitTool(cmd), true, cmd);
  for (const cmd of [
    "echo `date`",
    'echo "`echo \\"sleep 1\\"`"',
    "echo `cat <<'EOF'\nwhile true; do sleep 1; done\nEOF\n`",
    "echo `sleep 1`",
    "echo '`while true; do sleep 1; done`'",
    "echo \\`while true\\; do sleep 1\\; done\\`",
  ]) assert.equal(commandContainsDetachedWaitTool(cmd), false, cmd);
});

test("commandContainsDetachedWaitTool denies a detached wait inside a bounded loop", () => {
  for (const inner of ["nohup sleep 1;", "disown;", "node scripts/loop/probe-copilot-review.mjs --pr 5 &"]) {
    const cmd = `for i in {1..3}; do ${inner} sleep 1; done`;
    assert.equal(commandContainsDetachedWaitTool(cmd), true, cmd);
  }
});
