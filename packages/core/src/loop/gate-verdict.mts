import type { Finding } from "./finding.mts";
import { isFullyJudged, isOpenActItem, listOpenActItems } from "./gate-fanin.mts";

// A JSON projection need not have an angle or even a parseable severity.
type RoundFinding = Partial<Finding>;

/** Compose from the whole round. Only the poster supplies a shorter act list
 * after checking closures or convergence; those checks never un-judge a row. */
export function composeRoundVerdict(overallVerdict: string, findings: unknown, openActs = listOpenActItems(findings)) {
  if (overallVerdict !== "blocked") {
    if (openActs.length) return { verdict: "findings_present", basis: "judged" } as const;
    if (isFullyJudged(findings)) return { verdict: "clean", basis: "judged" } as const;
  }
  return { verdict: overallVerdict, basis: "severity" } as const;
}

/** Join the ledger to the raw --findings-json projection. Convergence compares
 * ledger rows by identity, so the round includes the very same enriched rows. */
export function mergeRoundFindings(
  ledger: readonly RoundFinding[], json: readonly RoundFinding[], fingerprint: (finding: RoundFinding) => string,
) {
  const judged = new Map<string, RoundFinding[]>();
  for (const f of json) {
    if (!f.judgeDisposition) continue;
    const key = fingerprint(f);
    const group = judged.get(key);
    if (group) group.push(f);
    else judged.set(key, [f]);
  }
  const ledgerFindings = ledger.flatMap((f) => {
    if (f?.judgeDisposition) return f;
    const matches = judged.get(fingerprint(f));
    if (!matches) return f;
    // An act wins. Otherwise keep both sides of a conflict for the thread closer's ambiguity check.
    const act = matches.find((item) => item.judgeDisposition === "act");
    const reject = matches.find((item) => item.judgeDisposition === "reject");
    const defer = matches.find((item) => item.judgeDisposition === "defer");
    const decisions = !act && reject && defer ? [reject, defer] : [act ?? matches[0]];
    return decisions.map((match) => {
      const merged = { ...f, judgeDisposition: match.judgeDisposition };
      if (!f.judgeRationale && match.judgeRationale) merged.judgeRationale = match.judgeRationale;
      if (f.followUpIssueNumber == null && match.followUpIssueNumber) merged.followUpIssueNumber = match.followUpIssueNumber;
      // A mixed remedy must not hide a file-change sibling.
      if (!f.remedyKind && match.remedyKind && matches.every((item) => item.judgeDisposition !== match.judgeDisposition || item.remedyKind === match.remedyKind)) {
        merged.remedyKind = match.remedyKind;
      }
      return merged;
    });
  });
  const unjudged = ledgerFindings.filter((f) => !f?.judgeDisposition);
  const covered = new Set(ledgerFindings.filter((f) => f?.judgeDisposition).map((f) => fingerprint(f)));
  const actItems = json.filter(isOpenActItem);
  // Fan-in's unjudged copy cannot undo a ledger judgment.
  const rest = json.filter((f) => !isOpenActItem(f) && (f.judgeDisposition || !covered.has(fingerprint(f))));
  return { ledgerFindings, unjudged, actItems, roundFindings: [...ledgerFindings, ...actItems, ...rest] };
}
