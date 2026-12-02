import {
  COMPLETED,
  STOP,
  WAIT_PARENT,
  type AnswerFacts,
  type Branch,
  type Effect,
  type EventSource,
  type EvidenceStatus,
  type ProtocolEvent,
  type ProtocolExecution,
  type ProtocolNode,
  type ReduceResult,
  type SpeakRole,
  type Target,
} from '../../shared/protocol';
import type { LoadedDefinition } from './definition';
import { evaluateGuard } from './guards';

export type Ctx = { at: string; id: () => string };
const LOG_LIMIT = 400;
const SEEN_LIMIT = 200;

export function createExecution(
  loaded: LoadedDefinition,
  init: { id: string; referenceDate: string; visionMode?: 'manual' | 'mqtt' },
  ctx: Ctx,
): ProtocolExecution {
  const d = loaded.definition;
  return {
    id: init.id,
    protocolId: d.protocolId,
    definitionVersion: d.version,
    definitionHash: loaded.hash,
    revision: 0,
    taskEpoch: 0,
    phaseId: 'phase0',
    mainTaskId: d.start,
    visitId: ctx.id(),
    dialogueTaskId: null,
    motorStatus: 'not_applicable',
    dialogueStatus: 'not_applicable',
    status: 'ready',
    activeUtteranceId: null,
    repetitionByPrompt: {},
    visitedMainTasks: [],
    visionMode: init.visionMode ?? 'manual',
    trail: [],
    window: null,
    pendingUtterances: [],
    exit: null,
    dialogueTrigger: null,
    motorEndedBeforeDialogue: false,
    patientClaimedComplete: false,
    attention: null,
    stopped: false,
    resumeStatus: null,
    physicalStateUnknown: false,
    referenceDate: init.referenceDate,
    assistantName: d.assistantName,
    evidence: [],
    pain: [],
    skipped: [],
    log: [],
    seenEvents: [],
  };
}

class Reject extends Error {}

class Machine {
  fx: Effect[] = [];
  constructor(
    private L: LoadedDefinition,
    readonly s: ProtocolExecution,
    private ctx: Ctx,
  ) {}

  private node(id: string) {
    return this.L.node(id);
  }
  focusId() {
    return this.s.dialogueStatus === 'active' && this.s.dialogueTaskId
      ? this.s.dialogueTaskId
      : this.s.mainTaskId;
  }
  private rep(nodeId: string) {
    return (this.s.repetitionByPrompt[`${this.s.visitId}:${nodeId}`] ??= { automatic: 0, requested: 0 });
  }
  log(kind: string, code: string | null, source: EventSource) {
    this.s.log.push({
      id: this.ctx.id(),
      at: this.ctx.at,
      kind,
      nodeId: this.focusId(),
      visitId: this.s.visitId,
      taskEpoch: this.s.taskEpoch,
      code,
      source,
      revision: this.s.revision + 1,
    });
    if (this.s.log.length > LOG_LIMIT) this.s.log.splice(0, this.s.log.length - LOG_LIMIT);
  }

  speak(text: string, promptId: string, role: SpeakRole, opensWindow: boolean) {
    const utteranceId = this.ctx.id();
    this.s.pendingUtterances.push(utteranceId);
    if (opensWindow) {
      this.fx.push({ type: 'cancelTimers' });
      this.s.window = { utteranceId, promptId, delivered: false };
      this.s.activeUtteranceId = utteranceId;
    }
    this.fx.push({ type: 'speak', utteranceId, promptId, text, role, opensWindow });
    this.s.status = 'presenting';
  }
  cancelOutput() {
    this.s.pendingUtterances = [];
    this.s.window = null;
    this.s.activeUtteranceId = null;
    this.fx.push({ type: 'cancelSpeech' }, { type: 'cancelTimers' });
  }
  settle() {
    const s = this.s;
    if (s.stopped) {
      s.status = 'needs_therapist';
      return;
    }
    if (s.status === 'finished' || s.status === 'paused') return;
    if (s.pendingUtterances.length) {
      s.status = 'presenting';
      return;
    }
    const motor = this.node(s.mainTaskId).type === 'motor';
    if (motor && s.motorStatus === 'waiting')
      s.status = s.dialogueStatus === 'active' ? 'waiting_motor_and_dialogue' : 'waiting_observation';
    else s.status = 'waiting_answer';
  }

