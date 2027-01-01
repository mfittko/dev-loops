import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { resolveScriptPath, SUBCOMMAND_ROUTES } from "../../scripts/lib/command-routes.mts";
import { CONTRACT_FILE, CONTRACT_PINS, GATE_DOCS } from "../../scripts/loop/gate-runbook.mts";
import { buildSourceTemplate, ruleIdsIn as runbookRuleIds } from "../../scripts/github/_role-template.mts";
import { filterTemplateSections } from "../../scripts/github/_work-order-protocol.mts";
import { decideAgentDispatch } from "../../packages/core/src/claude/hook-decisions.mjs";
import { shellWriteTargets } from "../../packages/core/src/loop/bash-command-classify.mjs";
import { ensureTrustConfigCheckout, initGitFixture } from "../_helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DOCS = path.join(ROOT, "skills/docs");
const TEMPLATE_SOURCE = path.join(ROOT, "agents/templates/gate-coordinator.md");
const EMIT = path.join(ROOT, "scripts/loop/emit-gate-coordinator-work-order.mts");
const FANOUT_FILE = "gate-coordinator-fanout-contract.md";
const contract = readFileSync(path.join(DOCS, CONTRACT_FILE), "utf8");
const coordinatorRules = readFileSync(path.join(DOCS, "gate-coordinator-contract.md"), "utf8");
const fanoutRules = readFileSync(path.join(DOCS, FANOUT_FILE), "utf8");
const docsText = GATE_DOCS.map((n) => readFileSync(path.join(DOCS, n), "utf8")).join("\n");
// The gate-coordinator role template (ADR 2482, slice S5) is the round runbook: `docsDir` sits two directories below the package root that holds `agents/templates/`.
const buildGateRunbook = ({ docsDir = DOCS } = {}) => {
  const result = buildSourceTemplate("gate-coordinator", { docsDir });
  return result.ok ? { ok: true, runbook: result.text } : result;
};
const built = buildGateRunbook();
const runbook = built.runbook;
// A package root holding the skills (the rule markers of the worker rules live outside skills/docs) and the template source, so a fixture can change one of them.
const withPackage = (fn, { docs = true } = {}) => {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), "gate-runbook-")));
  const docsDir = path.join(base, "skills/docs");
  try {
    cpSync(path.join(ROOT, "skills"), path.join(base, "skills"), { recursive: true });
    mkdirSync(path.join(base, "agents/templates"), { recursive: true });
    cpSync(TEMPLATE_SOURCE, path.join(base, "agents/templates/gate-coordinator.md"));
    if (!docs) { rmSync(docsDir, { recursive: true, force: true }); mkdirSync(docsDir, { recursive: true }); }
    return fn(docsDir, base);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
};
test("the gate-coordinator runbook cites the round rule", () => {
  assert.match(runbook, /GATE-EXEC-GATE-COORDINATOR-ROUND/);
});
test("Codex retains a final tool recheck after the pre-claim capability check", () => {
  assert.match(runbook, /Recheck tools after preflight:.*collaboration\.spawn_agent/);
  assert.match(runbook, /Head or route may have changed/);
  for (const skill of ["dev-loop", "copilot-pr-followup"]) {
    const text = readFileSync(path.join(ROOT, "skills", skill, "SKILL.md"), "utf8");
    assert.match(text, /actual tools for `collaboration\.spawn_agent`/);
    assert.match(text, /--codex-reviewer-spawn-unavailable/);
    assert.match(text, /coordinator work-order pull/);
  }
});
const RULE_ID = /\b[A-Z][A-Z0-9]*(?:-[A-Z0-9]+){2,}\b/g;
const LAUNCHER = 'dev-loops-run --repo-root "$W" ';
// The launcher prefix in the template (`"$W"`) or in a substituted round (the literal checkout, single-quoted).
const LAUNCHER_RE = /^dev-loops-run --repo-root (?:"[^"]*"|'(?:[^']|'\\'')*') /;

// Every backticked command in the runbook (launcher form and prefixless `gate <sub>` form), in text order.
// The runbook proper ends at `## Dispatch`; the later sections hold the dispatch boundary, result, boundary and typed-result rules, which hold no round step.
function runbookCommands(text = runbook.split("\n## Dispatch")[0]) {
  const commands = [];
  for (const [, span] of text.matchAll(/`([^`\n]+)`/g)) {
    const body = span.replace(LAUNCHER_RE, "");
    const gate = body.match(/^(?:cli\/index\.mjs )?gate (\S+)/);
    const direct = body.match(/^(scripts\/\S+\.mjs)/);
    if (!gate && !direct) continue;
    const script = gate ? SUBCOMMAND_ROUTES.gate[gate[1]] : direct[1];
    commands.push({ span, script, name: gate ? gate[1] : path.basename(script, ".mjs"), flags: [...body.matchAll(/(?:^|\s)(--[a-z][a-z-]*)/g)].map((m) => m[1]) });
  }
  return commands;
}

const commandOf = (name, predicate = () => true) => runbookCommands().find((c) => c.name === name && c.span.startsWith(LAUNCHER) && predicate(c.span));
const usageOf = (script) => {
  const result = spawnSync(process.execPath, [resolveScriptPath(script, ROOT), "--help"], { encoding: "utf8" });
  return { status: result.status, text: `${result.stdout}${result.stderr}` };
};
// Whether a shell line leaves an expansion outside double quotes, where a spaced path or a JSON array would split.
const hasUnquotedExpansion = (span) => /\$[A-Za-z{(]/.test(span.replace(/"[^"]*"/g, '""'));
const shellArgs = (snippet, env) => spawnSync("sh", ["-c", `printf '%s\\n' ${snippet}`], { encoding: "utf8", env }).stdout.split("\n").slice(0, -1);

// The AC2 scan: a contract link is a procedure link unless it cites a rule or section and names no round procedure or the coordinator rule.
const CONTRACT_LINK = /\]\([^)]*gate-review-sub-loop-contract/;
const CITED_RULE = /`[A-Z][A-Z0-9]*(?:-[A-Z0-9]+){2,}`|\brules?\b|\bsections?\b/;
const PROCEDURE = /GATE-EXEC-GATE-COORDINATOR|gate[- ]coordinator.{0,80}(?:procedure|steps|round)|(?:procedure|steps|round).{0,80}gate[- ]coordinator|round procedure|\b(?:run|runs|running|execute|follows?)\b[^`]{0,40}\bround\b/i;
const linksAsProcedure = (line) => CONTRACT_LINK.test(line) && (!CITED_RULE.test(line) || PROCEDURE.test(line));

