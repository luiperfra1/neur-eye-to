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
import { MESSAGE_PAGE, Store } from './database';
import { composePrompt, loadScales, promptVersion } from './prompts';
import {
  ConversationError,
  isVoiceAdapter,
  hasProtocolVoice,
  type HistoryTurn,
  type ProtocolVoice,
  type AdapterEvent,
  type AdapterFactory,
  type ConversationAdapter,
  type VoiceConversationAdapter,
} from './conversation/adapter';
import { MockAdapter } from './conversation/mock';
import { ProtocolController } from './protocol/controller';
import { systemClock, type Clock } from './protocol/clock';
import { loadDefinition, loadDefinitionFor, matchesDefinition, type LoadedDefinition } from './protocol/definition';
import { buildProtocolResult } from './protocol/result';
import { interactionSettingsSchema, type AnswerFacts, type DeliveryFailure, type Effect, type InteractionProfile, type ProtocolPublicState } from '../shared/protocol';
import { readInteractionProfile } from './protocol/interaction-config';
import { historicalState } from './protocol/public';
import { planFollowUp, type EngineNeed, type FollowUp, type FollowUpFacts } from './protocol/follow-up';
import { MAX_RECOVERIES } from './protocol/reducer';
import { SUPPORT_CATALOG_VERSION, selectSupport, type SupportReason } from './protocol/support-catalog';
import { ambiguousNumber, candidateFormat, classifyAnswer, hasElaboration, hasOtherAct, isClarificationRequest, isLikelyUnreadable, numbersIn, otherWordAnswer, residualAct, type Proposal } from './protocol/classifier';
import { asksAssistantName, asksWellbeing, dayAck, isMemoryNode, norm, HINT_LEAD, noted, shortQuestion, socialAct, socialLead, usefulLink } from './protocol/dialogue';
import type { MqttTransport } from './protocol/mqtt';
import { findMotorOutcome } from './protocol/motor-outcomes';
import {
  buildAssistantVisionState,
  NODE_VISION_SPECS,
  visionMessageSchema,
  VisionSessionTracker,
} from './protocol/mqtt-vision';
import { isFiller, LexicalWindow, measureText, tokens } from './speech/text';
import { DifficultyMonitor, turnMarkers, type DifficultyMarker } from './speech/difficulty';
import { resolveSoundAlikes } from './speech/sound-alike';
import type { SpeechRecord, SpeechSummary, SpeechTurn } from '../shared/speech';
import type { TurnSpeaker } from '../shared/voice';
import { VoiceTimeline } from './recordings/voice-timeline';

/** Speech turns kept per evaluation (numbers only); beyond it they are counted, not kept. */
const SPEECH_TURNS_MAX = 600;
/** Window of the moving-average type-token ratio over the open answers. */
const MATTR_WINDOW = 25;
/** Transcripts in another voice remembered per evaluation (ids only). */
const OTHER_VOICE_MAX = 500;

type Runtime = {
  adapter: ConversationAdapter;
  evaluation: Evaluation;
  tick: number | null;
  blocked: boolean;
  /** In-flight control operation; closing waits for it instead of failing with 409. */
  control: Promise<unknown> | null;
  /** Close in progress or failed: the moment is kept so a retry freezes the same date and result. */
  /** True once the volatile window dropped older messages of an evaluation whose transcript is not kept. */
  trimmed: boolean;
  /** A persistence failure was already handled: no further saves until the clinician recovers. */
  persistFailed: boolean;
  closing: { action: 'complete' | 'cancel' | 'interrupt'; endedAt: string; key: string; frozen: Evaluation['result'] | undefined } | null;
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
  /** Open input turns by identity, each with the step that was active when it began: a transcript is judged against its own. */
  turns: Map<string, Stamp>;
  /** Latest open input turn: while it exists the person has the floor, speaking or inside the continuation pause. */
  holder: string | null;
  /** Identities of turns already closed, so a late duplicate or empty end can never act twice. */
  closedTurns: Set<string>;
  /** Single ordered output chain shared by instructions, replies, recoveries and supportive phrases. */
  output: Promise<boolean>;
  /** What to do once the supportive phrase being played has drained. */
  supportDone: Map<string, (result: SupportResult) => void>;
  /** The reply currently held with its answer: while it is open the original question is not waited on. */
  heldReply: HeldReply | null;
  /** Clock time (ms) of the last boundary the next question is paced from: turn end or last drain. */
  paceAnchor: number;
  /** The utterance waiting out its pause, and how to cut that wait. */
  gap: { utteranceId: string; promptId: string; abort: () => void } | null;
  /** Prompt whose presentation was cancelled by the patient speaking first: its next input is not an answer. */
  unpresented: string | null;
  /** The previous utterance was a Word reply: it already links to the next question. */
  lastWasReply: boolean;
  /**
   * A valid answer held back while a brief reply to a lateral remark is delivered. It lives in memory only and holds
   * normalized identity, never the patient's words: after a restart the existing interruption mechanism applies.
   */
  settingsRequests: Map<string, { hash: string; enabled: boolean }>;
  /** Supportive phrases during long waits: own identity, never an answer window or a repetition. */
  encourage: { timer: { cancel(): void } | null; key: string; count: number; total: number; planned: string; fired: string; speaking: string | null; delivered: string[]; since: number };
  /** Extra wait granted on request for one node/visit: the single planner stays silent until it ends. */
  grant: { until: number; key: string } | null;
  /** Follow-up needs expressed by the engine; the planner alone schedules them (one programme, `encourage.timer`). */
  needs: Map<EngineNeed['kind'], EngineNeed>;
  /** Technical wait for a transcript, per logical turn, counted from the end of speech plus the continuation grace. */
  sttWait: Map<string, { cancel(): void }>;
  /** Identity of turns freed by the technical timeout: a late transcript keeps its own, never the current turn's. */
  timedOut: Map<string, Stamp>;
  /** Answers being interpreted or helped (a technical budget, never patient silence). */
  classifying: number;
  /** Result of an in-flight classify/assist that completed during an unconfirmed mic burst; runs on turn-empty, dropped on real speech. */
  deferredResult: (() => void) | null;
  /** Transcripts captured by Whisper while Marta is speaking a question; processed cleanly right after delivery. */
  queuedTranscripts: Array<{ transcriptId: string; text: string }>;
  /** Tracks unanswered and consecutive unclear patient turns on the active step to prevent starvation and redirect regularly. */
  redirect: { key: string; unansweredTurns: number; unclearStreak: number; timer: { cancel(): void } | null };
  /** Per-session ENG-UAH Vision state accumulator and MQTT motor-inactivity rescue timer. */
  visionTracker: VisionSessionTracker;
  motorRescue: { key: string; timer: { cancel(): void } | null };
  lastVisionSignature: string;
  /** The last words of the open answers, for the lexical diversity: in memory only, never persisted. */
  lexicon?: LexicalWindow;
  /** Live screening of how the person speaks; switches the listening to tolerant once (server/speech/difficulty.ts). */
  speechWatch: DifficultyMonitor;
  /** Answers not understood per visit and step while listening is tolerant: one calm retry, then the therapist. */
  notUnderstood: Map<string, number>;
  /** One outcome per utterance: accepted by Python, playing, sent, then delivered / interrupted / failed. */
  deliveries: Map<string, Delivery>;
};
type DeliveryState = 'queued' | 'accepted' | 'playing' | 'sent' | 'delivered' | 'interrupted' | 'failed';
type Delivery = { kind: 'protocol' | 'support'; state: DeliveryState; chars: number; timer: { cancel(): void } | null };
/** Questions about seeing or noticing something: the assistant has no confirmed vision to answer them. */
const PERCEPTION = /\b(ve|ves|ha visto|observa|se fija|fijado|mira)\b/;
const SETTLED: DeliveryState[] = ['delivered', 'interrupted', 'failed'];
/** Short/closed questions cap continuous VAD listening aggressively under background noise; open questions allow longer turns. */
function answerLengthOf(node: { type: string; branches: Array<{ trigger: string; evidence: string; match?: string | null; placeholder?: boolean }> }): 'short' | 'open' {
  if (node.type === 'pain') return 'short';
  if (node.type === 'motor') return 'open';
  const openBranch = node.branches.some(
    (b) => ['answer', 'clarify'].includes(b.trigger) && b.evidence !== 'vision' && !b.placeholder && (b.match === 'other' || b.match === 'any'),
  );
  return openBranch ? 'open' : 'short';
}
/**
 * Closed questions whose answer comes without searching for it (pain 0–5, yes/no) end the turn after a shorter silence.
 * Memory, orientation-by-recall and naming questions never do: pausing to find the word is part of what they observe.
 */
function quickTurnOf(node: Parameters<typeof answerLengthOf>[0] & Parameters<typeof isMemoryNode>[0]): boolean {
  if (answerLengthOf(node) !== 'short' || isMemoryNode(node)) return false;
  return !node.branches.some((b) => b.match?.startsWith('word:'));
}
/** The instruction the person actually heard: the adapted variant while communication support is on. */
function effectiveUtterance(c: { state: { interaction: { communicationSupport: boolean } } }, node: { utterance: string; communicationSupport?: { utterance?: string | null } }) {
  return (c.state.interaction.communicationSupport && node.communicationSupport?.utterance) || node.utterance;
}
/** Listening adapted to speech difficulties is on for this execution. */
const tolerant = (c: { state: { interaction: { speechTolerance?: { active: boolean } } } }) => c.state.interaction.speechTolerance?.active === true;
const PAIN_WORDS = ['cero', 'uno', 'dos', 'tres', 'cuatro', 'cinco'];
const DAY_NAMES = ['lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado', 'domingo'];
/** The closed words this step can take as an answer: what a mispronounced word may be resolved to, and nothing else. */
function closedVocabulary(node: { type: string; branches: Array<{ match?: string | null }> }): string[] {
  if (node.type === 'pain') return PAIN_WORDS;
  const out: string[] = [];
  for (const b of node.branches) {
    if (b.match === 'day') out.push(...DAY_NAMES);
    else if (b.match?.startsWith('word:')) out.push(b.match.slice(5));
  }
  return out;
}
/** Lead of the single retry when an answer could not be understood: no blame, no hurry, and the shortest way to answer. */
const TOLERANT_RETRY_LEAD = 'No se preocupe, tómese su tiempo. Con una palabra basta.';
/** What the conversation model is told when listening is tolerant (facts are plain text in its prompt). */
const TOLERANT_FACT =
  'La persona tiene dificultades para hablar o para encontrar las palabras. Acepta como respuesta cualquier intento que guarde relación con la pregunta aunque esté mal pronunciado, incompleto o mal construido; no lo trates como incoherente.';
