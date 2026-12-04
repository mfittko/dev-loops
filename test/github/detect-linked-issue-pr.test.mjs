import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { test } from "bun:test";
import { runNode as runNodeHelper, writeGhStub as writeGhStubHelper, writeJson as writeJsonHelper } from "../_helpers.mjs";

import { detectLinkedIssuePr, selectLinkedIssuePr } from "../../scripts/github/detect-linked-issue-pr.mjs";
import { detectLinkedIssuePrs } from "@dev-loops/core/github/issue-ops";

const scriptPath = path.resolve("scripts/github/detect-linked-issue-pr.mjs");

const runNode = (args = [], options = {}) => runNodeHelper(scriptPath, args, options);

async function writeGhStub(tempDir, entries) {
  const { env } = await writeGhStubHelper(tempDir, entries);
  return env;
}

function graphqlPayload({ hasNextPage, endCursor, nodes }) {
  return `${JSON.stringify({
    data: {
      repository: {
        issue: {
          timelineItems: {
            pageInfo: { hasNextPage, endCursor },
            nodes,
          },
        },
      },
    },
  })}\n`;
}

function connectedNode({ createdAt, number, state = "OPEN", repo = "owner/repo", url }) {
  return {
    __typename: "ConnectedEvent",
    createdAt,
    subject: {
      __typename: "PullRequest",
      number,
      state,
      url: url ?? `https://github.com/${repo}/pull/${number}`,
      repository: { nameWithOwner: repo },
    },
  };
}

function crossNode({ createdAt, number, state = "OPEN", repo = "owner/repo", url, willCloseTarget = false }) {
  return {
    __typename: "CrossReferencedEvent",
    createdAt,
    willCloseTarget,
    source: {
      __typename: "PullRequest",
      number,
      state,
      url: url ?? `https://github.com/${repo}/pull/${number}`,
      repository: { nameWithOwner: repo },
    },
  };
}