test("AC1: the runbook pins the exact command sequence and each contract-owned input binding", () => {
  assert.equal(built.ok, true);
  assert.equal(SUBCOMMAND_ROUTES.gate.runbook, undefined, "gate runbook is no longer a command");
  const names = runbookCommands().map((c) => c.name);
  assert.deepEqual(names, [
    "resolve-validation", "capture-review-threads", "resolve-gate-dispatch", "capture-review-threads", "write-findings-log", "write-gate-context", "spec-context", "resolve-angle-carry-forward",
    "wait-pr-checks", "emit-fanout-dispatch", "emit-fanout-dispatch", "resolve-role", "resolve-role", "wait-for-units", "consolidate-fanin",
    "run-second-model-review", "wait-for-units", "emit-judge-work-order", "resolve-role", "wait-for-units", "spec-context", "judge-pass", "write-findings-log",
  ]);
  for (const { name, script } of runbookCommands()) assert.ok(existsSync(resolveScriptPath(script, ROOT)), `${name} runs no script: ${script}`);
  for (const [contractText, runbookText] of CONTRACT_PINS) {
    assert.ok(docsText.includes(contractText), `the contract no longer holds: ${contractText}`);
    assert.ok(runbook.includes(runbookText), `the runbook no longer projects: ${runbookText}`);
  }
  // Inputs the contract owns: the fan-in ledger feeds the judge emit and the judge pass, and the enriched ledger feeds the log.
  assert.match(commandOf("consolidate-fanin").span, /--ledger-out "<F>\/ledger\.json"/);
  assert.match(commandOf("emit-judge-work-order").span, /--findings-file "<F>\/ledger\.json"/);
  const pass = commandOf("judge-pass").span;
  assert.match(pass, /--findings-file "<F>\/ledger\.json"/);
  assert.match(pass, /--out "\$A\/act-list\.json" --ledger-out "<F>\/enriched-ledger\.json" --approvals-out "\$A\/approvals\.json"/);
  const log = commandOf("write-findings-log", (s) => s.includes("--judge-verdict")).span;
  assert.match(log, /--findings-file "<F>\/enriched-ledger\.json" --judge-verdict "\$J\/judge-verdict\.json"/);
  assert.doesNotMatch(log, /--verdict /);
  assert.doesNotMatch(runbook, /findings-array|jq '\.findings'/);
  assert.match(runbook, /On a `judgeSkipped` round or on `review` pass `--findings-file "<F>\/ledger\.json"` and no `--judge-verdict`/);
  assert.match(runbook, /actList: \$A\/act-list\.json/);
  assert.match(runbook, /verdict: <persisted verdict from the log in step 14>/);
  assert.match(runbook, /`jq -r \.verdict <path>` and return that persisted verdict, not the fan-in verdict/);
  // Keyed round state: gate and head key the fan-in and act-list directories.
  assert.match(runbook, /`<F>` stands for the literal value of `round\.paths\.fanin`\./);
  assert.match(runbook, /^A="\$W\/tmp\/gate-judge\/\$SLUG\/pr-\$N\/\$GATE-\$H"/m);
  assert.doesNotMatch(runbook, /gate-fanin-\$N/);
  // The round is derived by the emitter, never passed.
  assert.doesNotMatch(commandOf("emit-judge-work-order").span, /--round/);
  assert.match(runbook, /Pass no `--round`: the emitter derives it/);
  // The PR base is a variable, never a literal.
  assert.doesNotMatch(runbook, /--base main/);
  assert.match(commandOf("resolve-gate-dispatch").span, /--base "origin\/\$BASE"/);
  // The resolver reads the live gate:full label itself (#3688); no manual flag.
  assert.match(commandOf("resolve-gate-dispatch").span, /--repo "\$R" --pr "\$N"/);
  assert.doesNotMatch(runbook, /Add `--full-label` on `gate:full`\./);
  assert.match(commandOf("write-gate-context").span, /--base "\$BASE"/);
  // Spec identity precedes the resolver, which stamps it on the carry-forward plan.
  assert.ok(names.indexOf("spec-context") < names.indexOf("resolve-angle-carry-forward"));
  assert.match(commandOf("resolve-angle-carry-forward").span, /--spec-authority "\$G\/\$GATE-\$H\.spec-identity\.json"/);
  assert.match(runbook, /Spec identity, before the resolver and dispatch/);
  // Validation: one fixed command; the resolver selects the profile and suites.
  assert.match(commandOf("resolve-validation").span, /--profile auto --repo "\$R"/);
  assert.doesNotMatch(commandOf("resolve-validation").span, /--suite/);
  assert.doesNotMatch(runbook, /resolveTargetedValidation/);
  // Dispatch in waves and join with --timeout.
  assert.match(runbook, /Waves \(GATE-EXEC-FANOUT-CAPACITY[^)]*\)\. Split the emitted units into waves of at most `maxConcurrent`/);
  assert.match(runbook, /gate wait-for-units --emit-plan "\$G\/\$GATE-\$H\.emit-plan\.json" --unit <scope> --timeout 540`/);
  assert.match(runbook, /gate wait-for-units --judge-plan <planPath> --timeout 540`/);
  assert.ok(fanoutRules.includes("wait-for-units --emit-plan <path> [--unit <scope>]"), "contract no longer shows the --emit-plan/--unit join");
  assert.match(fanoutRules, /maxConcurrent/);
  const agent = readFileSync(path.join(ROOT, "agents/gate-coordinator.agent.md"), "utf8");
  assert.match(agent, /pull-work-order\.mjs --role gate-coordinator <executionIdentity>/);
  assert.doesNotMatch(agent, /gate runbook/);
});

