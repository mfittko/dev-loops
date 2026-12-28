#!/usr/bin/env node
import {
  CHECKER_SHELL,
  DEFAULT_USAGE_SUFFIX,
  loadTreeFromInput,
  parseCheckerCliArgs,
  isDirectCliRun,
  type CheckError,
  type CheckResult,
  type CheckerOptions,
  type Tree,
} from "./_refine-helpers.mts";
import { runCommandCli, type CommandIo, type CommandShell } from "../lib/jq-output.mts";

const MAX_DEPTH = 3;

const USAGE = `Usage:
  tree-integrity-validator.mjs --input <path> [--json]
Validate sub-issue tree integrity: parent links, orphaned issues, cycles, and depth <= ${MAX_DEPTH}.${"\n"}${DEFAULT_USAGE_SUFFIX}`;

function detectCycles(tree: Tree, startIssue: number) {
  const cycles: number[][] = [];
  const visiting = new Set<number>();
  const visited = new Set<number>();

  function dfs(nodeNumber: number, path: number[] = []) {
    if (visiting.has(nodeNumber)) {
      const cycleStart = path.indexOf(nodeNumber);
      const cyclePath = cycleStart >= 0 ? path.slice(cycleStart).concat(nodeNumber) : [...path, nodeNumber];
      cycles.push(cyclePath);
      return;
    }
    if (visited.has(nodeNumber)) {
      return;
    }

    visiting.add(nodeNumber);
    const issue = tree.byNumber.get(nodeNumber);
    if (issue) {
      for (const child of issue.children) {
        dfs(child, [...path, nodeNumber]);
      }
    }
    visiting.delete(nodeNumber);
    visited.add(nodeNumber);
  }

  dfs(startIssue);
  return cycles;
}

function collectReachableIssues(tree: Tree) {
  const reachable = new Set<number>();
  const queue = [tree.rootIssueNumber];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (reachable.has(current)) {
      continue;
    }
    reachable.add(current);
    const issue = tree.byNumber.get(current);
    if (!issue) {
      continue;
    }
    for (const child of issue.children) {
      queue.push(child);
    }
  }
  return reachable;
}

function detectDepthViolations(tree: Tree) {
  const violations: { issue: number; depth: number }[] = [];
  const queue = [{ number: tree.rootIssueNumber, depth: 1 }];
  const seen = new Map<number, number>();
  while (queue.length > 0) {
    const current = queue.shift()!;
    const existingDepth = seen.get(current.number);
    if (existingDepth !== undefined && existingDepth <= current.depth) {
      continue;
    }
    seen.set(current.number, current.depth);

    if (current.depth > MAX_DEPTH) {
      violations.push({ issue: current.number, depth: current.depth });
    }

    const issue = tree.byNumber.get(current.number);
    if (!issue) {
      continue;
    }
    for (const child of issue.children) {
      queue.push({ number: child, depth: current.depth + 1 });
    }
  }
  return violations;
}

export function runTreeIntegrityValidator(tree: Tree): CheckResult {
  const errors: CheckError[] = [];
  const parentsByChild = new Map<number, Set<number>>();

  for (const edge of tree.edges) {
    if (!parentsByChild.has(edge.child)) {
      parentsByChild.set(edge.child, new Set());
    }
    parentsByChild.get(edge.child)!.add(edge.parent);
  }

  if (!tree.byNumber.has(tree.rootIssueNumber)) {
    errors.push({
      code: "missing_root_issue",
      issue: tree.rootIssueNumber,
      message: `Root issue #${tree.rootIssueNumber} is missing from the tree payload.`,
    });
    return {
      checker: "tree-integrity-validator",
      ok: false,
      errors,
    };
  }

  for (const issue of tree.issues) {
    if (issue.number === tree.rootIssueNumber) {
      continue;
    }
    const parentSet = parentsByChild.get(issue.number) ?? new Set();

    if (issue.parentNumber !== null && !tree.byNumber.has(issue.parentNumber)) {
      errors.push({
        code: "orphaned_issue",
        issue: issue.number,
        message: `Issue #${issue.number} references missing parent #${issue.parentNumber}.`,
      });
    }

    if (issue.parentNumber !== null && !parentSet.has(issue.parentNumber)) {
      errors.push({
        code: "child_missing_parent_link",
        issue: issue.number,
        message: `Issue #${issue.number} declares parent #${issue.parentNumber}, but parent does not link to it as a child.`,
      });
    }

    if (parentSet.size === 0) {
      errors.push({
        code: "missing_parent",
        issue: issue.number,
        message: `Issue #${issue.number} has no parent link in the tree graph.`,
      });
    }

    if (parentSet.size > 1) {
      errors.push({
        code: "multiple_parents",
        issue: issue.number,
        message: `Issue #${issue.number} is linked by multiple parents: ${[...parentSet].map((n) => `#${n}`).join(", ")}.`,
      });
    }
  }

  const reachable = collectReachableIssues(tree);
  for (const issue of tree.issues) {
    if (!reachable.has(issue.number)) {
      errors.push({
        code: "orphaned_issue",
        issue: issue.number,
        message: `Issue #${issue.number} is not reachable from root #${tree.rootIssueNumber}.`,
      });
    }
  }

  const cycles = detectCycles(tree, tree.rootIssueNumber);
  for (const cycle of cycles) {
    errors.push({
      code: "cycle_detected",
      issue: cycle[0],
      message: `Cycle detected in sub-issue graph: ${cycle.map((n) => `#${n}`).join(" -> ")}.`,
    });
  }

  const depthViolations = detectDepthViolations(tree);
  for (const violation of depthViolations) {
    errors.push({
      code: "depth_limit_exceeded",
      issue: violation.issue,
      message: `Issue #${violation.issue} exceeds max depth ${MAX_DEPTH} (depth=${violation.depth}).`,
    });
  }

  return {
    checker: "tree-integrity-validator",
    ok: errors.length === 0,
    errors,
  };
}

const SHELL: CommandShell<CheckerOptions, CheckResult> = {
  ...CHECKER_SHELL,
  usage: `${USAGE}\n`,
  parse: (argv) => parseCheckerCliArgs(argv, USAGE, "tree-integrity-validator"),
  operate: async (options) => runTreeIntegrityValidator(await loadTreeFromInput(options.input)),
};

export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
