import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "bun:test";

import { GATE_DOCS } from "../../scripts/loop/gate-runbook.mjs";

const read = (file) => readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");
const gateText = () => GATE_DOCS.map((name) => read(`skills/docs/${name}`)).join("\n");
const JOIN = "gate wait-for-units --artifact <hand-back path>";

test("COORDINATOR-SINGLE-CHILD-JOIN is registered and carries the no-turn-end and Pi sentences", () => {
  const contract = read("skills/docs/gate-coordinator-fanout-contract.md");
  assert.ok(contract.includes("<!-- rule: COORDINATOR-SINGLE-CHILD-JOIN -->"));
  assert.ok(contract.indexOf("COORDINATOR-SINGLE-CHILD-JOIN -->") > contract.indexOf("rule: GATE-EXEC-HARNESS-JOIN"));
  assert.match(contract, /The hand-back path must not exist at dispatch: each fixer emission gets its own path, and the coordinator never reuses a hand-back path\./);
  assert.match(contract, /, and the child writes no extra marker, when the file parses as JSON and carries the terminal field its schema requires/);
  assert.doesNotMatch(contract, /\.done|staging|never satisfies the join/);
  assert.match(contract, /a parseable write without it satisfies the join after 10 unchanged seconds\. A review-body full-phase fixer is final on write \(ADR 0223\)/);
  assert.match(contract, /the stability window does not apply\. The join reads `headSha` as the terminal field of the act-list, threads and ci-failure full-phase fixer handoffs/);
  assert.doesNotMatch(contract, /handoffs \(`\{ headSha \}`\) carry no terminal field/);
  const fixerTemplate = read("agents/templates/fixer.md");
  assert.ok(fixerTemplate.includes('write the handoff `{ "headSha": "<full pushed SHA>" }` to `outputRefs[0]` with the Write tool') && fixerTemplate.includes("This is the last step."));
  assert.match(contract, /an artifact whose mtime is older than the reference is pending and the result reports `stale: true`, and a missing or relative `--after` exits 1/);
  const adr = read("docs/decisions/0218-slice-a-cap-round-chain-and-single-child-join.md");
  assert.match(adr, /satisfies the join after 10 unchanged seconds, for every hand-back type/);
  assert.doesNotMatch(adr, /leaves the join pending|only for a final hand-back/);
  assert.match(adr, /v1\.0\.9 follow-up slice on #2462 \(`--report-path`\), with a deadline of Tuesday 2026-11-03 evening/);
  assert.doesNotMatch(adr, /staging/);
  assert.match(contract, /A coordinator never ends its turn while a single child runs, before the `--artifact` join returns\./);
  assert.match(contract, /Pi: the coordinator joins the child with a blocking dispatch \(`async: false`\), `runs\.all` or `subagent_wait`.*`extension\/index\.ts` runs the foreground `async: false` child/);
  assert.ok(JSON.parse(read("skills/docs/required-rules.json")).requiredRules.some((rule) => rule.id === "COORDINATOR-SINGLE-CHILD-JOIN"));
});

const FALLBACK = "COORDINATOR-SINGLE-CHILD-JOIN-NOTIFICATION-FALLBACK";

test("the developer and quality templates write the hand-back file that the join rule reads", () => {
  const file = "tmp/work-order-executions/<executionIdentity>.handback.json";
  for (const template of ["agents/templates/developer.md", "agents/templates/quality.md"]) {
    assert.ok(read(template).includes(`On Claude Code, as the last step before the hand-back, write the JSON object \`{ "outcome": "done", "report": "<hand-back text>" }\` to \`${file}\` in the checkout of the order.`), template);
  }
  const contract = read("skills/docs/gate-coordinator-fanout-contract.md");
  assert.ok(contract.includes(`A developer or quality worker joins in the same way. \`--artifact\` is \`<checkout>/${file}\`. \`--after\` is \`<executionIdentity>.json\` in the same directory, which the emitter writes. After a \`timeout\`, follow \`${FALLBACK}\`. Act on \`report\`.`));
  assert.doesNotMatch(contract, /developer child writes none/);
  assert.ok(contract.includes("`<checkout>` is the `target.checkout` of the order, the `--repo-root` of its emitter call."));
  assert.ok(contract.includes("`--timeout 0` for a fixer, developer or quality worker"));
  assert.match(read("skills/dev-loop/SKILL.md"), /a judge, a fixer, a developer or quality worker, or a single reviewer.*for a full-phase fixer join, a developer or quality worker join or the `ui_review` vision reviewer join/);
});

test("COORDINATOR-SINGLE-CHILD-JOIN-NOTIFICATION-FALLBACK is registered, follows the join rule and names the Pi equivalent", () => {
  const contract = read("skills/docs/gate-coordinator-fanout-contract.md");
  assert.ok(contract.includes(`<!-- rule: ${FALLBACK} -->`));
  assert.ok(contract.indexOf(`rule: ${FALLBACK} -->`) > contract.indexOf("rule: COORDINATOR-SINGLE-CHILD-JOIN -->"));
  const fallback = contract.slice(contract.indexOf(`rule: ${FALLBACK} -->`), contract.indexOf("**Re-run rule:**"));
  assert.match(fallback, /after a `timeout` outcome of the fixer, developer or quality worker join, the coordinator keeps its turn open and runs the original `--artifact` command again with its original `--timeout`, never the last `reissue`, whose `--timeout` is only the rest\./);
  assert.match(fallback, /After each call, `pending` or `timeout`, it reads the queued notifications first\. When the final completion notification of the child is there, it treats that notification as the join, runs the same `--artifact` command once with `--timeout 0` /);
  assert.match(fallback, /The bound is three consecutive `timeout` outcomes of the original command \(27 minutes at the default 540 seconds\)\. After the third, the coordinator ends the turn with the plain-text pause of `COORDINATOR-HANDBACK-ONE-REPORT`, which names the child by agent id and `joinRef`\. This is the only turn end during the join\./);
  assert.doesNotMatch(fallback, /ends its turn once/);
  assert.match(fallback, /On a wake after that pause, the coordinator reads the queued notifications first\. When the final completion notification of the child is there, it runs the join with `--timeout 0` \(`--timeout 30` for the `ui_review` vision reviewer\)\. Otherwise it runs the original command again with the count at zero\./);
  assert.match(fallback, /A `timeout` outcome of the original command, or of its `reissue` chain, counts once\. A `pending` outcome and an interim notification neither count nor reset the count\. A new work order restarts the count\./);
  assert.match(contract, /On `pending` \(exit 2\)[^\n]*the coordinator first reads the queued notifications as `COORDINATOR-SINGLE-CHILD-JOIN-NOTIFICATION-FALLBACK` states, and without the final completion notification of the child it runs the returned `reissue` command unchanged\./);
  assert.match(contract, /The exceptions are the Claude Code\nturn ends that `END-TURN-AND-AWAIT-WAKE` lists\./);
  assert.match(contract, /Only when no report exists does it act on the hand-back text or typed code the notification carries \(for example `ci_failed`, `ci_pending`, `ci_unknown`\)\. It does not repeat the join after that/);
  assert.match(contract, /runs the same `--artifact` command once with `--timeout 0` and acts on the published report when it returns `all_done`\. Only when no report exists does it act on the hand-back text or typed code/);
  assert.match(contract, /A ci-failure fixer joins its `outputRef` and, like every full-phase fixer, follows the fallback below after one `timeout`, because red or unreadable CI writes no handoff\./);
  assert.match(contract, /Pi: no fallback is needed\. The child call blocks/);
  assert.match(contract, /An interim notification \("has not reported yet", "waiting on its own background work"\) changes nothing: it is not the join, and the join goes on/);
  assert.match(contract, /except after a `timeout` under `COORDINATOR-SINGLE-CHILD-JOIN-NOTIFICATION-FALLBACK`\. The gate coordinator's notification is the join signal/);
  assert.match(contract, /A full-phase fixer that exits before step 6 publishes the report/);
  const antiPattern = read("skills/docs/anti-patterns.md");
  assert.ok(!antiPattern.includes("GATE-EXEC-WAVE-JOIN") && antiPattern.includes(`\`${FALLBACK}\``));
  assert.doesNotMatch(antiPattern, /The one Claude Code exception/);
  assert.match(read("skills/dev-loop/SKILL.md"), new RegExp(`do not end the turn to await it, except the pause that \`${FALLBACK}\` sanctions after its bound`));
  assert.ok(JSON.parse(read("skills/docs/required-rules.json")).requiredRules.some((rule) => rule.id === FALLBACK));
  assert.match(read("docs/decisions/0223-single-child-join-final-on-write-and-notification-fallback.md"), /Amends \[0218\]/);
  for (const file of ["skills/dev-loop/SKILL.md", "agents/templates/coordinator.md", ".claude/skills/dev-loop/SKILL.md"]) {
    const text = read(file);
    assert.ok(text.includes(FALLBACK), file);
    assert.doesNotMatch(text, /any fixer exit before step 6 publishes the report/, file);
  }
});

test("the fallback sends a ci_pending hand-back without a report to the verifier's recovery, and ADR 0334 amends ADR 0223 item 1", () => {
  const contract = `${read("skills/docs/gate-coordinator-fanout-contract.md")}\n${read("skills/docs/gate-fixer-contract.md")}`;
  assert.match(contract, /After a `ci_pending` hand-back with no report that carries the verifier's `ci_pending` refusal text \(a step 5 or 6 refusal\), the coordinator follows the recovery in that text with the order's emitted `--check` step \(it restates no command; ADR 0334\)\. When that `--check` run refuses `ci_pending` again, the coordinator hands back `ci_pending` with the refusal text\. A step 3 `ci_pending` hand-back carries no refusal text: the coordinator acts on the typed code and never runs the `--check` step\./);
  assert.match(contract, /a step 5 refusal or `ok:false`, a step 6 `ci_pending` refusal, or a crash\)/);
  assert.match(contract, /^- After a handoff with `ciState: "pending"`, or a step 3 `ci_pending` hand-back without a file, the coordinator runs the command of fixer step 3 once, with the confirmed SHA as `--baseline-sha` and `--timeout 1800`, and each printed `reissue` unchanged\. This wait has its own authorization\. Green: the fix pass has ended \(`COORDINATOR-ROUND-BOUNDARY-HANDBACK`\)\. Red: act as on `ci_failed`\. Any other end: hand back `ci_pending` and start no further wait in this run\. The coordinator posts the thread replies of the handoff at the join, before this wait\. After a review-body order, green ends only this wait: fixer steps 4 to 6 did not run, so no disposition comment exists\. The coordinator reports the review id, the confirmed SHA and the missing disposition comment\.$/m);
  assert.doesNotMatch(contract, /The coordinator starts no new wait/);
  assert.match(contract, /writes the handoff \(a `ci_failed` or `ci_unknown` hand-back\) writes no `outputRef`/);
  assert.match(contract, /on a thrown refusal other than `ci_pending`, `refused` with the error text; ADR 0223, ADR 0334/);
  assert.match(contract, /A `ci_pending` refusal publishes no report under `--report-path`; every other outcome publishes once\./);
  const adr = read("docs/decisions/0334-fixer-verifier-ci-pending-publishes-no-report.md");
  assert.match(adr, /Amends \[0223\][^\n]*item 1/);
  assert.match(adr, /\[0277\][^\n]*amended item 3/);
});

test("the interim-notification bullet and the bounded-wait fixer bullet are pinned", () => {
  const contract = read("skills/docs/gate-coordinator-fanout-contract.md");
  assert.match(contract, /Claude Code interim notification: .*The Claude Code "report has not been delivered" prompt during that turn end is not a forced hand-back: the dev-loop coordinator answers it with a plain-text pause that names the child by agent id and `joinRef`, and calls no `SubagentHandback` while the child runs \(`COORDINATOR-HANDBACK-ONE-REPORT`/);
  assert.doesNotMatch(gateText(), /handback-send-enforce/);
  assert.match(contract, /The fixer delivery wait \(`wait-pr-checks`, 540 s requested\) is re-issued on `pending` and is never replaced by raw `gh pr checks` or `gh run watch`/);
});

test("each routed --artifact join command carries the --after reference", () => {
  for (const file of ["skills/docs/gate-coordinator-fanout-contract.md", "skills/docs/gate-fixer-contract.md", "skills/docs/pre-pr-review-contract.md", "skills/local-implementation/SKILL.md", "skills/copilot-pr-followup/SKILL.md", "skills/dev-loop/SKILL.md", "agents/templates/coordinator.md"]) {
    const text = read(file);
    for (let at = text.indexOf("gate wait-for-units --artifact"); at >= 0; at = text.indexOf("gate wait-for-units --artifact", at + 1)) {
      assert.match(text.slice(at, at + 160), /--after /, `${file} at ${at}`);
    }
  }
});

test("the routed fixer dispatch prose names the --artifact join command", () => {
  for (const file of ["skills/docs/gate-coordinator-fanout-contract.md","skills/local-implementation/SKILL.md", "skills/copilot-pr-followup/SKILL.md", "skills/dev-loop/SKILL.md", "agents/templates/coordinator.md"]) {
    assert.ok(read(file).includes(JOIN), file);
  }
});

test("each routed sentence that gives the --artifact join carries the Claude Code qualifier", () => {
  for (const file of ["skills/local-implementation/SKILL.md", "skills/copilot-pr-followup/SKILL.md", "skills/dev-loop/SKILL.md", "agents/templates/coordinator.md", ".claude/skills/dev-loop/SKILL.md"]) {
    const text = read(file);
    let at = text.indexOf(JOIN);
    assert.ok(at >= 0, file);
    for (; at >= 0; at = text.indexOf(JOIN, at + 1)) {
      assert.match(text.slice(Math.max(0, at - 400), at), /Claude Code/, `${file} at ${at}`);
    }
  }
});

test("the harness-join bullet and the dev-loop agent no longer join the fixer through the completion notification", () => {
  for (const [file, text] of [["the gate docs", gateText()], ["agents/templates/coordinator.md", read("agents/templates/coordinator.md")]]) {
    assert.doesNotMatch(text, /developer and fixer/, file);
    assert.doesNotMatch(text, /developer or fixer completion notification/, file);
  }
  for (const file of ["skills/docs/gate-coordinator-fanout-contract.md", "agents/templates/coordinator.md"]) assert.ok(read(file).includes("COORDINATOR-SINGLE-CHILD-JOIN"), file);
});


test("no instruction for a join tells a coordinator to end its turn after one timeout", () => {
  const files = ["skills/docs/gate-coordinator-fanout-contract.md", "skills/docs/main-agent-contract.md", "skills/docs/anti-patterns.md", "skills/dev-loop/SKILL.md"];
  for (const file of [...files, ...files.map((name) => `.claude/${name}`), "agents/templates/coordinator.md", "scripts/loop/wait-for-gate-units.mjs"]) {
    assert.doesNotMatch(read(file), /single turn end|end (the|its|your) turn once|ends (the|its) turn once|ends its turn again|ends its turn after one `?timeout/i, file);
  }
});
