#!/usr/bin/env node
import { formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parseCommandArgs } from "../_cli-primitives.mts";
import { requireDevloopsSettings } from "@dev-loops/core/projects/resolve-project";
import { resolveSettings } from "./_resolve-project.mts";
import { resolveRepoRoot } from "../lib/repo-root.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import { validateProjectsRepo, discoverProjects, openBoard, resolveBoardOwner, boardWire, writtenData } from "@dev-loops/core/projects/projects-access";
import { BOARD_COLUMNS, loadStateColumnMap, type BoardColumnKey } from "@dev-loops/core/projects/board-columns";

const USAGE = `Usage: dev-loops queue ensure --repo <owner/name> [--project <number>] [--title <title>] [--link-repo <owner/name>] [--repair-rename]
       (dev-loops project ensure … is a back-compat alias)

--repair-rename    Rename semantically equivalent Status columns to the standard names
                   (e.g. "Ready" -> "Next Up"). Without this flag the helper only
                   reports rename candidates and leaves existing columns untouched.
                   A board that this run creates needs no flag: the helper reuses its
                   built-in Status field and renames and orders the columns.

Idempotent bootstrap for a GitHub Projects V2 board used as the dev-loop queue.

Creates the project board if it doesn't exist, ensures a Status field with
standard columns (Backlog, Next Up, In Progress, Done). A name in the .devloops
queue.statusColumns wins over the standard name. A configured Ready for Review
column (queue.statusColumns.ready_for_review, other than the In Progress name)
is created too. Exits clean if the board and Status field already exist.

When --link-repo is provided, links the project to the given repository after creation.

When --project is not provided, resolves from .devloops at repo root
tracker.board.number or tracker.board.title.

Output (stdout):
  JSON: { ok: true, project: { id, number, title, url, statusFieldId, linkedRepo } }

${JQ_OUTPUT_USAGE}

Exit codes:
  0 — board exists or was created successfully (idempotent)
  1 — usage or argument error
  2 — GitHub API error / invalid --jq filter / malformed .devloops (CONFIG_ERROR)
`;

interface Args extends OutputOptions {
  repo?: string;
  project?: number;
  title?: string;
  linkRepo?: string;
  repairRename?: boolean;
}

interface Seams {
  cwd?: string;
}

type Client = Awaited<ReturnType<typeof openBoard>>;
type Mutation = ReturnType<typeof boardWire.linkProjectMutation>;
interface FieldOption { id?: string; name: string; color?: string; description?: string }
interface ProjectRef { id: string; number?: number; title?: string; url?: string }
type Repairs = {
  additive: string[];
  renameCandidates: { from: string; to: string }[];
  renamesApplied: { from: string; to: string }[];
  conflicts: { option: string; reason: string }[];
};

const OPTIONS: Record<string, OptionSpec> = {
  ...COMMAND_OPTIONS,
  repo: { type: "string" },
  project: { type: "string", integer: 1 },
  title: { type: "string" },
  "link-repo": { type: "string" },
  "repair-rename": { type: "boolean", inline: "refuse" },
};

function parseCliArgs(argv: string[]): Args {
  const parseError = (message: string) => Object.assign(new Error(message), { usage: USAGE });
  return parseCommandArgs<Args>(argv, OPTIONS, parseError);
}
// ── Validation ───────────────────────────────────────────────────────────

// Strict owner/name validation is shared (validateProjectsRepo); ensure keeps
// its caller-specific error presentation by re-attaching its own `usage` to the
// INVALID_REPO error. Same message and code as the shared owner, plus usage.
function validateRepo(repo: string | undefined) {
  try {
    return validateProjectsRepo(repo);
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "INVALID_REPO" && !("usage" in err && err.usage !== undefined)) Object.assign(err, { usage: USAGE });
    throw err;
  }
}

// ── Repository ID resolution ─────────────────────────────────────────────

async function resolveRepoId(slug: string, client: Client) {
  const [owner, name] = slug.split("/");
  const id = await boardWire.getRepositoryId(client, { owner, name });
  if (!id) {
    throw Object.assign(
      new Error(`Could not resolve repository ID for "${slug}"`),
      { code: "NO_REPO_ID" },
    );
  }
  return id;
}

