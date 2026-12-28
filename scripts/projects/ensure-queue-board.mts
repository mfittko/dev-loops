#!/usr/bin/env node
import { parseArgs } from "node:util";
import { formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { requireTokenValue } from "../_cli-primitives.mts";
import { resolveSettings } from "./_resolve-project.mts";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken, preflightFieldsSpec, preflightJqFilter } from "../lib/jq-output.mts";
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

function parseCliArgs(argv) {
  const parseError = (message) => Object.assign(new Error(message), { usage: USAGE });
  const args = {};
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      repo: { type: "string" },
      project: { type: "string" },
      title: { type: "string" },
      "link-repo": { type: "string" },
      "repair-rename": { type: "boolean" },
      help: { type: "boolean", short: "h" },
      ...JQ_OUTPUT_PARSE_OPTIONS,
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });

  for (const token of tokens) {
    if (token.kind === "positional") {
      throw parseError(`Unexpected argument: ${token.value}`);
    }
    if (token.kind !== "option") {
      continue;
    }
    switch (token.name) {
      case "help":
        if (token.value !== undefined) {
          throw parseError(`Unknown flag: ${token.rawName}=${token.value}`);
        }
        args.help = true;
        break;
      case "repo":
        args.repo = requireTokenValue(token, parseError, { flagPattern: /^-/u });
        break;
      case "project": {
        const raw = requireTokenValue(token, parseError, { flagPattern: /^-/u });
        const num = Number(raw);
        if (!Number.isInteger(num) || num <= 0) {
          throw parseError(`--project must be a positive integer, got "${raw}"`);
        }
        args.project = num;
        break;
      }
      case "title":
        args.title = requireTokenValue(token, parseError, { flagPattern: /^-/u });
        break;
      case "link-repo":
        args.linkRepo = requireTokenValue(token, parseError, { flagPattern: /^-/u });
        break;
      case "repair-rename":
        if (token.value !== undefined) {
          throw parseError(`Unknown flag: ${token.rawName}=${token.value}`);
        }
        args.repairRename = true;
        break;
      default: {
        if (matchJqOutputToken(token, args, (t) => requireTokenValue(t, parseError, { flagPattern: /^-/u }))) break;
        throw parseError(`Unknown flag: ${token.rawName}`);
      }
    }
  }
  return args;
}
// ── Validation ───────────────────────────────────────────────────────────

// Strict owner/name validation is shared (validateProjectsRepo); ensure keeps
// its caller-specific error presentation by re-attaching its own `usage` to the
// INVALID_REPO error. Same message and code as the shared owner, plus usage.
function validateRepo(repo) {
  try {
    return validateProjectsRepo(repo);
  } catch (err) {
    if (err && err.code === "INVALID_REPO" && err.usage === undefined) err.usage = USAGE;
    throw err;
  }
}

// ── Repository ID resolution ─────────────────────────────────────────────

async function resolveRepoId(slug, client) {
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
const send = async (client, mutation, created) => writtenData(await boardWire.sendBoardMutation(client, mutation), `run \`queue ensure${created ? " --repair-rename" : ""}\` again, because it reads the board before it writes`);


// ── Column rename/reconcile helpers ──────────────────────────────────────

function normalizeOptionName(name) {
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

function buildOptionInput(option: any, columns: SetupColumn[]) {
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

function classifyOptions(existingOptions: any[], repairRename: boolean, columns: SetupColumn[]) {
  // Each wanted name is equivalent to its default and old names. A wanted name itself wins, then the
  // earlier column.
  const equivalents = new Map();
  for (const c of columns) equivalents.set(normalizeOptionName(c.name), c.name);
  for (const c of columns) {
    for (const name of c.names.map(normalizeOptionName)) if (!equivalents.has(name)) equivalents.set(name, c.name);
  }
  const toInput = (option) => buildOptionInput(option, columns);
  const exactPresent = new Set(existingOptions.map((o) => o.name));
  const candidates = [];
  const conflicts = [];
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
    const appliedRenames = [];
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
  fieldId,
  existingOptions,
  repairRename,
  client,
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
    const rank = (option) => {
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

const EMPTY_REPAIRS = Object.freeze({ additive: [], renameCandidates: [], renamesApplied: [], conflicts: [] });

// ── Exit code classification ────────────────────────────────────────────

function classifyExitCode(err) {
  if (err.code === "INVALID_REPO" || err.code === "INVALID_PROJECT") return 1;
  return 2;
}

// ── Main logic ──────────────────────────────────────────────────────────

async function main(args, { env = process.env, cwd = null }: any = {}) {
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
  const link = async (proj) => {
    if (!linkRepo) return null;
    const repoId = await resolveRepoId(linkRepo, client);
    await send(client, boardWire.linkProjectMutation(proj.id, repoId), created);
    return linkRepo;
  };
  const report = (proj, statusFieldId, linkedRepo, repairs) => ({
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

async function runCli(argv, { stdout = process.stdout, stderr = process.stderr, env = process.env, cwd = process.cwd() } = {}) {
  let args;
  try {
    args = parseCliArgs(argv);
  } catch (err) {
    stderr.write(`${formatCliError(err)}\n`);
    process.exitCode = 1;
    return;
  }
  if (args.help) {
    stdout.write(USAGE);
    return;
  }
  const outputError = preflightFieldsSpec(args.fields, { jq: args.jq, silent: args.silent, stderr }) ?? preflightJqFilter(args.jq, { stderr });
  if (outputError !== undefined) {
    process.exitCode = outputError;
    return;
  }

  // Settings-based fallback for --project and --title
  const settings = resolveSettings(cwd);
  if (args.project === undefined && settings?.project) {
    args.project = settings.project;
  }
  if (args.title === undefined && settings?.title) {
    args.title = settings.title;
  }

  try {
    const result = await main(args, { env, cwd });
    process.exitCode = emitResult(result, { jq: args.jq, silent: args.silent, fields: args.fields, stdout, stderr });
  } catch (err) {
    stderr.write(`${formatCliError(err)}\n`);
    process.exitCode = classifyExitCode(err);
  }
}

if (isDirectCliRun(import.meta.url)) {
  runCli(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${formatCliError(error)}\n`);
    process.exitCode = 2;
  });
}

export { main, resolveSettings };