  private applyMarks(node: ProtocolNode, b: Branch, source: EventSource, facts?: AnswerFacts) {
    // A button never proves a motor outcome, so completing by hand marks no variable.
    if (b.trigger === 'complete' && source !== 'mqtt') return;
    const clarifyCount = this.s.log.filter((l) => l.code === b.id && l.visitId === this.s.visitId).length;
    for (const m of b.marks) {
      const guard = evaluateGuard(m.condition, { facts, referenceDate: this.s.referenceDate, clarifyCount });
      // A completion event proves the task ended, not every metric attached to that row.
      const status: EvidenceStatus =
        guard === 'not_applicable'
          ? 'not_observed'
          : guard === 'unknown' || b.trigger === 'complete'
            ? 'unknown'
            : source === 'manual_simulation'
              ? 'simulated'
              : 'observed';
      this.s.evidence.push({
        id: this.ctx.id(),
        variable: m.variable,
        weight: m.weight,
        nodeId: node.id,
        visitId: this.s.visitId,
        branchId: b.id,
        status,
        source,
        rule: b.rule,
        text: m.condition ? `${m.condition}: ${m.text}` : m.text,
        at: this.ctx.at,
      });
    }
  }
  private recordPain(node: ProtocolNode, value: number | undefined, source: EventSource) {
    const index = this.L.definition.nodes.filter((n) => n.type === 'pain').findIndex((n) => n.id === node.id) + 1;
    if (index < 1 || index > 3) return;
    const valid = value !== undefined && Number.isInteger(value) && value >= 0 && value <= 5;
    this.s.pain.push({
      nodeId: node.id,
      visitId: this.s.visitId,
      index: index as 1 | 2 | 3,
      value: value ?? null, // Out-of-range values are kept as given and flagged, never clamped or zeroed.
      valid,
      source,
      at: this.ctx.at,
    });
  }

  enterMain(id: string, replaceTop = false) {
    const s = this.s;
    const node = this.node(id);
    s.taskEpoch++;
    s.visitId = this.ctx.id();
    s.mainTaskId = id;
    s.phaseId = `phase${node.phase}`;
    s.motorStatus = node.type === 'motor' ? 'waiting' : 'not_applicable';
    s.dialogueStatus = this.L.dual(id) ? 'not_started' : 'not_applicable';
    s.dialogueTaskId = null;
    s.exit = null;
    s.dialogueTrigger = null;
    s.motorEndedBeforeDialogue = false;
    s.patientClaimedComplete = false;
    s.attention = null;
    s.visitedMainTasks.push({ taskId: id, visitId: s.visitId });
    if (replaceTop && s.trail.length) s.trail[s.trail.length - 1] = { taskId: id, visitId: s.visitId };
    else s.trail.push({ taskId: id, visitId: s.visitId });
    this.speak(node.utterance, id, 'instruction', true);
  }
  private finish() {
    this.s.status = 'finished';
    this.s.window = null;
    this.s.activeUtteranceId = null;
    this.s.dialogueTaskId = null;
    this.fx.push({ type: 'cancelTimers' });
  }
  goMain(to: string) {
    if (to === COMPLETED) this.finish();
    else this.enterMain(to);
  }
  takeStop() {
    this.log('withdrawal', null, 'patient');
    this.stopActivity();
  }
  takeRepeatMarks(node: ProtocolNode, b: Branch) {
    this.log('repeat', b.id, 'patient');
    this.applyMarks(node, b, 'patient');
  }
  activateDialogueFrom(source: EventSource) {
    this.log('milestone', null, source);
    this.activateDialogue(source, false);
  }
  private stopActivity() {
    const s = this.s;
    s.stopped = true;
    s.attention = 'patient_withdrawal';
    s.status = 'needs_therapist';
    s.window = null;
    s.activeUtteranceId = null;
    this.fx.push({ type: 'cancelTimers' }, { type: 'stop_activity' }, { type: 'notify', code: 'patient_withdrawal' });
  }

  private skipChain(from: ProtocolNode, to: string, cause: string) {
    let id = from.next;
    for (let guard = 0; id !== to && id !== COMPLETED && guard < 60; guard++) {
      const n = this.node(id);
      this.s.skipped.push({ nodeId: id, visitId: this.s.visitId, cause });
      const dual = this.L.dual(id);
      for (const c of dual?.children ?? []) this.s.skipped.push({ nodeId: c, visitId: this.s.visitId, cause });
      id = n.next;
    }
  }
  private tryLeave(origin: ProtocolNode) {
    const s = this.s;
    const resolved = s.motorStatus === 'completed' || s.motorStatus === 'not_completed';
    if (!resolved || !s.exit || s.dialogueStatus === 'active' || s.dialogueStatus === 'not_started') return this.settle();
    const { to, jump } = s.exit;
    if (jump) this.skipChain(origin, to, 'branch_jump');
    this.goMain(to);
  }
  activateDialogue(source: EventSource, unobserved: boolean) {
    const s = this.s;
    const dual = this.L.dual(s.mainTaskId)!;
    s.dialogueStatus = 'active';
    s.dialogueTaskId = dual.children[0]!;
    s.dialogueTrigger = { source, milestoneUnobserved: unobserved };
    const q = this.node(s.dialogueTaskId);
    this.speak(q.utterance, q.id, 'instruction', true);
  }

