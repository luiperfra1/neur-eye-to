import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AdapterEvent, ProtocolVoice, VoiceConversationAdapter } from '../server/conversation/adapter';
import { internalEvent } from '../server/conversation/wire';
import { Store } from '../server/database';
import { buildFindings } from '../server/clinical/findings';
import { factsForModel, rejectReason, templateSections } from '../server/clinical/narrative';
import { loadSpeechConfig } from '../server/clinical/speech';
import { ManualClock } from '../server/protocol/clock';
import { loadDefinition } from '../server/protocol/definition';
import { ADAPTED_PROFILE } from '../server/protocol/interaction-config';
import { Sessions } from '../server/sessions';
import { LexicalWindow, measureText, syllables, tokens } from '../server/speech/text';
import { patientInput, type Evaluation } from '../shared/domain';
import type { ProtocolResult, TaskResult } from '../shared/protocol';
import type { SpeechRecord, SpeechSummary, SpeechTurn } from '../shared/speech';

// ---------- Text measures ----------

test('speech text: Spanish syllables join diphthongs, split hiatus and skip the silent u', () => {
  const cases: Record<string, number> = {
    bueno: 2, día: 2, cuidado: 3, leer: 2, aire: 2, oía: 3, guion: 1, pingüino: 3, hoy: 1, y: 1, ya: 1, muy: 1,
    país: 2, ahora: 3, que: 1, aquí: 2, servilleta: 4, siempre: 2, poeta: 3, aéreo: 4, desayuno: 4, guerra: 2, '3': 1, '4': 2,
  };
  for (const [word, n] of Object.entries(cases)) assert.equal(syllables(word), n, word);
});

test('speech text: fillers and immediate repetitions are counted, emphatic doubles are not, and no word is kept', () => {
  const m = measureText('Eh, pues, pues yo yo estoy bien, sí, sí. Mmm, el el tenedor.');
  assert.deepEqual(m, { words: 11, syllables: 14, fillers: 2, repetitions: 3, partWords: 0, iterations: 0, emphatic: 1 });
  assert.deepEqual(Object.keys(m).sort(), ['emphatic', 'fillers', 'iterations', 'partWords', 'repetitions', 'syllables', 'words']);
});

test('speech text: part-words and runs of three are counted once each; short real words and emphasis are not', () => {
  const pick = (text: string) => {
    const m = measureText(text);
    return [m.partWords, m.iterations];
  };
  // A piece of the word, once or several times, before the word it begins.
  assert.deepEqual(pick('Ca casa'), [1, 0]);
  assert.deepEqual(pick('T-t-tengo frío'), [1, 0]);
  assert.deepEqual(pick('Ta ta ta tengo frío'), [1, 0]);
  assert.deepEqual(pick('Pe pe pero no sé'), [1, 0]);
  // A word or a short phrase three times in a row is one run.
  assert.deepEqual(pick('Pongo la mesa la mesa la mesa'), [0, 1]);
  assert.deepEqual(pick('Yo yo yo estoy bien'), [0, 1]);
  assert.deepEqual(pick('Es es es estoy bien'), [0, 1]);
  // Twice is the plain repetition already counted; real words before a longer one are not pieces of it.
  assert.deepEqual(pick('Yo yo estoy bien'), [0, 0]);
  assert.deepEqual(pick('Quiero de decir que voy pa pasear con mi tío'), [0, 0]);
  // Emphasis, however long, is not a disfluency, but it is counted to explain what the voice service hears.
  assert.deepEqual(pick('No, no, no, no'), [0, 0]);
  assert.deepEqual(pick('Sí, sí, sí, sí, sí, sí'), [0, 0]);
  assert.equal(measureText('No, no, no').emphatic, 2);
});

test('speech text: the incremental moving-average type-token ratio equals the direct computation', () => {
  const words = tokens('pongo la mesa con el mantel y luego pongo los platos y los vasos en la mesa y el pan en el centro de la mesa con cuidado');
  const w = new LexicalWindow(5);
  const incremental = words.map((x) => w.push(x)).filter((x): x is number => x !== null);
  const direct = words.slice(0, words.length - 4).map((_, i) => new Set(words.slice(i, i + 5)).size / 5);
  assert.deepEqual(incremental, direct);
});

