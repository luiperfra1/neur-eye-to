import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AdapterEvent, ProtocolVoice, VoiceConversationAdapter } from '../server/conversation/adapter';
import { Store } from '../server/database';
import { ManualClock } from '../server/protocol/clock';
import { ADAPTED_PROFILE } from '../server/protocol/interaction-config';
import { Sessions } from '../server/sessions';
import { patientInput } from '../shared/domain';
import type { SpeechSummary } from '../shared/speech';

type Spoken = { utteranceId: string; text: string; answerLength?: 'short' | 'open'; quickTurn?: boolean };
type Classify = Parameters<ProtocolVoice['classifyProtocolAnswer']>[0];

/** The voice service as the session sees it; the model answers «not understood» unless told otherwise. */
class FakeVoice implements VoiceConversationAdapter, ProtocolVoice {
  readonly voice = true as const;
  readonly generation = 1;
  emitEvent: (e: AdapterEvent) => void = () => {};
  spoken: Spoken[] = [];
  said: Spoken[] = [];
  classified: Classify[] = [];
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
  async speakProtocolUtterance(a: Spoken) {
    this.spoken.push(a);
    this.said.push(a);
  }
  async interruptOutput() {}
  async bridgeProtocolTransition() {
    return null;
  }
  async assistProtocolTurn() {
    return null;
  }
  async classifyProtocolAnswer(a: Classify) {
    this.classified.push(a);
    return { intent: 'unclear', answerCode: null, numericValue: null, needsReview: true, status: 'unresolved', act: 'incoherent', candidate: 'none', taskId: a.taskId, visitId: a.visitId, taskEpoch: a.taskEpoch } as Awaited<
      ReturnType<ProtocolVoice['classifyProtocolAnswer']>
    >;
  }
}
const tick = () => new Promise<void>((r) => setImmediate(r));

/** Fluent speech, and the dysarthric answers measured in the real sessions (slow-band modulation 0.88, 1.7 syllables/s). */
const FLUENT: SpeechSummary = {
  v: 1, segments: 1, voicedSegments: 1, transcribedSegments: 1, speechMs: 1200, articulationMs: 1100, pauses: 0, pauseMs: 0,
  pauseMaxMs: 0, longPauses: 0, latencyMs: 700, overlap: false, f0Frames: 80, f0SdSt: 2.4, hnrDb: 13, levelFrames: 100,
  levelSdDb: 5, snrDb: 30, asrLogprob: -0.3, nuclei: 5, emsMs: 1200, emsSlow: 0.6, emsSyllabic: 0.3, emsFast: 0.1,
};
const DRAGGED: SpeechSummary = { ...FLUENT, speechMs: 5600, articulationMs: 4670, nuclei: 13, emsMs: 5600, emsSlow: 0.88, emsSyllabic: 0.06, emsFast: 0.06 };

async function session(difficulties: Array<'comunicacion'> = []) {
  const store = new Store(':memory:');
  const patient = store.savePatient(
    patientInput.parse({ code: `ST-${randomUUID().slice(0, 4)}`, alias: 'Paciente prueba', ageRange: '60–79', context: '', observations: '', difficulties, adaptations: [] }),
    'test',
  );
  const voice = new FakeVoice();
  const sessions = new Sessions(store, () => voice, 'mock', new ManualClock(), { ...ADAPTED_PROFILE, interquestionPauseMs: 0 });
  const e = await sessions.start(patient.id, 'urjc-actividad01', false, 'test', 'Terapeuta');
  await tick();
  sessions.bindMedia(e.id, () => {});
  sessions.setMediaState(e.id, { captureState: 'on' });
  const settle = async () => {
    for (let i = 0; i < 12; i++) {
      await tick();
      for (const u of voice.spoken.splice(0)) sessions.audioDelivered(e.id, u.utteranceId);
    }
  };
  await settle();
  const say = async (text: string, speech: SpeechSummary = FLUENT) => {
    const t = `turn-${randomUUID().slice(0, 8)}`;
    voice.emitEvent({ type: 'speech-started', generation: 1, inputTurnId: t });
    sessions.acceptPatientTranscript(e.id, { type: 'patient-transcript', eventId: randomUUID(), turnId: t, inputTurnId: t, generation: 1, text, speech });
    await settle();
  };
  const state = () => sessions.protocolState(e.id)!;
  return { store, sessions, voice, e, say, settle, state };
}