  /** Applies one branch of the focused node. Replies are spoken before the next prompt, in order. */
  takeBranch(node: ProtocolNode, b: Branch, source: EventSource, numericValue?: number, facts?: AnswerFacts) {
    const s = this.s;
    this.log(b.trigger, b.id, source);
    this.applyMarks(node, b, source, facts);
    if (node.type === 'pain' && b.match === 'number') this.recordPain(node, numericValue, source);
    const reply = b.reply && !b.silent ? b.reply : null;
    if (b.to === null) {
      // The node stays: a clarification reopens the answer window; a silent/observational row does nothing.
      if (reply) this.speak(reply, node.id, 'reply', true);
      return this.settle();
    }
    if (reply) this.speak(reply, node.id, 'reply', false);
    if (b.to === STOP) {
      if (!reply) this.speak(this.stopReply(), node.id, 'reply', false);
      return this.stopActivity();
    }
    if (node.lane === 'dialogue') {
      if (b.to === WAIT_PARENT) {
        s.dialogueStatus = 'completed';
        s.dialogueTaskId = null;
        s.window = null;
        this.fx.push({ type: 'cancelTimers' });
        return this.tryLeave(this.node(s.mainTaskId));
      }
      s.dialogueTaskId = b.to;
      const next = this.node(b.to);
      return this.speak(next.utterance, next.id, 'instruction', true);
    }
    if (node.type === 'motor') {
      s.motorStatus = b.trigger === 'complete' ? 'completed' : 'not_completed';
      s.exit = { to: b.to, jump: b.jump, source };
      if (this.L.dual(node.id)) {
        if (s.dialogueStatus === 'not_started') {
          if (b.jump) {
            s.dialogueStatus = 'skipped';
            for (const c of this.L.dual(node.id)!.children)
              s.skipped.push({ nodeId: c, visitId: s.visitId, cause: `branch_jump:${b.id}` });
          } else this.activateDialogue(source, true);
        }
        if (s.dialogueStatus === 'active') s.motorEndedBeforeDialogue = true;
      }
      return this.tryLeave(node);
    }
    if (b.jump) this.skipChain(node, b.to, 'branch_jump');
    this.goMain(b.to);
  }
  private stopReply() {
    const first = this.node(this.L.definition.start);
    return first.branches.find((b) => b.trigger === 'stop')?.reply ?? 'Vamos a parar.';
  }

  silenceStep(node: ProtocolNode, source: EventSource) {
    const r = this.rep(node.id);
    const pick = (t: Branch['trigger']) => node.branches.find((b) => b.trigger === t)!;
    if (r.automatic >= 2) return this.takeBranch(node, pick('silence_final'), source);
    const b = pick(r.automatic === 0 ? 'silence1' : 'silence2');
    r.automatic++;
    this.log(b.trigger, b.id, source);
    if (b.trigger === 'silence2') this.applyMarks(node, b, source);
    this.speak(b.reply ?? node.utterance, node.id, 'repetition', true);
  }

  delivered(utteranceId: string) {
    const s = this.s;
    if (s.status === 'paused') throw new Reject('paused');
    if (!s.pendingUtterances.includes(utteranceId)) throw new Reject('unknown_utterance');
    s.pendingUtterances = s.pendingUtterances.filter((u) => u !== utteranceId);
    const w = s.window;
    if (w && w.utteranceId === utteranceId) {
      w.delivered = true;
      const n = this.node(w.promptId);
      // Motor steps are never timed: lack of vision is not inactivity.
      if (n.type !== 'motor' && !w.held) this.fx.push({ type: 'arm', utteranceId, promptId: w.promptId, ms: this.L.definition.window.responseMs });
    }
    this.settle();
  }
}

