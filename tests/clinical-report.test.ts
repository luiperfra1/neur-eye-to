import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Store } from '../server/database';
import { createApp } from '../server/app';
import { buildFindings, loadMapping } from '../server/clinical/findings';
import { factsForModel, rejectReason, templateSections } from '../server/clinical/narrative';
import type { Narrator } from '../server/clinical/reports';
import { loadDefinition } from '../server/protocol/definition';
import type { ClinicalReport } from '../shared/clinical';
import { patientInput, type Evaluation } from '../shared/domain';
import type { Evidence, EvidenceStatus, ProtocolResult, TaskResult } from '../shared/protocol';

const CURRENT = loadDefinition('urjc-actividad01');
const OLD = loadDefinition('urjc-actividad01@1.0.0');

type Mark = [variable: number, nodeId: string, weight?: 1 | 0.5, status?: EvidenceStatus];
function result(opts: {
  version?: '1.0.0' | '1.1.0';
  outcome?: ProtocolResult['outcome'];
  marks?: Mark[];
  resolved?: string[];
  pain?: number[];
  spoke?: boolean;
}): ProtocolResult {
  const loaded = opts.version === '1.0.0' ? OLD : CURRENT;
  const main = loaded.definition.nodes.filter((n) => n.lane === 'main');
  const resolved = opts.resolved ?? main.map((n) => n.id);
  const tasks: TaskResult[] = resolved.map((id) => {
    const n = loaded.node(id);
    return {
      nodeId: id,
      visitId: `v-${id}`,
      phase: n.phase,
      title: n.title,
      type: n.type,
      lane: n.lane,
      status: n.type === 'motor' ? 'completed' : 'answered',
      response: null,
      resolution: n.type === 'motor' ? 'vision_observed' : null,
      repetitions: { requested: 0, automatic: 0 },
      current: false,
      score: null,
      scoreNote: 'not_configured',
    };
  });
  const evidence: Evidence[] = (opts.marks ?? []).map(([variable, nodeId, weight = 1, status = 'observed'], i) => ({
    id: `e${i}`,
    variable,
    weight,
    nodeId,
    visitId: `v-${nodeId}`,
    branchId: `${nodeId}.b01`,
    status,
    source: 'patient',
    rule: null,
    text: `Observación en ${nodeId}`,
    at: '2026-01-01T10:00:00.000Z',
  }));
  return {
    kind: 'protocol',
    schemaVersion: 1,
    reconstructed: false,
    protocol: { id: 'urjc-actividad01', title: 't', definitionVersion: loaded.definition.version, definitionHash: loaded.hash, interactionProfileVersion: 'x' },
    variables: loaded.definition.variables.map(({ id, name, instrument }) => ({ id, name, instrument })),
    outcome: opts.outcome ?? 'completed',
    generatedAt: '2026-01-01T10:00:00.000Z',
    communicationSupport: { enabled: false, changes: [] },
    tasks,
    notReached: main.filter((n) => !resolved.includes(n.id)).map((n) => ({ nodeId: n.id, title: n.title, phase: n.phase })),
    pain: (opts.pain ?? []).map((value, i) => ({
      nodeId: ['F0.1.dolor', '2.2.q7', 'F2.4'][i]!,
      visitId: 'v',
      index: (i + 1) as 1 | 2 | 3,
      value,
      valid: true,
      source: 'patient',
      at: '2026-01-01T10:00:00.000Z',
    })),
    evidence,
    omissions: [],
    answers: opts.spoke
      ? [{ id: 'a1', nodeId: 'F0.3.dia', visitId: 'v-F0.3.dia', branchId: 'F0.3.dia.b01', trigger: 'answer', numericValue: null, source: 'patient', at: '2026-01-01T10:00:00.000Z' }]
      : [],
    scoring: { status: 'not_configured', rulesVersion: null },
  };
}
function evaluation(patientId: string, startedAt: string, r: ProtocolResult, status: Evaluation['status'] = 'completed'): Evaluation {
  return {
    id: randomUUID(),
    patientId,
    patientAlias: 'Caso ficticio',
    patientCode: 'CR-1',
    therapist: 'Terapeuta ficticia',
    scaleId: 'urjc-actividad01',
    scaleTitle: 'Protocolo',
    scaleVersion: r.protocol.definitionVersion,
    status,
    assistantState: 'ended',
    startedAt,
    endedAt: startedAt,
    durationSeconds: 900,
    notes: '',
    storeTranscript: false,
    messages: [],
    promptVersion: '1',
    result: r,
    revision: 1,
    conversationMode: 'pipecat',
  };
}

