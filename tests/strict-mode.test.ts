import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import type { AdapterEvent, AssistArgs, BridgeArgs, ProtocolVoice, VoiceConversationAdapter } from '../server/conversation/adapter';
import { Store } from '../server/database';
import { classifyAnswer, hasElaboration } from '../server/protocol/classifier';
import { ManualClock } from '../server/protocol/clock';
import { loadDefinition, parseDefinition, type LoadedDefinition } from '../server/protocol/definition';
import { ADAPTED_PROFILE } from '../server/protocol/interaction-config';
import { Sessions } from '../server/sessions';
import { patientInput } from '../shared/domain';

const RAW_DEF = readFileSync(resolve(import.meta.dirname, '../config/protocols/urjc-actividad01.v1.json'), 'utf8');
const RAW_OVERLAY = readFileSync(resolve(import.meta.dirname, '../config/protocols/urjc-actividad01.interaction.v1.json'), 'utf8');

function definitionWith(patch: { strictMode?: boolean; nodeOverrides?: Record<string, boolean> }): LoadedDefinition {
  const obj = JSON.parse(RAW_DEF);
  if (patch.strictMode === undefined) delete obj.strictMode;
  else obj.strictMode = patch.strictMode;
  if (patch.nodeOverrides) {
    for (const n of obj.nodes) {
      if (n.id in patch.nodeOverrides) n.strictMode = patch.nodeOverrides[n.id];
    }
  }
  return parseDefinition(JSON.stringify(obj), RAW_OVERLAY);
}

type Spoken = { utteranceId: string; text: string; answerLength?: 'short' | 'open' };
class FakeVoice implements VoiceConversationAdapter, ProtocolVoice {
  readonly voice = true as const;
  readonly generation = 1;
  emitEvent: (e: AdapterEvent) => void = () => {};
  spoken: Spoken[] = [];
  assistCalls: AssistArgs[] = [];
  bridgeCalls: BridgeArgs[] = [];
  assistImpl: (args: AssistArgs) => Promise<string | null> = async () => null;
  bridgeImpl: (args: BridgeArgs) => Promise<string | null> = async () => null;
  classifyImpl: (args: {
    taskId: string;
    visitId: string;
    taskEpoch: number;
    text: string;
  }) => Promise<Awaited<ReturnType<ProtocolVoice['classifyProtocolAnswer']>>> = async (a) => ({
    intent: 'unclear',
    answerCode: null,
    numericValue: null,
    needsReview: true,
    status: 'unresolved',
    act: 'none',
    candidate: 'none',
    taskId: a.taskId,
    visitId: a.visitId,
    taskEpoch: a.taskEpoch,
  });

  async initialize(_context: Parameters<VoiceConversationAdapter['initialize']>[0], emit: (e: AdapterEvent) => void) {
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
  }
  async interruptOutput() {}
  async bridgeProtocolTransition(args: BridgeArgs) {
    this.bridgeCalls.push(args);
    return this.bridgeImpl(args);
  }
  async assistProtocolTurn(args: AssistArgs) {
    this.assistCalls.push(args);
    return this.assistImpl(args);
  }
  async classifyProtocolAnswer(args: Parameters<ProtocolVoice['classifyProtocolAnswer']>[0]) {
    return this.classifyImpl(args);
  }
}

const tick = () => new Promise<void>((r) => setImmediate(r));

async function startVoiceSession(loaded?: LoadedDefinition) {
  const store = new Store(':memory:');
  const patient = store.savePatient(
    patientInput.parse({
      code: 'SM-01',
      alias: 'Paciente prueba',
      ageRange: '60–79',
      context: '',
      observations: '',
      difficulties: [],
      adaptations: [],
    }),
    'test',
  );
  const clock = new ManualClock();
  const voice = new FakeVoice();
  const profile = { ...ADAPTED_PROFILE, interquestionPauseMs: 0 };
  const sessions = new Sessions(store, () => voice, 'mock', clock, profile, loaded ? () => loaded : undefined);
  const evaluation = await sessions.start(patient.id, 'urjc-actividad01', true, 'test', 'Terapeuta');
  await tick();
  sessions.bindMedia(evaluation.id, () => {});
  sessions.setMediaState(evaluation.id, { captureState: 'on' });
  let drained = 0;
  const flush = async () => {
    for (let i = 0; i < 10; i++) {
      await tick();
      while (drained < voice.spoken.length) {
        const u = voice.spoken[drained++]!;
        sessions.audioDelivered(evaluation.id, u.utteranceId);
      }
      await tick();
    }
  };
  await flush();
  const state = () => sessions.protocolState(evaluation.id)!;
  const say = async (text: string) => {
    const inputTurnId = `turn-${randomUUID().slice(0, 8)}`;
    voice.emitEvent({ type: 'speech-started', generation: 1, inputTurnId });
    sessions.acceptPatientTranscript(evaluation.id, {
      type: 'patient-transcript',
      eventId: randomUUID(),
      turnId: inputTurnId,
      inputTurnId,
      generation: 1,
      text,
    });
    await flush();
  };
  const goTo = async (nodeId: string) => {
    for (let g = 0; state().current!.nodeId !== nodeId && g < 60; g++) {
      const ex = state().execution;
      sessions.protocolControl(evaluation.id, {
        action: 'next',
        requestId: randomUUID(),
        expectedRevision: ex.revision,
        expectedTaskEpoch: ex.taskEpoch,
        expectedVisitId: ex.visitId,
      });
      await flush();
    }
    assert.equal(state().current!.nodeId, nodeId);
  };
  return { store, clock, voice, sessions, id: evaluation.id, flush, state, say, goTo };
}