test("detect-linked-issue-pr paginates and applies deterministic event-type priority", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-linked-pr-page-"));

  try {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["api", "graphql", "-F", "issue=85", "owner=owner", "name=repo"],
        stdout: graphqlPayload({
          hasNextPage: true,
          endCursor: "cursor-1",
          nodes: [
            crossNode({ createdAt: "2026-05-01T10:00:00Z", number: 91 }),
          ],
        }),
      },
      {
        assertArgs: ["api", "graphql", "after=cursor-1"],
        stdout: graphqlPayload({
          hasNextPage: false,
          endCursor: null,
          nodes: [
            connectedNode({ createdAt: "2026-04-30T10:00:00Z", number: 90 }),
          ],
        }),
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--issue", "85"], { env });

    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
    assert.deepEqual(JSON.parse(result.stdout), {
      ok: true,
      repo: "owner/repo",
      issue: 85,
      hasOpenLinkedPr: true,
      prNumber: 90,
      prUrl: "https://github.com/owner/repo/pull/90",
      selection: {
        eventType: "CONNECTED_EVENT",
        eventCreatedAt: "2026-04-30T10:00:00Z",
      },
    });
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detect-linked-issue-pr matches same-repo linked PRs case-insensitively", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-linked-pr-case-"));

  try {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["api", "graphql", "-F", "issue=85", "owner=Owner", "name=Repo"],
        stdout: graphqlPayload({
          hasNextPage: false,
          endCursor: null,
          nodes: [
            connectedNode({ createdAt: "2026-05-12T10:00:00Z", number: 90, repo: "owner/repo" }),
          ],
        }),
      },
    ]);

    const result = await runNode(["--repo", "Owner/Repo", "--issue", "85"], { env });

    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
    assert.deepEqual(JSON.parse(result.stdout), {
      ok: true,
      repo: "Owner/Repo",
      issue: 85,
      hasOpenLinkedPr: true,
      prNumber: 90,
      prUrl: "https://github.com/owner/repo/pull/90",
      selection: {
        eventType: "CONNECTED_EVENT",
        eventCreatedAt: "2026-05-12T10:00:00Z",
      },
    });
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detect-linked-issue-pr tests fail fast on unexpected extra gh calls", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-linked-pr-overcall-"));

  try {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["api", "graphql", "-F", "issue=85", "owner=owner", "name=repo"],
        stdout: graphqlPayload({
          hasNextPage: true,
          endCursor: "cursor-1",
          nodes: [],
        }),
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--issue", "85"], { env });

    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    const payload = JSON.parse(result.stderr);
    assert.equal(payload.ok, false);
    assert.match(payload.error, /unexpected extra gh call #2/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detect-linked-issue-pr filters cross-repo/closed candidates and picks newest createdAt within event type", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-linked-pr-filter-"));

  try {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["api", "graphql", "-F", "issue=85", "owner=owner", "name=repo"],
        stdout: graphqlPayload({
          hasNextPage: false,
          endCursor: null,
          nodes: [
            connectedNode({ createdAt: "2026-05-10T10:00:00Z", number: 120, repo: "other/repo" }),
            connectedNode({ createdAt: "2026-05-11T10:00:00Z", number: 121, state: "CLOSED" }),
            connectedNode({ createdAt: "2026-05-09T10:00:00Z", number: 88 }),
            connectedNode({ createdAt: "2026-05-12T10:00:00Z", number: 90 }),
            crossNode({ createdAt: "2026-05-13T10:00:00Z", number: 130 }),
          ],
        }),
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--issue", "85"], { env });

    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
    assert.deepEqual(JSON.parse(result.stdout), {
      ok: true,
      repo: "owner/repo",
      issue: 85,
      hasOpenLinkedPr: true,
      prNumber: 90,
      prUrl: "https://github.com/owner/repo/pull/90",
      selection: {
        eventType: "CONNECTED_EVENT",
        eventCreatedAt: "2026-05-12T10:00:00Z",
      },
    });
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detect-linked-issue-pr returns no match when no open same-repo linked PR exists", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-linked-pr-none-"));

  try {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["api", "graphql", "-F", "issue=85", "owner=owner", "name=repo"],
        stdout: graphqlPayload({
          hasNextPage: false,
          endCursor: null,
          nodes: [
            crossNode({ createdAt: "2026-05-12T10:00:00Z", number: 90, repo: "other/repo" }),
            connectedNode({ createdAt: "2026-05-12T10:00:00Z", number: 91, state: "MERGED" }),
          ],
        }),
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--issue", "85"], { env });

    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
    assert.deepEqual(JSON.parse(result.stdout), {
      ok: true,
      repo: "owner/repo",
      issue: 85,
      hasOpenLinkedPr: false,
      prNumber: null,
      prUrl: null,
      hasPriorClosedUnmergedPr: false,
      priorClosedUnmergedPrNumber: null,
      priorClosedUnmergedPrUrl: null,
    });
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detect-linked-issue-pr detects prior closed-unmerged same-repo PR when no open PR exists", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-linked-pr-closed-unmerged-"));

  try {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["api", "graphql", "-F", "issue=130", "owner=owner", "name=repo"],
        stdout: graphqlPayload({
          hasNextPage: false,
          endCursor: null,
          nodes: [
            connectedNode({ createdAt: "2026-05-01T10:00:00Z", number: 149, state: "CLOSED" }),
          ],
        }),
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--issue", "130"], { env });

    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
    assert.deepEqual(JSON.parse(result.stdout), {
      ok: true,
      repo: "owner/repo",
      issue: 130,
      hasOpenLinkedPr: false,
      prNumber: null,
      prUrl: null,
      hasPriorClosedUnmergedPr: true,
      priorClosedUnmergedPrNumber: 149,
      priorClosedUnmergedPrUrl: "https://github.com/owner/repo/pull/149",
    });
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detect-linked-issue-pr does not surface merged same-repo PR as prior closed-unmerged", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-linked-pr-merged-"));

  try {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["api", "graphql", "-F", "issue=130", "owner=owner", "name=repo"],
        stdout: graphqlPayload({
          hasNextPage: false,
          endCursor: null,
          nodes: [
            connectedNode({ createdAt: "2026-05-01T10:00:00Z", number: 149, state: "MERGED" }),
          ],
        }),
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--issue", "130"], { env });

    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
    assert.deepEqual(JSON.parse(result.stdout), {
      ok: true,
      repo: "owner/repo",
      issue: 130,
      hasOpenLinkedPr: false,
      prNumber: null,
      prUrl: null,
      hasPriorClosedUnmergedPr: false,
      priorClosedUnmergedPrNumber: null,
      priorClosedUnmergedPrUrl: null,
    });
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detect-linked-issue-pr selects most recent closed-unmerged PR when multiple exist", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-linked-pr-multi-closed-"));

  try {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["api", "graphql", "-F", "issue=130", "owner=owner", "name=repo"],
        stdout: graphqlPayload({
          hasNextPage: false,
          endCursor: null,
          nodes: [
            connectedNode({ createdAt: "2026-04-01T10:00:00Z", number: 140, state: "CLOSED" }),
            connectedNode({ createdAt: "2026-05-01T10:00:00Z", number: 149, state: "CLOSED" }),
          ],
        }),
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--issue", "130"], { env });

    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.hasPriorClosedUnmergedPr, true);
    assert.equal(parsed.priorClosedUnmergedPrNumber, 149);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detect-linked-issue-pr open PR takes precedence and closed-unmerged fields are absent", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-linked-pr-open-wins-"));

  try {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["api", "graphql", "-F", "issue=130", "owner=owner", "name=repo"],
        stdout: graphqlPayload({
          hasNextPage: false,
          endCursor: null,
          nodes: [
            connectedNode({ createdAt: "2026-04-01T10:00:00Z", number: 140, state: "CLOSED" }),
            connectedNode({ createdAt: "2026-05-01T10:00:00Z", number: 150, state: "OPEN" }),
          ],
        }),
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--issue", "130"], { env });

    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.hasOpenLinkedPr, true);
    assert.equal(parsed.prNumber, 150);
    assert.equal("hasPriorClosedUnmergedPr" in parsed, false);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});