test('clinical: findings sum observed marks only, with coverage and the reference item of each step', () => {
  const e = evaluation('p', '2026-06-01T10:00:00.000Z', result({
    marks: [
      [1, 'F3.1'],
      [1, '6.3'],
      [6, '2.1', 0.5],
      [1, 'F2.2', 1, 'unknown'],
      [16, '6.4', 1, 'simulated'],
    ],
    pain: [2, 3, 1],
    spoke: true,
  }));
  const f = buildFindings(e, []);
  const memory = f.domains.find((d) => d.variable === 1)!;
  assert.equal(memory.observed, 2);
  assert.equal(memory.sum, 2);
  assert.equal(memory.unknown, 1, 'an undetermined observation is listed, never summed');
  const nodes = CURRENT.definition.nodes.filter((n) => n.branches.some((b) => b.marks?.some((m) => m.variable === 1)));
  assert.deepEqual(memory.coverage, { evaluated: nodes.filter((n) => n.lane === 'main').length, total: nodes.length });
  assert.match(memory.marks.find((m) => m.nodeId === '6.3')!.item!, /RBMT ítems 1 y 2/);
  assert.equal(f.domains.find((d) => d.variable === 6)!.sum, 0.5);
  const mood = f.domains.find((d) => d.variable === 16)!;
  assert.equal(mood.sum, 0, 'a simulated observation is shown but not summed');
  assert.equal(mood.simulated, 1);
  assert.ok(f.quiet.some((q) => q.variable === 7));
  assert.ok(f.recommendations.some((r) => r.startsWith('Memoria') && r.includes('RBMT')));
  assert.ok(f.recommendations.some((r) => r.startsWith('Disartria')), 'R3: articulation is judged by the clinician when the person spoke');
  assert.ok(f.limitations.some((l) => l.includes('0 a 5') && l.includes('BPI-SF')));
  assert.deepEqual(f.current.pain, [2, 3, 1]);
  const text = templateSections(f);
  assert.match(text.sintesis, /Memoria \(−2\)/);
  assert.match(text.dominios, /RBMT/);
  assert.match(text.evolucion, /No hay valoraciones anteriores/);
});

test('clinical: a partial evaluation says so and does not read missing marks as normal', () => {
  const r = result({ outcome: 'interrupted', resolved: ['F0.1.saludo', 'F0.1.dolor', 'F0.2'], marks: [[1, 'F0.1.dolor']] });
  const f = buildFindings(evaluation('p', '2026-06-01T10:00:00.000Z', r), []);
  assert.ok(f.limitations.some((l) => l.includes('interrumpida') && l.includes('no indica normalidad')));
  assert.ok(f.recommendations.some((l) => l.startsWith('Completar la valoración')));
  assert.equal(f.current.tasks.reached, 3);
  const quietGait = f.quiet.find((q) => q.variable === 7)!;
  assert.equal(quietGait.coverage!.evaluated, 0, 'no step able to mark gait was evaluated');
});

test('clinical: evolution covers 24 months, flags partial sessions and protocol versions, and quantifies small changes', () => {
  const p = 'patient';
  const now = '2026-06-01T10:00:00.000Z';
  const resolved = ['F3.1', '6.3', '2.1'];
  const current = evaluation(p, now, result({ resolved, marks: [[1, 'F3.1'], [1, '6.3'], [6, '2.1', 0.5]], pain: [3] }));
  const history = [
    evaluation(p, '2024-03-01T10:00:00.000Z', result({ marks: [[1, 'F3.1']] })), // outside the window
    evaluation(p, '2025-01-10T10:00:00.000Z', result({ version: '1.0.0', marks: [[1, 'F3.1']], pain: [1] })),
    evaluation(p, '2025-11-20T10:00:00.000Z', result({ outcome: 'partial', resolved, marks: [[1, 'F3.1'], [1, '6.3']], pain: [2] }), 'interrupted'),
    evaluation('someone-else', '2026-01-01T10:00:00.000Z', result({ marks: [[1, 'F3.1']] })),
    evaluation(p, '2026-07-01T10:00:00.000Z', result({})), // later than the current one
  ];
  const f = buildFindings(current, history);
  assert.equal(f.evolution.previous.length, 2);
  assert.deepEqual(f.evolution.versions, ['1.0.0', '1.1.0']);
  assert.ok(f.limitations.some((l) => l.includes('v1.0.0') && l.includes('v1.1.0')), 'a version change is stated explicitly');
  assert.ok(f.limitations.some((l) => l.includes('1 de las 2 valoraciones anteriores no se completaron')));
  const memory = f.evolution.changes.find((c) => c.variable === 1)!;
  assert.deepEqual([memory.from, memory.to, memory.delta, memory.fromFirst], [2, 2, 0, null], 'the earlier protocol version is not a comparable baseline');
  const neglect = f.evolution.changes.find((c) => c.variable === 6)!;
  assert.equal(neglect.delta, 0.5, 'even a slight change is reported, with its size');
  assert.deepEqual(f.evolution.painChange, { from: 2, to: 3 });
  const text = templateSections(f).evolucion;
  assert.match(text, /Heminegligencia de 0 a −0,5 \(0,5 más de marcas\)/);
  assert.match(text, /Sin cambios en las marcas comparables: Memoria \(−2\)/);
  assert.match(text, /parcial/);
  assert.match(text, /v1\.0\.0, v1\.1\.0/);
});