test('strictMode schema: urjc-actividad01 sets strictMode=false, omitted defaults to true, per-node override works', () => {
  const def = loadDefinition('urjc-actividad01');
  assert.equal(def.definition.strictMode, false);
  assert.equal(def.strictMode('F0.1.dolor'), false);

  const omitted = definitionWith({ strictMode: undefined });
  assert.equal(omitted.definition.strictMode, true);
  assert.equal(omitted.strictMode('F0.1.dolor'), true);

  const overridden = definitionWith({ strictMode: false, nodeOverrides: { 'F0.1.dolor': true } });
  assert.equal(overridden.strictMode('F0.1.saludo'), false);
  assert.equal(overridden.strictMode('F0.1.dolor'), true);

  const invalid = JSON.parse(RAW_DEF);
  invalid.strictMode = 'no';
  assert.throws(() => parseDefinition(JSON.stringify(invalid)));
});

test('classifier & dialogue guards: explaining why is not a repeat, 6.3 never reveals Marta, elaboration detected on pain', () => {
  const def = loadDefinition('urjc-actividad01');
  const dolor = def.node('F0.1.dolor');
  assert.equal(classifyAnswer(dolor, '¿Me puedes explicar para qué quieres saber esto?').intent, 'unclear');
  assert.equal(classifyAnswer(dolor, '¿Me lo puedes explicar otra vez?').intent, 'repeat_requested');

  const nameNode = def.node('6.3');
  assert.equal(classifyAnswer(nameNode, '¿Cómo te llamas?', undefined, 'Marta').intent, 'hint_request');
  assert.equal(classifyAnswer(def.node('F0.1.saludo'), '¿Cómo te llamas?', undefined, 'Marta').intent, 'social');

  assert.equal(hasElaboration(dolor, '3'), false);
  assert.equal(hasElaboration(dolor, 'un tres'), false);
  assert.equal(hasElaboration(dolor, 'Un 3, es que hoy me duele mucho la espalda desde ayer'), true);
});

test('strictMode=false: natural multi-turn Q&A on pain question, passes history, then records valid answer', async () => {
  const s = await startVoiceSession(definitionWith({ strictMode: false }));
  try {
    await s.goTo('F0.1.dolor');
    assert.equal(s.state().current!.strictMode, false);
    s.voice.classifyImpl = async (a) => ({
      intent: 'unclear',
      answerCode: null,
      numericValue: null,
      needsReview: false,
      status: 'ok',
      act: a.text.includes('cualquier') ? 'clarification' : 'question',
      candidate: 'none',
      taskId: a.taskId,
      visitId: a.visitId,
      taskEpoch: a.taskEpoch,
    });
    s.voice.assistImpl = async (args) =>
      args.text.includes('cualquier')
        ? 'Me refiero a cualquier molestia física que note ahora mismo. Con eso en mente, ¿qué número del 0 al 5 elegiría?'
        : 'Lo necesito para saber su estado de salud actual y qué impacto tiene en su vida diaria. Por eso, ¿podría decirme qué nivel de dolor tiene del 0 al 5?';

    // Turn 1: user asks why the assistant wants to know their pain level.
    const before = s.voice.spoken.length;
    await s.say('¿Para qué quieres saber esto?');
    assert.equal(s.voice.assistCalls.length, 1);
    const firstCall = s.voice.assistCalls[0]!;
    assert.equal(firstCall.natural, true);
    assert.equal(firstCall.stepType, 'pain');
    assert.equal(firstCall.assistantName, 'Marta');
    assert.equal(firstCall.memoryQuestion, false);
    assert.match(s.voice.spoken[before]!.text, /estado de salud actual.*0 al 5\?/);
    assert.equal(s.state().current!.nodeId, 'F0.1.dolor');
    assert.equal(s.state().execution.attention, null);
    assert.equal((s.state().execution.invalidAttempts ?? []).length, 0);
    assert.equal(Object.values(s.state().execution.repetitionByPrompt).reduce((n, r) => n + r.requested, 0), 0);

    // Turn 2: follow-up question receives previous conversation turns in history.
    await s.say('¿Te refieres a cualquier dolor físico?');
    assert.equal(s.voice.assistCalls.length, 2);
    const secondCall = s.voice.assistCalls[1]!;
    assert.ok(secondCall.history && secondCall.history.some((h) => h.text.includes('¿Para qué quieres saber esto?')));
    assert.ok(secondCall.history && secondCall.history.some((h) => h.text.includes('estado de salud actual')));
    assert.equal(s.state().current!.nodeId, 'F0.1.dolor');

    // Turn 3: user gives the actual pain level; protocol records it and moves on to F0.2.
    await s.say('Ah vale, pues un 2.');
    assert.equal(s.state().current!.nodeId, 'F0.2');
    assert.equal(s.state().execution.pain[0]!.value, 2);
    assert.equal(s.state().execution.pain[0]!.valid, true);
  } finally {
    s.store.close();
  }
});

