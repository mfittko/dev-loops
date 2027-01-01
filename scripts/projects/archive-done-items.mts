#!/usr/bin/env node
import { isDirectCliRun } from "../_core-helpers.mts";
import { parseCommandArgs } from "../_cli-primitives.mts";
import { resolveSettings, resolveProjectSelector, applyDevloopsBoard } from "./_resolve-project.mts";
import { resolveRepoRoot } from "../lib/repo-root.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, formatCodedError, runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import { loadStateColumnMap, LOGICAL_COLUMN } from "@dev-loops/core/loop/queue-board-sync";
import { repoSlugEquals } from "@dev-loops/core/github/repo-slug";
import { validateProjectsRepo, extractStatus, resolveBoardProject, classifyQueueExitCode, openBoard, boardWire, writtenData, resolveBoardColumnNames } from "@dev-loops/core/projects/projects-access";

const USAGE = `Usage: dev-loops queue archive-done --repo <owner/name> [--project <number|id|board-uri>] [--older-than <duration>] [--dry-run]
       (dev-loops project archive-done … is a back-compat alias)

Archive GitHub Projects V2 items whose issue/PR has been closed for at least the
given duration. Operator-triggered (no webhooks). Uses archiveProjectV2Item.

Options:
  --repo <owner/name>                 Required. Repository to scope the project search.
  --project <number|id|board-uri>     Project number, node ID, or board URI
                                      (e.g. https://github.com/users/me/projects/3).
                                      When omitted, resolved from .devloops
                                      tracker.board number / title.
  --older-than <duration>             Closed-for threshold. Format: <n><unit> where unit is
                                      h (hours), d (days), or w (weeks). Default resolves
                                      from .devloops queue.archiveOlderThanDays, else 7d.
  --dry-run                           Print the intended archive mutation(s) without executing.
  --help, -h                          Show this help.

Output (stdout):
  JSON: { ok: true, olderThan, scanned, archivable, archived: [{ itemId, issueNumber, prNumber, closedAt }] }
  dry-run: { ok: true, dryRun: true, olderThan, scanned, archivable, mutations: [{ query, variables }] }
  (scanned = all repo board items; archivable = items selected for archival)

${JQ_OUTPUT_USAGE}

Exit codes:
  0 — success
  1 — usage or argument error
  2 — GitHub API error / invalid --jq filter / malformed .devloops (CONFIG_ERROR)
  3 — project not found
`.trim();

interface Args extends OutputOptions {
  repo?: string;
  project?: string;
  projectTitle?: string;
  olderThan?: string;
  olderThanDefault?: string;
  dryRun?: boolean;
  now?: number;
}

interface Seams {
  cwd?: string;
}

/** The fields of a board item node that the selection reads. */
interface ItemNode {
  id: string;
  isArchived?: boolean;
  content?: { __typename: string; number: number; closed?: boolean; closedAt?: string | null; repository?: { nameWithOwner?: string } } | null;
  fieldValues?: unknown;
}

interface ArchiveItem {
  id?: string;
  isArchived?: boolean;
  status?: string | null;
  content?: { __typename?: string; number?: number; closed?: boolean; closedAt?: string | null } | null;
}

const OPTIONS: Record<string, OptionSpec> = {
  ...COMMAND_OPTIONS,
  repo: { type: "string" },
  project: { type: "string" },
  "older-than": { type: "string" },
  "dry-run": { type: "boolean", inline: "refuse" },
};

function parseCliArgs(argv: string[]): Args {
  const parseError = (message: string) => Object.assign(new Error(message), { code: "INVALID_ARGS", usage: USAGE });
  return parseCommandArgs<Args>(argv, OPTIONS, parseError);
}

// ── Validation ───────────────────────────────────────────────────────────

const DURATION_RE = /^(\d+)(h|d|w)$/;
const UNIT_MS: Record<string, number> = {
  h: 60 * 60 * 1000,
  d: 24 * 60 * 60 * 1000,
  w: 7 * 24 * 60 * 60 * 1000,
};

function parseDuration(raw: unknown) {
  if (!raw || typeof raw !== "string") {
    throw Object.assign(new Error(`--older-than must be <n>(h|d|w), got "${raw}"`), { code: "INVALID_DURATION" });
  }
  const m = DURATION_RE.exec(raw.trim());
  if (!m) {
    throw Object.assign(new Error(`--older-than must be <n>(h|d|w), got "${raw}"`), { code: "INVALID_DURATION" });
  }
  const n = Number(m[1]);
  if (!Number.isInteger(n) || n <= 0) {
    throw Object.assign(new Error(`--older-than must be a positive amount, got "${raw}"`), { code: "INVALID_DURATION" });
  }
  return n * UNIT_MS[m[2]];
}

// Normalize a raw GraphQL item node into the shape selectArchivable expects.
function normalizeItem(node: ItemNode) {
  return {
    id: node.id,
    isArchived: Boolean(node.isArchived),
    status: extractStatus(node),
    content: node.content
      ? {
          __typename: node.content.__typename,
          number: node.content.number,
          closed: Boolean(node.content.closed),
          closedAt: node.content.closedAt ?? null,
          repository: node.content.repository,
        }
      : null,
  };
}

