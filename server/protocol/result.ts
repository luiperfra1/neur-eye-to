import type { ProtocolExecution, ProtocolResult, TaskResult, TaskResultStatus, VisitDetail } from '../../shared/protocol';
import type { LoadedDefinition } from './definition';

// Log kinds equal the branch trigger. Repetitions, silences and stops are not outcomes.
const OUTCOME_LOGS = new Set(['answer', 'complete', 'observation']);

/**
 * Pure summary of what the structured execution recorded. No model, no free text from the patient and no
 * invented scores: a score exists only where a configured rule exists, and none is configured yet.
 */
export function buildProtocolResult(
  loaded: LoadedDefinition,
  ex: ProtocolExecution,
  outcome: ProtocolResult['outcome'],
  at: string,
  reconstructed = false,
): ProtocolResult {
  const rows = new Map<string, { nodeId: string; visitId: string }>();
  const key = (n: string, v: string) => `${n}@${v}`;
  const touch = (nodeId: string, visitId: string) => {
    if (!loaded.definition.nodes.some((n) => n.id === nodeId)) return;
    rows.set(key(nodeId, visitId), { nodeId, visitId });
  };
  for (const v of ex.visitedMainTasks) touch(v.taskId, v.visitId);
  for (const l of ex.log) touch(l.nodeId, l.visitId);
  for (const o of ex.omissions) touch(o.questionId, o.visitId);
  // A skip is recorded under the visit that jumped over the node. It only shows as its own row when the
  // node was never actually reached: otherwise the real visit (completed, answered…) is the truth.
  const reached = new Set([...rows.values()].map((r) => r.nodeId));
  for (const s of ex.skipped) if (!reached.has(s.nodeId)) touch(s.nodeId, s.visitId);
  for (const x of ex.exposures) touch(x.nodeId, x.visitId);

  const perVisit: TaskResult[] = [...rows.values()].map(({ nodeId, visitId }) => {
    const node = loaded.node(nodeId);
    const logs = ex.log.filter((l) => l.nodeId === nodeId && l.visitId === visitId);
    const omitted = ex.omissions.some((o) => o.questionId === nodeId && o.visitId === visitId);
    const skipped = ex.skipped.find((s) => s.nodeId === nodeId && s.visitId === visitId);
    const done = [...ex.completions].reverse().find((c) => c.taskId === nodeId && c.visitId === visitId);
    const taken = [...logs].reverse().find((l) => l.code && OUTCOME_LOGS.has(l.kind) && node.branches.some((b) => b.id === l.code));
    const branch = taken ? node.branches.find((b) => b.id === taken.code) : undefined;
    const observed: { branchId: string; description: string }[] = [];
    for (const l of logs) {
      const b = l.code ? node.branches.find((x) => x.id === l.code) : undefined;
      if (b && b.to === null && ['observation', 'clarify', 'answer'].includes(l.kind) && !observed.some((o) => o.branchId === b.id))
        observed.push({ branchId: b.id, description: b.description });
    }
    const withdrawn = logs.some((l) => l.kind === 'withdrawal');
    let status: TaskResultStatus;
    if (omitted) status = 'omitted_communication';
    else if (done) status = 'completed';
    else if (branch?.trigger === 'complete') status = 'completed';
    else if (branch) status = 'answered';
    else if (skipped) status = skipped.cause === 'manual_skip' ? 'skipped_manual' : 'skipped_branch';
    else if (withdrawn) status = 'withdrawn';
    else status = 'presented';
    const rep = ex.repetitionByPrompt[`${visitId}:${nodeId}`] ?? { automatic: 0, requested: 0 };
    return {
      nodeId,
      visitId,
      phase: node.phase,
      title: node.title,
      type: node.type,
      lane: node.lane,
      status,
      response: branch ? { branchId: branch.id, description: branch.description } : null,
      observed,
      resolution: done?.kind ?? null,
      repetitions: { requested: rep.requested, automatic: rep.automatic },
      current: ex.visitId === visitId || ex.visitedMainTasks.at(-1)?.visitId === visitId,
      score: null,
      scoreNote: omitted ? 'not_evaluable_communication_support' : node.type === 'motor' && !done ? 'no_observation' : 'not_configured',
    };
  });
  // Going back creates a new visit of the same node. The report keeps one row per node: the most conclusive
  // visit (latest wins on ties), so a stale "presented" or "skipped" visit never hides what was really done.
  const rank: Record<TaskResultStatus, number> = {
    completed: 4,
    answered: 4,
    withdrawn: 3,
    omitted_communication: 2,
    skipped_branch: 2,
    skipped_manual: 2,
    presented: 1,
    not_reached: 0,
  };
  const best = new Map<string, TaskResult>();
  const byNode = new Map<string, TaskResult[]>();
  for (const t of perVisit) {
    byNode.set(t.nodeId, [...(byNode.get(t.nodeId) ?? []), t]);
    const old = best.get(t.nodeId);
    if (!old || rank[t.status] >= rank[old.status]) best.set(t.nodeId, t);
  }
  const answers = ex.answers ?? [];
  const presentingVisit = ex.status === 'finished' ? null : ex.visitId;
  const detail = (t: TaskResult, ordinal: number): VisitDetail => {
    const skipped = ex.skipped.find((s) => s.nodeId === t.nodeId && s.visitId === t.visitId);
    const exposure = ex.exposures.find((x) => x.nodeId === t.nodeId && x.visitId === t.visitId);
    const { visits: _v, visitDetails: _d, selection: _s, ...base } = t;
    return {
      ...base,
      ordinal,
      variant: exposure?.variant ?? null,
      reason:
        t.status === 'omitted_communication'
          ? 'communication_support'
          : t.status === 'skipped_manual'
            ? 'manual_skip'
            : t.status === 'skipped_branch' || skipped?.cause.startsWith('branch_jump')
              ? 'branch_jump'
              : null,
      presenting: presentingVisit === t.visitId && ex.mainTaskId === t.nodeId,
      answers: answers.filter((a) => a.nodeId === t.nodeId && a.visitId === t.visitId),
    };
  };
  const tasks = [...best.values()].map((t) => {
    const all = byNode.get(t.nodeId) ?? [t];
    return { ...t, visits: all.length, visitDetails: all.map((v, i) => detail(v, i + 1)), selection: { policy: 'most_conclusive_latest' as const, selectedVisitId: t.visitId } };
  });
  const seen = new Set(ex.visitedMainTasks.map((v) => v.taskId));
  const notReached = loaded.definition.nodes
    .filter((n) => n.lane === 'main' && !seen.has(n.id))
    .map((n) => ({ nodeId: n.id, title: n.title, phase: n.phase }));
  return {
    kind: 'protocol',
    schemaVersion: 1,
    reconstructed,
    protocol: {
      id: ex.protocolId,
      title: loaded.definition.title,
      definitionVersion: ex.definitionVersion,
      definitionHash: ex.definitionHash,
      interactionProfileVersion: ex.interaction?.profile.version ?? 'unknown',
    },
    outcome,
    generatedAt: at,
    communicationSupport: { enabled: !!ex.interaction?.communicationSupport, changes: ex.interaction?.changes ?? [] },
    tasks,
    notReached: outcome === 'completed' && ex.status === 'finished' ? [] : notReached,
    pain: ex.pain,
    evidence: ex.evidence,
    omissions: ex.omissions,
    answers,
    scoring: { status: 'not_configured', rulesVersion: null },
  };
}
