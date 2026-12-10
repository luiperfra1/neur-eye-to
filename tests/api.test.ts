import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { Store } from '../server/database';
import { createApp } from '../server/app';

test('authenticated HTTP story, CSRF, validation, notes, session uniqueness and logout', async () => {
  const store = new Store(':memory:');
  const { app, sessions, errors } = createApp(store);
  app.use(errors);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  let cookie = '';
  async function request(
    path: string,
    method = 'GET',
    body?: unknown,
    extra: Record<string, string> = {},
  ) {
    const response = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Neur-Eye': '1', Cookie: cookie, ...extra },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return response;
  }
  try {
    assert.equal((await request('/patients')).status, 401);
    const init = await request('/auth/bootstrap', 'POST', {
      name: 'Terapeuta de prueba',
      username: 'test',
      password: 'Test-only-passphrase-2026',
    });
    assert.equal(init.status, 200);
    cookie = init.headers.get('set-cookie')!.split(';')[0]!;
    assert.match(init.headers.get('set-cookie')!, /HttpOnly/);
    assert.match(init.headers.get('set-cookie')!, /SameSite=Strict/);
    assert.equal(
      (
        await request('/auth/bootstrap', 'POST', {
          name: 'Other',
          username: 'other',
          password: 'Test-only-passphrase-2026',
        })
      ).status,
      409,
    );
    const input = {
      code: 'HTTP-001',
      alias: 'Ficticio API',
      ageRange: 'No indicado',
      context: '',
      observations: '',
      difficulties: [],
      adaptations: [],
    };
    assert.equal(
      (await request('/patients', 'POST', input, { Origin: 'https://evil.example' })).status,
      403,
    );
    assert.equal((await request('/patients', 'POST', input, { 'X-Neur-Eye': '' })).status, 403);
    assert.equal((await request('/patients', 'POST', { ...input, email: 'extra' })).status, 400);
    const created = await request('/patients', 'POST', input);
    assert.equal(created.status, 201);
    const patient = (await created.json()) as { id: string };
    const updated = await request(`/patients/${patient.id}`, 'PUT', {
      ...input,
      observations: 'Observación ficticia.',
    });
    assert.equal(updated.status, 200);
    const start = await request('/evaluations', 'POST', {
      patientId: patient.id,
      scaleId: 'technical-demo',
      storeTranscript: false,
    });
    assert.equal(start.status, 201);
    const evaluation = (await start.json()) as { id: string };
    assert.equal(
      (
        await request('/evaluations', 'POST', {
          patientId: patient.id,
          scaleId: 'technical-demo',
          storeTranscript: false,
        })
      ).status,
      409,
    );
    assert.equal(
      (await request(`/evaluations/${evaluation.id}/messages`, 'POST', { text: 'continuar' }))
        .status,
      200,
    );
    assert.equal(
      (await request(`/evaluations/${evaluation.id}/control`, 'POST', { action: 'pause' })).status,
      200,
    );
    assert.equal(
      (await request(`/evaluations/${evaluation.id}/control`, 'POST', { action: 'resume' })).status,
      200,
    );
    const completed = await request(`/evaluations/${evaluation.id}/control`, 'POST', {
      action: 'complete',
    });
    assert.equal(completed.status, 200);
    const notes = await request(`/evaluations/${evaluation.id}/notes`, 'PUT', {
      notes: 'Demostración técnica terminada.',
    });
    assert.equal(notes.status, 200);
    const detail = (await (await request(`/evaluations/${evaluation.id}`)).json()) as {
      notes: string;
      messages: unknown[];
      result: unknown;
      status: string;
    };
    assert.equal(detail.status, 'completed');
    assert.equal(detail.notes, 'Demostración técnica terminada.');
    assert.deepEqual(detail.messages, []);
    assert.equal(detail.result, null);
    const history = (await (await request('/evaluations')).json()) as unknown[];
    assert.equal(history.length, 1);
    const audit = JSON.stringify(await (await request('/audit')).json());
    assert.ok(!audit.includes('continuar'));
    assert.ok(!audit.includes('Observación ficticia'));
    assert.equal(
      (await request(`/patients/${patient.id}/archive`, 'POST', { archived: true })).status,
      200,
    );
    assert.equal(
      (await request('/settings', 'PUT', { retentionDays: 0, storeTranscripts: true })).status,
      400,
    );
    assert.equal((await request('/settings', 'PUT', { retentionDays: 90, storeTranscripts: true })).status, 200);
    assert.equal((await request('/settings', 'PUT', { retentionDays: null, storeTranscripts: true })).status, 200, 'indefinite');
    assert.equal((await request('/auth/logout', 'POST', {})).status, 200);
    assert.equal((await request('/patients')).status, 401);
    const wrong = { username: 'test', password: 'Wrong-test-passphrase' };
    for (let i = 0; i < 8; i++)
      assert.equal((await request('/auth/login', 'POST', wrong)).status, 401);
    assert.equal((await request('/auth/login', 'POST', wrong)).status, 429);
  } finally {
    await sessions.shutdown();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  }
});
