import express, { type ErrorRequestHandler } from 'express';
import helmet from 'helmet';
import { z } from 'zod';
import { AppError, patientInput, terminal, type User } from '../shared/domain';
import { Store } from './database';
import { Sessions } from './sessions';
import { Auth, credentials, cookiePath } from './auth';
import { loadScales } from './prompts';
import { loadConversationConfig, type ConversationConfig } from './conversation/config';
import { MockAdapter } from './conversation/mock';
import { PipecatAdapter } from './conversation/pipecat';
import { MediaLeases, mediaPath } from './conversation/media-gateway';
import { PCM } from './conversation/wire';
import type { AdapterFactory } from './conversation/adapter';
import { ClinicalReports, serviceNarrator, type Narrator } from './clinical/reports';
import { Recordings, RECORDING_LIMITS } from './recordings/recordings';
import { renderTrack } from './recordings/tracks';
import { RECORDING_TRACKS } from '../shared/voice';
import { llmSelection, llmStatus, type LlmStatus } from '../shared/llm';
import { resolve } from 'node:path';

export type AppOptions = {
  secure?: boolean;
  dev?: boolean;
  mqtt?: import('./protocol/mqtt').MqttTransport;
  conversation?: ConversationConfig;
  /** Test seam: replaces the adapter built from the conversation mode. */
  adapterFactory?: AdapterFactory;
  /** Exact external origin (https://host). Enables WSS/CSP and strict origin checks behind a proxy. */
  publicOrigin?: string;
  /** Public prefix kept by the proxy for the browser (the proxy strips it before Node). */
  basePath?: string;
  /** Local first-run endpoint. Off by default in production or behind a public origin. */
  bootstrapEnabled?: boolean;
  /** Demo patient seed endpoint. Off by default in production unless DEMO_SEED_ENABLED=true. */
  demoSeedEnabled?: boolean;
  /** Test seam: who words the clinical report (default: the voice service, or none in mock mode). */
  narrator?: Narrator;
  /** Where recordings are stored (server/index.ts: RECORDINGS_DIR, or a «recordings» folder next to the database). */
  recordingsDir?: string;
};
/** Path (below /api) of an uploaded recording piece. */
const RECORDING_CHUNK = /^\/(?:api\/)?evaluations\/[^/]+\/recordings\/[^/]+\/chunks$/;
export function createApp(store: Store, options: AppOptions = {}) {
  const app = express();
  const config = options.conversation ?? loadConversationConfig();
  const factory: AdapterFactory =
    options.adapterFactory ??
    (config.mode === 'pipecat' ? () => new PipecatAdapter(config) : () => new MockAdapter());
  const sessions = new Sessions(store, factory, config.mode);
  if (options.mqtt) sessions.attachMqtt(options.mqtt);
  const reports = new ClinicalReports(store, (id) => sessions.get(id), options.narrator ?? serviceNarrator(config));
  const leases = new MediaLeases(config.mediaLeaseTtlMs);
  const recordings = new Recordings(
    store,
    options.recordingsDir ?? resolve(process.env.RECORDINGS_DIR ?? './data/recordings'),
    (id) => store.evaluation(id),
  );
  store.onEvaluationDeleted = (id) => recordings.remove(id);
  const publicOrigin = options.publicOrigin || undefined;
  const bootstrapEnabled =
    options.bootstrapEnabled ?? !(process.env.NODE_ENV === 'production' || publicOrigin);
  const demoSeedEnabled =
    options.demoSeedEnabled ??
    (process.env.NODE_ENV !== 'production' || process.env.DEMO_SEED_ENABLED === 'true');
  const auth = new Auth(store, options.secure ?? false, cookiePath(options.basePath));
  app.disable('x-powered-by');
  // Only a loopback proxy (Nginx on the same host) may set forwarded protocol and address.
  if (publicOrigin) app.set('trust proxy', 'loopback');
  const socketOrigin = publicOrigin ? publicOrigin.replace(/^http/, 'ws') : null;
  app.use(
    helmet({
      contentSecurityPolicy: options.dev
        ? false
        : {
            directives: {
              defaultSrc: ["'self'"],
              scriptSrc: ["'self'"],
              styleSrc: ["'self'", "'unsafe-inline'"],
              imgSrc: ["'self'", 'data:'],
              connectSrc: socketOrigin ? ["'self'", socketOrigin] : ["'self'"],
              objectSrc: ["'none'"],
              frameAncestors: ["'none'"],
              upgradeInsecureRequests: null,
            },
          },
      strictTransportSecurity: options.secure ? undefined : false,
    }),
  );
  app.use((_req, res, next) => {
    res.set('Permissions-Policy', 'microphone=(self), camera=(), geolocation=()');
    next();
  });
  app.use('/api', (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  app.use('/api', (req, _res, next) => {
    // No CORS. Non-simple custom header + same-origin check protect cookie-authenticated mutations.
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      // Recording pieces are binary: the same custom header, with their own content type.
      const binary = RECORDING_CHUNK.test(req.path) && req.is('application/octet-stream');
      if (req.get('X-Neur-Eye') !== '1' || !(binary || req.is('application/json')))
        return next(new AppError(403, 'Solicitud no autorizada.'));
      const origin = req.get('origin');
      if (origin && origin !== (publicOrigin ?? `${req.protocol}://${req.get('host')}`))
        return next(new AppError(403, 'Origen no autorizado.'));
    }
    next();
  });
  // A report draft carries several long sections: only its own route accepts a larger body.
  const smallJson = express.json({ limit: '32kb' });
  const reportJson = express.json({ limit: '160kb' });
  const audioPiece = express.raw({ type: 'application/octet-stream', limit: RECORDING_LIMITS.chunkBytes });
  app.use((req, res, next) =>
    (RECORDING_CHUNK.test(req.path)
      ? audioPiece
      : /^\/api\/evaluations\/[^/]+\/clinical-report$/.test(req.path)
        ? reportJson
        : smallJson)(req, res, next),
  );
  const actor = (res: express.Response) => (res.locals.user as User).id;
  app.get('/api/health', (_req, res) =>
    res.json({ ok: true, application: 'NEUR-EYE TOS', prototype: true }),
  );
  app.get('/api/auth/status', (req, res) =>
    res.json({ configured: store.userCount() > 0, user: auth.user(req) }),
  );
  app.post('/api/auth/bootstrap', (req, res) => {
    if (!bootstrapEnabled)
      throw new AppError(404, 'La configuración inicial se realiza de forma administrativa local.');
    const ip = req.socket.remoteAddress;
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(ip ?? ''))
      throw new AppError(403, 'La configuración inicial requiere acceso local.');
    const data = credentials.parse(req.body);
    auth.bootstrap(data);
    res.json(auth.login(data, req.ip ?? 'local', res));
  });
  app.post('/api/auth/login', (req, res) =>
    res.json(auth.login(credentials.parse(req.body), req.ip ?? 'local', res)),
  );
  app.use('/api', auth.require);
  app.post('/api/auth/logout', async (req, res) => {
    const user = res.locals.user as User;
    await sessions.shutdown(user.name);
    auth.logout(req, res);
    res.json({ ok: true });
  });
  app.get('/api/patients', (_req, res) => res.json(store.patients()));
  app.post('/api/patients', (req, res) =>
    res.status(201).json(store.savePatient(patientInput.parse(req.body), actor(res))),
  );
  app.get('/api/patients/:id', (req, res) => res.json(store.patient(req.params.id!)));
  app.put('/api/patients/:id', (req, res) =>
    res.json(store.savePatient(patientInput.parse(req.body), actor(res), req.params.id!)),
  );
  app.post('/api/patients/:id/archive', (req, res) =>
    res.json(
      store.archivePatient(
        req.params.id!,
        z.object({ archived: z.boolean() }).strict().parse(req.body).archived,
        actor(res),
      ),
    ),
  );
  const initialDelta = Number(process.env.PHONON_DURATION_DELTA);
  let ttsDurationDelta =
    Number.isFinite(initialDelta) && initialDelta >= -1 && initialDelta <= 1.5
      ? Math.round(initialDelta * 100) / 100
      : 0.25;
  app.get('/api/conversation/capabilities', (_req, res) =>
    res.json({
      mode: config.mode,
      voiceAvailable: config.mode === 'pipecat',
      inputRate: PCM.inputRate,
      outputRate: PCM.outputRate,
      ttsDurationDelta,
      protocolResearchEnabled: false,
      mqtt: options.mqtt?.status() ?? { enabled: false, status: 'disabled', processingEnabled: false },
    }),
  );
  /** The voice service's conversation model: Gemini or a local Ollama model, switched from Configuración. */
  async function llmService(method: 'GET' | 'PUT', body?: unknown): Promise<LlmStatus> {
    if (config.mode !== 'pipecat') throw new AppError(404, 'El cambio de modelo requiere el servicio de voz (CONVERSATION_MODE=pipecat).');
    let response: globalThis.Response;
    try {
      response = await fetch(`${config.serviceUrl}/internal/llm`, {
        method,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.token}` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new AppError(502, 'No se pudo conectar con el servicio de voz.');
    }
    if (response.status === 409) throw new AppError(409, 'Ya hay un cambio o una descarga de modelo en curso. Espera a que termine.');
    if (response.status === 422) throw new AppError(400, 'Nombre de modelo no válido.');
    if (response.status === 501) throw new AppError(501, 'Este servicio de voz no permite cambiar de modelo.');
    if (!response.ok) throw new AppError(502, 'El servicio de voz no pudo informar de su modelo.');
    return llmStatus.parse(await response.json());
  }
  app.get('/api/conversation/llm', async (_req, res) => {
    res.json(await llmService('GET'));
  });
  app.put('/api/conversation/llm', async (req, res) => {
    const selection = llmSelection.parse(req.body);
    // A session in course keeps the model it started with.
    if (store.evaluations().some((e) => ['active', 'paused', 'error'].includes(e.status)))
      throw new AppError(409, 'Hay una evaluación en curso: cambia el modelo cuando termine.');
    const status = await llmService('PUT', selection);
    store.audit(actor(res), 'conversation.llm_changed', `${selection.provider}:${selection.ollamaModel}`.slice(0, 120));
    res.json(status);
  });
  app.post('/api/conversation/tts-pace', async (req, res) => {
    const { durationDelta } = z
      .object({ durationDelta: z.number().min(-1).max(1.5) })
      .strict()
      .parse(req.body);
    const rounded = Math.round(durationDelta * 100) / 100;
    if (config.mode === 'pipecat') {
      let response: globalThis.Response;
      try {
        response = await fetch(`${config.serviceUrl}/internal/tts/pace`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${config.token}`,
          },
          body: JSON.stringify({ durationDelta: rounded }),
          signal: AbortSignal.timeout(config.controlTimeoutMs),
        });
      } catch {
        throw new AppError(502, 'No se pudo conectar con el servicio de voz para ajustar el ritmo.');
      }
      if (!response.ok) {
        throw new AppError(502, 'No se pudo ajustar la velocidad de la voz en el servicio.');
      }
      const data = z.object({ durationDelta: z.number() }).parse(await response.json());
      ttsDurationDelta = Math.round(data.durationDelta * 100) / 100;
    } else {
      ttsDurationDelta = rounded;
    }
    store.audit(actor(res), 'conversation.tts_pace', 'tts');
    res.json({ durationDelta: ttsDurationDelta });
  });
  app.get('/api/scales', (_req, res) => res.json(loadScales()));
  app.get('/api/evaluations', (_req, res) =>
    res.json(
      store.evaluations().map((e) => {
        const live = sessions.get(e.id);
        return { ...live, messages: [] };
      }),
    ),
  );
  app.post('/api/evaluations', async (req, res) => {
    const data = z
      .object({
        patientId: z.string().uuid(),
        scaleId: z.string().max(80),
        storeTranscript: z.boolean(),
        recordAudio: z.boolean().default(false),
      })
      .strict()
      .parse(req.body);
    res
      .status(201)
      .json(
        await sessions.start(
          data.patientId,
          data.scaleId,
          data.storeTranscript,
          actor(res),
          (res.locals.user as User).name,
          data.recordAudio,
        ),
      );
  });
  app.get('/api/evaluations/:id', (req, res) => res.json(sessions.get(req.params.id!)));
  const partParams = z.object({ id: z.string().uuid(), part: z.string().uuid() });
  app.post('/api/evaluations/:id/recordings/:part/chunks', (req, res) => {
    const { id, part } = partParams.parse(req.params);
    const { seq, mime } = z
      .object({ seq: z.coerce.number().int().min(0).max(100_000), mime: z.string().max(40) })
      .strict()
      .parse(req.query);
    if (!Buffer.isBuffer(req.body)) throw new AppError(400, 'Fragmento de audio no válido.');
    recordings.append(id, part, seq, mime, req.body, actor(res));
    res.json({ ok: true });
  });
  app.post('/api/evaluations/:id/recordings/:part/finish', (req, res) => {
    const { id, part } = partParams.parse(req.params);
    const { durationMs } = z.object({ durationMs: z.number().min(0).max(24 * 3600 * 1000) }).strict().parse(req.body);
    recordings.finish(id, part, durationMs);
    res.json({ ok: true });
  });
  app.get('/api/evaluations/:id/recordings', (req, res) => {
    const id = z.string().uuid().parse(req.params.id);
    store.evaluation(id);
    res.json(
      recordings.list(id).map((part) => {
        const timeline = sessions.voiceTimeline.forRecording(id, part.id);
        return timeline ? { ...part, timeline } : part;
      }),
    );
  });
  // One track of a part: the patient's voice, the assistant, or the rest of the room (WAV, downloaded).
  app.get('/api/evaluations/:id/recordings/:part/tracks/:track', async (req, res) => {
    const { id, part, track } = partParams.extend({ track: z.enum(RECORDING_TRACKS) }).parse(req.params);
    const file = recordings.file(id, part);
    const wav = await renderTrack(config, file.path, track, sessions.voiceTimeline.forRecording(id, part));
    store.audit(actor(res), `recording.track_downloaded.${track}`, id);
    const number = recordings.list(id).find((p) => p.id === part)?.part ?? 0;
    res
      .set({
        'Content-Type': 'audio/wav',
        'Content-Disposition': `attachment; filename="grabacion-parte-${number}-${track}.wav"`,
        'Cache-Control': 'no-store',
      })
      .send(wav);
  });
  app.get('/api/evaluations/:id/recordings/:part/audio', (req, res, next) => {
    const { id, part } = partParams.parse(req.params);
    const file = recordings.file(id, part);
    // Range requests let the player seek; the browser keeps it only for this page (no-store).
    res.sendFile(file.path, { headers: { 'Content-Type': file.mime, 'Content-Disposition': 'inline' }, dotfiles: 'deny' }, (error) => {
      if (error && !res.headersSent) next(error);
    });
  });
  app.get('/api/evaluations/:id/messages', (req, res) => {
    const { before } = z.object({ before: z.string().uuid() }).strict().parse(req.query);
    res.json(sessions.messagesBefore(req.params.id!, before));
  });
  app.post('/api/evaluations/:id/messages', async (req, res) => {
    const data = z
      .object({ text: z.string().trim().min(1).max(4000) })
      .strict()
      .parse(req.body);
    res.json(await sessions.send(req.params.id!, data.text, actor(res)));
  });
  const enabling = new Set<string>();
  app.post('/api/evaluations/:id/media', async (req, res) => {
    const { action } = z
      .object({ action: z.enum(['enable', 'disable']) })
      .strict()
      .parse(req.body);
    const id = req.params.id!;
    if (action === 'disable') {
      leases.revoke(id);
      await sessions.detachMedia(id);
      return res.json({ ok: true });
    }
    const adapter = sessions.voiceAdapter(id);
    // Live media is refused first, and the reservation is taken synchronously so a concurrent
    // request can never reach (or close) the connection that won.
    if (sessions.hasMedia(id) || enabling.has(id))
      throw new AppError(409, 'La voz ya está activa en otra pestaña.');
    enabling.add(id);
    try {
      if (adapter.detachPending) {
        // A previous close was never confirmed: capture stays blocked until it is.
        try {
          await adapter.detachMedia();
        } catch {
          throw new AppError(409, 'El cierre anterior de la voz aún no está confirmado.');
        }
      }
      if (sessions.hasMedia(id)) throw new AppError(409, 'La voz ya está activa en otra pestaña.');
      leases.issue(id, auth.sessionHash(req)!, adapter.generation);
    } finally {
      enabling.delete(id);
    }
    res.json({
      generation: adapter.generation,
      version: PCM.version,
      inputRate: PCM.inputRate,
      outputRate: PCM.outputRate,
      frameBytes: PCM.frameBytes,
      path: mediaPath(id),
    });
  });
  app.post('/api/evaluations/:id/control', async (req, res) => {
    const data = z
      .object({
        action: z.enum([
          'pause',
          'resume',
          'reconnect',
          'complete',
          'cancel',
          'interrupt',
          'simulate-error',
        ]),
      })
      .strict()
      .parse(req.body);
    res.json(await sessions.action(req.params.id!, data.action, actor(res)));
  });
  app.post('/api/evaluations/:id/protocol/control', (req, res) => {
    res.json(sessions.protocolControl(req.params.id!, req.body));
  });
  app.post('/api/evaluations/:id/voice-profile', async (req, res) => {
    z.object({ action: z.literal('relearn') }).strict().parse(req.body);
    res.json(await sessions.relearnVoice(req.params.id!, actor(res)));
  });
  app.patch('/api/evaluations/:id/interaction-settings', (req, res) => {
    res.json(sessions.protocolSettings(req.params.id!, req.body, actor(res)));
  });
  app.get('/api/evaluations/:id/protocol', (req, res) => {
    res.json(sessions.protocolState(req.params.id!));
  });
  app.put('/api/evaluations/:id/notes', (req, res) => {
    const data = z
      .object({ notes: z.string().trim().max(4000) })
      .strict()
      .parse(req.body);
    const e = store.evaluation(req.params.id!);
    if (!terminal(e.status))
      throw new AppError(409, 'Guarda las observaciones una vez cerrada la evaluación.');
    e.notes = data.notes;
    e.revision++;
    store.transaction(() => {
      store.saveEvaluation(e);
      store.audit(actor(res), 'evaluation.notes_updated', e.id);
    });
    res.json(e);
  });
  app.post('/api/evaluations/:id/clinical-report', async (req, res) => {
    res.json(await reports.generate(req.params.id!, req.body, res.locals.user as User));
  });
  app.put('/api/evaluations/:id/clinical-report', (req, res) => {
    res.json(reports.edit(req.params.id!, req.body, res.locals.user as User));
  });
  app.post('/api/evaluations/:id/clinical-report/sign', (req, res) => {
    res.json(reports.sign(req.params.id!, req.body, res.locals.user as User));
  });
  app.post('/api/evaluations/:id/clinical-report/addenda', (req, res) => {
    res.json(reports.addendum(req.params.id!, req.body, res.locals.user as User));
  });
  app.get('/api/evaluations/:id/events', (req, res, next) => {
    try {
      sessions.get(req.params.id!);
    } catch (error) {
      return next(error);
    }
    res.set({
      'Content-Type': 'text/event-stream',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    let closed = false;
    const unsubscribe = sessions.subscribe(req.params.id!, (e) => {
      // The turn-by-turn speech numbers grow with the session and the live view does not use them.
      const { speech: _speech, ...live } = e;
      if (!closed) res.write(`data: ${JSON.stringify(live)}\n\n`);
    });
    const heartbeat = setInterval(() => {
      if (!auth.user(req)) {
        res.end();
        return;
      }
      res.write(': heartbeat\n\n');
    }, 10000);
    res.on('close', () => {
      closed = true;
      clearInterval(heartbeat);
      unsubscribe();
    });
  });
  app.get('/api/settings', (_req, res) => res.json(store.settings()));
  app.put('/api/settings', (req, res) => {
    const settings = z
      .object({
        storeTranscripts: z.boolean(),
        retentionDays: z.number().int().min(1).max(365).nullable(),
        recordAudio: z.boolean().optional(),
      })
      .strict()
      .parse(req.body);
    // Older clients do not send the recording permission: it keeps its current value.
    const next = { ...settings, recordAudio: settings.recordAudio ?? store.settings().recordAudio !== false };
    store.setSettings(next, actor(res));
    res.json(store.settings());
  });
  app.get('/api/audit', (_req, res) => res.json(store.audits()));
  app.post('/api/demo/seed', (_req, res) => {
    if (!demoSeedEnabled)
      throw new AppError(404, 'Los datos de demostración no están habilitados en producción.');
    const examples = [
      {
        code: 'DEMO-001',
        alias: 'Marta · demo',
        ageRange: '60–79',
        context: 'Caso ficticio para demostración del proyecto.',
        observations: 'Permitir que complete sus respuestas con tranquilidad.',
        difficulties: ['comunicacion'],
        adaptations: ['Tiempo de respuesta ampliado'],
      },
      {
        code: 'DEMO-002',
        alias: 'José · demo',
        ageRange: '60–79',
        context: 'Caso ficticio. Sin evaluación clínica.',
        observations: '',
        difficulties: [],
        adaptations: [],
      },
      {
        code: 'DEMO-003',
        alias: 'Paula · demo',
        ageRange: '40–59',
        context: 'Caso ficticio para revisar accesibilidad.',
        observations: '',
        difficulties: ['audicion'],
        adaptations: ['Intervención de la terapeuta'],
      },
      {
        code: 'DEMO-004',
        alias: 'Carlos · demo',
        ageRange: '40–59',
        context: 'Caso ficticio para demostración.',
        observations: '',
        difficulties: ['motricidad'],
        adaptations: [],
      },
    ];
    for (const data of examples)
      if (!store.patients().some((p) => p.code.toLowerCase() === data.code.toLowerCase()))
        store.savePatient(patientInput.parse(data), actor(res));
    res.json(store.patients());
  });
  app.use('/api', (_req, _res, next) => next(new AppError(404, 'Recurso no encontrado.')));
  const errors: ErrorRequestHandler = (error: unknown, req, res, _next) => {
    if (res.headersSent) {
      res.end();
      return;
    }
    if (error instanceof z.ZodError) {
      res.status(400).json({ error: error.issues[0]?.message ?? 'Datos no válidos.' });
      return;
    }
    if (error instanceof AppError) {
      res.status(error.status).json({ error: error.message, ...error.extra });
      return;
    }
    if (error instanceof SyntaxError) {
      res.status(400).json({ error: 'JSON no válido.' });
      return;
    }
    // Body parsers reject an oversized or malformed body with a 4xx of their own; it is not a server failure.
    const parser = (error ?? {}) as { status?: unknown; expose?: unknown };
    if (typeof parser.status === 'number' && parser.status >= 400 && parser.status < 500 && parser.expose === true) {
      res.status(parser.status).json({ error: parser.status === 413 ? 'El envío es demasiado grande.' : 'Solicitud no válida.' });
      return;
    }
    // The person sees a generic message; the administrator finds the cause in the service log (journalctl).
    console.error(`Error no previsto en ${req.method} ${req.path}:`, error);
    res.status(500).json({ error: 'No se pudo completar la operación. Inténtalo de nuevo.' });
  };
  return { app, store, sessions, errors, auth, leases, config };
}
