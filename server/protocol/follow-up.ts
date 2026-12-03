/**
 * Single policy for what follows a silence on the current node/visit. It is pure: the host gathers the facts,
 * asks for the plan, and runs one timer for it. Network and STT technical timeouts are separate on purpose.
 *
 * Priority: recovery (4) > time grant (3, a blocker) > rule repetition (2, owned by the engine, a blocker/suppressor)
 * > contextual encouragement (1). Only `recovery` and `encourage` are scheduled here.
 */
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
  encourage: { enabled: boolean; count: number; max: number; delayMs: number; cooldownMs: number };
  revision: string;
};
export type FollowUp = {
  /** Identity: a fired or superseded follow-up is never executed twice. */
  id: string;
  kind: 'recovery' | 'encourage';
  priority: number;
  dueMs: number;
  reason: string;
};
const WAITING = ['waiting_answer', 'waiting_observation', 'waiting_motor_and_dialogue'];
const NEUTRAL_ATTENTION = ['waiting_response', 'prolonged_wait', 'unclear_answer', 'navigation_request'];

export function planFollowUp(f: FollowUpFacts): FollowUp | null {
  if (!f.active || f.blocked || !f.media) return null;
  if (f.assistantState === 'error' || f.assistantState === 'disconnected' || f.playing) return null;
  if (!WAITING.includes(f.status)) return null;
  // No follow-up over speech, while interpreting, while something plays or is queued, or inside a granted wait.
  if (f.openTurn || f.interpreting || f.gap || f.audioPending || f.speaking || f.pending || f.windowHeld) return null;
  if (f.grantRemainingMs > 0) return null;
  const base = `${f.visitId}:${f.nodeId}:${f.revision}`;
  // An open question with no window would wait forever: recovery is planned, within its bound.
  if (f.status === 'waiting_answer' && !f.window && !f.motor) {
    if (f.attention === 'recovery_exhausted' || f.attention?.startsWith('presentation_') || f.recoveries > f.maxRecoveries) return null;
    return { id: `recovery:${base}:${f.recoveries}`, kind: 'recovery', priority: 4, dueMs: 0, reason: 'orphan_wait' };
  }
  const e = f.encourage;
  if (!e.enabled || e.count >= e.max) return null;
  if (f.attention && !NEUTRAL_ATTENTION.includes(f.attention)) return null;
  // A question with its own silence timer is followed up by the engine's repetition, never by a competing phrase.
  if (f.window && f.autoReprompt && !f.motor) return null;
  return {
    id: `encourage:${base}:${e.count}`,
    kind: 'encourage',
    priority: 1,
    dueMs: e.count === 0 ? e.delayMs : e.cooldownMs,
    reason: f.motor ? 'motor_wait' : 'answer_wait',
  };
}
