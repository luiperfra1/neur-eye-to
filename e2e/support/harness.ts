import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { expect, type Page } from '@playwright/test';
import { FakeConversationService } from './fake-service';
import { dist } from './global-setup';
import { startPrefixProxy, type PrefixProxy } from './prefix-proxy';

export const USER = { username: 'qa-voz', name: 'Ana · QA', password: 'Ficticia-Solo-QA-2026!' };

async function freePort() {
  return new Promise<number>((resolvePort) => {
    const probe = createServer();
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolvePort(port));
    });
  });
}

export type Stack = {
  /** Origin the browser uses (the proxy when a prefix is in play). */
  origin: string;
  /** URL of the SPA entry point. */
  home: string;
  /** Prefix path ('' at the root). */
  prefix: string;
  appPort: number;
  service: FakeConversationService;
  proxy: PrefixProxy | null;
  stop(): Promise<void>;
};

/** App server + fake private service (+ optional prefix proxy with a sentinel root), all on loopback. */
export async function startStack(options: { prefix?: string; dev?: boolean } = {}): Promise<Stack> {
  const prefix = options.prefix ?? '';
  const token = randomBytes(24).toString('hex');
  const service = await FakeConversationService.start(token);
  const work = resolve('artifacts/voice-run', randomBytes(4).toString('hex'));
  mkdirSync(work, { recursive: true });
  const port = await freePort();
  const proxy = prefix ? await startPrefixProxy(port, prefix) : null;
  const origin = `http://127.0.0.1:${proxy ? proxy.port : port}`;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PORT: String(port),
    DATABASE_PATH: resolve(work, 'qa.sqlite'),
    // Set here so a RECORDINGS_DIR in the developer's .env (e.g. a server path) never leaks into the test.
    RECORDINGS_DIR: resolve(work, 'recordings'),
    COOKIE_SECURE: 'false',
    CONVERSATION_MODE: 'pipecat',
    CONVERSATION_SERVICE_URL: service.url,
    CONVERSATION_INTERNAL_TOKEN: token,
    STATIC_DIR: dist(prefix ? 'prefix' : 'root'),
    PUBLIC_BASE_PATH: prefix ? `${prefix}/` : '/',
    ...(prefix ? { PUBLIC_ORIGIN: origin } : {}),
  };
  const admin = spawnSync(
    process.execPath,
    ['node_modules/tsx/dist/cli.mjs', 'scripts/bootstrap-admin.ts', USER.username, USER.name],
    {
      env: { ...env, NEUR_EYE_ADMIN_PASSWORD: USER.password },
      encoding: 'utf8',
    },
  );
  if (admin.status !== 0) throw new Error(`bootstrap-admin: ${admin.stderr}`);
  const child: ChildProcess = spawn(
    process.execPath,
    ['node_modules/tsx/dist/cli.mjs', 'server/index.ts', ...(options.dev ? ['--dev'] : [])],
    {
      env,
      stdio: 'ignore',
      detached: true,
    },
  );
  const deadline = Date.now() + 60000;
  for (;;) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) break;
    } catch {
      // Not listening yet.
    }
    if (Date.now() > deadline) throw new Error('El servidor de pruebas no arrancó.');
    await new Promise((r) => setTimeout(r, 200));
  }
  return {
    origin,
    home: `${origin}${prefix}/`,
    prefix,
    appPort: port,
    service,
    proxy,
    async stop() {
      try {
        process.kill(-child.pid!, 'SIGTERM');
      } catch {
        // Already gone.
      }
      await new Promise((r) => setTimeout(r, 300));
      await proxy?.close();
      await service.close();
      rmSync(work, { recursive: true, force: true });
    },
  };
}

/** Instruments the page: tracks, contexts, sockets and playback nodes, plus a scriptable getUserMedia. */
export async function installProbe(page: Page) {
  await page.addInitScript(() => {
    type Probe = Record<string, unknown>;
    const probe: Probe = {
      tracks: [] as MediaStreamTrack[],
      contexts: [] as AudioContext[],
      sockets: [] as WebSocket[],
      gumCalls: 0,
      gumMode: 'real',
      constraints: null,
      release: null,
      started: 0,
      stopped: 0,
    };
    (window as unknown as { __probe: Probe }).__probe = probe;
    const devices = navigator.mediaDevices;
    const realGum = devices.getUserMedia.bind(devices);
    devices.getUserMedia = async (constraints) => {
      (probe.gumCalls as number)++;
      probe.constraints = constraints;
      if (probe.gumMode === 'deny') throw new DOMException('Denied', 'NotAllowedError');
      if (probe.gumMode === 'hold')
        await new Promise<void>((resolveHold) => (probe.release = resolveHold));
      const stream = await realGum(constraints);
      (probe.tracks as MediaStreamTrack[]).push(...stream.getTracks());
      return stream;
    };
    const NativeContext = window.AudioContext;
    window.AudioContext = class extends NativeContext {
      constructor(options?: AudioContextOptions) {
        super(options);
        (probe.contexts as AudioContext[]).push(this);
      }
    };
    const NativeSocket = window.WebSocket;
    window.WebSocket = class extends NativeSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        (probe.sockets as WebSocket[]).push(this);
      }
    } as typeof WebSocket;
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (...args) {
      (probe.started as number)++;
      return start.apply(this, args);
    };
    const stop = AudioBufferSourceNode.prototype.stop;
    AudioBufferSourceNode.prototype.stop = function (...args) {
      (probe.stopped as number)++;
      return stop.apply(this, args);
    };
  });
}