/** How a supportive phrase ended. `floor`: someone else held the floor when it ended, so nothing may act on the patient. */
type SupportResult = { kind: 'delivered' | 'failed' | 'interrupted' | 'dropped'; cause?: DeliveryFailure; floor: boolean };
/** What the former callback did: act on a delivery that left the floor free, or on a failure so no wait stays half open. */
const recoveryOnly = (fn: () => void) => (r: SupportResult) => {
  if ((r.kind === 'delivered' && !r.floor) || r.kind === 'failed') fn();
};
/** A reply held back with its normalized answer: retried within a bound while the answer window stays closed. */
type HeldReply = {
  id: string;
  /** `speak`: the reply is still to be delivered. `apply`: it was delivered and only the held answer is left. */
  phase: 'speak' | 'apply';
  attempts: number;
  inflight: boolean;
  timer: { cancel(): void } | null;
  go(): void;
  open(): boolean;
  /** The context it was prepared in still holds (the person speaking over it does not change that). */
  valid(): boolean;
  end(): void;
};
/** Delivery attempts of a held reply before the clinician is called. */
const MAX_REPLY_ATTEMPTS = 3;
type Ref = { visitId: string; taskEpoch: number; interactionEpoch: number; communicationRevision: number };
type Stamp = { state?: 'open' | 'superseded'; visitId: string; taskEpoch: number; focus: string; interactionEpoch: number; communicationRevision: number };
// Real deltas are coalesced for the SSE snapshot only; nothing is revealed on a timer.
const STREAM_PUBLISH_MS = 40;
const MAX_MESSAGE_CHARS = 8000;
const SEEN_LIMIT = 500;
type PatientTranscript = Extract<AdapterEvent, { type: 'patient-transcript' }>;
export class Sessions {
  private running = new Map<string, Runtime>();
  private mqtt: MqttTransport | null = null;
  private detachMqtt: (() => void) | null = null;
  /** Whose voice each speech segment was, placed on the recordings (kept only when audio is recorded). */
  readonly voiceTimeline: VoiceTimeline;
  constructor(
    readonly store: Store,
    private factory: AdapterFactory = () => new MockAdapter(),
    private mode: ConversationMode = 'mock',
    private clock: Clock = systemClock,
    private profile: InteractionProfile = readInteractionProfile(),
    private loadProtocol: (protocolId: string) => LoadedDefinition = loadDefinition,
  ) {
    this.voiceTimeline = new VoiceTimeline(store);
    // An adapter cannot survive process restart. Never silently resume an assessment.
    for (const e of store.evaluations().filter((e) => !terminal(e.status))) {
      // An unconfirmed close is never presented as a finished one: it stays interrupted with its diagnosis.
      if (e.closure)
        e.closure = {
          ...e.closure,
          state: 'failed',
          cause: 'process_restart',
          requiresRestart: false,
          message: 'La aplicación se reinició antes de confirmar el cierre con el servicio de voz. No hay resultado confirmado; compruebe con el administrador que la conversación de voz está detenida.',
        };
      e.status = 'interrupted';
      for (const m of e.messages) if (m.status === 'streaming') m.status = 'interrupted';
      store.interruptStreamingMessages(e.id);
      e.assistantState = 'ended';
      e.endedAt = new Date().toISOString();
      e.revision++;
      store.transaction(() => {
        store.saveEvaluation(e);
        store.audit('system', 'session.process_recovery', e.id);
      });
    }
  }
  /** An old closed evaluation without a summary is rebuilt only from a checkpoint whose definition still verifies. */
  private reconstructResult(e: Evaluation) {
    const ex = e.protocolExecution;
    if (e.result || !ex || !terminal(e.status) || ex.status === 'ready') return null;
    try {
      const loaded = loadDefinitionFor(ex);
      if (!matchesDefinition(loaded, ex)) return null;
      const outcome = e.status === 'completed' ? (ex.status === 'finished' ? 'completed' : 'partial') : e.status === 'cancelled' ? 'cancelled' : 'interrupted';
      return {
        ...buildProtocolResult(loaded, ex, outcome, e.endedAt ?? e.startedAt, true),
        reconstructionNote:
          'Reconstruido desde el punto de control guardado. El registro de eventos puede estar recortado y no incluye respuestas estructuradas por visita si se guardó antes de existir.',
      };
    } catch {
      return null;
    }
  }
  get(id: string): Evaluation {
    const runtime = this.running.get(id);
    const e = runtime?.evaluation ?? this.store.evaluation(id);
    const rebuilt = !runtime ? this.reconstructResult(e) : null;
    return structuredClone({
      ...e,
      ...(rebuilt ? { result: rebuilt } : {}),
      earlierMessages: e.storeTranscript
        ? this.store.hasEarlierMessages(id, e.messages[0]?.id)
          ? ('stored' as const)
          : null
        : runtime?.trimmed
          ? ('discarded' as const)
          : null,
      durationSeconds:
        e.durationSeconds +
        (runtime?.tick ? Math.max(0, Math.floor((Date.now() - runtime.tick) / 1000)) : 0),
    });
  }
  private publish(runtime: Runtime, persist = true) {
    if (runtime.streamTimer) clearTimeout(runtime.streamTimer);
    runtime.streamTimer = null;
    runtime.evaluation.revision++;
    if (persist && !runtime.persistFailed) {
      try {
        this.store.saveEvaluation({
          ...runtime.evaluation,
          durationSeconds: this.get(runtime.evaluation.id).durationSeconds,
        });
        this.trimWindow(runtime);
      } catch {
        // Never a silent loss or a false «saved»: the session pauses in an error state the clinician can recover.
        runtime.persistFailed = true;
        runtime.evaluation.status = 'error';
        runtime.evaluation.assistantState = 'error';
        this.closeMedia(runtime, 'error', 'error');
        void runtime.adapter.pause().catch(() => {});
        try {
          this.store.audit('system', 'persistence.error', runtime.evaluation.id);
        } catch {
          // The audit store is the one failing: nothing else can be written.
        }
      }
    }
    for (const fn of runtime.subscribers) fn(this.get(runtime.evaluation.id));
    this.replanFollowUp(runtime);
  }
  /** The published and in-memory window is bounded; persisted history stays in the messages table. */
  private trimWindow(runtime: Runtime) {
    const list = runtime.evaluation.messages;
    while (list.length > MESSAGE_PAGE + 100 && list[0]!.status !== 'streaming') {
      list.shift();
      if (!runtime.evaluation.storeTranscript) runtime.trimmed = true;
    }
  }
  /** Older messages by cursor; only what the evaluation was authorized to keep exists. */
  messagesBefore(id: string, beforeId: string) {
    const e = this.store.evaluation(id);
    if (!e.storeTranscript) return { messages: [], hasMore: false, available: false };
    return { ...this.store.messagesBefore(id, beforeId), available: true };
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
    recordAudio = false,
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
        loadedProtocol = scale.protocol ? this.loadProtocol(scale.protocol) : null;
      } catch {
        loadedProtocol = null;
      }
      if (!loadedProtocol) throw new AppError(409, 'La definición del protocolo no es válida.');
    }
    if (storeTranscript && !this.store.settings().storeTranscripts)
      throw new AppError(403, 'Activa primero la conservación en la configuración.');
    if (recordAudio && this.store.settings().recordAudio === false)
      throw new AppError(403, 'Activa primero la grabación de audio en la configuración.');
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
      // Only voice sessions have audio to record.
      recordAudio: recordAudio && this.mode === 'pipecat',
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
      trimmed: false,
      persistFailed: false,
      closing: null,
      control: null,
      settingsRevision: 0,
      encourage: { timer: null, key: '', count: 0, total: 0, planned: '', fired: '', speaking: null, delivered: [], since: 0 },
      grant: null,
      needs: new Map(),
      sttWait: new Map(),
      timedOut: new Map(),
      classifying: 0,
      deferredResult: null,
      queuedTranscripts: [],
      redirect: { key: '', unansweredTurns: 0, unclearStreak: 0, timer: null },
      speechWatch: new DifficultyMonitor(),
      notUnderstood: new Map(),
      visionTracker: new VisionSessionTracker(),
      motorRescue: { key: '', timer: null },
      lastVisionSignature: '',
      deliveries: new Map(),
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
      turns: new Map(),
      holder: null,
      closedTurns: new Set(),
      output: Promise.resolve(true),
      supportDone: new Map(),
      heldReply: null,
      paceAnchor: 0,
      gap: null,
      unpresented: null,
      lastWasReply: false,
      settingsRequests: new Map(),
    };
    if (loadedProtocol) {
      const reference = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid' }).format(this.clock.now());
      const visionMode =
        this.mqtt?.cfg.processEvents || process.env.PROTOCOL_VISION_MODE === 'mqtt'
          ? 'mqtt'
          : 'manual';
      // A communication difficulty in the patient record starts the session with adapted listening.
      const fromRecord = patient.difficulties.includes('comunicacion');
      runtime.protocol = new ProtocolController(loadedProtocol, this.clock, this.protocolHooks(runtime), {
        id,
        referenceDate: reference,
        visionMode,
        profile: this.profile,
        ...(fromRecord
          ? {
              speechTolerance: {
                active: true,
                source: 'profile' as const,
                reasons: [],
                changes: [{ at: this.clock.now().toISOString(), active: true, source: 'profile' as const, actor: 'system', reasons: [] }],
              },
            }
          : {}),
      });
      evaluation.protocolExecution = runtime.protocol.state;
      this.syncVisionState(runtime);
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
  /** Recent session messages kept in memory for coherent multi-turn replies when strictMode is false. */
  private recentHistory(runtime: Runtime, excludeLatestPatientText?: string): HistoryTurn[] {
    const msgs = runtime.evaluation.messages;
    const end =
      excludeLatestPatientText !== undefined &&
      msgs.length > 0 &&
      msgs.at(-1)!.role === 'patient' &&
      msgs.at(-1)!.text === excludeLatestPatientText
        ? msgs.length - 1
        : msgs.length;
    return msgs
      .slice(Math.max(0, end - 6), end)
      .filter((m) => m.text.trim().length > 0)
      .map((m) => ({ role: m.role, text: m.text.slice(0, 600) }));
  }
  /** Safe metadata passed to Python when generating natural conversational replies (`strictMode: false`). */
  private assistContext(
    runtime: Runtime,
    controller: NonNullable<Runtime['protocol']>,
    focusId: string,
    currentText: string,
  ) {
    const focus = controller.loaded.node(focusId);
    const natural = !controller.loaded.strictMode(focusId);
    const memoryQuestion = isMemoryNode(focus);
    return {
      natural,
      protocolTitle: controller.loaded.definition.title,
      stepTitle: focus.title,
      stepType: focus.type,
      memoryQuestion,
      // Never disclose the assistant's own name while the question asks whether the patient remembers it.
      ...(asksAssistantName(focus.utterance) ? {} : { assistantName: controller.state.assistantName }),
      ...(natural ? { history: this.recentHistory(runtime, currentText) } : {}),
    };
  }
  /** Brief link before the next question. Disabled in strictMode; contextual and natural when strictMode is false. */
  private narrate(runtime: Runtime, adapter: ProtocolVoice, fx: Extract<Effect, { type: 'speak' }>): Promise<string | null> {
    const controller = runtime.protocol!;
    if (controller.loaded.strictMode(fx.promptId)) return Promise.resolve(null);
    // No link is the fallback: a fixed filler would claim an understanding nobody checked.
    if (!adapter.bridgeProtocolTransition) return Promise.resolve(null);
    const budget = controller.state.interaction.profile.bridgeTimeoutMs;
    const fromNode = fx.bridge ? controller.loaded.node(fx.bridge.fromNodeId) : null;
    // Never add conversational filler after memory/naming questions (neutrality + avoids awkward clichés after e.g. «Cuchillo»).
    if (fromNode && isMemoryNode(fromNode)) return Promise.resolve(null);
    const lastPatient = [...runtime.evaluation.messages].reverse().find((m) => m.role === 'patient')?.text;
    return new Promise((resolve) => {
      // Single settlement: whatever arrives after the timeout is ignored, never audited as used.
      let settled = false;
      const settle = (code: string, link: string | null) => {
        if (settled) return;
        settled = true;
        timer.cancel();
        this.store.audit('system', `protocol.bridge.${code}`, runtime.evaluation.id);
        resolve(link);
      };
      const timer = this.clock.after(budget, () => settle('timeout', null));
      adapter
        .bridgeProtocolTransition!({
          executionId: controller.state.id,
          nextQuestion: fx.text,
          natural: true,
          budgetMs: budget,
          ...(fromNode ? { previousQuestion: fromNode.utterance, memoryQuestion: isMemoryNode(fromNode) } : {}),
          ...(lastPatient ? { patientAnswer: lastPatient.slice(0, 600) } : {}),
        })
        .then((t) => {
          const link = usefulLink(t);
          settle(t === null ? 'empty' : link ? 'used' : 'useless', link);
        })
        .catch(() => settle('error', null));
    });
  }
  /** Releases every timer of every live runtime (shutdown and test fixtures). */
  dispose() {
    this.detachMqtt?.();
    this.detachMqtt = null;
    for (const runtime of this.running.values()) {
      runtime.protocol?.dispose();
      runtime.heldReply?.timer?.cancel();
      runtime.heldReply = null;
      runtime.encourage.timer?.cancel();
      runtime.redirect.timer?.cancel();
      runtime.motorRescue.timer?.cancel();
      runtime.queuedTranscripts = [];
      this.cancelAllSttWaits(runtime);
      this.clearDeliveries(runtime);
      runtime.gap?.abort();
      if (runtime.disconnectTimer) clearTimeout(runtime.disconnectTimer);
      if (runtime.streamTimer) clearTimeout(runtime.streamTimer);
    }
    this.running.clear();
  }
  private followUpFacts(runtime: Runtime): FollowUpFacts | null {
    const c = runtime.protocol;
    if (!c) return null;
    const e = runtime.evaluation;
    const s = c.state;
    const p = s.interaction.profile;
    const node = c.loaded.node(c.focusNodeId());
    const rep = s.repetitionByPrompt[`${s.visitId}:${node.id}`];
    const key = `${s.visitId}:${node.id}`;
    const now = this.clock.now().getTime();
    const enc = runtime.encourage;
    return {
      active: e.status === 'active',
      blocked: runtime.blocked || !!runtime.closing,
      media: !!runtime.mediaCloser,
      assistantState: e.assistantState,
      playing: e.playbackState === 'playing',
      status: s.status,
      attention: s.attention,
      nodeId: node.id,
      visitId: s.visitId,
      motor: node.type === 'motor',
      window: !!s.window,
      windowHeld: !!s.window?.held,
      autoReprompt: !!p.autoReprompt,
      pending: s.pendingUtterances.length,
      openTurn: this.openTurns(runtime) > 0,
      interpreting: runtime.sttWait.size > 0 || runtime.classifying > 0 || !!(runtime.heldReply?.open() && runtime.heldReply.valid()),
      gap: !!runtime.gap,
      audioPending: runtime.audioPending.size > 0,
      speaking: !!enc.speaking,
      grantRemainingMs: runtime.grant && runtime.grant.key === key ? Math.max(0, runtime.grant.until - now) : 0,
      recoveries: rep?.recoveries ?? 0,
      maxRecoveries: MAX_RECOVERIES,
      encourage: {
        enabled: !!p.encouragementEnabled,
        count: enc.count,
        max: p.encouragementMaxPerPrompt ?? 0,
        delayMs: p.encouragementDelayMs ?? 35_000,
        cooldownMs: p.encouragementCooldownMs ?? 60_000,
        ...(enc.since > 0 ? { since: enc.since } : {}),
      },
      now,
      needs: [...runtime.needs.values()],
      revision: `${s.taskEpoch}.${s.interaction.interactionEpoch}.${s.interaction.communicationRevision}.${s.window?.utteranceId ?? '-'}.${rep?.automatic ?? 0}.${rep?.requested ?? 0}`,
    };
  }
  /**
   * The single follow-up slot: one planned follow-up at most, with identity, due time and priority. It is replanned
   * whenever speech, audio, task, adaptation, pause, technical state or close change; an unchanged plan keeps its clock.
   */
  private replanFollowUp(runtime: Runtime) {
    const enc = runtime.encourage;
    const c = runtime.protocol;
    if (!c || terminal(runtime.evaluation.status)) return;
    const key = `${c.state.visitId}:${c.focusNodeId()}`;
    if (key !== enc.key) {
      enc.key = key;
      enc.count = 0;
      enc.delivered = [];
      enc.since = this.clock.now().getTime();
    }
    const facts = this.followUpFacts(runtime);
    const plan = facts ? planFollowUp(facts) : null;
    const wake = facts && facts.grantRemainingMs > 0 ? `grant:${key}:${runtime.grant!.until}` : '';
    const next = plan?.id ?? wake;
    if (enc.timer && enc.planned === next) return;
    enc.timer?.cancel();
    enc.timer = null;
    enc.planned = '';
    if (plan && plan.id !== enc.fired) {
      enc.planned = plan.id;
      const handle = this.clock.after(plan.dueMs, () => {
        // A replaced programme can never act late: only the one still in the slot runs.
        if (enc.timer !== handle) return;
        enc.timer = null;
        enc.fired = plan.id;
        void this.runFollowUp(runtime, plan);
      });
      enc.timer = handle;
    } else if (wake) {
      // The granted wait ending is not an event by itself: the planner wakes up to decide again.
      enc.planned = wake;
      enc.timer = this.clock.after(facts!.grantRemainingMs, () => {
        enc.timer = null;
        enc.planned = '';
        this.replanFollowUp(runtime);
      });
    }
  }
  /** Revalidated when it fires: if the plan changed in the meantime nothing is said and it is replanned. */
  private async runFollowUp(runtime: Runtime, plan: FollowUp) {
    const c = runtime.protocol;
    const facts = this.followUpFacts(runtime);
    const current = facts ? planFollowUp(facts) : null;
    if (!c || !current || current.id !== plan.id) return void this.replanFollowUp(runtime);
    this.store.audit('system', `protocol.followup.${plan.kind}.${plan.reason}`, runtime.evaluation.id);
    if (plan.need) {
      // Rule repetition or clinician notice: the engine decides what it means; the need is consumed once.
      runtime.needs.delete(plan.need.kind);
      if (plan.need.kind === 'silence') {
        this.flushVisionExitObservation(runtime, c, plan.need.promptId, {
          visitId: c.state.visitId,
          taskEpoch: c.state.taskEpoch,
        });
      }
      c.dispatch(
        { type: 'timer.elapsed', promptId: plan.need.promptId, utteranceId: plan.need.utteranceId, kind: plan.need.kind },
        { visitId: c.state.visitId, taskEpoch: c.state.taskEpoch },
      );
      return;
    }
    if (plan.kind === 'recovery') {
      this.recoverIfOrphaned(runtime);
      return;
    }
    const adapter = runtime.adapter;
    if (!isVoiceAdapter(adapter) || !hasProtocolVoice(adapter)) return;
    const enc = runtime.encourage;
    enc.total++;
    enc.count++;
    const motor = c.loaded.node(c.focusNodeId()).type === 'motor';
    await this.speakCatalog(runtime, motor ? 'motor_wait' : 'answer_wait', true);
  }
  /** A phrase from the versioned catalog; the reason and catalog id (never free text) are audited. */
  private speakCatalog(runtime: Runtime, reason: SupportReason, capped = false, opts: { guard?: () => boolean; settled?: (result: SupportResult) => void } = {}) {
    const c = runtime.protocol;
    if (!c) return Promise.resolve();
    const pick = selectSupport({ loaded: c.loaded, nodeId: c.focusNodeId(), reason, delivered: runtime.encourage.delivered });
    const inner = opts.guard;
    return this.speakSupport(runtime, pick.text, capped, {
      ...opts,
      guard: inner,
      settled: (r) => {
        // Only a phrase that was really delivered consumes the catalog; any other outcome is retried from the same place.
        if (r.kind === 'delivered') {
          if (!runtime.encourage.delivered.includes(pick.id)) runtime.encourage.delivered.push(pick.id);
          this.store.audit('system', `protocol.support.${pick.reason}.${pick.id}.${SUPPORT_CATALOG_VERSION}`, runtime.evaluation.id);
        }
        opts.settled?.(r);
      },
    });
  }
  /** «Ya está» on a step only the clinician or vision can complete: it is acknowledged, never left unanswered. */
  private claimedWithoutConfirmation(
    runtime: Runtime,
    controller: NonNullable<Runtime['protocol']>,
    target: { visitId: string; taskEpoch: number; interactionEpoch: number; communicationRevision: number },
  ) {
    const out = controller.dispatch({ type: 'patient.completion_claimed' }, target);
    // Nothing is acknowledged unless the engine accepted it; the phrase promises no automatic check.
    if (out.outcome === 'applied') void this.speakCatalog(runtime, 'completion_needs_observation', false, { guard: this.guard(runtime, controller, target) });
    return out;
  }
  /** Keeps per-step redirection counters aligned with the active visit and node. */
  private syncRedirect(runtime: Runtime, controller: NonNullable<Runtime['protocol']>) {
    const key = `${controller.state.visitId}:${controller.focusNodeId()}`;
    if (runtime.redirect.key !== key) {
      runtime.redirect.timer?.cancel();
      runtime.redirect = { key, unansweredTurns: 0, unclearStreak: 0, timer: null };
    }
    return runtime.redirect;
  }
  /** The assistant just spoke on the active step: clears pending starvation counters and watchdog. */
  private noteAssistantSpoke(runtime: Runtime, controller: NonNullable<Runtime['protocol']>) {
    const rd = this.syncRedirect(runtime, controller);
    rd.unansweredTurns = 0;
    rd.timer?.cancel();
    rd.timer = null;
  }
  /** Arms a periodic watchdog so unanswered/rambling patient turns never leave the assistant silent indefinitely. */
  private armRedirectWatchdog(runtime: Runtime, controller: NonNullable<Runtime['protocol']>, ref: Ref) {
    const rd = this.syncRedirect(runtime, controller);
    rd.timer?.cancel();
    rd.timer = null;
    if (rd.unansweredTurns < 1) return;
    const key = rd.key;
    const ok = this.guard(runtime, controller, ref, false);
    rd.timer = this.clock.after(12_000, () => {
      rd.timer = null;
      if (!ok() || runtime.redirect.key !== key || runtime.redirect.unansweredTurns < 1) return;
      // Do not cut across a single fresh turn while the person is still speaking or the local LLM is still classifying;
      // re-arm briefly instead so slow local models finish cleanly while 2+ piled-up turns still redirect immediately.
      if ((runtime.holder || runtime.classifying > 0) && runtime.redirect.unansweredTurns < 2) {
        if (runtime.classifying > 0) this.armRedirectWatchdog(runtime, controller, ref);
        return;
      }
      this.redirectPatient(runtime, controller, ref, 'periodic');
    });
  }
  /**
   * Adds what one turn showed about how the person speaks. When it is enough, listening becomes tolerant (once, and
   * never against the therapist's choice): the record keeps why, and the therapist sees it in the panel.
   */
  private noteDifficulty(runtime: Runtime, turnId: string, markers: DifficultyMarker[]) {
    const c = runtime.protocol;
    if (!c || !markers.length || !runtime.speechWatch.add(turnId, markers)) return;
    const t = c.state.interaction.speechTolerance;
    // Switched off by the therapist: what is heard afterwards never overrides that decision.
    if (t?.active || t?.changes.some((x) => x.source === 'therapist')) return;
    const reasons = runtime.speechWatch.reasons();
    const out = c.dispatch({ type: 'settings.speech_tolerance', active: true, source: 'detected', reasons, actor: 'system' });
    if (out.outcome === 'applied') this.store.audit('system', `protocol.speech_tolerance.detected.${reasons.join('+')}`, runtime.evaluation.id);
  }
  /** A turn that was heard but not understood; true when listening is (now) tolerant, so the caller hands it over. */
  private unclearHeard(runtime: Runtime, controller: NonNullable<Runtime['protocol']>, turnId: string) {
    // Another person's words not understood say nothing about how the patient speaks.
    if (!runtime.evaluation.speech?.otherVoice?.includes(turnId)) this.noteDifficulty(runtime, turnId, ['unintelligible']);
    return tolerant(controller);
  }
  /**
   * Adapted listening: an answer that cannot be understood is asked for once more, calmly and saying that one word is
   * enough; a second one is left to the therapist. The person is never pressed to keep speaking.
   */
  private notUnderstood(runtime: Runtime, controller: NonNullable<Runtime['protocol']>, ref: Ref) {
    if (runtime.evaluation.status !== 'active') return;
    const focusId = controller.focusNodeId();
    const key = `${controller.state.visitId}:${focusId}`;
    const n = (runtime.notUnderstood.get(key) ?? 0) + 1;
    runtime.notUnderstood.set(key, n);
    if (runtime.notUnderstood.size > 200) runtime.notUnderstood.delete(runtime.notUnderstood.keys().next().value!);
    // Nothing slower from an earlier turn may speak after this.
    runtime.assistNonce++;
    runtime.deferredResult = null;
    const rd = this.syncRedirect(runtime, controller);
    rd.unansweredTurns = 0;
    rd.unclearStreak = 0;
    rd.timer?.cancel();
    rd.timer = null;
    this.store.audit('system', `protocol.not_understood.${n > 1 ? 'handover' : 'retry'}`, runtime.evaluation.id);
    if (n > 1) return void controller.dispatch({ type: 'patient.not_understood', promptId: focusId }, { ...ref });
    const ok = this.guard(runtime, controller, ref, false);
    if (!ok()) return;
    if (controller.state.interaction.communicationSupport) {
      controller.dispatch({ type: 'patient.input_received', promptId: focusId }, { ...ref });
      return void this.speakCatalog(runtime, 'technical_neutral', false, {
        guard: ok,
        settled: recoveryOnly(() => {
          if (ok()) this.resumeWaiting(runtime, controller, ref);
        }),
      });
    }
    runtime.unpresented = null;
    controller.dispatch({ type: 'assistant.recovery', promptId: focusId, lead: TOLERANT_RETRY_LEAD }, { ...ref });
  }
  /**
   * Calm, immediate redirection when the assistant cannot understand the patient, speech is incoherent/garbled,
   * or repeated bursts kept cancelling slower LLM replies. Always guides back to the pending question.
   */
  private redirectPatient(
    runtime: Runtime,
    controller: NonNullable<Runtime['protocol']>,
    ref: Ref,
    cause: 'starved' | 'unclear_streak' | 'empty_after_turn' | 'periodic',
  ) {
    if (runtime.evaluation.status !== 'active') return;
    // With adapted listening there is no redirection speech: what was not understood gets one calm retry at most.
    if (tolerant(controller)) return void this.notUnderstood(runtime, controller, ref);
    const focusId = controller.focusNodeId();
    const focus = controller.loaded.node(focusId);
    // Supersede any slower in-flight LLM reply from earlier turns so it cannot speak after this redirection.
    runtime.assistNonce++;
    runtime.deferredResult = null;
    const ok = this.guard(runtime, controller, ref, false);
    if (!ok()) return;
    const rd = this.syncRedirect(runtime, controller);
    rd.unansweredTurns = 0;
    rd.timer?.cancel();
    rd.timer = null;
    this.store.audit('system', `protocol.redirect.${cause}`, runtime.evaluation.id);
    const done = recoveryOnly(() => {
      if (ok()) this.resumeWaiting(runtime, controller, ref);
    });
    if (controller.state.interaction.communicationSupport) {
      controller.dispatch({ type: 'patient.input_received', promptId: focusId }, { ...ref });
      return void this.speakCatalog(runtime, 'technical_neutral', false, { guard: ok, settled: done });
    }
    if (rd.unclearStreak >= 3) {
      controller.dispatch({ type: 'patient.unclear' }, { ...ref });
    }
    const pick = selectSupport({ loaded: controller.loaded, nodeId: focusId, reason: 'redirect_unclear', delivered: runtime.encourage.delivered });
    const instruction = effectiveUtterance(controller, focus);
    const prompt = shortQuestion(focus, instruction, false);
    const text = focus.type === 'motor' ? pick.text : `${pick.text} ${prompt}`;
    if (!controller.state.window) {
      runtime.unpresented = null;
      return void controller.dispatch({ type: 'assistant.recovery', promptId: focusId, lead: pick.text }, { ...ref });
    }
    controller.dispatch({ type: 'patient.input_received', promptId: focusId }, { ...ref });
    void this.speakSupport(runtime, text, false, {
      guard: ok,
      allowOverFloor: cause === 'starved' || cause === 'periodic',
      settled: (r) => {
        if (r.kind === 'delivered') {
          if (!runtime.encourage.delivered.includes(pick.id)) runtime.encourage.delivered.push(pick.id);
          this.store.audit('system', `protocol.support.${pick.reason}.${pick.id}.${SUPPORT_CATALOG_VERSION}`, runtime.evaluation.id);
        }
        done(r);
      },
    });
  }
  /**
   * Speaks a phrase outside the walkthrough through the shared output chain. It changes no evaluation state, yields
   * to any real utterance and is dropped, never delayed, if the person has the floor or the context changed.
   */
  private speakSupport(
    runtime: Runtime,
    text: string,
    _capped = false,
    opts: { guard?: () => boolean; settled?: (result: SupportResult) => void; allowOverFloor?: boolean } = {},
  ) {
    const c = runtime.protocol;
    if (!c) return Promise.resolve();
    const revision = c.state.interaction.communicationRevision;
    const run = async (ok: boolean) => {
      const adapter = runtime.adapter;
      const live = runtime.protocol;
      const voiced = isVoiceAdapter(adapter) && hasProtocolVoice(adapter) && !!runtime.mediaCloser;
      if (
        !live ||
        runtime.evaluation.status !== 'active' ||
        (!opts.allowOverFloor && runtime.holder) ||
        live.state.pendingUtterances.length ||
        runtime.gap ||
        // The adaptation is revalidated: a phrase prepared under another setting is never played.
        live.state.interaction.communicationRevision !== revision ||
        (opts.guard && !opts.guard())
      ) {
        // Dropped, never delayed: whoever waits on this phrase decides what to do without it.
        opts.settled?.({ kind: 'dropped', floor: !!runtime.holder });
        return ok;
      }
      this.noteAssistantSpoke(runtime, live);
      const enc = runtime.encourage;
      const utteranceId = randomUUID();
      // The state that blocks other follow-ups is set before anything is published.
      if (voiced) {
        enc.speaking = utteranceId;
        runtime.audioPending.add(utteranceId);
        this.track(runtime, utteranceId, 'support', text.length);
      }
      runtime.evaluation.messages.push({
          id: randomUUID(),
          role: 'assistant',
          text,
          at: this.clock.now().toISOString(),
          turnId: utteranceId,
          status: 'complete',
        });
      this.publish(runtime);
      if (!voiced) {
        // Text is the whole delivery when there is no voice channel.
        queueMicrotask(() => opts.settled?.({ kind: 'delivered', floor: false }));
        return ok;
      }
      if (opts.settled) runtime.supportDone.set(utteranceId, opts.settled);
      try {
        await (adapter as ProtocolVoice).speakProtocolUtterance({
          executionId: live.state.id,
          visitId: live.state.visitId,
          taskEpoch: live.state.taskEpoch,
          utteranceId,
          promptId: live.focusNodeId(),
          text,
          answerLength: tolerant(live) ? 'open' : answerLengthOf(live.loaded.node(live.focusNodeId())),
          quickTurn: !tolerant(live) && quickTurnOf(live.loaded.node(live.focusNodeId())),
        });
        this.accepted(runtime, utteranceId);
      } catch (error) {
        // A failed phrase has its own single outcome; its callback still runs so no wait is left half open.
        this.outcome(runtime, utteranceId, 'failed', this.causeOf(error));
      }
      return ok;
    };
    runtime.output = runtime.output.then(run, () => run(false));
    return runtime.output.then(() => undefined);
  }
  /**
   * Delivers a brief reply to a remark and applies the held answer exactly once, only after that reply was really
   * delivered and the context is unchanged. The candidate lives in the checkpoint (normalized, no words). A failed,
   * interrupted or displaced reply keeps it pending and gives the floor back: the existing bounded recovery re-asks and
   * an explicit new answer from the person replaces it. The answer window stays closed meanwhile: replying is not silence.
   */
  private continueAfter(
    runtime: Runtime,
    controller: NonNullable<Runtime['protocol']>,
    target: Ref,
    inputTurnId: string,
    candidate: { answerCode: string; numericValue?: number; facts?: AnswerFacts },
    lead: string,
    run: (continuationId: string) => unknown,
  ) {
    // The context of the held answer: speaking-over by the person does not invalidate it, a real change does.
    const context = this.guard(runtime, controller, target, false);
    const state = controller.state;
    const id = randomUUID();
    const prepared = controller.dispatch(
      {
        type: 'continuation.prepared',
        continuation: {
          id,
          inputTurnId,
          visitId: state.visitId,
          nodeId: controller.focusNodeId(),
          taskEpoch: state.taskEpoch,
          interactionEpoch: state.interaction.interactionEpoch,
          communicationRevision: state.interaction.communicationRevision,
          candidate,
          action: 'apply_answer',
        },
      },
      { ...target },
    );
    // Not prepared (stale context): there is nothing held, so the answer follows the ordinary path.
    if (prepared.outcome !== 'applied') return void run('');
    controller.dispatch({ type: 'patient.input_received', promptId: controller.focusNodeId() }, { ...target });
    runtime.heldReply?.timer?.cancel();
    const held: HeldReply = {
      id,
      phase: 'speak',
      attempts: 0,
      inflight: false,
      timer: null,
      go: () => undefined,
      valid: () => context(),
      open: () => {
        const c = controller.state.continuation;
        return runtime.heldReply === held && runtime.protocol === controller && !!c && c.id === id && !['applied', 'superseded'].includes(c.state);
      },
      end: () => {
        held.timer?.cancel();
        held.timer = null;
        // A record already released (dispose, replacement) must not re-arm anything.
        if (runtime.heldReply !== held) return;
        runtime.heldReply = null;
        this.replanFollowUp(runtime);
      },
    };
    runtime.heldReply = held;
    const settle = (state: 'delivered' | 'failed' | 'interrupted' | 'dropped', extra: { cause?: string; final?: boolean } = {}) =>
      controller.dispatch({ type: 'continuation.settled', id, state, ...extra });
    // A retry is never immediate: the person may be about to speak, and a failing channel needs a moment.
    const later = () => {
      held.timer?.cancel();
      held.timer = this.clock.after(controller.state.interaction.profile.assistBudgetMs ?? 2000, () => {
        held.timer = null;
        held.go();
      });
    };
    held.go = () => {
      held.timer?.cancel();
      held.timer = null;
      if (!held.open()) return void held.end();
      if (!context()) {
        // A real change of context, checked even while a phrase is in flight: its late outcome is ignored.
        settle('dropped', { cause: 'context_changed' });
        return void held.end();
      }
      if (held.inflight) return;
      // The person has the floor, or a new intervention is being interpreted: the retry waits behind it.
      if (this.openTurns(runtime) > 0 || runtime.sttWait.size > 0 || runtime.classifying > 0) return later();
      if (held.phase === 'apply') {
        held.end();
        return void run(id);
      }
      if (held.attempts >= MAX_REPLY_ATTEMPTS) {
        // Bounded: the clinician is asked for something concrete; the candidate is kept and nothing advances.
        this.store.audit('system', 'protocol.continuation.exhausted', runtime.evaluation.id);
        settle('failed', { cause: 'reply_undeliverable', final: true });
        return void held.end();
      }
      held.attempts++;
      held.inflight = true;
      let once = false;
      void this.speakSupport(runtime, lead, false, {
        guard: this.guard(runtime, controller, target),
        settled: (r) => {
          if (once) return;
          once = true;
          held.inflight = false;
          this.store.audit('system', `protocol.continuation.${r.kind}${r.kind === 'delivered' && r.floor ? '_floor_taken' : ''}`, runtime.evaluation.id);
          if (!held.open()) return void held.end();
          if (!context()) {
            settle('dropped', { cause: 'context_changed' });
            return void held.end();
          }
          if (r.kind === 'delivered') {
            settle('delivered');
            held.phase = 'apply';
            return held.go();
          }
          // A gate that merely declined (the person speaking, a pause) is not a failed attempt.
          if (r.kind === 'dropped') held.attempts--;
          settle(r.kind === 'dropped' ? 'interrupted' : r.kind, r.cause ? { cause: r.cause } : r.kind === 'dropped' ? { cause: 'declined' } : {});
          later();
        },
      });
    };
    held.go();
  }
  /** A new intervention retires the old reply: its continuation is closed explicitly, never left competing. */
  private dropHeld(runtime: Runtime, cause: string) {
    const h = runtime.heldReply;
    const c = runtime.protocol;
    if (!h || !c) return;
    if (h.open()) c.dispatch({ type: 'continuation.settled', id: h.id, state: 'dropped', cause });
    this.store.audit('system', `protocol.held.${cause}`, runtime.evaluation.id);
    h.end();
  }
  /** Whether a held reply is still open (and drops the record when it no longer is). */
  private heldOpen(runtime: Runtime) {
    const h = runtime.heldReply;
    if (!h) return false;
    if (h.open() && h.valid()) return true;
    // Stale (another node, task, adaptation, pause): it is settled explicitly so it cannot count as interpretation.
    if (h.open()) h.go();
    else h.end();
    return false;
  }
  /** Context a deferred reply must still match when it is about to be used: nothing about the person's turn changed. */
  private guard(runtime: Runtime, controller: NonNullable<Runtime['protocol']>, ref: Ref, strict = true) {
    const focusId = controller.focusNodeId();
    const nonce = runtime.inputNonce;
    const assistNonce = runtime.assistNonce;
    return () =>
      runtime.protocol === controller &&
      runtime.inputNonce === nonce &&
      (!strict || runtime.assistNonce === assistNonce) &&
      runtime.evaluation.status === 'active' &&
      !terminal(runtime.evaluation.status) &&
      runtime.evaluation.assistantState !== 'error' &&
      runtime.evaluation.assistantState !== 'disconnected' &&
      controller.state.status !== 'paused' &&
      controller.state.visitId === ref.visitId &&
      controller.state.taskEpoch === ref.taskEpoch &&
      controller.state.interaction.interactionEpoch === ref.interactionEpoch &&
      controller.state.interaction.communicationRevision === ref.communicationRevision &&
      controller.focusNodeId() === focusId;
  }
  /** The wait for an answer resumes from now (or from the acknowledgement's delivery); an orphan question is re-asked. */
  private resumeWaiting(runtime: Runtime, controller: NonNullable<Runtime['protocol']>, ref: Ref, windowMs?: number) {
    // The person already answered: the held reply is resolved instead of waiting again for the original answer.
    if (this.heldOpen(runtime)) return void runtime.heldReply!.go();
    controller.dispatch(
      { type: 'patient.input_released', promptId: controller.focusNodeId(), ...(windowMs ? { windowMs } : {}) },
      { ...ref },
    );
    this.recoverIfOrphaned(runtime);
  }
  /** An open question with no window and nothing pending would wait forever: the assistant asks it again. */
  private recoverIfOrphaned(runtime: Runtime, lead?: string) {
    const c = runtime.protocol;
    if (!c || runtime.evaluation.status !== 'active' || runtime.holder || runtime.gap) return;
    if (this.heldOpen(runtime)) return void runtime.heldReply!.go();
    const s = c.state;
    if (s.status !== 'waiting_answer' || s.window || s.pendingUtterances.length) return;
    if (c.loaded.node(c.focusNodeId()).type === 'motor') return;
    // A granted wait is an explicit expiry: the recovery is planned for after it, never immediately.
    const g = runtime.grant;
    if (g && g.key === `${s.visitId}:${c.focusNodeId()}` && g.until > this.clock.now().getTime()) return void this.replanFollowUp(runtime);
    runtime.unpresented = null;
    c.dispatch({ type: 'assistant.recovery', promptId: c.focusNodeId(), ...(lead ? { lead } : {}) });
  }
  /** Speaks an already-generated natural LLM reply directly (single-pass flow) and resumes waiting once delivered. */
  private speakNaturalReply(
    runtime: Runtime,
    controller: NonNullable<Runtime['protocol']>,
    ref: Ref,
    reply: string,
    allowOverFloor = false,
  ) {
    if (runtime.evaluation.status !== 'active') return;
    const focusId = controller.focusNodeId();
    const focus = controller.loaded.node(focusId);
    const ok = this.guard(runtime, controller, ref, !allowOverFloor);
    if (!ok()) return;
    const done = recoveryOnly(() => {
      if (ok()) this.resumeWaiting(runtime, controller, ref);
    });
    if (controller.state.interaction.communicationSupport) {
      controller.dispatch({ type: 'patient.input_received', promptId: focusId }, { ...ref });
      return void this.speakCatalog(runtime, 'technical_neutral', false, { guard: ok, settled: done });
    }
    if (!controller.state.window) {
      runtime.unpresented = null;
      return void controller.dispatch({ type: 'assistant.recovery', promptId: focusId, lead: reply }, { ...ref });
    }
    const instruction = effectiveUtterance(controller, focus);
    const spoken = focus.type !== 'motor' && !/[?¿]/.test(reply) ? `${reply} ${shortQuestion(focus, instruction, false)}` : reply;
    controller.dispatch({ type: 'patient.input_received', promptId: focusId }, { ...ref });
    void this.speakSupport(runtime, spoken, false, { guard: ok, allowOverFloor, settled: done });
  }
  /** The person is never ignored: in conversational mode (`strictMode: false`) replies naturally and guides back to the step; in strict mode repeats verbatim. */
  private answerPatient(
    runtime: Runtime,
    controller: NonNullable<Runtime['protocol']>,
    instruction: string,
    text: string,
    ref: Ref,
    fallbackLead?: string,
  ) {
    const adapter = runtime.adapter;
    if (runtime.evaluation.status !== 'active') return;
    const focusId = controller.focusNodeId();
    const focus = controller.loaded.node(focusId);
    const strict = controller.loaded.strictMode(focusId);
    const fresh = this.guard(runtime, controller, ref);
    const profile = controller.state.interaction.profile;
    // Interpreting or helping is not silence from the person: the wait stays closed while this works.
    controller.dispatch({ type: 'patient.input_received', promptId: focusId }, { ...ref });
    let settled = false;
    let budget: { cancel(): void } | null = null;
    runtime.classifying++;
    const settle = (reply: string | null) => {
      if (settled) return;
      settled = true;
      runtime.classifying--;
      budget?.cancel();
      if (!fresh()) return;
      const deliver = () => {
        if (!fresh()) return;
        const done = recoveryOnly(() => this.resumeWaiting(runtime, controller, ref));
        // With communication support nothing may ask the person to speak or confirm: only a neutral phrase.
        if (controller.state.interaction.communicationSupport)
          return void this.speakCatalog(runtime, 'technical_neutral', false, { guard: fresh, settled: done });
        if (!reply) {
          if (fallbackLead)
            return void controller.dispatch({ type: 'patient.lateral', promptId: focusId, lead: fallbackLead }, { ...ref });
          // Local fallback: the assistant re-asks without counting a repetition the person never requested.
          runtime.unpresented = null;
          return void controller.dispatch({ type: 'assistant.recovery', promptId: focusId }, { ...ref });
        }
        if (!controller.state.window) {
          runtime.unpresented = null;
          return void controller.dispatch({ type: 'assistant.recovery', promptId: focusId, lead: reply }, { ...ref });
        }
        // Ensure a natural reply to a question/pain node always brings the person back to the pending question.
        const spoken =
          focus.type !== 'motor' && !/[?¿]/.test(reply)
            ? `${reply} ${shortQuestion(focus, instruction, controller.state.interaction.communicationSupport)}`
            : reply;
        void this.speakSupport(runtime, spoken, false, { guard: fresh, settled: done });
      };
      if (runtime.holder) {
        runtime.deferredResult = () => {
          if (fresh() && !runtime.holder) deliver();
        };
        return;
      }
      deliver();
    };
    if (strict || controller.state.interaction.communicationSupport || !isVoiceAdapter(adapter) || !hasProtocolVoice(adapter) || !adapter.assistProtocolTurn)
      return queueMicrotask(() => settle(null));
    const assistBudget = profile.assistBudgetMs ?? 15_000;
    budget = this.clock.after(assistBudget, () => settle(null));
    adapter
      .assistProtocolTurn({
        executionId: controller.state.id,
        visitId: ref.visitId,
        taskEpoch: ref.taskEpoch,
        instruction,
        text,
        budgetMs: assistBudget,
        ...this.assistContext(runtime, controller, focusId, text),
      })
      .then((reply) => settle(reply), () => settle(null));
  }
  /**
   * The person answered and also said something else. The answer is held as a candidate, the aside gets a short truthful
   * reply (never asking anything), and the answer is applied exactly once after that reply was delivered.
   */
  private answerWithAside(
    runtime: Runtime,
    controller: NonNullable<Runtime['protocol']>,
    ref: Ref,
    transcriptId: string,
    answer: Extract<Proposal, { intent: 'answer' }>,
    text: string,
    act: string,
    skipModel = false,
  ) {
    const focusId = controller.focusNodeId();
    const strict = controller.loaded.strictMode(focusId);
    // The candidate outlives the person speaking again: only a real change of context discards it.
    const fresh = this.guard(runtime, controller, ref, false);
    const adapter = runtime.adapter;
    const profile = controller.state.interaction.profile;
    const instruction = effectiveUtterance(controller, controller.loaded.node(focusId));
    const elliptical = answer.lateral === 'elliptical';
    // No reliable visual capability exists: about something the person was asked to look at, the truthful reply is local.
    const perceptual = elliptical && PERCEPTION.test(norm(instruction));
    if (elliptical) act = 'elliptical';
    // The same pure format check as everywhere else, before anything is held or acknowledged.
    if (controller.state.interaction.profile.dialoguePolicyVersion !== undefined && candidateFormat(controller.loaded.node(focusId), answer) === 'invalid_format')
      return void controller.dispatch({ type: 'patient.invalid_answer', promptId: focusId, reason: 'invalid_format', inputTurnId: transcriptId }, { ...ref });
    const candidate = {
      answerCode: answer.answerCode,
      ...(answer.numericValue !== undefined ? { numericValue: answer.numericValue } : {}),
      ...(answer.facts ? { facts: answer.facts } : {}),
    };
    const give = (continuationId = '') =>
      controller.dispatch(
        { type: 'patient.answer', promptId: focusId, ...candidate, ...(continuationId ? { continuationId } : {}), inputTurnId: transcriptId },
        { ...ref },
      );
    // Nothing is promised: where the model has nothing to say, a short fallback never invents data or policies.
    const fallback = perceptual
      ? 'Yo no puedo comprobarlo desde aquí.'
      : act === 'greeting' || act === 'courtesy'
        ? socialLead({ kind: 'greeting', greeted: true, rest: '' }, controller.state.assistantName)
        : act === 'comment'
          ? null
          : 'Disculpe, ahora no puedo atender eso.';
    controller.dispatch({ type: 'patient.input_received', promptId: focusId }, { ...ref });
    let settled = false;
    let budget: { cancel(): void } | null = null;
    runtime.classifying++;
    const finish = (reply: string | null) => {
      if (settled) return;
      settled = true;
      runtime.classifying--;
      budget?.cancel();
      if (!fresh()) return;
      // With communication support nothing is said that could ask for voice: the answer is simply applied.
      if (controller.state.interaction.communicationSupport) return void give();
      const spoken = reply ?? fallback;
      if (!spoken) return void give();
      this.store.audit('system', reply ? 'protocol.aside.answered' : 'protocol.aside.fallback', runtime.evaluation.id);
      this.continueAfter(runtime, controller, ref, transcriptId, candidate, spoken, give);
    };
    if (perceptual) this.store.audit('system', 'protocol.elliptical.local_reply', runtime.evaluation.id);
    if (strict || skipModel || perceptual || !isVoiceAdapter(adapter) || !hasProtocolVoice(adapter) || !adapter.assistProtocolTurn)
      return queueMicrotask(() => finish(null));
    const assistBudget = profile.assistBudgetMs ?? 6000;
    budget = this.clock.after(assistBudget, () => finish(null));
    adapter
      .assistProtocolTurn({
        executionId: controller.state.id,
        visitId: ref.visitId,
        taskEpoch: ref.taskEpoch,
        instruction,
        text,
        aside: true,
        budgetMs: assistBudget,
        ...this.assistContext(runtime, controller, focusId, text),
      })
      .then((reply) => finish(reply), () => finish(null));
  }
  private protocolHooks(runtime: Runtime) {
    const id = () => runtime.evaluation.id;
    // Output operations are chained: a new utterance never starts before the previous cut is confirmed.
    const failed = (utteranceId: string, cause: DeliveryFailure) => this.outcome(runtime, utteranceId, 'failed', cause);
    return {
      speak: (fx: Extract<Effect, { type: 'speak' }>) => {
        if (runtime.protocol) this.noteAssistantSpoke(runtime, runtime.protocol);
        // A new presentation supersedes any granted wait.
        if (fx.opensWindow) runtime.grant = null;
        // Questions and instructions outrank a supportive phrase that may still be playing.
        if (runtime.encourage.speaking) {
          runtime.encourage.speaking = null;
          this.cutPlayback(runtime);
          const a = runtime.adapter;
          if (isVoiceAdapter(a) && hasProtocolVoice(a) && runtime.mediaCloser)
            runtime.output = runtime.output.then(() => a.interruptOutput().then(() => true, () => false));
        }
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
        this.track(runtime, fx.utteranceId, 'protocol', fx.text.length);
        if (!runtime.mediaCloser) return void queueMicrotask(() => failed(fx.utteranceId, 'connection'));
        runtime.audioPending.add(fx.utteranceId);
        const state = runtime.protocol!.state;
        const revision = state.interaction.communicationRevision;
        // The narrator works while the pause elapses; its answer only counts inside the profile's budget.
        const bridge = fx.bridge && !runtime.lastWasReply ? this.narrate(runtime, adapter, fx) : null;
        runtime.output = runtime.output.then(async (ok) => {
          // An instruction queued before a cut, a pause or a step change must never be spoken afterwards.
          const live = runtime.protocol?.state;
          const own = runtime.deliveries.get(fx.utteranceId);
          if (!live || !live.pendingUtterances.includes(fx.utteranceId) || !runtime.mediaCloser || (own && own.state !== 'queued')) {
            runtime.audioPending.delete(fx.utteranceId);
            return ok;
          }
          if (!ok) {
            failed(fx.utteranceId, 'not_confirmed');
            return true;
          }
          // Text prepared under another adaptation is never played; the engine re-plans the step.
          if (live.interaction.communicationRevision !== revision) {
            runtime.audioPending.delete(fx.utteranceId);
            runtime.protocol?.dispatch({ type: 'presentation.interrupted', utteranceId: fx.utteranceId });
            if (runtime.protocol) this.recoverIfOrphaned(runtime);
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
          if (runtime.protocol!.state.interaction.communicationRevision !== revision) {
            runtime.audioPending.delete(fx.utteranceId);
            runtime.protocol?.dispatch({ type: 'presentation.interrupted', utteranceId: fx.utteranceId });
            if (runtime.protocol) this.recoverIfOrphaned(runtime);
            return true;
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
              // Adapted listening waits as long after every question as after an open one: slow speech is not an end.
              answerLength: tolerant(runtime.protocol!) ? 'open' : answerLengthOf(runtime.protocol!.loaded.node(fx.promptId)),
              quickTurn: !tolerant(runtime.protocol!) && quickTurnOf(runtime.protocol!.loaded.node(fx.promptId)),
            });
            this.accepted(runtime, fx.utteranceId);
            return true;
          } catch (error) {
            failed(fx.utteranceId, this.causeOf(error));
            return true;
          }
        });
      },
      invalidateInput: () => {
        // Stamps are kept: each stale one is rejected by its own epoch when its transcript arrives.
        runtime.inputNonce++;
        runtime.deferredResult = null;
        runtime.unpresented = null;
      },
      arm: (fx: Extract<Effect, { type: 'arm' }>) => {
        const now = this.clock.now().getTime();
        const c = runtime.protocol;
        const key = c ? `${c.state.visitId}:${fx.promptId}` : '';
        // A granted wait is an explicit expiry: nothing the engine asks for can be due before it.
        const floor = runtime.grant && runtime.grant.key === key ? runtime.grant.until : 0;
        runtime.needs.set(fx.kind, { kind: fx.kind, utteranceId: fx.utteranceId, promptId: fx.promptId, dueAt: Math.max(now + fx.ms, floor) });
      },
      cancelFollowUps: () => runtime.needs.clear(),
      cancelSpeech: () => {
        runtime.gap?.abort();
        this.cutPlayback(runtime);
        this.interruptOutput(runtime);
      },
      notify: (code: string) => this.store.audit('system', `protocol.${code}`, id()),
      stopActivity: () => this.store.audit('system', 'protocol.stop_activity', id()),
      changed: (execution: Evaluation['protocolExecution']) => {
        runtime.evaluation.protocolExecution = execution;
        this.syncVisionState(runtime);
        if (!terminal(runtime.evaluation.status)) this.publish(runtime);
        this.replanFollowUp(runtime);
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
    // A real patient turn (spoken or typed) supersedes any older in-flight classify/assist call.
    runtime.assistNonce++;
    runtime.deferredResult = null;
    const focus = controller.loaded.node(focusId);
    // Adapted listening: a closed answer the recognizer misheard («tre», «lune») is read as the word it clearly is.
    if (tolerant(controller)) {
      const resolved = resolveSoundAlikes(text, closedVocabulary(focus));
      if (resolved !== text) this.store.audit('system', 'protocol.sound_alike_resolved', runtime.evaluation.id);
      text = resolved;
    }
    const strict = controller.loaded.strictMode(focusId);
    const main = controller.loaded.node(controller.state.mainTaskId);
    const rd = this.syncRedirect(runtime, controller);
    rd.unansweredTurns++;
    this.armRedirectWatchdog(runtime, controller, ref);
    const confirmable =
      main.type === 'motor' && controller.state.motorStatus === 'waiting' && main.completionPolicy?.allowPatientConfirmation
        ? main
        : undefined;
    // The patient spoke before this question was ever presented: that input answers nothing that was asked.
    if (runtime.unpresented === focusId) {
      runtime.unpresented = null;
      this.store.audit('system', 'protocol.input_before_presentation', runtime.evaluation.id);
      const early = classifyAnswer(focus, text, confirmable, controller.state.assistantName);
      if (early.intent === 'withdrawal') return void controller.dispatch({ type: 'patient.withdrawal' }, { ...ref });
      // Nothing is scored; the assistant answers briefly and asks the question it never got to ask.
      return void this.answerPatient(runtime, controller, effectiveUtterance(controller, focus), text, ref);
    }
    // `technical`: the interpretation failed, nothing is known about the person. `invalid`: a determined attempt that is no valid answer.
    const policyOn = controller.state.interaction.profile.dialoguePolicyVersion !== undefined;
    const apply = (p: Proposal | { intent: 'unclear'; technical?: true; invalid?: 'invalid_format' | 'ambiguous' }) => {
      const target = { ...ref };
      switch (p.intent) {
        case 'answer': {
          rd.unclearStreak = 0;
          // Format is checked before any acknowledgement or held continuation; the reducer still defends the same rule.
          if (policyOn && candidateFormat(focus, p) === 'invalid_format') return apply({ intent: 'unclear', invalid: 'invalid_format' });
          const give = (quiet: boolean, continuationId = '') => {
            this.flushVisionExitObservation(runtime, controller, focusId, target);
            return controller.dispatch(
              {
                type: 'patient.answer',
                promptId: focusId,
                answerCode: p.answerCode,
                ...(p.numericValue !== undefined ? { numericValue: p.numericValue } : {}),
                ...(p.facts ? { facts: p.facts } : {}),
                ...(quiet ? { quiet: true } : {}),
                ...(continuationId ? { continuationId } : {}),
                inputTurnId: transcriptId,
              },
              target,
            );
          };
          // The reply to the remark comes first; the answer and its transition are applied once, after it is delivered.
          const name = controller.state.assistantName;
          const ack =
            p.lateral === 'tentative_day' && p.facts?.day
              ? dayAck(p.facts.day)
              : p.lateral === 'confirmation'
                ? noted(p.facts?.day ?? p.numericValue)
                : null;
          const lead = ack ?? (p.lateral === 'social' ? socialLead(socialAct(text, name, asksWellbeing(focus.utterance)) ?? { kind: 'ask', greeted: false, rest: '' }, name) : null);
          if (!lead) return give(false);
          const candidate = { answerCode: p.answerCode, ...(p.numericValue !== undefined ? { numericValue: p.numericValue } : {}), ...(p.facts ? { facts: p.facts } : {}) };
          return void this.continueAfter(runtime, controller, target, transcriptId, candidate, lead, (cid) => give(!!ack, cid));
        }
        case 'social':
        case 'hint_request': {
          rd.unclearStreak = 0;
          const lead = p.intent === 'hint_request' ? HINT_LEAD : socialLead(socialAct(text, controller.state.assistantName, asksWellbeing(focus.utterance)) ?? { kind: 'greeting', greeted: true, rest: '' }, controller.state.assistantName);
          this.store.audit('system', `protocol.lateral.${p.intent}`, runtime.evaluation.id);
          // In conversational mode (`strictMode: false`), social turns can receive a natural reply while keeping the local phrase as fallback.
          if (p.intent === 'social' && !strict && !controller.state.interaction.communicationSupport && isVoiceAdapter(runtime.adapter) && hasProtocolVoice(runtime.adapter) && runtime.adapter.assistProtocolTurn)
            return void this.answerPatient(runtime, controller, effectiveUtterance(controller, focus), text, target, lead);
          return controller.dispatch({ type: 'patient.lateral', promptId: focusId, lead }, target);
        }
        case 'repeat_requested':
          rd.unclearStreak = 0;
          return controller.dispatch({ type: 'patient.repeat_requested', promptId: focusId }, target);
        case 'completion_claimed':
          rd.unclearStreak = 0;
          // A declaration ends the wait for the action where the definition allows it; it is never an observation.
          return confirmable
            ? controller.dispatch({ type: 'patient.task_confirmed', inputTurnId: transcriptId }, target)
            : this.claimedWithoutConfirmation(runtime, controller, target);
        case 'time_requested':
          rd.unclearStreak = 0;
          controller.dispatch({ type: 'patient.time_requested' }, target);
          {
            const ok = this.guard(runtime, controller, target);
            // The extra wait is counted from the delivery of the acknowledgement, not from its request.
            void this.speakCatalog(runtime, 'time_grant', false, {
              guard: ok,
              settled: (r) => {
                // Only a delivered acknowledgement starts the extra wait; otherwise the existing recovery takes over.
                if (!ok()) return;
                if (r.kind !== 'delivered' || r.floor) return void (r.floor ? undefined : this.recoverIfOrphaned(runtime));
                const ms = controller.state.interaction.profile.timeGrantMs;
                // The extra wait counts from here, the delivery of the acknowledgement; it is no repetition or mark.
                if (ms) runtime.grant = { until: this.clock.now().getTime() + ms, key: `${controller.state.visitId}:${controller.focusNodeId()}` };
                this.resumeWaiting(runtime, controller, target, ms);
                this.replanFollowUp(runtime);
              },
            });
          }
          return;
        case 'control_attempt':
          {
            const out = controller.dispatch({ type: 'patient.control_attempt' }, target);
            // The reply exists only for an applicable event, and it navigates nothing.
            if (out.outcome === 'applied') void this.speakCatalog(runtime, 'completion_ack', false, { guard: this.guard(runtime, controller, target) });
            return out;
          }
        case 'withdrawal':
          rd.unclearStreak = 0;
          return controller.dispatch({ type: 'patient.withdrawal' }, target);
        default: {
          // Only an attempt determined to be an answer in an invalid format consumes one; an unresolved or technical turn never does.
          if ('invalid' in p && p.invalid && focus.type === 'pain' && controller.state.interaction.profile.dialoguePolicyVersion !== undefined) {
            rd.unclearStreak = 0;
            return controller.dispatch({ type: 'patient.invalid_answer', promptId: focusId, reason: p.invalid, inputTurnId: transcriptId }, target);
          }
          // Heard but not understood (a failed interpretation says nothing about the person).
          if (!('technical' in p && p.technical) && this.unclearHeard(runtime, controller, transcriptId))
            return void this.notUnderstood(runtime, controller, target);
          rd.unclearStreak++;
          // Two or more consecutive unclear/incoherent turns: redirect immediately and calmly instead of looping.
          if (rd.unclearStreak >= 2) {
            return void this.redirectPatient(runtime, controller, target, 'unclear_streak');
          }
          const out = controller.dispatch(
            { type: 'patient.unclear', ...('technical' in p ? { technical: true } : {}) },
            target,
          );
          this.answerPatient(runtime, controller, effectiveUtterance(controller, focus), text, target);
          return out;
        }
      }
    };
    const first = classifyAnswer(focus, text, confirmable, controller.state.assistantName);
    const adapter = runtime.adapter;
    // A reply with a candidate is still pending: the new turn resolves it explicitly, never leaving two competing.
    const pending = controller.state.continuation;
    if (this.heldOpen(runtime) && pending && !['applied', 'superseded'].includes(pending.state)) {
      const carry = pending.candidate;
      if (first.intent === 'answer' || first.intent === 'withdrawal' || first.intent === 'control_attempt' || first.intent === 'repeat_requested' || first.intent === 'time_requested' || first.intent === 'completion_claimed')
        // A new answer (or a control) replaces the candidate on purpose; the explicit cause is audited.
        this.dropHeld(runtime, first.intent === 'answer' ? 'replaced' : 'new_intervention');
      else {
        // A remark with no new answer: the candidate is kept and the new intervention is attended first.
        this.dropHeld(runtime, 'carried');
        return void this.answerWithAside(runtime, controller, ref, transcriptId, { intent: 'answer', ...carry }, text, 'question');
      }
    }
    // The model only proposes, and only among the verbal alternatives of this node.
    const allowed = Object.fromEntries(
      focus.branches
        .filter((b) => ['answer', 'clarify'].includes(b.trigger) && b.evidence !== 'vision' && !b.placeholder)
        .map((b) => [b.id, b.description]),
    );
    const otherAct = hasOtherAct(focus, text);
    const elaboration = !strict && hasElaboration(focus, text);
    const clarification = isClarificationRequest(text);
    const unreadable = isLikelyUnreadable(text);
    // Several numbers are an ambiguous attempt only when nothing suggests they belong to a question («¿entre tres y cuatro?»).
    if (first.intent === 'unclear' && !otherAct && !clarification && !unreadable && ambiguousNumber(focus, text)) return void apply({ intent: 'unclear', invalid: 'ambiguous' });
    // Explicit clarification request («No te entiendo») is always coherent: re-explain simply, never treat as gibberish.
    if (!strict && first.intent === 'unclear' && clarification && !unreadable && isVoiceAdapter(adapter) && hasProtocolVoice(adapter) && adapter.assistProtocolTurn) {
      rd.unclearStreak = 0;
      return void this.answerPatient(runtime, controller, effectiveUtterance(controller, focus), text, ref);
    }
    // In conversational mode (`strictMode: false`), catch-all branches (other/any/no_or_other without explicit «no») and
    // out-of-range pain answers («doce por lo menos», «8 y tú?») go through the unified LLM pass for empathy and relevance.
    // With adapted listening any attempt at an open question is the answer: its coherence is not judged.
    const genericNeedsLlm = !strict && !tolerant(controller) && first.intent === 'answer' && first.genericBranch === true;
    // Anti-starvation: if 2+ patient turns piled up without any assistant response (e.g., nonstop rambling, background chatter
    // or rapid VAD cuts — including open catch-all steps), redirect immediately instead of cancelling slow LLM calls repeatedly.
    if ((first.intent === 'unclear' || genericNeedsLlm || unreadable) && !clarification && rd.unansweredTurns >= 2) {
      rd.unclearStreak++;
      return void this.redirectPatient(runtime, controller, ref, 'starved');
    }
    // Single-LLM fast path in conversational mode: a multi-word coherent question on a pain node with zero numbers cannot be a numeric answer,
    // so skip the redundant classifier LLM call and answer directly (halves response latency).
    const wordsCount = norm(text).split(' ').filter(Boolean).length;
    if (
      !strict &&
      first.intent === 'unclear' &&
      !unreadable &&
      focus.type === 'pain' &&
      otherAct &&
      wordsCount >= 3 &&
      numbersIn(text).length === 0 &&
      isVoiceAdapter(adapter) &&
      hasProtocolVoice(adapter) &&
      adapter.assistProtocolTurn
    ) {
      rd.unclearStreak = 0;
      return void this.answerPatient(runtime, controller, effectiveUtterance(controller, focus), text, ref);
    }
    const invalidWithAside =
      !strict &&
      first.intent === 'answer' &&
      policyOn &&
      candidateFormat(focus, first) === 'invalid_format' &&
      (focus.type === 'pain' || otherAct || !!first.lateral);
    // A candidate with another act pending is held while that act is interpreted; a pure answer keeps the fast path.
    // A recognized local act (greeting, «¿es correcto?») does not cover a further question in the same turn.
    const residual = first.intent === 'answer' && first.lateral ? residualAct(focus, text, controller.state.assistantName) : null;
    const held =
      !strict &&
      !genericNeedsLlm &&
      first.intent === 'answer' &&
      ((!first.lateral && (otherAct || elaboration)) || residual !== null) &&
      (!policyOn || candidateFormat(focus, first) === 'ok')
        ? first
        : null;
    // The aside is interpreted from what the local act left over, so it is not answered twice.
    const asideText = residual ?? text;
    if (!hasProtocolVoice(adapter) || Object.keys(allowed).length === 0) {
      if (held) return void this.answerWithAside(runtime, controller, ref, transcriptId, held, asideText, elaboration ? 'comment' : 'question', true);
      return void apply(first);
    }
    if (!held && !genericNeedsLlm && !invalidWithAside && first.intent !== 'unclear') return void apply(first);
    // With a candidate in hand or unreadable speech that needs an immediate redirect, stray speech starts do not silently starve it.
    const fresh = this.guard(runtime, controller, ref, !held && !unreadable);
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
    // Interpreting has its own budget; past it the local fallback answers and the late result is discarded.
    let decided = false;
    runtime.classifying++;
    const decide = (fn: () => void, deferrable = true) => {
      if (decided) return;
      decided = true;
      runtime.classifying--;
      budget.cancel();
      if (!fresh()) return;
      if (runtime.holder) {
        if (!deferrable) return;
        // An unconfirmed mic burst is open: never speak over real speech, but do not discard a valid
        // classification if the burst turns out to be empty background noise (`turn-empty`).
        runtime.deferredResult = () => {
          if (fresh() && !runtime.holder) fn();
        };
        return;
      }
      fn();
    };
    // A failed interpretation never discards a held candidate, and never blindly advances an open catch-all branch
    // (random background chatter must not close «¿Cómo se encuentra hoy?» on LLM timeout or contract error).
    const fail = () =>
      held
        ? void this.answerWithAside(runtime, controller, ref, transcriptId, held, asideText, elaboration ? 'comment' : 'question', true)
        : invalidWithAside && first.intent === 'answer'
          ? void apply(first)
          : apply({ intent: 'unclear', technical: true });
    const classifyBudget = controller.state.interaction.profile.classifyBudgetMs ?? 15_000;
    const budget = this.clock.after(classifyBudget, () => decide(fail, false));
    void adapter
      .classifyProtocolAnswer({
        executionId: controller.state.id,
        visitId: ref.visitId,
        taskEpoch: ref.taskEpoch,
        transcriptId,
        taskId: focusId,
        question: effectiveUtterance(controller, focus),
        allowedAnswers: allowed,
        facts: {
          fechaReferencia: controller.state.referenceDate,
          ...(expected ? { respuestaEsperada: expected } : {}),
          ...(tolerant(controller) ? { habla: TOLERANT_FACT } : {}),
        },
        text,
        budgetMs: classifyBudget,
        ...(!strict ? this.assistContext(runtime, controller, focusId, text) : {}),
      })
      .then((out) =>
        decide(() => {
          if (out.taskId !== focusId || out.visitId !== ref.visitId || out.taskEpoch !== ref.taskEpoch)
            return void fail();
          // A model that broke its contract says nothing about the person: technical recovery, no attempt.
          const status = out.status ?? (out.intent === 'unclear' ? 'unresolved' : 'ok');
          const act = out.act ?? 'none';
          const llmReply = !strict && typeof out.reply === 'string' && out.reply.trim() ? out.reply.trim() : null;
          const aside = ['question', 'clarification', 'comment', 'identity', 'courtesy', 'greeting'].includes(act);
          if (held) {
            if (out.intent === 'withdrawal' || out.intent === 'control_attempt') return void apply({ intent: out.intent } as Proposal);
            if (llmReply && !controller.state.interaction.communicationSupport) {
              const candidate = {
                answerCode: held.answerCode,
                ...(held.numericValue !== undefined ? { numericValue: held.numericValue } : {}),
                ...(held.facts ? { facts: held.facts } : {}),
              };
              this.store.audit('system', 'protocol.aside.unified', runtime.evaluation.id);
              return void this.continueAfter(runtime, controller, ref, transcriptId, candidate, llmReply, (cid) => {
                this.flushVisionExitObservation(runtime, controller, focusId, { ...ref });
                return controller.dispatch(
                  { type: 'patient.answer', promptId: focusId, ...candidate, quiet: true, ...(cid ? { continuationId: cid } : {}), inputTurnId: transcriptId },
                  { ...ref },
                );
              });
            }
            // The local candidate is already valid: only the aside was uncertain, never the answer.
            if (status !== 'ok' || aside || residual !== null || elaboration)
              return void this.answerWithAside(
                runtime,
                controller,
                ref,
                transcriptId,
                held,
                asideText,
                aside ? act : elaboration ? 'comment' : 'question',
                status !== 'ok',
              );
            return void apply(held);
          }
          if (status === 'technical_error') {
            if (invalidWithAside) return void apply(first);
            return void apply({ intent: 'unclear', technical: true });
          }
          // Unreadable / incoherent speech: redirect immediately (may interrupt over floor) and track streak.
          if (act === 'incoherent' || (unreadable && out.intent !== 'answer')) {
            if (this.unclearHeard(runtime, controller, transcriptId)) return void this.notUnderstood(runtime, controller, ref);
            rd.unclearStreak++;
            if (rd.unclearStreak >= 3) controller.dispatch({ type: 'patient.unclear' }, { ...ref });
            if (llmReply) return void this.speakNaturalReply(runtime, controller, ref, llmReply, true);
            return void this.redirectPatient(runtime, controller, ref, 'unclear_streak');
          }
          // The model never completes a physical step: an ambiguous «ya está» is left to the clinician.
          if (out.needsReview || out.intent === 'unclear' || out.intent === 'completion_claimed') {
            // Out-of-range pain answer (e.g., «8 y tú?»): keep exact invalid-attempt policy while speaking the LLM's natural reply.
            if (out.candidate === 'invalid_format' || invalidWithAside) {
              if (focus.type === 'pain' && policyOn) {
                rd.unclearStreak = 0;
                const cand =
                  out.numericValue ??
                  (first.intent === 'answer' ? first.numericValue ?? null : null);
                return void controller.dispatch(
                  {
                    type: 'patient.invalid_answer',
                    promptId: focusId,
                    reason: cand !== null && (!Number.isInteger(cand) || cand < 0 || cand > 5) ? 'out_of_range' : 'invalid_format',
                    candidate: cand,
                    inputTurnId: transcriptId,
                    ...(llmReply ? { reply: llmReply } : {}),
                  },
                  { ...ref },
                );
              }
              return void apply({ intent: 'unclear', invalid: 'invalid_format' });
            }
            // In conversational mode (`strictMode: false`), a question or comment gets a natural reply in one pass when available.
            if (aside) {
              rd.unclearStreak = 0;
              if (!strict) {
                if (llmReply) return void this.speakNaturalReply(runtime, controller, ref, llmReply);
                return void this.answerPatient(runtime, controller, effectiveUtterance(controller, focus), text, ref);
              }
              if (['greeting', 'courtesy', 'identity'].includes(act)) return void apply({ intent: 'social' });
            }
            const other = otherWordAnswer(focus, text);
            if (other) return void apply(other);
            if (act === 'hint') return void apply({ intent: 'hint_request' });
            if (act === 'time') return void apply({ intent: 'time_requested' });
            if (act === 'repetition') return void apply({ intent: 'repeat_requested' });
            if (this.unclearHeard(runtime, controller, transcriptId)) return void this.notUnderstood(runtime, controller, ref);
            if (!strict && llmReply) {
              rd.unclearStreak++;
              if (rd.unclearStreak >= 3) controller.dispatch({ type: 'patient.unclear' }, { ...ref });
              return void this.speakNaturalReply(runtime, controller, ref, llmReply, true);
            }
            return void apply({ intent: 'unclear' });
          }
          if (out.intent === 'answer') {
            if (!out.answerCode || !(out.answerCode in allowed)) return void apply({ intent: 'unclear', technical: true });
            const answer: Extract<Proposal, { intent: 'answer' }> = {
              intent: 'answer',
              answerCode: out.answerCode,
              ...(out.numericValue !== null ? { numericValue: out.numericValue } : {}),
              ...(first.intent === 'answer' && first.facts ? { facts: first.facts } : {}),
            };
            if (policyOn && candidateFormat(focus, answer) === 'invalid_format') {
              if (focus.type === 'pain') {
                rd.unclearStreak = 0;
                return void controller.dispatch(
                  {
                    type: 'patient.invalid_answer',
                    promptId: focusId,
                    reason: 'out_of_range',
                    candidate: answer.numericValue ?? null,
                    inputTurnId: transcriptId,
                    ...(llmReply ? { reply: llmReply } : {}),
                  },
                  { ...ref },
                );
              }
              return void apply({ intent: 'unclear', invalid: 'invalid_format' });
            }
            // Unified single-pass natural reply alongside a valid answer (aside or warm acknowledgement).
            if (!strict && llmReply && !controller.state.interaction.communicationSupport) {
              rd.unclearStreak = 0;
              const candidate = {
                answerCode: answer.answerCode,
                ...(answer.numericValue !== undefined ? { numericValue: answer.numericValue } : {}),
                ...(answer.facts ? { facts: answer.facts } : {}),
              };
              this.store.audit('system', 'protocol.answer.unified_reply', runtime.evaluation.id);
              return void this.continueAfter(runtime, controller, ref, transcriptId, candidate, llmReply, (cid) => {
                this.flushVisionExitObservation(runtime, controller, focusId, { ...ref });
                return controller.dispatch(
                  { type: 'patient.answer', promptId: focusId, ...candidate, quiet: true, ...(cid ? { continuationId: cid } : {}), inputTurnId: transcriptId },
                  { ...ref },
                );
              });
            }
            // Fallback when model returned aside without a unified reply.
            if (aside && !strict) return void this.answerWithAside(runtime, controller, ref, transcriptId, answer, text, act);
            return void apply(answer);
          }
          apply({ intent: out.intent } as Proposal);
        }),
      )
      // A provider failure is never evidence about the patient.
      .catch(() => decide(fail, false));
  }
  /** Therapist control of the walkthrough; Node stays the only authority on navigation. */
  protocolControl(id: string, body: unknown): ProtocolPublicState {
    const runtime = this.runtime(id);
    if (!runtime.protocol) throw new AppError(409, 'Esta sesión no usa un protocolo guiado.');
    if (runtime.evaluation.status !== 'active') throw new AppError(409, 'La sesión no está activa.');
    const before = runtime.protocol.state;
    const prevNodeId = before.mainTaskId;
    const prevVisitId = before.visitId;
    const prevDialogueStatus = before.dialogueStatus;
    const prevNode = runtime.protocol.loaded.node(prevNodeId);
    runtime.inputNonce++;
    runtime.queuedTranscripts = [];
    const result = runtime.protocol.control(body);
    if (this.mqtt && typeof body === 'object' && body !== null) {
      const action = (body as { action?: unknown }).action;
      const code = typeof (body as { code?: unknown }).code === 'string' ? (body as { code: string }).code : undefined;
      if (
        (action === 'next' && (prevNode.type === 'motor' || !!code)) ||
        action === 'simulate-outcome' ||
        action === 'simulate-milestone'
      ) {
        const spec = NODE_VISION_SPECS[prevNodeId];
        const phase =
          spec && spec.postMilestonePhase && prevDialogueStatus !== 'not_started'
            ? spec.postMilestonePhase
            : (spec?.primaryPhase ?? prevNodeId);
        const opt = code ? findMotorOutcome(prevNode, code) : undefined;
        const outcomeCode =
          code ?? (prevNode.type === 'motor' ? `${prevNodeId}.ok` : `${prevNodeId}.skipped`);
        const outcomeLabel =
          opt?.label ??
          (action === 'simulate-milestone'
            ? (runtime.protocol.loaded.dual(prevNodeId)?.triggerLabel ?? outcomeCode)
            : prevNode.type === 'motor'
              ? 'Actividad física marcada como realizada'
              : 'Pregunta omitida por la terapeuta');
        const outcomeResult =
          action === 'simulate-milestone'
            ? 'milestone'
            : (opt?.result ?? (prevNode.type === 'motor' ? 'completed' : 'skipped'));
        this.mqtt.publishOutcome({
          version: 1,
          evaluationId: id,
          phase,
          nodeId: prevNodeId,
          visitId: prevVisitId,
          action,
          outcomeCode,
          outcomeLabel,
          result: outcomeResult,
          source: 'wizard_of_oz',
          nextNodeId: result.execution.status === 'finished' ? null : result.execution.mainTaskId,
          time: this.clock.now().toISOString(),
        });
      }
    }
    return result;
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
      loaded = loadDefinitionFor(execution);
      if (!matchesDefinition(loaded, execution)) loaded = null;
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
    runtime.turns.clear();
    this.cancelAllSttWaits(runtime);
    runtime.redirect.timer?.cancel();
    runtime.redirect.timer = null;
    runtime.timedOut.clear();
    runtime.holder = null;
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
  /**
   * The browser's recording `recordingId` of this activation began `pcmOffsetMs` before the first audio sample it
   * sent to the voice service: the voice segments of this media connection can be placed on that recording.
   */
  linkRecording(id: string, recordingId: string, pcmOffsetMs: number) {
    const runtime = this.running.get(id);
    if (!runtime?.evaluation.recordAudio || !isVoiceAdapter(runtime.adapter)) return;
    const connectionId = runtime.adapter.mediaConnectionId;
    if (connectionId) this.voiceTimeline.link(id, recordingId, connectionId, pcmOffsetMs);
  }
  /** The therapist asks to learn the patient's voice again (someone else's voice was learned, or it changed). */
  async relearnVoice(id: string, actor: string) {
    const runtime = this.runtime(id);
    const e = runtime.evaluation;
    if (terminal(e.status)) throw new AppError(409, 'La sesión ya está cerrada.');
    const adapter = runtime.adapter;
    if (!isVoiceAdapter(adapter) || !adapter.resetVoiceProfile || !e.voiceProfile)
      throw new AppError(409, 'La separación de voces no está disponible en esta sesión.');
    let snapshot;
    try {
      snapshot = await adapter.resetVoiceProfile();
    } catch (error) {
      if (error instanceof ConversationError && error.code === 'NOT_SUPPORTED')
        throw new AppError(409, 'El servicio de voz no tiene activada la separación de voces.');
      throw new AppError(502, 'No se pudo pedir al servicio de voz que vuelva a aprender la voz.');
    }
    e.voiceProfile = { ...snapshot, at: new Date().toISOString() };
    this.store.audit(actor, 'voice_profile.relearn', id);
    this.publish(runtime);
    return this.get(id);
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
    this.replanFollowUp(runtime);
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
    if (!runtime) return;
    // A late confirmation of a settled or replaced utterance is discarded by its ledger entry.
    if (this.outcome(runtime, turnId, 'delivered') !== 'untracked') return;
    runtime.audioPending.delete(turnId);
    runtime.paceAnchor = this.clock.now().getTime();
    runtime.protocol?.dispatch({ type: 'presentation.delivered', utteranceId: turnId });
  }
  /** Ledger of utterance deliveries: one terminal outcome each, with its own timers and callbacks. */
  private track(runtime: Runtime, id: string, kind: Delivery['kind'], chars: number) {
    runtime.deliveries.set(id, { kind, state: 'queued', chars, timer: null });
    if (runtime.deliveries.size > 64) {
      const [oldId, old] = runtime.deliveries.entries().next().value!;
      old.timer?.cancel();
      runtime.deliveries.delete(oldId);
    }
  }
  private clearDeliveries(runtime: Runtime) {
    for (const d of runtime.deliveries.values()) d.timer?.cancel();
    runtime.deliveries.clear();
    // Nothing will ever report these phrases: each waiter learns it was dropped instead of waiting forever.
    const waiting = [...runtime.supportDone.values()];
    runtime.supportDone.clear();
    for (const settled of waiting) settled({ kind: 'dropped', floor: false });
  }
  private deliveryTimer(runtime: Runtime, id: string, ms: number) {
    const d = runtime.deliveries.get(id);
    if (!d) return;
    d.timer?.cancel();
    d.timer = this.clock.after(ms, () => {
      if (runtime.evaluation.status !== 'active') return;
      this.outcome(runtime, id, 'failed', 'timeout', true);
    });
  }
  private deliveryBudget(runtime: Runtime) {
    return runtime.protocol?.state.interaction.profile.deliveryTimeoutMs ?? 20_000;
  }
  /** Python accepted the speech: playback must begin within the technical budget, or it did not reach the person. */
  private accepted(runtime: Runtime, id: string) {
    const d = runtime.deliveries.get(id);
    if (!d || d.state !== 'queued') return;
    d.state = 'accepted';
    this.deliveryTimer(runtime, id, this.deliveryBudget(runtime));
  }
  private onPlayback(runtime: Runtime, event: Extract<AdapterEvent, { type: 'playback' }>) {
    if (this.stale(runtime, event.generation)) return;
    const d = runtime.deliveries.get(event.utteranceId);
    if (!d || SETTLED.includes(d.state)) return;
    if (event.phase === 'begin' && (d.state === 'queued' || d.state === 'accepted')) {
      d.state = 'playing';
      // Expected duration plus the technical budget for the browser's drain confirmation.
      this.deliveryTimer(runtime, event.utteranceId, Math.min(90_000, d.chars * 90) + this.deliveryBudget(runtime));
    } else if (event.phase === 'end' && d.state === 'playing') d.state = 'sent';
  }
  private causeOf(error: unknown): DeliveryFailure {
    const code = error instanceof ConversationError ? error.code : '';
    if (/TTS/.test(code)) return 'tts';
    if (/^(SERVICE|NETWORK|UNAVAILABLE|CONTINUITY|TIMEOUT|MEDIA)/.test(code)) return 'connection';
    return 'rejected';
  }
  private interruptOutput(runtime: Runtime) {
    const adapter = runtime.adapter;
    if (!isVoiceAdapter(adapter) || !hasProtocolVoice(adapter) || !runtime.mediaCloser) return;
    runtime.output = runtime.output.then(() =>
      adapter.interruptOutput().then(
        () => true,
        () => {
          this.store.audit('system', 'protocol.cancel_unconfirmed', runtime.evaluation.id);
          return false;
        },
      ),
    );
  }
  /**
   * The only place an utterance gets its outcome. A settled utterance ignores anything later; a failed one keeps its
   * chat text and is marked with the technical cause; the engine hears about it exactly once.
   */
  private outcome(
    runtime: Runtime,
    id: string,
    result: 'delivered' | 'interrupted' | 'failed',
    cause?: DeliveryFailure,
    cut = false,
  ): 'done' | 'duplicate' | 'untracked' {
    const d = runtime.deliveries.get(id);
    if (!d) return 'untracked';
    if (SETTLED.includes(d.state)) return 'duplicate';
    d.timer?.cancel();
    d.timer = null;
    d.state = result;
    runtime.audioPending.delete(id);
    if (result === 'failed') {
      const shown = this.assistantMessage(runtime, id);
      if (shown) shown.audioFailure = cause ?? 'rejected';
      this.store.audit('system', `protocol.delivery_failed.${cause ?? 'rejected'}`, runtime.evaluation.id);
    }
    if (cut) {
      this.cutPlayback(runtime);
      this.interruptOutput(runtime);
    }
    const enc = runtime.encourage;
    if (d.kind === 'support') {
      if (enc.speaking === id) enc.speaking = null;
      enc.since = this.clock.now().getTime();
      const settled = runtime.supportDone.get(id);
      runtime.supportDone.delete(id);
      // The real outcome, once; each consumer decides what it may do with it.
      settled?.({ kind: result, ...(cause ? { cause } : {}), floor: this.openTurns(runtime) > 0 });
      this.replanFollowUp(runtime);
    } else if (runtime.protocol) {
      if (result === 'delivered') {
        runtime.paceAnchor = this.clock.now().getTime();
        enc.since = runtime.paceAnchor;
      }
      runtime.protocol.dispatch(
        result === 'failed'
          ? { type: 'presentation.failed', utteranceId: id, ...(cause ? { cause } : {}) }
          : { type: result === 'delivered' ? 'presentation.delivered' : 'presentation.interrupted', utteranceId: id },
      );
      if (result === 'delivered') this.drainQueuedTranscripts(runtime);
    }
    this.publish(runtime);
    return 'done';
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
    const notify: Array<(r: SupportResult) => void> = [];
    const orphaned: string[] = [];
    for (const [id, d] of runtime.deliveries) {
      if (SETTLED.includes(d.state)) continue;
      d.timer?.cancel();
      d.timer = null;
      d.state = 'interrupted';
      if (d.kind !== 'support') {
        orphaned.push(id);
        continue;
      }
      if (runtime.encourage.speaking === id) runtime.encourage.speaking = null;
      const settled = runtime.supportDone.get(id);
      if (!settled) continue;
      runtime.supportDone.delete(id);
      notify.push(settled);
    }
    // Each waiter hears its single outcome, but after the caller has invalidated its context and outside this walk.
    if (notify.length) queueMicrotask(() => notify.forEach((fn) => fn({ kind: 'interrupted', floor: false })));
    // The engine hears once about each cut protocol utterance (the registry already closed it, so a late event is a duplicate).
    // A caller that suspended or navigated has already cleared it: the engine rejects it as unknown, which is harmless.
    if (orphaned.length)
      queueMicrotask(() => {
        for (const id of orphaned) {
          if (!runtime.protocol?.state.pendingUtterances.includes(id)) continue;
          this.store.audit('system', 'protocol.delivery_cut_reconciled', runtime.evaluation.id);
          runtime.protocol.dispatch({ type: 'presentation.interrupted', utteranceId: id });
        }
      });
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
    // A cut utterance never drains; the engine must not wait for it, and a late confirmation is ignored.
    if (this.outcome(runtime, event.turnId, 'interrupted') === 'untracked')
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
    runtime.turns.clear();
    this.cancelAllSttWaits(runtime);
    runtime.redirect.timer?.cancel();
    runtime.redirect.timer = null;
    runtime.timedOut.clear();
    runtime.holder = null;
    runtime.protocol?.dispatch({ type: 'session.suspended', reason: 'media' });
    runtime.evaluation.captureState = capture;
    runtime.evaluation.playbackState = 'idle';
    try {
      closer?.(reason);
    } catch {
      // Closing an already broken socket must not block the control flow.
    }
  }
  /** Closes an input turn once; the latest remaining open turn (if any) keeps the floor. */
  /**
   * Keeps the numbers of how one turn was spoken, tied to the step where the turn began. The transcript is
   * reduced here to counts (words, syllables, fillers, repetitions); only the open answers feed the lexical
   * diversity, whose last words stay in memory and are never stored.
   */
  private speechRecord(runtime: Runtime): SpeechRecord {
    return (runtime.evaluation.speech ??= { schemaVersion: 1, turns: [], dropped: 0, lexical: { window: MATTR_WINDOW, windows: 0, ttrSum: 0, tokens: 0 } });
  }
  /**
   * `speaker` is whose voice the turn was (SPEAKER_SEPARATION). A turn entirely in another voice (a clinician in the
   * room) is left out of every speech measure and marker; it is only remembered by id, so the report can leave out
   * what the protocol made of it. In a turn where another voice also spoke, the voice service already measured the
   * patient's segments only, but the words cannot be split: the text is not counted.
   */
  private recordSpeech(
    runtime: Runtime,
    speech: SpeechSummary | undefined,
    text: string | null,
    stamp: Stamp | undefined,
    turnId: string,
    speaker?: TurnSpeaker,
  ) {
    if (speaker === 'other') {
      const list = (this.speechRecord(runtime).otherVoice ??= []);
      if (list.length < OTHER_VOICE_MAX && !list.includes(turnId)) list.push(turnId);
      return;
    }
    if (!speech) return;
    const record = this.speechRecord(runtime);
    const otherVoice = speaker === 'mixed';
    const counted = otherVoice ? null : text;
    let node: ReturnType<NonNullable<Runtime['protocol']>['loaded']['node']> | null = null;
    try {
      node = stamp && runtime.protocol ? runtime.protocol.loaded.node(stamp.focus) : null;
    } catch {
      node = null;
    }
    const answerLength = node ? answerLengthOf(node) : null;
    const turn: SpeechTurn = {
      nodeId: node?.id ?? null,
      nodeType: node?.type ?? null,
      answerLength,
      memory: node ? isMemoryNode(node) : false,
      at: new Date().toISOString(),
      transcribed: text !== null,
      acoustic: speech,
      text: counted === null ? null : measureText(counted),
      ...(otherVoice ? { otherVoice: true } : {}),
    };
    if (record.turns.length < SPEECH_TURNS_MAX) record.turns.push(turn);
    else record.dropped++;
    // How it sounded, before what it said is interpreted: adapted listening may already apply to this very turn.
    this.noteDifficulty(
      runtime,
      turnId,
      turnMarkers({ acoustic: speech, text: turn.text, transcribed: turn.transcribed, shortAnswer: answerLength === 'short' && !turn.memory }),
    );
    if (counted !== null && answerLength === 'open' && node?.type === 'question') {
      runtime.lexicon ??= new LexicalWindow(record.lexical.window);
      for (const word of tokens(counted)) {
        if (isFiller(word)) continue;
        record.lexical.tokens++;
        const ttr = runtime.lexicon.push(word);
        if (ttr !== null) {
          record.lexical.windows++;
          record.lexical.ttrSum += ttr;
        }
      }
    }
  }
  private closeTurn(runtime: Runtime, inputTurnId: string): boolean {
    if (runtime.closedTurns.has(inputTurnId) || !runtime.turns.has(inputTurnId)) return false;
    runtime.turns.delete(inputTurnId);
    this.cancelSttWait(runtime, inputTurnId);
    runtime.closedTurns.add(inputTurnId);
    if (runtime.closedTurns.size > 64) runtime.closedTurns.delete(runtime.closedTurns.values().next().value!);
    // A superseded identity is kept only to judge its late result: it never gets the floor back.
    if (runtime.holder === inputTurnId) runtime.holder = null;
    return true;
  }
  /** Technical wait for the transcript: counted from the end of speech plus the continuation grace, never from its start. */
  private armSttWait(runtime: Runtime, inputTurnId: string) {
    const profile = runtime.protocol?.state.interaction.profile;
    if (!profile || !runtime.turns.has(inputTurnId)) return;
    this.cancelSttWait(runtime, inputTurnId);
    const ms = profile.turnGraceMs + (profile.sttResultTimeoutMs ?? 8000);
    runtime.sttWait.set(inputTurnId, this.clock.after(ms, () => this.sttTimedOut(runtime, inputTurnId)));
  }
  private cancelSttWait(runtime: Runtime, inputTurnId: string) {
    runtime.sttWait.get(inputTurnId)?.cancel();
    runtime.sttWait.delete(inputTurnId);
  }
  private cancelAllSttWaits(runtime: Runtime) {
    for (const t of runtime.sttWait.values()) t.cancel();
    runtime.sttWait.clear();
  }
  /** Frees only the turn whose transcript never came; recovery is neutral: no clinical mark, no requested repetition. */
  private sttTimedOut(runtime: Runtime, inputTurnId: string) {
    runtime.sttWait.delete(inputTurnId);
    const stamp = runtime.turns.get(inputTurnId);
    const c = runtime.protocol;
    if (!stamp || !c || runtime.evaluation.status !== 'active' || runtime.blocked || runtime.closing) return;
    runtime.timedOut.set(inputTurnId, stamp);
    if (runtime.timedOut.size > 16) runtime.timedOut.delete(runtime.timedOut.keys().next().value!);
    const wasHolder = runtime.holder === inputTurnId;
    this.closeTurn(runtime, inputTurnId);
    this.store.audit('system', 'stt.result_timeout', runtime.evaluation.id);
    // Another turn still holds the floor: nothing else is released.
    if (!wasHolder || runtime.holder || c.state.status === 'finished') return void this.replanFollowUp(runtime);
    const st = c.state;
    const ref = {
      visitId: st.visitId,
      taskEpoch: st.taskEpoch,
      interactionEpoch: st.interaction.interactionEpoch,
      communicationRevision: st.interaction.communicationRevision,
    };
    const ok = this.guard(runtime, c, ref);
    c.dispatch({ type: 'patient.input_received', promptId: c.focusNodeId() }, { ...ref });
    const focus = c.loaded.node(c.focusNodeId());
    if (!c.state.interaction.communicationSupport && focus.type !== 'motor') {
      const prompt = shortQuestion(focus, effectiveUtterance(c, focus), false);
      const pick = selectSupport({ loaded: c.loaded, nodeId: focus.id, reason: 'technical_recovery', delivered: runtime.encourage.delivered });
      void this.speakSupport(runtime, `${pick.text} ${prompt}`, false, {
        guard: ok,
        settled: recoveryOnly(() => {
          if (ok()) this.resumeWaiting(runtime, c, ref);
        }),
      });
      return;
    }
    void this.speakCatalog(runtime, 'technical_recovery', false, {
      guard: ok,
      settled: recoveryOnly(() => {
        if (ok()) this.resumeWaiting(runtime, c, ref);
      }),
    });
  }
  /** Number of turns that really hold the floor (superseded identities do not). */
  private openTurns(runtime: Runtime) {
    let n = 0;
    for (const t of runtime.turns.values()) if (t.state !== 'superseded') n++;
    return n;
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
      runtime.closing ||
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
      if (event.code === 'SERVICE_RESTARTED') runtime.evaluation.continuityLost = true;
      // No untrusted provider error text in logs.
      this.store.audit('system', event.code === 'SERVICE_RESTARTED' ? 'adapter.service_restarted' : 'adapter.error', id);
    } else if (runtime.evaluation.status !== 'active') return;
    else if (event.type === 'state') runtime.evaluation.assistantState = event.state;
    else if (event.type === 'voice-segment') {
      // Only useful against the recording: kept when the audio is recorded, never otherwise.
      if (runtime.evaluation.recordAudio) {
        try {
          this.voiceTimeline.segment(id, event);
        } catch {
          this.store.audit('system', 'voice_timeline.error', id);
        }
      }
      return;
    } else if (event.type === 'voice-profile') {
      runtime.evaluation.voiceProfile = {
        state: event.state,
        speechMs: event.speechMs,
        targetMs: event.targetMs,
        mixed: event.mixed,
        relearned: event.relearned,
        at: new Date().toISOString(),
      };
    }
    else if (event.type === 'playback') {
      this.onPlayback(runtime, event);
      return;
    } else if (event.type === 'speech-stopped') {
      if (!this.stale(runtime, event.generation) && runtime.protocol) this.armSttWait(runtime, event.inputTurnId);
      return;
    } else if (event.type === 'speech-started') {
      // The person resumed: the technical wait of this turn is recalculated at the next stop, and any granted wait is over.
      if (!this.stale(runtime, event.generation)) {
        this.cancelSttWait(runtime, event.inputTurnId);
        runtime.grant = null;
      }
      if (!this.stale(runtime, event.generation) && runtime.protocol && runtime.protocol.state.status !== 'finished') {
        const st = runtime.protocol.state;
        const now: Stamp = {
          visitId: st.visitId,
          taskEpoch: st.taskEpoch,
          focus: runtime.protocol.focusNodeId(),
          interactionEpoch: st.interaction.interactionEpoch,
          communicationRevision: st.interaction.communicationRevision,
        };
        // Restarts inside one logical turn share its identity and keep the step where it began.
        if (runtime.closedTurns.has(event.inputTurnId)) return;
        if (!runtime.turns.has(event.inputTurnId)) {
          for (const t of runtime.turns.values()) t.state = 'superseded';
          runtime.turns.set(event.inputTurnId, { ...now, state: 'open' });
          if (this.openTurns(runtime) > 16) runtime.turns.delete(runtime.turns.keys().next().value!);
        }
        // A repeated start of an older identity keeps its original step and never takes the floor from a newer turn.
        if (runtime.turns.get(event.inputTurnId)?.state === 'superseded') return;
        runtime.holder = event.inputTurnId;
        // Only allow raw speech/noise to abort an upcoming question when barge-in is explicitly enabled.
        const waiting = runtime.gap;
        if (waiting && this.allowBargeIn()) {
          waiting.abort();
          runtime.unpresented = waiting.promptId;
          runtime.protocol.dispatch({ type: 'presentation.interrupted', utteranceId: waiting.utteranceId });
        }
        // Speaking suspends the waiting notices; it is not an answer yet.
        // Do NOT bump assistNonce here: an unconfirmed VAD blip may be empty background noise (`turn-empty`)
        // and must not discard an in-flight local LLM classification; real speech supersedes it in routePatientText.
        if (this.allowBargeIn() || !this.isPresentingQuestion(runtime)) {
          runtime.protocol.dispatch({ type: 'patient.speaking', promptId: runtime.protocol.focusNodeId() });
        }
      }
      return;
    } else if (event.type === 'turn-empty') {
      // The turn closed without a usable transcript: waiting resumes, nothing is invented.
      if (this.stale(runtime, event.generation) || !runtime.protocol) return;
      // Only the turn that holds the floor can release the wait: an old empty end changes nothing.
      const wasHolder = runtime.holder === event.inputTurnId;
      const stamp = runtime.turns.get(event.inputTurnId);
      const closed = this.closeTurn(runtime, event.inputTurnId);
      // Voice that could not be transcribed still tells how the person speaks (and how often it happens).
      if (closed) this.recordSpeech(runtime, event.speech, null, stamp, event.inputTurnId, event.speaker);
      if (!closed || !wasHolder || runtime.holder) return;
      const c = runtime.protocol;
      const st = c.state;
      // If an earlier real turn finished classifying/assisting during this stray noise blip, apply it now.
      if (runtime.deferredResult) {
        const run = runtime.deferredResult;
        runtime.deferredResult = null;
        run();
        return;
      }
      // If a real turn is still being classified/assisted by the LLM, ignore the empty noise blip and let it finish.
      if (runtime.classifying > 0) return;
      // Only when no LLM work is in flight and a real turn was left unanswered, redirect instead of staying silent.
      const key = `${st.visitId}:${c.focusNodeId()}`;
      if (runtime.redirect.key === key && runtime.redirect.unansweredTurns >= 1 && st.status !== 'finished') {
        const ref = {
          visitId: st.visitId,
          taskEpoch: st.taskEpoch,
          interactionEpoch: st.interaction.interactionEpoch,
          communicationRevision: st.interaction.communicationRevision,
        };
        this.redirectPatient(runtime, c, ref, 'empty_after_turn');
        return;
      }
      c.dispatch({ type: 'patient.input_released', promptId: c.focusNodeId() });
      this.recoverIfOrphaned(runtime);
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
      // The identity ties the text to the step where its own turn began, never to whatever came first.
      // A transcript after the technical timeout keeps the identity of its own turn, never the current one's.
      const turnStamp =
        event.type === 'patient-transcript'
          ? (runtime.turns.get(event.inputTurnId) ?? runtime.timedOut.get(event.inputTurnId))
          : undefined;
      if (event.type === 'patient-transcript') {
        this.closeTurn(runtime, event.inputTurnId);
        runtime.timedOut.delete(event.inputTurnId);
        this.recordSpeech(runtime, event.speech, event.text.trim() || null, turnStamp, event.eventId ?? event.inputTurnId, event.speaker);
      }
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
        runtime.evaluation.messages.push({
          id: randomUUID(),
          role: patient ? 'patient' : 'assistant',
          text: event.text,
          at: new Date().toISOString(),
          ...(event.turnId ? { turnId: event.turnId } : {}),
          ...(patient ? {} : { status: 'complete' as const }),
          // Marked, still processed as an answer: the protocol flow does not depend on whose voice it was.
          ...(event.type === 'patient-transcript' && (event.speaker === 'other' || event.speaker === 'mixed') ? { speaker: event.speaker } : {}),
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
          if (!this.allowBargeIn() && this.isPresentingQuestion(runtime)) {
            // Question is still being spoken: keep the transcript in chat and process it cleanly once delivery finishes.
            runtime.queuedTranscripts.push({ transcriptId: event.eventId, text: event.text });
            this.store.audit('system', 'protocol.transcript_queued_during_speech', id);
          } else if (!turnStamp) this.store.audit('system', 'protocol.unknown_input_turn', id);
          else this.routePatientText(runtime, event.eventId, event.text, turnStamp);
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
    if (
      runtime.protocol &&
      isVoiceAdapter(runtime.adapter) &&
      hasProtocolVoice(runtime.adapter) &&
      !runtime.mediaCloser
    )
      throw new AppError(409, 'Activa la voz para continuar el recorrido guiado.');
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
      runtime.assistNonce++;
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
    if ((action === 'reconnect' || action === 'resume') && e.continuityLost)
      throw new AppError(409, 'El servicio de voz se reinició: la conversación no puede continuar. Finalice la evaluación; quedará interrumpida, sin resultado confirmado.');
    if ((action === 'reconnect' || action === 'resume') && e.closure)
      throw new AppError(409, 'El cierre está pendiente: reintente el cierre de la evaluación.');
    // A pending close keeps its intent: switching it is not something a generic button may do by accident.
    if (runtime.closing && ['complete', 'cancel', 'interrupt'].includes(action) && runtime.closing.action !== action)
      throw new AppError(409, `Hay un cierre pendiente de tipo «${runtime.closing.action}»: reinténtelo con «Reintentar cierre».`);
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
        this.cancelAllSttWaits(runtime);
        e.assistantState = 'paused';
        await runtime.adapter.pause();
      } else if (action === 'resume' || action === 'reconnect') {
        await (action === 'reconnect' ? runtime.adapter.reconnect() : runtime.adapter.resume());
        runtime.persistFailed = false;
        e.status = 'active';
        e.assistantState = 'listening';
        // With voice the walkthrough resumes when the microphone channel is back; text resumes now.
        if (!isVoiceAdapter(runtime.adapter)) runtime.protocol?.dispatch({ type: 'session.resumed' });
        if (isVoiceAdapter(runtime.adapter)) e.captureState = 'ready'; // The microphone is never reopened automatically.
        runtime.tick = Date.now();
      } else {
        const target = action === 'complete' ? 'completed' : action === 'cancel' ? 'cancelled' : 'interrupted';
        // A retry keeps the first closing moment, key and candidate: the result is frozen once and never duplicated.
        runtime.closing ??= { action, endedAt: new Date().toISOString(), key: randomUUID(), frozen: undefined };
        const endedAt = runtime.closing.endedAt;
        e.closure = { state: 'pending', action, at: endedAt, requiresRestart: false, message: 'Cerrando la sesión; esperando la confirmación del servicio de voz.' };
        this.captureTime(runtime);
        runtime.protocol?.dispose();
        this.closeMedia(runtime, 'stopped');
        runtime.activeTurnId = null;
        runtime.closing.frozen ??= runtime.protocol?.snapshotResult(target, endedAt);
        const frozen = runtime.closing.frozen;
        this.publish(runtime);
        await runtime.adapter.stop();
        // Only the remote acknowledgement makes the state terminal and stores the result.
        e.status = target;
        e.assistantState = 'ended';
        e.endedAt = endedAt;
        if (frozen) e.result = frozen;
        delete e.closure;
        runtime.closing = null;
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
      const failure = error instanceof ConversationError ? error.code : '';
      if (failure === 'SERVICE_RESTARTED') e.continuityLost = true;
      if (runtime.closing && failure === 'SERVICE_RESTARTED') {
        // Another Python process cannot confirm the close of the original one: the evaluation ends explicitly interrupted.
        e.status = 'interrupted';
        e.assistantState = 'ended';
        e.endedAt = runtime.closing.endedAt;
        e.closure = {
          state: 'failed',
          action: runtime.closing.action,
          at: runtime.closing.endedAt,
          requiresRestart: false,
          cause: 'service_restarted',
          candidate: runtime.closing.frozen ?? null,
          message: 'El servicio de voz se reinició y la conversación original no pudo confirmarse como detenida. La evaluación queda interrumpida, sin resultado confirmado; el resumen parcial es solo orientativo.',
        };
        if (!e.storeTranscript) e.messages = [];
        runtime.closing = null;
        this.store.audit('system', 'session.interrupted_unconfirmed', id);
      } else if (runtime.closing) {
        const code = failure;
        const requiresRestart = code === 'CANCEL_FAILED';
        const cause = requiresRestart
          ? 'service_cancel'
          : code === 'SERVICE_TIMEOUT' || code === 'SERVICE_UNAVAILABLE'
            ? 'network'
            : 'service_state';
        e.closure = {
          state: 'failed',
          action: runtime.closing.action,
          at: runtime.closing.endedAt,
          requiresRestart,
          cause,
          candidate: runtime.closing.frozen ?? null,
          message:
            cause === 'service_cancel'
              ? 'El servicio de voz no pudo confirmar que detuvo la conversación. Reintente el cierre; si vuelve a fallar, el administrador debe reiniciar el servicio privado de voz (no hace falta reiniciar la aplicación).'
              : cause === 'network'
                ? 'No hubo respuesta del servicio de voz (red o tiempo agotado). Reintente el cierre en unos segundos.'
                : 'El servicio de voz no reconoce el estado de la sesión. Reintente el cierre; si persiste, avise al administrador.',
        };
      }
      this.captureTime(runtime);
      this.store.audit('system', 'adapter.control_error', id);
    } finally {
      runtime.blocked = false;
      runtime.control = null;
      release();
      // A failed close is audited as an error; the action is recorded once, when it is confirmed.
      if (e.closure?.state !== 'failed') this.store.audit(actor, `session.${action}`, id);
      this.publish(runtime);
    }
    if (terminal(e.status)) {
      this.syncVisionState(runtime);
      if (runtime.disconnectTimer) clearTimeout(runtime.disconnectTimer);
      runtime.encourage.timer?.cancel();
      runtime.redirect.timer?.cancel();
      runtime.motorRescue.timer?.cancel();
      runtime.queuedTranscripts = [];
      this.cancelAllSttWaits(runtime);
      this.clearDeliveries(runtime);
      this.running.delete(id);
    } else {
      this.syncVisionState(runtime);
    }
    return this.get(id);
  }
  private allowBargeIn() {
    return process.env.PROTOCOL_ALLOW_BARGE_IN === 'true';
  }
  private isPresentingQuestion(runtime: Runtime) {
    const st = runtime.protocol?.state;
    return (
      runtime.gap !== null ||
      (st?.pendingUtterances.length ?? 0) > 0 ||
      st?.status === 'presenting' ||
      runtime.evaluation.playbackState === 'playing'
    );
  }
  private drainQueuedTranscripts(runtime: Runtime) {
    if (!runtime.protocol || !runtime.queuedTranscripts.length) return;
    if (this.isPresentingQuestion(runtime)) return;
    if (runtime.evaluation.status !== 'active') return;
    const st = runtime.protocol.state;
    if (st.status === 'paused' || st.status === 'finished') return;
    const queued = runtime.queuedTranscripts.splice(0);
    const combined = queued.map((q) => q.text.trim()).filter(Boolean).join(' ');
    const last = queued.at(-1);
    if (combined && last) {
      this.routePatientText(runtime, last.transcriptId, combined);
    }
  }
  /** Connects the ENG-UAH Vision MQTT transport so incoming observables drive active protocol sessions. */
  attachMqtt(mqtt: MqttTransport) {
    this.detachMqtt?.();
    this.mqtt = mqtt;
    this.detachMqtt = mqtt.onMessage((_topic, payload) => this.handleVisionPayload(payload));
  }
  private flushVisionExitObservation(
    runtime: Runtime,
    controller: NonNullable<Runtime['protocol']>,
    nodeId: string,
    target: { visitId: string; taskEpoch: number },
  ) {
    if (controller.state.visionMode !== 'mqtt') return;
    const obs = runtime.visionTracker.pendingExitObservation(nodeId);
    if (!obs) return;
    controller.dispatch(
      { type: 'observation', eventId: obs.eventId, kind: obs.kind, code: obs.code, source: 'mqtt' },
      target,
    );
  }
  private motorRescueMs(controller: NonNullable<Runtime['protocol']>, nodeId: string): number {
    const envRaw = process.env.PROTOCOL_MOTOR_RESCUE_MS;
    if (envRaw !== undefined && envRaw.trim() !== '') {
      const parsed = Number(envRaw);
      if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 600_000) return parsed;
    }
    const node = controller.loaded.node(nodeId);
    if (typeof node.vision?.rescueMs === 'number') return node.vision.rescueMs;
    return NODE_VISION_SPECS[nodeId]?.defaultRescueMs ?? 0;
  }
  private rearmMotorRescue(runtime: Runtime, reset = false) {
    const c = runtime.protocol;
    const mr = runtime.motorRescue;
    if (!c || terminal(runtime.evaluation.status)) {
      mr.timer?.cancel();
      mr.timer = null;
      mr.key = '';
      return;
    }
    const st = c.state;
    const eligible =
      st.visionMode === 'mqtt' &&
      runtime.evaluation.status === 'active' &&
      st.status === 'waiting_observation' &&
      st.motorStatus === 'waiting' &&
      st.dialogueStatus !== 'active' &&
      st.pendingUtterances.length === 0;
    const rescueMs = eligible ? this.motorRescueMs(c, st.mainTaskId) : 0;
    const rep = st.repetitionByPrompt[`${st.visitId}:${st.mainTaskId}`]?.automatic ?? 0;
    const key = eligible && rescueMs > 0 ? `${st.visitId}:${st.mainTaskId}:${rep}` : '';
    if (!key) {
      mr.timer?.cancel();
      mr.timer = null;
      mr.key = '';
      return;
    }
    if (!reset && mr.timer && mr.key === key) return;
    mr.timer?.cancel();
    mr.key = key;
    const visitId = st.visitId;
    const taskEpoch = st.taskEpoch;
    const handle = this.clock.after(rescueMs, () => {
      if (mr.timer !== handle) return;
      mr.timer = null;
      mr.key = '';
      if (!runtime.protocol || runtime.evaluation.status !== 'active') return;
      this.store.audit('system', `protocol.vision.rescue_timeout.${st.mainTaskId}`, runtime.evaluation.id);
      runtime.protocol.dispatch(
        {
          type: 'observation',
          eventId: randomUUID(),
          kind: 'task_not_completed',
          code: 'motor_inactivity_timeout',
          source: 'mqtt',
        },
        { visitId, taskEpoch },
      );
    });
    mr.timer = handle;
  }
  private syncVisionState(runtime: Runtime) {
    const c = runtime.protocol;
    if (!c) return;
    const st = c.state;
    const nowMs = this.clock.now().getTime();
    runtime.visionTracker.syncVisit(st.mainTaskId, st.visitId, nowMs);
    this.rearmMotorRescue(runtime, false);
    if (!this.mqtt) return;
    const evalStatus = terminal(runtime.evaluation.status)
      ? runtime.evaluation.status === 'completed'
        ? 'completed'
        : 'cancelled'
      : runtime.evaluation.status === 'paused' || st.status === 'paused'
        ? 'paused'
        : runtime.evaluation.status === 'error' || st.status === 'error'
          ? 'error'
          : 'active';
    const isFinished = st.status === 'finished' || evalStatus === 'completed' || evalStatus === 'cancelled';
    const sig = `${evalStatus}:${isFinished ? 'DONE' : st.mainTaskId}:${st.dialogueTaskId ?? '-'}:${st.dialogueStatus}:${st.visitId}`;
    if (sig === runtime.lastVisionSignature) return;
    runtime.lastVisionSignature = sig;
    this.mqtt.publishState(
      buildAssistantVisionState({
        evaluationId: runtime.evaluation.id,
        status: isFinished && evalStatus === 'active' ? 'completed' : evalStatus,
        mainTaskId: isFinished ? null : st.mainTaskId,
        dialogueTaskId: isFinished ? null : st.dialogueTaskId,
        dialogueStatus: st.dialogueStatus,
        visitId: isFinished ? null : st.visitId,
        at: this.clock.now().toISOString(),
      }),
    );
  }
  private findVisionTarget(evaluationId?: string): Runtime | null {
    if (evaluationId) {
      const exact = this.running.get(evaluationId);
      return exact && exact.protocol && exact.evaluation.status === 'active' ? exact : null;
    }
    const candidates = [...this.running.values()].filter(
      (r) =>
        r.protocol &&
        r.evaluation.status === 'active' &&
        r.protocol.state.status !== 'paused' &&
        r.protocol.state.status !== 'finished',
    );
    return candidates.length === 1 ? candidates[0]! : null;
  }
  private handleVisionPayload(payload: Buffer): 'processed' | 'ignored' | 'malformed' {
    let raw: unknown;
    try {
      raw = JSON.parse(payload.toString('utf8'));
    } catch {
      return 'malformed';
    }
    const parsed = visionMessageSchema.safeParse(raw);
    if (!parsed.success) return 'malformed';
    const msg = parsed.data;
    const runtime = this.findVisionTarget(msg.evaluationId ?? msg.sessionId);
    if (!runtime || !runtime.protocol) return 'ignored';
    const c = runtime.protocol;
    const st = c.state;
    const nowMs = this.clock.now().getTime();
    const out = runtime.visionTracker.translate(msg, st.mainTaskId, st.visitId, nowMs);
    if (!out.matched) return 'ignored';
    if (out.firstActivityLatencyMs !== null) {
      this.store.audit(
        'system',
        `protocol.vision.first_activity.${st.mainTaskId}.${out.firstActivityLatencyMs}ms`,
        runtime.evaluation.id,
      );
    }
    for (const code of out.auditCodes) {
      this.store.audit('system', `protocol.${code}`, runtime.evaluation.id);
    }
    if (out.activityDetected) {
      this.rearmMotorRescue(runtime, true);
    }
    const target = { visitId: st.visitId, taskEpoch: st.taskEpoch };
    for (const ev of out.events) {
      c.dispatch(
        {
          type: 'observation',
          eventId: ev.eventId,
          kind: ev.kind,
          code: ev.code,
          source: 'mqtt',
          ...(ev.observedAt ? { observedAt: ev.observedAt } : {}),
        },
        target,
      );
    }
    return 'processed';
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
  async shutdown(therapist?: string) {
    for (const [id, runtime] of [...this.running.entries()]) {
      if (therapist && runtime.evaluation.therapist !== therapist) continue;
      await this.action(id, 'interrupt', 'system').catch(() => {}); // a control already in flight
    }
  }
}
