import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, WebSocket, type RawData } from 'ws';

type Session = { generation: number; paused: boolean; stopped: boolean };
/** Identity of this fake process: the adapter pins the session to the process that created it. */
const INSTANCE = 'fake-py-instance';
type Speak = {
  turnId: string;
  utteranceId: string;
  seconds?: number;
  chunkMs?: number;
  paceMs?: number;
  deltas?: string[];
  final?: string;
};

/** Stand-in for the private Python service: same HTTP and WebSocket contract as server/conversation/wire.ts. */
export class FakeConversationService {
  sessions = new Map<string, Session>();
  controls: { id: string; action: string }[] = [];
  turns: { id: string; text: string }[] = [];
  connections = 0;
  frames: number[] = [];
  pcm: Buffer[] = [];
  drained: { generation: number; utteranceId: string }[] = [];
  /** Media connection id per evaluation, as Node opened it (the clock of the voice segments). */
  connectionIds = new Map<string, string>();
  private sockets = new Map<string, { ws: WebSocket; generation: number }>();
  private aborted = new Set<string>();
  private http: Server;
  private wss = new WebSocketServer({ noServer: true });
  url = '';
  private constructor(readonly token: string) {
    this.http = createServer((req, res) => this.route(req, res));
    this.http.on('upgrade', (req, socket, head) => {
      const match = /^\/internal\/sessions\/([^/]+)\/audio\?generation=(\d+)(?:&connectionId=([A-Za-z0-9_.:-]+))?$/.exec(req.url ?? '');
      if (
        !match ||
        req.headers.authorization !== `Bearer ${token}` ||
        !this.sessions.has(match[1]!)
      ) {
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) =>
        this.attach(ws, match[1]!, Number(match[2]), match[3]),
      );
    });
  }
  static async start(token: string) {
    const service = new FakeConversationService(token);
    await new Promise<void>((resolve) => service.http.listen(0, '127.0.0.1', resolve));
    service.url = `http://127.0.0.1:${(service.http.address() as AddressInfo).port}`;
    return service;
  }
  async close() {
    for (const { ws } of this.sockets.values()) ws.terminate();
    this.http.closeAllConnections();
    await new Promise((resolve) => this.http.close(resolve));
  }

  private attach(ws: WebSocket, id: string, generation: number, connectionId?: string) {
    this.connections++;
    this.sockets.set(id, { ws, generation });
    if (connectionId) this.connectionIds.set(id, connectionId);
    // Private handshake: the pipeline is up; the adapter only reports ready after it.
    if (connectionId) ws.send(JSON.stringify({ version: 1, generation, type: 'media.ready', connectionId, instanceId: INSTANCE }));
    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (isBinary) {
        const chunk = Buffer.from(data as Buffer);
        this.frames.push(chunk.length);
        this.pcm.push(chunk);
      } else {
        const message = JSON.parse(data.toString()) as {
          type: string;
          generation: number;
          utteranceId: string;
        };
        if (message.type === 'playback.drained')
          this.drained.push({ generation: message.generation, utteranceId: message.utteranceId });
      }
    });
    ws.on('close', () => {
      if (this.sockets.get(id)?.ws === ws) this.sockets.delete(id);
    });
  }
  /** Drops the service side of the audio socket abruptly. */
  dropSocket(id: string) {
    this.sockets.get(id)?.ws.terminate();
  }
  hasAudioSocket(id: string) {
    return this.sockets.has(id);
  }
  receivedBytes() {
    return this.pcm.reduce((n, c) => n + c.length, 0);
  }
  receivedSamples() {
    const all = Buffer.concat(this.pcm);
    return new Int16Array(all.buffer, all.byteOffset, all.length >> 1);
  }

  private route(req: IncomingMessage, res: ServerResponse) {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const json = (status: number, body: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json', 'x-service-instance': INSTANCE });
        res.end(JSON.stringify(body));
      };
      if (req.headers.authorization !== `Bearer ${this.token}`)
        return json(401, { code: 'UNAUTHORIZED' });
      const body = raw ? JSON.parse(raw) : {};
      const path = req.url ?? '';
      if (path === '/internal/llm') {
        if (req.method === 'PUT') {
          this.llm.selections.push(body);
          this.llm.job = { provider: body.provider, model: body.ollamaModel, step: 0 };
        }
        return json(200, this.llmStatus());
      }
      if (path === '/internal/sessions') {
        this.sessions.set(body.evaluationId, {
          generation: body.generation,
          paused: false,
          stopped: false,
        });
        return json(200, { ready: true, generation: body.generation, instanceId: INSTANCE });
      }
      const match = /^\/internal\/sessions\/([^/]+)\/(turns|controls|media\/detach|speak)$/.exec(path);
      const session = match && this.sessions.get(match[1]!);
      if (!match || !session) return json(404, { code: 'CONTINUITY_LOST' });
      const id = match[1]!;
      if (match[2] === 'media/detach') {
        this.sockets.get(id)?.ws.close();
        return json(200, { requestId: body.requestId, generation: body.generation, connectionId: body.connectionId, ack: true });
      }
      if (match[2] === 'speak')
        return json(200, { requestId: body.requestId, generation: body.generation, utteranceId: body.utteranceId, accepted: true });
      if (match[2] === 'turns') {
        this.turns.push({ id, text: body.text });
        return json(200, {
          requestId: body.requestId,
          turnId: body.turnId,
          generation: body.generation,
          text: `Respuesta ficticia: ${body.text}`,
        });
      }
      this.controls.push({ id, action: body.action });
      if (body.action === 'stop') session.stopped = true;
      if (body.action === 'pause') session.paused = true;
      if (body.action === 'resume') session.paused = false;
      session.generation = body.generation;
      return json(200, {
        requestId: body.requestId,
        generation: body.generation,
        action: body.action,
        ack: true,
      });
    });
  }

  /**
   * Conversation model as /internal/llm reports it. A selected model that is not installed
   * "downloads" over three status reads (0 → 50 → 100 %) and only then becomes active.
   */
  llm = {
    provider: 'ollama',
    model: 'qwen3.5:9b',
    installed: ['qwen3.5:9b'],
    selections: [] as { provider: string; ollamaModel: string }[],
    job: null as null | { provider: string; model: string; step: number },
  };
  private llmStatus() {
    const llm = this.llm;
    let job = { state: 'idle', provider: null as string | null, model: null as string | null, status: '', percent: null as number | null, error: null, warning: null };
    if (llm.job) {
      const { provider, model } = llm.job;
      const missing = !llm.installed.includes(model);
      if (missing && llm.job.step < 2) {
        job = { ...job, state: 'pulling', provider, model, status: 'Descargando el modelo', percent: llm.job.step * 50 };
        llm.job.step++;
      } else {
        if (missing) llm.installed.push(model);
        llm.provider = provider;
        llm.model = model;
        llm.job = null;
      }
    }
    return {
      active: { provider: this.llm.provider, model: this.llm.provider === 'gemini' ? 'gemini-2.5-flash' : this.llm.model },
      localModel: this.llm.model,
      localInstalled: true,
      installed: [...this.llm.installed],
      ollamaReachable: true,
      gemini: { available: false, model: 'gemini-2.5-flash' },
      geminiPausedSecs: 0,
      preference: null,
      job,
    };
  }

  /** JSON event with the generation the browser connection was opened for. */
  send(id: string, event: Record<string, unknown>) {
    const socket = this.sockets.get(id);
    if (socket?.ws.readyState === WebSocket.OPEN)
      socket.ws.send(JSON.stringify({ version: 1, generation: socket.generation, ...event }));
  }
  transcript(id: string, turnId: string, text: string) {
    this.send(id, { type: 'patient.transcript', eventId: `${turnId}-p`, turnId, inputTurnId: `i-${turnId}`, text });
  }
  /** Streams a synthetic 330 Hz tone as one playback segment, faster than real time. */
  async speak(id: string, speak: Speak) {
    const { turnId, utteranceId } = speak;
    const seconds = speak.seconds ?? 1;
    const chunkMs = speak.chunkMs ?? 100;
    const socket = this.sockets.get(id);
    if (!socket) return;
    this.aborted.delete(utteranceId);
    this.send(id, { type: 'assistant.state', state: 'speaking' });
    this.send(id, { type: 'playback.begin', turnId, utteranceId });
    for (const text of speak.deltas ?? []) this.send(id, { type: 'assistant.delta', turnId, text });
    const per = (24000 * chunkMs) / 1000;
    for (let at = 0; at < 24000 * seconds; at += per) {
      if (this.aborted.has(utteranceId)) return;
      const chunk = Buffer.alloc(per * 2);
      for (let i = 0; i < per; i++)
        chunk.writeInt16LE(
          Math.round(6000 * Math.sin((2 * Math.PI * 330 * (at + i)) / 24000)),
          i * 2,
        );
      if (socket.ws.readyState === WebSocket.OPEN) socket.ws.send(chunk, { binary: true });
      await new Promise((resolve) => setTimeout(resolve, speak.paceMs ?? chunkMs / 2));
    }
    if (this.aborted.has(utteranceId)) return;
    this.send(id, { type: 'playback.end', turnId, utteranceId });
    if (speak.final)
      this.send(id, { type: 'assistant.final', eventId: `${turnId}-a`, turnId, text: speak.final });
    this.send(id, { type: 'assistant.state', state: 'listening' });
  }
  /** Barge-in: cancels pending audio and tells the browser to drop what it has scheduled. */
  clear(id: string, utteranceId: string) {
    this.aborted.add(utteranceId);
    this.send(id, { type: 'playback.clear', utteranceId });
    this.send(id, { type: 'assistant.state', state: 'listening' });
  }
}
