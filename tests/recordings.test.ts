import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store } from '../server/database';
import { createApp } from '../server/app';
import { setWebmDuration, webmDuration } from '../server/recordings/webm';
import { recordingsDirProblem } from '../server/recordings/recordings';
import { recordingFailureText } from '../src/audio/recording-failure';
import { patientInput, type Evaluation, type RecordingPart } from '../shared/domain';

// ---------- A minimal WebM head as MediaRecorder writes it: EBML, Segment of unknown size, Info, Tracks, Cluster ----------
const el = (id: number[], body: Buffer) => Buffer.concat([Buffer.from(id), Buffer.from([0x80 | body.length]), body]);
function webmHead(info: Buffer[]) {
  const ebml = el([0x1a, 0x45, 0xdf, 0xa3], el([0x42, 0x82], Buffer.from('webm')));
  const infoEl = el([0x15, 0x49, 0xa9, 0x66], Buffer.concat(info));
  const tracks = el([0x16, 0x54, 0xae, 0x6b], Buffer.from([0xae, 0x80]));
  const cluster = Buffer.concat([Buffer.from([0x1f, 0x43, 0xb6, 0x75, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]), Buffer.from('audio-frames')]);
  const segment = Buffer.from([0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
  return Buffer.concat([ebml, segment, infoEl, tracks, cluster]);
}
const timecodeScale = el([0x2a, 0xd7, 0xb1], Buffer.from([0x0f, 0x42, 0x40]));
const muxingApp = el([0x4d, 0x80], Buffer.from('Chrome'));

test('recordings: the duration is written into a WebM header that has none, and overwritten when present', () => {
  const head = webmHead([timecodeScale, muxingApp]);
  assert.equal(webmDuration(head), null);
  const patched = setWebmDuration(head, 93_456)!;
  assert.ok(patched);
  assert.equal(webmDuration(patched), 93_456);
  assert.ok(patched.subarray(patched.length - 12).equals(head.subarray(head.length - 12)), 'the audio after the header is untouched');
  const again = setWebmDuration(patched, 120_000)!;
  assert.equal(again.length, patched.length, 'an existing duration is overwritten in place');
  assert.equal(webmDuration(again), 120_000);
  // A SeekHead would point past the Info: the header is left as recorded.
  const seek = Buffer.concat([head.subarray(0, 24), el([0x11, 0x4d, 0x9b, 0x74], Buffer.from([0x4d, 0xbb, 0x80])), head.subarray(24)]);
  assert.equal(setWebmDuration(seek, 1000), null);
  assert.equal(setWebmDuration(Buffer.from('not a webm file'), 1000), null);
});

async function server(recordingsAt = (dir: string) => join(dir, 'recordings')) {
  const dir = mkdtempSync(join(tmpdir(), 'neur-rec-'));
  const store = new Store(':memory:');
  const { app, errors } = createApp(store, { recordingsDir: recordingsAt(dir), narrator: async () => null });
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
  const patient = store.savePatient(
    patientInput.parse({ code: 'REC-1', alias: 'Caso ficticio', ageRange: '60–79', context: '', observations: '', difficulties: [], adaptations: [] }),
    'test',
  );
  const evaluation = (recordAudio: boolean, status: Evaluation['status'] = 'active'): Evaluation => {
    const e = {
      id: randomUUID(),
      patientId: patient.id,
      patientAlias: patient.alias,
      patientCode: patient.code,
      therapist: 'Terapeuta de prueba',
      scaleId: 'technical-demo',
      scaleTitle: 'Demostración',
      scaleVersion: '1.0.0',
      status,
      assistantState: 'inactive',
      startedAt: new Date().toISOString(),
      endedAt: status === 'active' ? null : new Date().toISOString(),
      durationSeconds: 0,
      notes: '',
      storeTranscript: false,
      recordAudio,
      messages: [],
      promptVersion: '1',
      result: null,
      revision: 1,
      conversationMode: 'pipecat',
    } satisfies Evaluation;
    store.insertEvaluation(e, 'test');
    return e;
  };
  const piece = (id: string, part: string, seq: number, body: Buffer, mime = 'audio/webm', headers: Record<string, string> = {}) =>
    fetch(`${base}/evaluations/${id}/recordings/${part}/chunks?seq=${seq}&mime=${encodeURIComponent(mime)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'X-Neur-Eye': '1', Cookie: cookie, ...headers },
      body: new Uint8Array(body),
    });
  const json = (path: string, method = 'GET', body?: unknown) =>
    fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Neur-Eye': '1', Cookie: cookie },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const close = () => {
    http.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { store, dir, cookie, base, evaluation, piece, json, close };
}

test('recordings: pieces are stored in order, retries are idempotent, the end writes the duration and the player can seek', async () => {
  const s = await server();
  try {
    const e = s.evaluation(true);
    const part = randomUUID();
    const head = webmHead([timecodeScale, muxingApp]);
    const second = Buffer.from('second-piece');
    assert.equal((await s.piece(e.id, part, 0, head)).status, 200);
    assert.equal((await s.piece(e.id, part, 0, head)).status, 200, 'a retried piece is accepted once');
    assert.equal((await s.piece(e.id, part, 2, second)).status, 409, 'a gap is refused');
    assert.equal((await s.piece(e.id, part, 1, second)).status, 200);
    assert.equal((await s.piece(e.id, part, 2, second, 'audio/mp4')).status, 409, 'the format of a part does not change');
    assert.equal((await s.piece(e.id, randomUUID(), 0, head, 'video/x-msvideo')).status, 415);
    assert.equal((await s.piece(e.id, part, 2, second, 'audio/webm', { 'X-Neur-Eye': '0' })).status, 403, 'the custom header is required');
    assert.equal((await s.json(`/evaluations/${e.id}/recordings/${part}/finish`, 'POST', { durationMs: 8_250 })).status, 200);

    const list = (await (await s.json(`/evaluations/${e.id}/recordings`)).json()) as RecordingPart[];
    assert.equal(list.length, 1);
    assert.deepEqual({ part: list[0]!.part, mime: list[0]!.mime, durationMs: list[0]!.durationMs, finished: list[0]!.finished }, {
      part: 1,
      mime: 'audio/webm',
      durationMs: 8_250,
      finished: true,
    });
    const audio = await fetch(`${s.base}/evaluations/${e.id}/recordings/${part}/audio`, { headers: { Cookie: s.cookie } });
    assert.equal(audio.status, 200);
    assert.equal(audio.headers.get('content-type'), 'audio/webm');
    const bytes = Buffer.from(await audio.arrayBuffer());
    assert.equal(webmDuration(bytes), 8_250, 'the stored file carries its duration');
    assert.ok(bytes.subarray(bytes.length - second.length).equals(second), 'pieces are appended in order, without the retried copy');
    assert.equal(bytes.length, list[0]!.bytes);
    const range = await fetch(`${s.base}/evaluations/${e.id}/recordings/${part}/audio`, { headers: { Cookie: s.cookie, Range: 'bytes=0-9' } });
    assert.equal(range.status, 206, 'byte ranges let the player seek');
    assert.equal((await range.arrayBuffer()).byteLength, 10);
    assert.equal((await fetch(`${s.base}/evaluations/${e.id}/recordings/${part}/audio`)).status, 401, 'only with a session');
    assert.equal((await s.piece(e.id, part, 2, second)).status, 409, 'a finished part takes no more audio');

    // A second activation of the voice is a second part.
    const next = randomUUID();
    assert.equal((await s.piece(e.id, next, 0, head)).status, 200);
    const parts = (await (await s.json(`/evaluations/${e.id}/recordings`)).json()) as RecordingPart[];
    assert.deepEqual(parts.map((p) => p.part), [1, 2]);
    assert.equal(s.store.audits().filter((a) => a.action === 'recording.started' && a.entityId === e.id).length, 2);
  } finally {
    s.close();
  }
});

test('recordings: only with consent and while the evaluation runs; a part left open closes as incomplete', async () => {
  const s = await server();
  try {
    const head = webmHead([timecodeScale, muxingApp]);
    const refused = s.evaluation(false, 'completed');
    assert.equal((await s.piece(refused.id, randomUUID(), 0, head)).status, 403, 'no consent, no recording');

    const e = s.evaluation(true);
    const part = randomUUID();
    assert.equal((await s.piece(e.id, part, 0, head)).status, 200);
    // The tab closed without confirming the end: two minutes later the part is listed as incomplete, with a duration.
    s.store.db.prepare('UPDATE recordings SET started_at=?, last_chunk_at=? WHERE id=?').run(
      new Date(Date.now() - 10 * 60_000).toISOString(),
      new Date(Date.now() - 5 * 60_000).toISOString(),
      part,
    );
    const [open] = (await (await s.json(`/evaluations/${e.id}/recordings`)).json()) as RecordingPart[];
    assert.equal(open!.finished, false);
    assert.ok(open!.durationMs! >= 5 * 60_000 && open!.durationMs! < 6 * 60_000);

    // Closed long ago: no new audio.
    const stored = s.store.evaluation(e.id);
    stored.status = 'completed';
    stored.endedAt = new Date(Date.now() - 10 * 60_000).toISOString();
    s.store.saveEvaluation(stored);
    assert.equal((await s.piece(e.id, randomUUID(), 0, head)).status, 409);

    // Retention with a period removes the files with the evaluation.
    const folder = join(s.dir, 'recordings', e.id);
    assert.ok(existsSync(folder) && readdirSync(folder).length === 1);
    s.store.setSettings({ storeTranscripts: true, retentionDays: 1 }, 'test');
    stored.endedAt = new Date(Date.now() - 3 * 86_400_000).toISOString();
    s.store.saveEvaluation(stored);
    s.store.purge(true);
    assert.equal(existsSync(folder), false, 'the audio goes with the evaluation');
    assert.equal(s.store.db.prepare('SELECT count(*) AS n FROM recordings WHERE evaluation_id=?').get(e.id)!.n, 0);
  } finally {
    s.close();
  }
});

test('recordings: the permission is on by default, can be turned off, and an old client keeps it as it was', async () => {
  const s = await server();
  try {
    assert.equal(s.store.settings().recordAudio, true);
    assert.equal((await s.json('/settings', 'PUT', { storeTranscripts: true, retentionDays: null, recordAudio: false })).status, 200);
    assert.equal(s.store.settings().recordAudio, false);
    assert.equal((await s.json('/settings', 'PUT', { storeTranscripts: true, retentionDays: null })).status, 200);
    assert.equal(s.store.settings().recordAudio, false, 'not sent: kept');
    const patient = s.store.patients()[0]!;
    const start = await s.json('/evaluations', 'POST', { patientId: patient.id, scaleId: 'technical-demo', storeTranscript: false, recordAudio: true });
    assert.equal(start.status, 403, 'not allowed in Configuración');
  } finally {
    s.close();
  }
});

test('recordings: a folder the server cannot write in is said so, at start-up, in the log and to the clinician', async () => {
  // A path below a file can never be created (ENOTDIR), whatever the user running the tests.
  const blocked = (dir: string) => {
    writeFileSync(join(dir, 'blocked'), '');
    return join(dir, 'blocked', 'recordings');
  };
  const s = await server(blocked);
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => void logged.push(args.map(String).join(' '));
  try {
    assert.equal(recordingsDirProblem(join(s.dir, 'blocked', 'recordings')), 'ENOTDIR');
    assert.equal(recordingsDirProblem(join(s.dir, 'fine', 'recordings')), null, 'a missing folder is created');
    const e = s.evaluation(true);
    const res = await s.piece(e.id, randomUUID(), 0, Buffer.from('webm-bytes'));
    assert.equal(res.status, 500);
    const { error } = (await res.json()) as { error: string };
    assert.match(error, /RECORDINGS_DIR/);
    assert.ok(logged.some((line) => line.includes('ENOTDIR') && line.includes('RECORDINGS_DIR')), 'the administrator sees why');
    assert.equal(
      recordingFailureText(500, error),
      'No se pudo guardar la grabación del audio: El servidor no puede escribir en su carpeta de grabaciones (RECORDINGS_DIR). La sesión continúa, pero la grabación quedará incompleta.',
    );
  } finally {
    console.error = original;
    s.close();
  }
});

test('recordings: an oversized piece is refused as such (413), not as a server failure', async () => {
  const s = await server();
  try {
    const e = s.evaluation(true);
    const res = await s.piece(e.id, randomUUID(), 0, Buffer.alloc(1024 * 1024 + 1));
    assert.equal(res.status, 413);
    assert.equal(((await res.json()) as { error: string }).error, 'El envío es demasiado grande.');
  } finally {
    s.close();
  }
});

test('recordings: the clinician reads why the recording stopped, never a bare generic message', () => {
  const tail = '. La sesión continúa, pero la grabación quedará incompleta.';
  assert.equal(recordingFailureText(507, 'No queda espacio en el disco del servidor.'), `No se pudo guardar la grabación del audio: No queda espacio en el disco del servidor${tail}`);
  assert.equal(recordingFailureText(500, 'No se pudo completar la operación. Inténtalo de nuevo.'), `No se pudo guardar la grabación del audio (error 500 del servidor)${tail}`);
  assert.equal(recordingFailureText(502, ''), `No se pudo guardar la grabación del audio (error 502 del servidor)${tail}`);
  assert.equal(recordingFailureText(0, ''), `No se pudo guardar la grabación del audio (sin conexión con el servidor)${tail}`);
  assert.equal(recordingFailureText(403, 'Esta evaluación no tiene autorizada la grabación de audio.'), 'La grabación de audio no está autorizada para esta evaluación.');
  assert.equal(recordingFailureText(403, 'Origen no autorizado.'), `No se pudo guardar la grabación del audio: Origen no autorizado${tail}`);
});
