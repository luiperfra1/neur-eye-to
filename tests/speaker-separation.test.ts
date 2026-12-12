import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AdapterEvent, ProtocolVoice, VoiceConversationAdapter } from '../server/conversation/adapter';
import { mockConfig } from '../server/conversation/config';
import { clientMessage, internalEvent } from '../server/conversation/wire';
import { Store } from '../server/database';
import { createApp } from '../server/app';
import { speechValues } from '../server/clinical/speech';
import { ManualClock } from '../server/protocol/clock';
import { ADAPTED_PROFILE } from '../server/protocol/interaction-config';
import { VoiceTimeline } from '../server/recordings/voice-timeline';
import { Sessions } from '../server/sessions';
import { turnMarkers } from '../server/speech/difficulty';
import { patientInput, type Evaluation, type RecordingPart } from '../shared/domain';
import type { ProtocolResult } from '../shared/protocol';
import type { SpeechSummary } from '../shared/speech';
import { patientSpans, type VoiceProfileSnapshot } from '../shared/voice';

const SUMMARY: SpeechSummary = {
  v: 1, segments: 1, voicedSegments: 1, transcribedSegments: 1, speechMs: 2400, articulationMs: 2000, pauses: 1, pauseMs: 400,
  pauseMaxMs: 400, longPauses: 0, latencyMs: 900, overlap: false, f0Frames: 180, f0SdSt: 2.1, hnrDb: 14.2, levelFrames: 200,
  levelSdDb: 5.5, snrDb: 31, asrLogprob: -0.25,
};
const tick = () => new Promise<void>((r) => setImmediate(r));

// ---------- Wire ----------

test('speaker wire: segments, the enrollment state and the turn speaker are typed; the voiceprint has no place', () => {
  const base = { version: 1, generation: 1 };
  const segment = {
    ...base, type: 'patient.voice_segment', connectionId: 'c1', segment: 3, startMs: 1200, endMs: 3400, label: 'other', score: 0.12, mixed: false,
    spans: [{ startMs: 1200, endMs: 3400, label: 'other' }],
  };
  assert.equal(internalEvent.safeParse(segment).success, true);
  assert.equal(internalEvent.safeParse({ ...segment, embedding: [0.1, 0.2] }).success, false, 'no extra field, such as an embedding');
  assert.equal(internalEvent.safeParse({ ...segment, label: 'clinician' }).success, false);
  assert.equal(internalEvent.safeParse({ ...segment, spans: Array(65).fill(segment.spans[0]) }).success, false);
  const profile = { ...base, type: 'voice.profile', state: 'learning', speechMs: 4200, targetMs: 10000, mixed: true, relearned: 0 };
  assert.equal(internalEvent.safeParse(profile).success, true);
  assert.equal(internalEvent.safeParse({ ...profile, voiceprint: 'x' }).success, false);
  const transcript = { ...base, type: 'patient.transcript', eventId: 'e1', turnId: 't1', inputTurnId: 'i1', text: 'hola', speaker: 'mixed' };
  assert.equal(internalEvent.safeParse(transcript).success, true);
  assert.equal(internalEvent.safeParse({ ...transcript, speaker: 'therapist' }).success, false);
  assert.equal(internalEvent.safeParse({ ...base, type: 'patient.turn_empty', inputTurnId: 'i1', speaker: 'other' }).success, true);
  const align = { version: 1, type: 'recording.align', recordingId: randomUUID(), pcmOffsetMs: 23 };
  assert.equal(clientMessage.safeParse(align).success, true);
  assert.equal(clientMessage.safeParse({ ...align, recordingId: 'not-a-uuid' }).success, false);
  assert.equal(clientMessage.safeParse({ ...align, pcmOffsetMs: 10_000_000 }).success, false);
});

// ---------- A live voice session ----------

