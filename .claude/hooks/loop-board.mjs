// Claude Code mod: the board pane and decision toasts over `loop board --json`, and dev-loops labels for agent rows.
// The mod runtime has no Node APIs, so this module imports nothing.

const PANE = "loop-board";
const PERIOD_MS = 120_000;
const AGENT_PERIOD_MS = 5_000;
const TIMEOUT_MS = 90_000; // below PERIOD_MS, above the 30 s default

// Board text is external data: one line, without control or invisible format characters.
const clean = (value) => String(value ?? "-").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ");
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
    if (Array.isArray(board?.units) && board.units.every(Boolean)) return { board };
  } catch {
    // falls through to the unreadable message
  }
  return { failure: "unreadable output" };
}

function failureLines(failure, root, pluginRoot) {
  return [`loop board failed: ${failure}`, `run node ${quote(`${pluginRoot}/bin/dev-loops-run`)} --repo-root ${quote(root)} cli/index.mjs loop board --json in a terminal to see the failure`];
}

/** Returns the toast texts for decisions whose id is not in `seen`, and adds them. */
export function newToasts(seen, board) {
  return board.units.flatMap(({ title, decision }) => {
    if (!decision || seen.has(decision.id)) return [];
    seen.add(decision.id);
    return [`${clean(title)}: ${clean(decision.text)}`];
  });
}

const LIVE = new Set(["pending", "running", "waiting"]);
const ROLES = { "dev-loop": "Coordinator", "gate-coordinator": "Round lead", review: "Reviewer", developer: "Developer", judge: "Judge", fixer: "Fixer", refiner: "Refiner" };
const roleOf = (agent) => String(agent.type ?? "").split(":").at(-1);
const STEPS = { build: "Build", draft_review: "Draft review", final_review: "Final review", merge: "Merge" };
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

const plural = (n, one, many) => (n === 1 ? one : many);
const minutesSince = (iso, now) => Math.max(0, Math.floor((now - Date.parse(iso)) / 60_000));
function age(iso, now) {
  const min = minutesSince(iso, now);
  if (!Number.isFinite(min)) return "";
  return min < 60 ? `${min} min` : min < 2880 ? `${Math.floor(min / 60)} h` : `${Math.floor(min / 1440)} d`;
}

/** The change an agent names: its own description, else that of its nearest ancestor. */
function namedChange(agent, byId) {
  const visited = new Set();
  for (let at = agent; at && !visited.has(at.id); at = byId.get(at.parentId)) {
    visited.add(at.id);
    const name = /^coordinator (PR|issue) (\d+)\b/.exec(at.description ?? "");
    if (name) return { kind: name[1], number: Number(name[2]) };
  }
  return null;
}

function depthOf(agent, byId) {
  const visited = new Set();
  for (let at = agent; at && !visited.has(at.id); at = byId.get(at.parentId)) visited.add(at.id);
  return visited.size;
}

function changeOf(units, { kind, number }) {
  if (kind === "PR") return units.find((unit) => unit.pr === number);
  const ofIssue = units.filter((unit) => unit.issue === number);
  const bare = ofIssue.find((unit) => unit.pr == null);
  return bare ?? (ofIssue.length === 1 ? ofIssue[0] : undefined);
}

/** Live agents by drawn change, and the count of those without one. */
function assignAgents(units, drawn, agents) {
  const byId = new Map(agents.map((agent) => [agent.id, agent]));
  const byUnit = new Map();
  let others = 0;
  for (const agent of agents.filter((one) => LIVE.has(one.status))) {
    const name = namedChange(agent, byId);
    const unit = name && changeOf(units, name);
    if (!unit || !drawn.includes(unit)) others += 1;
    else byUnit.set(unit, [...(byUnit.get(unit) ?? []), { agent, depth: depthOf(agent, byId) }]);
  }
  return { byUnit, others };
}