test('strictMode=false: if model forgets to re-ask the pending question, Node appends the short question', async () => {
  const s = await startVoiceSession(definitionWith({ strictMode: false }));
  try {
    await s.goTo('F0.1.dolor');
    s.voice.classifyImpl = async (a) => ({
      intent: 'unclear',
      answerCode: null,
      numericValue: null,
      needsReview: false,
      status: 'ok',
      act: 'question',
      candidate: 'none',
      taskId: a.taskId,
      visitId: a.visitId,
      taskEpoch: a.taskEpoch,
    });
    // Reply answers without a question mark.
    s.voice.assistImpl = async () => 'Lo necesito para conocer cómo se encuentra hoy.';
    const before = s.voice.spoken.length;
    await s.say('¿Para qué quieres saber esto?');
    assert.match(s.voice.spoken[before]!.text, /^Lo necesito para conocer cómo se encuentra hoy\. .+\?$/);
    assert.equal(s.state().current!.nodeId, 'F0.1.dolor');
  } finally {
    s.store.close();
  }
});

test('strictMode=false: conversational comment on pain does not consume an invalid attempt', async () => {
  const s = await startVoiceSession(definitionWith({ strictMode: false }));
  try {
    await s.goTo('F0.1.dolor');
    s.voice.classifyImpl = async (a) => ({
      intent: 'unclear',
      answerCode: null,
      numericValue: null,
      needsReview: false,
      status: 'ok',
      act: 'comment',
      candidate: 'none',
      taskId: a.taskId,
      visitId: a.visitId,
      taskEpoch: a.taskEpoch,
    });
    s.voice.assistImpl = async () => 'Siento que le molestara la espalda ayer. ¿Cuánto dolor diría que tiene ahora del 0 al 5?';
    const before = s.voice.spoken.length;
    await s.say('Es que ayer me dolía bastante la espalda');
    assert.match(s.voice.spoken[before]!.text, /Siento que le molestara la espalda/);
    assert.equal((s.state().execution.invalidAttempts ?? []).length, 0);
    assert.equal(s.state().current!.nodeId, 'F0.1.dolor');
  } finally {
    s.store.close();
  }
});

test('strictMode=false: valid answer plus question or personal elaboration gets natural aside then advances', async () => {
  const s = await startVoiceSession(definitionWith({ strictMode: false }));
  try {
    await s.goTo('F0.1.dolor');
    s.voice.classifyImpl = async (a) => ({
      intent: 'answer',
      answerCode: 'F0.1.dolor.b01',
      numericValue: 2,
      needsReview: false,
      status: 'ok',
      act: 'question',
      candidate: 'valid',
      taskId: a.taskId,
      visitId: a.visitId,
      taskEpoch: a.taskEpoch,
    });
    s.voice.assistImpl = async (args) => {
      assert.equal(args.aside, true);
      assert.equal(args.natural, true);
      return 'Lo necesito para conocer su estado actual durante la actividad.';
    };
    const before = s.voice.spoken.length;
    await s.say('Un 2, pero ¿para qué quieres saber esto?');
    const spoken = s.voice.spoken.slice(before).map((u) => u.text);
    assert.ok(spoken.some((t) => t.includes('estado actual durante la actividad')));
    assert.equal(s.state().current!.nodeId, 'F0.2');
    assert.equal(s.state().execution.pain[0]!.value, 2);
  } finally {
    s.store.close();
  }
});

