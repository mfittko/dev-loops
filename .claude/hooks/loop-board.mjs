// Claude Code mod: a read-only pane and toasts over `loop board --json`, and dev-loops labels for agent rows.
// The mod runtime has no Node APIs, so this module imports nothing.

const PANE = "loop-board";
const PERIOD_MS = 120_000;
const TIMEOUT_MS = 90_000; // below PERIOD_MS, above the 30 s default: one gate read per unit

// Board text is external data: keep one line and drop terminal control characters.
const clean = (value) => String(value ?? "-").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
const firstLine = (value) => clean(String(value ?? "").trim().split(/\r?\n/)[0]);
// POSIX single quotes: the pasted remedy expands nothing in a path.
const quote = (value) => `'${String(value).replace(/'/g, "'\\''")}'`;

// The CLI prints `{ ok: false, error }` on stderr, possibly after warning lines.
function stderrError(stderr) {
  for (const line of String(stderr ?? "").split("\n")) {
    try {
      const payload = JSON.parse(line);
      if (payload?.ok === false) return firstLine(payload.error);
    } catch {
      // not the error line
    }
  }
  return firstLine(stderr);
}

/** `outcome` is the process result, or `{ rejected }`. Returns `{ board }` or `{ failure }`. */
function readBoard({ rejected, exitCode, stdout, stderr }) {
  if (rejected !== undefined) return { failure: firstLine(rejected) };
  if (exitCode !== 0) return { failure: `exit ${exitCode}: ${stderrError(stderr)}` };
  try {
    const board = JSON.parse(stdout);
    if (board?.ok === false) return { failure: firstLine(board.error) };
    const isList = (value) => Array.isArray(value) && value.every(Boolean);
    if (isList(board?.units) && isList(board?.operatorActions)) return { board };
  } catch {
    // falls through to the unreadable message
  }
  return { failure: "unreadable output" };
}

function unitRow(unit) {
  if (unit.error) return `PR ${clean(unit.pr)}  error: ${firstLine(unit.error)}`;
  const idle = unit.idleSeconds == null ? "-" : `${Math.floor(unit.idleSeconds / 60)}m`;
  return [
    `PR ${clean(unit.pr)}`,
    clean(unit.lifecycleState),
    clean(unit.nextAction),
    `draft r${clean(unit.rounds?.draft_gate)}`,
    `pre r${clean(unit.rounds?.pre_approval_gate)}`,
    `merge:${clean(unit.mergeStateStatus)}`,
    `idle ${idle}`,
  ].join("  ");
}

const actionText = ({ pr, action, detail }) => `PR ${clean(pr)}: ${clean(action)} (${clean(detail)})`;

export function renderBoard(outcome, root, pluginRoot) {
  const { board, failure } = readBoard(outcome);
  if (!board) {
    return [`loop board failed: ${failure}`, `run node ${quote(`${pluginRoot}/bin/dev-loops-run`)} --repo-root ${quote(root)} cli/index.mjs loop board --json in a terminal to see the failure`];
  }
  return [
    ...(board.units.length ? board.units.map(unitRow) : ["No live or recent units."]),
    "Pending operator actions",
    ...(board.operatorActions.length ? board.operatorActions.map((entry) => `${actionText(entry)} [${clean(entry.source)}]`) : ["none"]),
  ];
}

/** Returns the toast texts for actions whose (pr, action, headSha) is not in `seen`, and adds them. */
export function newToasts(seen, board) {
  return board.operatorActions.flatMap((entry) => {
    const key = JSON.stringify([entry.pr, entry.action, board.units.find((unit) => unit.pr === entry.pr)?.headSha ?? null]);
    if (seen.has(key)) return [];
    seen.add(key);
    return [actionText(entry)];
  });
}

/** The label of one built-in agent row, from the `AgentRow` props. Missing data leaves out its part. */
export function agentRowLabel({ description, label, model, tokenCount, contextWindowSize, tokenSamples, status }) {
  const pct = tokenCount > 0 && contextWindowSize > 0 ? Math.floor((tokenCount * 100) / contextWindowSize) : NaN;
  const samples = tokenSamples ?? [];
  const delta = samples.at(-1) - samples.at(-2);
  const last = samples.slice(-4);
  return [
    /\bPR \d+(?: @[0-9a-f]{7}\b)?/.exec(description)?.[0] ?? (label && clean(label)),
    model && clean(model),
    Number.isFinite(pct) && `ctx ${pct}%`,
    Number.isFinite(delta) && `${delta < 0 ? "" : "+"}${delta}`,
    pct >= 80 && "ctx-high",
    status === "running" && last.length === 4 && last.every((n) => n === last[0]) && "idle",
  ].filter(Boolean).join("  ");
}

// The plugin validator lets `$` pass only to top-level functions, so the load state travels as an argument.
function show($, state, lines) {
  state.lines = lines;
  $.ui.invalidate("ui.render"); // render results are cached
}

async function refresh($, state) {
  const own = state.timer; // `off` or a new /loop-board replaces it, which makes this result stale
  let root = "<repo root>";
  let outcome;
  try {
    root = await $.session.root();
    outcome = await $.process.run(
      ["node", `${$.plugin.root}/bin/dev-loops-run`, "--repo-root", root, "cli/index.mjs", "loop", "board", "--json"],
      { timeoutMs: TIMEOUT_MS },
    );
  } catch (error) {
    outcome = { rejected: error instanceof Error ? error.message : String(error) };
  }
  if (own !== state.timer) return;
  show($, state, renderBoard(outcome, root, $.plugin.root));
  const { board } = readBoard(outcome);
  if (board) for (const text of newToasts(state.seen, board)) $.ui.toast(text);
}

export function register(on) {
  // Per load: a mod reload runs register again, so each pending action toasts once more.
  const state = { seen: new Set(), timer: undefined, stops: 0, lines:["Run /loop-board to load the loop board."] };

  on("session.start", async ($, e, next) => {
    // immediate: the command runs during a turn too, which is when a drain is on screen.
    await $.command.register({ name: PANE, description: "Show the dev-loops loop board.", argumentHint: "[off]", immediate: true });
    return next(e);
  });

  on("command.run", { command: PANE }, async ($, e) => {
    if (e.args.trim() === "off") {
      state.stops += 1;
      state.timer?.cancel();
      state.timer = undefined;
      show($, state, ["Loop board stopped. Run /loop-board to start it."]);
      return { text: "Loop board refresh stopped." };
    }
    const { stops } = state;
    await $.ui.open({ id: PANE, title: "Loop board" });
    if (state.stops !== stops) return { text: "Loop board refresh stopped." }; // `off` ran during the open
    // Cancel after the await: a rejected open keeps the old timer, overlapping runs leave one.
    state.timer?.cancel();
    state.timer = $.clock.every(PERIOD_MS, () => void refresh($, state));
    show($, state, ["Loading the loop board..."]);
    void refresh($, state); // not awaited: a refresh can take TIMEOUT_MS
    return { text: "Loop board refreshes every 120 s. Stop with /loop-board off." };
  });

  // Claude Code keeps drawing the row; only its label changes, in every session that loads the plugin.
  on("ui.render", { component: "AgentRow" }, ($, e, next) => next({ ...e, props: { ...e.props, label: agentRowLabel(e.props) } }));

  on("ui.render", { component: "Pane", requestId: PANE }, ($, e) => {
    const { Box, Text } = $.ui.resolve(e);
    return Box({ flexDirection: "column", children: state.lines.map((line) => Text({ children: line })) });
  });
}
