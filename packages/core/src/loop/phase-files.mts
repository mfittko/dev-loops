import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { parseCliTokens } from "../cli/primitives.mts";

interface PhaseManifest {
  phase: string;
  status: string;
  startedAt: string;
  completedAt: string;
  nextPhase: string;
  validation: Record<string, string>;
  artifacts: string[];
  subagents: string[];
  decisions: string[];
  notes: string[];
}

interface PhaseEntry {
  phase: string;
  status?: string;
  manifestPath?: string;
  updatedAt?: string;
}

export function createDefaultPhaseManifest(phase: string): PhaseManifest {
  return {
    phase,
    status: "not-started",
    startedAt: "",
    completedAt: "",
    nextPhase: "",
    validation: {
      check: "not-run",
      test: "not-run",
      coverage: "not-run",
    },
    artifacts: [],
    subagents: [],
    decisions: [],
    notes: [],
  };
}

export function createDefaultPhaseIndex(): { phases: PhaseEntry[] } {
  return {
    phases: [],
  };
}

export function normalizePhaseName(phase: unknown): string {
  if (typeof phase !== "string" || !/^phase-\d+$/.test(phase)) {
    throw new Error(`phase must match phase-<number>, received ${phase}`);
  }

  return phase;
}

export function uniqueSortedStrings(values: unknown[]): string[] {
  // The filter keeps strings only.
  return [...new Set(values.filter((value) => typeof value === "string" && value.length > 0) as string[])].sort();
}

export async function readJsonIfExists(filePath: string): Promise<any> {
  try {
    const content = await readFile(filePath, "utf8");
    return JSON.parse(content);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return undefined;
    }

    throw error;
  }
}

export async function writeJson(filePath: string, value: unknown) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

export function buildPhasePaths(projectRoot: string, phase: unknown) {
  const normalizedPhase = normalizePhaseName(phase);
  const phasesRoot = path.join(projectRoot, "tmp", "phases");
  const phaseDir = path.join(phasesRoot, normalizedPhase);
  const docsPhasesRoot = path.join(projectRoot, "docs", "phases");

  return {
    projectRoot,
    phasesRoot,
    phase: normalizedPhase,
    phaseDir,
    docsPhasesRoot,
    phasePlanPath: path.join(docsPhasesRoot, `${normalizedPhase}.md`),
    manifestPath: path.join(phaseDir, "manifest.json"),
    indexPath: path.join(phasesRoot, "index.json"),
    bashExitOnePath: path.join(phaseDir, "bash-exit-1.jsonl"),
  };
}

export function applyManifestPatch(manifest: any, patch: any = {}): any {
  const next = {
    ...manifest,
    ...patch,
    validation: {
      ...manifest.validation,
      ...(patch.validation ?? {}),
    },
  };

  next.artifacts = uniqueSortedStrings([...(manifest.artifacts ?? []), ...(patch.artifacts ?? [])]);
  next.subagents = uniqueSortedStrings([...(manifest.subagents ?? []), ...(patch.subagents ?? [])]);
  next.decisions = uniqueSortedStrings([...(manifest.decisions ?? []), ...(patch.decisions ?? [])]);
  next.notes = uniqueSortedStrings([...(manifest.notes ?? []), ...(patch.notes ?? [])]);

  return next;
}

export function upsertPhaseIndex(index: any, phaseEntry: PhaseEntry): { phases: PhaseEntry[] } {
  const phases: PhaseEntry[] = Array.isArray(index?.phases) ? [...index.phases] : [];
  const existingIndex = phases.findIndex((entry) => entry.phase === phaseEntry.phase);

  if (existingIndex >= 0) {
    phases[existingIndex] = {
      ...phases[existingIndex],
      ...phaseEntry,
    };
  } else {
    phases.push(phaseEntry);
  }

  phases.sort((left, right) => left.phase.localeCompare(right.phase, undefined, { numeric: true }));
  return { phases };
}

export async function ensurePhaseFiles(projectRoot: string, phase: unknown, patch: unknown = {}) {
  const paths = buildPhasePaths(projectRoot, phase);
  await mkdir(paths.phaseDir, { recursive: true });

  const currentManifest = (await readJsonIfExists(paths.manifestPath)) ?? createDefaultPhaseManifest(paths.phase);
  const nextManifest = applyManifestPatch(currentManifest, patch);
  await writeJson(paths.manifestPath, nextManifest);

  const currentIndex = (await readJsonIfExists(paths.indexPath)) ?? createDefaultPhaseIndex();
  const nextIndex = upsertPhaseIndex(currentIndex, {
    phase: paths.phase,
    status: nextManifest.status,
    manifestPath: path.relative(projectRoot, paths.manifestPath),
    updatedAt: new Date().toISOString(),
  });
  await writeJson(paths.indexPath, nextIndex);

  return {
    paths,
    manifest: nextManifest,
    index: nextIndex,
  };
}

export function parseCliArgs(argv: string[]) {
  const { values } = parseCliTokens(argv, {
    "project-root": { type: "string" },
    phase: { type: "string" },
    patch: { type: "string" },
  });

  const options = {
    projectRoot: values.has("project-root") ? values.get("project-root") : process.cwd(),
    phase: values.get("phase"),
    patch: values.has("patch") ? JSON.parse(values.get("patch")) : {},
  };

  if (!options.phase) {
    throw new Error("Missing required --phase <phase-name> argument");
  }

  return options;
}

export async function runCli(argv = process.argv.slice(2), stdout = process.stdout) {
  const options = parseCliArgs(argv);
  const result = await ensurePhaseFiles(options.projectRoot, options.phase, options.patch);
  stdout.write(`${JSON.stringify({ ok: true, ...result.paths })}\n`);
}