test("AC1: the review route skips the lifecycle steps and omits the CI, spec and judge flags", () => {
  assert.match(runbook, /skip steps 2b, 4, 5 and 11 to 13, omit `--spec-authority` \(steps 10 and 14\) and every judge flag/);
  for (const step of ["2b", "4", "5", "6"]) assert.match(runbook, new RegExp(`^${step}\\. [^\\n]*(?:Skip on \`review\`|Skip on \`review\` and)`, "m"), `step ${step} lacks its review skip`);
  assert.match(runbook, /`review` also passes no `--spec-authority`/);
  assert.match(runbook, /Pass `--ci-file`, the result of step 6/);
  assert.match(runbook, /Pass no `--ci-file`\. On `draft_gate` the emitter reads current-head CI itself/);
  assert.match(runbook, /The gate token is `draft` for `draft_gate` and `preApproval` for `pre_approval_gate`/);
});

test("AC1: the inline path prints its prerequisites, escalation check and a writer-valid write with --inline-reason and verifiedItems", () => {
  const step = runbook.split(/^2b\. /m)[1].split(/^3\. /m)[0];
  const write = commandOf("write-findings-log", (s) => s.includes("inline_single_agent")).span;
  for (const flag of ["--verdict clean", "--execution-mode inline_single_agent", '--inline-reason "$REASON"', '--findings-file "<F>/inline-findings.json"', "--spec-authority"]) assert.ok(write.includes(flag), `inline write lacks ${flag}`);
  assert.doesNotMatch(step, /\$VERDICT|`VERDICT`/);
  assert.ok(step.indexOf("do steps 3 and 4") < step.indexOf("inline-findings.json") && step.indexOf("--inline-severities") < step.indexOf(write), "the inline prerequisites and escalation check precede the write");
  assert.match(step, /\{ "findings": \[\.\.\.\], "verifiedItems": \[\.\.\.\], "priorItems": \[\.\.\.\] \}/);
  assert.ok(step.indexOf(`REASON="$(jq -r '.reason + (if .source then " (" + .source + ")" else "" end)' "<F>/dispatch.json")"`) < step.indexOf(write), "REASON is set before the write uses it");
  assert.match(commandOf("resolve-gate-dispatch").span, /> "<F>\/dispatch\.json"/);
  assert.match(runbook, /\nREASON=<resolver reason>\n/);
});

test("AC4: the inline step verifies rows by reading the diff, the PR body and the validation record, runs no suite and reports an unverified row with defectKey", () => {
  const step = runbook.split(/^2b\. /m)[1].split(/^3\. /m)[0];
  assert.match(step, /verify each PR-body Acceptance criteria and Definition of done row only by reading the diff, the PR body and the validation record/);
  assert.match(step, /run no suite/);
  assert.match(step, /Report every row you do not verify as a finding with `defectKey` set to the row label/);
  assert.match(step, /a row with no ID prefix is reported with no `defectKey` and its summary quotes the row/);
});

test("step 2b verifies a CI row from the validation record at that head", () => {
  const step = runbook.split(/^2b\. /m)[1].split(/^3\. /m)[0];
  const sentence = step.match(/Verify a row for green CI[^.]*\./)?.[0] ?? "";
  assert.ok(sentence.includes("`$H`"), sentence);
  assert.ok(sentence.includes('`authority: "ci-authoritative"`'), sentence);
  assert.ok(sentence.includes('`currentHeadCi: "success"`'), sentence);
});

