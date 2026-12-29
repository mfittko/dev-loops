// The builder and the writer of a startable spike findings artifact.
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { SPIKE_FILE_EXPLORATION_SECTIONS } from "./_spike-file-validator.mts";

// Placeholder bodies the operator fills in during the spike. Non-empty so the
// exploration scaffold validates; explicitly marked TBD so they are obviously
// stubs, not findings. (`Recommendation` is intentionally omitted — it is the
// exit marker, written when the spike concludes.)
const PLACEHOLDER = "TBD — filled in during the spike.";

// Pure builder: question text -> a findings-artifact markdown body carrying the
// exploration scaffold. Question gets the operator's text; Approach/Findings get
// non-empty placeholder bodies so the exploration scaffold validates. A caller
// that already holds findings (the usability judge) seeds them.
export function buildSpikeScaffold(question: unknown, findings?: string) {
  const trimmed = String(question ?? "").trim();
  if (trimmed.length === 0) {
    throw Object.assign(new Error("--question must be non-empty"), { code: "INVALID_ARGS" });
  }
  const bodies: Record<string, string> = { Question: trimmed, Approach: PLACEHOLDER, Findings: findings || PLACEHOLDER };
  const sections = SPIKE_FILE_EXPLORATION_SECTIONS.map(
    (heading) => `## ${heading}\n\n${bodies[heading]}\n`,
  );
  return `# Spike\n\n${sections.join("\n")}`;
}

export interface SpikeScaffoldArgs {
  question?: string;
  out?: string;
  findings?: string;
}

/** `usage` is the usage text of the calling command; its errors carry it. */
export async function scaffoldSpikeFile(args: SpikeScaffoldArgs, { writeFileImpl = writeFile, mkdirImpl = mkdir, usage = undefined as string | undefined } = {}) {
  if (!args.question) {
    throw Object.assign(new Error("--question is required"), { usage, code: "INVALID_ARGS" });
  }
  if (!args.out) {
    throw Object.assign(new Error("--out is required"), { usage, code: "INVALID_ARGS" });
  }
  const body = buildSpikeScaffold(args.question, args.findings);
  const outPath = path.resolve(args.out);
  await mkdirImpl(path.dirname(outPath), { recursive: true });
  // Fail closed on an existing file: the slash-command picks a fresh path and
  // must never clobber a spike already in progress. `wx` makes write+exclusive
  // atomic, so a concurrent create still loses (no overwrite).
  try {
    await writeFileImpl(outPath, body, { encoding: "utf8", flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
      throw Object.assign(new Error(`--out already exists, refusing to overwrite: ${outPath}`), {
        usage,
        code: "INVALID_ARGS",
      });
    }
    throw err;
  }
  return { ok: true, path: outPath, question: String(args.question).trim() };
}
