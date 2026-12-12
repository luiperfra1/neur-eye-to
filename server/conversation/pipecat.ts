import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import type { z } from 'zod';
import {
  ConversationError,
  type AdapterEvent,
  type AssistArgs,
  type BridgeArgs,
  type ClassifyArgs,
  type MediaSink,
  type ProtocolRef,
  type ProtocolVoice,
  type VoiceConversationAdapter,
} from './adapter';
import type { PromptBundle } from '../prompts';
import type { ConversationConfig } from './config';
import {
  PCM,
  controlAck,
  detachAck,
  internalEvent,
  sessionCreated,
  turnResult,
  serviceErrorBody,
  speakAck,
  answerProposal,
  assistAck,
  bridgeAck,
  voiceProfileAck,
  INSTANCE_HEADER,
  type InternalEvent,
} from './wire';

type Fetch = typeof fetch;
type Action = 'pause' | 'resume' | 'stop';
/** Network and serialization slack over the budget the service already enforces on its model call. */
const BUDGET_MARGIN_MS = 1000;

/** Real conversation through the private Python service. Node keeps authority over the evaluation. */
export class PipecatAdapter implements VoiceConversationAdapter, ProtocolVoice {
  readonly voice = true as const;
  readonly deferInitialization = true;
  generation = 0;
  private emit: (event: AdapterEvent) => void = () => {};
  private evaluationId = '';
  private stopped = false;
  private stopAcked = false;
  private paused = false;
  private init: Promise<void> | null = null;
  private initState: 'idle' | 'pending' | 'ok' | 'failed' = 'idle';
  private initAbort: AbortController | null = null;
  private turn: AbortController | null = null;
  private socket: WebSocket | null = null;
  private sink: MediaSink | null = null;
  private pendingDetach: string | null = null;
  /** The media connection whose audio the voice segments are timed on (kept after it closes, for late messages). */
  mediaConnectionId: string | null = null;
  private detaching: Promise<void> | null = null;
  /** Python process that created the session. A different one can never confirm or continue it. */
  instanceId: string | null = null;
  private restarted = false;
  private lastSeenInstance: string | null = null;
  constructor(
    private config: ConversationConfig,
    private http: Fetch = fetch,
  ) {}