test("AC1: a resolver fallback continues with full dispatch, CI opt-out continues, and the zero count omits the flag", () => {
  assert.match(runbook, /jq -e --arg p "\$PREV" '\.fallback == true and \.prevHead == \$p' "\$G\/\$GATE-\$H\.carry-forward-plan\.json"/);
  assert.match(runbook, /carry nothing and continue with the full dispatch\. On any other non-zero exit stop and hand back the refusal/);
  assert.match(runbook, /unless the gate's `requireCi` is false \(`gates\.preApproval`\): stop on that refusal, and continue when `requireCi` is false/);
  assert.match(runbook, /unless `gates\.draft` sets `requireCi` false: stop on that refusal\./);
  assert.match(runbook, /At a `count` of 0 omit `--expected-dispatch-units`/);
  assert.match(runbook, /A `count` of 0 means every angle is carried: dispatch no reviewer, skip steps 8 and 9, and continue at step 10/);
});

test("AC1: spec source is routed, never defaulted to the PR body", () => {
  const step = runbook.split(/^4\. /m)[1].split(/^5\. /m)[0];
  assert.match(step, /`--issue <n>` for the single issue the gate context links, `--pr "\$N"` only for `pr_body` authority/);
  assert.match(step, /With no source or several issues, stop and hand back the ambiguity/);
  assert.doesNotMatch(commandOf("spec-context").span, /--pr /);
});

test("AC1: shell values are quoted, so a spaced path and a JSON array reach the CLI as one argument", () => {
  for (const { span } of runbookCommands().filter((c) => c.span.startsWith(LAUNCHER))) assert.equal(hasUnquotedExpansion(span), false, `unquoted expansion: ${span}`);
  assert.equal(hasUnquotedExpansion("--carried-angles $CARRIED"), true, "the probe detects an unquoted expansion");
  for (const assignment of ['W="<target.checkout of your context>"', 'R="<target.repo>"', 'SLUG="$(echo "$R" | tr / -)"', 'G="$W/tmp/gate-context/$SLUG/pr-$N"']) assert.ok(runbook.includes(assignment), `unquoted assignment: ${assignment}`);
  const env = { PATH: process.env.PATH, W: "/tmp/a b", G: "/tmp/a b/g", SLUG: "o-r", N: "7", GATE: "draft_gate", H: "abc", CARRIED: '["x y","z"]', PLAN: "/tmp/a b/plan.json" };
  const [carried] = shellArgs('--carried-angles "$CARRIED"', env).slice(1);
  assert.equal(carried, '["x y","z"]');
  const consolidate = commandOf("consolidate-fanin").span.split(" > ")[0].replace(`${LAUNCHER}cli/index.mjs gate consolidate-fanin`, "").replace("<n>", "3").replaceAll("<F>", "/tmp/a b/f");
  const args = shellArgs(consolidate, env);
  assert.equal(args[args.indexOf("--findings-dir") + 1], "/tmp/a b/tmp/gate-reviews/o-r/pr-7/draft_gate-abc");
  assert.equal(args[args.indexOf("--ledger-out") + 1], "/tmp/a b/f/ledger.json");
});

test("AC2: the gate coordinator never references the contract, and no agent links it as the round procedure", () => {
  const coordinator = readFileSync(path.join(ROOT, "agents/gate-coordinator.agent.md"), "utf8");
  assert.doesNotMatch(coordinator, /gate-review-sub-loop-contract/);
  for (const file of readdirSync(path.join(ROOT, "agents")).filter((f) => f.endsWith(".agent.md"))) {
    for (const line of readFileSync(path.join(ROOT, "agents", file), "utf8").split("\n")) {
      assert.equal(linksAsProcedure(line), false, `${file}: contract link as the round procedure: ${line.slice(0, 120)}`);
    }
  }
});

test("AC2: the link scan accepts a rule citation and rejects each procedure link", () => {
  const link = "[Gate Review Sub-Loop Contract](../skills/docs/gate-review-sub-loop-contract.md)";
  assert.equal(linksAsProcedure(`Cite \`GATE-EXEC-HARNESS-JOIN\` in ${link}.`), false);
  assert.equal(linksAsProcedure(`Run the round as ${link} defines it.`), true);
  assert.equal(linksAsProcedure(`Run the round as \`GATE-EXEC-GATE-COORDINATOR\` in ${link} defines it.`), true);
  assert.equal(linksAsProcedure("Run the round with no contract link."), false);
});

// Obligations the contract assigns to the coordinator that the runbook deliberately omits (none today).
const OUT_OF_SCOPE = new Map();

test("AC3: every rule ID in the runbook resolves to a rule marker, and every coordinator-owned GATE-EXEC rule is named", () => {
  const marked = new Set();
  for (const f of readdirSync(DOCS).filter((n) => n.endsWith(".md"))) {
    for (const m of readFileSync(path.join(DOCS, f), "utf8").matchAll(/<!--\s*rule:\s*([A-Z0-9-]+)\s*-->/g)) marked.add(m[1]);
  }
  // The worker rules that precede the source name rules outside skills/docs, so scan the source.
  for (const id of runbookRuleIds(readFileSync(TEMPLATE_SOURCE, "utf8"))) assert.ok(marked.has(id), `${id} has no rule marker`);
  // Owned by the coordinator: named in its own rule body, in its agent definition, or listed here.
  const body = coordinatorRules.split("<!-- rule: GATE-EXEC-GATE-COORDINATOR -->")[1].split(/<!-- rule: /)[0];
  const agent = readFileSync(path.join(ROOT, "agents/gate-coordinator.agent.md"), "utf8");
  const listed = ["GATE-EXEC-OPERATOR-FOCUS", "GATE-EXEC-REVIEWER-BUDGET-PREFLIGHT", "GATE-EXEC-BUILD-ONCE-SEED", "GATE-EXEC-FANOUT-SEQUENTIAL-FALLBACK", "GATE-EXEC-COLLECTABLE-DISPATCH", "GATE-EXEC-EXECUTION-RECORD", "GATE-EXEC-FANOUT-CAPACITY", "GATE-EXEC-FIRST-WAVE-RELEASE", "GATE-EXEC-FANOUT-DISPATCH-EMIT", "GATE-EXEC-VALIDATION-RESOLUTION", "GATE-EXEC-ANGLE-CARRY-FORWARD", "GATE-EXEC-CARRY-FORWARD-PLAN-REQUIRED", "GATE-EXEC-ARTIFACT-HEAD-STAMP", "GATE-EXEC-DISPOSITION-LEDGER", "GATE-EXEC-PROPORTIONALITY", "GATE-EXEC-LIGHT-ESCALATION", "GATE-EXEC-ROUND-RETIREMENT", "GATE-EXEC-NO-DEAD-END", "GATE-EXEC-DISPATCH-RETRY-BACKOFF", "RECOVERY-COMMAND-REQUIRED"];
  const owned = new Set([...`${body}\n${agent}`.match(RULE_ID), ...listed].filter((id) => id.startsWith("GATE-EXEC-") || id === "RECOVERY-COMMAND-REQUIRED"));
  for (const id of owned) {
    if (OUT_OF_SCOPE.has(id)) continue;
    assert.ok(marked.has(id), `${id} has no rule marker`);
    assert.ok(runbook.includes(id), `${id} is a coordinator obligation but dropped from the runbook`);
  }
  for (const word of ["units_stalled", "round_retired", "ci_not_green", "head_changed", "FANOUT_UNAVAILABLE", "judgeSkipped", "budget_shortfall", "inline_single_agent", "--available-reviewers", "--operator-focus-file"]) assert.ok(runbook.includes(word), `${word} dropped from the runbook`);
});

test("AC3: the runbook states the retry schedule, hard-4xx escalation, judge-pass rerun and approvals obligations", () => {
  assert.match(runbook, /Retry the same unit on a transient 429 or 5xx after 30s, 60s and 120s, and after 120s for each later repeat\./);
  assert.match(runbook, /Never abort the round on a transient failure\. After three failed attempts on a unit, halve the concurrency through `backoffMaxConcurrent`, recompute the waves, then fall back to foreground one-at-a-time dispatch\. On a hard 4xx \(for example 402\) retry nothing and escalate to the supervisor at once/);
  assert.doesNotMatch(runbook, /retry it once|fails after one retry|dispatch fails after/i);
  assert.match(runbook, /a dispatch fails with a hard 4xx/);
  assert.match(runbook, /On any other failure rerun steps 11 to 13 once at the same head[^.]*; stop on a second failure/);
  assert.match(runbook, /When it fails with `humanDecisionRequired` \(exit 1\), stop at once at the human spec decision/);
  assert.match(usageOf("scripts/loop/judge-pass.mjs").text, /humanDecisionRequired/);
  assert.match(runbook, /PJ="\$\(dev-loops-run --repo-root "\$W" cli\/index\.mjs gate prior-heads --repo "\$R" --pr "\$N" --gate "\$GATE" --head-sha "\$H"\)"/);
  assert.match(runbook, /PRIORS="\$\(jq -r '\.priorHeads\[\]' <<<"\$PJ"\)"; PREV="\$\(jq -r '\.priorHeads\[-1\] \/\/ empty' <<<"\$PJ"\)"/);
  assert.match(runbook, /a step 10 stop; gate prior-heads exits non-zero;/);
  assert.doesNotMatch(runbook, /dispatch arguments/);
  assert.match(runbook, /--prior-approvals "\$W\/tmp\/gate-judge\/\$SLUG\/pr-\$N\/\$GATE-<head>\/approvals\.json"` for the latest head in `\$PRIORS` whose file exists\. When none exists \(fresh approval chain\) omit it and the `--changed-paths`\/`--coverage-map` pair/);
  assert.match(runbook, /`--changed-paths <file> --coverage-map <file>` together/);
  assert.match(runbook, /changed-paths --base <approvals head> --head "\$H"`/);
});

test("steps 9 and 12 and the stop conditions stop a hard 4xx or a capacity error with dispatch_escalated", () => {
  assert.match(runbook, /A capacity error \(exhausted credits, balance, quota or usage limit, any or no status code\) is a hard 4xx\. Join running units, then stop with `dispatch_escalated`/);
  assert.match(runbook, /On a judge failure that is neither a hard 4xx nor a capacity error, emit and dispatch once more at the same head\. Otherwise stop with `dispatch_escalated`/);
  assert.match(runbook, /a dispatch fails with a hard 4xx or a capacity error \(`dispatch_escalated`: role `review`\/`judge`, gate, head, verbatim error\)/);
});

test("a contract that loses dispatch_escalated fails closed as contract_drift", () => {
  withPackage((docsDir) => {
    writeFileSync(path.join(docsDir, FANOUT_FILE), fanoutRules.replaceAll("dispatch_escalated", "a stop"));
    const body = buildGateRunbook({ docsDir });
    assert.equal(body.reason, "contract_drift");
    assert.match(body.error, /dispatch_escalated/);
  });
});

test("AC3: a contract that loses a pinned phrase fails closed as contract_drift", () => {
  withPackage((docsDir) => {
    writeFileSync(path.join(docsDir, FANOUT_FILE), fanoutRules.replaceAll("30s/60s/120s", "a backoff schedule"));
    const body = buildGateRunbook({ docsDir });
    assert.equal(body.ok, false);
    assert.equal(body.reason, "contract_drift");
    assert.match(body.error, /30s\/60s\/120s/);
    assert.match(body.recovery, /^operator: /);
  });
});

test("AC3: a pin that only a non-gate doc holds still fails closed as contract_drift", () => {
  withPackage((docsDir) => {
    writeFileSync(path.join(docsDir, FANOUT_FILE), fanoutRules.replaceAll("30s/60s/120s", "a backoff schedule"));
    writeFileSync(path.join(docsDir, "anti-patterns.md"), "30s/60s/120s\n", { flag: "a" });
    assert.equal(buildGateRunbook({ docsDir }).reason, "contract_drift");
  });
});

test("the runbook keeps the carry set on a stopped round and resumes a round with a keyed plan through --pending", () => {
  assert.match(runbook, /set `CARRIED` from it and add `--carried-angles "\$CARRIED"` here/);
  const step = runbook.slice(runbook.indexOf("\n7. Emit."), runbook.indexOf("\n8. "));
  assert.match(step, /With `\$G\/\$GATE-\$H\.emit-plan\.json` or its `\.prior` sidecar and no findings log \(`\$T\/gate-findings\/\$SLUG\/pr-\$N\/\$GATE-\$H\.json`\), add `--pending`, never a full emission; its all-finished refusal, outside a replacement pass, runs fan-in \(step 10\) without `--expected-dispatch-units`\. After a carry-forward/);
  assert.match(step, /Else emit in full: a head with a findings log keeps its posted-verdict refusal\. `GATE-EXEC-RETIREMENT-RECOVERY-EXCEPTION` \(Stop conditions\) owns the `operator:` retirement\./);
  assert.doesNotMatch(step, /approved question|GATE-COMMENT-BLOCKED-BY/);
  assert.doesNotMatch(runbook, /every angle completed and no `\.rejudge`, emit without `--pending`/);
});

test("AC1: the runbook states the emit-once rule and how to read the saved emitter output without jq", () => {
  assert.match(runbook, /else use your file-read tool/);
  const step = runbook.slice(runbook.indexOf("\n7. Emit."), runbook.indexOf("\n8. "));
  assert.match(step, /Never re-run it to view output, `--jq` or not: that breaks the round\./);
});

test("AC4: every runbook command and prose flag appears in its CLI usage, every --help exits 0, and the template source stays within 24,000 characters", () => {
  // The source (the runbook with its dispatch, result and boundary sections) carries no checkout path, so its length is the budget.
  const length = readFileSync(TEMPLATE_SOURCE, "utf8").length;
  assert.ok(length <= 24000, `the template source is ${length} characters`);
  const commands = runbookCommands();
  assert.ok(commands.every((c) => c.script && c.script !== "..."), "the launcher placeholder is not a command");
  const usage = new Map();
  for (const { script, flags } of commands) {
    if (!usage.has(script)) {
      const { status, text } = usageOf(script);
      assert.equal(status, 0, `${script} --help exited ${status}`);
      assert.match(text, /Usage:/, `${script} printed no usage`);
      usage.set(script, text);
    }
    // A flag counts only as a whole token, not as the prefix of a longer flag.
    for (const flag of flags) assert.match(usage.get(script), new RegExp(`${flag}(?![\\w-])`), `${script} usage lacks ${flag}`);
  }
  assert.equal(usage.size, new Set(commands.map((c) => c.script)).size);
  assert.ok(usage.size >= 13, `only ${usage.size} distinct scripts`);
  // Flags named in prose must exist in some script the runbook runs (`--review` is the dev-loop route name, not a script flag).
  const everyUsage = [...usage.values()].join("\n");
  for (const flag of new Set(runbook.match(/--[a-z][a-z-]*/g))) {
    if (flag === "--review" || flag === "--arg" || flag === "--role" || flag === "--repo-root") continue; // `--arg` is a jq flag; `--role` and `--repo-root` belong to the pull and launcher lines
    assert.match(everyUsage, new RegExp(`${flag}(?![\\w-])`), `no script usage lists the prose flag ${flag}`);
  }
});

test("AC4: the command extractor reads prefixless and repeated forms and skips the launcher placeholder", () => {
  const sample = [
    "`dev-loops-run --repo-root \"$W\" ...`",
    "`dev-loops-run --repo-root \"$W\" cli/index.mjs gate resolve-role --role review --harness \"$HARNESS\"`",
    "`gate resolve-role --role judge --harness \"$HARNESS\"`",
    "`dev-loops-run --repo-root \"$W\" scripts/loop/spec-context.mjs --repo \"$R\"`",
  ].join("\n");
  const found = runbookCommands(sample);
  assert.deepEqual(found.map((c) => c.name), ["resolve-role", "resolve-role", "spec-context"]);
  assert.deepEqual(found[1].flags, ["--role", "--harness"]);
});

test("AC5: a missing contract or an unresolved rule marker fails closed with an operator recovery that names the absolute file or rule ID", () => {
  const recovery = "then pull the role template again.";
  withPackage((docsDir) => {
    const missing = buildGateRunbook({ docsDir });
    assert.equal(missing.reason, "contract_missing");
    assert.match(missing.recovery, /^operator: /);
    assert.ok(missing.recovery.includes(path.join(docsDir, CONTRACT_FILE)), "the recovery names the absolute contract file");
    assert.ok(missing.recovery.endsWith(recovery));
  }, { docs: false });
  withPackage((docsDir) => {
    writeFileSync(path.join(docsDir, FANOUT_FILE), readFileSync(path.join(docsDir, FANOUT_FILE), "utf8").replace("<!-- rule: GATE-EXEC-HARNESS-JOIN -->", ""));
    const body = buildGateRunbook({ docsDir });
    assert.equal(body.reason, "rule_unresolved");
    assert.match(body.recovery, /^operator: .*GATE-EXEC-HARNESS-JOIN/);
    assert.ok(body.recovery.endsWith(recovery));
    assert.doesNotMatch(body.recovery, /git checkout|gate runbook/);
  });
});

test("AC4: a docs directory that lacks an actor gate doc refuses contract_missing and names that file", () => {
  withPackage((docsDir) => {
    rmSync(path.join(docsDir, FANOUT_FILE));
    const body = buildGateRunbook({ docsDir });
    assert.equal(body.reason, "contract_missing");
    assert.ok(body.error.includes(path.join(docsDir, FANOUT_FILE)), "the error names the missing actor doc");
    assert.ok(body.recovery.includes(path.join(docsDir, FANOUT_FILE)), "the recovery names the missing actor doc");
  });
});

test("AC5: an uppercase hyphenated package directory name is not read as a rule ID", () => {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), "gate-runbook-")));
  const pkg = path.join(base, "MY-PKG-DIR");
  try {
    mkdirSync(path.join(pkg, "agents/templates"), { recursive: true });
    cpSync(TEMPLATE_SOURCE, path.join(pkg, "agents/templates/gate-coordinator.md"));
    cpSync(path.join(ROOT, "skills"), path.join(pkg, "skills"), { recursive: true });
    const result = buildGateRunbook({ docsDir: path.join(pkg, "skills/docs") });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.runbook, runbook, "the template holds no checkout path, so the same bytes build under another root");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("AC6: Pi, Claude Code and Codex read the same round brief through the agent definition and its generated asset", () => {
  const source = readFileSync(path.join(ROOT, "agents/gate-coordinator.agent.md"), "utf8");
  const claude = readFileSync(path.join(ROOT, ".claude/agents/gate-coordinator.md"), "utf8");
  // Pi and Codex read agents/gate-coordinator.agent.md directly; no generated Pi or Codex asset is tracked. Claude Code reads the generated copy.
  for (const text of [source, claude]) {
    assert.ok(text.includes("`dev-loops-run scripts/github/pull-work-order.mjs <executionIdentity>`"));
    assert.ok(text.includes("`dev-loops-run scripts/github/pull-work-order.mjs --role gate-coordinator <executionIdentity>`"));
    assert.match(text, /On any pull failure \(a refusal, or an error with no `recovery` field\), stop and return the error as the round result, and run no recovery\./);
    assert.doesNotMatch(text, /gate runbook|follow its `recovery` field/);
  }
  assert.match(source, /^tools: .*\bsubagent\b/m, "Pi dispatches through the subagent tool");
  assert.equal(runbook.split("\n").filter((line) => line.includes("Models (MAIN-CLAUDE-DISPATCH-MODEL)")).length, 1, "one model rule");
  // The Pi step on the same runbook keeps the blocking join, and the harness-neutral dispatch rules stay named.
  assert.match(runbook, /On Pi: ONE `subagent_workflow\(\{ file, cwd, async: false, options: \{ timeoutMs \} \}\)` call, one `runs\.all`, a unique key per unit/);
  assert.match(runbook, /On Pi the blocking `subagent_workflow` call is the join\./);
  assert.match(runbook, /GATE-EXEC-HARNESS-JOIN/);
});