test('clinical: identical coverage counts with different task IDs do not create an apparent improvement', () => {
  const prior = evaluation('p', '2026-03-01T10:00:00.000Z',
    result({ outcome: 'partial', resolved: ['F3.1'], marks: [[1, 'F3.1']] }), 'interrupted');
  const current = evaluation('p', '2026-06-01T10:00:00.000Z', result({ outcome: 'partial', resolved: ['6.3'] }), 'interrupted');
  const f = buildFindings(current, [prior]);
  const c = f.evolution.changes.find((row) => row.variable === 1)!;
  assert.equal(f.current.variables[1]!.coverage?.evaluated, 1);
  assert.equal(f.evolution.previous[0]!.variables[1]!.coverage?.evaluated, 1);
  assert.deepEqual([c.from, c.to, c.delta, c.coverageChanged], [1, 0, null, true]);
  assert.match(templateSections(f).evolucion, /No comparable con la anterior: Memoria .*anterior: −1 .*actual: 0/);
  assert.doesNotMatch(templateSections(f).evolucion, /menos de marcas|Sin cambios/);
});

test('clinical: unreached, uncertain and unsupported legacy observations never produce a delta', () => {
  const before = evaluation('p', '2026-03-01T10:00:00.000Z', result({ resolved: ['F3.1'], marks: [[1, 'F3.1']] }));
  const cases = [
    result({ outcome: 'partial', resolved: [] }),
    result({ resolved: ['F3.1'], marks: [[1, 'F3.1', 1, 'unknown']] }),
    result({ resolved: ['F3.1'], marks: [[1, 'F3.1', 1, 'simulated']] }),
    { ...result({ resolved: ['F3.1'] }), reconstructed: true },
    { ...result({ resolved: ['F3.1'] }), protocol: { ...before.result!.protocol, definitionHash: 'unverified-historical-definition' } },
  ];
  for (const r of cases) {
    const f = buildFindings(evaluation('p', '2026-06-01T10:00:00.000Z', r), [before]);
    assert.equal(f.evolution.changes.find((row) => row.variable === 1)?.delta, null);
    assert.match(templateSections(f).evolucion, /No comparable con la anterior/);
  }
  assert.match(templateSections(buildFindings(evaluation('p', '2026-06-01T10:00:00.000Z', cases[0]!), [before])).evolucion, /actual: no evaluada/);
});

test('clinical: the first session delta is evaluated independently of the preceding session', () => {
  const first = evaluation('p', '2026-01-01T10:00:00.000Z', result({ resolved: ['F3.1'], marks: [[1, 'F3.1']] }));
  const prior = evaluation('p', '2026-03-01T10:00:00.000Z', result({ resolved: ['6.3'] }));
  const current = evaluation('p', '2026-06-01T10:00:00.000Z', result({ resolved: ['F3.1'] }));
  const f = buildFindings(current, [prior, first]);
  const memory = f.evolution.changes.find((row) => row.variable === 1)!;
  assert.equal(memory.delta, null);
  assert.equal(memory.fromFirst, -1);
  assert.match(templateSections(f).evolucion, /Respecto a la primera valoración del periodo, en variables comparables: Memoria 1 menos de marcas/);
});