// ---------- Wire ----------

const SUMMARY: SpeechSummary = {
  v: 1, segments: 1, voicedSegments: 1, transcribedSegments: 1, speechMs: 2400, articulationMs: 2000, pauses: 1, pauseMs: 400,
  pauseMaxMs: 400, longPauses: 0, latencyMs: 900, overlap: false, f0Frames: 180, f0SdSt: 2.1, hnrDb: 14.2, levelFrames: 200,
  levelSdDb: 5.5, snrDb: 31, asrLogprob: -0.25,
};

test('speech wire: a transcript or an empty end may carry the numeric summary, and nothing else', () => {
  const base = { version: 1, generation: 1, eventId: 'e1', turnId: 't1', inputTurnId: 'i1', text: 'hola' };
  assert.equal(internalEvent.safeParse({ ...base, type: 'patient.transcript', speech: SUMMARY }).success, true);
  assert.equal(internalEvent.safeParse({ version: 1, generation: 1, type: 'patient.turn_empty', inputTurnId: 'i1', speech: SUMMARY }).success, true);
  // Words or audio never travel inside the summary, and impossible values are refused.
  assert.equal(internalEvent.safeParse({ ...base, type: 'patient.transcript', speech: { ...SUMMARY, text: 'hola' } }).success, false);
  assert.equal(internalEvent.safeParse({ ...base, type: 'patient.transcript', speech: { ...SUMMARY, speechMs: -1 } }).success, false);
});

// ---------- Findings ----------

const DEF = loadDefinition('urjc-actividad01');
const QUESTIONS = DEF.definition.nodes.filter((n) => n.lane === 'main' && n.type === 'question').map((n) => n.id);

function result(opts: { marks?: Array<[number, string]>; offTarget?: number } = {}): ProtocolResult {
  const main = DEF.definition.nodes.filter((n) => n.lane === 'main');
  const tasks: TaskResult[] = main.map((n) => ({
    nodeId: n.id, visitId: `v-${n.id}`, phase: n.phase, title: n.title, type: n.type, lane: n.lane,
    status: n.type === 'motor' ? 'completed' : 'answered', response: null, resolution: n.type === 'motor' ? 'vision_observed' : null,
    repetitions: { requested: 0, automatic: 0 }, current: false, score: null, scoreNote: 'not_configured',
  }));
  const at = '2026-01-01T10:00:00.000Z';
  return {
    kind: 'protocol', schemaVersion: 1, reconstructed: false,
    protocol: { id: 'urjc-actividad01', title: 't', definitionVersion: DEF.definition.version, definitionHash: DEF.hash, interactionProfileVersion: 'x' },
    variables: DEF.definition.variables.map(({ id, name, instrument }) => ({ id, name, instrument })),
    outcome: 'completed', generatedAt: at, communicationSupport: { enabled: false, changes: [] }, tasks, notReached: [], pain: [],
    evidence: (opts.marks ?? []).map(([variable, nodeId], i) => ({
      id: `e${i}`, variable, weight: 1, nodeId, visitId: `v-${nodeId}`, branchId: `${nodeId}.b01`, status: 'observed', source: 'patient', rule: null, text: 'x', at,
    })),
    omissions: [],
    answers: QUESTIONS.map((id, i) => ({ id: `a${i}`, nodeId: id, visitId: `v-${id}`, branchId: `${id}.b01`, trigger: 'answer', numericValue: null, source: 'patient', at })),
    invalidAttempts: Array.from({ length: opts.offTarget ?? 0 }, (_, i) => ({
      id: `x${i}`, nodeId: QUESTIONS[i]!, visitId: `v-${QUESTIONS[i]}`, position: 1, inputTurnId: null, reason: 'not_pertinent' as const,
      candidate: null, source: 'patient' as const, policyVersion: '1', at,
    })),
    scoring: { status: 'not_configured', rulesVersion: null },
  };
}