export function reduce(
  loaded: LoadedDefinition,
  prev: ProtocolExecution,
  event: ProtocolEvent,
  ctx: Ctx,
  target?: Target,
): ReduceResult {
  const ignored = (reason: string): ReduceResult => ({ state: prev, effects: [], outcome: 'ignored', reason });
  if (target?.visitId !== undefined && target.visitId !== prev.visitId) return ignored('stale_visit');
  if (target?.taskEpoch !== undefined && target.taskEpoch !== prev.taskEpoch) return ignored('stale_epoch');
  if (event.type === 'observation') {
    if (prev.seenEvents.includes(event.eventId)) return ignored('duplicate');
  }
  const m = new Machine(loaded, structuredClone(prev), ctx);
  const s = m.s;
  try {
    apply(loaded, m, event);
  } catch (e) {
    if (e instanceof Reject) return ignored(e.message);
    throw e;
  }
  if (event.type === 'observation') {
    s.seenEvents.push(event.eventId);
    if (s.seenEvents.length > SEEN_LIMIT) s.seenEvents.shift();
  }
  s.revision = prev.revision + 1;
  return { state: s, effects: m.fx, outcome: 'applied' };
}

function apply(L: LoadedDefinition, m: Machine, event: ProtocolEvent) {
  const s = m.s;
  const reject = (r: string): never => {
    throw new Reject(r);
  };
  const live = () => {
    if (s.status === 'ready') reject('not_started');
    if (s.status === 'paused') reject('paused');
    if (s.status === 'finished') reject('finished');
    if (s.stopped) reject('stopped');
  };
  const main = () => L.node(s.mainTaskId);
  const focus = () => L.node(m.focusId());

  switch (event.type) {
    case 'start': {
      if (s.status !== 'ready') return reject('already_started');
      m.enterMain(L.definition.start);
      return;
    }
    case 'presentation.delivered':
      return m.delivered(event.utteranceId);
    case 'presentation.failed': {
      if (!s.pendingUtterances.includes(event.utteranceId)) return reject('unknown_utterance');
      s.pendingUtterances = s.pendingUtterances.filter((u) => u !== event.utteranceId);
      if (s.window?.utteranceId === event.utteranceId) s.window = null;
      s.attention = 'presentation_failed';
      s.status = 'needs_therapist';
      m.fx.push({ type: 'cancelTimers' }, { type: 'notify', code: 'presentation_failed' });
      return;
    }
    case 'presentation.interrupted': {
      // The cut utterance will never drain: close it so no orphan keeps the step in «presenting».
      if (!s.pendingUtterances.includes(event.utteranceId)) return reject('unknown_utterance');
      if (s.status === 'paused') return reject('paused');
      s.pendingUtterances = s.pendingUtterances.filter((u) => u !== event.utteranceId);
      if (s.window?.utteranceId === event.utteranceId) s.window = null;
      s.attention = 'presentation_interrupted';
      m.fx.push({ type: 'cancelTimers' }, { type: 'notify', code: 'presentation_interrupted' });
      m.settle();
      return;
    }
    case 'patient.input_received': {
      live();
      const w = s.window;
      if (event.promptId !== m.focusId() || !w || w.promptId !== event.promptId) return reject('stale_prompt');
      // The answer is being interpreted: that latency is not silence from the patient.
      w.held = true;
      m.fx.push({ type: 'cancelTimers' });
      return;
    }
    case 'session.suspended': {
      if (['ready', 'paused', 'finished'].includes(s.status)) return reject('not_applicable');
      s.resumeStatus = s.status;
      s.status = 'paused';
      s.pendingUtterances = [];
      m.fx.push({ type: 'cancelTimers' });
      return;
    }
    case 'session.resumed': {
      if (s.status !== 'paused') return reject('not_paused');
      s.status = s.resumeStatus ?? 'waiting_answer';
      s.resumeStatus = null;
      const w = s.window;
      if (w) w.held = false;
      if (w?.delivered && L.node(w.promptId).type !== 'motor')
        m.fx.push({ type: 'arm', utteranceId: w.utteranceId, promptId: w.promptId, ms: L.definition.window.responseMs });
      else s.window = null; // never delivered: the therapist recovers the step with «Repetir instrucción»
      m.settle();
      return;
    }
    case 'timer.elapsed': {
      live();
      const w = s.window;
      if (!w || !w.delivered || w.held || w.utteranceId !== event.utteranceId || w.promptId !== event.promptId || w.promptId !== m.focusId())
        return reject('stale_timer');
      if (L.node(w.promptId).type === 'motor') return reject('motor_not_timed');
      return m.silenceStep(L.node(w.promptId), 'timer');
    }
    case 'patient.repeat_requested': {
      live();
      const node = focus();
      if (event.promptId && event.promptId !== node.id) return reject('stale_prompt');
      const rep = (s.repetitionByPrompt[`${s.visitId}:${node.id}`] ??= { automatic: 0, requested: 0 });
      rep.requested++;
      const b = node.branches.find((x) => x.trigger === 'repeat');
      if (b) m.takeRepeatMarks(node, b);
      m.speak(`${L.definition.repeatLead} ${node.utterance}`, node.id, 'repeat', true);
      return;
    }
    case 'therapist.repeat': {
      live();
      const node = focus();
      m.cancelOutput();
      m.speak(node.utterance, node.id, 'repeat', true);
      return;
    }
    case 'patient.completion_claimed': {
      live();
      if (main().type !== 'motor' || s.motorStatus !== 'waiting') return reject('no_motor_step');
      s.patientClaimedComplete = true; // Only a vision event or the therapist's button completes a physical step.
      return;
    }
    case 'patient.control_attempt': {
      live();
      s.attention = 'navigation_request';
      m.fx.push({ type: 'notify', code: 'navigation_request' });
      return;
    }
    case 'patient.unclear': {
      live();
      s.attention = 'unclear_answer';
      m.fx.push({ type: 'notify', code: event.technical ? 'classifier_unavailable' : 'unclear_answer' });
      return;
    }
    case 'patient.withdrawal': {
      live();
      const first = L.node(L.definition.start).branches.find((b) => b.trigger === 'stop');
      if (m.focusId() === L.definition.start && first) return m.takeBranch(L.node(L.definition.start), first, 'patient');
      m.speak(first?.reply ?? 'Vamos a parar.', m.focusId(), 'reply', false);
      return m.takeStop();
    }
    case 'patient.answer': {
      live();
      const node = focus();
      if (event.promptId !== node.id) return reject('stale_prompt');
      const b = node.branches.find((x) => x.id === event.answerCode);
      if (!b || !['answer', 'clarify'].includes(b.trigger) || b.evidence === 'vision') return reject('invalid_answer');
      return m.takeBranch(node, b, 'patient', event.numericValue, event.facts);
    }
    case 'observation':
      return observation(L, m, event, live, reject);
    case 'therapist.next':
      return next(L, m, reject);
    case 'therapist.previous': {
      if (s.stopped) return reject('stopped');
      if (s.status === 'ready') return reject('not_started');
      const wasFinished = s.status === 'finished';
      if (!wasFinished && s.trail.length < 2) return reject('no_history');
      m.cancelOutput();
      if (s.status === 'paused') s.status = 'waiting_answer';
      if (!wasFinished) s.trail.pop();
      const to = s.trail.at(-1)!.taskId;
      m.enterMain(to, true);
      s.physicalStateUnknown = true; // Going back in the UI does not reset the room.
      return;
    }
  }
}

