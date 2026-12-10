import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { Store } from '../server/database';
import { createApp } from '../server/app';
import { mockConfig } from '../server/conversation/config';
import { patientInput, type Evaluation } from '../shared/domain';
import type { LlmStatus } from '../shared/llm';

const TOKEN = 'x'.repeat(40);
const status = (over: Partial<LlmStatus> = {}): LlmStatus => ({
  active: { provider: 'ollama', model: 'qwen3.5:9b' },
  localModel: 'qwen3.5:9b',
  localInstalled: true,
  installed: ['qwen3.5:9b'],
  ollamaReachable: true,
  gemini: { available: true, model: 'gemini-3.5-flash-lite' },
  geminiPausedSecs: 0,
  preference: null,
  job: { state: 'idle', provider: null, model: null, status: '', percent: null, error: null, warning: null },
  ...over,
});

/** The voice service's /internal/llm, recording what Node sends. */
async function fakeService() {
  const seen: Array<{ method: string; auth: string | undefined; body: unknown }> = [];
  let busy = false;
  const read = (req: IncomingMessage) =>
    new Promise<string>((resolve) => {
      let data = '';
      req.on('data', (c) => (data += c));
      req.on('end', () => resolve(data));
    });
  const server = createServer(async (req, res) => {
    const body = await read(req);
    seen.push({ method: req.method!, auth: req.headers.authorization, body: body ? JSON.parse(body) : undefined });
    if (req.url !== '/internal/llm') return res.writeHead(404).end();
    if (req.method === 'PUT' && busy) return res.writeHead(409, { 'Content-Type': 'application/json' }).end('{"code":"LLM_SWITCH_BUSY"}');
    const sel = body ? (JSON.parse(body) as { provider: string; ollamaModel: string }) : null;
    if (sel) busy = true;
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(
      JSON.stringify(
        sel
          ? status({ job: { state: 'pulling', provider: sel.provider, model: sel.ollamaModel, status: 'downloading', percent: 40, error: null, warning: null } })
          : status(),
      ),
    );
  });
  server.listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, close: () => server.close() };
}

async function app(conversation: typeof mockConfig) {
  const store = new Store(':memory:');
  const { app, errors } = createApp(store, { conversation, narrator: async () => null });
  app.use(errors);
  const http = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => http.once('listening', r));
  const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}/api`;
  const init = await fetch(`${base}/auth/bootstrap`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Neur-Eye': '1' },
    body: JSON.stringify({ name: 'Terapeuta de prueba', username: 'test', password: 'Test-only-passphrase-2026' }),
  });
  const cookie = init.headers.get('set-cookie')!.split(';')[0]!;
  const request = (path: string, method = 'GET', body?: unknown) =>
    fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Neur-Eye': '1', Cookie: cookie },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  return { store, request, close: () => (http.close(), store.close()) };
}

test('llm: Node relays the status and the switch to the voice service, with its token, and audits it', async () => {
  const service = await fakeService();
  const a = await app({ ...mockConfig, mode: 'pipecat', serviceUrl: service.url, token: TOKEN });
  try {
    const got = await a.request('/conversation/llm');
    assert.equal(got.status, 200);
    assert.equal(((await got.json()) as LlmStatus).active.model, 'qwen3.5:9b');
    assert.equal(service.seen[0]!.auth, `Bearer ${TOKEN}`);

    assert.equal((await a.request('/conversation/llm', 'PUT', { provider: 'ollama', ollamaModel: 'rm -rf /' })).status, 400);
    assert.equal((await a.request('/conversation/llm', 'PUT', { provider: 'otro', ollamaModel: 'x' })).status, 400);
    const put = await a.request('/conversation/llm', 'PUT', { provider: 'ollama', ollamaModel: 'llama3.2' });
    assert.equal(put.status, 200);
    assert.equal(((await put.json()) as LlmStatus).job.state, 'pulling');
    assert.deepEqual(service.seen.at(-1)!.body, { provider: 'ollama', ollamaModel: 'llama3.2' });
    assert.ok(a.store.audits().some((x) => x.action === 'conversation.llm_changed' && x.entityId === 'ollama:llama3.2'));
    const again = await a.request('/conversation/llm', 'PUT', { provider: 'gemini', ollamaModel: 'llama3.2' });
    assert.equal(again.status, 409, 'one switch at a time');

    // Not while an evaluation runs.
    const patient = a.store.savePatient(
      patientInput.parse({ code: 'L-1', alias: 'Caso ficticio', ageRange: '60–79', context: '', observations: '', difficulties: [], adaptations: [] }),
      'test',
    );
    const live = { id: randomUUID(), patientId: patient.id, status: 'active' } as Evaluation;
    a.store.insertEvaluation(
      { ...live, patientAlias: 'x', patientCode: 'L-1', therapist: 't', scaleId: 's', scaleTitle: 's', scaleVersion: '1', assistantState: 'inactive', startedAt: new Date().toISOString(), endedAt: null, durationSeconds: 0, notes: '', storeTranscript: false, messages: [], promptVersion: '1', result: null, revision: 1 },
      'test',
    );
    const during = await a.request('/conversation/llm', 'PUT', { provider: 'ollama', ollamaModel: 'qwen3.5:9b' });
    assert.equal(during.status, 409);
    assert.match(((await during.json()) as { error: string }).error, /evaluación en curso/);
  } finally {
    a.close();
    service.close();
  }
});

test('llm: without the voice service there is nothing to switch', async () => {
  const a = await app(mockConfig);
  try {
    const got = await a.request('/conversation/llm');
    assert.equal(got.status, 404);
    assert.match(((await got.json()) as { error: string }).error, /servicio de voz/);
  } finally {
    a.close();
  }
});