/** Fixed words by role; the free `label` of an agent is never shown. */
function activity(live, seen, now) {
  const reviewers = live.filter(({ agent }) => roleOf(agent) === "review").length;
  if (reviewers) return `${reviewers} ${plural(reviewers, "reviewer works", "reviewers work")}`;
  const [{ agent }] = [...live].sort((a, b) => b.depth - a.depth || b.agent.startTime - a.agent.startTime);
  const role = Object.hasOwn(ROLES, roleOf(agent)) ? ROLES[roleOf(agent)] : "Agent";
  if (agent.status === "waiting") return `${role} waits`;
  const changedAt = seen.get(agent.id)?.at;
  if (changedAt == null) return `${role} works`;
  const seconds = Math.max(0, Math.floor((now - changedAt) / 1000));
  return `${role} works, ${seconds < 60 ? `${seconds} s` : age(new Date(changedAt).toISOString(), now)} ago`;
}

function releaseLine(release) {
  if (!release) return null;
  const due = new Date(release.dueOn ?? NaN);
  const when = Number.isNaN(due.getTime()) ? "" : `, due ${due.getUTCDate()} ${MONTHS[due.getUTCMonth()]}`;
  return `${clean(release.title)}: ${clean(release.openCount)} ${plural(release.openCount, "issue", "issues")} open${when}`;
}

/** What the pane shows for one board. `agents` is null when the agent list cannot be read. */
function boardModel({ board, agents, seen, now }) {
  if (typeof board.silentAfterMinutes !== "number" || !board.generatedAt || board.units.some((unit) => !unit.state)) return null;
  const drawn = board.units.filter((unit) => unit.where === "here" || unit.decision);
  const { byUnit, others } = assignAgents(board.units, drawn, agents ?? []);
  const changes = drawn.map((unit) => {
    const live = byUnit.get(unit);
    const name = unit.pr != null ? `PR ${clean(unit.pr)}` : `issue ${clean(unit.issue)}`;
    const silent = !unit.decision && !live && unit.state === "silent";
    return {
      id: name,
      title: clean(unit.title),
      step: Object.hasOwn(STEPS, unit.step) ? unit.step : "build",
      text: unit.decision ? `Waits for you: ${clean(unit.decision.text)}` : live ? activity(live, seen, now) : clean(unit.stateText),
      decision: Boolean(unit.decision),
      grey: !unit.decision && !live && unit.state === "ready_to_merge",
      running: Boolean(live) || unit.state === "running",
      // The command counts its `stateText` up to `generatedAt`, so the headline does too.
      silentMinutes: silent ? minutesSince(unit.lastEventAt, Date.parse(board.generatedAt)) : null,
      check: silent ? `Check why ${name} is silent.` : null,
      notes: [
        !live && unit.stateReadAt ? `Review state is ${age(unit.stateReadAt, now)} old${unit.stateOfOldHead ? ", of an older commit" : ""}` : null,
        unit.error ? "Its local claim could not be read" : null,
      ].filter(Boolean),
    };
  });
  // The command sorts decisions first with the oldest at the top, so the first one here is the oldest.
  const waiting = drawn.filter((unit) => unit.decision);
  const silent = changes.filter((change) => change.check);
  let headline;
  let decision = null;
  if (waiting.length) {
    const [oldest] = waiting;
    headline = `${waiting.length} ${plural(waiting.length, "decision waits", "decisions wait")} for you`;
    decision = {
      text: `${clean(oldest.title)}: ${clean(oldest.decision.text)}`,
      age: age(oldest.decision.since, now),
      sentence: `Ask me the open decision of ${changes.find((change) => change.decision).id}.`,
    };
  } else if (silent.length) {
    const more = silent.length > 1 ? ` and ${silent.length - 1} more` : "";
    headline = `${silent[0].title} is silent for ${silent[0].silentMinutes} min${more}`;
  } else if (changes.length) {
    headline = `${changes.filter((change) => change.running).length} of ${changes.length} changes are running`;
  } else {
    headline = "No change is in work";
  }
  const elsewhere = new Map();
  for (const unit of board.units.filter((one) => !drawn.includes(one))) {
    const author = clean(unit.author ?? "unknown author");
    elsewhere.set(author, (elsewhere.get(author) ?? 0) + 1);
  }
  return {
    headline,
    decision,
    calm: !waiting.length && !silent.length && changes.length ? "Nothing waits for you" : null,
    changes,
    elsewhere: [...elsewhere].map(([author, n]) => `${author}: ${n} PRs elsewhere`),
    others: others ? `Other agents: ${others}` : null,
    release: releaseLine(board.release),
  };
}