class FakeVoice implements VoiceConversationAdapter, ProtocolVoice {
  readonly voice = true as const;
  readonly generation = 1;
  mediaConnectionId: string | null = 'conn-1';
  resets = 0;
  emitEvent: (e: AdapterEvent) => void = () => {};
  spoken: Array<{ utteranceId: string }> = [];
  async initialize(_c: Parameters<VoiceConversationAdapter['initialize']>[0], emit: (e: AdapterEvent) => void) {
    this.emitEvent = emit;
    emit({ type: 'state', state: 'listening' });
  }
  async send() {}
  async pause() {}
  async resume() {}
  async reconnect() {}
  async stop() {}
  async attachMedia() {}
  async detachMedia() {}
  receivePcm() {}
  playbackDrained() {}
  async resetVoiceProfile(): Promise<VoiceProfileSnapshot> {
    this.resets++;
    return { state: 'learning', speechMs: 0, targetMs: 10000, mixed: false, relearned: 0 };
  }
  async speakProtocolUtterance(a: { utteranceId: string }) {
    this.spoken.push(a);
  }
  async interruptOutput() {}
  async bridgeProtocolTransition() {
    return null;
  }
  async assistProtocolTurn() {
    return null;
  }
  async classifyProtocolAnswer(a: Parameters<ProtocolVoice['classifyProtocolAnswer']>[0]) {
    return { intent: 'unclear', answerCode: null, numericValue: null, needsReview: true, status: 'unresolved', act: 'none', candidate: 'none', taskId: a.taskId, visitId: a.visitId, taskEpoch: a.taskEpoch } as Awaited<
      ReturnType<ProtocolVoice['classifyProtocolAnswer']>
    >;
  }
}

async function live(recordAudio = true) {
  const store = new Store(':memory:');
  const patient = store.savePatient(
    patientInput.parse({ code: 'SPK-1', alias: 'Caso ficticio', ageRange: '60–79', context: '', observations: '', difficulties: [], adaptations: [] }),
    'test',
  );
  const voice = new FakeVoice();
  const sessions = new Sessions(store, () => voice, 'pipecat', new ManualClock(), { ...ADAPTED_PROFILE, interquestionPauseMs: 0 });
  const e = await sessions.start(patient.id, 'urjc-actividad01', true, 'test', 'Terapeuta', recordAudio);
  await tick();
  sessions.bindMedia(e.id, () => {});
  sessions.setMediaState(e.id, { captureState: 'on' });
  for (let i = 0; i < 10; i++) {
    await tick();
    for (const u of voice.spoken.splice(0)) sessions.audioDelivered(e.id, u.utteranceId);
  }
  const say = async (text: string, speaker?: 'patient' | 'other' | 'mixed' | 'uncertain', speech: SpeechSummary | undefined = SUMMARY) => {
    const turn = `turn-${randomUUID().slice(0, 8)}`;
    const eventId = randomUUID();
    voice.emitEvent({ type: 'speech-started', generation: 1, inputTurnId: turn });
    sessions.acceptPatientTranscript(e.id, {
      type: 'patient-transcript', eventId, turnId: turn, inputTurnId: turn, generation: 1, text,
      ...(speech ? { speech } : {}), ...(speaker ? { speaker } : {}),
    });
    await tick();
    return eventId;
  };
  return { store, voice, sessions, id: e.id, say };
}