test('clinical: the model may only word the findings', () => {
  const f = buildFindings(evaluation('p', '2026-06-01T10:00:00.000Z', result({ marks: [[1, 'F3.1'], [1, '6.3']], pain: [2] })), []);
  const facts = factsForModel(f);
  const template = templateSections(f);
  const dump = JSON.stringify(facts);
  for (const leak of ['Caso ficticio', 'CR-1', 'Terapeuta ficticia', '2026-06-01']) assert.ok(!dump.includes(leak), `${leak} must not reach the model`);
  const memory = f.domains.find((d) => d.variable === 1)!.coverage!;
  assert.equal(rejectReason(`Se observaron 2 marcas en Memoria (−2), en ${memory.evaluated} de ${memory.total} tareas.`, facts, template), null);
  assert.match(rejectReason('Se observaron 47 marcas en Memoria.', facts, template)!, /cifras que no están/);
  assert.match(rejectReason('Se observaron 3 marcas en Memoria.', facts, template)!, /no cuentan lo mismo/, 'a small number that exists elsewhere is still caught');
  assert.match(rejectReason('Los hallazgos son compatibles con una demencia leve.', facts, template)!, /diagnósticos/);
  assert.match(rejectReason('  ', facts, template)!, /vacía/);
});

test('clinical: the variable mapping covers the 16 variables and only names steps of a protocol version', () => {
  const m = loadMapping();
  assert.deepEqual(m.variables.map((v) => v.variable), Array.from({ length: 16 }, (_, i) => i + 1));
  const ids = new Set([...CURRENT.definition.nodes, ...OLD.definition.nodes].map((n) => n.id));
  for (const v of m.variables) for (const node of Object.keys(v.items)) assert.ok(ids.has(node), `${node} (variable ${v.variable})`);
});