  private url(path: string) {
    return `${this.config.serviceUrl}/internal/sessions${path}`;
  }
  private async call<T>(
    method: string,
    path: string,
    body: unknown,
    schema: z.ZodType<T>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<T> {
    this.assertSameInstance();
    const timeout = AbortSignal.timeout(timeoutMs);
    let response: Response;
    try {
      response = await this.http(this.url(path), {
        method,
        headers: {
          Authorization: `Bearer ${this.config.token}`,
          'Content-Type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new ConversationError(timeout.aborted ? 'SERVICE_TIMEOUT' : 'SERVICE_UNAVAILABLE');
    }
    // Continuity is bound to the creating process: a different one is a lost session, not a recoverable network error.
    const seen = response.headers.get(INSTANCE_HEADER);
    this.lastSeenInstance = seen;
    if (this.instanceId && seen !== this.instanceId) {
      if (seen) this.markRestarted();
      throw new ConversationError(seen ? 'SERVICE_RESTARTED' : 'INVALID_RESPONSE');
    }
    // Remote error bodies are never propagated: only a bounded technical code is read.
    if (!response.ok) {
      const parsed = serviceErrorBody.safeParse(await response.json().catch(() => null));
      if (response.status === 404 || (parsed.success && parsed.data.code === 'CONTINUITY_LOST'))
        throw new ConversationError('CONTINUITY_LOST');
      throw new ConversationError(parsed.success ? parsed.data.code : `HTTP_${response.status}`);
    }
    const parsed = schema.safeParse(await response.json().catch(() => null));
    if (!parsed.success) throw new ConversationError('INVALID_RESPONSE');
    return parsed.data;
  }
  /**
   * HTTP deadline of a protocol call: Node's own budget plus a small margin, so an answer Node no longer awaits does not
   * keep the connection (and, with a local model, the single inference slot) busy for the whole turn timeout.
   */
  private budgeted(budgetMs?: number) {
    return budgetMs === undefined ? this.config.turnTimeoutMs : Math.min(this.config.turnTimeoutMs, budgetMs + BUDGET_MARGIN_MS);
  }
  /** Reported once: the media channel closes and the session is flagged; later calls fail fast without the network. */
  private markRestarted() {
    if (this.restarted) return;
    this.restarted = true;
    this.closeMedia('SERVICE_RESTARTED');
    this.turn?.abort();
    this.emit({ type: 'error', code: 'SERVICE_RESTARTED' });
  }
  private assertSameInstance() {
    if (this.restarted) throw new ConversationError('SERVICE_RESTARTED');
  }

  async initialize(context: PromptBundle, emit: (event: AdapterEvent) => void) {
    this.emit = emit;
    this.evaluationId = context.session.id;
    this.generation = 1;
    const generation = this.generation;
    const abort = new AbortController();
    this.initAbort = abort;
    this.initState = 'pending';
    this.init = this.call(
      'POST',
      '',
      {
        evaluationId: this.evaluationId,
        generation,
        promptBundle: context,
        configSnapshot: { transport: PCM.version },
      },
      sessionCreated,
      this.config.initTimeoutMs,
      abort.signal,
    ).then(
      (created) => {
        // The header of the same response must agree with the body: both name the creating process.
        if (created.instanceId !== this.lastSeenInstance) throw new ConversationError('INVALID_RESPONSE');
        this.instanceId = created.instanceId;
        this.initState = 'ok';
      },
      (error) => {
        this.initState = 'failed';
        throw error;
      },
    );
    try {
      await this.init;
    } catch (error) {
      // An initialization cancelled by stop() is not a failure of the evaluation.
      if (abort.signal.aborted) return;
      throw error;
    }
    if (this.stopped || this.paused) return;
    emit({ type: 'state', state: 'listening' });
  }

  async send(text: string, turnId?: string) {
    if (!turnId) throw new ConversationError('TURN_ID_REQUIRED');
    if (this.stopped || this.paused) return;
    const generation = this.generation;
    const controller = new AbortController();
    this.turn?.abort();
    this.turn = controller;
    try {
      // The turn id is the idempotency key. A failed request is never retried blindly.
      const result = await this.call(
        'POST',
        `/${this.evaluationId}/turns`,
        { requestId: turnId, turnId, generation, text },
        turnResult,
        this.config.turnTimeoutMs,
        controller.signal,
      );
      if (controller.signal.aborted || generation !== this.generation) return;
      if (result.turnId !== turnId || result.generation !== generation)
        throw new ConversationError('INVALID_RESPONSE');
      // With media attached the answer arrives later as assistant.final over the private socket.
      if ('accepted' in result) return;
      this.emit({
        type: 'message',
        text: result.text,
        eventId: `${turnId}:assistant`,
        turnId,
        generation,
      });
      this.emit({ type: 'state', state: 'listening' });
    } catch (error) {
      if (controller.signal.aborted || generation !== this.generation) return;
      throw error;
    } finally {
      if (this.turn === controller) this.turn = null;
    }
  }

  // Waits for the creation request to finish (bounded) and reports whether the session really exists.
  private async settleInit(): Promise<boolean> {
    if (this.init) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        this.init.catch(() => {}),
        new Promise((resolve) => {
          timer = setTimeout(resolve, this.config.controlTimeoutMs);
        }),
      ]);
      clearTimeout(timer);
    }
    return this.initState === 'ok';
  }
  private async control(action: Action) {
    if (action === 'stop') this.initAbort?.abort();
    await this.settleInit();
    const requestId = randomUUID();
    const generation = this.generation;
    try {
      const ack = await this.call(
        'POST',
        `/${this.evaluationId}/controls`,
        { requestId, generation, action },
        controlAck,
        this.config.controlTimeoutMs,
      );
      if (ack.requestId !== requestId || ack.generation !== generation || ack.action !== action)
        throw new ConversationError('CONTROL_NOT_ACKNOWLEDGED');
    } catch (error) {
      // Nothing to clean up if the service never created (or already dropped) the session.
      if (
        action === 'stop' &&
        error instanceof ConversationError &&
        error.code === 'CONTINUITY_LOST'
      )
        return;
      throw error;
    }
  }
  private cancelLocal(reason: string) {
    this.turn?.abort();
    this.turn = null;
    this.closeMedia(reason);
  }

  async pause() {
    this.paused = true;
    this.generation++;
    this.cancelLocal('paused');
    await this.control('pause');
  }
  async resume() {
    if (this.stopped) return;
    this.generation++;
    this.cancelLocal('resumed');
    await this.control('resume');
    this.paused = false;
  }
  async reconnect() {
    await this.resume();
  }
  async stop() {
    if (!this.stopped) {
      this.stopped = true;
      this.generation++;
      this.cancelLocal('stopped');
    }
    if (this.stopAcked) return;
    await this.control('stop');
    this.stopAcked = true;
    this.emit = () => {};
  }

  async attachMedia(sink: MediaSink) {
    if (this.stopped || this.paused || this.socket || this.pendingDetach)
      throw new ConversationError('MEDIA_UNAVAILABLE');
    // Media is only allowed on a session the service confirmed; a timeout is not a permission.
    if (!(await this.settleInit()) || this.stopped || this.paused || this.socket)
      throw new ConversationError('MEDIA_UNAVAILABLE');
    const generation = this.generation;
    const connectionId = randomUUID();
    this.pendingDetach = connectionId; // cleared only when the service confirms it released it
    const socket = new WebSocket(
      `${this.config.serviceUrl.replace(/^http/, 'ws')}/internal/sessions/${this.evaluationId}/audio?generation=${generation}&connectionId=${connectionId}`,
      {
        headers: { Authorization: `Bearer ${this.config.token}` },
        handshakeTimeout: this.config.connectTimeoutMs,
        maxPayload: 1024 * 1024,
        perMessageDeflate: false,
      },
    );
    this.socket = socket;
    this.sink = sink;
    let ready = false;
    let settle: { resolve: () => void; reject: (error: ConversationError) => void };
    const handshake = new Promise<void>((resolve, reject) => {
      settle = { resolve, reject };
    });
    // Listeners exist before anything can arrive: no message is lost between open and ready.
    socket.on('message', (data, isBinary) => {
      if (this.socket !== socket) return;
      if (!ready) {
        let event: InternalEvent | null = null;
        try {
          event = isBinary ? null : internalEvent.parse(JSON.parse(data.toString()));
        } catch {
          event = null;
        }
        if (event?.type === 'media.ready') {
          if (event.instanceId !== this.instanceId) {
            this.markRestarted();
            settle.reject(new ConversationError('SERVICE_RESTARTED'));
          } else if (event.generation === generation && event.connectionId === connectionId) {
            ready = true;
            this.mediaConnectionId = connectionId;
            settle.resolve();
          } else settle.reject(new ConversationError('INVALID_RESPONSE'));
        } else if (event?.type === 'service.error')
          settle.reject(new ConversationError(event.code));
        else settle.reject(new ConversationError('INVALID_RESPONSE'));
        return;
      }
      if (isBinary) return this.sink?.audio(Buffer.from(data as Buffer));
      this.dispatch(data.toString());
    });
    socket.on('unexpected-response', () => settle.reject(new ConversationError('MEDIA_REJECTED')));
    const lost = () => {
      if (!ready) return settle.reject(new ConversationError('SERVICE_UNAVAILABLE'));
      if (this.socket !== socket) return;
      this.socket = null;
      this.sink?.closed('SERVICE_DISCONNECTED');
      this.sink = null;
      this.emit({ type: 'error', code: 'SERVICE_DISCONNECTED' });
    };
    socket.on('close', lost);
    socket.on('error', lost);
    const timer = setTimeout(
      () => settle.reject(new ConversationError('SERVICE_TIMEOUT')),
      this.config.mediaReadyTimeoutMs,
    );
    try {
      await handshake;
    } catch (error) {
      if (this.socket === socket) {
        this.socket = null;
        this.sink = null;
      }
      socket.removeAllListeners('message');
      socket.on('error', () => {});
      socket.terminate();
      throw error;
    } finally {
      clearTimeout(timer);
    }
    if (this.socket !== socket || this.generation !== generation) {
      socket.terminate();
      throw new ConversationError('MEDIA_UNAVAILABLE');
    }
  }
  private dispatch(raw: string) {
    let event: InternalEvent;
    try {
      event = internalEvent.parse(JSON.parse(raw));
    } catch {
      this.closeMedia('INVALID_RESPONSE');
      this.emit({ type: 'error', code: 'INVALID_RESPONSE' });
      return;
    }
    if (event.generation !== this.generation) return;
    switch (event.type) {
      case 'patient.transcript':
        this.emit({
          type: 'patient-transcript',
          eventId: event.eventId,
          turnId: event.turnId,
          inputTurnId: event.inputTurnId,
          generation: event.generation,
          text: event.text,
          ...(event.confidence === undefined ? {} : { confidence: event.confidence }),
          ...(event.speech ? { speech: event.speech } : {}),
          ...(event.speaker ? { speaker: event.speaker } : {}),
        });
        break;
      case 'patient.turn_empty':
        this.emit({
          type: 'turn-empty',
          generation: event.generation,
          inputTurnId: event.inputTurnId,
          ...(event.speech ? { speech: event.speech } : {}),
          ...(event.speaker ? { speaker: event.speaker } : {}),
        });
        break;
      case 'patient.voice_segment': {
        const { version: _v, type: _t, ...segment } = event;
        this.emit({ type: 'voice-segment', ...segment });
        break;
      }
      case 'voice.profile': {
        const { version: _v, type: _t, ...profile } = event;
        this.emit({ type: 'voice-profile', ...profile });
        break;
      }
      case 'patient.speech_stopped':
        this.emit({ type: 'speech-stopped', generation: event.generation, inputTurnId: event.inputTurnId });
        break;
      case 'patient.speech_started':
        this.emit({ type: 'speech-started', generation: event.generation, inputTurnId: event.inputTurnId });
        break;
      case 'assistant.final':
        this.emit({
          type: 'message',
          text: event.text,
          eventId: event.eventId,
          turnId: event.turnId,
          generation: event.generation,
        });
        break;
      case 'assistant.delta': {
        const nodeAt = Date.now();
        // Only identifiers and times are logged, once per turn: never the text.
        if (event.deltaSeq === 1)
          console.info(
            `voice-timing turn=${event.turnId} token=${event.tokenAt} emit=${event.emitAt} node=${nodeAt}`,
          );
        const timing = {
          ...(event.deltaSeq === undefined ? {} : { deltaSeq: event.deltaSeq }),
          ...(event.tokenAt === undefined ? {} : { tokenAt: event.tokenAt }),
          ...(event.emitAt === undefined ? {} : { emitAt: event.emitAt }),
        };
        // Canonical text first (SSE), then the ephemeral relay to the browser.
        this.emit({
          type: 'delta',
          turnId: event.turnId,
          generation: event.generation,
          text: event.text,
        });
        this.sink?.event({
          type: 'assistant.delta',
          generation: event.generation,
          turnId: event.turnId,
          text: event.text,
          ...timing,
          nodeAt,
        });
        break;
      }
      case 'assistant.interrupted':
        this.emit({
          type: 'interrupted',
          turnId: event.turnId,
          generation: event.generation,
          textComplete: event.textComplete,
        });
        break;
      case 'assistant.state':
        this.emit({ type: 'state', state: event.state });
        break;
      case 'service.error':
        this.emit({ type: 'error', code: event.code });
        break;
      case 'media.ready':
        break; // private: consumed by the handshake, never forwarded
      case 'playback.begin':
      case 'playback.end':
        this.emit({
          type: 'playback',
          phase: event.type === 'playback.begin' ? 'begin' : 'end',
          generation: event.generation,
          utteranceId: event.turnId,
        });
        this.sink?.event(event);
        break;
      default:
        this.sink?.event(event);
    }
  }
  private closeMedia(reason: string) {
    const socket = this.socket;
    const sink = this.sink;
    this.socket = null;
    this.sink = null;
    if (socket) {
      socket.removeAllListeners('message');
      socket.on('error', () => {});
      socket.close(1000);
      setTimeout(() => socket.terminate(), 1000).unref();
    }
    sink?.closed(reason);
  }
  get detachPending() {
    // A live socket owns its connection id; only a closed one with an unconfirmed release is pending.
    return this.pendingDetach !== null && this.socket === null;
  }
  /** Closes locally at once, then waits for the service to confirm the connection is gone. */
  async detachMedia() {
    this.closeMedia('detached');
    if (!this.pendingDetach) return;
    this.detaching ??= this.confirmDetach().finally(() => (this.detaching = null));
    await this.detaching;
  }
  private async confirmDetach() {
    const connectionId = this.pendingDetach;
    if (!connectionId) return;
    try {
      await this.call(
        'POST',
        `/${this.evaluationId}/media/detach`,
        { requestId: randomUUID(), generation: this.generation, connectionId },
        detachAck,
        this.config.controlTimeoutMs,
      );
    } catch (error) {
      // A service that lost the session, or another process than the one that held the media, holds none of it.
      if (!(error instanceof ConversationError && ['CONTINUITY_LOST', 'SERVICE_RESTARTED'].includes(error.code))) throw error;
    }
    if (this.pendingDetach === connectionId) this.pendingDetach = null;
  }
  receivePcm(chunk: Buffer) {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    if (socket.bufferedAmount > PCM.maxOutputBacklogBytes) {
      this.closeMedia('BACKPRESSURE');
      this.emit({ type: 'error', code: 'BACKPRESSURE' });
      return;
    }
    socket.send(chunk, { binary: true });
  }
  async speakProtocolUtterance(
    args: ProtocolRef & { utteranceId: string; promptId: string; text: string; answerLength?: 'short' | 'open'; quickTurn?: boolean },
  ) {
    if (this.stopped || this.paused) throw new ConversationError('NOT_ACTIVE');
    const requestId = randomUUID();
    const generation = this.generation;
    const ack = await this.call(
      'POST',
      `/${this.evaluationId}/speak`,
      { requestId, generation, ...args },
      speakAck,
      this.config.turnTimeoutMs,
    );
    if (ack.requestId !== requestId || ack.generation !== generation || ack.utteranceId !== args.utteranceId)
      throw new ConversationError('INVALID_RESPONSE');
  }
  async bridgeProtocolTransition(args: BridgeArgs) {
    if (this.stopped || this.paused) throw new ConversationError('NOT_ACTIVE');
    const requestId = randomUUID();
    const generation = this.generation;
    const out = await this.call('POST', `/${this.evaluationId}/bridge`, { requestId, generation, ...args }, bridgeAck, this.budgeted(args.budgetMs));
    if (out.requestId !== requestId || out.generation !== generation || out.executionId !== args.executionId)
      throw new ConversationError('INVALID_RESPONSE');
    return out.transition;
  }
  async assistProtocolTurn(args: AssistArgs) {
    if (this.stopped || this.paused) throw new ConversationError('NOT_ACTIVE');
    const requestId = randomUUID();
    const generation = this.generation;
    const out = await this.call('POST', `/${this.evaluationId}/assist`, { requestId, generation, ...args }, assistAck, this.budgeted(args.budgetMs));
    if (out.requestId !== requestId || out.generation !== generation || out.executionId !== args.executionId || out.visitId !== args.visitId || out.taskEpoch !== args.taskEpoch)
      throw new ConversationError('INVALID_RESPONSE');
    return out.reply;
  }
  async interruptOutput() {
    const requestId = randomUUID();
    const generation = this.generation;
    const ack = await this.call(
      'POST',
      `/${this.evaluationId}/controls`,
      { requestId, generation, action: 'interrupt-output' },
      controlAck,
      this.config.controlTimeoutMs,
    );
    if (ack.requestId !== requestId || ack.generation !== generation || ack.action !== 'interrupt-output')
      throw new ConversationError('CONTROL_NOT_ACKNOWLEDGED');
  }
  async classifyProtocolAnswer(args: ClassifyArgs) {
    if (this.stopped || this.paused) throw new ConversationError('NOT_ACTIVE');
    const requestId = randomUUID();
    const generation = this.generation;
    const out = await this.call(
      'POST',
      `/${this.evaluationId}/classify`,
      { requestId, generation, ...args },
      answerProposal,
      this.budgeted(args.budgetMs),
    );
    if (
      out.requestId !== requestId ||
      out.generation !== generation ||
      out.transcriptId !== args.transcriptId ||
      out.executionId !== args.executionId
    )
      throw new ConversationError('INVALID_RESPONSE');
    return out;
  }
  async resetVoiceProfile() {
    if (this.stopped) throw new ConversationError('NOT_ACTIVE');
    const requestId = randomUUID();
    const generation = this.generation;
    const out = await this.call(
      'POST',
      `/${this.evaluationId}/voice-profile`,
      { requestId, generation, action: 'reset' },
      voiceProfileAck,
      this.config.controlTimeoutMs,
    );
    if (out.requestId !== requestId) throw new ConversationError('INVALID_RESPONSE');
    const { requestId: _r, generation: _g, ...snapshot } = out;
    return snapshot;
  }
  playbackDrained(utteranceId: string, generation: number) {
    if (generation !== this.generation || this.socket?.readyState !== WebSocket.OPEN) return;
    this.socket.send(
      JSON.stringify({ version: 1, generation, type: 'playback.drained', utteranceId }),
    );
  }
}