test("issue 3884: a refused fan-in runs one --pending --retry-pending replacement pass, and a second refusal stops as units_stalled", () => {
  const step = runbook.split(/^10\. /m)[1].split(/^11\. /m)[0];
  assert.match(step, /The first non-zero exit of a round starts one replacement pass/);
  assert.match(step, /starts one replacement pass \(GATE-EXEC-WAVE-JOIN\)/);
  assert.match(step, /A non-zero exit of that emission stops with `units_stalled`, the first refusal, `missing` empty\./);
  assert.match(step, /A second refusal stops with `units_stalled`; `missing` names each replacement stdout unit/);
  assert.match(step, /step 7 with `--pending --retry-pending`, steps 8 and 9 for its stdout `units`, fan-in again with its `count`/);
  assert.match(step, /The siblings stay `resumed: true`; post no verdict between\./);
  assert.match(step, /Except: a first-refusal `recovery` emission without `--pending` runs once; step 8\./);
  assert.match(step, /First `gate_context_unreadable`: `recovery` once, fan-in again, no replacement\./);
  assert.doesNotMatch(step, /v1\.2\.0|hand[- ]?back|\bask\b|retire|retirement|--retry-crashed/i);
});

test("issue 3723: the round-result block returns questions from judge-pass", () => {
  assert.match(runbook, /\noverridden, questions: from judge-pass, if present\n/);
});