function observation(
  L: LoadedDefinition,
  m: Machine,
  event: Extract<ProtocolEvent, { type: 'observation' }>,
  live: () => void,
  reject: (r: string) => never,
) {
  const s = m.s;
  live();
  const node = L.node(s.mainTaskId);
  if (event.kind === 'milestone_reached') {
    const dual = L.dual(node.id);
    if (!dual || dual.trigger !== event.code) return reject('no_milestone');
    if (s.dialogueStatus !== 'not_started' || s.motorStatus !== 'waiting') return reject('duplicate_milestone');
    return m.activateDialogueFrom(event.source);
  }
  if (node.type !== 'motor' || s.motorStatus !== 'waiting') return reject('no_motor_step');
  if (event.kind === 'task_completed') return m.takeBranch(node, node.branches[0]!, event.source);
  if (event.kind === 'task_not_completed') {
    if (s.dialogueStatus === 'active') return reject('dialogue_active');
    return m.silenceStep(node, event.source);
  }
  const b = node.branches.find((x) => x.id === event.code);
  if (!b || !['answer', 'observation', 'clarify'].includes(b.trigger) || b.evidence === 'verbal') return reject('invalid_outcome');
  return m.takeBranch(node, b, event.source);
}

function next(L: LoadedDefinition, m: Machine, reject: (r: string) => never) {
  const s = m.s;
  if (s.status === 'ready') return reject('not_started');
  if (s.stopped) return reject('stopped');
  if (s.status === 'finished') return reject('finished');
  if (s.status === 'paused') return reject('paused');
  const node = L.node(s.mainTaskId);
  if (node.type === 'motor') {
    if (s.motorStatus !== 'waiting') return reject('motor_already_completed');
    // An active dialogue question keeps playing and keeps its timers: only the join waits for it.
    if (s.dialogueStatus !== 'active') m.cancelOutput();
    return m.takeBranch(node, node.branches[0]!, 'manual_simulation');
  }
  // A pending main question: therapist navigation, never a fabricated answer.
  m.cancelOutput();
  s.skipped.push({ nodeId: node.id, visitId: s.visitId, cause: 'manual_skip' });
  m.log('manual_skip', null, 'therapist');
  m.goMain(node.next);
}
