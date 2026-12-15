# Contract style guide

Canonical owner for contract style, rule IDs, and definitional discipline.

A short orientation paragraph introduces the document; normative rules live only in the rule table.

## Rule ownership

| Rule ID | Rule |
|---|---|
| <!-- rule: STYLE-RFC2119-KEYWORDS --> `STYLE-RFC2119-KEYWORDS` | Normative contract text MUST use RFC-2119 keywords (`MUST`, `MUST NOT`, `SHALL`, `SHALL NOT`, `SHOULD`, `MAY`) when declaring requirements. |
| <!-- rule: STYLE-SINGLE-OWNER --> `STYLE-SINGLE-OWNER` | Each normative rule MUST have one single owner: exactly one source document defines the rule and every other document references that rule by ID instead of restating it. |
| <!-- rule: STYLE-RULE-MARKER --> `STYLE-RULE-MARKER` | A rule definition MUST place an HTML marker immediately before the rule body using `&lt;!-- rule: AREA-TOPIC-NNN --&gt;`; markers are invisible in rendered Markdown and MUST pass through mirror generation verbatim. |
| <!-- rule: STYLE-ID-SCHEME --> `STYLE-ID-SCHEME` | Rule IDs MUST be stable uppercase identifiers using the descriptive `AREA-TOPIC-NNN` shape or a short descriptive suffix when clearer. |
| <!-- rule: STYLE-ID-STABILITY --> `STYLE-ID-STABILITY` | A rule ID is stable forever: semantic changes MUST retire the old ID and mint a new ID through a dedicated semantic-change issue, never silent mutation. |
| <!-- rule: STYLE-REFERENCE-BY-ID --> `STYLE-REFERENCE-BY-ID` | A non-owner document MUST reference an owned rule by ID, preferably with a link to the owner, and MUST NOT duplicate the owned rule text. |
| <!-- rule: STYLE-DEFINED-TERMS --> `STYLE-DEFINED-TERMS` | State tokens, reason codes, and gate names MUST have exactly one canonical definition before annotated rule text uses them. |
| <!-- rule: STYLE-TERM-MARKER --> `STYLE-TERM-MARKER` | A canonical term definition MUST use `&lt;!-- term: kind:value --&gt;`, where `kind` is `state`, `reason`, or `gate`. |
| <!-- rule: STYLE-PRECEDENCE-CONFLICT --> `STYLE-PRECEDENCE-CONFLICT` | When two contract statements conflict, the document that owns the referenced rule ID wins until a semantic-change issue retires or replaces the rule. |
| Canonical opener | A contract document SHOULD open with `Canonical owner for X` and SHOULD end with a Cross-references section. |
| <!-- rule: STYLE-CONTRADICTION-LENS --> `STYLE-CONTRADICTION-LENS` | A contract-touching PR MUST include an RFC-2119 contradiction check in `pre_approval_gate`: every added or changed rule is checked against the rule registry for opposing modality or a weaker restatement. |
| Lexical scan limit | The ownership validator's contradiction scan is lexical only; behavioral contradictions belong to the L2/L3 harness and semantic contradictions belong to the gate contradiction lens. |
| <!-- rule: STYLE-DURABLE-RULE-HOME --> `STYLE-DURABLE-RULE-HOME` | A durable rule, contract, or lesson MUST be persisted in skill/contract prose or, where mechanically checkable, deterministic tooling (a validator, gate check, or test); agent memory MAY point to persisted truth but MUST never be its system of record. |
| <!-- rule: RECOVERY-COMMAND-REQUIRED --> `RECOVERY-COMMAND-REQUIRED` | Parent: `PURPOSE-STEER-NOT-TRAP`. Every fail-closed refusal of a gate, fixer, merge or work-order script MUST return a `recovery` field. The field MUST name a deterministic command or route that a coordinator can run unattended, or `operator` with the exact operator action when only the operator may act. A coordinator MUST run a refusal's `recovery` command at most once, re-run the refused step once, and hand back the refusal when the same refusal recurs; a mutating recovery command MUST re-verify its own precondition. `scripts/loop/check-refusal-recovery.mjs` counts every `ok: false` object in `scripts/github`, `scripts/loop`, `scripts/lib`, `cli`, `lib` and `packages/core/src` (every script there, not only gate, fixer, merge or work-order scripts). The existing backlog is listed in `docs/refusal-recovery-audit.md`, and `docs/refusal-recovery-baseline.json` caps each file's count of objects without `recovery`: CI fails on any per-file count that differs from the committed baseline, and the local default run rewrites a fallen count so the contributor commits it. |
| <!-- rule: PURPOSE-HIGHEST-SAFE-AUTONOMY --> `PURPOSE-HIGHEST-SAFE-AUTONOMY` | dev-loops ships reviewed, tested PRs with the highest autonomy that is still safe. Deterministic gates and a judge decide; humans decide only what tooling cannot, or what the repo requires. A new gate or operator requirement MUST name which of three reasons it serves: quality, safety, or a decision tooling cannot make. A rule that serves this purpose cites `PURPOSE-HIGHEST-SAFE-AUTONOMY` as its parent and does not restate it. |
| <!-- rule: PURPOSE-STEER-NOT-TRAP --> `PURPOSE-STEER-NOT-TRAP` | Parent: `PURPOSE-HIGHEST-SAFE-AUTONOMY`. A gate, guard or refusal steers agents. Every refusal MUST name a sanctioned exit (a documented wrapper or step, never a bypass) that the orchestrator can drive to success without the operator, except for the operator-owned decisions listed in `MAIN-AGENT-OPERATOR-QUESTION-SCOPE`. A state with no exit is a harness defect and its fix outranks feature work. ADR 0270 records this rule. |
| <!-- rule: PURPOSE-DETERMINISTIC-FIT --> `PURPOSE-DETERMINISTIC-FIT` | Parent: `PURPOSE-HIGHEST-SAFE-AUTONOMY`. A hard, blocking check MUST cover only narrow, well-defined input. When the input has too many edge cases to anticipate, even for new code, use a maintained library, a narrow check with a stated ceiling, or LLM judgement with a warning. This covers parsers, classifiers, validators, free-text matchers and gate state rules. The line is fuzzy, and accepting fuzziness is valid. Weigh library candidates by edge-case density, consumer install size, runtime (Bun and Node `>=24`, hooks) and license. ADR 0270 records this rule. |
| <!-- rule: PURPOSE-GUIDANCE-FIRST --> `PURPOSE-GUIDANCE-FIRST` | Parent: `PURPOSE-HIGHEST-SAFE-AUTONOMY`. Guidance first, enforcement only where necessary (operator, 2026-12-14). Defaults: routine workflow decisions get agent discretion with clear guidance; recoverable mistakes get actionable feedback and autonomous recovery; ambiguous implementation choices get agent judgment within the approved scope; irreversible operations get deterministic safeguards; authorization and security boundaries get hard enforcement; quality and correctness get independent verification. Every proposed hard guardrail MUST answer three questions: 1. What concrete harm does it prevent? 2. Can the agent recover autonomously when it triggers? 3. Would guidance and later verification achieve the same result? If the third answer is yes, use guidance. Expect occasional recoverable contract deviations and optimize for successful outcomes. |
| <!-- rule: PURPOSE-OPERATOR-ANSWERS-ONLY --> `PURPOSE-OPERATOR-ANSWERS-ONLY` | Parent: `PURPOSE-HIGHEST-SAFE-AUTONOMY`. The operator's only step in a lane is to answer a question-tool ask (operator, 2026-11-20). A request for the operator to type a marker, a body line or a command is a defect, logged as a blocker in the issue that owns the stopping tool (operator, 2026-11-16). The operator-owned lines of `OPERATOR-OWNED-LINE`, the stable tag and the publish stay with the operator. |
| <!-- rule: STYLE-NO-DRIFT-BLESSING --> `STYLE-NO-DRIFT-BLESSING` | When produced output breached a contract, the contract MUST NOT be amended to bless that drift: enforcement MUST be fixed at the source and the missed artifacts backfilled instead. |
| <!-- rule: STYLE-CONSISTENCY-NOT-CONFORMANCE --> `STYLE-CONSISTENCY-NOT-CONFORMANCE` | Uniform-looking artifacts are not self-certifying: conformance MUST be checked against each artifact's external spec (deterministically), never by comparing artifacts to each other. |
| <!-- rule: STYLE-TEST-ASSERTS-BEHAVIOR --> `STYLE-TEST-ASSERTS-BEHAVIOR` | A test MUST call the enforcing code and assert the refusal or the rule ID. Where no enforcing code exists, a rule-ID anchor MAY stand in. A test MUST pin exact text only where the text is the interface: user-facing denial reasons, operator-owned lines, and CLI output that consumers parse. A literal prose pin in a skill or contract doc MUST be replaced by a call to the enforcing code or by a rule-ID anchor. |
| <!-- rule: WORKFLOW-DOCS-NO-REDEFINE-HELPER --> `WORKFLOW-DOCS-NO-REDEFINE-HELPER` | Skills and phase docs explain workflow procedure and durable planning intent; they MUST NOT silently redefine shipped helper behavior |

### PURPOSE-GUIDANCE-FIRST defaults

| Situation | Default |
|---|---|
| Routine workflow decisions | Agent discretion with clear guidance |
| Recoverable mistakes | Actionable feedback and autonomous recovery |
| Ambiguous implementation choices | Agent judgment within the approved scope |
| Irreversible operations | Deterministic safeguards |
| Authorization and security boundaries | Hard enforcement |
| Quality and correctness | Independent verification |

## Reference syntax

Use `&lt;!-- rule-ref: RULE-ID --&gt;` next to a cross-reference when a machine-checkable reference is useful. Markdown links may also use the rule ID as link text. A rule-ref marker in a role template (`agents/templates/<role>.md`) delivers the ID to the role without the rule body; only the comment form is cite-only, and a markdown link with the rule ID as its text still inlines the rule.

## Cross-references

- [Stop conditions](stop-conditions.md)
- State-machine conformance + invariant harness (`scripts/docs/validate-state-machine-conformance.mjs`) — L2 (doc ↔ code) conformance and L3 (completeness/safety/liveness) graph invariants; its header comment documents the registration path for adding a machine
