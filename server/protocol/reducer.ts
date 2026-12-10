import { vary } from './phrasing';
import {
  COMPLETED,
  STOP,
  WAIT_PARENT,
  type AnswerFacts,
  type Branch,
  type InteractionProfile,
  type InvalidAttempt,
  type Effect,
  type EventSource,
  type EvidenceStatus,
  type ProtocolEvent,
  type ProtocolExecution,
  type ProtocolNode,
  type ReduceResult,
  type SpeakRole,
  type SpeechTolerance,
  type Target,
} from '../../shared/protocol';
import { type LoadedDefinition } from './definition';
import { evaluateGuard } from './guards';
import { shortQuestion } from './dialogue';
import { ADAPTED_PROFILE } from './interaction-config';

export type Ctx = { at: string; id: () => string };
const LOG_LIMIT = 400;
const SEEN_LIMIT = 200;
export const MAX_RECOVERIES = 3;
const EXHAUSTED_REPLY = 'De acuerdo, dejamos esta respuesta sin concretar y seguimos.';
/** Automatic re-presentations of an instruction that never reached the person, before the clinician is called. */
const MAX_DELIVERY_RETRIES = 2;
/** A reply that asks the patient to speak back; adapted variants must never contain one. */
const ORAL_REQUEST = /d[ií]game|d[ií]ga |av[ií]se|listo|ya est[aá]|resp[oó]nd|cu[eé]nte|[¿?]/i;

export function createExecution(
  loaded: LoadedDefinition,
  init: {
    id: string;
    referenceDate: string;
    visionMode?: 'manual' | 'mqtt';
    profile?: InteractionProfile;
    communicationSupport?: boolean;
    speechTolerance?: SpeechTolerance;
  },
  ctx: Ctx,
): ProtocolExecution {
  const d = loaded.definition;
  return {
    id: init.id,
    protocolId: d.protocolId,
    definitionVersion: d.version,
    definitionHash: loaded.hash,
    definitionStructureHash: loaded.structureHash,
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
    interaction: {
      profile: init.profile ?? ADAPTED_PROFILE,
      communicationSupport: init.communicationSupport ?? false,
      communicationRevision: 0,
      interactionEpoch: 0,
      adaptationPending: false,
      changes: [],
      ...(init.speechTolerance ? { speechTolerance: init.speechTolerance } : {}),
    },
    completions: [],
    omissions: [],
    exposures: [],
    answers: [],
  };
}

class Reject extends Error {}

