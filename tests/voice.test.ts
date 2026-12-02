import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as wait } from 'node:timers/promises';
import { WebSocket, WebSocketServer } from 'ws';
import { Store } from '../server/database';
import { createApp } from '../server/app';
import { attachMediaGateway } from '../server/conversation/media-gateway';
import { loadConversationConfig } from '../server/conversation/config';

const TOKEN = 'x'.repeat(40);
const goodEnv = {
  CONVERSATION_MODE: 'pipecat',
  CONVERSATION_INTERNAL_TOKEN: TOKEN,
  CONVERSATION_SERVICE_URL: 'http://127.0.0.1:9000',
};

test('config validation', () => {
  assert.equal(loadConversationConfig({}).mode, 'mock');
  assert.equal(loadConversationConfig(goodEnv).serviceUrl, 'http://127.0.0.1:9000');
  assert.throws(() => loadConversationConfig({ ...goodEnv, CONVERSATION_MODE: 'other' }));
  assert.throws(() => loadConversationConfig({ ...goodEnv, CONVERSATION_INTERNAL_TOKEN: 'short' }));
  assert.throws(() =>
    loadConversationConfig({ ...goodEnv, CONVERSATION_SERVICE_URL: 'https://example.com' }),
  );
  assert.throws(() =>
    loadConversationConfig({ ...goodEnv, CONVERSATION_SERVICE_URL: 'http://u:p@127.0.0.1:1' }),
  );
});

// Minimal stand-in for the private Python service.
async function fakePython(opts: { dropAcks?: boolean } = {}) {
  const calls: { path: string; body: any; auth?: string }[] = [];
  const sockets: WebSocket[] = [];
  let known = true;
  const http = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      calls.push({ path: req.url!, body, auth: req.headers.authorization });
      res.setHeader('Content-Type', 'application/json');
      if (!known) return res.writeHead(404).end(JSON.stringify({ code: 'CONTINUITY_LOST' }));
      if (req.url === '/internal/sessions')
        return res.end(JSON.stringify({ ready: true, generation: body.generation }));
      if (req.url!.endsWith('/controls')) {
        if (opts.dropAcks) return res.writeHead(500).end(JSON.stringify({ code: 'BROKEN' }));
        return res.end(JSON.stringify({ ...body, ack: true }));
      }
      res.end(
        JSON.stringify({ requestId: body.requestId, turnId: body.turnId, generation: body.generation, text: 'Respuesta' }),
      );
    });
  });
  const wss = new WebSocketServer({ server: http });
  wss.on('connection', (ws) => sockets.push(ws));
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  return {
    url,
    calls,
    sockets,
    forget: () => (known = false),
    close: () => {
      wss.clients.forEach((c) => c.terminate());
      http.close();
    },
  };
}

async function boot(py: { url: string }, storeTranscript = false) {
  const store = new Store(':memory:');
  const config = loadConversationConfig({ ...goodEnv, CONVERSATION_SERVICE_URL: py.url });
  const { app, sessions, errors, auth, leases } = createApp(store, { conversation: config });
  app.use(errors);
  const server: Server = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', r));
  const gateway = attachMediaGateway(server, { sessions, auth, leases });
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}/api`;
  let cookie = '';
  const request = (path: string, method = 'GET', body?: unknown) =>
    fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Neur-Eye': '1', Cookie: cookie },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const init = await request('/auth/bootstrap', 'POST', {
    name: 'Terapeuta',
    username: 'test',
    password: 'Test-only-passphrase-2026',
  });
  cookie = init.headers.get('set-cookie')!.split(';')[0]!;
  const patient = await (
    await request('/patients', 'POST', {
      code: 'V-001',
      alias: 'Caso ficticio',
      ageRange: 'No indicado',
      context: '',
      observations: '',
      difficulties: [],
      adaptations: [],
    })
  ).json();
  const evaluation = await (
    await request('/evaluations', 'POST', { patientId: patient.id, scaleId: 'technical-demo', storeTranscript })
  ).json();
  const ws = (origin = `http://127.0.0.1:${port}`, withCookie = true) =>
    new WebSocket(`ws://127.0.0.1:${port}/api/evaluations/${evaluation.id}/audio`, {
      headers: { Origin: origin, ...(withCookie ? { Cookie: cookie } : {}) },
    });
  const close = async () => {
    gateway.close();
    await sessions.shutdown();
    server.close();
    server.closeAllConnections();
  };
  return { store, request, evaluation, ws, close };
}
const outcome = (ws: WebSocket) =>
  new Promise<string>((resolve) => {
    ws.once('open', () => resolve('open'));
    ws.once('unexpected-response', (_q, res) => resolve(String(res.statusCode)));
    ws.once('error', () => resolve('error'));
  });