test('strictMode=true: never calls assistProtocolTurn or bridgeProtocolTransition and strictly repeats verbatim', async () => {
  const s = await startVoiceSession(definitionWith({ strictMode: true }));
  try {
    await s.goTo('F0.1.dolor');
    assert.equal(s.state().current!.strictMode, true);
    s.voice.classifyImpl = async (a) => ({
      intent: 'unclear',
      answerCode: null,
      numericValue: null,
      needsReview: false,
      status: 'ok',
      act: 'question',
      candidate: 'none',
      taskId: a.taskId,
      visitId: a.visitId,
      taskEpoch: a.taskEpoch,
    });
    s.voice.assistImpl = async () => 'Esto nunca debe llamarse en modo estricto.';
    s.voice.bridgeImpl = async () => 'Tampoco debe llamarse el puente.';

    const before = s.voice.spoken.length;
    await s.say('¿Para qué quieres saber esto?');
    assert.equal(s.voice.assistCalls.length, 0);
    assert.match(s.voice.spoken[before]!.text, /^Claro, se lo repito\. Del 0 al 5/);
    assert.equal(s.state().current!.nodeId, 'F0.1.dolor');

    // Answer + question in strict mode applies the answer directly without conversational detour.
    await s.say('Un 3, pero ¿para qué quieres saber esto?');
    assert.equal(s.voice.assistCalls.length, 0);
    assert.equal(s.voice.bridgeCalls.length, 0);
    assert.equal(s.state().current!.nodeId, 'F0.2');
    assert.equal(s.state().execution.pain[0]!.value, 3);
  } finally {
    s.store.close();
  }
});

test('strictMode per-node override: strict on F0.1.dolor while conversational on F0.1.saludo', async () => {
  const s = await startVoiceSession(definitionWith({ strictMode: false, nodeOverrides: { 'F0.1.dolor': true } }));
  try {
    assert.equal(s.state().current!.strictMode, false);
    s.voice.classifyImpl = async (a) => ({
      intent: 'unclear',
      answerCode: null,
      numericValue: null,
      needsReview: false,
      status: 'ok',
      act: 'question',
      candidate: 'none',
      taskId: a.taskId,
      visitId: a.visitId,
      taskEpoch: a.taskEpoch,
    });
    s.voice.assistImpl = async () => 'Es una actividad sencilla de terapia ocupacional. ¿Cómo se encuentra hoy?';
    await s.say('¿Qué tipo de actividad es esta?');
    assert.equal(s.voice.assistCalls.length, 1);

    await s.goTo('F0.1.dolor');
    assert.equal(s.state().current!.strictMode, true);
    await s.say('¿Para qué quieres saber esto?');
    assert.equal(s.voice.assistCalls.length, 1, 'no LLM assist call on the strict-overridden node');
  } finally {
    s.store.close();
  }
});

test('strictMode=false: contextual bridge receives natural=true, previous question and patient answer', async () => {
  const s = await startVoiceSession(definitionWith({ strictMode: false }));
  try {
    // Go to F0.3.manana (reply=null, next is F0.4.sopa; let's test F0.3.manana or a dialogue question -> question transition).
    await s.goTo('2.1');
    const ex = s.state().execution;
    s.sessions.protocolControl(s.id, {
      action: 'simulate-milestone',
      requestId: randomUUID(),
      expectedRevision: ex.revision,
      expectedTaskEpoch: ex.taskEpoch,
      expectedVisitId: ex.visitId,
      code: 'at_drawer_1',
    });
    await s.flush();
    // 2.2.q1 has match="any" and reply=null: LLM confirms the answer (with reply=null), triggering contextual bridge before 2.2.q2.
    s.voice.classifyImpl = async (a) => ({
      intent: 'answer',
      answerCode: '2.2.q1.b01',
      numericValue: null,
      needsReview: false,
      status: 'ok',
      act: 'none',
      candidate: 'valid',
      reply: null,
      taskId: a.taskId,
      visitId: a.visitId,
      taskEpoch: a.taskEpoch,
    });
    s.voice.bridgeImpl = async (args) => {
      assert.equal(args.natural, true);
      assert.ok(args.previousQuestion);
      assert.equal(args.patientAnswer, 'Sí, muy buena.');
      return 'Me alegro de que se lleve bien con su entorno.';
    };
    const before = s.voice.spoken.length;
    await s.say('Sí, muy buena.');
    assert.equal(s.voice.bridgeCalls.length, 1);
    assert.ok(s.voice.spoken.slice(before).some((u) => u.text.startsWith('Me alegro de que se lleve bien')));
  } finally {
    s.store.close();
  }
});

