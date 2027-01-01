// The type of a gate finding, its field table and the words for its severity, remedy, disposition and angle. No
// effects: this module imports nothing, so gate-fanin, finding-cluster and fixer-disposition can all read it.

/** What an act item changes when it is not code: no file at all, or only the PR body. */
export const REMEDY_KINDS = Object.freeze(["evidence_only", "pr_body"] as const);
export type RemedyKind = (typeof REMEDY_KINDS)[number];
export const isRemedyKind = (value: unknown): value is RemedyKind => (REMEDY_KINDS as readonly unknown[]).includes(value);

/** One finding, from fan-in to the ledger. A judge adds the `judge*` fields. Each field has a row in FINDING_FIELDS. */
export type Finding = {
  severity: string;
  angle: string;
  summary: string;
  file?: string;
  files?: string[];
  line?: number;
  recommendation?: string;
  failingCase?: string;
  defectKey?: string;
  disposition?: string;
  judgeDisposition?: string;
  judgeRationale?: string;
  judgeCriterion?: string;
  judgeTitle?: string;
  judgeDetail?: string;
  judgeFix?: string;
  judgeReason?: string;
  followUpDraft?: { title: string; body: string };
  failOpen?: boolean;
  remedyKind?: RemedyKind;
  resurfaces?: string;
  pendingHumanDecision?: boolean;
  clusterId?: number;
  fingerprint?: string;
  operatorVisible?: boolean;
  resolvedIn?: string;
  followUpIssueNumber?: number;
  /** The head that accepted a listed open act item of an earlier round. */
  openSince?: string;
  /** The criteria that the poster excludes from the checkbox tick. */
  checkedCriteria?: string[];
};

// A reviewer's optional `defectKey`: the rule ID or AC row label the finding
// violates. Fan-in drops a non-matching value; the ledger writer rejects one.
export const DEFECT_KEY_RE = /^[A-Za-z0-9._:-]{1,64}$/;
export function isValidDefectKey(value: unknown): value is string {
  return typeof value === "string" && DEFECT_KEY_RE.test(value);
}

type FindingFieldRow = {
  /** The value that a copy keeps when it does not refuse the field; `undefined` drops it. */
  keep: (value: unknown) => unknown;
  /** `reviewer`: fan-in takes the field from an artifact. `judge`: a cluster shares the field of its representative. */
  by?: "reviewer" | "judge";
  /** `false`: toFindingsLogShape does not copy the field through this row. */
  log?: false;
};

const raw = (value: unknown) => value;
const text = (value: unknown) => (typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined);
const texts = (value: unknown) => (Array.isArray(value) ? value.map(text).filter((entry) => entry !== undefined) : undefined);
const flag = (value: unknown) => (value === true ? true : undefined);
const positive = (value: unknown) => (Number.isInteger(value) && (value as number) > 0 ? value : undefined);

// The row order is the order in which the findings log checks the fields, so it decides which refusal wins.
export const FINDING_FIELDS: Readonly<Record<keyof Finding, FindingFieldRow>> = Object.freeze({
  severity: { keep: raw, log: false },
  angle: { keep: raw, log: false },
  summary: { keep: raw, log: false },
  recommendation: { keep: text, by: "reviewer" },
  failingCase: { keep: text, by: "reviewer" },
  defectKey: { keep: (value) => (isValidDefectKey(value) ? value : undefined), by: "reviewer" },
  file: { keep: text, by: "reviewer", log: false },
  files: { keep: texts, by: "reviewer" },
  line: { keep: positive, by: "reviewer" },
  disposition: { keep: text },
  operatorVisible: { keep: (value) => (typeof value === "boolean" ? value : undefined), log: false },
  resolvedIn: { keep: text, log: false },
  judgeDisposition: { keep: text, by: "judge" },
  remedyKind: { keep: (value) => (isRemedyKind(value) ? value : undefined), log: false },
  failOpen: { keep: flag, by: "judge" },
  pendingHumanDecision: { keep: flag, log: false },
  resurfaces: { keep: (value) => (/^[0-9a-f]{16}$/.test(text(value) ?? "") ? text(value) : undefined), by: "judge", log: false },
  judgeRationale: { keep: text, by: "judge" },
  judgeCriterion: { keep: text, by: "judge" },
  judgeTitle: { keep: text, by: "judge" },
  judgeDetail: { keep: text, by: "judge" },
  judgeFix: { keep: text, by: "judge" },
  judgeReason: { keep: text, by: "judge" },
  fingerprint: { keep: text, log: false },
  followUpIssueNumber: { keep: positive, log: false },
  followUpDraft: { keep: (value) => (value && typeof value === "object" && !Array.isArray(value) ? value : undefined), by: "judge" },
  clusterId: { keep: (value) => (Number.isInteger(value) && (value as number) >= 0 ? value : undefined), log: false },
  openSince: { keep: text, log: false },
  checkedCriteria: { keep: (value) => (Array.isArray(value) ? value : undefined), log: false },
});
export const FINDING_FIELD_NAMES = Object.freeze(Object.keys(FINDING_FIELDS) as (keyof Finding)[]);

// Exported as the single ordered copy of the severity vocabulary so consumers
// (consolidate-fanin.mjs, upsert-checkpoint-verdict.mjs) rank against it rather
// than each re-listing — ORDER is part of the contract, not just membership.
// Ranked by gate-close urgency: "question" sits right after "high"; it never blocks a round (issue 3723:
// an act on a question cluster stands as defer). "nit" trails last: it is never deferred (the judge disposes it act or reject).
export const SEVERITY_ORDER: readonly string[] = Object.freeze(["high", "question", "medium", "low", "nit"]);