// `queue list` shows none of the writes of this command; a second run reads the board first.
// A second run finds a new board by title as an existing one, so only `--repair-rename` renames its columns.
const send = async (client: Client, mutation: Mutation, created: boolean) => writtenData(await boardWire.sendBoardMutation(client, mutation), `run \`queue ensure${created ? " --repair-rename" : ""}\` again, because it reads the board before it writes`);


// ── Column rename/reconcile helpers ──────────────────────────────────────

function normalizeOptionName(name: string) {
  return name.trim().toLowerCase().replace(/\s+/g, " ");
}

// The columns that setup wants on a board, in board order: the names of the settings over the table's.
// Columns that share a name are one column (Ready for Review is In Progress unless configured).
interface SetupColumn { name: string; color: string; description: string; names: string[] }

function boardColumns(columnNames: Record<string, string> = {}): SetupColumn[] {
  const columns: SetupColumn[] = [];
  // The configured On hold column is its own column, never an old name of another.
  const onHold = columnNames.on_hold && normalizeOptionName(columnNames.on_hold);
  for (const key of Object.keys(BOARD_COLUMNS) as BoardColumnKey[]) {
    const { name, color, oldNames } = BOARD_COLUMNS[key];
    const wanted = columnNames[key] ?? name;
    // Without a setting it shares In Progress, which a renamed In Progress must not leave behind as its own column.
    if (key === "ready_for_review" && wanted === name) continue;
    if (!columns.some((c) => c.name === wanted)) columns.push({ name: wanted, color, description: "", names: [name, ...oldNames].filter((alias) => normalizeOptionName(alias) !== onHold) });
  }
  return columns;
}

function buildOptionInput(option: FieldOption, columns: SetupColumn[]) {
  const standard = columns.find((c) => c.name === option.name);
  // The `id` keeps item Status values through an update.
  return {
    name: option.name,
    color: option.color ?? standard?.color ?? "GRAY",
    description: option.description ?? "",
    ...(option.id ? { id: option.id } : {}),
  };
}

const addedColumns = (columns: SetupColumn[], covered: Set<string>) => columns
  .filter((c) => !covered.has(c.name))
  .map(({ name, color, description }) => ({ name, color, description }));

function classifyOptions(existingOptions: FieldOption[], repairRename: boolean, columns: SetupColumn[]) {
  // Each wanted name is equivalent to its default and old names. A wanted name itself wins, then the
  // earlier column.
  const equivalents = new Map();
  for (const c of columns) equivalents.set(normalizeOptionName(c.name), c.name);
  for (const c of columns) {
    for (const name of c.names.map(normalizeOptionName)) if (!equivalents.has(name)) equivalents.set(name, c.name);
  }
  const toInput = (option: FieldOption) => buildOptionInput(option, columns);
  const exactPresent = new Set(existingOptions.map((o) => o.name));
  const candidates: { optionId?: string; from: string; to: string }[] = [];
  const conflicts: Repairs["conflicts"] = [];
  const seenCandidateStandard = new Map(); // standard -> option name

  for (const option of existingOptions) {
    const standard = equivalents.get(normalizeOptionName(option.name));
    if (!standard) continue;

    // Exact standard columns are not drift; skip them.
    if (option.name === standard) continue;

    if (exactPresent.has(standard)) {
      conflicts.push({
        option: option.name,
        reason: `Equivalent "${option.name}" maps to "${standard}", but the exact standard column already exists.`,
      });
      continue;
    }

    if (seenCandidateStandard.has(standard)) {
      conflicts.push({
        option: option.name,
        reason: `Multiple columns map to "${standard}": "${seenCandidateStandard.get(standard)}" and "${option.name}".`,
      });
      continue;
    }

    seenCandidateStandard.set(standard, option.name);
    candidates.push({
      optionId: option.id,
      from: option.name,
      to: standard,
    });
  }

  const candidateTargets = new Set(candidates.map((c) => c.to));

  if (repairRename && conflicts.length === 0) {
    const appliedRenames: Repairs["renamesApplied"] = [];
    const renamedOptions = existingOptions.map((option) => {
      const candidate = candidates.find((c) => c.optionId === option.id);
      if (!candidate) return toInput(option);
      appliedRenames.push({ from: candidate.from, to: candidate.to });
      return {
        ...toInput(option),
        name: candidate.to,
        color: columns.find((c) => c.name === candidate.to)?.color ?? "GRAY",
      };
    });

    const coveredStandards = new Set([...exactPresent, ...appliedRenames.map((r) => r.to)]);
    const additiveMissing = addedColumns(columns, coveredStandards);

    return {
      options: [...renamedOptions, ...additiveMissing],
      repairs: {
        additive: additiveMissing.map((c) => c.name),
        renameCandidates: [],
        renamesApplied: appliedRenames,
        conflicts: [],
      },
    };
  }

  const coveredStandards = new Set([...exactPresent, ...candidateTargets]);
  const additiveMissing = addedColumns(columns, coveredStandards);

  return {
    options: [
      ...existingOptions.map(toInput),
      ...additiveMissing,
    ],
    repairs: {
      additive: additiveMissing.map((c) => c.name),
      renameCandidates: candidates.map((c) => ({ from: c.from, to: c.to })),
      renamesApplied: [],
      conflicts,
    },
  };
}

