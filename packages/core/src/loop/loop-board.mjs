const WINDOW_MS = 24 * 60 * 60 * 1000;
const GATES = ["draft_gate", "pre_approval_gate"];
const UNIT_CONCURRENCY = 8;
const GATE_ACTIONS = {
  await_final_human_approval: "approve merge",
  resolve_adr_tripwire: "ADR tripwire decision",
  resolve_size_budget: "size budget decision",
};

const message = (error) => (error instanceof Error ? error.message : String(error));

const isListed = (state, now) => Boolean(state.activeRun)
  || (state.history ?? []).some((entry) => now - Date.parse(entry?.at) < WINDOW_MS);

async function countGate(countRounds, pr, gate, headSha) {
  if (!headSha) return null;
  try {
    return await countRounds(pr, gate, headSha);
  } catch {
    return null;
  }
}

/**
 * Read-only loop board. The readers are injected:
 * readOpenPrs() -> open PR numbers (no other unit is read or listed; a rejection rejects the board),
 * readCoordinationStates() -> [{ pr, state } | { pr, error }], readGateCoordination(pr),
 * readLaneInfo(pr) (buildLaneInfo shape or null), countRounds(pr, gate, headSha) (completed rounds).
 */
export async function buildLoopBoard({ now = Date.now(), readOpenPrs, readCoordinationStates, readGateCoordination, readLaneInfo, countRounds }) {
  // Claims of merged PRs are often never released, and a gate read per claim takes minutes.
  const open = new Set(await readOpenPrs());
  const entries = (await readCoordinationStates()).filter(({ pr }) => open.has(pr)).sort((a, b) => a.pr - b.pr);
  // Resolves { unit, actions }, or null for an omitted unit.
  const readUnit = async ({ pr, state, error: readError }) => {
    if (state && !isListed(state, now)) return null;
    const actions = [];
    const unit = {
      pr,
      claim: { runId: state?.activeRun?.runId ?? null, active: Boolean(state?.activeRun), claimedAt: state?.activeRun?.claimedAt ?? null },
      idleSeconds: null,
      lifecycleState: null,
      nextAction: null,
      rounds: null,
      headSha: null,
      mergeStateStatus: null,
    };
    if (readError) return { unit: { ...unit, error: readError }, actions };
    let result = null;
    try {
      result = await readGateCoordination(pr);
    } catch (error) {
      unit.error = message(error);
    }
    if (result?.nextAction === "report_done") return null;
    if (result) {
      unit.lifecycleState = result.lifecycleState ?? null;
      unit.nextAction = result.nextAction ?? null;
      unit.headSha = result.currentHeadSha ?? null;
      unit.mergeStateStatus = result.mergeStateStatus ?? null;
      unit.rounds = {};
      for (const gate of GATES) unit.rounds[gate] = await countGate(countRounds, pr, gate, unit.headSha);
      const action = result.nextAction === "report_blocked" && result.blockedOn ? "unblock" : GATE_ACTIONS[result.nextAction];
      if (action) {
        const detail = action === "unblock" ? `${result.blockedOn}: ${result.reason}` : result.reason;
        actions.push({ pr, action, detail, source: "gate-coordination" });
      }
    }
    let lane = null;
    try {
      lane = await readLaneInfo(pr);
    } catch (error) {
      unit.error ??= message(error);
    }
    if (lane?.lastActivityAt) unit.idleSeconds = Math.max(0, Math.floor((now - Date.parse(lane.lastActivityAt)) / 1000));
    if (state.activeRun && lane?.stale) {
      actions.push({ pr, action: "check or take over stale run", detail: `no activity for ${lane.ageMinutes} min`, source: "runner-coordination" });
    }
    return { unit, actions };
  };
  const reads = [];
  for (let i = 0; i < entries.length; i += UNIT_CONCURRENCY) {
    reads.push(...await Promise.all(entries.slice(i, i + UNIT_CONCURRENCY).map(readUnit)));
  }
  const listed = reads.filter(Boolean);
  const units = listed.map((read) => read.unit);
  const operatorActions = listed.flatMap((read) => read.actions);
  return { ok: true, generatedAt: new Date(now).toISOString(), units, operatorActions };
}
