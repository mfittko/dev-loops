/**
 * The decisions of the Pi entry: facts go in, an answer comes out. The entry files read the facts
 * (files, processes, Pi) and pass them in; this module reads and writes nothing.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { commandContainsGhApiMerge, commandContainsGhPrMerge, explicitRepoProvenForeign, deriveInManagedRepo, extractRepoFlagsFromGhPrMergeSegments, trimToNull, waitUntilProbeCommands } from '@dev-loops/core/loop/bash-command-classify';
import { withHookMarker } from '@dev-loops/core/loop/bash-gate-decisions';

export type PiDenial = { block: true; reason: string };

// Every string under one of `keys`, at any depth (`tasks[].output`, `chain[].cwd`).
function stringsUnder(value: unknown, keys: string[], out: string[] = []): string[] {
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      if (keys.includes(key) && typeof child === 'string') out.push(child);
      else stringsUnder(child, keys, out);
    }
  }
  return out;
}

export type ApprovalDirFacts = {
  cwd: string;
  home: string;
  namesDir: (text: string) => boolean;
  isApprovalPath: (target: string) => boolean;
  recovery: string;
};

// Pi has no PreToolUse approval guard, so a tagged session is kept out of the approval directory here.
export function decideApprovalDirDeny(toolName: string | undefined, input: { command?: unknown; path?: unknown } | undefined, facts: ApprovalDirFacts): PiDenial | undefined {
  const { cwd, home, namesDir, isApprovalPath } = facts;
  let id: string | undefined;
  const command = (toolName === 'bash' || toolName === 'powershell') && typeof input?.command === 'string' ? input.command : undefined;
  if (command !== undefined && namesDir(command)) id = 'MERGE_ASK_APPROVAL_NAME_HIT';
  // A relative path reaches the directory without naming it when the session runs inside it.
  if (command !== undefined && isApprovalPath(cwd)) id = 'MERGE-ASK-APPROVAL';
  // The path arguments of the tools that write a file: Pi's `write`/`edit` and pi-subagents' output and session paths (ADR 3897).
  const subagent = toolName === 'subagent' || !!toolName?.startsWith('subagent_');
  const paths = toolName === 'write' || toolName === 'edit' ? stringsUnder({ path: input?.path }, ['path'])
    : subagent ? stringsUnder(input, ['output', 'sessionDir']) : [];
  if (subagent && paths.some(namesDir)) id = 'MERGE_ASK_APPROVAL_NAME_HIT';
  const bases = [cwd, ...stringsUnder(input, ['cwd'])];
  for (const raw of paths) {
    // Pi's file tools map Unicode spaces, drop a leading `@`, expand `~` and decode `file://` before they resolve a path.
    let target = raw.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, ' ').replace(/^@/, '').replace(/^~(?=$|[/\\])/, () => home);
    try {
      if (target.startsWith('file://')) target = fileURLToPath(target);
      if (bases.some((base) => isApprovalPath(path.resolve(cwd, base, target)))) id = 'MERGE-ASK-APPROVAL';
    } catch {
      id = 'MERGE-ASK-APPROVAL'; // an undecodable file URL fails closed
    }
  }
  return id ? { block: true, reason: withHookMarker(id, `MERGE-ASK-APPROVAL: the merge approval record directory is written by the harness only. No agent tool writes or names it. ${facts.recovery}`) } : undefined;
}

// `loop wait-until` runs the argv after `--` itself, so the probe is judged as its own command.
export function holdsRawMerge(command: string): boolean {
  return commandContainsGhPrMerge(command) || commandContainsGhApiMerge(command) || waitUntilProbeCommands(command).some(holdsRawMerge);
}

export function rawMergeDenial(): PiDenial {
  return {
    block: true,
    reason: withHookMarker('RAW-GH-PR-MERGE-BYPASS', 'RAW-GH-PR-MERGE-BYPASS: a raw merge is forbidden in a managed checkout. '
      + 'The main session merges through the merge wrapper `node <dev-loops-package-root>/scripts/github/merge-pr.mjs --repo <owner/name> --pr <n> --human-approved-by <login>`. '
      + 'A worker hands back the merge-ready evidence. A human merges only where the repository sets `autonomy.humanMergeOnly`.'),
  };
}

const GATE_MIN_SUBAGENT_DEPTH = 3;
const DEFAULT_SUBAGENT_MAX_DEPTH = 2;

// pi-subagents/src/shared/types.js normalizes numeric strings, including blank -> 0.
export function normalizeMaxSubagentDepth(value: unknown): number | undefined {
  const depth = typeof value === 'string' ? Number(value) : value;
  return typeof depth === 'number' && Number.isInteger(depth) && depth >= 0 ? depth : undefined;
}

export function subagentDepthRefusal(configuredDepth: number | undefined, configPath: string, depthEnv: string): string | undefined {
  const depth = configuredDepth ?? DEFAULT_SUBAGENT_MAX_DEPTH;
  if (depth >= GATE_MIN_SUBAGENT_DEPTH) return undefined;
  const ceiling = configuredDepth === undefined
    ? `The hook could not verify the configured ceiling and is using fallback ceiling ${depth}.`
    : `The hook found a configured ceiling ${depth}.`;
  return `GATE-EXEC-GATE-COORDINATOR: dev-loop requires subagent nesting depth ${GATE_MIN_SUBAGENT_DEPTH}. ${ceiling} `
    + `Set ${depthEnv}=${GATE_MIN_SUBAGENT_DEPTH} and restart Pi. `
    + `Alternatively, set maxSubagentDepth to ${GATE_MIN_SUBAGENT_DEPTH} in ${configPath} and restart Pi. `
    + `The file option works only if the active loader accepts the file and no ${depthEnv} override takes precedence.`;
}

// pi-subagents 0.90.0 and earlier only: they strip literal "null" from direct tool parameters and options.
function subagentString(value: unknown, direct: boolean): string | undefined {
  return typeof value === 'string' && (!direct || value !== 'null') ? value : undefined;
}

/** What one subagent tool call asks to start. Null for a call of another tool. */
export function readSubagentLaunch(toolName: string | undefined, input: unknown, nativeChild: boolean) {
  const direct = toolName === 'subagent' || toolName === 'subagent_resume' || toolName === 'subagent_workflow';
  if (!direct && toolName !== 'subagent_launch') return null;
  type Sub = {
    agent?: unknown; model?: unknown; resume?: unknown; cwd?: unknown; agentScope?: unknown;
    options?: { cwd?: unknown; agentScope?: unknown; machine?: unknown };
  };
  const sub = (input ?? {}) as Sub;
  const agent = subagentString(sub.agent, direct)?.trim();
  // Workflow children mark resumes with a run ID; a direct resume or workflow call names no agent.
  const fresh = direct || sub.resume === undefined;
  const agentScope = subagentString(sub.options?.agentScope, direct) ?? subagentString(sub.agentScope, direct);
  return {
    direct,
    depthCheck: fresh && !nativeChild && agent === 'dev-loop',
    checked: direct || Boolean(fresh && agent),
    launchCwd: subagentString(sub.options?.cwd, direct) || subagentString(sub.cwd, direct),
    // With explicit machine placement, cwd belongs to the destination; Pi discovers agents from the session cwd.
    placed: direct && subagentString(sub.options?.machine, direct) !== undefined,
    // Preserve the rendered-set check even when a direct call excludes project agents.
    selected: fresh && !(direct && agentScope === 'user') ? agent : undefined,
    model: subagentString(sub.model, direct)?.trim(),
  };
}