test('speaker separation: another voice is marked in the transcript and kept out of the speech measures, still processed as an answer', async () => {
  const s = await live();
  await s.say('Estoy bien, gracias', 'patient');
  const other = await s.say('Ponga primero el mantel', 'other', undefined);
  const mixed = await s.say('Sí, ya está el mantel puesto', 'mixed');
  const e = s.sessions.get(s.id);
  const messages = e.messages.filter((m) => m.role === 'patient');
  assert.deepEqual(messages.map((m) => m.speaker), [undefined, 'other', 'mixed']);
  const speech = e.speech!;
  assert.equal(speech.turns.length, 2, 'the turn in another voice is not a speech turn');
  assert.deepEqual(speech.otherVoice, [other]);
  const [own, shared] = speech.turns;
  assert.ok(own!.text && !own!.otherVoice);
  // The patient's segments were measured; the words of the shared turn are not counted as theirs.
  assert.equal(shared!.otherVoice, true);
  assert.equal(shared!.transcribed, true);
  assert.equal(shared!.text, null);
  assert.ok(!speech.otherVoice!.includes(mixed));
  assert.ok(!JSON.stringify(speech).includes('mantel'), 'no words kept for the indicators');
  // A transcribed turn without counted text is never «not understood».
  assert.ok(!turnMarkers({ acoustic: SUMMARY, text: null, transcribed: true, shortAnswer: false }).includes('unintelligible'));
  assert.ok(turnMarkers({ acoustic: SUMMARY, text: null, transcribed: false, shortAnswer: false }).includes('unintelligible'));
});

test('speaker separation: the enrollment state reaches the console and the therapist can ask to learn the voice again', async () => {
  const s = await live();
  await assert.rejects(s.sessions.relearnVoice(s.id, 'test'), /no está disponible/, 'nothing to relearn before the service reports a profile');
  s.voice.emitEvent({ type: 'voice-profile', generation: 1, state: 'learned', speechMs: 10000, targetMs: 10000, mixed: false, relearned: 1 });
  await tick();
  assert.deepEqual(
    { ...s.sessions.get(s.id).voiceProfile, at: undefined },
    { state: 'learned', speechMs: 10000, targetMs: 10000, mixed: false, relearned: 1, at: undefined },
  );
  const after = await s.sessions.relearnVoice(s.id, 'test');
  assert.equal(s.voice.resets, 1);
  assert.equal(after.voiceProfile!.state, 'learning');
  assert.ok(s.store.audits().some((a) => a.action === 'voice_profile.relearn' && a.entityId === s.id));
});

test('speaker separation: segments are kept against the recording only when audio is recorded, aligned by the browser offset', async () => {
  const s = await live(true);
  const recording = randomUUID();
  const segment = (n: number, startMs: number, endMs: number, label: 'patient' | 'other' | 'unknown', spans: Array<{ startMs: number; endMs: number; label: 'patient' | 'other' }> = []) =>
    s.voice.emitEvent({ type: 'voice-segment', generation: 1, connectionId: 'conn-1', segment: n, startMs, endMs, label, score: label === 'unknown' ? null : 0.5, mixed: spans.length > 1, spans });
  segment(0, 1000, 3000, 'unknown');
  segment(1, 5000, 9000, 'patient', [
    { startMs: 5000, endMs: 7000, label: 'patient' },
    { startMs: 7000, endMs: 9000, label: 'other' },
  ]);
  segment(0, 1000, 3000, 'patient'); // learned from this one: its label arrives later
  segment(2, 12000, 14000, 'other');
  s.sessions.linkRecording(s.id, recording, -40);
  const timeline = s.sessions.voiceTimeline.forRecording(s.id, recording)!;
  assert.deepEqual(
    timeline.map((t) => [t.startMs, t.endMs, t.label, t.mixed]),
    [
      [960, 2960, 'patient', false],
      [4960, 8960, 'patient', true],
      [11960, 13960, 'other', false],
    ],
  );
  assert.deepEqual(timeline[1]!.spans.map((p) => [p.startMs, p.label]), [[4960, 'patient'], [6960, 'other']]);
  assert.deepEqual(patientSpans(timeline), [
    { startMs: 960, endMs: 2960 },
    { startMs: 4960, endMs: 6960 },
  ]);
  assert.equal(s.sessions.voiceTimeline.forRecording(s.id, randomUUID()), null, 'a recording never aligned has no timeline');

  const silent = await live(false);
  silent.voice.emitEvent({ type: 'voice-segment', generation: 1, connectionId: 'conn-1', segment: 0, startMs: 0, endMs: 900, label: 'other', score: 0.1, mixed: false, spans: [] });
  silent.sessions.linkRecording(silent.id, recording, 0);
  assert.equal(silent.sessions.voiceTimeline.forRecording(silent.id, recording), null, 'nothing is kept without a recording');
});

