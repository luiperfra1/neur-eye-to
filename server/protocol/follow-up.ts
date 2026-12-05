/**
 * Single authority for what follows a silence on the current node/visit. The engine keeps the rules, counters and
 * marks and only *expresses needs* (`arm` effects: a rule repetition, a clinician notice); this module decides which
 * follow-up is in force, when it is due and its priority, and the host keeps exactly one schedule for it.
 * Network, STT, delivery and model-request timeouts are technical, not follow-ups addressed to the patient.
 *
 * Priority: recovery (4) > rule repetition (3) > clinician notice (2) > contextual encouragement (1).
 * A granted wait is an explicit expiry (`grantRemainingMs`): nothing at all can fire before it.
 */
export type EngineNeed = { kind: 'silence' | 'reminder' | 'attention'; utteranceId: string; promptId: string; dueAt: number };
export type FollowUpFacts = {
  active: boolean;
  blocked: boolean;
  media: boolean;
  assistantState: string;
  playing: boolean;
  status: string;
  attention: string | null;
  nodeId: string;
  visitId: string;
  motor: boolean;
  /** An answer window exists (armed or held) and the engine owns its repetition timer. */
  window: boolean;
  windowHeld: boolean;
  autoReprompt: boolean;
  pending: number;
  /** The person has the floor: speaking or inside the continuation pause. */
  openTurn: boolean;
  /** A transcript is awaited, or an answer is being interpreted or helped. */
  interpreting: boolean;
  gap: boolean;
  audioPending: boolean;
  speaking: boolean;
  /** Clock ms until which an extra wait granted on request is still running (0 when none). */
  grantRemainingMs: number;
  recoveries: number;
  maxRecoveries: number;
  encourage: { enabled: boolean; count: number; max: number; delayMs: number; cooldownMs: number; since?: number };
  revision: string;
  now: number;
  /** Needs expressed by the engine for the delivered answer window. */
  needs: EngineNeed[];
};
export type FollowUp = {
  /** Identity: a fired or superseded follow-up is never executed twice. */
  id: string;
  kind: 'recovery' | 'repeat' | 'notice' | 'encourage';
  /** Set for the engine's own needs: the timer event it must receive when this follow-up fires. */
  need?: EngineNeed;
  priority: number;
  dueMs: number;
  reason: string;
};
const WAITING = ['waiting_answer', 'waiting_observation', 'waiting_motor_and_dialogue'];
const NEUTRAL_ATTENTION = ['waiting_response', 'prolonged_wait', 'unclear_answer', 'navigation_request'];

export function planFollowUp(f: FollowUpFacts): FollowUp | null {
  if (!f.active || f.blocked) return null;
  if (f.assistantState === 'error' || f.assistantState === 'disconnected' || f.playing) return null;
  // No follow-up over speech, while interpreting, while something plays or is queued, or inside a granted wait.
  if (f.openTurn || f.interpreting || f.gap || f.audioPending || f.speaking || f.pending || f.windowHeld) return null;
  if (f.grantRemainingMs > 0) return null;
  const base = `${f.visitId}:${f.nodeId}:${f.revision}`;
  const candidates: FollowUp[] = [];
  // The engine's needs are only valid for the window they were expressed for.
  for (const n of f.needs) {
    if (n.promptId !== f.nodeId || f.motor) continue;
    candidates.push({
      id: `${n.kind}:${base}:${n.utteranceId}:${n.dueAt}`,
      kind: n.kind === 'silence' ? 'repeat' : 'notice',
      priority: n.kind === 'silence' ? 3 : 2,
      dueMs: Math.max(0, n.dueAt - f.now),
      reason: n.kind,
      need: n,
    });
  }
  if (WAITING.includes(f.status) && f.media) {
    // An open question with no window would wait forever: recovery is planned, within its bound.
    if (f.status === 'waiting_answer' && !f.window && !f.motor) {
      const spent = f.attention === 'recovery_exhausted' || f.attention?.startsWith('presentation_') || f.recoveries > f.maxRecoveries;
      if (!spent) candidates.push({ id: `recovery:${base}:${f.recoveries}`, kind: 'recovery', priority: 4, dueMs: 0, reason: 'orphan_wait' });
    }
    const e = f.encourage;
    const neutral = !f.attention || NEUTRAL_ATTENTION.includes(f.attention);
    // A question the engine follows up with its own repetition never gets a competing phrase.
    const repeating = candidates.some((c) => c.kind === 'repeat') || (f.window && f.autoReprompt && !f.motor);
    if (e.enabled && e.count < e.max && neutral && !repeating) {
      const wait = e.count === 0 ? e.delayMs : e.cooldownMs;
      candidates.push({
        id: `encourage:${base}:${e.count}`,
        kind: 'encourage',
        priority: 1,
        dueMs: e.since !== undefined ? Math.max(0, e.since + wait - f.now) : wait,
        reason: f.motor ? 'motor_wait' : 'answer_wait',
      });
    }
  }
  // The earliest due wins; a tie goes to the higher priority.
  candidates.sort((a, b) => a.dueMs - b.dueMs || b.priority - a.priority);
  return candidates[0] ?? null;
}