test('redirection: rapid rambling turns that starve slow LLM replies trigger immediate gentle redirection', async () => {
  const s = await startVoiceSession(definitionWith({ strictMode: false }));
  try {
    await s.goTo('F0.1.dolor');
    // Simulate a slow local LLM that never resolves before the patient starts speaking again.
    s.voice.classifyImpl = () => new Promise(() => {});
    s.voice.assistImpl = () => new Promise(() => {});

    const before = s.voice.spoken.length;
    // Turn 1: patient speaks; slow LLM starts working.
    const t1 = 'turn-1';
    s.voice.emitEvent({ type: 'speech-started', generation: 1, inputTurnId: t1 });
    s.sessions.acceptPatientTranscript(s.id, {
      type: 'patient-transcript',
      eventId: randomUUID(),
      turnId: t1,
      inputTurnId: t1,
      generation: 1,
      text: '¿Y hoy? ¿Hoy soy tú? ¿Nariz? ¿Nariz?',
    });
    await tick();
    assert.equal(s.voice.spoken.length, before, 'turn 1 is still waiting for LLM');

    // Turn 2 arrives before turn 1's LLM ever finishes (just like nonstop rambling): must redirect IMMEDIATELY.
    const t2 = 'turn-2';
    s.voice.emitEvent({ type: 'speech-started', generation: 1, inputTurnId: t2 });
    s.sessions.acceptPatientTranscript(s.id, {
      type: 'patient-transcript',
      eventId: randomUUID(),
      turnId: t2,
      inputTurnId: t2,
      generation: 1,
      text: 'Al momento en que me tomo todo eso yo no me comí el mismo',
    });
    await s.flush();

    assert.equal(s.voice.spoken.length, before + 1, 'assistant intervenes immediately instead of staying silent');
    const redirect1 = s.voice.spoken[before]!.text;
    assert.match(redirect1, /no le he entendido bien|no he conseguido entenderle/i);
    assert.match(redirect1, /0 al 5|cuánto le duele/i, 'redirection re-asks the pending pain question');
    assert.equal(s.state().current!.nodeId, 'F0.1.dolor');

    // Continued nonsensical turns keep getting regular redirections and cycle phrases.
    await s.say('¡Ah! ¿Cómo que va a pillar?');
    await s.say('Hoy tenemos un y es mi casa');
    assert.ok(s.voice.spoken.length >= before + 2, 'assistant continues redirecting regularly');
    assert.equal(s.state().current!.nodeId, 'F0.1.dolor');
  } finally {
    s.store.close();
  }
});

test('redirection: stray empty noise burst does not kill in-flight LLM classification or assist', async () => {
  const s = await startVoiceSession(definitionWith({ strictMode: false }));
  try {
    assert.equal(s.state().current!.nodeId, 'F0.1.saludo');
    let resolveClassify!: (out: Awaited<ReturnType<NonNullable<typeof s.voice.classifyImpl>>>) => void;
    s.voice.classifyImpl = () => new Promise((r) => (resolveClassify = r));

    // Patient sends a real answer (spoken or typed) while local LLM takes several seconds.
    const t1 = 'turn-real';
    s.voice.emitEvent({ type: 'speech-started', generation: 1, inputTurnId: t1 });
    s.sessions.acceptPatientTranscript(s.id, {
      type: 'patient-transcript',
      eventId: randomUUID(),
      turnId: t1,
      inputTurnId: t1,
      generation: 1,
      text: 'Muy mal Marta.... Muy mal',
    });
    await tick();

    // Stray background noise triggers speech-started and then turn-empty while classify is still working.
    const noise1 = 'turn-noise-1';
    s.voice.emitEvent({ type: 'speech-started', generation: 1, inputTurnId: noise1 });
    s.voice.emitEvent({ type: 'turn-empty', generation: 1, inputTurnId: noise1 });
    await tick();

    // A second noise blip is even open at the exact moment classify resolves, then ends empty.
    const noise2 = 'turn-noise-2';
    s.voice.emitEvent({ type: 'speech-started', generation: 1, inputTurnId: noise2 });
    resolveClassify({
      status: 'ok',
      intent: 'answer',
      answerCode: 'F0.1.saludo.b01',
      numericValue: null,
      needsReview: false,
      act: 'none',
      candidate: 'valid',
      reply: 'Siento mucho que hoy se encuentre mal.',
      taskId: 'F0.1.saludo',
      visitId: s.state().execution.visitId,
      taskEpoch: s.state().execution.taskEpoch,
    });
    await tick();
    // Never speaks over the open mic burst, then applies the valid answer as soon as turn-empty confirms noise.
    assert.equal(s.state().current!.nodeId, 'F0.1.saludo');
    s.voice.emitEvent({ type: 'turn-empty', generation: 1, inputTurnId: noise2 });
    await s.flush();

    assert.equal(s.state().current!.nodeId, 'F0.1.dolor', 'valid answer is registered and advances despite stray mic noise');
    assert.ok(s.voice.spoken.some((u) => u.text.includes('Siento mucho que hoy se encuentre mal.')));
  } finally {
    s.store.close();
  }
});