const OLD_COMMAND = "The loop board command is older than this plugin. Update dev-loops.";

// A failed read keeps the last board below the failure and its remedy.
function headLines({ message, failure, board, now }) {
  if (message) return [message];
  if (!failure) return [];
  return board ? [...failure, `Last read ${age(board.generatedAt, now)} ago`] : failure;
}

function drawPane($, e, state) {
  const { Box, Text, Button, Progress } = $.ui.resolve(e);
  const line = (children, props) => Text({ ...props, children });
  const column = (children) => Box({ flexDirection: "column", children });
  const row = (children) => Box({ flexDirection: "row", flexWrap: "wrap", gap: 1, children });
  const top = headLines(state).map((text) => line(text));
  if (state.message || !state.board) return column(top);
  const model = boardModel(state);
  if (!model) return column([...top, line(OLD_COMMAND)]);
  const desktop = e.surface === "desktop";
  const button = (key, label, sentence, props) => [
    Button({ key, label, ...props, onPress: () => ask($, state, sentence) }),
    ...(state.typed.has(sentence) ? [line(`Type: ${sentence}`, { dimColor: true })] : []),
  ];
  const firstCheck = model.changes.find((change) => change.check);
  const drawChange = (change) => {
    const title = line(change.title, { bold: true });
    const text = line(change.text, change.decision ? { color: "warning" } : { dimColor: change.grey });
    const check = change.check ? button(`check-${change.id}`, "Ask Claude to check", change.check, change === firstCheck ? { hotkey: "c" } : {}) : [];
    const notes = change.notes.map((note) => line(note, { dimColor: true }));
    const label = STEPS[change.step];
    if (!desktop) return row([title, line(label.toLowerCase(), { dimColor: true }), text, ...notes, ...check]);
    const at = Object.keys(STEPS).indexOf(change.step) + 1;
    return column([title, Progress({ label, value: at, max: 4, valueText: `${at} of 4` }), row([text, ...check]), ...notes]);
  };
  const { decision } = model;
  return column([
    ...top,
    line(model.headline, { bold: true }),
    ...(decision ? [
      row([line(decision.text, { color: "warning" }), line(decision.age, { dimColor: true })]),
      row(button("ask-decision", "Ask me now", decision.sentence, { variant: "primary", hotkey: "a" })),
    ] : []),
    ...(model.calm ? [line(model.calm)] : []),
    ...model.changes.map(drawChange),
    ...(desktop ? model.elsewhere.map((text) => line(text, { dimColor: true })) : []),
    ...(model.others ? [line(model.others, { dimColor: true })] : []),
    ...(model.release ? [line(model.release, { dimColor: true })] : []),
  ]);
}

/** The pane as plain text, for a Claude Code that refuses the tree. */
function drawPlain($, e, state) {
  const { Box, Text } = $.ui.resolve(e);
  const model = !state.message && state.board ? boardModel(state) : null;
  const lines = [...headLines(state)];
  if (model) {
    lines.push(model.headline);
    if (model.decision) lines.push(model.decision.text);
    lines.push(...model.changes.map((change) => `${change.title}: ${change.text}`));
  } else if (!state.message && state.board) {
    lines.push(OLD_COMMAND);
  }
  return Box({ flexDirection: "column", children: lines.map((children) => Text({ children })) });
}

// A press only fills the prompt box; the operator sends the text. `append` adds no separator.
async function ask($, state, sentence) {
  let filled = false;
  try {
    filled = (await $.prompt.fill({ text: ` ${sentence}`, mode: "append" }))?.isFilled === true;
  } catch {
    // missing or rejected: the board shows the sentence to type
  }
  if (filled) state.typed.delete(sentence);
  else state.typed.add(sentence);
  $.ui.invalidate("ui.render");
}

async function clockNow($) {
  try {
    return await $.clock.now();
  } catch {
    return Date.now();
  }
}