// ---------- Report ----------

test('speaker separation: answers in another voice do not count as off-target, and turns without counted words never break the indicators', () => {
  const at = '2026-01-01T10:00:00.000Z';
  const attempt = (id: string, inputTurnId: string | null) => ({
    id, nodeId: 'n', visitId: 'v', position: 1, inputTurnId, reason: 'not_pertinent' as const, candidate: null, source: 'patient' as const, policyVersion: '1', at,
  });
  const result = {
    tasks: [],
    answers: Array.from({ length: 6 }, (_, i) => ({ id: `a${i}`, nodeId: 'n', visitId: 'v', branchId: 'b', trigger: 'answer', numericValue: null, source: 'patient', at })),
    invalidAttempts: [attempt('x1', 'other-1'), attempt('x2', 'mine-1'), attempt('x3', null)],
  } as unknown as ProtocolResult;
  const turn = (text: boolean) => ({
    nodeId: 'n', nodeType: 'question' as const, answerLength: 'open' as const, memory: false, at, transcribed: true, acoustic: { ...SUMMARY, speechMs: 10_000 },
    text: text ? { words: 6, syllables: 10, fillers: 0, repetitions: 0 } : null, ...(text ? {} : { otherVoice: true }),
  });
  const e = {
    id: randomUUID(), conversationMode: 'pipecat',
    speech: {
      schemaVersion: 1,
      turns: Array.from({ length: 12 }, (_, i) => turn(i % 2 === 0)),
      dropped: 0,
      lexical: { window: 25, windows: 0, ttrSum: 0, tokens: 0 },
      otherVoice: ['other-1'],
    },
  } as unknown as Evaluation;
  const v = speechValues(e, result);
  assert.equal(v.status, 'available');
  assert.equal(v.sample.offTarget, 2);
  assert.equal(v.sample.openAnswers, 6);
  assert.equal(v.values.get('off_target')!.value, (2 / 8) * 100);
  assert.equal(v.values.get('words_per_answer')!.value, 6, 'only the answers whose words are the patient\'s');
});

// ---------- Routes: the tracks of a recording ----------

async function fakeService() {
  const seen: Array<{ meta: { track: string; patient: Array<{ startMs: number; endMs: number }> }; bytes: number }> = [];
  const http = createServer(async (req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    if (req.url !== '/internal/recordings/track' || req.headers.authorization !== `Bearer ${'k'.repeat(40)}`) {
      res.writeHead(404).end();
      return;
    }
    const size = body.readUInt32BE(0);
    seen.push({ meta: JSON.parse(body.subarray(4, 4 + size).toString()), bytes: body.length - 4 - size });
    res.writeHead(200, { 'Content-Type': 'audio/wav' }).end(Buffer.from('RIFF-fake-wav'));
  });
  http.listen(0, '127.0.0.1');
  await new Promise<void>((r) => http.once('listening', r));
  return { url: `http://127.0.0.1:${(http.address() as AddressInfo).port}`, seen, close: () => http.close() };
}