// ── Selection logic (pure) ────────────────────────────────────────────────

// Select items whose issue/PR is closed and has been closed for >= olderThanMs.
// `doneColumn` defaults to the literal "Done" for direct/pure-unit callers;
// main() always passes the configured column name.
function selectArchivable<T extends ArchiveItem>(items: T[], { now, olderThanMs, doneColumn = "Done" }: { now: number; olderThanMs: number; doneColumn?: string }) {
  return items.filter((it) => {
    if (it.isArchived) return false;
    // Only archive items in the Done column — a closed issue/PR parked in
    // another column (Backlog/Next Up/In Progress) must be left untouched.
    if (it.status !== doneColumn) return false;
    const c = it.content;
    if (!c || !c.closed || !c.closedAt) return false;
    const closedAtMs = Date.parse(c.closedAt);
    if (Number.isNaN(closedAtMs)) return false;
    return now - closedAtMs >= olderThanMs;
  });
}

// ── Main logic ──────────────────────────────────────────────────────────

async function main(args: Args, { env = process.env, cwd = process.cwd() }: { env?: NodeJS.ProcessEnv; cwd?: string } = {}) {
  const repo = validateProjectsRepo(args.repo);
  // Resolve the done column name through the SAME statusColumns mapping
  // board-sync uses: a repo that renamed Done gets its
  // configured column matched here, not the literal default. Fail CLOSED on a
  // malformed `.devloops` — never silently archive against the literal "Done"
  // and risk archiving nothing on a renamed/stale column.
  const { columnNames, error: configError } = loadStateColumnMap(cwd);
  if (configError) {
    throw Object.assign(
      new Error(`could not resolve done column (config read/parse error: ${configError})`),
      { code: "CONFIG_ERROR" },
    );
  }
  const [owner] = repo.split("/");
  // Board: explicit --project ref wins; otherwise resolve by board title from
  // .devloops (passed in as args.projectTitle by runCli). Fail closed if neither.
  const selector = resolveProjectSelector(args);
  const olderThanRaw = args.olderThan ?? args.olderThanDefault ?? "7d";
  const olderThanMs = parseDuration(olderThanRaw);
  const now = args.now ?? Date.now();

  const client = await openBoard({ env });
  const project = await resolveBoardProject({ owner, selector, client });

  const rawItems = await boardWire.listArchiveItems(client, project.id);
  // Only consider items whose content belongs to the target repo (single-repo scope).
  const repoItems = rawItems
    .filter((n) => n.content && repoSlugEquals(n.content.repository?.nameWithOwner, repo))
    .map(normalizeItem);

  const resolved = await resolveBoardColumnNames({ statuses: repoItems.map((it) => it.status), columnNames, owner, selector, env });
  const archivable = selectArchivable(repoItems, { now, olderThanMs, doneColumn: resolved[LOGICAL_COLUMN.DONE] });

  const mutations = archivable.map((it) => boardWire.archiveItemMutation(project.id, it.id));

  if (args.dryRun) {
    return {
      ok: true,
      dryRun: true,
      olderThan: olderThanRaw,
      scanned: repoItems.length,
      archivable: archivable.length,
      mutations,
    };
  }

  const archived: { itemId: string; issueNumber: number | null; prNumber: number | null; closedAt: string | null }[] = [];
  for (const it of archivable) {
    const data = writtenData(await boardWire.sendBoardMutation(client, boardWire.archiveItemMutation(project.id, it.id)));
    if (!data?.archiveProjectV2Item?.item) {
      throw Object.assign(new Error(`Failed to archive item ${it.id}`), { code: "MUTATION_FAILED" });
    }
    archived.push({
      itemId: it.id,
      // selectArchivable keeps only items with a closed content.
      issueNumber: it.content!.__typename === "Issue" ? it.content!.number : null,
      prNumber: it.content!.__typename === "PullRequest" ? it.content!.number : null,
      closedAt: it.content!.closedAt,
    });
  }

  return {
    ok: true,
    olderThan: olderThanRaw,
    scanned: repoItems.length,
    archivable: archivable.length,
    archived,
  };
}

// ── CLI entrypoint ──────────────────────────────────────────────────────

async function operate(args: Args, { env, cwd: start = process.cwd() }: CommandContext & Seams) {
  const cwd = resolveRepoRoot(start);
  // Resolve board + threshold defaults from .devloops when the flags are absent.
  // Precedence: explicit --project flag > tracker.board.number/title.
  //             explicit --older-than flag > queue.archiveOlderThanDays > 7d.
  await applyDevloopsBoard(args, cwd, undefined);
  const settings = resolveSettings(cwd);
  if (args.olderThan === undefined && settings && "olderThanDays" in settings && settings.olderThanDays) {
    args.olderThanDefault = `${settings.olderThanDays}d`;
  }

  return main(args, { env, cwd });
}

const SHELL: CommandShell<Args, Awaited<ReturnType<typeof main>>, Seams> = { usage: USAGE, parse: parseCliArgs, operate, formatError: formatCodedError, errorExit: classifyQueueExitCode, strictPaths: false };

async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { main, parseCliArgs, parseDuration, selectArchivable, resolveSettings, runCli };