/** The refusal for a rendered agent that lists unavailable tools or a model Pi cannot resolve, else null. */
export function checkLaunchedAgent(
  { file, tools, frontmatter }: { file: string; tools: string[]; frontmatter: string },
  { offered, requestedModel, hasAvailableModel }: { offered: Set<string>; requestedModel: string | undefined; hasAvailableModel: (reference: string) => boolean },
): string | null {
  const missing = tools.filter((name) => !offered.has(name));
  if (missing.length) {
    return `unsupported_child_tools: ${file} lists unavailable Pi tools: ${missing.join(', ')}. `
      + 'Install or enable those tools in Pi, or correct the packaged allowlist and re-render the project agents.'
      // Only pi-subagents 0.91.0 and later has `subagent_reply`.
      + (missing.includes('subagent_reply') ? ' dev-loops needs pi-subagents 0.91.0 or later: run `pi install npm:pi-subagents@0.91.0` and restart Pi.' : '');
  }
  let model = requestedModel;
  if (!model) {
    // The renderer writes a single-line JSON string; older pins can be plain or single-quoted.
    const pin = frontmatter.match(/^model:[ \t]*([^\r\n]*)/m)?.[1]?.trim();
    if (pin?.startsWith('"')) {
      try {
        model = String(JSON.parse(pin)).trim();
      } catch {
        return `agent_set_not_rendered: ${file} has an unreadable model pin. `
          + 'Correct the role model id in `.devloops` and re-render the project agents.';
      }
    } else {
      model = pin?.replace(/^'(.*)'$/, '$1').trim();
    }
  }
  if (model && model !== 'inherit' && !hasAvailableModel(model)) {
    return `model_not_enabled: Pi could not resolve ${JSON.stringify(model)} in its available model catalogue. `
      + 'Enable its provider in Pi, use an available provider-qualified model, or correct the role model id in `.devloops` and restart Pi to re-render the agents.';
  }
  return null;
}

