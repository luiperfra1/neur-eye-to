import { randomUUID } from 'node:crypto';
import {
  AppError,
  terminal,
  type CaptureState,
  type ConversationMode,
  type Evaluation,
  type Message,
  type PlaybackState,
} from '../shared/domain';
import { Store } from './database';
import { composePrompt, loadScales, promptVersion } from './prompts';
import {
  ConversationError,
  isVoiceAdapter,
  type AdapterEvent,
  type AdapterFactory,
  type ConversationAdapter,
  type VoiceConversationAdapter,
} from './conversation/adapter';
import { MockAdapter } from './conversation/mock';

type Runtime = {
  adapter: ConversationAdapter;
  evaluation: Evaluation;
  tick: number | null;
  blocked: boolean;
  subscribers: Set<(e: Evaluation) => void>;
  disconnectTimer: ReturnType<typeof setTimeout> | null;
  activeTurnId: string | null;
  seen: Map<string, true>;
  mediaCloser: ((reason: string) => void) | null;
};
const SEEN_LIMIT = 500;
type PatientTranscript = Extract<AdapterEvent, { type: 'patient-transcript' }>;
export class Sessions {
  private running = new Map<string, Runtime>();
  constructor(
    readonly store: Store,
    private factory: AdapterFactory = () => new MockAdapter(),
    private mode: ConversationMode = 'mock',
  ) {
    // An adapter cannot survive process restart. Never silently resume an assessment.
    for (const e of store.evaluations().filter((e) => !terminal(e.status))) {
      e.status = 'interrupted';
      e.assistantState = 'ended';
      e.endedAt = new Date().toISOString();
      e.revision++;
      store.transaction(() => {
        store.saveEvaluation(e);
        store.audit('system', 'session.process_recovery', e.id);
      });
    }
  }
  get(id: string): Evaluation {
    const runtime = this.running.get(id);
    const e = runtime?.evaluation ?? this.store.evaluation(id);
    return structuredClone({
      ...e,
      durationSeconds:
        e.durationSeconds +
        (runtime?.tick ? Math.max(0, Math.floor((Date.now() - runtime.tick) / 1000)) : 0),
    });
  }
  private publish(runtime: Runtime) {
    runtime.evaluation.revision++;
    this.store.saveEvaluation({
      ...runtime.evaluation,
      durationSeconds: this.get(runtime.evaluation.id).durationSeconds,
    });
    for (const fn of runtime.subscribers) fn(this.get(runtime.evaluation.id));
  }
  private captureTime(runtime: Runtime) {
    runtime.evaluation.durationSeconds = this.get(runtime.evaluation.id).durationSeconds;
    runtime.tick = null;
  }
  async start(
    patientId: string,
    scaleId: string,
    storeTranscript: boolean,
    actor: string,
    therapist: string,
  ) {
    const patient = this.store.patient(patientId);
    if (patient.archived)
      throw new AppError(409, 'Restaura al paciente antes de iniciar una evaluación.');
    const scale = loadScales().find((s) => s.id === scaleId && s.enabled);
    if (!scale || scale.mode !== 'simulation')
      throw new AppError(409, 'Este prototipo solo tiene habilitada la demostración técnica.');
    if (storeTranscript && !this.store.settings().storeTranscripts)
      throw new AppError(403, 'Activa primero la conservación en la configuración.');
    const id = randomUUID();
    const evaluation: Evaluation = {
      id,
      patientId,
      patientAlias: patient.alias,
      patientCode: patient.code,
      therapist,
      scaleId,
      scaleTitle: scale.title,
      scaleVersion: scale.version,
      status: 'active',
      assistantState: 'inactive',
      startedAt: new Date().toISOString(),
      endedAt: null,
      durationSeconds: 0,
      notes: '',
      storeTranscript,
      messages: [],
      promptVersion,
      result: null,
      revision: 1,
      conversationMode: this.mode,
      ...(this.mode === 'pipecat' ? { transportVersion: 'pcm-v1' as const } : {}),
      captureState: 'off',
      playbackState: 'idle',
    };
    let adapter: ConversationAdapter;
    try {
      adapter = this.factory();
    } catch {
      throw new AppError(503, 'No se pudo preparar el adaptador conversacional.');
    }
    this.store.insertEvaluation(evaluation, actor);
    const runtime: Runtime = {
      adapter,
      evaluation,
      tick: Date.now(),
      blocked: false,
      subscribers: new Set(),
      disconnectTimer: null,
      activeTurnId: null,
      seen: new Map(),
      mediaCloser: null,
    };
    this.running.set(id, runtime);
    runtime.disconnectTimer = setTimeout(() => {
      if (!runtime.subscribers.size && runtime.evaluation.status === 'active')
        void this.action(id, 'pause', 'system').catch(() => {});
    }, 10000);
    const initialize = () =>
      runtime.adapter
        .initialize(composePrompt(patient, scale, id), (event) => this.onEvent(id, event))
        .then(() => {
          if (isVoiceAdapter(runtime.adapter)) this.setMediaState(id, { captureState: 'ready' });
        })
        .catch(() => this.onEvent(id, { type: 'error', code: 'INITIALIZATION_FAILED' }));
    // Model loading can outlast the HTTP request: real adapters report readiness over SSE.
    if (runtime.adapter.deferInitialization) void initialize();
    else await initialize();
    return this.get(id);
  }
  /** Narrow accessor for the media gateway; never exposes the runtime map. */
  voiceAdapter(id: string): VoiceConversationAdapter {
    const runtime = this.running.get(id);
    if (!runtime) {
      this.store.evaluation(id);
      throw new AppError(409, 'La sesión ya está cerrada.');
    }
    const e = runtime.evaluation;
    if (!isVoiceAdapter(runtime.adapter))
      throw new AppError(409, 'Esta evaluación no admite voz real.');
    if (runtime.blocked || e.status !== 'active' || e.assistantState === 'inactive')
      throw new AppError(409, 'La voz no está disponible en este momento.');
    return runtime.adapter;
  }
  bindMedia(id: string, closer: (reason: string) => void): () => void {
    const runtime = this.runtime(id);
    runtime.mediaCloser = closer;
    return () => {
      if (runtime.mediaCloser === closer) runtime.mediaCloser = null;
    };
  }
  /** Explicit «disable»: closes the media channel but keeps the evaluation running. */
  detachMedia(id: string) {
    const runtime = this.running.get(id);
    if (!runtime) return;
    const closer = runtime.mediaCloser;
    runtime.mediaCloser = null;
    closer?.('disabled');
    this.setMediaState(id, { captureState: 'ready', playbackState: 'idle' });
  }
  hasMedia(id: string) {
    return Boolean(this.running.get(id)?.mediaCloser);
  }
  setMediaState(id: string, patch: { captureState?: CaptureState; playbackState?: PlaybackState }) {
    const runtime = this.running.get(id);
    if (!runtime || terminal(runtime.evaluation.status)) return;
    const e = runtime.evaluation;
    if (
      (patch.captureState ?? e.captureState) === e.captureState &&
      (patch.playbackState ?? e.playbackState) === e.playbackState
    )
      return;
    Object.assign(e, patch);
    this.publish(runtime);
  }
  private closeMedia(runtime: Runtime, reason: string, capture: CaptureState = 'off') {
    const closer = runtime.mediaCloser;
    runtime.mediaCloser = null;
    runtime.evaluation.captureState = capture;
    runtime.evaluation.playbackState = 'idle';
    try {
      closer?.(reason);
    } catch {
      // Closing an already broken socket must not block the control flow.
    }
  }
  private firstSeen(runtime: Runtime, key: string) {
    if (runtime.seen.has(key)) return false;
    runtime.seen.set(key, true);
    if (runtime.seen.size > SEEN_LIMIT) runtime.seen.delete(runtime.seen.keys().next().value!);
    return true;
  }
  private stale(runtime: Runtime, generation?: number) {
    return (
      generation !== undefined &&
      isVoiceAdapter(runtime.adapter) &&
      generation !== runtime.adapter.generation
    );
  }
  /** Final STT transcript from the provider: stored once and never sent back to the model by Node. */
  acceptPatientTranscript(id: string, event: PatientTranscript) {
    this.onEvent(id, event);
  }
  private onEvent(id: string, event: AdapterEvent): void {
    const runtime = this.running.get(id);
    if (
      !runtime ||
      runtime.blocked ||
      terminal(runtime.evaluation.status) ||
      runtime.evaluation.status === 'paused'
    )
      return;
    if (event.type === 'error') {
      this.closeMedia(runtime, 'error', 'error');
      this.captureTime(runtime);
      runtime.evaluation.status = 'error';
      runtime.evaluation.assistantState = 'error';
      void runtime.adapter.pause().catch(() => runtime.adapter.stop().catch(() => {}));
      this.store.audit('system', 'adapter.error', id); // No untrusted provider error text in logs.
    } else if (runtime.evaluation.status !== 'active') return;
    else if (event.type === 'state') runtime.evaluation.assistantState = event.state;
    else if (event.type === 'message' || event.type === 'patient-transcript') {
      if (this.stale(runtime, event.generation)) return;
      // A response to a superseded or cancelled turn must never surface later.
      if (event.type === 'message' && event.turnId && event.turnId !== runtime.activeTurnId) return;
      if (
        event.eventId &&
        !this.firstSeen(runtime, `${event.generation ?? 0}:${event.type}:${event.eventId}`)
      )
        return;
      if (runtime.evaluation.messages.length >= 200)
        return this.onEvent(id, { type: 'error', code: 'MESSAGE_LIMIT' });
      if (typeof event.text !== 'string' || event.text.length > 8000)
        return this.onEvent(id, { type: 'error', code: 'INVALID_RESPONSE' });
      if (event.type === 'patient-transcript' && !event.text.trim()) return;
      const patient = event.type === 'patient-transcript';
      runtime.evaluation.messages.push({
        id: randomUUID(),
        role: patient ? 'patient' : 'assistant',
        text: event.text,
        at: new Date().toISOString(),
        ...(event.turnId ? { turnId: event.turnId } : {}),
      });
      if (patient) {
        runtime.activeTurnId = event.turnId;
        runtime.evaluation.assistantState = 'processing';
        this.store.audit('system', 'session.voice_message', id);
      }
    }
    this.publish(runtime);
  }
  async send(id: string, text: string, actor: string) {
    const runtime = this.runtime(id);
    if (
      runtime.blocked ||
      runtime.evaluation.status !== 'active' ||
      runtime.evaluation.assistantState !== 'listening'
    )
      throw new AppError(409, 'El asistente no está disponible para recibir mensajes.');
    if (runtime.evaluation.messages.length >= 199)
      throw new AppError(
        409,
        'Se ha alcanzado el límite de la demostración. Finaliza esta sesión antes de continuar.',
      );
    const turnId = randomUUID();
    const message: Message = {
      id: randomUUID(),
      role: 'patient',
      text,
      at: new Date().toISOString(),
      turnId,
    };
    runtime.activeTurnId = turnId;
    runtime.evaluation.messages.push(message);
    runtime.evaluation.assistantState = 'processing';
    this.store.audit(actor, 'session.message', id);
    this.publish(runtime);
    void runtime.adapter
      .send(text, turnId)
      .catch(() => this.onEvent(id, { type: 'error', code: 'SEND_FAILED' }));
    return this.get(id);
  }
  private runtime(id: string) {
    const runtime = this.running.get(id);
    if (!runtime) {
      this.store.evaluation(id);
      throw new AppError(409, 'La sesión ya está cerrada.');
    }
    return runtime;
  }
  async action(
    id: string,
    action:
      'pause' | 'resume' | 'reconnect' | 'complete' | 'cancel' | 'interrupt' | 'simulate-error',
    actor: string,
  ) {
    const runtime = this.runtime(id);
    if (runtime.blocked) throw new AppError(409, 'Hay una operación de control en curso.');
    const e = runtime.evaluation;
    if (action === 'simulate-error') {
      if (e.status !== 'active' || !runtime.adapter.simulateFailure)
        throw new AppError(409, 'Simulación no disponible.');
      await runtime.adapter.simulateFailure();
      return this.get(id);
    }
    if (action === 'pause' && e.status !== 'active')
      throw new AppError(409, 'Solo se puede pausar una sesión activa.');
    if (action === 'resume' && e.status !== 'paused')
      throw new AppError(409, 'La sesión no está pausada.');
    if (action === 'reconnect' && !['error', 'paused'].includes(e.status))
      throw new AppError(409, 'No se necesita reconexión.');
    runtime.blocked = true;
    try {
      if (action === 'pause') {
        this.closeMedia(runtime, 'paused');
        runtime.activeTurnId = null;
        this.captureTime(runtime);
        e.status = 'paused';
        e.assistantState = 'paused';
        await runtime.adapter.pause();
      } else if (action === 'resume' || action === 'reconnect') {
        await (action === 'reconnect' ? runtime.adapter.reconnect() : runtime.adapter.resume());
        e.status = 'active';
        e.assistantState = 'listening';
        if (isVoiceAdapter(runtime.adapter)) e.captureState = 'ready'; // The microphone is never reopened automatically.
        runtime.tick = Date.now();
      } else {
        this.captureTime(runtime);
        this.closeMedia(runtime, 'stopped');
        runtime.activeTurnId = null;
        // Make terminal before stop so late callbacks cannot affect the session.
        e.status =
          action === 'complete' ? 'completed' : action === 'cancel' ? 'cancelled' : 'interrupted';
        e.assistantState = 'ended';
        e.endedAt = new Date().toISOString();
        await runtime.adapter.stop();
        if (!e.storeTranscript) e.messages = [];
      }
    } catch (error) {
      // Stop failure must not be reported as a successful close.
      this.closeMedia(runtime, 'error', 'error');
      if (error instanceof ConversationError && error.code === 'CONTINUITY_LOST')
        this.store.audit('system', 'adapter.continuity_lost', id);
      e.status = 'error';
      e.endedAt = null;
      e.assistantState = 'error';
      this.captureTime(runtime);
      this.store.audit('system', 'adapter.control_error', id);
    } finally {
      runtime.blocked = false;
      this.store.audit(actor, `session.${action}`, id);
      this.publish(runtime);
    }
    if (terminal(e.status)) {
      if (runtime.disconnectTimer) clearTimeout(runtime.disconnectTimer);
      this.running.delete(id);
    }
    return this.get(id);
  }
  subscribe(id: string, fn: (evaluation: Evaluation) => void) {
    const runtime = this.running.get(id);
    fn(this.get(id));
    if (!runtime) return () => {};
    if (runtime.disconnectTimer) clearTimeout(runtime.disconnectTimer);
    runtime.subscribers.add(fn);
    return () => {
      runtime.subscribers.delete(fn);
      if (!runtime.subscribers.size && !terminal(runtime.evaluation.status)) {
        runtime.disconnectTimer = setTimeout(() => {
          if (runtime.evaluation.status === 'active')
            void this.action(id, 'pause', 'system')
              .then(() => {
                runtime.evaluation.assistantState = 'disconnected';
                this.publish(runtime);
                this.store.audit('system', 'session.connection_lost', id);
              })
              .catch(() => {});
        }, 1500);
      }
    };
  }
  async shutdown() {
    for (const id of [...this.running.keys()]) await this.action(id, 'interrupt', 'system');
  }
}