async function classifyAndRepairColumns(
  fieldId: string,
  existingOptions: FieldOption[],
  repairRename: boolean,
  client: Client,
  { sortStandard = false, columns = boardColumns() } = {},
) {
  const classification = classifyOptions(existingOptions, repairRename, columns);

  const willRename = classification.repairs.renamesApplied.length > 0;
  const willAdd = classification.repairs.additive.length > 0;

  if (!willRename && !willAdd) {
    return { options: existingOptions, repairs: classification.repairs };
  }

  // When conflicts are present, do not mutate the field; surface the conflict.
  if (classification.repairs.conflicts.length > 0) {
    return { options: existingOptions, repairs: classification.repairs };
  }

  if (sortStandard) {
    // Standard columns in their canonical order; unrecognized ones stay at the end.
    const rank = (option: { name: string }) => {
      const index = columns.findIndex((c) => c.name === option.name);
      return index === -1 ? columns.length : index;
    };
    classification.options.sort((a, b) => rank(a) - rank(b));
  }

  // `sortStandard` is set only for a board that this run created.
  const data = await send(client, boardWire.updateFieldMutation(fieldId, classification.options), sortStandard);

  const updatedField = data?.updateProjectV2Field?.projectV2Field;
  if (!updatedField) {
    throw Object.assign(
      new Error("Failed to update Status field with column repairs"),
      { code: "UPDATE_FIELD_FAILED" },
    );
  }

  return { options: updatedField.options ?? classification.options, repairs: classification.repairs };
}

// ── Column auto-repair ───────────────────────────────────────────────────

const EMPTY_REPAIRS: Readonly<Repairs> = Object.freeze({ additive: [], renameCandidates: [], renamesApplied: [], conflicts: [] });

// ── Exit code classification ────────────────────────────────────────────

function classifyExitCode(err: unknown) {
  const code = err instanceof Error && "code" in err ? err.code : undefined;
  if (code === "INVALID_REPO" || code === "INVALID_PROJECT") return 1;
  return 2;
}

// ── Main logic ──────────────────────────────────────────────────────────