test('clinical: draft over HTTP, checked model sections, clinician edits, then an immutable signature', async () => {
  const store = new Store(':memory:');
  const calls: Array<Record<string, unknown>> = [];
  let answer: Awaited<ReturnType<Narrator>> = null;
  const narrator: Narrator = async (facts) => {
    calls.push(facts);
    return answer;
  };
  const { app, errors } = createApp(store, { narrator });
  app.use(errors);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  let cookie = '';
  const request = async (path: string, method = 'GET', body?: unknown) => {
    const response = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Neur-Eye': '1', Cookie: cookie },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, data: (await response.json()) as Evaluation & { error?: string } };
  };
  try {
    const init = await fetch(`${base}/auth/bootstrap`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Neur-Eye': '1' },
      body: JSON.stringify({ name: 'Terapeuta de prueba', username: 'test', password: 'Test-only-passphrase-2026' }),
    });
    cookie = init.headers.get('set-cookie')!.split(';')[0]!;
    const patient = store.savePatient(
      patientInput.parse({ code: 'CR-1', alias: 'Caso ficticio', ageRange: '60–79', context: '', observations: '', difficulties: [], adaptations: [] }),
      'test',
    );
    const resolved = ['F3.1', '6.3'];
    const before = evaluation(patient.id, '2026-01-10T10:00:00.000Z', result({ resolved, marks: [[1, 'F3.1']] }));
    const current = evaluation(patient.id, '2026-06-01T10:00:00.000Z', result({ resolved, marks: [[1, 'F3.1'], [1, '6.3']] }));
    store.insertEvaluation(before, 'test');
    store.insertEvaluation(current, 'test');
    const path = `/evaluations/${current.id}/clinical-report`;

    // A legacy narrator can return an evolution section, but it never replaces the rules.
    answer = {
      provider: 'ollama',
      model: 'qwen3.5:9b',
      sections: {
        sintesis: 'Valoración completa con 2 marcas en Memoria (−2).',
        dominios: 'Memoria: 2 marcas observadas.',
        interaccion: 'La conversación se hizo por voz con el asistente.',
        evolucion: 'Respecto a la anterior mejora la Memoria, con 2 marcas.',
      },
    };
    const generated = await request(path, 'POST', {});
    assert.equal(generated.status, 200, generated.data.error);
    let report = generated.data.clinicalReport as ClinicalReport;
    assert.equal(report.status, 'draft');
    assert.equal(report.writer.kind, 'hybrid');
    assert.deepEqual(report.writer.rejected, []);
    assert.equal(report.sections.find((s) => s.id === 'sintesis')!.origin, 'model');
    const evolution = report.sections.find((s) => s.id === 'evolucion')!;
    assert.equal(evolution.origin, 'template');
    assert.match(evolution.text, /Memoria de −1 a −2 \(1 más de marcas\)/);
    assert.equal(report.sections.find((s) => s.id === 'recomendaciones')!.origin, 'template', 'recommendations never come from the model');
    assert.equal(report.findings.evolution.previous.length, 1);
    assert.equal(calls.length, 1);
    assert.ok(!('evolucion' in calls[0]!), 'history must not be sent to the narrator');

    const stale = await request(path, 'PUT', { expectedRevision: report.revision - 1, sections: [{ id: 'sintesis', text: 'x' }] });
    assert.equal(stale.status, 409);
    const edited = await request(path, 'PUT', { expectedRevision: report.revision, sections: [{ id: 'sintesis', text: 'Texto revisado por la terapeuta.' }] });
    assert.equal(edited.status, 200);
    report = edited.data.clinicalReport!;
    assert.equal(report.sections.find((s) => s.id === 'sintesis')!.origin, 'clinician');
    assert.equal(report.editedBy, 'Terapeuta de prueba');
    assert.equal((await request(path, 'POST', {})).status, 409, 'clinician edits are not replaced without confirmation');

    const signed = await request(`${path}/sign`, 'POST', { expectedRevision: report.revision });
    assert.equal(signed.status, 200);
    report = signed.data.clinicalReport!;
    assert.equal(report.status, 'signed');
    assert.equal(report.signature!.name, 'Terapeuta de prueba');
    assert.match(report.signature!.contentHash, /^[0-9a-f]{64}$/);
    assert.equal((await request(path, 'PUT', { expectedRevision: report.revision, sections: [{ id: 'sintesis', text: 'y' }] })).status, 409);
    assert.equal((await request(path, 'POST', { replaceEdited: true })).status, 409);
    assert.equal((await request(`${path}/sign`, 'POST', { expectedRevision: report.revision })).status, 409);
    assert.equal(store.evaluation(current.id).clinicalReport!.status, 'signed', 'the signed report is stored with the evaluation');
    assert.deepEqual(
      store.audits().filter((a) => a.entityId === current.id && a.action.startsWith('clinical_report')).map((a) => a.action).reverse(),
      ['clinical_report.generated', 'clinical_report.edited', 'clinical_report.signed'],
    );

    // Without a writer (mock mode, service down) every section comes from the rules.
    answer = null;
    const other = await request(`/evaluations/${before.id}/clinical-report`, 'POST', {});
    assert.equal(other.data.clinicalReport!.writer.kind, 'template');
    assert.ok(other.data.clinicalReport!.sections.every((s) => s.origin === 'template' && s.text));
  } finally {
    server.close();
    store.close();
  }
});

test('clinical: an open evaluation has no report', async () => {
  const store = new Store(':memory:');
  const { app, errors } = createApp(store, { narrator: async () => null });
  app.use(errors);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  try {
    const init = await fetch(`${base}/auth/bootstrap`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Neur-Eye': '1' },
      body: JSON.stringify({ name: 'Terapeuta de prueba', username: 'test', password: 'Test-only-passphrase-2026' }),
    });
    const cookie = init.headers.get('set-cookie')!.split(';')[0]!;
    const patient = store.savePatient(
      patientInput.parse({ code: 'CR-2', alias: 'Caso ficticio', ageRange: '60–79', context: '', observations: '', difficulties: [], adaptations: [] }),
      'test',
    );
    const open = { ...evaluation(patient.id, '2026-06-01T10:00:00.000Z', result({})), status: 'active' as const, result: null };
    store.insertEvaluation(open, 'test');
    const response = await fetch(`${base}/evaluations/${open.id}/clinical-report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Neur-Eye': '1', Cookie: cookie },
      body: '{}',
    });
    assert.equal(response.status, 409);
  } finally {
    server.close();
    store.close();
  }
});

test('clinical: a mapping note tied to steps only appears when one of them was marked', () => {
  const note = (marks: Mark[]) =>
    buildFindings(evaluation('p', '2026-06-01T10:00:00.000Z', result({ marks })), []).limitations.some((l) => l.includes('4.2.q3'));
  assert.equal(note([[15, 'F2.5.ganas']]), false);
  assert.equal(note([[15, '4.2.q3']]), true);
});
