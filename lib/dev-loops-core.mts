export const DEV_LOOP_CHECK_IDS = [
  'gh-installed',
  'gh-auth',
  'subagent-command',
  'git-repo',
  'recorder-ask-rule',
  'claude-code-version',
];

// Shared check-id -> setup-step guidance. Base wording is the CLI's (the CLI is the
// standalone/default surface); the extension overrides `git-repo` with Pi-specific wording.
export const SETUP_GUIDANCE = {
  'gh-installed': 'Install GitHub CLI to enable remote GitHub/Copilot workflows.',
  'gh-auth': 'Run `gh auth login` so remote GitHub/Copilot workflows can use your GitHub session.',
  'subagent-command': 'Install or enable subagent support so the `subagent` command is available.',
  'git-repo': 'Run the command from a git repository checkout before using repo-scoped workflows.',
  'recorder-ask-rule': 'Keep the decision recorder under permissions.ask in your Claude settings: remove any permissions.allow rule that names it and restore the shipped ask rules.',
  'claude-code-version': 'Update Claude Code and start a new session.',
};

// Permission policy of the operator decision recorder (OPERATOR-DECISION-RECORDER): both spellings sit
// under `permissions.ask`, which Claude Code applies before `allow` in every mode.
export const RECORDER_ASK_RULES = [
  'Bash(dev-loops-run cli/index.mjs decision record *)',
  'Bash(dev-loops-run --repo-root * cli/index.mjs decision record *)',
];

// An allow rule that covers the launcher, so it would run the recorder without a prompt unless an ask rule matches first.
const RECORDER_COMMAND_HEAD = 'dev-loops-run cli/index.mjs decision record ';
const coversLauncher = (rule) => {
  const m = /^Bash(?:\((.*)\))?$/s.exec(rule);
  // The text before the first `*` (and a `:` of `:*`) is a prefix of the recorder command.
  return m !== null && RECORDER_COMMAND_HEAD.startsWith((m[1] ?? '').split('*')[0].replace(/:$/, ''));
};
const NAMES_RECORDER_RE = /record-operator-decision\.mjs|decision record/;

/**
 * Problems in the Claude settings files of a repo, as strings. `files` is [{ file, settings }] with the parsed JSON
 * (project, local and user files). A file reports a `permissions.allow` rule that names the recorder, which would run
 * it without a prompt. The merged lists report a missing recorder ask rule when any allow rule covers the launcher
 * (a rule whose text before the first `*` is a prefix of the recorder command, such as `Bash(dev-loops-run:*)`, `Bash(dev-loops-run cli/*)`, `Bash(dev-loops-run)` or bare `Bash`).
 */
export function findRecorderSettingsProblems(files) {
  const problems = [];
  const strings = (list) => (Array.isArray(list) ? list.filter((r) => typeof r === 'string') : []);
  const allow = files.flatMap(({ settings }) => strings(settings?.permissions?.allow));
  const ask = files.flatMap(({ settings }) => strings(settings?.permissions?.ask));
  for (const { file, settings, unparsable } of files) {
    if (unparsable) problems.push(`${file}: the settings file does not parse as JSON, so its recorder rules cannot be checked`);
    for (const rule of strings(settings?.permissions?.allow).filter((r) => NAMES_RECORDER_RE.test(r))) {
      problems.push(`${file}: permissions.allow names the decision recorder (${rule}); remove it so the permission prompt stays`);
    }
  }
  const missing = RECORDER_ASK_RULES.filter((rule) => !ask.includes(rule));
  if (allow.some(coversLauncher) && missing.length > 0) {
    problems.push(`permissions.ask lacks the decision recorder rule(s) ${missing.join(', ')}`);
  }
  return problems;
}

const LOCAL_READINESS_IDS = ['subagent-command', 'git-repo'];
const REMOTE_READINESS_IDS = ['gh-installed', 'gh-auth', 'subagent-command', 'git-repo'];
const INSPECT_ACTIONS = new Set(['open', 'resume', 'status', 'stop', 'restart']);