test("the second-model wrapper runs once per round, only in the second-model section, after the angle units and before the judge work order", () => {
  const source = readFileSync(TEMPLATE_SOURCE, "utf8");
  // One step serves grouped and per-angle dispatch: it follows the fan-in, so the unit count does not change the call count.
  assert.equal(source.split("run-second-model-review.mjs").length - 1, 1);
  assert.equal(filterTemplateSections(source, ["gate:draft_gate", "second-model"]).split("run-second-model-review.mjs").length - 1, 1);
  for (const gate of ["gate:draft_gate", "gate:pre_approval_gate", "gate:review"]) assert.doesNotMatch(filterTemplateSections(source, [gate]), /run-second-model-review/, gate);
  const at = (text) => runbook.indexOf(text);
  // After the fan-in, so a step 7 stop loses no paid review; a count of 0 jumps to step 10 and still reaches it.
  assert.ok(at("\n7. Emit") < at("\n10. Fan-in") && at("\n10. Fan-in") < at("\n10b. Second model") && at("\n10b. Second model") < at("\n11. Judge work order"));
  assert.match(runbook.slice(at("\n10b. Second model"), at("\n11. Judge work order")), /No outcome, exit 2 included, stops the round or runs a `recovery`\./);
  // A review past 180 s is backgrounded on Claude Code: join its result file before the judge work order.
  const join = runbook.slice(at("\n10b. Second model"), at("\n11. Judge work order"));
  assert.ok(join.includes('--artifact "$T/gate-judge/$SLUG/pr-$N/second-model-$H.json" --after "<F>/ledger.json" --timeout 540'));
  assert.match(join, /`all_done` or `timeout`: step 11\)\. Never rerun the wrapper\./);
  assert.match(source,/\nsecondModelError: step 10b exit 2 `error`\n/);
});