/** True when a `gh pr ready` or `gh pr merge` the operator typed is no business of this checkout. */
export function passesThrough(explicitRepo: string | null | undefined, repo: { inManagedContext: boolean; repoSlug: string | null }): boolean {
  const managedRepoSlug = repo.inManagedContext ? repo.repoSlug : null;
  if (explicitRepo && explicitRepoProvenForeign(explicitRepo, managedRepoSlug)) return true; // provably foreign target
  return !deriveInManagedRepo({ inManagedContext: repo.inManagedContext, managedRepoSlug, repoSlug: repo.repoSlug });
}

/** Refuses a `gh pr ready` without a readable PR number, else null. */
export function readyTargetRefusal(prNumber: number | null): string | null {
  return prNumber === null ? 'gh pr ready blocked: could not determine PR number from command. Include the PR number explicitly.' : null;
}

export function readyGateRefusal(stderr: string | undefined, prNumber: number): string {
  const text = trimToNull(stderr);
  if (text) {
    try {
      const { error } = JSON.parse(text);
      if (error) return `gh pr ready blocked: ${error}`;
    } catch {
      return `gh pr ready blocked:\n${text}`;
    }
  }
  return `gh pr ready blocked: the readiness checks did not pass for PR #${prNumber}. Run \`dev-loops-run --repo-root <checkout> scripts/loop/pre-pr-ready-gate.mjs --repo <owner/name> --pr ${prNumber}\` to print the refusal.`;
}

// `gh` takes its default repository from a `gh repo set-default` marker, else from `upstream` before `origin`.
function ghSelectsOrigin(remoteConfig: string, repoSlug: string): boolean {
  const remotes = new Map<string, string | undefined>();
  for (const [, name, key, value] of remoteConfig.matchAll(/^remote\.(.+)\.(url|gh-resolved) (.*)$/gm)) {
    remotes.set(name, key === 'gh-resolved' ? value.trim() : remotes.get(name));
  }
  const marked = [...remotes].filter(([, marker]) => marker !== undefined);
  if (marked.length === 0) return remotes.size === 1 && remotes.has('origin');
  const [[name, marker]] = marked;
  return marked.length === 1 && name === 'origin'
    && (marker === 'base' || (remotes.size === 1 && marker!.toLowerCase() === repoSlug.toLowerCase()));
}

// The flags of `gh pr merge` that take no value.
const MERGE_SWITCH = /^(?:--(?:admin|auto|delete-branch|merge|rebase|squash)|-[dmrs]+)$/;

export type PlainMerge = { pr: number; repo: string | null };

/**
 * The one strict rule for a typed merge: the command is exactly one `gh pr merge <number>` call of words, with
 * flags that take no value and at most one `--repo`/`-R`. Every other form reads as null.
 */
export function readPlainMerge(command: string): PlainMerge | null {
  const [gh, group, verb, ...words] = command.trim().split(/[ \t]+/);
  if (`${gh} ${group} ${verb}` !== 'gh pr merge') return null;
  const numbers: string[] = [];
  const repos: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (word === '-R' || word === '--repo') repos.push(words[++i] ?? '');
    else if (word.startsWith('--repo=')) repos.push(word.slice('--repo='.length));
    else if (/^[1-9]\d*$/.test(word)) numbers.push(word);
    else if (!MERGE_SWITCH.test(word)) return null;
  }
  return numbers.length === 1 && repos.length <= 1 ? { pr: Number(numbers[0]), repo: repos[0] ?? null } : null;
}

/**
 * True when a plain merge surely targets `repoSlug`. With `--repo`, only that slug decides. Without it,
 * `GH_REPO` or else the git remote config (`null` when unreadable) must select this repository.
 */
export function plainMergeTargetsRepo({ repo }: PlainMerge, repoSlug: string, envRepo: string | undefined, remoteConfig: string | null): boolean {
  const named = repo ?? (envRepo || null);
  if (named !== null) return named.toLowerCase() === repoSlug.toLowerCase();
  return remoteConfig !== null && ghSelectsOrigin(remoteConfig, repoSlug);
}