class Machine {
  fx: Effect[] = [];
  get at() {
    return this.ctx.at;
  }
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
  recoveryCount(nodeId: string) {
    const r = this.rep(nodeId);
    r.recoveries = (r.recoveries ?? 0) + 1;
    return r;
  }
  resetRecoveries(nodeId: string) {
    this.rep(nodeId).recoveries = 0;
  }
  /** Counts (or with `reset` clears) the automatic re-presentations after a delivery failure. */
  deliveryRetry(nodeId: string, reset = false) {
    const r = this.rep(nodeId);
    if (reset) return void (r.deliveryRetries = 0);
    r.deliveryRetries = (r.deliveryRetries ?? 0) + 1;
    return r.deliveryRetries;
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

  /** Set while a patient's answer is being applied: the next question is then paced and may be linked. */
  pace = false;
  from: string | null = null;
  get adapted() {
    return this.s.interaction.communicationSupport;
  }
  /** What is said for a node under the current adaptation. */
  text(node: ProtocolNode) {
    return (this.adapted && node.communicationSupport?.utterance) || node.utterance;
  }
  replyText(node: ProtocolNode, b: Branch) {
    if (!b.reply || b.silent) return null;
    if (!this.adapted) return b.reply;
    const sup = node.communicationSupport;
    const own = sup?.replies[b.id];
    if (own) return own;
    return node.type === 'motor' && ORAL_REQUEST.test(b.reply) ? (sup?.utterance ?? b.reply) : b.reply;
  }
  omit(questionId: string) {
    const i = this.s.interaction;
    this.s.omissions.push({
      questionId,
      visitId: this.s.visitId,
      disposition: 'omitted_communication_support',
      actorId: i.changes.at(-1)?.actor ?? 'system',
      at: this.ctx.at,
      communicationRevision: i.communicationRevision,
    });
  }
  private recordCompletion(node: ProtocolNode, source: EventSource, inputTurnId: string | null) {
    this.s.completions.push({
      taskId: node.id,
      visitId: this.s.visitId,
      inputTurnId,
      interactionEpoch: this.s.interaction.interactionEpoch,
      kind: source === 'patient' ? 'patient_reported' : source === 'mqtt' ? 'vision_observed' : 'manual_simulation',
      source,
      at: this.ctx.at,
    });
  }

  /** Set once a reply was prepared in this operation: that text already links, so no narrator adds a second link. */
  linked = false;
  speak(said: string, promptId: string, role: SpeakRole, opensWindow: boolean) {
    // Stock phrases rotate and a word-for-word repeat gets a lead-in; the instruction itself is never reworded.
    const text = vary(this.s, said, promptId, role !== 'instruction');
    const utteranceId = this.ctx.id();
    if (role === 'reply') this.linked = true;
    const profile = this.s.interaction.profile;
    this.s.pendingUtterances.push(utteranceId);
    if (this.s.attention === 'waiting_response' || this.s.attention === 'prolonged_wait') this.s.attention = null;
    if (opensWindow) {
      this.fx.push({ type: 'cancelTimers' });
      this.s.window = { utteranceId, promptId, delivered: false, variant: this.adapted ? 'supported' : 'standard' };
      this.s.activeUtteranceId = utteranceId;
    }
    const question = role === 'instruction' && this.node(promptId).type !== 'motor';
    this.fx.push({
      type: 'speak',
      utteranceId,
      promptId,
      text,
      role,
      opensWindow,
      pauseMs: this.pace && role === 'instruction' ? profile.interquestionPauseMs : 0,
      bridge: this.pace && question && !this.linked && profile.bridgeEnabled && !this.adapted && this.from ? { fromNodeId: this.from } : null,
    });
    this.s.status = 'presenting';
  }
  /** Timers for an answer window that was just opened or resumed. */
  armWindow(utteranceId: string, promptId: string, extraMs?: number) {
    const p = this.s.interaction.profile;
    if (p.autoReprompt)
      return void this.fx.push({
        type: 'arm',
        utteranceId,
        promptId,
        ms: extraMs ?? p.responseWindowMs ?? this.L.definition.window.responseMs,
        kind: 'silence',
      });
    // Waiting is only shown to the clinician: nothing is spoken, skipped or marked for a long silence.
    this.fx.push(
      { type: 'arm', utteranceId, promptId, ms: p.reminderMs, kind: 'reminder' },
      { type: 'arm', utteranceId, promptId, ms: p.attentionMs, kind: 'attention' },
    );
  }
  cancelOutput() {
    this.s.interaction.interactionEpoch++;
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
      const met = !m.requires || this.completedNode(m.requires.node);
      const guard = met ? evaluateGuard(m.condition, { facts, referenceDate: this.s.referenceDate, clarifyCount }) : 'not_applicable';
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
        ...(m.criterion ? { criterion: m.criterion } : {}),
        at: this.ctx.at,
      });
    }
  }
  private recordPain(node: ProtocolNode, value: number | undefined, source: EventSource, exhausted = false) {
    const index = this.L.definition.nodes.filter((n) => n.type === 'pain').findIndex((n) => n.id === node.id) + 1;
    if (index < 1 || index > 3) return;
    const valid = value !== undefined && Number.isInteger(value) && value >= 0 && value <= 5;
    this.s.pain.push({
      nodeId: node.id,
      visitId: this.s.visitId,
      index: index as 1 | 2 | 3,
      value: value ?? null, // Out-of-range values are kept as given and flagged, never clamped or zeroed.
      valid,
      ...(exhausted ? { exhausted: true } : {}),
      source,
      at: this.ctx.at,
    });
  }
  /** Pain is the one numeric question: a value outside 0–5 is never a measure. */
  painInvalid(node: ProtocolNode, b: Branch, value: number | undefined) {
    return node.type === 'pain' && b.match === 'number' && !(value !== undefined && Number.isInteger(value) && value >= 0 && value <= 5);
  }
  invalidCount(nodeId: string) {
    return (this.s.invalidAttempts ?? []).filter((a) => a.nodeId === nodeId && a.visitId === this.s.visitId).length;
  }
  /** An earlier invalid attempt on this question and visit is closed by a later valid answer. */
  resolveAttempts(nodeId: string, resolution: 'clarified' | 'exhausted') {
    for (const a of this.s.invalidAttempts ?? []) if (a.nodeId === nodeId && a.visitId === this.s.visitId && !a.resolution) a.resolution = resolution;
  }
  /**
   * One invalid final turn. The first gets a single clarification and the same question again; the last one resolves
   * the question without a value through its own legal exit (the silence-final row: no marks, no invented answer).
   */
  invalidAttempt(node: ProtocolNode, reason: InvalidAttempt['reason'], candidate: number | null, turnId: string | null, customReply?: string) {
    const s = this.s;
    const p = s.interaction.profile;
    const list = (s.invalidAttempts ??= []);
    // The same logical turn can never consume two attempts.
    if (turnId && list.some((a) => a.inputTurnId === turnId && a.nodeId === node.id && a.visitId === s.visitId)) return;
    const position = this.invalidCount(node.id) + 1;
    list.push({
      id: this.ctx.id(), nodeId: node.id, visitId: s.visitId, position, inputTurnId: turnId, reason, candidate,
      source: 'patient', policyVersion: p.dialoguePolicyVersion ?? 'none', at: this.ctx.at,
    });
    this.log('invalid_answer', null, 'patient');
    this.pace = true;
    this.from = node.id;
    if (position < (p.maxInvalidAnswers ?? 2)) {
      this.fx.push({ type: 'notify', code: 'invalid_answer_clarification' });
      return this.speak(customReply || this.rangeClarification(node), node.id, 'reply', true);
    }
    this.resolveAttempts(node.id, 'exhausted');
    if (node.type === 'pain') this.recordPain(node, undefined, 'patient', true);
    const exit = node.branches.find((x) => x.trigger === 'silence_final');
    if (!exit) return this.settle();
    this.fx.push({ type: 'notify', code: 'invalid_answer_exhausted' });
    return this.takeBranch(node, { ...exit, reply: EXHAUSTED_REPLY, marks: [] }, 'patient', undefined, undefined, null, { logAs: 'invalid_answers_exhausted' });
  }
  private rangeClarification(node: ProtocolNode) {
    return node.type === 'pain'
      ? 'En esta escala, 0 es nada de dolor y 5 es el máximo. Tómese su tiempo: ¿qué número del 0 al 5 describe mejor su dolor?'
      : this.text(node);
  }

  /** An earlier step this one needs and that was never presented (F2.2 recalls what 1.3 said). */
  private unmetRequirement(node: ProtocolNode): string | null {
    for (const d of node.dependsOn ?? [])
      if (d.onUnmet === 'skip' && !this.s.exposures.some((e) => e.nodeId === d.node)) return d.node;
    return null;
  }
  /** The step was done: completed, or ended by an observation that lets it go on (cutlery partly put away). */
  private completedNode(id: string): boolean {
    const n = this.node(id);
    return (
      this.s.completions.some((c) => c.taskId === id) ||
      (this.s.answers ?? []).some((a) => a.nodeId === id && !!n.branches.find((b) => b.id === a.branchId)?.afterSilence)
    );
  }

  enterMain(id: string, replaceTop = false): void {
    const s = this.s;
    const node = this.node(id);
    const unmet = this.unmetRequirement(node);
    if (unmet) {
      // Asking about something the person never heard would be meaningless: the step is skipped and says why.
      s.visitId = this.ctx.id();
      s.skipped.push({ nodeId: node.id, visitId: s.visitId, cause: `requirement:${unmet}` });
      return node.next === COMPLETED ? this.finish() : this.enterMain(node.next, replaceTop);
    }
    const sup = this.adapted ? node.communicationSupport : undefined;
    if (sup?.mode === 'omit') {
      // A purely oral question is not asked: it is recorded as omitted and the structural order continues.
      s.visitId = this.ctx.id();
      this.omit(node.id);
      this.log('omitted_communication', null, 'therapist');
      return node.next === COMPLETED ? this.finish() : this.enterMain(node.next, replaceTop);
    }
    s.interaction.interactionEpoch++;
    s.taskEpoch++;
    s.visitId = this.ctx.id();
    s.mainTaskId = id;
    s.phaseId = `phase${node.phase}`;
    s.motorStatus = node.type === 'motor' ? 'waiting' : 'not_applicable';
    const dual = this.L.dual(id);
    s.dialogueStatus = dual ? (sup ? 'skipped' : 'not_started') : 'not_applicable';
    s.dialogueTaskId = null;
    s.exit = null;
    s.dialogueTrigger = null;
    s.motorEndedBeforeDialogue = false;
    s.patientClaimedComplete = false;
    s.attention = null;
    s.visitedMainTasks.push({ taskId: id, visitId: s.visitId });
    if (replaceTop && s.trail.length) s.trail[s.trail.length - 1] = { taskId: id, visitId: s.visitId };
    else s.trail.push({ taskId: id, visitId: s.visitId });
    if (dual && sup) for (const c of dual.children) this.omit(c);
    this.speak(sup?.utterance ?? node.utterance, id, 'instruction', true);
  }
  /** Applies a freshly enabled adaptation to whatever is in progress; earlier answers are never touched. */
  applyAdaptation() {
    const s = this.s;
    s.interaction.adaptationPending = false;
    const main = this.node(s.mainTaskId);
    const sup = main.communicationSupport;
    const exposed = s.exposures.some((e) => e.nodeId === main.id && e.visitId === s.visitId);
    if (s.dialogueStatus === 'active') {
      const dual = this.L.dual(main.id)!;
      const from = Math.max(0, dual.children.indexOf(s.dialogueTaskId!));
      for (const c of dual.children.slice(from)) this.omit(c);
      s.dialogueStatus = 'skipped';
      s.dialogueTaskId = null;
      this.cancelOutput();
      if (s.motorStatus === 'waiting' && !exposed) this.speak(this.text(main), main.id, 'repeat', true);
      return this.tryLeave(main);
    }
    if (main.type === 'motor') {
      if (s.dialogueStatus === 'not_started') {
        s.dialogueStatus = 'skipped';
        for (const c of this.L.dual(main.id)?.children ?? []) this.omit(c);
      }
      if (s.window && !s.window.delivered) {
        this.cancelOutput();
        if (s.motorStatus === 'waiting') this.speak(this.text(main), main.id, 'repeat', true);
      } else if (s.pendingUtterances.length) this.cancelOutput();
      return this.tryLeave(main);
    }
    this.cancelOutput();
    if (sup?.mode === 'inform') return this.speak(this.text(main), main.id, 'repeat', true);
    this.omit(main.id);
    this.log('omitted_communication', null, 'therapist');
    if (main.next === COMPLETED) return this.finish();
    this.enterMain(main.next, true);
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
  private recordAnswer(node: ProtocolNode, b: Branch, source: EventSource, numericValue?: number, facts?: AnswerFacts) {
    // Never discarded: the structured record is the source of truth for the result, whatever the event log keeps.
    const list = (this.s.answers ??= []);
    list.push({ id: this.ctx.id(), nodeId: node.id, visitId: this.s.visitId, branchId: b.id, trigger: b.trigger, numericValue: numericValue ?? null, ...(facts ? { facts } : {}), source, at: this.at });
  }
  /** `logAs` records the cause when the legal exit is not a clinical event of that kind; `quiet` drops a bare acknowledgement reply. */
  takeBranch(node: ProtocolNode, b: Branch, source: EventSource, numericValue?: number, facts?: AnswerFacts, turnId: string | null = null, opts: { logAs?: string; quiet?: boolean } = {}) {
    const s = this.s;
    this.log(opts.logAs ?? b.trigger, b.id, source);
    if (['answer', 'complete', 'clarify', 'observation', 'stop'].includes(b.trigger)) this.recordAnswer(node, b, source, numericValue, facts);
    this.applyMarks(node, b, source, facts);
    if (node.type === 'pain' && b.match === 'number') this.recordPain(node, numericValue, source);
    if (node.type === 'motor' && b.trigger === 'complete') this.recordCompletion(node, source, turnId);
    this.pace = source === 'patient';
    this.from = node.id;
    let reply = this.replyText(node, b);
    if (opts.quiet && reply) {
      // A natural empathetic reply was already spoken before this transition: drop bare fillers and canned openers.
      // A clarification that stays on the step was already answered by that reply, which asks for the action again.
      if (reply.split(/\s+/).length <= 4 || (b.to === null && b.trigger === 'clarify')) reply = null;
      else {
        const trimmed = reply
          .replace(/^(?:Entendido|Entiendo|Vale|Perfecto|Muy bien)[,.]?\s*(?:gracias por dec[ií]rmelo[,.]?\s*)?/i, '')
          .trim();
        reply = trimmed ? trimmed[0]!.toUpperCase() + trimmed.slice(1) : null;
      }
    }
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
    const s = this.s;
    const r = this.rep(node.id);
    const pick = (t: Branch['trigger']) => node.branches.find((b) => b.trigger === t)!;
    // «Deja cubiertos sin guardar — esperar 10 s; si no continúa → 2.1»: the observation already marked; no repetitions.
    const held = node.branches.find(
      (b) => b.afterSilence && s.log.some((l) => l.visitId === s.visitId && l.nodeId === node.id && l.code === b.id),
    );
    if (held) {
      const { to, jump } = held.afterSilence!;
      return this.takeBranch(node, { ...held, trigger: 'answer', to, jump, reply: null, silent: true, marks: [] }, source, undefined, undefined, null, {
        logAs: 'after_silence',
      });
    }
    if (node.noAutoRepeat || r.automatic >= 2) return this.takeBranch(node, pick('silence_final'), source);
    const b = pick(r.automatic === 0 ? 'silence1' : 'silence2');
    r.automatic++;
    this.log(b.trigger, b.id, source);
    if (b.trigger === 'silence2') this.applyMarks(node, b, source);
    const said = this.replyText(node, b) ?? this.text(node);
    // The first silence also checks on the person; only the adapted profile (which has its own window) does it.
    const check = r.automatic === 1 && this.s.interaction.profile.responseWindowMs !== undefined ? `${CHECK_IN} ` : '';
    this.speak(check + said, node.id, 'repetition', true);
  }
  /** A turn that settled nothing releases the hold it put on the window, so waiting never stalls. */
  reopen() {
    const w = this.s.window;
    if (!w?.held) return;
    w.held = false;
    if (w.delivered && this.node(w.promptId).type !== 'motor') this.armWindow(w.utteranceId, w.promptId);
  }

  delivered(utteranceId: string) {
    const s = this.s;
    if (s.status === 'paused') throw new Reject('paused');
    if (!s.pendingUtterances.includes(utteranceId)) throw new Reject('unknown_utterance');
    s.pendingUtterances = s.pendingUtterances.filter((u) => u !== utteranceId);
    const w = s.window;
    if (w && w.utteranceId === utteranceId) {
      w.delivered = true;
      this.deliveryRetry(w.promptId, true);
      const n = this.node(w.promptId);
      s.exposures.push({ nodeId: n.id, visitId: s.visitId, variant: w.variant ?? 'standard' });
      // Motor steps are never timed: lack of vision is not inactivity.
      // The variant was frozen when the utterance was issued: toggling the adaptation later cannot turn an
      // informative utterance into a question that was never asked.
      const informative = w.variant === 'supported' && n.communicationSupport?.mode === 'inform';
      if (n.type !== 'motor' && !w.held && !informative) this.armWindow(utteranceId, w.promptId);
      // A supported informative node asks for nothing: once it has been heard the walkthrough continues.
      if (informative && n.id === s.mainTaskId && !s.stopped) {
        s.window = null;
        s.activeUtteranceId = null;
        this.pace = true;
        this.from = null;
        this.fx.push({ type: 'cancelTimers' });
        return this.goMain(n.next);
      }
    }
    this.settle();
  }
}

