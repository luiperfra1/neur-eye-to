import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Store } from '../server/database';
import { createApp } from '../server/app';
import type { Narrator } from '../server/clinical/reports';
import { loadDefinition } from '../server/protocol/definition';
import { patientInput, type Evaluation } from '../shared/domain';
import type { ProtocolResult } from '../shared/protocol';

function syntheticEvaluation(patientId: string): Evaluation {
  const { definition, hash } = loadDefinition('urjc-actividad01');
  const at = '2026-06-01T10:00:00.000Z';
  const result: ProtocolResult = {
    kind: 'protocol',
    schemaVersion: 1,
    reconstructed: false,
    protocol: { id: 'urjc-actividad01', title: 'Protocolo de prueba', definitionVersion: definition.version, definitionHash: hash, interactionProfileVersion: 'test' },
    variables: definition.variables.map(({ id, name, instrument }) => ({ id, name, instrument })),
    outcome: 'partial',
    generatedAt: at,
    communicationSupport: { enabled: false, changes: [] },
    tasks: [],
    notReached: definition.nodes.filter((n) => n.lane === 'main').map(({ id, title, phase }) => ({ nodeId: id, title, phase })),
    pain: [],
    evidence: [],
    omissions: [],
    answers: [],
    scoring: { status: 'not_configured', rulesVersion: null },
  };
  return {
    id: randomUUID(), patientId, patientAlias: 'Caso ficticio', patientCode: 'CR-RACE', therapist: 'Terapeuta ficticia',
    scaleId: result.protocol.id, scaleTitle: 'Protocolo de prueba', scaleVersion: definition.version,
    status: 'interrupted', assistantState: 'ended', startedAt: at, endedAt: at, durationSeconds: 30,
    notes: '', storeTranscript: false, messages: [], promptVersion: '1', result, revision: 1, conversationMode: 'pipecat',
  };
}

test('clinical HTTP: regeneration never overwrites a newer edit, signature or first draft', { timeout: 20_000 }, async () => {
  const store = new Store(':memory:');
  let gate: { entered: Promise<void>; proceed: () => void } | undefined;
  let holdNext: Promise<void> | undefined;
  let notifyEntered: (() => void) | undefined;
  const narrator: Narrator = async () => {
    const wait = holdNext;
    if (wait) {
      holdNext = undefined;
      notifyEntered?.();
      await wait;
    }
    return null;
  };
  const servers = [narrator, async () => null].map((narrator) => {
    // Separate app instances share the database; the in-process generation lock is not shared.
    const { app, errors } = createApp(store, { narrator });
    app.use(errors);
    return app.listen(0, '127.0.0.1');
  });
  const bases = await Promise.all(servers.map(async (server) => {
    if (!server.listening) await new Promise<void>((resolve) => server.once('listening', resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  }));
  let cookie = '';
  const request = async (path: string, method: 'POST' | 'PUT', body: unknown, instance = 0) => {
    const response = await fetch(bases[instance]! + path, {
      method,
      signal: AbortSignal.timeout(6000),
      headers: { 'Content-Type': 'application/json', 'X-Neur-Eye': '1', Cookie: cookie },
      body: JSON.stringify(body),
    });
    return { status: response.status, data: (await response.json()) as Evaluation & { error?: string }, cookie: response.headers.get('set-cookie') };
  };
  async function pauseGeneration(path: string, body: unknown) {
    const entered = new Promise<void>((resolve) => { notifyEntered = resolve; });
    let proceed!: () => void;
    holdNext = new Promise<void>((resolve) => { proceed = resolve; });
    gate = { entered, proceed };
    const pending = request(path, 'POST', body);
    await Promise.race([
      entered,
      pending.then((response) => assert.fail(`narrator was not reached: ${response.status} ${response.data.error ?? ''}`)),
    ]);
    return { pending, proceed };
  }
  try {
    const auth = await request('/auth/bootstrap', 'POST', { name: 'Terapeuta de prueba', username: 'test', password: 'Test-only-passphrase-2026' });
    cookie = auth.cookie!.split(';')[0]!;
    const patient = store.savePatient(patientInput.parse({
      code: 'CR-RACE', alias: 'Caso ficticio', ageRange: '60–79', context: '', observations: '', difficulties: [], adaptations: [],
    }), 'test');
    const evaluation = syntheticEvaluation(patient.id);
    store.insertEvaluation(evaluation, 'test');
    const path = `/evaluations/${evaluation.id}/clinical-report`;

    const first = await pauseGeneration(path, { expectedRevision: null });
    const otherFirst = await request(path, 'POST', {}, 1);
    assert.equal(otherFirst.status, 200, otherFirst.data.error);
    first.proceed();
    assert.equal((await first.pending).status, 409, 'an earlier absence does not authorize replacing a first draft');
    assert.deepEqual(store.evaluation(evaluation.id).clinicalReport, otherFirst.data.clinicalReport);

    const draft = otherFirst.data.clinicalReport!;
    const edit = (revision: number, text: string) => request(path, 'PUT', { expectedRevision: revision, sections: [{ id: 'sintesis', text }] });
    const firstEdit = await edit(draft.revision, 'Primera edición ficticia.');
    assert.equal(firstEdit.status, 200, firstEdit.data.error);

    const regenerated = await pauseGeneration(path, { replaceEdited: true });
    const laterEdit = await edit(firstEdit.data.clinicalReport!.revision, 'Edición más reciente que debe conservarse.');
    assert.equal(laterEdit.status, 200, laterEdit.data.error);
    regenerated.proceed();
    const conflict = await regenerated.pending;
    assert.equal(conflict.status, 409, conflict.data.error);
    assert.match(conflict.data.error ?? '', /cambió mientras se generaba/);
    const latest = laterEdit.data.clinicalReport!;
    assert.deepEqual(store.evaluation(evaluation.id).clinicalReport, latest);
    assert.equal(store.evaluation(evaluation.id).revision, laterEdit.data.revision);
    assert.equal(store.audits().filter((a) => a.entityId === evaluation.id && a.action === 'clinical_report.regenerated').length, 0,
      'conflicts must not register as successful regenerations');

    const stale = await request(path, 'POST', { replaceEdited: true, expectedRevision: latest.revision - 1 });
    assert.equal(stale.status, 409);
    assert.match(stale.data.error ?? '', /ha cambiado desde que lo abrió/);
    const staleAbsence = await request(path, 'POST', { replaceEdited: true, expectedRevision: null });
    assert.equal(staleAbsence.status, 409);
    assert.deepEqual(store.evaluation(evaluation.id).clinicalReport, latest);

    const fresh = await request(path, 'POST', { replaceEdited: true, expectedRevision: latest.revision });
    assert.equal(fresh.status, 200, fresh.data.error);
    assert.equal(fresh.data.clinicalReport!.revision, latest.revision + 1, 'generation lock clears after conflict');

    const signing = await pauseGeneration(path, {});
    const signed = await request(`${path}/sign`, 'POST', { expectedRevision: fresh.data.clinicalReport!.revision });
    assert.equal(signed.status, 200, signed.data.error);
    signing.proceed();
    const signedConflict = await signing.pending;
    assert.equal(signedConflict.status, 409);
    assert.match(signedConflict.data.error ?? '', /se firmó mientras/);
    assert.deepEqual(store.evaluation(evaluation.id).clinicalReport, signed.data.clinicalReport);
  } finally {
    gate?.proceed();
    await Promise.all(servers.map((server) => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); })));
    store.close();
  }
});