test("issue 3590: one FOCUS file feeds steps 3, 7, 10b and 11", () => {
  for (const [from, to] of [["\n3. Context", "\n4. Spec identity"], ["\n10b. Second model", "\n11. Judge work order"], ["\n7. Emit", "\n8. Waves"],["\n11. Judge work order", "\n12. Dispatch the judge"]]) {
    assert.match(runbook.slice(runbook.indexOf(from), runbook.indexOf(to)), /--operator-focus-file "\$FOCUS"/, from);
  }
  assert.equal(runbook.split("No `FOCUS`: omit it.").length - 1, 4);
  assert.doesNotMatch(runbook, /decision file|focus\.json|hand back the conflict/);
  assert.match(runbook, /\nFOCUS=<path of the pinned required read of kind operator-focus, else unset>\n/);
});

// issue 3745: the Bash gate resolves a redirect target only from a literal path, so the context carries the round's literal
// directories and the coordinator writes each command with them.
const HEAD = "a".repeat(40);
const ROUND_VARIABLE = /\$\{?(?:W|R|N|GATE|H|SLUG|G|F|A|D)(?![A-Za-z0-9_])/g;
const HOOK = path.join(ROOT, ".claude/hooks/pre-tool-use-bash-gate.mjs");
const emitRound = (root, extra = []) => {
  initGitFixture(root, { branch: "issue-1" });
  ensureTrustConfigCheckout(root, EMIT);
  // The draft_gate emitter reads the PR labels through the `gh` on its PATH.
  const bin = path.join(root, "gh-bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, "gh"), "#!/bin/sh\necho '{\"labels\":[]}'\n", { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  const emitted = spawnSync(process.execPath, [EMIT, "--repo", "o/r-x", "--pr", "7", "--gate", "draft_gate", "--head-sha", HEAD, "--harness", "claude", ...extra], { cwd: root, encoding: "utf8", env });
  assert.equal(emitted.status, 0, emitted.stderr || emitted.stdout);
  const plan = JSON.parse(readFileSync(path.join(root, "tmp/gate-coordinator-work-orders/o-r-x/pr-7", `draft_gate-${HEAD}`, "current.json"), "utf8"));
  return plan.workOrder;
};
const withRoot = (fn) => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "gate-runbook-")));
  try { return fn(root); } finally { rmSync(root, { recursive: true, force: true }); }
};
const literalRound = (text, order) => {
  const values = { W: order.target.checkout, R: order.target.repo, N: String(order.target.pr), GATE: order.gate, H: order.headSha, SLUG: "o-r-x", G: order.round.paths.context, F: order.round.paths.fanin, A: order.round.paths.judge, D: path.join(order.roleTemplate.toolchainRoot, "skills/docs") };
  return text.replaceAll("<F>", values.F).replace(ROUND_VARIABLE, (match) => values[match.replace(/[${}]/g, "")]);
};