test('redirection: consecutive unclear turns redirect cleanly and alert therapist on repeated streak', async () => {
  const s = await startVoiceSession(definitionWith({ strictMode: false }));
  try {
    await s.goTo('F0.1.dolor');
    s.voice.classifyImpl = async (a) => ({
      intent: 'unclear',
      answerCode: null,
      numericValue: null,
      needsReview: true,
      status: 'unresolved',
      act: 'none',
      candidate: 'none',
      taskId: a.taskId,
      visitId: a.visitId,
      taskEpoch: a.taskEpoch,
    });
    s.voice.assistImpl = async () => 'Disculpe, no le he entendido bien. ¿Cuánto dolor tiene del 0 al 5?';

    const before = s.voice.spoken.length;
    await s.say('hoy tenemos un y es mi casa');
    await s.say('yo no me comí el mismo');
    await s.say('otra frase sin sentido');
    assert.equal(s.voice.spoken.length, before + 3);
    assert.equal(s.state().execution.attention, 'unclear_answer', 'therapist is alerted after repeated unclear streak');
    assert.equal(s.state().current!.nodeId, 'F0.1.dolor');
    // Finally giving a valid number still works cleanly.
    await s.say('Un 2');
    assert.equal(s.state().current!.nodeId, 'F0.2');
    assert.equal(s.state().execution.pain[0]!.value, 2);
  } finally {
    s.store.close();
  }
});

test('redirection: single-LLM fast path on pain question skips redundant classifier call', async () => {
  const s = await startVoiceSession(definitionWith({ strictMode: false }));
  try {
    await s.goTo('F0.1.dolor');
    let classifyCalls = 0;
    s.voice.classifyImpl = async (a) => {
      classifyCalls++;
      return {
        intent: 'unclear',
        answerCode: null,
        numericValue: null,
        needsReview: false,
        status: 'ok',
        act: 'question',
        candidate: 'none',
        taskId: a.taskId,
        visitId: a.visitId,
        taskEpoch: a.taskEpoch,
      };
    };
    s.voice.assistImpl = async () => 'Estos datos los revisa únicamente su terapeuta. ¿Cuánto dolor tiene del 0 al 5?';
    await s.say('¿Esto quién lo va a ver?');
    assert.equal(classifyCalls, 0, 'clear multi-word question without numbers skips redundant classifier call');
    assert.equal(s.voice.assistCalls.length, 1);
  } finally {
    s.store.close();
  }
});

test('unified LLM: gibberish/hallucinations never advance open branches (F0.1.saludo, F0.2, F0.3.manana) or trigger R5', async () => {
  const s = await startVoiceSession(definitionWith({ strictMode: false }));
  try {
    s.voice.classifyImpl = async (a) => ({
      intent: 'unclear',
      answerCode: null,
      numericValue: null,
      needsReview: true,
      status: 'ok',
      act: 'incoherent',
      candidate: 'none',
      reply: 'Disculpe, no le he entendido bien. ¿Podría decirme cómo se encuentra hoy?',
      taskId: a.taskId,
      visitId: a.visitId,
      taskEpoch: a.taskEpoch,
    });

    // F0.1.saludo has catch-all match="other": gibberish must NOT advance to F0.1.dolor!
    const before = s.voice.spoken.length;
    await s.say('Dale, dale, dale, pónselo, pónselo, dale. ¡Ahhh!');
    assert.equal(s.state().current!.nodeId, 'F0.1.saludo');
    assert.match(s.voice.spoken[before]!.text, /no le he entendido bien/);
    assert.equal(s.voice.assistCalls.length, 0, 'single-pass unified reply needs no second LLM call');

    // Coherent answer on F0.1.saludo advances with unified warm acknowledgement in one LLM pass.
    s.voice.classifyImpl = async (a) => ({
      intent: 'answer',
      answerCode: 'F0.1.saludo.b01',
      numericValue: null,
      needsReview: false,
      status: 'ok',
      act: 'none',
      candidate: 'valid',
      reply: 'Me alegro de que esté tranquilo hoy.',
      taskId: a.taskId,
      visitId: a.visitId,
      taskEpoch: a.taskEpoch,
    });
    const beforeOk = s.voice.spoken.length;
    await s.say('Bien, bastante tranquilo hoy');
    assert.equal(s.state().current!.nodeId, 'F0.1.dolor');
    assert.ok(s.voice.spoken.slice(beforeOk).some((u) => u.text.includes('Me alegro de que esté tranquilo hoy.')));

    // F0.2 has catch-all match="any": "¡Oleo! ¡Wow!" must NOT advance to F0.3.dia!
    await s.goTo('F0.2');
    s.voice.classifyImpl = async (a) => ({
      intent: 'unclear',
      answerCode: null,
      numericValue: null,
      needsReview: true,
      status: 'ok',
      act: 'incoherent',
      candidate: 'none',
      reply: 'Perdone, no le he entendido bien. ¿Ve el imán pegado en la nevera?',
      taskId: a.taskId,
      visitId: a.visitId,
      taskEpoch: a.taskEpoch,
    });
    await s.say('¡Oleo! ¡Wow!');
    assert.equal(s.state().current!.nodeId, 'F0.2');

    // F0.3.dia: long garbled Whisper artifact containing "repetir" must NOT trigger R5 repeat!
    await s.goTo('F0.3.dia');
    await s.say('¿Qué es lo que se puede repetir? Oler, mi, tu, ove, de, i, yo. Gracias por ver el video.');
    assert.equal(s.state().current!.nodeId, 'F0.3.dia');
    assert.equal(
      Object.values(s.state().execution.repetitionByPrompt).reduce((n, r) => n + r.requested, 0),
      0,
      'garbled whisper artifact never counts as R5 requested repetition',
    );

    // F0.3.manana has catch-all match="any": "¡Suscríbete!" must NOT advance to F0.4.sopa!
    await s.goTo('F0.3.manana');
    await s.say('¡Suscríbete!');
    assert.equal(s.state().current!.nodeId, 'F0.3.manana');
  } finally {
    s.store.close();
  }
});