test('speech tolerance: a communication difficulty in the record starts adapted listening, and misheard answers count', async () => {
  const s = await session(['comunicacion']);
  assert.deepEqual(
    { active: s.state().execution.interaction.speechTolerance?.active, source: s.state().execution.interaction.speechTolerance?.source },
    { active: true, source: 'profile' },
  );
  assert.equal(s.state().current!.nodeId, 'F0.1.saludo');
  // Every question waits as long as an open one.
  assert.ok(s.voice.said.length > 0);
  assert.ok(s.voice.said.every((u) => u.answerLength === 'open' && u.quickTurn === false));

  // «Hola, bem» (dysarthric «bien») is an answer: it is not sent to the model to be judged.
  await s.say('Hola, bem.');
  assert.equal(s.voice.classified.length, 0);
  assert.equal(s.state().current!.nodeId, 'F0.1.dolor');

  // «Tre» is the 3 the recognizer misheard.
  await s.say('Tre');
  const pain = s.state().execution.pain;
  assert.equal(pain.at(-1)?.value, 3);
  assert.notEqual(s.state().current!.nodeId, 'F0.1.dolor');
});

test('speech tolerance: detected from how the person sounds, with the reasons kept for the therapist', async () => {
  const s = await session();
  assert.equal(s.state().execution.interaction.speechTolerance, undefined);
  // A fluent turn changes nothing, even when the model could not make sense of it (noise, another voice).
  await s.say('Pues estoy bien, gracias.');
  assert.equal(s.state().execution.interaction.speechTolerance, undefined);
  // One slow, dragged answer (two independent signs of the voice) is enough.
  await s.say('Yo no veo la nevera.', DRAGGED);
  const t = s.state().execution.interaction.speechTolerance!;
  assert.equal(t.active, true);
  assert.equal(t.source, 'detected');
  assert.ok(t.reasons.includes('slow_modulation') && t.reasons.includes('slow_rate'));
  assert.ok(s.store.audits().some((a) => a.action.startsWith('protocol.speech_tolerance.detected.')));
});

test('speech tolerance: rushed answers with repeated sounds start it too', async () => {
  const s = await session();
  // 18 syllables in 1.8 s of articulation, with a syllable said three times that the recognizer left out.
  const rushed: SpeechSummary = { ...FLUENT, speechMs: 2000, articulationMs: 1800, nuclei: 12, emsMs: 2000, repeats: 1, repeatMs: 800 };
  await s.say('Pues mire, ahora mismo me encuentro bastante bien, gracias.', rushed);
  const t = s.state().execution.interaction.speechTolerance!;
  assert.equal(t.active, true);
  assert.equal(t.source, 'detected');
  assert.deepEqual([...t.reasons].sort(), ['fast_rate', 'sound_repetition']);
});

test('speech tolerance: an answer not understood is asked once more, calmly, and then left to the therapist', async () => {
  const s = await session(['comunicacion']);
  await s.say('Bien.');
  assert.equal(s.state().current!.nodeId, 'F0.1.dolor');
  s.voice.said.length = 0;
  await s.say('la casa verde por allí');
  // One retry, saying one word is enough; no redirection speech and no attempt consumed.
  assert.equal(s.voice.said.length, 1);
  assert.match(s.voice.said[0]!.text, /^No se preocupe, tómese su tiempo\. Con una palabra basta\./);
  assert.match(s.voice.said[0]!.text, /dolor/);
  assert.equal(s.state().execution.status !== 'needs_therapist', true);
  await s.say('la casa verde por allí');
  // The second time nothing more is asked: the therapist decides.
  assert.equal(s.voice.said.length, 1);
  assert.equal(s.state().execution.attention, 'speech_not_understood');
  assert.equal(s.state().execution.status, 'needs_therapist');
  assert.ok(s.state().execution.log.some((l) => l.kind === 'not_understood'));
  // «Repetir instrucción» is the therapist's decision: the question is asked again and the alert goes away.
  const ex = s.state().execution;
  s.sessions.protocolControl(s.e.id, {
    action: 'repeat',
    requestId: randomUUID(),
    expectedRevision: ex.revision,
    expectedTaskEpoch: ex.taskEpoch,
    expectedVisitId: ex.visitId,
  });
  assert.equal(s.state().execution.attention, null);
  assert.match(s.voice.said.at(-1)!.text, /dolor/);
});

test('speech tolerance: the therapist can switch it off, and what is heard later does not switch it on again', async () => {
  const s = await session(['comunicacion']);
  const ex = s.sessions.get(s.e.id);
  const view = s.sessions.protocolSettings(s.e.id, { requestId: randomUUID(), expectedRevision: ex.revision, speechToleranceEnabled: false }, 'Terapeuta');
  assert.equal(view.execution.interaction.speechTolerance?.active, false);
  assert.equal(view.execution.interaction.speechTolerance?.changes.at(-1)?.source, 'therapist');
  await s.say('Yo no veo la nevera.', DRAGGED);
  await s.say('Hoy es lunes.', DRAGGED);
  assert.equal(s.state().execution.interaction.speechTolerance?.active, false);
  // Back on by hand.
  const on = s.sessions.protocolSettings(s.e.id, { requestId: randomUUID(), expectedRevision: s.sessions.get(s.e.id).revision, speechToleranceEnabled: true }, 'Terapeuta');
  assert.equal(on.execution.interaction.speechTolerance?.active, true);
  assert.equal(on.execution.interaction.speechTolerance?.source, 'therapist');
});
