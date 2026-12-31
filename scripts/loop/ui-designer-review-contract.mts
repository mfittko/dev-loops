type Json = any; // parsed JSON: the review input

// axe-core impact → review finding severity. Computable a11y facts (contrast,
// missing names/roles, etc.) come from axe.json evidence, not model judgment;
// this pins how an axe impact rank becomes a finding severity. A null/unknown
// impact (e.g. an `incomplete` result axe could not rank) maps to `medium` on
// purpose — conservative, so an unranked issue is not silently minimized.
const AXE_IMPACT_TO_FINDING_SEVERITY: Record<string, string> = {
  critical: 'high',
  serious: 'high',
  moderate: 'medium',
  minor: 'low',
};

export function mapAxeImpactToFindingSeverity(impact: unknown) {
  const key = typeof impact === 'string' ? impact.trim().toLowerCase() : '';
  return AXE_IMPACT_TO_FINDING_SEVERITY[key] ?? 'medium';
}

// Per named state: each field must be non-empty; in vision mode a path must also end with its suffix.
const ARTIFACT_FIELDS: ReadonlyArray<readonly [string, string | null]> = [
  ['stateName', null],
  ['screenshotPath', 'screenshot.png'],
  ['statePath', 'state.json'],
  ['snapshotPath', 'snapshot.json'],
  ['axePath', 'axe.json'],
  ['consolePath', 'console.json'],
];

export function validateUiDesignerReviewInput(input: Json = {}) {
  if (input.workType !== 'ui' || input.uiReviewRequested !== true) {
    return {
      ok: true,
      status: 'skip_non_ui',
      reason: 'non_ui_or_not_requested',
      missing: [],
    };
  }
  const uiReviewMode = typeof input.uiReviewMode === 'string' ? input.uiReviewMode.trim() : '';
  const reviewMode = uiReviewMode.length === 0 ? 'designer' : uiReviewMode;
  if (reviewMode !== 'designer' && reviewMode !== 'vision') {
    return {
      ok: false,
      status: 'blocked_unsupported_review_mode',
      reason: 'unsupported_review_mode',
      missing: ['uiReviewMode'],
    };
  }
  const missing = [];
  const acceptanceCriteria = Array.isArray(input.acceptanceCriteria) ? input.acceptanceCriteria.filter((entry: Json) => typeof entry === 'string' && entry.trim().length > 0) : [];
  if (acceptanceCriteria.length === 0) {
    missing.push('acceptanceCriteria');
  }
  if (typeof input.reviewBrief !== 'string' || input.reviewBrief.trim().length === 0) {
    missing.push('reviewBrief');
  }
  const artifactBundle = input.artifactBundle ?? {};
  if (typeof artifactBundle.sliceId !== 'string' || artifactBundle.sliceId.trim().length === 0) {
    missing.push('artifactBundle.sliceId');
  }
  const namedStates = Array.isArray(artifactBundle.namedStates) ? artifactBundle.namedStates : [];
  if (namedStates.length === 0) {
    missing.push('artifactBundle.namedStates');
  }
  if (missing.length > 0) {
    return {
      ok: false,
      status: 'blocked_missing_required_inputs',
      reason: 'required_inputs_missing',
      missing,
    };
  }
  const incompleteArtifacts: string[] = [];
  namedStates.forEach((state: Json, index: number) => {
    for (const [field, suffix] of ARTIFACT_FIELDS) {
      const value = typeof state[field] === 'string' ? state[field].trim() : '';
      if (value.length === 0 || (reviewMode === 'vision' && suffix && !state[field].trim().endsWith(suffix))) {
        incompleteArtifacts.push(`artifactBundle.namedStates[${index}].${field}`);
      }
    }
  });
  if (incompleteArtifacts.length > 0) {
    return {
      ok: false,
      status: 'blocked_incomplete_artifact_bundle',
      reason: 'artifact_bundle_incomplete',
      missing: incompleteArtifacts,
    };
  }
  // The slug bakes viewport + interaction into the per-state directory, so two
  // logically distinct states that collide to the same slug share one statePath and
  // would silently overwrite each other. Reject the collision fail-closed rather than
  // review a bundle where one state's artifacts have clobbered another's.
  const seenStatePaths = new Set();
  const collidingStates: string[] = [];
  namedStates.forEach((state: Json, index: number) => {
    const key = state.statePath.trim();
    if (seenStatePaths.has(key)) {
      collidingStates.push(`artifactBundle.namedStates[${index}].statePath`);
      return;
    }
    seenStatePaths.add(key);
  });
  if (collidingStates.length > 0) {
    return {
      ok: false,
      status: 'blocked_duplicate_state_slug',
      reason: 'duplicate_state_slug',
      missing: collidingStates,
    };
  }
  return {
    ok: true,
    status: reviewMode === 'vision' ? 'ready_for_vision_review' : 'ready_for_designer_review',
    reason: 'artifact_bundle_complete',
    missing: [],
  };
}