test('speaker separation: a recording lists its timeline and its tracks are rendered by the voice service and audited', async () => {
  const service = await fakeService();
  const dir = mkdtempSync(join(tmpdir(), 'neur-spk-'));
  const store = new Store(':memory:');
  const conversation = { ...mockConfig, mode: 'pipecat' as const, serviceUrl: service.url, token: 'k'.repeat(40) };
  const { app, errors } = createApp(store, { conversation, recordingsDir: join(dir, 'recordings'), narrator: async () => null });
  app.use(errors);
  const http = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => http.once('listening', r));
  const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}/api`;
  try {
    const init = await fetch(`${base}/auth/bootstrap`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Neur-Eye': '1' },
      body: JSON.stringify({ name: 'Terapeuta de prueba', username: 'test', password: 'Test-only-passphrase-2026' }),
    });
    const cookie = init.headers.get('set-cookie')!.split(';')[0]!;
    const patient = store.savePatient(
      patientInput.parse({ code: 'SPK-2', alias: 'Caso ficticio', ageRange: '60–79', context: '', observations: '', difficulties: [], adaptations: [] }),
      'test',
    );
    const e: Evaluation = {
      id: randomUUID(), patientId: patient.id, patientAlias: patient.alias, patientCode: patient.code, therapist: 'Terapeuta de prueba',
      scaleId: 'technical-demo', scaleTitle: 'Demostración', scaleVersion: '1.0.0', status: 'active', assistantState: 'inactive',
      startedAt: new Date().toISOString(), endedAt: null, durationSeconds: 0, notes: '', storeTranscript: false, recordAudio: true,
      messages: [], promptVersion: '1', result: null, revision: 1, conversationMode: 'pipecat',
    };
    store.insertEvaluation(e, 'test');
    const aligned = randomUUID();
    const plain = randomUUID();
    for (const part of [aligned, plain]) {
      const r = await fetch(`${base}/evaluations/${e.id}/recordings/${part}/chunks?seq=0&mime=audio%2Fwebm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'X-Neur-Eye': '1', Cookie: cookie },
        body: new Uint8Array(Buffer.from('fake-webm-bytes')),
      });
      assert.equal(r.status, 200);
    }
    const timeline = new VoiceTimeline(store);
    timeline.link(e.id, aligned, 'conn-9', 100);
    timeline.segment(e.id, { connectionId: 'conn-9', segment: 0, startMs: 1000, endMs: 2000, label: 'patient', score: 0.7, mixed: false, spans: [] });
    timeline.segment(e.id, { connectionId: 'conn-9', segment: 1, startMs: 3000, endMs: 4000, label: 'other', score: 0.1, mixed: false, spans: [] });

    const list = (await (await fetch(`${base}/evaluations/${e.id}/recordings`, { headers: { Cookie: cookie } })).json()) as RecordingPart[];
    const withTimeline = list.find((p) => p.id === aligned)!;
    assert.deepEqual(withTimeline.timeline!.map((t) => [t.startMs, t.label]), [[1100, 'patient'], [3100, 'other']]);
    assert.equal(list.find((p) => p.id === plain)!.timeline, undefined);

    const track = await fetch(`${base}/evaluations/${e.id}/recordings/${aligned}/tracks/paciente`, { headers: { Cookie: cookie } });
    assert.equal(track.status, 200);
    assert.equal(track.headers.get('content-type'), 'audio/wav');
    assert.match(track.headers.get('content-disposition')!, /attachment; filename="grabacion-parte-1-paciente\.wav"/);
    assert.equal(Buffer.from(await track.arrayBuffer()).toString(), 'RIFF-fake-wav');
    assert.deepEqual(service.seen[0], { meta: { track: 'patient', patient: [{ startMs: 1100, endMs: 2100 }] }, bytes: 'fake-webm-bytes'.length });
    assert.ok(store.audits().some((a) => a.action === 'recording.track_downloaded.paciente' && a.entityId === e.id));

    // Without a timeline only the assistant can be separated.
    assert.equal((await fetch(`${base}/evaluations/${e.id}/recordings/${plain}/tracks/resto`, { headers: { Cookie: cookie } })).status, 409);
    const assistant = await fetch(`${base}/evaluations/${e.id}/recordings/${plain}/tracks/asistente`, { headers: { Cookie: cookie } });
    assert.equal(assistant.status, 200);
    assert.equal(service.seen[1]!.meta.track, 'assistant');
    assert.equal((await fetch(`${base}/evaluations/${e.id}/recordings/${plain}/tracks/todo`, { headers: { Cookie: cookie } })).status, 400);
  } finally {
    http.close();
    service.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