// Direct dev-loop entrypoints: thin named wrappers over the public dev-loop contract.
// Each maps `<verb> <issue|pr>` to the canonical public-intent shorthand the `dev-loop` skill
// already accepts — no new routing/strategy logic lives here. `start`/`auto` target an issue,
// `continue` targets an issue OR a PR (the resolver picks the canonical artifact) and
// also accepts a bare form (no number) that continues the current in-progress board item;
// `info` is the read-only state shortcut for an issue or PR.
const ENTRYPOINT_VERBS = {
  start: { target: 'issue', phrase: (n) => `start dev loop on issue ${n}` },
  auto: { target: 'issue', phrase: (n) => `auto dev loop on issue ${n}` },
  continue: { target: 'either', allowBare: true, phrase: (n) => (n ? `continue dev loop on ${n}` : 'continue the current dev loop') },
  info: { target: 'either', phrase: (n) => `inspect dev loop state on ${n}` },
};

const UNICODE_SPACE_RE = /[\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]/g;

function normalizeInput(input) {
  if (Array.isArray(input)) {
    return input
      .filter((part) => typeof part === 'string' || typeof part === 'number')
      .flatMap((part) => {
        const normalized = `${part}`.replace(UNICODE_SPACE_RE, ' ');
        return normalized.trim().split(/\s+/).filter(Boolean);
      });
  }

  // Normalize unusual whitespace (NBSP, Unicode spaces) to regular spaces before splitting
  return `${input ?? ''}`
    .replace(UNICODE_SPACE_RE, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function normalizeProbe(probe, availableDetail, unavailableDetail) {
  if (typeof probe === 'boolean') {
    return {
      ok: probe,
      detail: probe ? availableDetail : unavailableDetail,
    };
  }

  const ok = probe?.ok === true;
  return {
    ok,
    detail: ok
      ? availableDetail ?? probe?.availableDetail
      : unavailableDetail ?? probe?.unavailableDetail,
  };
}

function invalidCommand(message, usageAction, tokens) {
  return {
    kind: 'malformed',
    message,
    usageAction,
    tokens,
  };
}

// Surface-neutral: the lifecycle family is available wherever the calling
// runtime supplies a `uiLifecycle` (Pi extension and the `dev-loops` CLI).
function parseInspectCommand(tokens) {
  const [, rawAction, ...rawArgs] = tokens;
  const action = rawAction?.toLowerCase();
  if (!INSPECT_ACTIONS.has(action)) {
    return invalidCommand('`inspect` only supports: open, resume, status, stop, restart.', 'inspect', tokens);
  }

  let repo;
  while (rawArgs.length > 0) {
    const token = rawArgs.shift();
    if (token === '--repo') {
      const value = rawArgs.shift();
      if (typeof value !== 'string' || value.length === 0 || value.startsWith('--')) {
        return invalidCommand('`--repo` requires `<owner/name>`.', 'inspect', tokens);
      }
      repo = value;
      continue;
    }
    return invalidCommand(`Unrecognized inspect argument: ${token}.`, 'inspect', tokens);
  }

  return {
    kind: 'inspect_action',
    action,
    repo,
    tokens,
  };
}

// Normalize a single entrypoint target token to a bare issue/PR number.
// Accepts `123`, `#123`, or a GitHub issue/PR URL (.../issues/123 or .../pull/123).
// Returns the numeric string, or null when it is not a recognized target.
function normalizeTargetNumber(raw) {
  const token = String(raw).trim();
  if (/^#?\d+$/.test(token)) {
    return token.replace(/^#/, '');
  }
  const urlMatch = token.match(/^https?:\/\/[^\s]*\/(?:issues|pull)\/(\d+)(?:[/?#].*)?$/);
  if (urlMatch) {
    return urlMatch[1];
  }
  return null;
}

// `start-spike` is a SIBLING of the numeric verbs (start/auto/continue/info): it
// takes FREE TEXT (a question) or `--file <path>`, NOT a numeric target, so it is
// parsed on its own path to keep the numeric-validation invariant of the other
// verbs intact. It is a thin wrapper over the shipped `--spike` intake:
// the inline-question form scaffolds a startable findings artifact, then both
// forms hand the resolved spike path to `loop startup --spike <path>`. No new
// spike behavior lives here — see skills/docs/spike-mode-contract.md.
function parseStartSpikeCommand(rest, tokens) {
  const positional = rest.filter((t) => t !== undefined);
  // `--file <path>`: start from a pre-authored spike artifact (no scaffolding).
  if (positional[0] === '--file') {
    const file = positional[1];
    // Reject any leading `-`: the path is forwarded to `resolve-dev-loop-startup
    // --spike <path>`, so a value like `-x` could be read as an option (option
    // injection). Fail closed. The free-text question path below is unaffected.
    if (typeof file !== 'string' || file.length === 0 || file.startsWith('-') || positional.length !== 2) {
      return invalidCommand('`start-spike --file` requires exactly one `<path>`.', 'start-spike', tokens);
    }
    return {
      kind: 'start_spike',
      mode: 'file',
      file,
      question: null,
      intent: `start a dev-loop spike from ${file}`,
      tokens,
    };
  }
  // Inline free-text question. Joined verbatim so multi-word questions survive.
  const question = positional.join(' ').trim();
  if (question.length === 0) {
    return invalidCommand('`start-spike` requires a question (or `--file <path>`).', 'start-spike', tokens);
  }
  return {
    kind: 'start_spike',
    mode: 'question',
    file: null,
    question,
    intent: `start a dev-loop spike on the question: ${question}`,
    tokens,
  };
}

function parseEntrypointCommand(action, args, tokens) {
  const spec = ENTRYPOINT_VERBS[action];
  const positional = args.filter((a) => a !== undefined);
  const targetHint = spec.target === 'pr' ? '<pr>' : spec.target === 'either' ? '<issue|pr>' : '<issue>';
  const targetNoun = spec.target === 'pr' ? 'PR' : spec.target === 'either' ? 'issue/PR' : 'issue';

  // Bare form (no target): only verbs that opt in (e.g. `continue` resumes the
  // current in-progress board item). The command/skill does the board resolve.
  if (positional.length === 0 && spec.allowBare) {
    return {
      kind: 'entrypoint',
      action,
      target: spec.target,
      number: null,
      intent: spec.phrase(null),
      tokens,
    };
  }

  if (positional.length !== 1) {
    const arity = spec.allowBare ? `at most one ${targetHint}` : `exactly one ${targetHint}`;
    return invalidCommand(`\`${action}\` requires ${arity} argument.`, action, tokens);
  }
  const number = normalizeTargetNumber(positional[0]);
  if (number === null) {
    return invalidCommand(`\`${action}\` expects a numeric ${targetNoun}, got: ${positional[0]}.`, action, tokens);
  }
  return {
    kind: 'entrypoint',
    action,
    target: spec.target,
    number,
    intent: spec.phrase(number),
    tokens,
  };
}

export function parseDevLoopsCommand(input, { surface = 'extension' } = {}) {
  const tokens = normalizeInput(input);
  const [rawAction, rawScope, ...rest] = tokens;
  const action = rawAction?.toLowerCase();
  const extensionSurface = surface === 'extension';

  if (action === 'inspect') {
    return parseInspectCommand(tokens);
  }

  // `start-spike` is free-text/path, not a numeric verb — parsed on its own path.
  if (action === 'start-spike') {
    return parseStartSpikeCommand([rawScope, ...rest], tokens);
  }

  if (action && Object.prototype.hasOwnProperty.call(ENTRYPOINT_VERBS, action)) {
    return parseEntrypointCommand(action, [rawScope, ...rest], tokens);
  }

  switch (action) {
    case undefined:
    case '':
    case 'help':
      return extensionSurface || (rest.length === 0 && rawScope === undefined)
        ? { kind: 'action', action: 'help', tokens }
        : invalidCommand('`help` does not accept additional arguments.', 'help', tokens);
    case 'status':
    case 'doctor':
    case 'gates':
      return extensionSurface || (rest.length === 0 && rawScope === undefined)
        ? { kind: 'action', action, tokens }
        : invalidCommand(`\`${action}\` does not accept additional arguments.`, action, tokens);
    case 'hide':
      if (!extensionSurface && (rest.length > 0 || rawScope !== undefined)) {
        return invalidCommand('`hide` does not accept additional arguments.', 'hide', tokens);
      }

      return extensionSurface
        ? { kind: 'action', action: 'hide', tokens }
        : {
            kind: 'unsupported',
            action: 'hide',
            message: '`dev-loops hide` is not supported outside the Pi extension; use `/dev-loops hide` inside Pi instead.',
            tokens,
          };
    default:
      return extensionSurface
        ? { kind: 'action', action: 'help', tokens }
        : invalidCommand(`Unrecognized command: ${rawAction}.`, undefined, tokens);
  }
}

// ── Inspect viewer lifecycle presentation (CLI + Pi extension) ─────
// Both surfaces render the same lines and classify severity the same way; only
// the sink differs (stdout + exit code vs Pi widget + notification).
// 🟢 healthy, 🟠 recoverable (a record or port needs cleanup), 🔴 the action failed.
export function inspectStateEmoji(result) {
  if (inspectResultSeverity(result) === 'info') {
    return '🟢';
  }
  return result.state === 'stale_record' || result.state === 'conflict_unmanaged_listener' ? '🟠' : '🔴';
}

export function renderInspectLines(action, result) {
  const lines = [
    `inspect ${action}`,
    `State: ${inspectStateEmoji({ action, ...result })} ${result.state}`,
  ];
  if (result.repo) {
    lines.push(`Repo: ${result.repo}`);
  }
  if (result.url) {
    lines.push(`URL: ${result.url}`);
  }
  if (result.detail) {
    lines.push(`Detail: ${result.detail}`);
  }
  if (result.warning) {
    lines.push(`Warning: ${result.warning}`);
  }
  return lines;
}

// `stopped` is a success state for `stop`/`status` (nothing was running there)
// and a failure for every other action, so severity stays fail-closed by
// default. Every lifecycle result carries an explicit `record`, so severity
// reads the machine-readable state/action/record triple only: a result without
// `record` is a thrown-error shape from the catch paths below and must fail.
export function inspectResultSeverity(result) {
  if (result.state === 'running') {
    return 'info';
  }
  if (result.state !== 'stopped' || (result.action !== 'stop' && result.action !== 'status')) {
    return 'error';
  }
  if (result.record === null) {
    return 'info';
  }
  return 'error';
}

export async function collectDevLoopChecks(runtime) {
  const [ghInstalled, ghAuthenticated, inGitRepo, subagentProbe] = await Promise.all([
    runtime.commandExists('gh'),
    runtime.ghAuthOk(),
    runtime.insideGitRepo(),
    runtime.getSubagentAvailability(),
  ]);

  const subagent = normalizeProbe(
    subagentProbe,
    '`subagent` command is available.',
    'Install or enable subagent support so `subagent` is available.',
  );

  // Claude-only: a runtime without a settings reader (Pi) reports no recorder check.
  const recorderProblems = typeof runtime.getRecorderSettingsProblems === 'function' ? await runtime.getRecorderSettingsProblems() : null;

  // Null (an unknown version or another harness) and a runtime without the reader report no check.
  const claudeVersion = typeof runtime.checkClaudeCodeVersion === 'function' ? await runtime.checkClaudeCodeVersion() : null;

  return [
    ...(claudeVersion === null ? [] : [{ id: 'claude-code-version', label: 'Claude Code version', ...claudeVersion }]),
    ...(recorderProblems === null ? [] : [{
      id: 'recorder-ask-rule',
      label: 'Decision recorder under permissions.ask',
      ok: recorderProblems.length === 0,
      detail: recorderProblems.length === 0 ? 'No Claude settings file allows the decision recorder without a prompt.' : recorderProblems.join('; '),
    }]),
    {
      id: 'gh-installed',
      label: 'GitHub CLI installed',
      ok: ghInstalled,
      detail: ghInstalled ? '`gh` is available.' : 'Install GitHub CLI to use remote GitHub/Copilot loops.',
    },
    {
      id: 'gh-auth',
      label: 'GitHub CLI authenticated',
      ok: ghInstalled && ghAuthenticated,
      detail:
        ghInstalled && ghAuthenticated
          ? '`gh auth status` succeeded.'
          : ghInstalled
            ? 'Run `gh auth login` before using remote GitHub/Copilot loops.'
            : 'GitHub CLI is not installed yet.',
    },
    {
      id: 'subagent-command',
      label: 'Subagent command available',
      ok: subagent.ok,
      detail: subagent.detail,
    },
    {
      id: 'git-repo',
      label: 'Inside a git repository',
      ok: inGitRepo,
      detail: inGitRepo
        ? 'Current working directory is inside a git repo.'
        : 'Local and GitHub loops work best inside a git repository checkout.',
    },
  ];
}

export function summarizeChecks(checks) {
  return {
    ok: checks.filter((check) => check.ok).length,
    total: checks.length,
  };
}

export function renderCheckLines(checks) {
  return checks.flatMap((check) => {
    const marker = check.ok ? '✅' : '⚠️';
    return [`${marker} ${check.label}`, `   ${check.detail}`];
  });
}

function checkMap(checks) {
  return new Map(checks.map((check) => [check.id, check]));
}

export function describeReadiness(checks) {
  const byId = checkMap(checks);
  return {
    localReady: LOCAL_READINESS_IDS.every((id) => byId.get(id)?.ok),
    remoteReady: REMOTE_READINESS_IDS.every((id) => byId.get(id)?.ok),
  };
}

export async function executeDevLoopsCommand({ input, surface = 'extension', runtime, stdout }) {
  const parsed = parseDevLoopsCommand(input, { surface });

  if (parsed.kind === 'inspect_action') {
    if (typeof runtime?.uiLifecycle?.[parsed.action] !== 'function') {
      return {
        kind: 'unsupported',
        message: 'Inspect lifecycle commands need a viewer lifecycle runtime; this surface did not provide one.',
        tokens: parsed.tokens,
      };
    }
    let repoRoot = null;
    try {
      repoRoot = await runtime.getRepoRoot();
      const result = await runtime.uiLifecycle[parsed.action]({ repoRoot, repo: parsed.repo });
      return {
        kind: 'inspect_result',
        action: parsed.action,
        repo: parsed.repo ?? null,
        repoRoot,
        ...result,
      };
    } catch (error) {
      return {
        kind: 'inspect_result',
        action: parsed.action,
        repo: parsed.repo ?? null,
        repoRoot,
        state: 'stopped',
        url: null,
        detail: error instanceof Error ? error.message : String(error),
        warning: null,
      };
    }
  }

  if (parsed.kind === 'start_spike') {
    // Thin wrapper: surface the spike intent so the operator dispatches it through
    // the dev-loop skill, which scaffolds (inline question) or uses the given file,
    // then runs `loop startup --spike <path>`. No spike behavior is decided here.
    return {
      kind: 'start_spike',
      mode: parsed.mode,
      file: parsed.file,
      question: parsed.question,
      intent: parsed.intent,
    };
  }

  if (parsed.kind === 'entrypoint') {
    // Thin wrapper: surface the canonical public intent so the user dispatches it through the
    // `dev-loop` skill (the single public router). No routing/strategy decision is made here.
    return {
      kind: 'entrypoint',
      action: parsed.action,
      target: parsed.target,
      number: parsed.number,
      intent: parsed.intent,
    };
  }

  if (parsed.kind !== 'action') {
    return parsed;
  }

  switch (parsed.action) {
    case 'help':
      return { kind: 'help' };
    case 'hide':
      return { kind: 'hide' };
    case 'status':
    case 'doctor': {
      const checks = await collectDevLoopChecks(runtime);
      return {
        kind: 'checks',
        action: parsed.action,
        checks,
      };
    }
    case 'gates': {
      const { run } = await import('../scripts/loop/print-gates.mts');
      await run({ repoRoot: runtime.getRepoRoot ? await runtime.getRepoRoot() : process.cwd(), stdout });
      return { kind: 'gates' };
    }
    default:
      throw new Error(`Unhandled action: ${parsed.action}`);
  }
}
