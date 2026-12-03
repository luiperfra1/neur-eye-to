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
  hasProtocolVoice,
  type ProtocolVoice,
  type AdapterEvent,
  type AdapterFactory,
  type ConversationAdapter,
  type VoiceConversationAdapter,
} from './conversation/adapter';
import { MockAdapter } from './conversation/mock';
import { ProtocolController } from './protocol/controller';
import { systemClock, type Clock } from './protocol/clock';
import { loadDefinition } from './protocol/definition';
import { interactionSettingsSchema, type Effect, type InteractionProfile, type ProtocolPublicState } from '../shared/protocol';
import { readInteractionProfile } from './protocol/interaction-config';
import { historicalState } from './protocol/public';
import { classifyAnswer, otherWordAnswer, type Proposal } from './protocol/classifier';

type Runtime = {
  adapter: ConversationAdapter;
  evaluation: Evaluation;
  tick: number | null;
  blocked: boolean;
  /** In-flight control operation; closing waits for it instead of failing with 409. */
  control: Promise<unknown> | null;
  /** Evaluation revision when the communication setting last changed. */
  settingsRevision: number;
  subscribers: Set<(e: Evaluation) => void>;
  disconnectTimer: ReturnType<typeof setTimeout> | null;
  activeTurnId: string | null;
  seen: Map<string, true>;
  mediaCloser: ((reason: string) => void) | null;
  /** Voice replies whose text is final but whose audio the browser has not confirmed as played. */
  audioPending: Set<string>;
  streamTimer: ReturnType<typeof setTimeout> | null;
  protocol: ProtocolController | null;
  /** Bumped whenever pending interpretations of patient input must be discarded. */
  inputNonce: number;
  /** Bumped whenever the person takes the floor: an auxiliary reply prepared before is never spoken over them. */
  assistNonce: number;
  /** Step that was active when the patient started speaking; trusted, set by the media channel. */
  /** One stamp per speech start, oldest first: a delayed transcript is judged against its own step. */
  speechStamps: Stamp[];
  /** Clock time (ms) of the last boundary the next question is paced from: turn end or last drain. */
  paceAnchor: number;
  /** The utterance waiting out its pause, and how to cut that wait. */
  gap: { utteranceId: string; promptId: string; abort: () => void } | null;
  /** Prompt whose presentation was cancelled by the patient speaking first: its next input is not an answer. */
  unpresented: string | null;
  /** The previous utterance was a Word reply: it already links to the next question. */
  lastWasReply: boolean;
  settingsRequests: Map<string, { hash: string; enabled: boolean }>;
  /** Supportive phrases during long waits: own identity, never an answer window or a repetition. */
  encourage: { timer: { cancel(): void } | null; key: string; count: number; total: number; sig: string; speaking: string | null };
};
const ENCOURAGEMENT = [
  'Tómese el tiempo que necesite. Estoy aquí con usted.',
  'Puede continuar a su ritmo.',
  'Vamos poco a poco.',
  'Seguimos con calma.',
];
// Auxiliary phrases never consume the room a complete walkthrough needs inside the message limit.
const ENCOURAGEMENT_MESSAGE_CEILING = 150;
type Stamp = { visitId: string; taskEpoch: number; focus: string; interactionEpoch: number; communicationRevision: number };
// Real deltas are coalesced for the SSE snapshot only; nothing is revealed on a timer.
const STREAM_PUBLISH_MS = 40;
const MAX_MESSAGE_CHARS = 8000;
const SEEN_LIMIT = 500;
type PatientTranscript = Extract<AdapterEvent, { type: 'patient-transcript' }>;
export class Sessions {
  private running = new Map<string, Runtime>();
  constructor(
    readonly store: Store,
    private factory: AdapterFactory = () => new MockAdapter(),
    private mode: ConversationMode = 'mock',
    private clock: Clock = systemClock,
    private profile: InteractionProfile = readInteractionProfile(),
  ) {
    // An adapter cannot survive process restart. Never silently resume an assessment.
    for (const e of store.evaluations().filter((e) => !terminal(e.status))) {
      e.status = 'interrupted';
      for (const m of e.messages) if (m.status === 'streaming') m.status = 'interrupted';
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
  private publish(runtime: Runtime, persist = true) {
    if (runtime.streamTimer) clearTimeout(runtime.streamTimer);
    runtime.streamTimer = null;
    runtime.evaluation.revision++;
    if (persist)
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
    if (!scale || scale.mode === 'clinical')
      throw new AppError(409, 'Este prototipo solo tiene habilitada la demostración técnica.');
    let loadedProtocol: ReturnType<typeof loadDefinition> | null = null;
    if (scale.mode === 'protocol') {
      try {
        loadedProtocol = scale.protocol ? loadDefinition(scale.protocol) : null;
      } catch {
        loadedProtocol = null;
      }
      if (!loadedProtocol) throw new AppError(409, 'La definición del protocolo no es válida.');
    }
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
      control: null,
      settingsRevision: 0,
      encourage: { timer: null, key: '', count: 0, total: 0, sig: '', speaking: null },
      subscribers: new Set(),
      disconnectTimer: null,
      activeTurnId: null,
      seen: new Map(),
      mediaCloser: null,
      audioPending: new Set(),
      streamTimer: null,
      protocol: null,
      inputNonce: 0,
      assistNonce: 0,
      speechStamps: [],
      paceAnchor: 0,
      gap: null,
      unpresented: null,
      lastWasReply: false,
      settingsRequests: new Map(),
    };
    if (loadedProtocol) {
      const reference = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid' }).format(this.clock.now());
      runtime.protocol = new ProtocolController(loadedProtocol, this.clock, this.protocolHooks(runtime), {
        id,
        referenceDate: reference,
        profile: this.profile,
      });
      evaluation.protocolExecution = runtime.protocol.state;
    }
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
          // Voice sessions start the walkthrough when the media channel is ready; text/mock starts now.
          else runtime.protocol?.dispatch({ type: 'start' });
        })
        .catch(() => this.onEvent(id, { type: 'error', code: 'INITIALIZATION_FAILED' }));
    // Model loading can outlast the HTTP request: real adapters report readiness over SSE.
    if (runtime.adapter.deferInitialization) void initialize();
    else await initialize();
    return this.get(id);
  }
  /** Brief link before the next question. Sensitive questions use a neutral catalog sentence and no model. */
  private narrate(runtime: Runtime, adapter: ProtocolVoice, fx: Extract<Effect, { type: 'speak' }>): Promise<string | null> {
    const controller = runtime.protocol!;
    const fallback = 'Entiendo.';
    if (fx.promptId.startsWith('F2.') || fx.bridge!.fromNodeId.startsWith('F2.')) return Promise.resolve('Gracias por contármelo.');
    if (!adapter.bridgeProtocolTransition) return Promise.resolve(null);
    const budget = controller.state.interaction.profile.bridgeTimeoutMs;
    return new Promise((resolve) => {
      const timer = this.clock.after(budget, () => resolve(fallback));
      adapter
        .bridgeProtocolTransition!({ executionId: controller.state.id, nextQuestion: fx.text })
        .then((t) => resolve(t ?? fallback))
        .catch(() => resolve(fallback))
        .finally(() => timer.cancel());
    });
  }
  /** Releases every timer of every live runtime (shutdown and test fixtures). */
  dispose() {
    for (const runtime of this.running.values()) {
      runtime.protocol?.dispose();
      runtime.encourage.timer?.cancel();
      runtime.gap?.abort();
      if (runtime.disconnectTimer) clearTimeout(runtime.disconnectTimer);
      if (runtime.streamTimer) clearTimeout(runtime.streamTimer);
    }
    this.running.clear();
  }
  private mayEncourage(runtime: Runtime): boolean {
    const c = runtime.protocol;
    const e = runtime.evaluation;
    if (!c || e.status !== 'active' || runtime.blocked || !runtime.mediaCloser) return false;
    if (e.assistantState === 'error' || e.assistantState === 'disconnected' || e.playbackState === 'playing') return false;
    const s = c.state;
    if (!['waiting_answer', 'waiting_observation', 'waiting_motor_and_dialogue'].includes(s.status)) return false;
    if (s.attention && !['waiting_response', 'prolonged_wait'].includes(s.attention)) return false;
    if (s.pendingUtterances.length || s.window?.held || runtime.speechStamps.length) return false;
    return !runtime.gap && !runtime.audioPending.size && !runtime.encourage.speaking;
  }
  /** Keeps at most one pending supportive phrase, scheduled from the last pertinent activity. */
  private rearmEncouragement(runtime: Runtime, afterSpoken = false) {
    const enc = runtime.encourage;
    const c = runtime.protocol;
    const p = c?.state.interaction.profile;
    if (!c || !p?.encouragementEnabled) return;
    const key = `${c.state.visitId}:${c.focusNodeId()}`;
    if (key !== enc.key) {
      enc.key = key;
      enc.count = 0;
    }
    const sig = `${key}|${c.state.status}|${c.state.window?.utteranceId}|${c.state.window?.held}|${c.state.pendingUtterances.length}|${runtime.speechStamps.length}|${runtime.evaluation.status}`;
    if (!afterSpoken && enc.timer && enc.sig === sig) return;
    enc.timer?.cancel();
    enc.timer = null;
    enc.sig = sig;
    if (!this.mayEncourage(runtime) || enc.count >= (p.encouragementMaxPerPrompt ?? 0)) return;
    const ms = enc.count === 0 ? p.encouragementDelayMs ?? 35_000 : p.encouragementCooldownMs ?? 60_000;
    enc.timer = this.clock.after(ms, () => {
      enc.timer = null;
      void this.encourageNow(runtime, key);
    });
  }
  /** «Ya está» on a step only the clinician or vision can complete: it is acknowledged, never left unanswered. */
  private claimedWithoutConfirmation(
    runtime: Runtime,
    controller: NonNullable<Runtime['protocol']>,
    target: { visitId: string; taskEpoch: number; interactionEpoch: number; communicationRevision: number },
  ) {
    const out = controller.dispatch({ type: 'patient.completion_claimed' }, target);
    void this.speakSupport(runtime, 'De acuerdo, gracias. Un momento, por favor, mientras lo comprobamos.');
    return out;
  }
  private async encourageNow(runtime: Runtime, key: string) {
    const c = runtime.protocol;
    const adapter = runtime.adapter;
    // Anything that changed while waiting cancels the phrase: it is never held back and released later.
    if (!c || runtime.encourage.key !== key || !this.mayEncourage(runtime)) return;
    if (!isVoiceAdapter(adapter) || !hasProtocolVoice(adapter)) return;
    const enc = runtime.encourage;
    const text = ENCOURAGEMENT[enc.total++ % ENCOURAGEMENT.length]!;
    enc.count++;
    await this.speakSupport(runtime, text, true);
  }
  /** Speaks a phrase outside the walkthrough: it changes no evaluation state and yields to any real utterance. */
  private async speakSupport(runtime: Runtime, text: string, capped = false) {
    const c = runtime.protocol;
    const adapter = runtime.adapter;
    if (!c) return;
    const voiced = isVoiceAdapter(adapter) && hasProtocolVoice(adapter);
    const enc = runtime.encourage;
    const utteranceId = randomUUID();
    if (!capped || runtime.evaluation.messages.length < ENCOURAGEMENT_MESSAGE_CEILING)
      runtime.evaluation.messages.push({
        id: randomUUID(),
        role: 'assistant',
        text,
        at: this.clock.now().toISOString(),
        turnId: utteranceId,
        status: 'complete',
      });
    this.publish(runtime);
    if (!voiced) return;
    enc.speaking = utteranceId;
    runtime.audioPending.add(utteranceId);
    try {
      await adapter.speakProtocolUtterance({
        executionId: c.state.id,
        visitId: c.state.visitId,
        taskEpoch: c.state.taskEpoch,
        utteranceId,
        promptId: c.focusNodeId(),
        text,
      });
    } catch {
      enc.speaking = null;
      runtime.audioPending.delete(utteranceId);
    }
  }
  /** The person is never ignored: what the protocol cannot route gets a conversational reply, or the instruction again. */
  private answerPatient(
    runtime: Runtime,
    controller: NonNullable<Runtime['protocol']>,
    instruction: string,
    text: string,
    ref: { visitId: string; taskEpoch: number; interactionEpoch: number; communicationRevision: number },
  ) {
    const adapter = runtime.adapter;
    if (runtime.evaluation.status !== 'active') return;
    const focusId = controller.focusNodeId();
    const nonce = runtime.inputNonce;
    const assistNonce = runtime.assistNonce;
    const fresh = () =>
      runtime.protocol === controller &&
      runtime.inputNonce === nonce &&
      runtime.assistNonce === assistNonce &&
      !terminal(runtime.evaluation.status) &&
      controller.state.status !== 'paused' &&
      controller.state.visitId === ref.visitId &&
      controller.state.taskEpoch === ref.taskEpoch &&
      controller.state.interaction.interactionEpoch === ref.interactionEpoch &&
      controller.focusNodeId() === focusId;
    const repeat = () => {
      if (fresh()) controller.dispatch({ type: 'assistant.recovery', promptId: focusId }, { ...ref });
    };
    // With communication support nothing may ask the person to speak or confirm: only a neutral, informative phrase.
    if (controller.state.interaction.communicationSupport)
      return void this.speakSupport(runtime, 'Seguimos con esta tarea, con calma. La terapeuta está atenta por si necesita ayuda.');
    if (!isVoiceAdapter(adapter) || !hasProtocolVoice(adapter) || !adapter.assistProtocolTurn) return repeat();
    adapter
      .assistProtocolTurn({
        executionId: controller.state.id,
        visitId: ref.visitId,
        taskEpoch: ref.taskEpoch,
        instruction,
        text,
      })
      .then((reply) => {
        if (!fresh()) return;
        if (!reply) return repeat();
        void this.speakSupport(runtime, reply);
      })
      .catch(repeat);
  }
  private protocolHooks(runtime: Runtime) {
    const id = () => runtime.evaluation.id;
    // Output operations are chained: a new utterance never starts before the previous cut is confirmed.
    let output: Promise<boolean> = Promise.resolve(true);
    const failed = (utteranceId: string) =>
      runtime.protocol?.dispatch({ type: 'presentation.failed', utteranceId });
    return {
      speak: (fx: Extract<Effect, { type: 'speak' }>) => {
        // Questions and instructions outrank a supportive phrase that may still be playing.
        if (runtime.encourage.speaking) {
          runtime.encourage.speaking = null;
          this.cutPlayback(runtime);
          const a = runtime.adapter;
          if (isVoiceAdapter(a) && hasProtocolVoice(a) && runtime.mediaCloser)
            output = output.then(() => a.interruptOutput().then(() => true, () => false));
        }
        if (runtime.evaluation.messages.length < 200)
          runtime.evaluation.messages.push({
            id: randomUUID(),
            role: 'assistant',
            text: fx.text,
            at: this.clock.now().toISOString(),
            turnId: fx.utteranceId,
            status: 'complete',
          });
        const adapter = runtime.adapter;
        // Without a voice channel the text is the whole delivery; voice adapters confirm it after playback.
        if (!isVoiceAdapter(adapter) || !hasProtocolVoice(adapter))
          return void queueMicrotask(() => {
            runtime.paceAnchor = this.clock.now().getTime();
            runtime.protocol?.dispatch({ type: 'presentation.delivered', utteranceId: fx.utteranceId });
          });
        if (!runtime.mediaCloser) return void queueMicrotask(() => failed(fx.utteranceId));
        runtime.audioPending.add(fx.utteranceId);
        const state = runtime.protocol!.state;
        // The narrator works while the pause elapses; its answer only counts inside the profile's budget.
        const bridge = fx.bridge && !runtime.lastWasReply ? this.narrate(runtime, adapter, fx) : null;
        output = output.then(async (ok) => {
          // An instruction queued before a cut, a pause or a step change must never be spoken afterwards.
          const live = runtime.protocol?.state;
          if (!live || !live.pendingUtterances.includes(fx.utteranceId) || !runtime.mediaCloser) {
            runtime.audioPending.delete(fx.utteranceId);
            return ok;
          }
          if (!ok) {
            failed(fx.utteranceId);
            return true;
          }
          // A real, cancellable pause between the patient's turn / the previous drain and the next question.
          const wait = fx.pauseMs > 0 ? runtime.paceAnchor + fx.pauseMs - this.clock.now().getTime() : 0;
          if (wait > 0) {
            await new Promise<void>((resolve) => {
              const timer = this.clock.after(wait, () => {
                runtime.gap = null;
                resolve();
              });
              runtime.gap = {
                utteranceId: fx.utteranceId,
                promptId: fx.promptId,
                abort: () => {
                  timer.cancel();
                  runtime.gap = null;
                  resolve();
                },
              };
            });
            const again = runtime.protocol?.state;
            if (!again || !again.pendingUtterances.includes(fx.utteranceId) || !runtime.mediaCloser) {
              runtime.audioPending.delete(fx.utteranceId);
              return true;
            }
          }
          const link = bridge ? await bridge : null;
          if (bridge) {
            const after = runtime.protocol?.state;
            if (!after || !after.pendingUtterances.includes(fx.utteranceId) || !runtime.mediaCloser) {
              runtime.audioPending.delete(fx.utteranceId);
              return true;
            }
          }
          runtime.lastWasReply = fx.role === 'reply';
          // The chat shows what is actually spoken, link included.
          if (link) {
            const shown = runtime.evaluation.messages.find((m) => m.turnId === fx.utteranceId);
            if (shown) shown.text = `${link} ${fx.text}`;
          }
          try {
            await adapter.speakProtocolUtterance({
              executionId: state.id,
              visitId: live.visitId,
              taskEpoch: live.taskEpoch,
              utteranceId: fx.utteranceId,
              promptId: fx.promptId,
              text: link ? `${link} ${fx.text}` : fx.text,
            });
            return true;
          } catch {
            runtime.audioPending.delete(fx.utteranceId);
            failed(fx.utteranceId);
            return true;
          }
        });
      },
      invalidateInput: () => {
        // Stamps are kept: each stale one is rejected by its own epoch when its transcript arrives.
        runtime.inputNonce++;
        runtime.unpresented = null;
      },
      cancelSpeech: () => {
        runtime.gap?.abort();
        this.cutPlayback(runtime);
        const adapter = runtime.adapter;
        if (!isVoiceAdapter(adapter) || !hasProtocolVoice(adapter) || !runtime.mediaCloser) return;
        output = output.then(() =>
          adapter.interruptOutput().then(
            () => true,
            () => {
              this.store.audit('system', 'protocol.cancel_unconfirmed', id());
              return false;
            },
          ),
        );
      },
      notify: (code: string) => this.store.audit('system', `protocol.${code}`, id()),
      stopActivity: () => this.store.audit('system', 'protocol.stop_activity', id()),
      changed: (execution: Evaluation['protocolExecution']) => {
        runtime.evaluation.protocolExecution = execution;
        if (!terminal(runtime.evaluation.status)) this.publish(runtime);
        this.rearmEncouragement(runtime);
      },
    };
  }
  /** Routes what the patient said into the engine. The text itself never leaves this method as a command. */
  private routePatientText(runtime: Runtime, transcriptId: string, text: string, stamp?: Stamp) {
    const controller = runtime.protocol;
    if (!controller || controller.state.status === 'finished') return;
    runtime.paceAnchor = this.clock.now().getTime(); // the pause before the next question counts from the turn's end
    const inter = controller.state.interaction;
    const ref = {
      visitId: controller.state.visitId,
      taskEpoch: controller.state.taskEpoch,
      interactionEpoch: inter.interactionEpoch,
      communicationRevision: inter.communicationRevision,
    };
    const focusId = controller.focusNodeId();
    // A late transcript belongs to the step that was active when the person began to speak.
    if (
      stamp &&
      (stamp.visitId !== ref.visitId ||
        stamp.taskEpoch !== ref.taskEpoch ||
        stamp.focus !== focusId ||
        stamp.interactionEpoch !== ref.interactionEpoch ||
        stamp.communicationRevision !== ref.communicationRevision)
    )
      return void this.store.audit('system', 'protocol.stale_input', runtime.evaluation.id);
    const focus = controller.loaded.node(focusId);
    const main = controller.loaded.node(controller.state.mainTaskId);
    const confirmable =
      main.type === 'motor' && controller.state.motorStatus === 'waiting' && main.completionPolicy?.allowPatientConfirmation
        ? main
        : undefined;
    // The patient spoke before this question was ever presented: that input answers nothing that was asked.
    if (runtime.unpresented === focusId) {
      runtime.unpresented = null;
      this.store.audit('system', 'protocol.input_before_presentation', runtime.evaluation.id);
      const early = classifyAnswer(focus, text, confirmable);
      if (early.intent === 'withdrawal') return void controller.dispatch({ type: 'patient.withdrawal' }, { ...ref });
      return void controller.dispatch({ type: 'patient.unclear' }, { ...ref });
    }
    const apply = (p: Proposal | { intent: 'unclear'; technical: true }) => {
      const target = { ...ref };
      switch (p.intent) {
        case 'answer':
          return controller.dispatch(
            {
              type: 'patient.answer',
              promptId: focusId,
              answerCode: p.answerCode,
              ...(p.numericValue !== undefined ? { numericValue: p.numericValue } : {}),
              ...(p.facts ? { facts: p.facts } : {}),
            },
            target,
          );
        case 'repeat_requested':
          return controller.dispatch({ type: 'patient.repeat_requested', promptId: focusId }, target);
        case 'completion_claimed':
          // A declaration ends the wait for the action where the definition allows it; it is never an observation.
          return confirmable
            ? controller.dispatch({ type: 'patient.task_confirmed', inputTurnId: transcriptId }, target)
            : this.claimedWithoutConfirmation(runtime, controller, target);
        case 'time_requested':
          controller.dispatch({ type: 'patient.time_requested' }, target);
          void this.speakSupport(runtime, 'Claro, tómese el tiempo que necesite.');
          return;
        case 'control_attempt':
          void this.speakSupport(runtime, 'Seguimos con esta tarea; la terapeuta puede ayudarnos si hace falta.');
          return controller.dispatch({ type: 'patient.control_attempt' }, target);
        case 'withdrawal':
          return controller.dispatch({ type: 'patient.withdrawal' }, target);
        default: {
          const out = controller.dispatch(
            { type: 'patient.unclear', ...('technical' in p ? { technical: true } : {}) },
            target,
          );
          this.answerPatient(runtime, controller, focus.utterance, text, target);
          return out;
        }
      }
    };
    const first = classifyAnswer(focus, text, confirmable);
    const adapter = runtime.adapter;
    // The model only proposes, and only among the verbal alternatives of this node.
    const allowed = Object.fromEntries(
      focus.branches
        .filter((b) => ['answer', 'clarify'].includes(b.trigger) && b.evidence !== 'vision' && !b.placeholder)
        .map((b) => [b.id, b.description]),
    );
    if (first.intent !== 'unclear' || !hasProtocolVoice(adapter) || !Object.keys(allowed).length) return void apply(first);
    const nonce = runtime.inputNonce;
    const fresh = () =>
      runtime.protocol === controller &&
      runtime.inputNonce === nonce &&
      controller.state.status !== 'paused' &&
      controller.state.visitId === ref.visitId &&
      controller.state.taskEpoch === ref.taskEpoch &&
      controller.state.interaction.interactionEpoch === ref.interactionEpoch &&
      controller.state.interaction.communicationRevision === ref.communicationRevision &&
      controller.focusNodeId() === focusId;
    // The model may use what is expected to judge a sound-alike, since the transcription can be wrong.
    const words = focus.branches.flatMap((b) => (b.match?.startsWith('word:') ? [b.match.slice(5)] : []));
    const expected =
      focus.type === 'pain'
        ? 'un número entero entre 0 y 5'
        : words.length
          ? `la palabra «${words.join('» o «')}», u otra palabra distinta`
          : undefined;
    // Interpreting is not silence: the answer window stays closed while the model works.
    controller.dispatch({ type: 'patient.input_received', promptId: focusId }, { ...ref });
    void adapter
      .classifyProtocolAnswer({
        executionId: controller.state.id,
        visitId: ref.visitId,
        taskEpoch: ref.taskEpoch,
        transcriptId,
        taskId: focusId,
        question: focus.utterance,
        allowedAnswers: allowed,
        facts: {
          fechaReferencia: controller.state.referenceDate,
          ...(expected ? { respuestaEsperada: expected } : {}),
        },
        text,
      })
      .then((out) => {
        if (!fresh()) return;
        if (out.taskId !== focusId || out.visitId !== ref.visitId || out.taskEpoch !== ref.taskEpoch)
          return void apply({ intent: 'unclear', technical: true });
        // The model never completes a physical step: an ambiguous «ya está» is left to the clinician.
        if (out.needsReview || out.intent === 'unclear' || out.intent === 'completion_claimed')
          return void apply(otherWordAnswer(focus, text) ?? { intent: 'unclear' });
        if (out.intent === 'answer')
          return void apply(
            out.answerCode && out.answerCode in allowed
              ? { intent: 'answer', answerCode: out.answerCode, ...(out.numericValue !== null ? { numericValue: out.numericValue } : {}) }
              : { intent: 'unclear' },
          );
        apply({ intent: out.intent } as Proposal);
      })
      .catch(() => {
        // A provider failure is never evidence about the patient.
        if (fresh()) apply({ intent: 'unclear', technical: true });
      });
  }
  /** Therapist control of the walkthrough; Node stays the only authority on navigation. */
  protocolControl(id: string, body: unknown): ProtocolPublicState {
    const runtime = this.runtime(id);
    if (!runtime.protocol) throw new AppError(409, 'Esta sesión no usa un protocolo guiado.');
    if (runtime.evaluation.status !== 'active') throw new AppError(409, 'La sesión no está activa.');
    runtime.inputNonce++;
    return runtime.protocol.control(body);
  }
  protocolSettings(id: string, body: unknown, actor: string): ProtocolPublicState {
    const runtime = this.runtime(id);
    if (!runtime.protocol) throw new AppError(409, 'Esta sesión no usa un protocolo guiado.');
    if (terminal(runtime.evaluation.status)) throw new AppError(409, 'La sesión está cerrada.');
    const parsed = interactionSettingsSchema.parse(body);
    // An identical retry is answered from memory before the revision is compared.
    if (!runtime.protocol.knowsRequest(parsed.requestId)) {
      const current = runtime.evaluation.revision;
      if (parsed.expectedRevision > current || parsed.expectedRevision < runtime.settingsRevision)
        throw new AppError(409, 'La evaluación ha cambiado; revisa el estado actual.', {
          protocol: runtime.protocol.view(),
        });
    }
    const before = runtime.protocol.view();
    const view = runtime.protocol.setCommunication(parsed, actor);
    if (view.execution.interaction.communicationSupport !== before.execution.interaction.communicationSupport)
      runtime.settingsRevision = runtime.evaluation.revision;
    return view;
  }
  protocolState(id: string): ProtocolPublicState | null {
    const live = this.running.get(id)?.protocol;
    if (live) return live.view();
    // No runtime (closed or restarted): show the persisted checkpoint without recreating anything.
    const execution = this.store.evaluation(id).protocolExecution;
    if (!execution) return null;
    let loaded = null;
    try {
      loaded = loadDefinition(execution.protocolId);
      if (loaded.hash !== execution.definitionHash) loaded = null;
    } catch {
      loaded = null;
    }
    return historicalState(loaded, execution);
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
  async detachMedia(id: string) {
    const runtime = this.running.get(id);
    if (!runtime) return;
    const closer = runtime.mediaCloser;
    runtime.mediaCloser = null;
    closer?.('disabled');
    const cut = this.cutPlayback(runtime);
    runtime.inputNonce++;
    runtime.speechStamps = [];
    runtime.protocol?.dispatch({ type: 'session.suspended', reason: 'media' });
    this.setMediaState(id, { captureState: 'ready', playbackState: 'idle' });
    if (cut) this.publish(runtime);
    if (!isVoiceAdapter(runtime.adapter)) return;
    try {
      await runtime.adapter.detachMedia();
    } catch {
      throw new AppError(502, 'No se pudo confirmar el cierre de la voz. Inténtalo de nuevo.');
    }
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
    this.rearmEncouragement(runtime);
    // The greeting goes out once, when the media channel is really up; a later reattach only resumes.
    if (patch.captureState === 'on' && runtime.protocol) {
      const status = runtime.protocol.state.status;
      if (status === 'ready') runtime.protocol.dispatch({ type: 'start' });
      else if (status === 'paused' && e.status === 'active') runtime.protocol.dispatch({ type: 'session.resumed' });
    }
  }
  /** The browser confirmed it played this reply to the end. */
  audioDelivered(id: string, turnId: string) {
    const runtime = this.running.get(id);
    runtime?.audioPending.delete(turnId);
    if (runtime && runtime.encourage.speaking === turnId) {
      // The drain of a supportive phrase confirms nothing about any question.
      runtime.encourage.speaking = null;
      this.rearmEncouragement(runtime);
      return;
    }
    if (runtime) runtime.paceAnchor = this.clock.now().getTime();
    runtime?.protocol?.dispatch({ type: 'presentation.delivered', utteranceId: turnId });
  }
  /** Closing the media channel cuts whatever was still being generated or played: it is marked, never erased. */
  private cutPlayback(runtime: Runtime): boolean {
    let changed = false;
    for (const m of runtime.evaluation.messages) {
      if (m.role !== 'assistant') continue;
      if (m.status === 'streaming') {
        m.status = 'interrupted';
        changed = true;
      } else if (m.turnId && runtime.audioPending.has(m.turnId) && !m.audioInterrupted) {
        m.audioInterrupted = true;
        changed = true;
      }
    }
    runtime.audioPending.clear();
    return changed;
  }
  private assistantMessage(runtime: Runtime, turnId: string) {
    return runtime.evaluation.messages.find((m) => m.role === 'assistant' && m.turnId === turnId);
  }
  private onDelta(runtime: Runtime, event: Extract<AdapterEvent, { type: 'delta' }>) {
    if (this.stale(runtime, event.generation) || event.turnId !== runtime.activeTurnId) return;
    const current = this.assistantMessage(runtime, event.turnId);
    // A reply that was completed or interrupted can never grow again, whatever arrives late.
    if (current && current.status !== 'streaming') return;
    if ((current?.text.length ?? 0) + event.text.length > MAX_MESSAGE_CHARS) return;
    if (current) current.text += event.text;
    else {
      if (runtime.evaluation.messages.length >= 200) return;
      runtime.evaluation.messages.push({
        id: randomUUID(),
        role: 'assistant',
        text: event.text,
        at: new Date().toISOString(),
        turnId: event.turnId,
        status: 'streaming',
      });
    }
    runtime.evaluation.assistantState = 'processing';
    // SSE snapshots are coalesced; the database is only written on non-delta changes.
    runtime.streamTimer ??= setTimeout(() => {
      runtime.streamTimer = null;
      if (this.running.get(runtime.evaluation.id) === runtime && !terminal(runtime.evaluation.status))
        this.publish(runtime, false);
    }, STREAM_PUBLISH_MS);
    runtime.streamTimer.unref?.();
  }
  private onInterrupted(runtime: Runtime, event: Extract<AdapterEvent, { type: 'interrupted' }>) {
    if (this.stale(runtime, event.generation)) return false;
    if (runtime.encourage.speaking === event.turnId) {
      runtime.encourage.speaking = null;
      this.rearmEncouragement(runtime);
    }
    // A cut protocol utterance never drains; the engine must not wait for it.
    runtime.protocol?.dispatch({ type: 'presentation.interrupted', utteranceId: event.turnId });
    const message = this.assistantMessage(runtime, event.turnId);
    if (!message) return false;
    if (!event.textComplete && message.status === 'streaming') message.status = 'interrupted';
    else if (event.textComplete && message.status !== 'streaming') message.audioInterrupted = true;
    else return false;
    runtime.audioPending.delete(event.turnId);
    return true;
  }
  private closeMedia(runtime: Runtime, reason: string, capture: CaptureState = 'off') {
    const closer = runtime.mediaCloser;
    runtime.mediaCloser = null;
    this.cutPlayback(runtime);
    runtime.inputNonce++;
    runtime.speechStamps = [];
    runtime.protocol?.dispatch({ type: 'session.suspended', reason: 'media' });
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
    else if (event.type === 'speech-started') {
      if (!this.stale(runtime, event.generation) && runtime.protocol && runtime.protocol.state.status !== 'finished') {
        const st = runtime.protocol.state;
        const now: Stamp = {
          visitId: st.visitId,
          taskEpoch: st.taskEpoch,
          focus: runtime.protocol.focusNodeId(),
          interactionEpoch: st.interaction.interactionEpoch,
          communicationRevision: st.interaction.communicationRevision,
        };
        const old = runtime.speechStamps.at(-1);
        // Repeated starts inside the same step belong to one turn; a different step opens a new one.
        const same = old && (Object.keys(now) as Array<keyof Stamp>).every((k) => old[k] === now[k]);
        if (!same) runtime.speechStamps = [...runtime.speechStamps, now].slice(-4);
        // The patient takes the floor: a next question still waiting out its pause is never presented over them.
        const waiting = runtime.gap;
        if (waiting) {
          waiting.abort();
          runtime.unpresented = waiting.promptId;
          runtime.protocol.dispatch({ type: 'presentation.interrupted', utteranceId: waiting.utteranceId });
        }
        runtime.assistNonce++;
        // Speaking suspends the waiting notices; it is not an answer yet.
        runtime.protocol.dispatch({ type: 'patient.speaking', promptId: runtime.protocol.focusNodeId() });
      }
      return;
    } else if (event.type === 'turn-empty') {
      // The turn closed without a usable transcript: waiting resumes, nothing is invented.
      if (!this.stale(runtime, event.generation) && runtime.protocol)
        runtime.protocol.dispatch({ type: 'patient.input_released', promptId: runtime.protocol.focusNodeId() });
      runtime.speechStamps.shift();
      return;
    } else if (event.type === 'delta') return this.onDelta(runtime, event);
    else if (event.type === 'interrupted') {
      if (!this.onInterrupted(runtime, event)) return;
    } else if (event.type === 'message' || event.type === 'patient-transcript') {
      if (this.stale(runtime, event.generation)) return;
      // A response to a superseded or cancelled turn must never surface later.
      if (event.type === 'message' && event.turnId && event.turnId !== runtime.activeTurnId) return;
      if (
        event.eventId &&
        !this.firstSeen(runtime, `${event.generation ?? 0}:${event.type}:${event.eventId}`)
      )
        return;
      if (typeof event.text !== 'string' || event.text.length > 8000)
        return this.onEvent(id, { type: 'error', code: 'INVALID_RESPONSE' });
      if (event.type === 'patient-transcript' && !event.text.trim()) return;
      const patient = event.type === 'patient-transcript';
      const existing =
        !patient && event.turnId ? this.assistantMessage(runtime, event.turnId) : undefined;
      if (existing) {
        // The generation end confirms the message that was already streaming, in place.
        if (existing.status !== 'streaming') return;
        existing.text = event.text;
        existing.status = 'complete';
      } else {
        // The limit applies to inserting a message, never to completing one that already exists.
        if (runtime.evaluation.messages.length >= 200)
          return this.onEvent(id, { type: 'error', code: 'MESSAGE_LIMIT' });
        runtime.evaluation.messages.push({
          id: randomUUID(),
          role: patient ? 'patient' : 'assistant',
          text: event.text,
          at: new Date().toISOString(),
          ...(event.turnId ? { turnId: event.turnId } : {}),
          ...(patient ? {} : { status: 'complete' as const }),
        });
      }
      if (!patient && event.turnId && isVoiceAdapter(runtime.adapter) && runtime.mediaCloser)
        runtime.audioPending.add(event.turnId);
      if (patient) {
        runtime.activeTurnId = event.turnId;
        runtime.evaluation.assistantState = 'processing';
        this.store.audit('system', 'session.voice_message', id);
        if (runtime.protocol) {
          runtime.evaluation.assistantState = 'listening';
          const stamp = runtime.speechStamps.shift();
          this.routePatientText(runtime, event.eventId, event.text, stamp);
        }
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
    // Protocol sessions never get a free LLM reply: answers are classified and routed by the engine.
    if (runtime.protocol) {
      runtime.evaluation.assistantState = 'listening';
      this.publish(runtime);
      this.routePatientText(runtime, turnId, text);
      return this.get(id);
    }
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
    const runtime = this.running.get(id);
    if (!runtime) {
      const stored = this.store.evaluation(id);
      // Closing again (retry or double click) returns the same finished evaluation.
      if ((action === 'complete' || action === 'cancel') && terminal(stored.status)) return stored;
      throw new AppError(409, 'La sesión ya está cerrada.');
    }
    if (runtime.blocked && (action === 'complete' || action === 'cancel') && runtime.control) {
      await Promise.race([runtime.control.catch(() => {}), new Promise((r) => setTimeout(r, 5000).unref())]);
      if (!this.running.has(id)) return this.get(id);
    }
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
    let release = () => {};
    runtime.control = new Promise<void>((r) => (release = r));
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
        // With voice the walkthrough resumes when the microphone channel is back; text resumes now.
        if (!isVoiceAdapter(runtime.adapter)) runtime.protocol?.dispatch({ type: 'session.resumed' });
        if (isVoiceAdapter(runtime.adapter)) e.captureState = 'ready'; // The microphone is never reopened automatically.
        runtime.tick = Date.now();
      } else {
        this.captureTime(runtime);
        runtime.protocol?.dispose();
        this.closeMedia(runtime, 'stopped');
        runtime.activeTurnId = null;
        // Make terminal before stop so late callbacks cannot affect the session.
        e.status =
          action === 'complete' ? 'completed' : action === 'cancel' ? 'cancelled' : 'interrupted';
        e.assistantState = 'ended';
        e.endedAt = new Date().toISOString();
        const frozen = runtime.protocol?.snapshotResult(
          action === 'complete' ? 'completed' : action === 'cancel' ? 'cancelled' : 'interrupted',
          e.endedAt,
        );
        if (frozen) e.result = frozen;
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
      runtime.control = null;
      release();
      this.store.audit(actor, `session.${action}`, id);
      this.publish(runtime);
    }
    if (terminal(e.status)) {
      if (runtime.disconnectTimer) clearTimeout(runtime.disconnectTimer);
      runtime.encourage.timer?.cancel();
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
    for (const id of [...this.running.keys()])
      await this.action(id, 'interrupt', 'system').catch(() => {}); // a control already in flight
  }
}