type Voice = { rate: number; pause: number; latency: number; f0: number; level: number; hnr: number; snr?: number; logprob?: number; turns?: number; lost?: number };
/** A synthetic session: every turn spoken the same way, so each indicator has a known value. */
function record(v: Voice): SpeechRecord {
  const n = v.turns ?? 16;
  const turns: SpeechTurn[] = Array.from({ length: n }, (_, i) => {
    const speechMs = 10_000;
    const syl = Math.round((v.rate * speechMs) / 1000);
    const lost = i < (v.lost ?? 0);
    return {
      nodeId: QUESTIONS[i % QUESTIONS.length]!, nodeType: 'question', answerLength: i % 2 ? 'open' : 'short', memory: false,
      at: '2026-01-01T10:00:00.000Z', transcribed: !lost,
      acoustic: {
        ...SUMMARY, speechMs, articulationMs: Math.round(speechMs * (1 - v.pause)), pauses: 2, pauseMs: Math.round(speechMs * v.pause),
        latencyMs: v.latency, f0Frames: 200, f0SdSt: v.f0, levelFrames: 220, levelSdDb: v.level, hnrDb: v.hnr, snrDb: v.snr ?? 30,
        asrLogprob: lost ? null : (v.logprob ?? -0.2), transcribedSegments: lost ? 0 : 1,
      },
      text: lost ? null : { words: Math.round(syl / 2), syllables: syl, fillers: 0, repetitions: 0 },
    };
  });
  return { schemaVersion: 1, turns, dropped: 0, lexical: { window: 25, windows: 60, ttrSum: 60 * 0.8, tokens: 84 } };
}
function evaluation(startedAt: string, r: ProtocolResult, speech?: SpeechRecord, mode: Evaluation['conversationMode'] = 'pipecat'): Evaluation {
  return {
    id: randomUUID(), patientId: 'p', patientAlias: 'Caso ficticio', patientCode: 'SP-1', therapist: 'Terapeuta ficticia',
    scaleId: 'urjc-actividad01', scaleTitle: 'Protocolo', scaleVersion: r.protocol.definitionVersion, status: 'completed', assistantState: 'ended',
    startedAt, endedAt: startedAt, durationSeconds: 900, notes: '', storeTranscript: false, messages: [], promptVersion: '1', result: r, revision: 1,
    conversationMode: mode, ...(speech ? { speech } : {}),
  };
}
const value = (f: ReturnType<typeof buildFindings>, id: string) => f.speech!.profiles.flatMap((p) => p.indicators).find((i) => i.id === id)!;
const BASE: Voice = { rate: 4.5, pause: 0.15, latency: 1000, f0: 2.5, level: 6, hnr: 15 };

test('speech findings: a first session gives the values as the person\'s baseline, with no signal and no change', () => {
  const f = buildFindings(evaluation('2026-06-01T10:00:00.000Z', result(), record(BASE)), []);
  const s = f.speech!;
  assert.equal(f.rulesVersion, 'clinical-findings-2');
  assert.equal(s.status, 'available');
  assert.equal(s.history.length, 0);
  assert.equal(value(f, 'speech_rate').value, 4.5);
  assert.equal(value(f, 'pause_ratio').value, 15);
  assert.equal(value(f, 'pause_mean').value, 0.75);
  assert.equal(value(f, 'latency').value, 1);
  assert.equal(value(f, 'f0_sd').value, 2.5);
  assert.equal(Math.round(value(f, 'asr_confidence').value!), Math.round(Math.exp(-0.2) * 100));
  assert.equal(value(f, 'mattr').value, 0.8);
  assert.ok(s.profiles.every((p) => p.compared === 0 && p.toward === 0));
  assert.ok(!f.recommendations.some((r) => r.startsWith('Habla')));
  const text = templateSections(f).habla;
  assert.match(text, /primera valoración con medidas de habla/);
  assert.match(text, /velocidad de habla 4,5 síl\/s/);
  assert.match(text, /no establecen un diagnóstico/);
  assert.ok(f.limitations.some((l) => l.includes('no hay valores de referencia validados')));
  // Every source of the configuration is cited with its reference.
  const cfg = loadSpeechConfig();
  assert.ok(s.profiles.every((p) => p.sources.every((src) => cfg.sources[src.id]?.cite === src.cite)));
});