async function main(args: Args, { env = process.env, cwd = null }: { env?: NodeJS.ProcessEnv; cwd?: string | null } = {}) {
  const repo = validateRepo(args.repo);
  // Names in the settings win. An unreadable file can hide a renamed column, so nothing is created or renamed.
  const { columnNames, error: configError } = cwd ? loadStateColumnMap(cwd) : { columnNames: undefined, error: null };
  if (configError) {
    throw Object.assign(new Error(`could not resolve the column names (config read/parse error: ${configError})`), { code: "CONFIG_ERROR" });
  }
  const columns = boardColumns(columnNames);
  const [owner] = repo.split("/");
  const title = args.title || "Dev Loop Queue"; // explicit default after settings fallback in runCli
  // QUEUE-BOARD-LINKED: default linkRepo to the given repo so every board
  // created/ensured through this wrapper is linked to its repo (a guard present
  // at one entry point but not its siblings). `repo` is already validated above
  // and has exactly owner/name form, so it is safe to reuse here.
  const linkRepo = args.linkRepo || repo;
  if (linkRepo) validateRepo(linkRepo); // validate format early

  // 1. Resolve owner (user or org)
  const client = await openBoard({ env });
  const { id: ownerId, kind: ownerKind } = await resolveBoardOwner(owner, client);

  // 2. Look for existing project
  const projects = await discoverProjects(owner, ownerKind, client);
  let project;
  if (args.project) {
    project = projects.find((p) => p.number === args.project);
    if (!project) {
      throw Object.assign(
        new Error(`Project #${args.project} not found under "${owner}". Use --title to create a new board.`),
        { code: "PROJECT_NOT_FOUND" },
      );
    }
  } else {
    project = projects.find((p) => p.title === title);
  }

  // Link the project to the repo when requested; returns the linked slug or null.
  const link = async (proj: ProjectRef) => {
    if (!linkRepo) return null;
    const repoId = await resolveRepoId(linkRepo, client);
    await send(client, boardWire.linkProjectMutation(proj.id, repoId), created);
    return linkRepo;
  };
  const report = (proj: ProjectRef, statusFieldId: string, linkedRepo: string | null, repairs: Readonly<Repairs>) => ({
    ok: true,
    project: {
      id: proj.id,
      number: proj.number,
      title: proj.title,
      url: proj.url,
      statusFieldId,
      ...(linkedRepo ? { linkedRepo } : {}),
    },
    repairs,
  });

  // 3. Create the project when none exists
  const created = !project;
  if (created) {
    project = (await send(client, boardWire.createProjectMutation(ownerId, title), created))?.createProjectV2?.projectV2;
    if (!project) {
      throw Object.assign(new Error("Failed to create project board"), { code: "CREATE_PROJECT_FAILED" });
    }
  }

  // 4. Verify the Status field (paginated). A new board already has a built-in one.
  const fieldNodes = await boardWire.listProjectFields(client, project.id);
  const statusField = fieldNodes.find(
    (f) => f.name === "Status" && f.options,
  );

  if (statusField) {
    // Always classify drift for the repairs object, then mutate only when authorized.
    // A board that this run created holds no items, so renaming and ordering are safe.
    const { repairs } = await classifyAndRepairColumns(
      statusField.id,
      statusField.options,
      created || (args.repairRename ?? false),
      client,
      { sortStandard: created, columns },
    );
    return report(project, statusField.id, await link(project), repairs);
  }

  // No Status field — create it
  const data = await send(client, boardWire.createFieldMutation(project.id, "Status", columns), created);
  const newField = data?.createProjectV2Field?.projectV2Field;
  if (!newField) {
    throw Object.assign(new Error("Failed to create Status field"), { code: "CREATE_FIELD_FAILED" });
  }
  return report(project, newField.id, await link(project), EMPTY_REPAIRS);
}

// ── CLI entrypoint ──────────────────────────────────────────────────────

async function operate(args: Args, { env, cwd: start = process.cwd() }: CommandContext & Seams) {
  const cwd = resolveRepoRoot(start);
  // Settings-based fallback for --project and --title
  await requireDevloopsSettings(cwd);
  const settings = resolveSettings(cwd);
  if (args.project === undefined && settings && "project" in settings && settings.project) {
    args.project = settings.project as number;
  }
  if (args.title === undefined && settings && "title" in settings && settings.title) {
    args.title = String(settings.title);
  }

  return main(args, { env, cwd });
}

const SHELL: CommandShell<Args, Awaited<ReturnType<typeof main>>, Seams> = { usage: USAGE, parse: parseCliArgs, operate, formatError: formatCliError, errorExit: classifyExitCode, strictPaths: false };

async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { main, resolveSettings, runCli };