test('text turn uses the private service with bearer auth and stores each message once', async () => {
  const py = await fakePython();
  const t = await boot(py);
  try {
    await wait(100);
    assert.equal(py.calls[0]!.auth, `Bearer ${TOKEN}`);
    const sent = await t.request(`/evaluations/${t.evaluation.id}/messages`, 'POST', { text: 'Hola' });
    assert.equal(sent.status, 200);
    await wait(200);
    const e = await (await t.request(`/evaluations/${t.evaluation.id}`)).json();
    assert.equal(e.conversationMode, 'pipecat');
    assert.deepEqual(e.messages.map((m: any) => m.text), ['Hola', 'Respuesta']);
  } finally {
    await t.close();
    py.close();
  }
});

test('media gateway rejects missing cookie, foreign origin and missing lease', async () => {
  const py = await fakePython();
  const t = await boot(py);
  try {
    assert.notEqual(await outcome(t.ws(undefined, false)), 'open');
    assert.notEqual(await outcome(t.ws('http://evil.example')), 'open');
    assert.notEqual(await outcome(t.ws()), 'open');
  } finally {
    await t.close();
    py.close();
  }
});

test('voice: one lease, relays events, one patient transcript, drops stale generation', async () => {
  const py = await fakePython();
  const t = await boot(py);
  try {
    await wait(100);
    const lease = await t.request(`/evaluations/${t.evaluation.id}/media`, 'POST', { action: 'enable' });
    assert.equal(lease.status, 200);
    const { generation } = await lease.json();
    const ws = t.ws();
    const frames: any[] = [];
    ws.on('message', (d, bin) => !bin && frames.push(JSON.parse(d.toString())));
    assert.equal(await outcome(ws), 'open');
    await wait(150);
    const internal = py.sockets[0]!;
    const base = { version: 1, generation };
    const event = (e: object) => internal.send(JSON.stringify({ ...base, ...e }));
    event({ type: 'patient.transcript', eventId: 'e1:patient', turnId: 'e1', text: 'hola voz' });
    event({ type: 'patient.transcript', eventId: 'e1:patient', turnId: 'e1', text: 'hola voz' });
    event({ type: 'assistant.final', eventId: 'e1:assistant', turnId: 'e1', text: 'respuesta voz' });
    event({ type: 'assistant.delta', turnId: 'e1', text: 'resp' });
    internal.send(JSON.stringify({ version: 1, generation: generation - 1, type: 'assistant.final', eventId: 'old:assistant', turnId: 'old', text: 'viejo' }));
    await wait(200);
    const e = await (await t.request(`/evaluations/${t.evaluation.id}`)).json();
    assert.deepEqual(e.messages.map((m: any) => m.text), ['hola voz', 'respuesta voz']);
    assert.ok(frames.some((f) => f.type === 'assistant.delta'));
    // A lease is single-use and a second tab is refused.
    assert.notEqual(await outcome(t.ws()), 'open');
    // Pause is acknowledged by the service and closes the media socket.
    await t.request(`/evaluations/${t.evaluation.id}/control`, 'POST', { action: 'pause' });
    await wait(200);
    assert.ok(py.calls.some((c) => c.path.endsWith('/controls') && c.body.action === 'pause'));
    assert.notEqual(ws.readyState, WebSocket.OPEN);
  } finally {
    await t.close();
    py.close();
  }
});

test('invalid internal event and odd PCM are rejected', async () => {
  const py = await fakePython();
  const t = await boot(py);
  try {
    await wait(100);
    const { generation } = await (await t.request(`/evaluations/${t.evaluation.id}/media`, 'POST', { action: 'enable' })).json();
    const ws = t.ws();
    const errors: string[] = [];
    ws.on('message', (d, bin) => !bin && errors.push(d.toString()));
    await outcome(ws);
    await wait(150);
    ws.send(Buffer.alloc(3)); // odd length
    await wait(100);
    assert.ok(errors.some((m) => m.includes('media.error')) || ws.readyState !== WebSocket.OPEN);
    py.sockets[0]!.send(JSON.stringify({ version: 1, generation, type: 'bogus' }));
    await wait(150);
    const e = await (await t.request(`/evaluations/${t.evaluation.id}`)).json();
    assert.equal(e.messages.length, 0);
  } finally {
    await t.close();
    py.close();
  }
});

test('storeTranscript=false keeps nothing in the database', async () => {
  const py = await fakePython();
  const t = await boot(py);
  try {
    await wait(100);
    await t.request(`/evaluations/${t.evaluation.id}/messages`, 'POST', { text: 'privado' });
    await wait(200);
    assert.deepEqual(t.store.evaluation(t.evaluation.id).messages, []);
  } finally {
    await t.close();
    py.close();
  }
});

test('lost service continuity is reported on reconnect and the evaluation is not silently resumed', async () => {
  const py = await fakePython();
  const t = await boot(py);
  try {
    await wait(100);
    py.forget();
    await t.request(`/evaluations/${t.evaluation.id}/control`, 'POST', { action: 'pause' }).catch(() => {});
    const r = await t.request(`/evaluations/${t.evaluation.id}/control`, 'POST', { action: 'resume' });
    const e = await (await t.request(`/evaluations/${t.evaluation.id}`)).json();
    assert.ok(r.status >= 400 || e.status !== 'active' || e.assistantState === 'error');
  } finally {
    await t.close();
    py.close();
  }
});