test('unified LLM: out-of-range pain answer with aside («8 y tú?») gets natural LLM reply and still logs invalid attempt', async () => {
  const s = await startVoiceSession(definitionWith({ strictMode: false }));
  try {
    await s.goTo('F0.1.dolor');
    s.voice.classifyImpl = async (a) => ({
      intent: 'unclear',
      answerCode: null,
      numericValue: 8,
      needsReview: false,
      status: 'ok',
      act: 'question',
      candidate: 'invalid_format',
      reply: 'Yo no siento dolor porque soy un asistente, y en esta escala el máximo es 5. ¿Qué número del 0 al 5 elegiría usted?',
      taskId: a.taskId,
      visitId: a.visitId,
      taskEpoch: a.taskEpoch,
    });
    const before = s.voice.spoken.length;
    await s.say('8 y tú?');
    assert.equal(s.state().current!.nodeId, 'F0.1.dolor');
    assert.match(s.voice.spoken[before]!.text, /Yo no siento dolor.*0 al 5/);
    const attempts = s.state().execution.invalidAttempts ?? [];
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0]!.candidate, 8);
    assert.equal(attempts[0]!.reason, 'out_of_range');
  } finally {
    s.store.close();
  }
});

test('playback delivery: playback.begin extends delivery timeout for long utterances beyond 20 s', async () => {
  const s = await startVoiceSession(definitionWith({ strictMode: false }));
  try {
    await s.goTo('F0.1.dolor');
    // Speak a long prompt via therapist next without draining immediately.
    const prevCount = s.voice.spoken.length;
    const st = s.state();
    s.sessions.protocolControl(s.id, {
      action: 'next',
      requestId: randomUUID(),
      expectedRevision: st.execution.revision,
      expectedTaskEpoch: st.execution.taskEpoch,
      expectedVisitId: st.execution.visitId,
    });
    await tick();
    await tick();
    const latest = s.voice.spoken[prevCount]!;
    // Simulate playback.begin arriving with Node's utteranceId (turnId) before the 20 s budget expires.
    s.clock.advance(5_000);
    s.voice.emitEvent({ type: 'playback', phase: 'begin', generation: 1, utteranceId: latest.utteranceId });
    // Advance past the initial 20 s deliveryTimeoutMs: utterance must NOT time out while playing.
    s.clock.advance(22_000);
    await tick();
    const msg = s.sessions.get(s.id).messages.find((m) => m.turnId === latest.utteranceId);
    assert.equal(msg?.audioFailure, undefined);
    s.voice.emitEvent({ type: 'playback', phase: 'end', generation: 1, utteranceId: latest.utteranceId });
    s.sessions.audioDelivered(s.id, latest.utteranceId);
    assert.equal(s.state().execution.status, 'waiting_answer');
  } finally {
    s.store.close();
  }
});

