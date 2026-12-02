import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import type { z } from 'zod';
import {
  ConversationError,
  type AdapterEvent,
  type MediaSink,
  type VoiceConversationAdapter,
} from './adapter';
import type { PromptBundle } from '../prompts';
import type { ConversationConfig } from './config';
import {
  PCM,
  controlAck,
  internalEvent,
  sessionCreated,
  turnResult,
  serviceErrorBody,
  type InternalEvent,
} from './wire';

type Fetch = typeof fetch;
type Action = 'pause' | 'resume' | 'stop';

/** Real conversation through the private Python service. Node keeps authority over the evaluation. */
export class PipecatAdapter implements VoiceConversationAdapter {
  readonly voice = true as const;
  readonly deferInitialization = true;
  generation = 0;
  private emit: (event: AdapterEvent) => void = () => {};
  private evaluationId = '';
  private stopped = false;
  private stopAcked = false;
  private paused = false;
  private init: Promise<void> | null = null;
  private turn: AbortController | null = null;
  private socket: WebSocket | null = null;
  private sink: MediaSink | null = null;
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

  async initialize(context: PromptBundle, emit: (event: AdapterEvent) => void) {
    this.emit = emit;
    this.evaluationId = context.session.id;
    this.generation = 1;
    const generation = this.generation;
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
    ).then(() => undefined);
    await this.init;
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

  private async settleInit() {
    if (!this.init) return;
    await Promise.race([
      this.init.catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, this.config.controlTimeoutMs).unref()),
    ]);
  }
  private async control(action: Action) {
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
      if (action === 'stop' && error instanceof ConversationError && error.code === 'CONTINUITY_LOST')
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
    if (this.stopped || this.paused || this.socket) throw new ConversationError('MEDIA_UNAVAILABLE');
    await this.settleInit();
    const generation = this.generation;
    const socket = new WebSocket(
      `${this.config.serviceUrl.replace(/^http/, 'ws')}/internal/sessions/${this.evaluationId}/audio?generation=${generation}`,
      {
        headers: { Authorization: `Bearer ${this.config.token}` },
        handshakeTimeout: this.config.connectTimeoutMs,
        maxPayload: 1024 * 1024,
        perMessageDeflate: false,
      },
    );
    this.socket = socket;
    this.sink = sink;
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once('open', resolve);
        socket.once('error', () => reject(new ConversationError('SERVICE_UNAVAILABLE')));
        socket.once('unexpected-response', () => reject(new ConversationError('MEDIA_REJECTED')));
        socket.once('close', () => reject(new ConversationError('SERVICE_UNAVAILABLE')));
      });
    } catch (error) {
      if (this.socket === socket) {
        this.socket = null;
        this.sink = null;
      }
      socket.terminate();
      throw error;
    }
    if (this.socket !== socket || this.generation !== generation) {
      socket.terminate();
      throw new ConversationError('MEDIA_UNAVAILABLE');
    }
    socket.on('message', (data, isBinary) => {
      if (this.socket !== socket) return;
      if (isBinary) return this.sink?.audio(Buffer.from(data as Buffer));
      this.dispatch(data.toString());
    });
    const lost = () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.sink?.closed('SERVICE_DISCONNECTED');
      this.sink = null;
      this.emit({ type: 'error', code: 'SERVICE_DISCONNECTED' });
    };
    socket.on('close', lost);
    socket.on('error', lost);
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
          generation: event.generation,
          text: event.text,
          ...(event.confidence === undefined ? {} : { confidence: event.confidence }),
        });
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
      case 'assistant.state':
        this.emit({ type: 'state', state: event.state });
        break;
      case 'service.error':
        this.emit({ type: 'error', code: event.code });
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
  async detachMedia() {
    this.closeMedia('detached');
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
  playbackDrained(utteranceId: string, generation: number) {
    if (generation !== this.generation || this.socket?.readyState !== WebSocket.OPEN) return;
    this.socket.send(
      JSON.stringify({ version: 1, generation, type: 'playback.drained', utteranceId }),
    );
  }
}