test("selectLinkedIssuePr uses locale-independent url fallback ordering", () => {
  const winner = selectLinkedIssuePr([
    {
      eventType: "CONNECTED_EVENT",
      createdAtMs: 123,
      prNumber: 90,
      prUrl: "https://github.com/owner/repo/pull/90?b=1",
    },
    {
      eventType: "CONNECTED_EVENT",
      createdAtMs: 123,
      prNumber: 90,
      prUrl: "https://github.com/owner/repo/pull/90?a=1",
    },
  ]);

  assert.equal(winner?.prUrl, "https://github.com/owner/repo/pull/90?a=1");
});

test("detectLinkedIssuePr uses the injected runChild (no real gh)", async () => {
  const calls = [];
  const runChild = async (cmd, argv) => {
    calls.push({ cmd, argv });
    return {
      code: 0,
      stdout: graphqlPayload({
        hasNextPage: false,
        endCursor: null,
        nodes: [connectedNode({ createdAt: "2026-05-12T10:00:00Z", number: 90 })],
      }),
      stderr: "",
    };
  };
  const result = await detectLinkedIssuePr({ repo: "owner/repo", issue: 85 }, { env: {}, runChild });
  assert.equal(result.hasOpenLinkedPr, true);
  assert.equal(result.prNumber, 90);
  // The injected runner was used; no fallback to the module-level (real gh) runner.
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, "gh");
});

test("detect-linked-issue-pr rejects malformed arguments deterministically", async () => {
  const missingIssue = await runNode(["--repo", "owner/repo"]);
  assert.equal(missingIssue.code, 1);
  assert.equal(missingIssue.stdout, "");
  const missingIssueErr = JSON.parse(missingIssue.stderr);
  assert.equal(missingIssueErr.ok, false);
  assert.equal(missingIssueErr.error, "Linked PR detection requires both --repo <owner/name> and --issue <number>");
  assert.equal(missingIssueErr.hint, "run with --help for usage");

  const badIssue = await runNode(["--repo", "owner/repo", "--issue", "0"]);
  assert.equal(badIssue.code, 1);
  assert.equal(badIssue.stdout, "");
  const badIssueErr = JSON.parse(badIssue.stderr);
  assert.equal(badIssueErr.ok, false);
  assert.equal(badIssueErr.error, "--issue must be a positive integer");
  assert.equal(badIssueErr.hint, "run with --help for usage");
});

test("runNode rejects deterministically when the child process cannot spawn", async () => {
  await assert.rejects(
    runNode(["--help"], { execPath: path.join(os.tmpdir(), "missing-node-binary") }),
    /ENOENT/,
  );
});


