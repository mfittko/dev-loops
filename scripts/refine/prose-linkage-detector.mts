#!/usr/bin/env node
import {
  CHECKER_SHELL,
  DEFAULT_USAGE_SUFFIX,
  FORBIDDEN_PROSE_PATTERNS,
  loadTreeFromInput,
  parseCheckerCliArgs,
  isDirectCliRun,
  type CheckError,
  type CheckResult,
  type CheckerOptions,
  type Tree,
  type TreeIssue,
} from "./_refine-helpers.mts";
import { runCommandCli, type CommandIo, type CommandShell } from "../lib/jq-output.mts";

const USAGE = `Usage:
  prose-linkage-detector.mjs --input <path> [--json]
Fail when issue bodies use prose linkage (` + "`Child of #`, `Parent: #`, `Depends on: #`, `sub-issue of #`" + `)
instead of GitHub sub-issue API links, or duplicate a child checklist (duplicate_child_checklist).${"\n"}${DEFAULT_USAGE_SUFFIX}`;

function hasDuplicateChildChecklist(issue: TreeIssue) {
  const childSet = new Set(issue.children);
  if (childSet.size === 0) {
    return false;
  }

  const referencedChildren = new Set();
  let hasCheckedChildItem = false;

  for (const line of issue.body.split(/\r?\n/gu)) {
    const listItemMatch = /^\s*(?:[-*]|\d+\.)\s+(.*)$/u.exec(line);
    if (!listItemMatch) {
      continue;
    }
    const content = listItemMatch[1];

    // Skip scope-boundary prose — it states ownership boundaries ("does NOT own
    // Y (#NNN)"), not a duplicated child checklist. Without this, a conforming
    // boundary bullet referencing its children would false-positive.
    if (/\bdoes\s+not\s+own\b/iu.test(content)) {
      continue;
    }

    const checkedMatch = /^\[[xX]\]\s*#(\d+)/u.exec(content);
    if (checkedMatch && childSet.has(Number(checkedMatch[1]))) {
      hasCheckedChildItem = true;
    }

    for (const ref of content.matchAll(/#(\d+)/gu)) {
      const num = Number(ref[1]);
      if (childSet.has(num)) {
        referencedChildren.add(num);
      }
    }
  }

  return hasCheckedChildItem || referencedChildren.size >= 2;
}

function quoteLine(line: string) {
  const text = line.trim();
  return text.length > 120 ? `${text.slice(0, 120)}...` : text;
}

export function runProseLinkageDetector(tree: Tree): CheckResult {
  const errors: CheckError[] = [];
  const parentByChild = new Map<number, Set<number>>();

  for (const edge of tree.edges) {
    if (!parentByChild.has(edge.child)) {
      parentByChild.set(edge.child, new Set());
    }
    parentByChild.get(edge.child)!.add(edge.parent);
  }

  for (const issue of tree.issues) {
    for (const { re, hint } of FORBIDDEN_PROSE_PATTERNS) {
      const match = re.exec(issue.body);
      if (match) {
        errors.push({
          code: "forbidden_prose_linkage",
          issue: issue.number,
          message: `Issue body line "${quoteLine(match[0])}" is forbidden prose linkage. ${hint}`,
        });
      }
    }

    if (hasDuplicateChildChecklist(issue)) {
      errors.push({
        code: "duplicate_child_checklist",
        issue: issue.number,
        message: `Parent body #${issue.number} duplicates the child checklist (list items reference two or more of its own sub-issues, or carry a checked child item). Forbidden by SUBISSUE-LEAN-BODY-NO-DUPLICATE.`,
      });
    }

    for (const child of issue.children) {
      const childIssue = tree.byNumber.get(child);
      if (!childIssue) {
        errors.push({
          code: "missing_child_issue",
          issue: issue.number,
          message: `Sub-issue link references #${child}, but that issue is missing from the tree payload.`,
        });
        continue;
      }
      const parentSet = parentByChild.get(child) ?? new Set();
      if (!parentSet.has(issue.number)) {
        errors.push({
          code: "missing_sub_issue_link",
          issue: issue.number,
          message: `Expected API sub-issue link #${issue.number} -> #${child} is missing.`,
        });
      }

      if (Number.isInteger(childIssue.parentNumber) && childIssue.parentNumber !== issue.number) {
        errors.push({
          code: "parent_mismatch",
          issue: child,
          message: `Child issue #${child} declares parent #${childIssue.parentNumber}, not #${issue.number}.`,
        });
      }
    }
  }

  return {
    checker: "prose-linkage-detector",
    ok: errors.length === 0,
    errors,
  };
}

const SHELL: CommandShell<CheckerOptions, CheckResult> = {
  ...CHECKER_SHELL,
  usage: `${USAGE}\n`,
  parse: (argv) => parseCheckerCliArgs(argv, USAGE, "prose-linkage-detector"),
  operate: async (options) => runProseLinkageDetector(await loadTreeFromInput(options.input)),
};

export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