test("issue 3745: the context carries the round's literal directories and agent types, and its commands resolve under <W>/tmp", () => {
  withRoot((root) => {
    const order = emitRound(root);
    assert.deepEqual(order.round.paths, {
      context: `${root}/tmp/gate-context/o-r-x/pr-7`, fanin: `${root}/tmp/gate-fanin/o-r-x/pr-7/draft_gate-${HEAD}`, judge: `${root}/tmp/gate-judge/o-r-x/pr-7/draft_gate-${HEAD}`,
    });
    assert.deepEqual(Object.keys(order.round.agentTypes), ["review", "judge"]);
    assert.deepEqual({ repo: order.target.repo, pr: order.target.pr, checkout: order.target.checkout, gate: order.gate, headSha: order.headSha }, { repo: "o/r-x", pr: 7, checkout: root, gate: "draft_gate", headSha: HEAD });
    const text = literalRound(runbook, order);
    const targets = runbookCommands(text).flatMap((c) => shellWriteTargets(c.span)).filter((t) => t.op === "write" && (t.unresolvable || t.path.startsWith("/")));
    assert.ok(targets.length >= 9);
    for (const t of targets) {
      assert.equal(t.unresolvable, false, JSON.stringify(t));
      assert.ok(t.path.startsWith(`${root}/tmp/`), t.path);
    }
  });
});

test("every round command passes the coordinator Bash hook when only <F> is replaced by a literal path", () => {
  assert.doesNotMatch(runbook, /(?<![A-Za-z0-9_])F=|\$\{?F(?![A-Za-z0-9_])/, "the template neither assigns nor uses a variable F");
  withRoot((root) => {
    const order = emitRound(root);
    // The hook resolves a path against the repository it runs in, so <F> names a path under this checkout.
    const fanin = order.round.paths.fanin.replace(order.target.checkout, realpathSync(ROOT));
    const spans = [...runbook.replaceAll("<F>", fanin).matchAll(/`([^`\n]+)`/g)].map((m) => m[1]).filter((s) => /^(?:dev-loops-run|jq|git -C|mkdir)\b/.test(s)).map((line) => line.replace(/<[^<>\n]+>/g, "sample"));
    assert.ok(spans.length >= 30, String(spans.length));
    for (const command of spans) {
      const result = spawnSync(process.execPath, [HOOK], { encoding: "utf8", timeout: 30_000, input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, agent_type: "gate-coordinator", cwd: ROOT }), env: { ...process.env, DEVLOOPS_COORDINATOR_READONLY: "1" } });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, "", command);
    }
  });
});

test("step 1 creates the round directories as its own command before any write", () => {
  const step1 = (text) => text.slice(text.indexOf("\n1. Head check"), text.indexOf("\n2. Validation"));
  assert.match(step1(runbook), /`mkdir -p "<F>" "\$A"`/);
  assert.doesNotMatch(runbook, /; mkdir/);
  assert.ok(runbook.indexOf("mkdir -p") < runbook.indexOf(" > "));
});

test("the review and judge dispatch types come from the context and pass the agent hook with and without the override", () => {
  assert.match(runbook, /`subagent_type` = `round\.agentTypes\.review` of your context/);
  assert.match(runbook, /`subagent_type` = `round\.agentTypes\.judge` of your context/);
  assert.doesNotMatch(runbook, /subagent_type: "/);
  withRoot((root) => {
    const types = Object.values(emitRound(root).round.agentTypes);
    assert.ok(types.every((type) => /^(?:dev-loops:)?(?:review|judge)$/.test(type)), types.join());
  });
  for (const [type, id] of [["review", "r1-abcdef01"], ["judge", "j1-abcdef01"]]) {
    const prompt = `Run \`dev-loops-run scripts/github/pull-work-order.mjs ${id}\`; follow its printed work order exactly. Exit 1: report its JSON verbatim, stop.`;
    assert.equal(decideAgentDispatch({ callerAgentType: "gate-coordinator", targetAgentType: type, prompt, agentOverrides: "review,judge" }).decision, "allow", type);
  }
});

test("the operator focus file is a pinned required read of the context when the dispatcher names one", () => {
  withRoot((root) => {
    const focus = path.join(root, "focus.json");
    writeFileSync(focus, '{ "round": "check the docs" }\n');
    const [read] = emitRound(root, ["--operator-focus-file", focus]).requiredReads;
    assert.deepEqual({ kind: read.kind, path: read.path, bytes: read.bytes, before: read.before }, { kind: "operator-focus", path: focus, bytes: 30, before: "round" });
    assert.match(read.sha256, /^[0-9a-f]{64}$/);
  });
});