export const VALID_SEVERITIES: ReadonlySet<unknown> = Object.freeze(new Set(SEVERITY_ORDER));

// The non-defect subset of SEVERITY_ORDER: a "question" is deferred to the operator
// (issue 3723) and a "nit" never blocks regardless of any gate's blockCleanOnFindingSeverities;
// neither belongs in a defect-only blocking vocabulary. The single source for that
// partition, so a consumer derives "defect severities" as SEVERITY_ORDER minus
// this set. Object.freeze on a Set locks only its OWN properties, not the
// add/delete that mutate its collection; it is applied for consistency with the
// other frozen exports and does stop a stray own property on the Set object.
export const NON_DEFECT_SEVERITIES: ReadonlySet<string> = Object.freeze(new Set(["question", "nit"]));

// Pre-rename spellings. Old ledgers, markers, and configs still carry them;
// every read boundary normalizes through this map. This is a read-side
// normalizer, not a write-side enforcement boundary: buildFindingMarker emits
// whatever severity string it is given verbatim, so a legacy-spelled marker
// built directly still parses correctly via normalizeSeverity on read.
export const LEGACY_SEVERITY_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  "must-fix": "high",
  "worth-fixing-now": "medium",
  "nice-to-have": "low",
  defer: "low",
});

/**
 * Map a legacy severity spelling to its canonical name; unknown values pass
 * through trimmed (the caller's validation still rejects them), a non-string
 * unchanged. Trims BEFORE the alias lookup so every call site agrees on the
 * same value for a whitespace-varied input. Deliberately case-SENSITIVE: every
 * sanctioned writer emits lowercase, so a forged mixed-case value (e.g. "NIT")
 * must fail VALID_SEVERITIES validation and dangle fail-closed rather than be
 * silently coerced into a real severity that then auto-defers.
 */
export function normalizeSeverity(severity: unknown): unknown {
  if (typeof severity !== "string") return severity;
  const normalized = severity.trim();
  return Object.hasOwn(LEGACY_SEVERITY_ALIASES, normalized) ? LEGACY_SEVERITY_ALIASES[normalized] : normalized;
}

/**
 * Map a (possibly legacy-spelled/untrimmed) severity to its SEVERITY_ORDER
 * index — the one rank rule every sort/ordering consumer shares. An
 * unrecognized severity ranks LAST (`SEVERITY_ORDER.length`, never -1) so it
 * sorts after every known severity instead of floating above "high".
 */
export function severityRank(severity: unknown): number {
  const idx = SEVERITY_ORDER.indexOf(normalizeSeverity(severity) as string);
  return idx === -1 ? SEVERITY_ORDER.length : idx;
}

/** The ledger `disposition` of a finding no judge has disposed. */
export const UNJUDGED_DISPOSITION = "unjudged";

/**
 * The judge's relevance-based disposition vocabulary — distinct from the
 * ledger `disposition`, which fan-in leaves `unjudged`. The judge decides
 * *where* a finding is acted on (this PR or a follow-up), never *whether* it is
 * real: a `reject` is a relevance verdict (out-of-scope), not a reproduction
 * verdict. The fixer retains reproduction-based rejection; the judge owns
 * relevance.
 */
export const JUDGE_DISPOSITIONS: readonly string[] = Object.freeze(["act", "defer", "reject"]);

/**
 * The only angles whose per-angle result may carry `verifiedItems`: the exact
 * trimmed AC/DoD checklist labels the reviewer verified at the reviewed head.
 * The pre_approval_gate verdict poster ticks exactly these labels.
 */
export const VERIFIED_ITEMS_ANGLES: ReadonlySet<string> = Object.freeze(new Set(["acceptance-criteria", "pr-checklist"]));

/**
 * Angles the fan-in itself mandates and may synthesize (consolidate-fanin's
 * `--pr-checklist clean` upsert) without appearing in any gate's configured
 * pool. Always legal in the foreign-angle check of checkFanoutAngleCoverage.
 */
export const FANIN_SYNTHETIC_ANGLES: readonly string[] = Object.freeze(["pr-checklist"]);

/**
 * Base angle name for a delta-suffixed re-review entry (`<angle>-delta-at-...`):
 * a re-review scoped to only the current head's delta still counts toward its
 * base angle for both mandatory-angle coverage and pool-membership checks.
 */
export function baseAngleName(angle: string): string {
  return angle.replace(/-delta-at-.+$/, "");
}

// A security angle is `security`, a prefixed one (`renderer-security`) and any of them with a `-delta-at-<sha>` suffix.
export function isSecurityAngle(angle: unknown): boolean {
  return /(^|-)security(-|$)/.test(baseAngleName(String(angle ?? "")));
}

/**
 * Resolve a finding's file path from either shape the floor accepts: `file`
 * (singular string) or `files[0]` (array shape). The value is TRIMMED and a
 * whitespace-only `file` is treated as ABSENT (falls back to `files[0]`), so the
 * path matches the trimmed commentable-line keys and is a valid GitHub
 * review-comment `path`. Returns `undefined` when neither shape names a
 * non-blank string path.
 */
export function resolveFindingFile(finding: { file?: unknown; files?: unknown } | null | undefined): string | undefined {
  if (typeof finding?.file === "string" && finding.file.trim().length > 0) return finding.file.trim();
  if (Array.isArray(finding?.files) && typeof finding.files[0] === "string" && finding.files[0].trim().length > 0) {
    return finding.files[0].trim();
  }
  return undefined;
}