// --- #1130: body-mention cross-references are not board-ownership links ---
// A CrossReferencedEvent fires on ANY body mention of the issue ("part of #X").
// Only a reference that will CLOSE the issue (willCloseTarget) may own its board
// status; a bare mention must NOT be reported as a linked open PR. (Subsumes the
// missing gatherLiveFacts bridge coverage tracked by #1124.)

test("detect-linked-issue-pr: body-mention-only cross-reference (willCloseTarget:false) is not a linked PR", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-linked-pr-mention-only-"));

  try {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["api", "graphql", "-F", "issue=85", "owner=owner", "name=repo"],
        stdout: graphqlPayload({
          hasNextPage: false,
          endCursor: null,
          nodes: [
            // Open same-repo PR that merely body-mentions this issue.
            crossNode({ createdAt: "2026-05-12T10:00:00Z", number: 128, willCloseTarget: false }),
          ],
        }),
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--issue", "85"], { env });

    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
    assert.deepEqual(JSON.parse(result.stdout), {
      ok: true,
      repo: "owner/repo",
      issue: 85,
      hasOpenLinkedPr: false,
      prNumber: null,
      prUrl: null,
      hasPriorClosedUnmergedPr: false,
      priorClosedUnmergedPrNumber: null,
      priorClosedUnmergedPrUrl: null,
    });
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detect-linked-issue-pr: cross-reference with willCloseTarget:true is a linked PR", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-linked-pr-closing-xref-"));

  try {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["api", "graphql", "-F", "issue=85", "owner=owner", "name=repo"],
        stdout: graphqlPayload({
          hasNextPage: false,
          endCursor: null,
          nodes: [
            crossNode({ createdAt: "2026-05-12T10:00:00Z", number: 90, willCloseTarget: true }),
          ],
        }),
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--issue", "85"], { env });

    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
    assert.deepEqual(JSON.parse(result.stdout), {
      ok: true,
      repo: "owner/repo",
      issue: 85,
      hasOpenLinkedPr: true,
      prNumber: 90,
      prUrl: "https://github.com/owner/repo/pull/90",
      selection: {
        eventType: "CROSS_REFERENCED_EVENT",
        eventCreatedAt: "2026-05-12T10:00:00Z",
      },
    });
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detect-linked-issue-pr: a genuine ConnectedEvent is still a linked PR (semantics unchanged)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-linked-pr-connected-"));

  try {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["api", "graphql", "-F", "issue=85", "owner=owner", "name=repo"],
        stdout: graphqlPayload({
          hasNextPage: false,
          endCursor: null,
          nodes: [
            connectedNode({ createdAt: "2026-05-12T10:00:00Z", number: 90 }),
            // A body-mention xref alongside the ConnectedEvent must not perturb the result.
            crossNode({ createdAt: "2026-05-13T10:00:00Z", number: 128, willCloseTarget: false }),
          ],
        }),
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--issue", "85"], { env });

    assert.equal(result.code, 0);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.hasOpenLinkedPr, true);
    assert.equal(parsed.prNumber, 90);
    assert.equal(parsed.selection.eventType, "CONNECTED_EVENT");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

function batchChild(aliases, { code = 0 } = {}) {
  const calls = [];
  const runChild = async (cmd, argv) => {
    calls.push(argv);
    return { code, stdout: JSON.stringify({ data: { repository: aliases(argv) } }), stderr: "" };
  };
  return { runChild, calls };
}

const timeline = (nodes, hasNextPage = false) => ({ timelineItems: { pageInfo: { hasNextPage }, nodes } });

test("detectLinkedIssuePrs makes one call per 50 issues and matches detectLinkedIssuePr selection", async () => {
  const issues = Array.from({ length: 60 }, (_, i) => i + 1);
  const fixtures = {
    1: [connectedNode({ createdAt: "2026-05-12T10:00:00Z", number: 90 })],
    2: [crossNode({ createdAt: "2026-05-12T10:00:00Z", number: 91, willCloseTarget: false })],
    3: [connectedNode({ createdAt: "2026-05-12T10:00:00Z", number: 92, state: "CLOSED" })],
    4: [connectedNode({ createdAt: "2026-05-12T10:00:00Z", number: 93, repo: "other/repo" })],
  };
  const { runChild, calls } = batchChild(() => Object.fromEntries(issues.map((n) => [`i${n}`, timeline(fixtures[n] ?? [])])));
  const map = await detectLinkedIssuePrs({ repo: "owner/repo", issues }, { env: {}, runChild });
  assert.equal(calls.length, 2);
  assert.equal(map.size, 60);
  assert.equal(map.get(1), 90);
  assert.equal(map.get(3), null);
  for (const n of [1, 2, 3, 4, 5]) {
    const single = await detectLinkedIssuePr(
      { repo: "owner/repo", issue: n },
      { env: {}, runChild: async () => ({ code: 0, stdout: graphqlPayload({ hasNextPage: false, endCursor: null, nodes: fixtures[n] ?? [] }), stderr: "" }) },
    );
    assert.equal(map.get(n), single.prNumber, `issue ${n}`);
  }
});

test("detectLinkedIssuePrs: an errored alias on a non-zero exit leaves only that issue out", async () => {
  const { runChild } = batchChild(
    () => ({ i1: timeline([connectedNode({ createdAt: "2026-05-12T10:00:00Z", number: 90 })]), i2: null, i3: timeline([]) }),
    { code: 1 },
  );
  const map = await detectLinkedIssuePrs({ repo: "owner/repo", issues: [1, 2, 3] }, { env: {}, runChild });
  assert.deepEqual([...map], [[1, 90], [3, null]]);
});

test("detectLinkedIssuePrs: invalid and duplicate issue numbers emit no invalid or duplicate alias", async () => {
  const { runChild, calls } = batchChild(() => ({ i1: timeline([]), i2: timeline([]) }));
  const map = await detectLinkedIssuePrs({ repo: "owner/repo", issues: [-1, 1, 1.5, "x", 1, 2] }, { env: {}, runChild });
  const query = calls[0].find((a) => a.startsWith("query="));
  assert.equal(calls.length, 1);
  assert.deepEqual(query.match(/i\S+: issue\(number:[^)]*\)/g), ["i1: issue(number:1)", "i2: issue(number:2)"]);
  assert.deepEqual([...map.keys()], [1, 2]);
});

