import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket } from 'ws';
import { AppError } from '../../shared/domain';
import type { Auth } from '../auth';
import type { Sessions } from '../sessions';
import type { MediaEvent, MediaSink, VoiceConversationAdapter } from './adapter';
import { PCM, clientMessage, type PublicMessage } from './wire';

type Lease = { authHash: string; generation: number; expires: number };
/** Short-lived, in-memory permission to open the media socket. It never starts capture by itself. */
export class MediaLeases {
  private leases = new Map<string, Lease>();
  constructor(private ttlMs = 30000) {}
  issue(evaluationId: string, authHash: string, generation: number) {
    this.leases.set(evaluationId, { authHash, generation, expires: Date.now() + this.ttlMs });
  }
  consume(evaluationId: string, authHash: string, generation: number) {
    const lease = this.leases.get(evaluationId);
    this.leases.delete(evaluationId);
    return Boolean(
      lease &&
      lease.expires > Date.now() &&
      lease.authHash === authHash &&
      lease.generation === generation,
    );
  }
  revoke(evaluationId: string) {
    this.leases.delete(evaluationId);
  }
}

export const mediaPath = (evaluationId: string) => `api/evaluations/${evaluationId}/audio`;
const route =
  /^\/api\/evaluations\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/audio$/;

export type GatewayOptions = {
  sessions: Sessions;
  auth: Auth;
  leases: MediaLeases;
  publicOrigin?: string;
  /** A reverse proxy normally strips the prefix; set this only when it is forwarded. */
  basePath?: string;
  rejectUnknownPaths?: boolean;
  checkIntervalMs?: number;
};
export type MediaGateway = { close(): void };

function reject(socket: Duplex, status: number, text: string) {
  socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}
function expectedOrigin(req: IncomingMessage, publicOrigin?: string) {
  if (publicOrigin) return publicOrigin;
  const secure = Boolean((req.socket as { encrypted?: boolean }).encrypted);
  return `${secure ? 'https' : 'http'}://${req.headers.host}`;
}
const technicalReasons = new Set([
  'paused',
  'stopped',
  'resumed',
  'detached',
  'disabled',
  'server',
]);

