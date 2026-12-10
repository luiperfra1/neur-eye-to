import { buildProtocolResult } from './result';
import type { ProtocolResult } from '../../shared/protocol';
import { createHash, randomUUID } from 'node:crypto';
import { AppError } from '../../shared/domain';
import {
  protocolControlSchema,
  interactionSettingsSchema,
  type Effect,
  type ProtocolEvent,
  type ProtocolExecution,
  type ProtocolPublicState,
  type ReduceResult,
  type Target,
} from '../../shared/protocol';
import type { Clock } from './clock';
import type { LoadedDefinition } from './definition';
import { findMotorOutcome } from './motor-outcomes';
import { publicState } from './public';
import { createExecution, reduce } from './reducer';

export type ControllerHooks = {
  /** Scripted speech; the host must later report `presentation.delivered` or `presentation.failed`. */
  speak(effect: Extract<Effect, { type: 'speak' }>): void;
  cancelSpeech(): void;
  /** A follow-up need (repetition or notice) after `ms`: the host's single planner decides if and when it runs. */
  arm(effect: Extract<Effect, { type: 'arm' }>): void;
  /** The engine withdrew every follow-up need it had expressed. */
  cancelFollowUps(): void;
  /** Pending interpretations, turn closings and narrations of the previous interaction state are void. */
  invalidateInput(): void;
  notify(code: string): void;
  stopActivity(): void;
  changed(execution: ProtocolExecution): void;
};
const REQUEST_MEMORY = 50;