test("detectLinkedIssuePrs: a chunk with no data leaves every issue out", async () => {
  const runChild = async () => ({ code: 1, stdout: "", stderr: "boom" });
  const map = await detectLinkedIssuePrs({ repo: "owner/repo", issues: [1, 2] }, { env: {}, runChild });
  assert.equal(map.size, 0);
});

test("detectLinkedIssuePrs: hasNextPage falls back to paginated detectLinkedIssuePr for that issue only", async () => {
  const calls = [];
  const runChild = async (cmd, argv) => {
    calls.push(argv);
    if (argv.some((a) => a.startsWith("after="))) {
      return { code: 0, stdout: graphqlPayload({ hasNextPage: false, endCursor: null, nodes: [connectedNode({ createdAt: "2026-05-12T10:00:00Z", number: 95 })] }), stderr: "" };
    }
    if (argv.includes("issue=2")) {
      return { code: 0, stdout: graphqlPayload({ hasNextPage: true, endCursor: "c1", nodes: [] }), stderr: "" };
    }
    return { code: 0, stdout: JSON.stringify({ data: { repository: { i1: timeline([]), i2: timeline([], true) } } }), stderr: "" };
  };
  const map = await detectLinkedIssuePrs({ repo: "owner/repo", issues: [1, 2] }, { env: {}, runChild });
  assert.deepEqual([...map], [[1, null], [2, 95]]);
  // 1 batch call + 2 pages for issue 2 only.
  assert.equal(calls.length, 3);
});

test("detectLinkedIssuePrs: a failed hasNextPage fallback leaves only that issue out", async () => {
  const runChild = async (cmd, argv) => {
    if (argv.includes("issue=2")) return { code: 1, stdout: "", stderr: "boom" };
    return { code: 0, stdout: JSON.stringify({ data: { repository: { i1: timeline([]), i2: timeline([], true), i3: timeline([]) } } }), stderr: "" };
  };
  const map = await detectLinkedIssuePrs({ repo: "owner/repo", issues: [1, 2, 3] }, { env: {}, runChild });
  assert.deepEqual([...map], [[1, null], [3, null]]);
});