export function attachMediaGateway(server: Server, options: GatewayOptions): MediaGateway {
  const { sessions, auth, leases } = options;
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: PCM.maxMessageBytes,
    perMessageDeflate: false,
  });
  const conns = new Map<string, { shutdown(reason: string): void }>();
  const base = (options.basePath ?? '/').replace(/\/$/, '');

  function connect(ws: WebSocket, id: string, authHash: string, adapter: VoiceConversationAdapter) {
    const generation = adapter.generation;
    let seq = 0;
    let closing = false;
    let ready = false;
    let alive = true;
    let openUtterance: string | null = null;
    let lastUtterance: string | null = null;
    // An utterance can be reported as drained once, and only after the service finished it.
    const finished = new Set<string>();
    const turnOf = new Map<string, string>();
    const aligned = new Set<string>();
    let tokens = PCM.maxInputBytesPerSecond * 2;
    let refilled = Date.now();
    let unbind = () => {};
    const send = (message: PublicMessage) => {
      if (ws.readyState === WebSocket.OPEN)
        ws.send(JSON.stringify({ ...message, version: 1, evaluationId: id, seq: seq++ }));
    };
    const timer = setInterval(() => {
      if (!auth.sessionActive(authHash)) return shutdown('SESSION_EXPIRED', true);
      if (!alive) return shutdown('CLIENT_TIMEOUT', true);
      alive = false;
      ws.ping();
    }, options.checkIntervalMs ?? 5000);
    timer.unref();
    function shutdown(reason: string, pause = false) {
      if (closing) return;
      closing = true;
      clearInterval(timer);
      unbind();
      conns.delete(id);
      if (!technicalReasons.has(reason)) send({ type: 'media.error', generation, code: reason });
      ws.close(1000);
      setTimeout(() => ws.terminate(), 1000).unref();
      if (pause) {
        // Detach media with the current generation first; pausing bumps generation and would race with detach.
        void adapter
          .detachMedia()
          .catch(() => {})
          .finally(() => {
            void sessions.action(id, 'pause', 'system').catch(() => {});
          });
      } else if (!['paused', 'stopped', 'disabled', 'server'].includes(reason)) {
        void adapter.detachMedia().catch(() => {});
      }
    }
    conns.set(id, { shutdown: (reason) => shutdown(reason) });
    unbind = sessions.bindMedia(id, (reason) => shutdown(reason));
    ws.on('pong', () => (alive = true));

    const sink: MediaSink = {
      audio(chunk) {
        // Only audio inside an open segment of the current generation reaches the browser.
        if (!openUtterance || ws.readyState !== WebSocket.OPEN) return;
        if (ws.bufferedAmount > PCM.maxOutputBacklogBytes) return shutdown('BACKPRESSURE', true);
        ws.send(chunk, { binary: true });
      },
      event(event: MediaEvent) {
        if (event.generation !== generation) return;
        if (event.type === 'playback.begin') {
          openUtterance = lastUtterance = event.utteranceId;
          turnOf.set(event.utteranceId, event.turnId);
          sessions.setMediaState(id, { playbackState: 'playing' });
        } else if (event.type === 'playback.end') {
          if (openUtterance === event.utteranceId) {
            openUtterance = null;
            finished.add(event.utteranceId);
          }
        } else if (event.type === 'playback.clear') {
          openUtterance = null;
          // Clearing audio never touches the chat messages: only the playback state changes.
          finished.clear();
          turnOf.clear();
          sessions.setMediaState(id, { playbackState: 'idle' });
        }
        send(event);
      },
      closed: (reason) => shutdown(reason),
    };
    ws.on('message', (data, isBinary) => {
      if (closing) return;
      if (isBinary) {
        const chunk = Buffer.from(data as Buffer);
        if (!ready || chunk.length === 0 || chunk.length % 2)
          return shutdown('INVALID_AUDIO', true);
        const now = Date.now();
        tokens = Math.min(
          PCM.maxInputBytesPerSecond * 2,
          tokens + ((now - refilled) / 1000) * PCM.maxInputBytesPerSecond,
        );
        refilled = now;
        tokens -= chunk.length;
        if (tokens < 0) return shutdown('RATE_LIMIT', true);
        adapter.receivePcm(chunk);
        return;
      }
      let json: unknown = null;
      try {
        json = JSON.parse(data.toString());
      } catch {
        // Falls through to the schema rejection below.
      }
      const parsed = clientMessage.safeParse(json);
      if (!parsed.success) return shutdown('INVALID_MESSAGE', true);
      if (parsed.data.type === 'recording.align') {
        // Once per recording, after the first audio was sent: only then is this connection's clock known.
        if (ready && !aligned.has(parsed.data.recordingId)) {
          aligned.add(parsed.data.recordingId);
          try {
            sessions.linkRecording(id, parsed.data.recordingId, parsed.data.pcmOffsetMs);
          } catch {
            // Without the link the recording plays whole; only its split by voice is missing.
          }
        }
        return;
      }
      if (parsed.data.type === 'playback.drained') {
        if (parsed.data.generation !== generation) return;
        if (!finished.delete(parsed.data.utteranceId)) return;
        adapter.playbackDrained(parsed.data.utteranceId, parsed.data.generation);
        const turn = turnOf.get(parsed.data.utteranceId);
        turnOf.delete(parsed.data.utteranceId);
        if (turn) sessions.audioDelivered(id, turn);
        if (parsed.data.utteranceId === lastUtterance && !openUtterance)
          sessions.setMediaState(id, { playbackState: 'idle' });
      }
    });
    // A socket that disappears without a disable request pauses the evaluation.
    ws.on('close', () => shutdown('detached', true));
    ws.on('error', () => ws.terminate());
    adapter
      .attachMedia(sink)
      .then(() => {
        if (closing) return;
        ready = true;
        send({
          type: 'media.ready',
          generation,
          inputRate: PCM.inputRate,
          outputRate: PCM.outputRate,
        });
        sessions.setMediaState(id, { captureState: 'on' });
      })
      .catch(() => {
        if (closing) return;
        sessions.setMediaState(id, { captureState: 'error' });
        shutdown('MEDIA_UNAVAILABLE');
      });
  }

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const pathname = new URL(req.url ?? '/', 'http://internal').pathname;
    const match = route.exec(
      base && pathname.startsWith(base) ? pathname.slice(base.length) : pathname,
    );
    if (!match) {
      if (options.rejectUnknownPaths ?? true) reject(socket, 404, 'Not Found');
      return;
    }
    const id = match[1]!;
    if (req.headers.origin !== expectedOrigin(req, options.publicOrigin))
      return reject(socket, 403, 'Forbidden');
    const authHash = auth.sessionHash(req);
    if (!authHash) return reject(socket, 401, 'Unauthorized');
    if (conns.has(id)) return reject(socket, 409, 'Conflict');
    let adapter: VoiceConversationAdapter;
    try {
      adapter = sessions.voiceAdapter(id);
    } catch (error) {
      return reject(socket, error instanceof AppError ? error.status : 404, 'Conflict');
    }
    if (!leases.consume(id, authHash, adapter.generation)) return reject(socket, 403, 'Forbidden');
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (conns.has(id)) return ws.close(1013);
      connect(ws, id, authHash, adapter);
    });
  };
  server.on('upgrade', onUpgrade);
  return {
    close() {
      server.off('upgrade', onUpgrade);
      for (const conn of [...conns.values()]) conn.shutdown('server');
      wss.close();
    },
  };
}
