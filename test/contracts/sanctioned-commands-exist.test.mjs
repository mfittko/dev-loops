// Contract guard for issue #1081: the canonical sanctioned operation → wrapper
// command map (scripts/loop/sanctioned-commands.mjs) is the SINGLE SOURCE OF
// TRUTH carried into every handoff envelope. This test asserts every wrapper
// path named in the map actually exists on disk, so the map cannot silently
// drift when a wrapper is renamed or removed. It fails CLOSED: a missing
// wrapper (or an empty map) is a hard failure.

import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";

import { resolveScriptPath } from "../../scripts/lib/command-routes.mjs";
import {
  SANCTIONED_COMMANDS,
  listSanctionedWrapperPaths,
} from "../../scripts/loop/sanctioned-commands.mjs";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

test("sanctioned-commands: every mapped wrapper is well-shaped AND exists on disk (fails closed)", async () => {
  const paths = listSanctionedWrapperPaths();
  assert.ok(paths.length > 0, "map must name at least one wrapper path");

  // listSanctionedWrapperPaths returns EVERY value across the path-bearing
  // groups with no shape filtering, so a malformed/typo'd entry (wrong
  // extension, non-scripts path, or a non-string) is caught here rather than
  // silently skipped — the fail-OPEN hole this test must not have.
  for (const relPath of paths) {
    assert.equal(typeof relPath, "string", `mapped wrapper value is not a string: ${JSON.stringify(relPath)}`);
    assert.match(
      relPath,
      /^scripts\/.+\.mjs$/,
      `mapped wrapper path is malformed (must be a repo-root-relative scripts/*.mjs path): ${relPath}`,
    );
    // A source tree may hold the wrapper as `.mts`.
    await assert.doesNotReject(
      access(resolveScriptPath(relPath, repoRoot)),
      `mapped wrapper missing on disk: ${relPath} — update scripts/loop/sanctioned-commands.mjs or restore the wrapper`,
    );
  }
});

test("sanctioned-commands: forbidden + orchestrator-owned lists are non-empty", () => {
  assert.ok(SANCTIONED_COMMANDS.forbidden.length > 0, "forbidden list must not be empty");
  assert.ok(SANCTIONED_COMMANDS.orchestratorOwned.length > 0, "orchestrator-owned list must not be empty");
});

test("sanctioned-commands: ready<->draft transition is reachable through sanctioned wrappers, with the raw undo forbidden", () => {
  assert.equal(SANCTIONED_COMMANDS.lifecycle["convert-to-draft"], "scripts/github/convert-to-draft.mjs");
  assert.equal(SANCTIONED_COMMANDS.lifecycle["restore-ready"], "scripts/github/restore-ready.mjs");
  assert.ok(
    SANCTIONED_COMMANDS.forbidden.includes("gh pr ready --undo"),
    "raw `gh pr ready --undo` must be forbidden now that convert-to-draft.mjs is the sanctioned wrapper",
  );
});

test("sanctioned-commands: issue creation is orchestrator-owned, never a child-sanctioned edit (#2176)", () => {
  // Binds the map to the agent-contract prose ("the routed child ... never files
  // issues"): create-issue.mjs must appear ONLY in orchestratorOwned, never in
  // any child-sanctioned path group (reads/edits/lifecycle).
  const orchestratorIssueEntry = SANCTIONED_COMMANDS.orchestratorOwned.find(
    (entry) => /issue creation/i.test(entry) && /create-issue\.mjs/.test(entry),
  );
  assert.ok(
    orchestratorIssueEntry,
    "orchestratorOwned must name issue creation via scripts/github/create-issue.mjs",
  );

  for (const group of ["reads", "edits", "lifecycle"]) {
    for (const wrapperPath of Object.values(SANCTIONED_COMMANDS[group])) {
      assert.doesNotMatch(
        wrapperPath,
        /create-issue\.mjs/,
        `create-issue.mjs must NOT be child-sanctioned (found in ${group}); issue creation is orchestrator-owned`,
      );
    }
  }
});

test("sanctioned-commands: the map is carried into the built handoff envelope", async () => {
  const { buildHandoffEnvelopeCli } = await import("../../scripts/loop/build-handoff-envelope.mjs");

  // Minimal in-memory resolver output + stub adapter — no git/network.
  const resolverOutput = {
    bundle: {
      selectedStrategy: "copilot_pr_followup",
      executionMode: "bounded_handoff",
      nextAction: "Draft PR implementation.",
      requiredReads: ["skills/docs/public-dev-loop-contract.md"],
      repoSlug: "owner/name",
      activeArtifact: { kind: "issue", issue: 1 },
    },
  };

  const { writeFile, mkdtemp } = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = await mkdtemp(path.join(os.tmpdir(), "sanctioned-cmd-"));
  const inputPath = path.join(dir, "resolver.json");
  await writeFile(inputPath, JSON.stringify(resolverOutput), "utf8");

  const adapter = {
    getCwd: () => dir,
    getRepoRoot: () => dir,
  };

  const envelope = await buildHandoffEnvelopeCli({ inputPath }, { adapter });

  assert.ok(envelope.sanctionedCommands, "envelope must carry sanctionedCommands by default");
  // Assert the WHOLE map is carried verbatim, not just one key — so a partial
  // or mutated injection (e.g. a dropped group) fails the test.
  assert.deepEqual(
    envelope.sanctionedCommands,
    SANCTIONED_COMMANDS,
    "envelope must carry the canonical map verbatim (whole map, all groups)",
  );
});