export type ProbeSummary = {
  liveTracks: number;
  openContexts: number;
  openSockets: number;
  gumCalls: number;
  started: number;
  stopped: number;
  socketUrls: string[];
  constraints: { audio: Record<string, unknown> } | null;
};
export const summary = (page: Page) =>
  page.evaluate((): ProbeSummary => {
    const probe = (window as unknown as { __probe: Record<string, any> }).__probe;
    const sockets = (probe.sockets as WebSocket[]).filter((s) => s.url.includes('/audio'));
    return {
      liveTracks: (probe.tracks as MediaStreamTrack[]).filter((t) => t.readyState === 'live')
        .length,
      openContexts: (probe.contexts as AudioContext[]).filter((c) => c.state !== 'closed').length,
      openSockets: sockets.filter((s) => s.readyState <= 1).length,
      gumCalls: probe.gumCalls,
      started: probe.started,
      stopped: probe.stopped,
      socketUrls: sockets.map((s) => s.url),
      constraints: probe.constraints,
    };
  });
export const setGum = (page: Page, mode: 'real' | 'deny' | 'hold') =>
  page.evaluate((value) => {
    (window as unknown as { __probe: Record<string, unknown> }).__probe.gumMode = value;
  }, mode);
export const releaseGum = (page: Page) =>
  page.evaluate(() => {
    (window as unknown as { __probe: { release?: () => void } }).__probe.release?.();
  });
export async function expectNoResidue(page: Page) {
  await expect
    .poll(() => summary(page).then((s) => [s.liveTracks, s.openContexts, s.openSockets]))
    .toEqual([0, 0, 0]);
}

export async function login(page: Page, stack: Stack) {
  await page.goto(stack.home);
  await page.getByLabel('Usuario', { exact: true }).fill(USER.username);
  await page.getByLabel('Contraseña', { exact: true }).fill(USER.password);
  await page.getByRole('button', { name: 'Entrar en mi espacio' }).click();
  await expect(page.getByRole('heading', { name: 'Hola, Ana.' })).toBeVisible();
}

const api = (stack: Stack, path: string) => `${stack.origin}${stack.prefix}/api${path}`;
/** Creates a fictional patient and an evaluation through the API, then opens the session screen. */
export async function openSession(page: Page, stack: Stack, options: { recordAudio?: boolean } = {}) {
  const headers = { 'X-Neur-Eye': '1' };
  const open = (await (await page.request.get(api(stack, '/evaluations'))).json()) as {
    id: string;
    status: string;
  }[];
  for (const item of open.filter(
    (e) => !['completed', 'cancelled', 'interrupted'].includes(e.status),
  ))
    await page.request.post(api(stack, `/evaluations/${item.id}/control`), {
      headers,
      data: { action: 'cancel' },
    });
  const patient = await page.request.post(api(stack, '/patients'), {
    headers,
    data: {
      code: `V-${Date.now() % 100000}`,
      alias: 'Paciente ficticio',
      ageRange: 'No indicado',
      context: 'Caso ficticio de comprobación.',
      observations: '',
      difficulties: [],
      adaptations: [],
    },
  });
  const created = (await patient.json()) as { id: string };
  const evaluation = await page.request.post(api(stack, '/evaluations'), {
    headers,
    data: { patientId: created.id, scaleId: 'technical-demo', storeTranscript: false, recordAudio: options.recordAudio ?? false },
  });
  expect(evaluation.status(), await evaluation.text()).toBe(201);
  const { id } = (await evaluation.json()) as { id: string };
  await page.goto(`${stack.home}#/session/${id}`);
  await expect(page.getByRole('heading', { name: 'Escuchando', exact: true })).toBeVisible();
  return id;
}
