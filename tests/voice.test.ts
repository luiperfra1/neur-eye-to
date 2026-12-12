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
/** The fake Python process identity: every response and the media ready name it, as the real service does. */
const INSTANCE = 'py-test-instance';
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
async function fakePython(
  opts: { dropAcks?: boolean; readyMode?: 'ok' | 'never' | 'wrong-id'; initDelayMs?: number; dropDetach?: boolean } = {},
) {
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
      res.setHeader('x-service-instance', INSTANCE);
      if (!known) return res.writeHead(404).end(JSON.stringify({ code: 'CONTINUITY_LOST' }));
      if (req.url === '/internal/sessions') {
        const reply = () => res.end(JSON.stringify({ ready: true, generation: body.generation, instanceId: INSTANCE }));
        return opts.initDelayMs ? void setTimeout(reply, opts.initDelayMs) : reply();
      }
      if (req.url!.endsWith('/media/detach')) {
        if (opts.dropDetach) return res.writeHead(500).end(JSON.stringify({ code: 'BROKEN' }));
        return res.end(JSON.stringify({ ...body, ack: true }));
      }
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
  wss.on('connection', (ws, req) => {
    sockets.push(ws);
    const query = new URL(req.url!, 'http://x').searchParams;
    const mode = opts.readyMode ?? 'ok';
    if (mode === 'never') return;
    ws.send(
      JSON.stringify({
        version: 1,
        generation: Number(query.get('generation')),
        type: 'media.ready',
        connectionId: mode === 'wrong-id' ? 'other' : query.get('connectionId'),
        instanceId: INSTANCE,
      }),
    );
  });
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

async function boot(
  py: { url: string },
  storeTranscript = false,
  opts: { env?: Record<string, string>; checkIntervalMs?: number; early?: boolean } = {},
) {
  const store = new Store(':memory:');
  const config = loadConversationConfig({
    ...goodEnv,
    CONVERSATION_SERVICE_URL: py.url,
    ...opts.env,
  });
  const { app, sessions, errors, auth, leases } = createApp(store, { conversation: config });
  app.use(errors);
  const server: Server = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', r));
  const gateway = attachMediaGateway(server, {
    sessions,
    auth,
    leases,
    ...(opts.checkIntervalMs ? { checkIntervalMs: opts.checkIntervalMs } : {}),
  });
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
  // Readiness is observed (the adapter reports captureState=ready), never assumed with a sleep.
  const ready = async (deadlineMs = 5000) => {
    const end = Date.now() + deadlineMs;
    for (;;) {
      const e = await (await request(`/evaluations/${evaluation.id}`)).json();
      if (e.captureState === 'ready') return;
      if (Date.now() > end) throw new Error('adapter never became ready');
      await wait(10);
    }
  };
  if (!opts.early) await ready();
  const close = async () => {
    gateway.close();
    await sessions.shutdown();
    server.close();
    server.closeAllConnections();
  };
  return { store, sessions, request, evaluation, ws, close, port, ready, cookie: () => cookie };
}
async function until(check: () => boolean, deadlineMs = 5000) {
  const end = Date.now() + deadlineMs;
  while (!check()) {
    if (Date.now() > end) throw new Error('condition not met before the deadline');
    await wait(10);
  }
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
    const generation = await enable(t);
    const ws = t.ws();
    const frames: any[] = [];
    ws.on('message', (d, bin) => !bin && frames.push(JSON.parse(d.toString())));
    assert.equal(await outcome(ws), 'open');
    await until(() => py.sockets.length > 0);
    const internal = py.sockets[0]!;
    const base = { version: 1, generation };
    const event = (e: object) => internal.send(JSON.stringify({ ...base, ...e }));
    event({ type: 'patient.transcript', eventId: 'e1:patient', turnId: 'e1', inputTurnId: 'i-e1', text: 'hola voz' });
    event({ type: 'patient.transcript', eventId: 'e1:patient', turnId: 'e1', inputTurnId: 'i-e1', text: 'hola voz' });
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
    const generation = await enable(t);
    const ws = t.ws();
    const errors: string[] = [];
    ws.on('message', (d, bin) => !bin && errors.push(d.toString()));
    await outcome(ws);
    await until(() => py.sockets.length > 0);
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

const once = (ws: WebSocket, match: (m: any) => boolean) =>
  new Promise<any>((resolve, reject) => {
    const onMessage = (d: Buffer, bin: boolean) => {
      if (bin) return;
      const m = JSON.parse(d.toString());
      if (!match(m)) return;
      ws.off('message', onMessage);
      resolve(m);
    };
    ws.on('message', onMessage);
    ws.once('close', () => reject(new Error('closed')));
  });
const closed = (ws: WebSocket) =>
  new Promise<void>((resolve) =>
    ws.readyState === WebSocket.CLOSED ? resolve() : ws.once('close', () => resolve()),
  );
async function enable(t: Awaited<ReturnType<typeof boot>>) {
  const r = await t.request(`/evaluations/${t.evaluation.id}/media`, 'POST', { action: 'enable' });
  assert.equal(r.status, 200);
  const lease = await r.json();
  assert.equal(typeof lease.generation, 'number');
  assert.equal(typeof lease.path, 'string');
  return lease.generation as number;
}

test('the private ready (with connection id) precedes the public one', async () => {
  const py = await fakePython();
  const t = await boot(py);
  try {
    await enable(t);
    const ws = t.ws();
    const messages: any[] = [];
    ws.on('message', (d, bin) => !bin && messages.push(JSON.parse(d.toString())));
    const ready = await once(ws, (m) => m.type === 'media.ready');
    assert.equal(ready.outputRate, 24000);
    assert.equal(messages[0].type, 'media.ready');
    assert.equal(py.sockets.length, 1);
  } finally {
    await t.close();
    py.close();
  }
});

for (const readyMode of ['never', 'wrong-id'] as const) {
  test(`no valid private ready (${readyMode}) means no public ready and a media error`, async () => {
    const py = await fakePython({ readyMode });
    const t = await boot(py, false, { env: { CONVERSATION_MEDIA_READY_TIMEOUT_MS: '300' } });
    try {
      await enable(t);
      const ws = t.ws();
      const messages: any[] = [];
      ws.on('message', (d, bin) => !bin && messages.push(JSON.parse(d.toString())));
      await closed(ws);
      assert.ok(!messages.some((m) => m.type === 'media.ready'));
      assert.ok(messages.some((m) => m.type === 'media.error'));
    } finally {
      await t.close();
      py.close();
    }
  });
}

test('playback.drained is forwarded once, and only for an utterance the service finished', async () => {
  const py = await fakePython();
  const t = await boot(py);
  try {
    const generation = await enable(t);
    const ws = t.ws();
    await outcome(ws);
    await once(ws, (m) => m.type === 'media.ready');
    const internal = py.sockets[0]!;
    const received: any[] = [];
    internal.on('message', (d, bin) => !bin && received.push(JSON.parse(d.toString())));
    const event = (e: object) => internal.send(JSON.stringify({ version: 1, generation, ...e }));
    event({ type: 'playback.begin', turnId: 't1', utteranceId: 'u1' });
    event({ type: 'playback.end', turnId: 't1', utteranceId: 'u1' });
    event({ type: 'playback.begin', turnId: 't2', utteranceId: 'u2' });
    await once(ws, (m) => m.type === 'playback.begin' && m.utteranceId === 'u2');
    const drained = (utteranceId: string) =>
      ws.send(JSON.stringify({ version: 1, type: 'playback.drained', generation, utteranceId }));
    drained('u2'); // still playing
    drained('nope'); // never existed
    drained('u1');
    drained('u1'); // duplicate
    event({ type: 'playback.end', turnId: 't2', utteranceId: 'u2' });
    await once(ws, (m) => m.type === 'playback.end' && m.utteranceId === 'u2');
    drained('u2'); // finished now: the last one the service must see
    while (!received.some((m) => m.utteranceId === 'u2')) await wait(10);
    assert.deepEqual(
      received.filter((m) => m.type === 'playback.drained').map((m) => m.utteranceId),
      ['u1', 'u2'],
    );
  } finally {
    await t.close();
    py.close();
  }
});

test('an expired cookie stops audio and pauses the evaluation', async () => {
  const py = await fakePython();
  const t = await boot(py, false, { checkIntervalMs: 50 });
  try {
    await enable(t);
    const ws = t.ws();
    await outcome(ws);
    await once(ws, (m) => m.type === 'media.ready');
    const gone = closed(ws);
    t.store.db.prepare('DELETE FROM auth_sessions').run();
    await gone;
    while (!py.calls.some((c) => c.path.endsWith('/controls') && c.body.action === 'pause'))
      await wait(10);
    assert.notEqual(py.sockets[0]!.readyState, WebSocket.OPEN);
  } finally {
    await t.close();
    py.close();
  }
});

test('losing the event stream stops audio and pauses the evaluation', async () => {
  const py = await fakePython();
  const t = await boot(py);
  try {
    await enable(t);
    const ws = t.ws();
    await outcome(ws);
    await once(ws, (m) => m.type === 'media.ready');
    const abort = new AbortController();
    const stream = await fetch(`http://127.0.0.1:${t.port}/api/evaluations/${t.evaluation.id}/events`, {
      headers: { Cookie: t.cookie() },
      signal: abort.signal,
    });
    assert.equal(stream.status, 200);
    const gone = closed(ws);
    abort.abort();
    await gone;
    while (!py.calls.some((c) => c.path.endsWith('/controls') && c.body.action === 'pause'))
      await wait(10);
    await until(() => (t.sessions.get(t.evaluation.id) as any).status === 'paused');
  } finally {
    await t.close();
    py.close();
  }
});

test('enabling media before the adapter is ready never yields a public ready', async () => {
  const py = await fakePython({ initDelayMs: 400 });
  const t = await boot(py, false, { early: true });
  try {
    const e = await (await t.request(`/evaluations/${t.evaluation.id}`)).json();
    assert.notEqual(e.captureState, 'ready');
    const r = await t.request(`/evaluations/${t.evaluation.id}/media`, 'POST', { action: 'enable' });
    if (r.status === 200) {
      const ws = t.ws();
      const messages: any[] = [];
      ws.on('message', (d, bin) => !bin && messages.push(JSON.parse(d.toString())));
      await closed(ws).catch(() => {});
      assert.ok(!messages.some((m) => m.type === 'media.ready'));
    } else {
      assert.ok(r.status >= 400);
    }
  } finally {
    await t.close();
    py.close();
  }
});

test('disable waits for the remote detach confirmation and re-enable reuses the same service session', async () => {
  const py = await fakePython();
  const t = await boot(py);
  try {
    for (let round = 0; round < 2; round++) {
      await enable(t);
      const ws = t.ws();
      await outcome(ws);
      await once(ws, (m) => m.type === 'media.ready');
      const r = await t.request(`/evaluations/${t.evaluation.id}/media`, 'POST', { action: 'disable' });
      assert.equal(r.status, 200);
      // The 200 means the service already confirmed: the call is on record.
      assert.equal(py.calls.filter((c) => c.path.endsWith('/media/detach')).length, round + 1);
    }
    assert.equal(py.calls.filter((c) => c.path === '/internal/sessions').length, 1);
  } finally {
    await t.close();
    py.close();
  }
});

test('an unconfirmed detach fails the disable and blocks re-enable until it is confirmed', async () => {
  const py = await fakePython({ dropDetach: true });
  const t = await boot(py);
  try {
    await enable(t);
    const ws = t.ws();
    await outcome(ws);
    await once(ws, (m) => m.type === 'media.ready');
    const off = await t.request(`/evaluations/${t.evaluation.id}/media`, 'POST', { action: 'disable' });
    assert.equal(off.status, 502);
    const again = await t.request(`/evaluations/${t.evaluation.id}/media`, 'POST', { action: 'enable' });
    assert.equal(again.status, 409);
  } finally {
    await t.close();
    py.close();
  }
});

test('streaming: one stable message per turn, final confirms it, interruptions are marked, late events ignored', async () => {
  const py = await fakePython();
  const t = await boot(py);
  try {
    const generation = await enable(t);
    const ws = t.ws();
    assert.equal(await outcome(ws), 'open');
    await until(() => py.sockets.length > 0);
    const internal = py.sockets[0]!;
    const send = (e: object) => internal.send(JSON.stringify({ version: 1, generation, ...e }));
    const messages = async () =>
      (await (await t.request(`/evaluations/${t.evaluation.id}`)).json()).messages as any[];

    // Turn A: two deltas, then a partial interruption.
    send({ type: 'patient.transcript', eventId: 'a:patient', turnId: 'a', inputTurnId: 'i-a', text: 'hola' });
    send({ type: 'assistant.delta', turnId: 'a', text: 'Uno, ', deltaSeq: 1, tokenAt: 1, emitAt: 2 });
    send({ type: 'assistant.delta', turnId: 'a', text: 'dos', deltaSeq: 2, tokenAt: 3, emitAt: 4 });
    await until(() => true);
    await wait(150);
    let m = (await messages()).filter((x) => x.role === 'assistant');
    assert.deepEqual(m.map((x) => [x.turnId, x.text, x.status]), [['a', 'Uno, dos', 'streaming']]);
    send({ type: 'assistant.interrupted', turnId: 'a', textComplete: false });
    send({ type: 'assistant.delta', turnId: 'a', text: ' tres', deltaSeq: 3 }); // late: must not grow
    await wait(150);
    m = (await messages()).filter((x) => x.role === 'assistant');
    assert.deepEqual(m.map((x) => [x.text, x.status]), [['Uno, dos', 'interrupted']]);

    // Turn B: final confirms the same message; a later audio interruption keeps the full text.
    send({ type: 'patient.transcript', eventId: 'b:patient', turnId: 'b', inputTurnId: 'i-b', text: 'otra' });
    send({ type: 'assistant.delta', turnId: 'b', text: 'Hola', deltaSeq: 1 });
    send({ type: 'assistant.final', eventId: 'b:assistant', turnId: 'b', text: 'Hola mundo.' });
    send({ type: 'assistant.interrupted', turnId: 'b', textComplete: true });
    send({ type: 'assistant.delta', turnId: 'a', text: 'zombi', deltaSeq: 9 }); // old turn
    send({ type: 'playback.clear', generation });
    await wait(200);
    m = (await messages()).filter((x) => x.role === 'assistant');
    assert.deepEqual(
      m.map((x) => [x.turnId, x.text, x.status, Boolean(x.audioInterrupted)]),
      [['a', 'Uno, dos', 'interrupted', false], ['b', 'Hola mundo.', 'complete', true]],
    );
  } finally {
    await t.close();
    py.close();
  }
});

test('review-fast: the public seq stays strictly increasing whatever deltaSeq a turn reports', async () => {
  const py = await fakePython();
  const t = await boot(py);
  try {
    const generation = await enable(t);
    const ws = t.ws();
    const seqs: number[] = [];
    const deltas: number[] = [];
    ws.on('message', (d, bin) => {
      if (bin) return;
      const m = JSON.parse(d.toString());
      seqs.push(m.seq);
      if (m.type === 'assistant.delta') deltas.push(m.deltaSeq);
    });
    assert.equal(await outcome(ws), 'open');
    await until(() => py.sockets.length > 0);
    const send = (e: object) => py.sockets[0]!.send(JSON.stringify({ version: 1, generation, ...e }));
    send({ type: 'patient.transcript', eventId: 'a:patient', turnId: 'a', inputTurnId: 'i-a', text: 'hola' });
    send({ type: 'playback.clear', generation });
    send({ type: 'assistant.delta', turnId: 'a', text: 'x', deltaSeq: 1 });
    send({ type: 'assistant.delta', turnId: 'a', text: 'y', deltaSeq: 2 });
    send({ type: 'playback.begin', turnId: 'a', utteranceId: 'u1' });
    send({ type: 'assistant.final', eventId: 'a:assistant', turnId: 'a', text: 'xy' });
    send({ type: 'patient.transcript', eventId: 'b:patient', turnId: 'b', inputTurnId: 'i-b', text: 'otra' });
    send({ type: 'assistant.delta', turnId: 'b', text: 'z', deltaSeq: 1 });
    await until(() => deltas.length === 3);
    assert.deepEqual(deltas, [1, 2, 1]);
    assert.ok(seqs.every((s, i) => i === 0 || s > seqs[i - 1]!), `seqs ${seqs}`);
  } finally {
    await t.close();
    py.close();
  }
});

test('review-fast: a second enable gets 409 and never detaches the live connection', async () => {
  const py = await fakePython();
  const t = await boot(py);
  try {
    await enable(t);
    const ws = t.ws();
    assert.equal(await outcome(ws), 'open');
    await until(() => py.sockets.length > 0);
    const enableAgain = () => t.request(`/evaluations/${t.evaluation.id}/media`, 'POST', { action: 'enable' });
    assert.equal((await enableAgain()).status, 409);
    const [x, y] = await Promise.all([enableAgain(), enableAgain()]);
    assert.deepEqual([x.status, y.status], [409, 409]);
    assert.equal(ws.readyState, WebSocket.OPEN);
    assert.equal(py.calls.filter((c) => c.path.endsWith('/media/detach')).length, 0);
  } finally {
    await t.close();
    py.close();
  }
});

// Since the paged history (79013a4) there is no 200-message cap: the 200th completes from streaming and later ones are kept.
test('review-fast: the 200th message can complete from streaming and the history keeps growing past it', async () => {
  const py = await fakePython();
  const t = await boot(py);
  try {
    const generation = await enable(t);
    const ws = t.ws();
    assert.equal(await outcome(ws), 'open');
    await until(() => py.sockets.length > 0);
    const send = (e: object) => py.sockets[0]!.send(JSON.stringify({ version: 1, generation, ...e }));
    for (let i = 0; i < 199; i++)
      send({ type: 'patient.transcript', eventId: `p${i}:patient`, turnId: `p${i}`, inputTurnId: `i-p${i}`, text: `m${i}` });
    const count = async () => (await (await t.request(`/evaluations/${t.evaluation.id}`)).json()).messages.length;
    await until(() => (t.sessions.get(t.evaluation.id) as any).messages.length === 199, 8000);
    send({ type: 'assistant.delta', turnId: 'p198', text: 'Hola' });
    await until(() => (t.sessions.get(t.evaluation.id) as any).messages.length === 200);
    send({ type: 'assistant.final', eventId: 'p198:assistant', turnId: 'p198', text: 'Hola mundo.' });
    await until(() => (t.sessions.get(t.evaluation.id) as any).messages[199].status === 'complete');
    const e = t.sessions.get(t.evaluation.id) as any;
    assert.equal(e.status, 'active');
    assert.equal(await count(), 200);
    send({ type: 'patient.transcript', eventId: 'extra:patient', turnId: 'extra', inputTurnId: 'i-extra', text: 'otro' });
    await until(() => (t.sessions.get(t.evaluation.id) as any).messages.length === 201);
    assert.equal((t.sessions.get(t.evaluation.id) as any).status, 'active');
  } finally {
    await t.close();
    py.close();
  }
});

test('speaker separation: the voice service tells the enrollment state and whose voice a turn was, never the voiceprint', async () => {
  const py = await fakePython();
  const t = await boot(py);
  try {
    const generation = await enable(t);
    const ws = t.ws();
    assert.equal(await outcome(ws), 'open');
    await until(() => py.sockets.length > 0);
    const send = (e: object) => py.sockets[0]!.send(JSON.stringify({ version: 1, generation, ...e }));
    send({ type: 'voice.profile', state: 'learning', speechMs: 4000, targetMs: 10000, mixed: true, relearned: 0 });
    send({ type: 'patient.voice_segment', connectionId: 'c', segment: 0, startMs: 0, endMs: 900, label: 'unknown', score: null, mixed: false, spans: [] });
    send({ type: 'patient.transcript', eventId: 'o:patient', turnId: 'o', inputTurnId: 'i-o', text: 'Ponga el mantel', speaker: 'other' });
    await wait(200);
    const e = (await (await t.request(`/evaluations/${t.evaluation.id}`)).json()) as import('../shared/domain').Evaluation;
    assert.deepEqual(
      { state: e.voiceProfile!.state, speechMs: e.voiceProfile!.speechMs, mixed: e.voiceProfile!.mixed },
      { state: 'learning', speechMs: 4000, mixed: true },
    );
    assert.equal(e.messages.find((m) => m.role === 'patient')!.speaker, 'other');
    assert.notEqual(e.status, 'error', 'the new events are part of the contract');
  } finally {
    await t.close();
    py.close();
  }
});