test('speech findings: changes are given with figures and only those beyond the margin count as signals', () => {
  const before = evaluation('2026-03-01T10:00:00.000Z', result(), record(BASE));
  // Slower, more and longer pauses, later answers, flatter pitch and loudness; the voice quality barely moves.
  const now = evaluation('2026-06-01T10:00:00.000Z', result({ marks: [[16, '2.2.q4']] }), record({ rate: 3.6, pause: 0.25, latency: 1800, f0: 1.6, level: 4.5, hnr: 14.5 }));
  const f = buildFindings(now, [before], { speechRecommendations: true });
  const mood = f.speech!.profiles.find((p) => p.id === 'animo')!;
  assert.equal(f.speech!.history.length, 1);
  assert.deepEqual([mood.toward, mood.compared], [6, 6]);
  const rate = value(f, 'speech_rate');
  assert.equal(rate.previous, 4.5);
  assert.ok(Math.abs(rate.change! + 0.9) < 1e-9);
  assert.equal(rate.trend, 'toward');
  assert.equal(value(f, 'hnr').trend, 'stable');
  assert.deepEqual(mood.content.find((c) => c.variable === 16), { variable: 16, name: mood.content.find((c) => c.variable === 16)!.name, observed: 1, sum: 1 });
  const text = templateSections(f).habla;
  assert.match(text, /velocidad de habla 3,6 síl\/s \(−0,9 síl\/s respecto a la anterior, en la dirección descrita\)/);
  assert.match(text, /6 de 6 indicadores comparables cambiaron en la dirección que la literatura asocia a síntomas depresivos/);
  assert.match(text, /relación armónicos-ruido de la voz 14,5 dB \(−0,5 dB respecto a la anterior, dentro del margen de medida\)/);
  assert.match(text, /En el contenido de las respuestas: .*\(variable 16\), 1 marca/);
  const rec = f.recommendations.find((r) => r.startsWith('Habla (ritmo y prosodia)'));
  assert.ok(rec && /valorar el estado de ánimo \(variable 16 · referencia: /.test(rec));
  // The model sees the same figures already formatted, and the direction of each change.
  const facts = factsForModel(f) as { habla: { perfiles: Array<{ indicadores: Array<{ valor: string; tendencia?: string }> }> } };
  assert.equal(facts.habla.perfiles[0]!.indicadores[0]!.valor, '3,6 síl/s');
  assert.equal(facts.habla.perfiles[0]!.indicadores[0]!.tendencia, 'en la dirección descrita');
});

test('speech findings: by default nothing is recommended from the indicators, which are still described', () => {
  assert.equal(loadSpeechConfig().recommendations, false);
  const before = evaluation('2026-03-01T10:00:00.000Z', result(), record(BASE));
  const now = evaluation('2026-06-01T10:00:00.000Z', result({ offTarget: 4 }), record({ rate: 3.6, pause: 0.25, latency: 1800, f0: 1.6, level: 4.5, hnr: 14.5, lost: 4, turns: 20 }));
  const f = buildFindings(now, [before]);
  // The same changes that would recommend an assessment with the rule switched on.
  const on = buildFindings(now, [before], { speechRecommendations: true });
  assert.ok(on.recommendations.some((r) => r.startsWith('Habla (')));
  assert.ok(!f.recommendations.some((r) => r.startsWith('Habla')));
  assert.equal(f.speech!.profiles.find((p) => p.id === 'animo')!.toward, on.speech!.profiles.find((p) => p.id === 'animo')!.toward);
  assert.match(templateSections(f).habla, /velocidad de habla 3,6 síl\/s/);
  assert.ok(f.limitations.some((l) => l.startsWith('Habla y expresión: de estos indicadores no se deriva ninguna recomendación')));
  assert.ok(!on.limitations.some((l) => l.includes('no se deriva ninguna recomendación')));
  const r3 = f.recommendations.find((r) => r.startsWith('Disartria'));
  assert.ok(r3 && !r3.includes('pueden orientar'), 'R3 is still recommended, without pointing to the indicators');
});

test('speech findings: noise, a short sample or a simulated conversation leave the measures out and say why', () => {
  const noisy = buildFindings(evaluation('2026-06-01T10:00:00.000Z', result(), record({ ...BASE, snr: 9 })), []);
  assert.equal(value(noisy, 'f0_sd').value, null);
  assert.equal(value(noisy, 'f0_sd').reason, 'ruido de fondo alto');
  assert.equal(value(noisy, 'speech_rate').value, 4.5); // timing does not depend on the voice quality
  assert.ok(noisy.limitations.some((l) => l.includes('señal/ruido mediana fue de 9 dB')));
  const short = buildFindings(evaluation('2026-06-01T10:00:00.000Z', result(), record({ ...BASE, turns: 3 })), []);
  assert.equal(short.speech!.status, 'insufficient');
  assert.match(templateSections(short).habla, /No se calcularon indicadores de habla: muestra de habla insuficiente: 3 turnos con voz/);
  const simulated = buildFindings(evaluation('2026-06-01T10:00:00.000Z', result(), undefined, 'mock'), []);
  assert.equal(simulated.speech!.status, 'not_available');
  assert.match(templateSections(simulated).habla, /modo simulado/);
  assert.ok(!simulated.limitations.some((l) => l.startsWith('Habla y expresión')));
});

test('speech findings: voice the recognizer could not transcribe and off-target answers point to the reference instruments', () => {
  const f = buildFindings(evaluation('2026-06-01T10:00:00.000Z', result({ offTarget: 4 }), record({ ...BASE, lost: 4, turns: 20 })), [], { speechRecommendations: true });
  assert.equal(value(f, 'voice_without_text').value, 20);
  assert.equal(value(f, 'off_target').value, (4 / (QUESTIONS.length + 4)) * 100);
  assert.ok(f.recommendations.some((r) => r.startsWith('Habla (articulación y voz)') && r.includes('4 turnos con voz no se pudieron transcribir') && r.includes('variable 13')));
  assert.ok(f.recommendations.some((r) => r.startsWith('Habla (lenguaje y coherencia)') && r.includes('4 respuestas ambiguas') && r.includes('variable 14')));
});

test('speech findings: rushed answers and repeated sounds are measured, and an older session is not read as zero', () => {
  const old = buildFindings(evaluation('2026-06-01T10:00:00.000Z', result(), record(BASE)), []);
  assert.equal(value(old, 'fast_answers').value, 0);
  assert.equal(value(old, 'sound_repetitions').value, null);
  assert.match(value(old, 'sound_repetitions').reason!, /anterior a esta medida/);

  const r = record(BASE);
  for (const t of r.turns) {
    t.acoustic = { ...t.acoustic, repeats: 0, repeatMs: 0 };
    t.text = { ...t.text!, partWords: 0, iterations: 0, emphatic: 0 };
  }
  // Four of sixteen answers with 80 syllables in 8.5 s of articulation: 9.4 syl/s.
  for (const t of r.turns.slice(0, 4)) t.text = { ...t.text!, syllables: 80 };
  // Heard by the voice service only; written by the recognizer only; heard, but explained by an emphatic «no, no, no».
  r.turns[4]!.acoustic = { ...r.turns[4]!.acoustic, repeats: 1, repeatMs: 900 };
  r.turns[5]!.text = { ...r.turns[5]!.text!, partWords: 1 };
  r.turns[6]!.acoustic = { ...r.turns[6]!.acoustic, repeats: 1, repeatMs: 700 };
  r.turns[6]!.text = { ...r.turns[6]!.text!, emphatic: 2 };
  const f = buildFindings(evaluation('2026-06-01T10:00:00.000Z', result(), r), []);
  assert.equal(value(f, 'fast_answers').value, 25);
  assert.equal(value(f, 'fast_answers').basis, '4 de 16 respuestas');
  assert.equal(value(f, 'sound_repetitions').value, 2 / (160 / 60));
  assert.match(value(f, 'sound_repetitions').basis!, /^2 en /);
  // Noise hides repetitions from the voice service: the count is left out rather than read as fewer.
  const noisy = record({ ...BASE, snr: 9 });
  noisy.turns.forEach((t, i) => (t.acoustic = { ...t.acoustic, repeats: i === 0 ? 1 : 0, repeatMs: 0 }));
  assert.equal(value(buildFindings(evaluation('2026-06-01T10:00:00.000Z', result(), noisy), []), 'sound_repetitions').reason, 'ruido de fondo alto');
  const text = templateSections(f).habla;
  assert.match(text, /respuestas dichas muy deprisa \(8,5 síl\/s o más articulando\) 25 %/);
  assert.match(text, /repeticiones de sonidos, sílabas o palabras por minuto de habla 0,8/);
});

test('speech guard: the model may say where a change points, never read a condition into it', () => {
  const f = buildFindings(
    evaluation('2026-06-01T10:00:00.000Z', result(), record({ rate: 3.6, pause: 0.25, latency: 1800, f0: 1.6, level: 4.5, hnr: 14.5 })),
    [evaluation('2026-03-01T10:00:00.000Z', result(), record(BASE))],
  );
  const facts = factsForModel(f);
  const template = templateSections(f);
  assert.equal(rejectReason('La velocidad de habla bajó a 3,6 síl/s, en la dirección que la literatura asocia a síntomas depresivos.', facts, template), null);
  assert.match(rejectReason('La velocidad de habla bajó a 3,6 síl/s, lo que sugiere una depresión.', facts, template)!, /interpreta los hallazgos/);
  assert.match(rejectReason('El habla es compatible con disartria.', facts, template)!, /interpreta los hallazgos/);
  assert.match(rejectReason('La velocidad de habla bajó a 3,2 síl/s.', facts, template)!, /cifras que no están/);
});

// ---------- Recording during a live voice session ----------

class FakeVoice implements VoiceConversationAdapter, ProtocolVoice {
  readonly voice = true as const;
  readonly generation = 1;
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
const tick = () => new Promise<void>((r) => setImmediate(r));

test('speech recording: each turn keeps its numbers and the step where it began, never the words', async () => {
  const store = new Store(':memory:');
  const patient = store.savePatient(
    patientInput.parse({ code: 'SP-02', alias: 'Paciente prueba', ageRange: '60–79', context: '', observations: '', difficulties: [], adaptations: [] }),
    'test',
  );
  const voice = new FakeVoice();
  const sessions = new Sessions(store, () => voice, 'mock', new ManualClock(), { ...ADAPTED_PROFILE, interquestionPauseMs: 0 });
  const e = await sessions.start(patient.id, 'urjc-actividad01', false, 'test', 'Terapeuta');
  await tick();
  sessions.bindMedia(e.id, () => {});
  sessions.setMediaState(e.id, { captureState: 'on' });
  for (let i = 0; i < 10; i++) {
    await tick();
    for (const u of voice.spoken.splice(0)) sessions.audioDelivered(e.id, u.utteranceId);
  }
  const focus = sessions.protocolState(e.id)!.current!.nodeId;
  const spoken = 'Pues eh estoy estoy bastante bien, gracias';
  const t1 = `turn-${randomUUID().slice(0, 8)}`;
  voice.emitEvent({ type: 'speech-started', generation: 1, inputTurnId: t1 });
  sessions.acceptPatientTranscript(e.id, { type: 'patient-transcript', eventId: randomUUID(), turnId: t1, inputTurnId: t1, generation: 1, text: spoken, speech: SUMMARY });
  await tick();
  const t2 = `turn-${randomUUID().slice(0, 8)}`;
  voice.emitEvent({ type: 'speech-started', generation: 1, inputTurnId: t2 });
  voice.emitEvent({ type: 'turn-empty', generation: 1, inputTurnId: t2, speech: { ...SUMMARY, transcribedSegments: 0, asrLogprob: null } });
  await tick();
  const speech = sessions.get(e.id).speech!;
  assert.equal(speech.turns.length, 2);
  const [said, lost] = speech.turns;
  assert.equal(said!.nodeId, focus);
  assert.equal(said!.transcribed, true);
  assert.deepEqual(said!.text, { words: 6, syllables: 11, fillers: 1, repetitions: 1, partWords: 0, iterations: 0, emphatic: 0 });
  assert.deepEqual(said!.acoustic, SUMMARY);
  assert.equal(lost!.transcribed, false);
  assert.equal(lost!.text, null);
  // The words are not in what is kept for the indicators.
  assert.ok(!JSON.stringify(speech).includes('bastante'));
  // A duplicate end of the same turn is not counted twice.
  voice.emitEvent({ type: 'turn-empty', generation: 1, inputTurnId: t2, speech: SUMMARY });
  await tick();
  assert.equal(sessions.get(e.id).speech!.turns.length, 2);
});