/**
 * Opens the first automatic repetition after a silence: one gentle check, not a chain of questions. The repetition text
 * that follows (from the Word, «Si no le importa, le repito la pregunta: …») already covers not having understood.
 */
const CHECK_IN = '¿Va todo bien?';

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
  if (target?.interactionEpoch !== undefined && target.interactionEpoch !== prev.interaction.interactionEpoch)
    return ignored('stale_interaction');
  if (target?.communicationRevision !== undefined && target.communicationRevision !== prev.interaction.communicationRevision)
    return ignored('stale_communication');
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
      const w = s.window?.utteranceId === event.utteranceId ? s.window : null;
      if (w) s.window = null;
      m.fx.push({ type: 'cancelTimers' });
      if (!w) {
        // A reply that never played does not block the walkthrough: what follows is still presented.
        m.fx.push({ type: 'notify', code: 'reply_not_delivered' });
        return m.settle();
      }
      // The person never heard this question: it is presented again (no answer window until it is delivered),
      // within a bound; after that the clinician is called. No repetition or mark is attributed to the person.
      const focusNode = focus();
      // An unconfirmed audio cut must never retry and speak over uncut audio: escalate to the clinician immediately.
      if (
        event.cause !== 'not_confirmed' &&
        w.promptId === focusNode.id &&
        !s.stopped &&
        s.status !== 'paused' &&
        s.status !== 'finished' &&
        m.deliveryRetry(focusNode.id)! <= MAX_DELIVERY_RETRIES
      ) {
        m.fx.push({ type: 'notify', code: 'presentation_retry' });
        m.speak(m.text(focusNode), focusNode.id, 'instruction', true);
        return;
      }
      s.attention = 'presentation_failed';
      s.status = 'needs_therapist';
      m.fx.push({ type: 'notify', code: 'presentation_failed' });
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
    case 'patient.speaking': {
      live();
      const w = s.window;
      if (event.promptId !== m.focusId() || !w || w.promptId !== event.promptId) return reject('no_window');
      // Someone is talking: the answer window closes until the turn ends. Not silence, not an answer yet.
      w.held = true;
      if (s.attention === 'waiting_response' || s.attention === 'prolonged_wait') s.attention = null;
      m.fx.push({ type: 'cancelTimers' });
      return;
    }
    case 'patient.input_released': {
      live();
      const w = s.window;
      if (event.promptId !== m.focusId() || !w || w.promptId !== event.promptId || !w.held) return reject('no_window');
      // Noise or an empty turn: waiting resumes from now, still without penalising anyone.
      w.held = false;
      if (w.delivered && L.node(w.promptId).type !== 'motor') m.armWindow(w.utteranceId, w.promptId, event.windowMs);
      return;
    }
    case 'patient.task_confirmed': {
      live();
      const node = main();
      if (node.type !== 'motor' || s.motorStatus !== 'waiting') return reject('no_motor_step');
      if (!node.completionPolicy?.allowPatientConfirmation) return reject('confirmation_not_allowed');
      if (s.completions.some((c) => c.inputTurnId === event.inputTurnId)) return reject('duplicate_turn');
      // The declaration ends the wait for the action. It proves nothing about how it was done.
      return m.takeBranch(node, node.branches[0]!, 'patient', undefined, undefined, event.inputTurnId);
    }
    case 'settings.communication_changed': {
      if (s.status === 'finished') return reject('finished');
      const i = s.interaction;
      if (event.enabled === i.communicationSupport) return reject('unchanged');
      i.communicationSupport = event.enabled;
      i.communicationRevision++;
      i.interactionEpoch++;
      i.changes.push({ at: m.at, enabled: event.enabled, revision: i.communicationRevision, actor: event.actor });
      if (i.changes.length > 50) i.changes.shift();
      if (s.attention === 'waiting_response' || s.attention === 'prolonged_wait') s.attention = null;
      m.fx.push({ type: 'cancelTimers' }, { type: 'invalidateInput' });
      if (!event.enabled) {
        i.adaptationPending = false;
        return;
      }
      if (s.status === 'ready') return;
      if (s.status === 'paused' || s.stopped) {
        i.adaptationPending = true;
        return;
      }
      m.applyAdaptation();
      m.settle();
      return;
    }
    case 'settings.speech_tolerance': {
      if (s.status === 'finished') return reject('finished');
      const i = s.interaction;
      const t = (i.speechTolerance ??= { active: false, source: event.source, reasons: [], changes: [] });
      if (t.active === event.active) return reject('unchanged');
      t.active = event.active;
      t.source = event.source;
      if (event.active) t.reasons = event.reasons ?? [];
      t.changes.push({ at: m.at, active: event.active, source: event.source, actor: event.actor, reasons: event.reasons ?? [] });
      if (t.changes.length > 20) t.changes.shift();
      m.fx.push({ type: 'notify', code: event.active ? `speech_tolerance_on.${event.source}` : 'speech_tolerance_off' });
      return;
    }
    case 'patient.not_understood': {
      live();
      const node = focus();
      if (event.promptId !== node.id) return reject('stale_prompt');
      // No further voice request: the therapist decides between repeating, noting the answer and moving on.
      m.log('not_understood', null, 'system');
      s.attention = 'speech_not_understood';
      s.status = 'needs_therapist';
      s.window = null;
      m.fx.push({ type: 'cancelTimers' }, { type: 'notify', code: 'speech_not_understood' });
      return;
    }
    case 'session.suspended': {
      if (['ready', 'paused', 'finished'].includes(s.status)) return reject('not_applicable');
      s.interaction.interactionEpoch++;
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
      if (s.interaction.adaptationPending) {
        m.applyAdaptation();
        m.settle();
        return;
      }
      if (w?.delivered && L.node(w.promptId).type !== 'motor') m.armWindow(w.utteranceId, w.promptId);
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
      const kind = event.kind ?? 'silence';
      if (kind === 'reminder' || kind === 'attention') {
        const code = kind === 'reminder' ? 'waiting_response' : 'prolonged_wait';
        s.attention = code;
        m.fx.push({ type: 'notify', code });
        return;
      }
      if (!s.interaction.profile.autoReprompt) return reject('auto_reprompt_disabled');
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
      m.speak(`${L.definition.repeatLead} ${m.text(node)}`, node.id, 'repeat', true);
      return;
    }
    case 'therapist.repeat': {
      live();
      const node = focus();
      // A manual repeat is an explicit decision: it gives the automatic recovery a fresh, still bounded, budget.
      m.resetRecoveries(node.id);
      if (s.attention === 'recovery_exhausted' || s.attention === 'speech_not_understood') s.attention = null;
      m.cancelOutput();
      m.speak(m.text(node), node.id, 'repeat', true);
      return;
    }
    case 'patient.completion_claimed': {
      live();
      if (main().type !== 'motor' || s.motorStatus !== 'waiting') return reject('no_motor_step');
      s.patientClaimedComplete = true; // Only a vision event or the therapist's button completes a physical step.
      m.reopen();
      return;
    }
    case 'patient.control_attempt': {
      live();
      s.attention = 'navigation_request';
      m.fx.push({ type: 'notify', code: 'navigation_request' });
      m.reopen();
      return;
    }
    case 'patient.time_requested': {
      live();
      // Nothing is marked and no repetition is consumed. The wait stays closed until the acknowledgement has been
      // delivered; Node then releases it with the extra time granted.
      const w = s.window;
      if (w) {
        w.held = true;
        m.fx.push({ type: 'cancelTimers' });
      }
      return;
    }
    case 'assistant.recovery': {
      live();
      const node = focus();
      if (event.promptId && event.promptId !== node.id) return reject('stale_prompt');
      const rec = m.recoveryCount(node.id);
      // The automatic recovery is bounded: after that the clinician is told, never an endless re-ask.
      if (rec.recoveries! > MAX_RECOVERIES) {
        s.attention = 'recovery_exhausted';
        s.status = 'needs_therapist';
        s.window = null;
        m.fx.push({ type: 'cancelTimers' }, { type: 'notify', code: 'recovery_exhausted' });
        return;
      }
      if (s.attention === 'unclear_answer' || s.attention === 'presentation_interrupted') s.attention = null;
      m.speak(`${event.lead ?? L.definition.repeatLead} ${m.text(node)}`, node.id, 'repetition', true);
      return;
    }
    case 'patient.unclear': {
      live();
      s.attention = 'unclear_answer';
      m.fx.push({ type: 'notify', code: event.technical ? 'classifier_unavailable' : 'unclear_answer' });
      m.reopen();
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
      const policy = s.interaction.profile.dialoguePolicyVersion !== undefined;
      // The engine itself refuses an out-of-range measure, whoever proposed it (the model, Node's parser or a caller).
      if (policy && m.painInvalid(node, b, event.numericValue))
        return m.invalidAttempt(node, 'out_of_range', event.numericValue ?? null, event.inputTurnId ?? null);
      if (policy && (s.invalidAttempts ?? []).some((a) => a.inputTurnId && a.inputTurnId === event.inputTurnId)) return reject('duplicate_turn');
      const held = s.continuation;
      if (event.continuationId) {
        // A held answer is applied once, only after its reply was delivered, and only where it was prepared.
        if (!held || held.id !== event.continuationId || held.state !== 'delivered' || held.nodeId !== node.id || held.visitId !== s.visitId)
          return reject('continuation_closed');
        held.state = 'applied';
        m.linked = true; // The reply already delivered links to what follows: no narrator on top of it.
      } else if (held && !['applied', 'superseded'].includes(held.state)) {
        // An explicit new answer replaces the held one; a late packet never reaches this point.
        held.state = 'superseded';
      }
      m.resolveAttempts(node.id, 'clarified');
      return m.takeBranch(node, b, 'patient', event.numericValue, event.facts, null, { quiet: event.quiet === true || !!event.continuationId });
    }
    case 'continuation.prepared': {
      live();
      const node = focus();
      const c = event.continuation;
      if (c.nodeId !== node.id || c.visitId !== s.visitId) return reject('stale_prompt');
      if (s.continuation && !['applied', 'superseded'].includes(s.continuation.state)) s.continuation.state = 'superseded';
      s.continuation = { ...c, version: 1, state: 'pending' };
      return;
    }
    case 'continuation.settled': {
      const c = s.continuation;
      if (!c || c.id !== event.id || ['applied', 'superseded'].includes(c.state)) return reject('continuation_closed');
      c.state = event.state;
      if (event.cause) c.cause = event.cause;
      if (event.final) {
        // The reply could not be delivered within its bound: the held answer stays, the clinician is told, nothing advances.
        live();
        s.attention = 'recovery_exhausted';
        s.status = 'needs_therapist';
        s.window = null;
        m.fx.push({ type: 'cancelTimers' }, { type: 'notify', code: 'reply_undeliverable_candidate_kept' });
      }
      return;
    }
    case 'patient.lateral': {
      live();
      const node = focus();
      if (event.promptId !== node.id) return reject('stale_prompt');
      m.pace = true;
      m.from = node.id;
      m.speak(`${event.lead} ${shortQuestion(node, m.text(node), m.adapted)}`, node.id, 'repeat', true);
      return;
    }
    case 'patient.invalid_answer': {
      live();
      const node = focus();
      if (event.promptId !== node.id) return reject('stale_prompt');
      if (s.interaction.profile.dialoguePolicyVersion === undefined) return reject('policy_not_active');
      if (node.type !== 'pain') return reject('no_validation_policy');
      return m.invalidAttempt(node, event.reason, event.candidate ?? null, event.inputTurnId ?? null, event.reply);
    }
    case 'observation':
      return observation(L, m, event, live, reject);
    case 'therapist.next':
      return next(L, m, reject, event.keepOutput === true);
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
  if (event.kind === 'observation') {
    const b = node.branches.find((x) => x.id === event.code);
    if (b && b.trigger === 'observation' && b.evidence !== 'verbal' && b.to === null) {
      if (node.type === 'motor' && s.motorStatus !== 'waiting') return reject('no_motor_step');
      if (s.log.some((l) => l.visitId === s.visitId && l.nodeId === node.id && l.code === b.id))
        return reject('duplicate_observation');
      return m.takeBranch(node, b, event.source);
    }
  }
  if (node.type !== 'motor' || s.motorStatus !== 'waiting') return reject('no_motor_step');
  if (event.kind === 'task_completed') {
    const customCode = event.code && event.code !== 'done' && event.code !== 'task_completed' ? event.code : null;
    if (customCode) m.log('wizard_outcome', customCode, event.source);
    return m.takeBranch(node, node.branches[0]!, event.source);
  }
  if (event.kind === 'task_not_completed') {
    if (event.code.endsWith('.fail')) {
      // Explicit Wizard-of-Oz "not completed" selection: record and advance via silence_final in one click.
      const finalBranch = node.branches.find((b) => b.trigger === 'silence_final')!;
      m.log('wizard_outcome', event.code, event.source);
      return m.takeBranch(node, finalBranch, event.source);
    }
    if (s.dialogueStatus === 'active') return reject('dialogue_active');
    return m.silenceStep(node, event.source);
  }
  const b = node.branches.find((x) => x.id === event.code);
  if (!b || !['answer', 'observation', 'clarify'].includes(b.trigger) || b.evidence === 'verbal') return reject('invalid_outcome');
  return m.takeBranch(node, b, event.source);
}

function next(L: LoadedDefinition, m: Machine, reject: (r: string) => never, keepOutput = false) {
  const s = m.s;
  if (s.status === 'ready') return reject('not_started');
  if (s.stopped) return reject('stopped');
  if (s.status === 'finished') return reject('finished');
  if (s.status === 'paused') return reject('paused');
  const node = L.node(s.mainTaskId);
  if (node.type === 'motor') {
    if (s.motorStatus !== 'waiting') return reject('motor_already_completed');
    // An active dialogue question keeps playing and keeps its timers: only the join waits for it.
    if (s.dialogueStatus !== 'active' && !keepOutput) m.cancelOutput();
    return m.takeBranch(node, node.branches[0]!, 'manual_simulation');
  }
  // A pending main question: therapist navigation, never a fabricated answer.
  m.cancelOutput();
  s.skipped.push({ nodeId: node.id, visitId: s.visitId, cause: 'manual_skip' });
  m.log('manual_skip', null, 'therapist');
  m.goMain(node.next);
}