// `gh pr merge` as words, with no help request after them.
const MERGE_TEXT = /\bgh\s+pr\s+merge\b(?!\s+(?:--help|-h)\b)/g;

/**
 * True when the command text holds `gh pr merge` as words and no help request follows them. It also sees a
 * merge in a subshell or behind `sudo`, which the command readers miss. Use it for a warning only.
 */
export function commandTextHoldsGhPrMerge(command: string): boolean {
  return command.match(MERGE_TEXT) !== null;
}

/** True when one of the merges of a typed command may target this checkout. A merge that no reader sees may. */
export function mayMergeHere(command: string, repo: { inManagedContext: boolean; repoSlug: string | null }): boolean {
  if (passesThrough(null, repo)) return false;
  const seen = extractRepoFlagsFromGhPrMergeSegments(command);
  return (command.match(MERGE_TEXT)?.length ?? 0) > seen.length
    || seen.some(({ explicitRepo }) => !passesThrough(explicitRepo, repo));
}

/** The warning after a typed merge that gets no later steps: it names a command that the strict rule accepts. */
export function unqueuedMergeWarning(repoSlug: string | null): string {
  const recovery = repoSlug
    ? `For a pull request of ${repoSlug}, run \`gh pr merge <number> --repo ${repoSlug}\` again.`
    : 'Repair remote.origin.url first, then run `gh pr merge <number> --repo <owner/name>` again.';
  return `Post-merge steps (worktree cleanup, deferred findings, board card) run only for one plain \`gh pr merge <number>\` call that succeeds and surely targets the origin repository. ${recovery}`;
}

/** The result of the actions runner, read as the default `actions` step of the merge command reads it. */
export function readActionsResult({ code, killed, stdout, stderr }: { code?: number; killed?: boolean; stdout?: string; stderr?: string }): unknown {
  const output = trimToNull(stdout);
  if (!output) {
    return code === 0 && !killed ? { ok: true, results: [] }
      : { ok: false, results: [], reason: trimToNull(stderr) ?? (killed ? 'command was killed before completing' : `exit code ${code}`) };
  }
  try {
    return JSON.parse(output);
  } catch {
    return { ok: false, results: [], reason: `unreadable post-merge actions output: ${output.slice(0, 200)}` };
  }
}

type StepRow = { ok?: boolean; skipped?: boolean; name?: string; status?: string; reason?: string | null; detail?: string | null };
type StepResult = { ok?: boolean; status?: string; removed?: string | null; reason?: string | null; recovery?: string | null; results?: StepRow[]; branch?: { reason?: string } };

// The skips of `_merge-post-steps` when the origin of the main checkout cannot be read or names another repository.
const ORIGIN_SKIP = /^skipped: (?:test mode and )?the main checkout /;
// The two board skips that leave nothing to do: no board, or the item is not on it.
const BENIGN_BOARD_SKIP = /^board not configured$|^Item #\d+ not found in project /;

// The `branch.reason` of `cleanupWorktree` when the merged branch is left behind by a failure.
const BRANCH_FAILURE = /^git could not delete |^skipped: cannot list worktrees /;

/** The later steps that did not finish, so a second run repeats them and nothing else. */
export function unfinishedSteps(results: Record<string, unknown>): { name: string; reason: string; recovery: string | null }[] {
  return Object.entries(results as Record<string, StepResult>).flatMap(([name, step]) => {
    const badRows = (step.results ?? []).filter((row) => row.ok === false || row.status === 'failed'
      || (row.skipped === true && !BENIGN_BOARD_SKIP.test(row.reason ?? '')));
    const branchFailure = BRANCH_FAILURE.test(step.branch?.reason ?? '') ? step.branch!.reason : undefined;
    const finished = name === 'fastForward' ? step.status === 'fast_forwarded'
      : step.ok !== false && badRows.length === 0 && !branchFailure && !ORIGIN_SKIP.test(step.reason ?? '')
        && !(step.removed === null && !step.reason?.startsWith('skipped: no linked worktree '));
    const rowReason = badRows.map((row) => (row.name ? `${row.name}: ${row.detail}` : row.reason)).join(', ');
    return finished ? [] : [{ name, reason: rowReason || (branchFailure ?? step.reason ?? step.status ?? 'failed'), recovery: step.recovery ?? null }];
  });
}