// Reads the agents of this session and notes when each `tokenCount` changed.
async function readAgents($, state) {
  const own = state.timer; // `off` or a new /loop-board replaces it, which makes this result stale
  let agents = null;
  try {
    const list = await $.agent.list();
    if (Array.isArray(list)) agents = list.filter(Boolean);
  } catch {
    // the board is drawn without activity
  }
  const now = await clockNow($);
  if (own !== state.timer) return false;
  state.now = now;
  state.agents = agents;
  // A failed read keeps the observations of the last good one.
  if (agents) {
    state.seen = new Map(agents.map(({ id, tokenCount }) => {
      const prev = state.seen.get(id);
      const at = !prev ? null : prev.count === tokenCount ? prev.at : now;
      return [id, { count: tokenCount, at }];
    }));
  }
  $.ui.invalidate("ui.render"); // render results are cached
  return agents !== null;
}

// The engine forbids a probe of `$.agent`, so a failed first read starts no agent timer; the 120 s timer retries.
async function watchAgents($, state) {
  const own = state.timer;
  if (!(await readAgents($, state)) || own !== state.timer || state.poll) return;
  state.poll = $.clock.every(AGENT_PERIOD_MS, () => void readAgents($, state));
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
function show($, state, message) {
  state.message = message;
  $.ui.invalidate("ui.render"); // render results are cached
}

function stop(state) {
  state.timer?.cancel();
  state.poll?.cancel();
  state.timer = undefined;
  state.poll = undefined;
}

function reset(state) {
  state.board = null;
  state.failure = null;
  state.agents = null;
  state.seen = new Map();
  state.typed = new Set();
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
  const now = await clockNow($);
  if (own !== state.timer) return;
  const { board, failure } = readBoard(outcome);
  state.now = now;
  state.failure = failure === undefined ? null : failureLines(failure, root, $.plugin.root);
  state.typed = new Set(); // "Type: <sentence>" stays until the next refresh
  if (board) state.board = board;
  show($, state, null);
  if (!board) return;
  for (const text of newToasts(state.toasted, board)) {
    try {
      await $.ui.toast(text);
    } catch {
      // the pane still shows the decision
    }
  }
}

export function register(on) {
  // Per load: a mod reload runs register again, so each open decision toasts once more.
  const state = { toasted: new Set(), timer: undefined, poll: undefined, stops: 0, message: "Run /loop-board to load the loop board.", now: 0 };
  reset(state);

  on("session.start", async ($, e, next) => {
    // immediate: the command runs during a turn too, which is when a drain is on screen.
    await $.command.register({ name: PANE, description: "Show the dev-loops loop board.", argumentHint: "[off]", immediate: true });
    return next(e);
  });

  on("command.run", { command: PANE }, async ($, e) => {
    if (e.args.trim() === "off") {
      state.stops += 1;
      stop(state);
      reset(state);
      show($, state, "Loop board stopped. Run /loop-board to start it.");
      return { text: "Loop board refresh stopped." };
    }
    const { stops } = state;
    await $.ui.open({ id: PANE, title: "Loop board" });
    if (state.stops !== stops) return { text: "Loop board refresh stopped." }; // `off` ran during the open
    // Cancel after the await: a rejected open keeps the old timers, overlapping runs leave one of each.
    stop(state);
    reset(state);
    state.timer = $.clock.every(PERIOD_MS, () => {
      void refresh($, state);
      if (!state.poll) void watchAgents($, state);
    });
    void watchAgents($, state);
    show($, state, "Loading the loop board...");
    void refresh($, state); // not awaited: a refresh can take TIMEOUT_MS
    return { text: "Loop board refreshes every 120 s. Stop with /loop-board off." };
  });

  // Claude Code keeps drawing the row; only its label changes, in every session that loads the plugin.
  on("ui.render", { component: "AgentRow" }, ($, e, next) => next({ ...e, props: { ...e.props, label: agentRowLabel(e.props) } }));

  on("ui.render", { component: "Pane", requestId: PANE }, ($, e) => drawPane($, e, state))
    .catch(($, e) => drawPlain($, e, state));
}