test('empathy & routing: regular mood strips canned opener, «doce por lo menos» gets empathy, «No te entiendo» and «¿cómo te llamabas?» are answered warmly', async () => {
  const s = await startVoiceSession(definitionWith({ strictMode: false }));
  try {
    // 1. «Un poco regular....» on F0.1.saludo: empathetic reply + strips «Entendido, gracias por decírmelo.»
    s.voice.classifyImpl = async (a) => ({
      intent: 'answer',
      answerCode: 'F0.1.saludo.b01',
      numericValue: null,
      needsReview: false,
      status: 'ok',
      act: 'none',
      candidate: 'valid',
      reply: 'Siento que hoy esté un poco regular; iremos despacito y a su ritmo.',
      taskId: a.taskId,
      visitId: a.visitId,
      taskEpoch: a.taskEpoch,
    });
    const beforeSaludo = s.voice.spoken.length;
    await s.say('Un poco regular....');
    const saludoSpoken = s.voice.spoken.slice(beforeSaludo).map((u) => u.text);
    assert.ok(saludoSpoken.some((t) => /Siento que hoy esté un poco regular/.test(t)));
    assert.ok(saludoSpoken.every((t) => !/^Entendido, gracias por decírmelo/i.test(t)), saludoSpoken.join(' | '));
    assert.equal(s.state().current!.nodeId, 'F0.1.dolor');

    // 2. «doce por lo menos» on F0.1.dolor: routed to unified LLM even without «?» for empathy + logs candidate 12.
    s.voice.classifyImpl = async (a) => ({
      intent: 'unclear',
      answerCode: null,
      numericValue: 12,
      needsReview: false,
      status: 'ok',
      act: 'comment',
      candidate: 'invalid_format',
      reply: 'Siento mucho que esté teniendo tanto dolor hoy; si necesita parar, dígamelo. En esta escala el máximo es 5, ¿qué número elegiría?',
      taskId: a.taskId,
      visitId: a.visitId,
      taskEpoch: a.taskEpoch,
    });
    const beforePain = s.voice.spoken.length;
    await s.say('doce por lo menos');
    assert.match(s.voice.spoken[beforePain]!.text, /Siento mucho que esté teniendo tanto dolor/);
    assert.equal(s.state().execution.invalidAttempts?.at(-1)?.candidate, 12);

    // 3. «No te entiendo» is handled as clarification (never a «no le he entendido» redirection).
    s.voice.assistImpl = async () => 'Es muy sencillo: del 0 si no le duele nada al 5 si es el dolor más fuerte. ¿Qué número pondría ahora?';
    const beforeClarify = s.voice.spoken.length;
    await s.say('No te entiendo');
    assert.match(s.voice.spoken[beforeClarify]!.text, /Es muy sencillo/);

    // 4. «¿cómo te llamabas?» on F0.3.dia (even after unclear «perro») answers with Marta, while 6.3 still protects it.
    await s.goTo('F0.3.dia');
    s.voice.classifyImpl = async (a) => ({
      intent: 'unclear',
      answerCode: null,
      numericValue: null,
      needsReview: true,
      status: 'ok',
      act: 'incoherent',
      candidate: 'none',
      reply: 'No le he oído bien el día. ¿Sabe qué día de la semana es hoy?',
      taskId: a.taskId,
      visitId: a.visitId,
      taskEpoch: a.taskEpoch,
    });
    await s.say('perro');
    s.voice.assistImpl = async () => null; // fallback warm socialLead must still name Marta
    const beforeName = s.voice.spoken.length;
    await s.say('¿cómo te llamabas?');
    assert.match(s.voice.spoken[beforeName]!.text, /Marta/);
    assert.doesNotMatch(s.voice.spoken[beforeName]!.text, /no le he entendido bien|no he conseguido entenderle|no he podido entender/i);

    const n63 = loadDefinition('urjc-actividad01').node('6.3');
    assert.equal(classifyAnswer(n63, '¿cómo te llamabas?', undefined, 'Marta').intent, 'hint_request');
  } finally {
    s.store.close();
  }
});

test('open-branch safety & answerLength: off-topic chatter on timeout never advances F0.1.saludo, and closed steps use short VAD cap', async () => {
  const s = await startVoiceSession(definitionWith({ strictMode: false }));
  try {
    // F0.1.saludo is open-ended -> answerLength='open'.
    assert.equal(s.voice.spoken[0]!.answerLength, 'open');
    // Simulate LLM contract error / failure on off-topic background chatter.
    s.voice.classifyImpl = async (a) => ({
      intent: 'unclear',
      answerCode: null,
      numericValue: null,
      needsReview: true,
      status: 'technical_error',
      act: 'none',
      candidate: 'none',
      taskId: a.taskId,
      visitId: a.visitId,
      taskEpoch: a.taskEpoch,
    });
    await s.say('Bueno. Pero me meto desde aquí ya.');
    assert.equal(s.state().current!.nodeId, 'F0.1.saludo', 'technical_error on open branch must NOT advance the protocol');

    // Moving to F0.1.dolor (pain) and F0.3.dia (closed day question) tags utterances as answerLength='short'.
    await s.goTo('F0.1.dolor');
    assert.equal(s.voice.spoken.at(-1)!.answerLength, 'short');
    await s.goTo('F0.3.dia');
    assert.equal(s.voice.spoken.at(-1)!.answerLength, 'short');
  } finally {
    s.store.close();
  }
});
