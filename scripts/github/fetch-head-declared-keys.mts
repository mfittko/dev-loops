#!/usr/bin/env node
// Fetches the head-declared-keys artifact uploaded by a pull_request run and prints
// `{"declaredKeys":[...]}` (docs/decisions/0234). Runs trusted default-branch
// code only, on issue_comment events. The artifact is DATA from an untrusted job: it must
// match the PR's current head SHA and the strict schema, otherwise the result is the empty
// set. Every failure prints the empty set and exits 0.
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { parseArgs } from "node:util";
import "@dev-loops/core/config/gh-settings";
import { isDirectCliRun } from "../_core-helpers.mts";
import { readArtifactZip, readArtifacts, readPrHeadSha } from "@dev-loops/core/github/ci-reads";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { parseHeadDeclaredKeys } from "./head-declared-keys-schema.mts";

const execFileAsync = promisify(execFile);
const MAX_ZIP_BYTES = 1024 * 1024;
// One deadline for all GitHub requests of a fetch.
const FETCH_DEADLINE_MS = 60_000;

type Artifact = { id: number; name?: string; expired?: boolean; created_at?: string; workflow_run?: { head_sha?: string } };
type Exec = (file: string, args: string[]) => Promise<Buffer>;

/** Newest non-expired artifact named exactly `head-declared-keys-<sha>` produced by a run at that head, else null. */
export function selectHeadKeysArtifact(artifacts: unknown, headSha: string): Artifact | null {
  const name = `head-declared-keys-${headSha}`;
  const matches = (Array.isArray(artifacts) ? artifacts as Artifact[] : []).filter(
    (a) => a?.name === name && a.expired !== true && a.workflow_run?.head_sha === headSha,
  );
  // Newest created_at first (non-finite last), ties broken on numeric id descending.
  // cast: Date.parse of a missing value gives NaN, which maps to -Infinity.
  const time = (a: Artifact) => { const t = Date.parse(a.created_at as string); return Number.isFinite(t) ? t : -Infinity; };
  matches.sort((a, b) => (time(b) === time(a) ? 0 : time(b) > time(a) ? 1 : -1) || Number(b.id) - Number(a.id));
  return matches[0] ?? null;
}

const defaultExec: Exec = async (file, args) => (await execFileAsync(file, args, { encoding: "buffer", maxBuffer: MAX_ZIP_BYTES })).stdout;

/** Resolve the validated declared-key list; any problem yields []. `exec(file, args)` runs `unzip` and returns stdout as a Buffer. */
export async function fetchHeadDeclaredKeys({ repo, pr, headSha, exec = defaultExec }: { repo: string; pr: number | string; headSha: string; exec?: Exec }): Promise<string[]> {
  let dir;
  try {
    // Validate before the values reach a request path; any mismatch yields the empty set.
    const { owner, name } = parseRepoSlug(repo);
    const slug = `${owner}/${name}`;
    if (slug !== repo || !/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(slug)) return [];
    if (!/^[1-9]\d*$/.test(String(pr)) || !/^[0-9a-f]{40}$/.test(String(headSha))) return [];
    const runtime = { signal: AbortSignal.timeout(FETCH_DEADLINE_MS) };
    if (await readPrHeadSha({ repo: slug, pr }, runtime) !== headSha) return [];
    const artifacts = await readArtifacts({ repo: slug, name: `head-declared-keys-${headSha}` }, runtime);
    const artifact = selectHeadKeysArtifact(artifacts, headSha);
    if (!artifact || !Number.isInteger(artifact.id)) return [];
    dir = await mkdtemp(path.join(os.tmpdir(), "head-declared-keys-"));
    const zip = path.join(dir, "artifact.zip");
    await writeFile(zip, await readArtifactZip({ repo: slug, artifactId: artifact.id, maxBytes: MAX_ZIP_BYTES }, runtime));
    const text = (await exec("unzip", ["-p", zip, "head-declared-keys.json"])).toString("utf8");
    return parseHeadDeclaredKeys(text);
  } catch {
    return [];
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true });
  }
}

const USAGE = "Usage: fetch-head-declared-keys.mjs --repo <owner/name> --pr <number> --head-sha <full sha>";

if (isDirectCliRun(import.meta.url)) {
  if (process.argv.includes("--help")) {
    console.log(USAGE);
    process.exit(0);
  }
  const { values } = parseArgs({
    options: { repo: { type: "string" }, pr: { type: "string" }, "head-sha": { type: "string" } },
    strict: false,
  });
  const declaredKeys = values.repo && values.pr && values["head-sha"]
    ? await fetchHeadDeclaredKeys({ repo: values.repo as string, pr: values.pr as string, headSha: values["head-sha"] as string })
    : [];
  console.log(JSON.stringify({ declaredKeys }));
}