/** Serializes every event of one execution and executes its effects. The reducer stays pure. */
export class ProtocolController {
  state: ProtocolExecution;
  private requests = new Map<string, { hash: string; response: ProtocolPublicState }>();
  private busy = false;
  /** While > 0 the state is applied without publishing, so a compound command exposes only its final state. */
  private deferred = 0;
  private backlog: Array<{ event: ProtocolEvent; target?: Target }> = [];
  constructor(
    readonly loaded: LoadedDefinition,
    private clock: Clock,
    private hooks: ControllerHooks,
    init: Parameters<typeof createExecution>[1],
  ) {
    this.state = createExecution(loaded, init, this.ctx());
  }
  private ctx() {
    return { at: this.clock.now().toISOString(), id: () => randomUUID() };
  }
  focusNodeId() {
    const s = this.state;
    return s.dialogueStatus === 'active' && s.dialogueTaskId ? s.dialogueTaskId : s.mainTaskId;
  }
  view(): ProtocolPublicState {
    return publicState(this.loaded, this.state);
  }
  /** Events produced while effects run are queued and applied in order, never re-entrantly. */
  dispatch(event: ProtocolEvent, target?: Target): ReduceResult {
    if (this.busy) {
      this.backlog.push({ event, target });
      return { state: this.state, effects: [], outcome: 'ignored', reason: 'queued' };
    }
    this.busy = true;
    let result: ReduceResult;
    try {
      result = this.step(event, target);
      while (this.backlog.length) {
        const next = this.backlog.shift()!;
        this.step(next.event, next.target);
      }
    } finally {
      this.busy = false;
    }
    return result;
  }
  private step(event: ProtocolEvent, target?: Target): ReduceResult {
    const result = reduce(this.loaded, this.state, event, this.ctx(), target);
    if (result.outcome !== 'applied') return result;
    this.state = result.state;
    for (const fx of result.effects) this.run(fx);
    if (!this.deferred) this.hooks.changed(this.state);
    return result;
  }
  private run(fx: Effect) {
    switch (fx.type) {
      case 'speak':
        return this.hooks.speak(fx);
      case 'cancelSpeech':
        return this.hooks.cancelSpeech();
      case 'cancelTimers':
        return this.hooks.cancelFollowUps();
      case 'invalidateInput':
        return this.hooks.invalidateInput();
      case 'arm':
        return this.hooks.arm(fx);
      case 'stop_activity':
        return this.hooks.stopActivity();
      case 'notify':
        return this.hooks.notify(fx.code);
    }
  }
  snapshotResult(outcome: ProtocolResult['outcome'], at: string) {
    const finished = this.state.status === 'finished';
    return buildProtocolResult(this.loaded, this.state, outcome === 'completed' && !finished ? 'partial' : outcome, at);
  }
  dispose() {
    this.hooks.cancelFollowUps();
  }
  /** Clinician switch for «Problemas de comunicación»; idempotent by requestId and a level, not a toggle. */
  knowsRequest(requestId: string) {
    return this.requests.has(requestId);
  }
  setCommunication(raw: unknown, actor: string): ProtocolPublicState {
    const body = interactionSettingsSchema.parse(raw);
    const hash = createHash('sha256')
      .update(JSON.stringify({ e: body.communicationSupportEnabled ?? null, t: body.speechToleranceEnabled ?? null }))
      .digest('hex');
    const seen = this.requests.get(body.requestId);
    if (seen) {
      if (seen.hash !== hash) throw new AppError(409, 'La petición ya se usó con otro contenido.');
      return seen.response;
    }
    const tolerant = this.state.interaction.speechTolerance?.active === true;
    if (body.speechToleranceEnabled !== undefined && body.speechToleranceEnabled !== tolerant) {
      const result = this.dispatch({ type: 'settings.speech_tolerance', active: body.speechToleranceEnabled, source: 'therapist', actor });
      if (result.outcome !== 'applied')
        throw new AppError(409, 'El ajuste no es válido en este momento.', { protocol: this.view(), reason: result.reason });
    }
    if (body.communicationSupportEnabled !== undefined && this.state.interaction.communicationSupport !== body.communicationSupportEnabled) {
      const result = this.dispatch({
        type: 'settings.communication_changed',
        enabled: body.communicationSupportEnabled,
        actor,
      });
      if (result.outcome !== 'applied')
        throw new AppError(409, 'El ajuste no es válido en este momento.', { protocol: this.view(), reason: result.reason });
    }
    const response = this.view();
    this.requests.set(body.requestId, { hash, response });
    if (this.requests.size > REQUEST_MEMORY) this.requests.delete(this.requests.keys().next().value!);
    return response;
  }
  private outcomeEvent(requestId: string, code: string): ProtocolEvent {
    const node = this.loaded.node(this.state.mainTaskId);
    const opt = findMotorOutcome(node, code);
    if (opt) {
      return {
        type: 'observation',
        eventId: requestId,
        kind: opt.kind === 'branch' ? 'observation' : opt.kind,
        code: opt.kind === 'branch' ? (opt.branchId ?? opt.code) : opt.code,
        source: 'manual_simulation',
      };
    }
    return {
      type: 'observation',
      eventId: requestId,
      kind: code === 'task_completed' || code === 'task_not_completed' ? code : 'observation',
      code,
      source: 'manual_simulation',
    };
  }
  /**
   * «Record the selected outcome and advance» as one operation: both steps are validated on candidate copies first, so
   * a failing second step leaves nothing half applied, and the result is published once.
   */
  private nextWithOutcome(body: ReturnType<typeof protocolControlSchema.parse>, hash: string): ProtocolPublicState {
    const s = this.state;
    const target = { visitId: s.visitId, taskEpoch: s.taskEpoch };
    const observation = this.outcomeEvent(body.requestId, body.code!);
    const trial = (state: ProtocolExecution, event: ProtocolEvent, t?: Target) =>
      reduce(this.loaded, structuredClone(state), event, this.ctx(), t);
    const first = trial(s, observation, target);
    if (first.outcome !== 'applied')
      throw new AppError(409, 'El resultado seleccionado no es válido en este momento.', { protocol: this.view(), reason: first.reason });
    // A branch that already changed the visit has done the advancing; an open node means the button completes it.
    const follow = first.state.visitId === s.visitId && first.state.motorStatus === 'waiting' && first.state.status !== 'finished';
    const speaks = first.effects.some((e) => e.type === 'speak');
    const nextEvent: ProtocolEvent = { type: 'therapist.next', ...(speaks ? { keepOutput: true } : {}) };
    if (follow) {
      const second = trial(first.state, nextEvent, { visitId: first.state.visitId, taskEpoch: first.state.taskEpoch });
      if (second.outcome !== 'applied')
        throw new AppError(409, 'No se puede avanzar con ese resultado; no se ha aplicado nada.', { protocol: this.view(), reason: second.reason });
    }
    this.deferred++;
    try {
      this.dispatch(observation, target);
      if (follow) this.dispatch(nextEvent, { visitId: this.state.visitId, taskEpoch: this.state.taskEpoch });
    } finally {
      this.deferred--;
    }
    this.hooks.changed(this.state);
    const response = this.view();
    this.requests.set(body.requestId, { hash, response });
    if (this.requests.size > REQUEST_MEMORY) this.requests.delete(this.requests.keys().next().value!);
    return response;
  }
  /** Therapist control with optimistic concurrency and idempotent retries. */
  control(raw: unknown): ProtocolPublicState {
    const body = protocolControlSchema.parse(raw);
    const hash = createHash('sha256').update(JSON.stringify({ ...body, requestId: '' })).digest('hex');
    const seen = this.requests.get(body.requestId);
    if (seen) {
      if (seen.hash !== hash) throw new AppError(409, 'La petición ya se usó con otro contenido.');
      return seen.response;
    }
    const s = this.state;
    if (body.expectedRevision !== s.revision || body.expectedTaskEpoch !== s.taskEpoch || body.expectedVisitId !== s.visitId)
      throw new AppError(409, 'El estado del protocolo ha cambiado.', { protocol: this.view() });
    const node = this.loaded.node(s.mainTaskId);
    const dual = this.loaded.dual(node.id);
    let event: ProtocolEvent;
    switch (body.action) {
      case 'next': {
        if (!body.code) {
          event = { type: 'therapist.next' };
          break;
        }
        return this.nextWithOutcome(body, hash);
      }
      case 'previous':
        event = { type: 'therapist.previous' };
        break;
      case 'repeat':
        event = { type: 'therapist.repeat' };
        break;
      case 'simulate-milestone':
        if (!dual || body.code !== dual.trigger) throw new AppError(409, 'Ese hito no corresponde a la tarea actual.');
        event = { type: 'observation', eventId: body.requestId, kind: 'milestone_reached', code: body.code, source: 'manual_simulation' };
        break;
      case 'simulate-outcome':
        if (!body.code) throw new AppError(400, 'Falta el resultado.');
        event = this.outcomeEvent(body.requestId, body.code);
        break;
    }
    const result = this.dispatch(event, { visitId: s.visitId, taskEpoch: s.taskEpoch });
    if (result.outcome !== 'applied')
      throw new AppError(409, 'La acción no es válida en este momento.', { protocol: this.view(), reason: result.reason });
    const response = this.view();
    this.requests.set(body.requestId, { hash, response });
    if (this.requests.size > REQUEST_MEMORY) this.requests.delete(this.requests.keys().next().value!);
    return response;
  }
}
