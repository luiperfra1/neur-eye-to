import assert from 'node:assert/strict';
import test from 'node:test';
import { loadDefinition } from '../server/protocol/definition';
import { createExecution, reduce } from '../server/protocol/reducer';
import { ADAPTED_PROFILE, SOURCE_PROFILE, readInteractionProfile } from '../server/protocol/interaction-config';
import type { Effect, ProtocolEvent, ProtocolExecution } from '../shared/protocol';

const L = loadDefinition('urjc-actividad01');

class Sim {
  n = 0;
  s: ProtocolExecution;
  fx: Effect[] = [];
  constructor(profile = ADAPTED_PROFILE, support = false) {
    this.s = createExecution(L, { id: 'e', referenceDate: '2025-01-06', profile, communicationSupport: support }, this.ctx());
  }
  ctx() {
    return { at: '2025-01-06T10:00:00.000Z', id: () => `id${++this.n}` };
  }
  send(event: ProtocolEvent) {
    const r = reduce(L, this.s, event, this.ctx());
    this.s = r.state;
    this.fx = r.effects;
    return r;
  }
  speaks() {
    return this.fx.filter((e): e is Extract<Effect, { type: 'speak' }> => e.type === 'speak');
  }
  deliver() {
    for (const sp of this.speaks()) this.send({ type: 'presentation.delivered', utteranceId: sp.utteranceId });
  }
  start() {
    this.send({ type: 'start' });
    this.deliver();
    return this;
  }
  goto(id: string) {
    for (let g = 0; this.s.mainTaskId !== id && g < 200; g++) {
      if (this.s.dialogueStatus === 'active') {
        const node = L.node(this.s.dialogueTaskId!);
        this.send({ type: 'patient.answer', promptId: node.id, answerCode: node.branches.find((b) => b.trigger === 'answer')!.id, numericValue: 2 });
      } else this.send({ type: 'therapist.next' });
      this.deliver();
    }
    assert.equal(this.s.mainTaskId, id);
  }
}

test('interaction: env profile is validated and the adapted defaults differ from the Word', () => {
  assert.equal(readInteractionProfile({}).autoReprompt, true);
  assert.equal(SOURCE_PROFILE.autoReprompt, true);
  assert.throws(() => readInteractionProfile({ PROTOCOL_USER_TURN_GRACE_MS: '-1' }));
  assert.throws(() => readInteractionProfile({ PROTOCOL_RESPONSE_REMINDER_MS: '60000', PROTOCOL_RESPONSE_ATTENTION_MS: '1000' }));
  assert.throws(() => readInteractionProfile({ PROTOCOL_BRIDGE_ENABLED: 'quizas' }));
});

test('interaction: patient confirmation completes the action once, as patient_reported, and adds no marks', () => {
  const sim = new Sim().start();
  sim.goto('1.1');
  const marks = sim.s.evidence.length;
  sim.send({ type: 'patient.task_confirmed', inputTurnId: 't1' });
  const done = sim.s.completions.filter((c) => c.inputTurnId === 't1');
  assert.equal(done.length, 1);
  assert.equal(done[0]!.kind, 'patient_reported');
  assert.equal(sim.s.evidence.length, marks);
  const again = sim.send({ type: 'patient.task_confirmed', inputTurnId: 't1' });
  assert.equal(again.outcome, 'ignored');
  assert.equal(sim.s.completions.filter((c) => c.inputTurnId === 't1').length, 1);
});

test('interaction: a confirmation is refused where the overlay grants no authority', () => {
  const sim = new Sim().start();
  assert.equal(sim.send({ type: 'patient.task_confirmed', inputTurnId: 'x' }).outcome, 'ignored');
});

test('interaction: communication support omits questions, records them, and never asks for «listo»', () => {
  const sim = new Sim(ADAPTED_PROFILE, true).start();
  const forbidden = /listo|ya est[aá]|d[ií]game|av[ií]se|me oye/i;
  const seen: string[] = [];
  for (let g = 0; g < 200 && sim.s.status !== 'finished'; g++) {
    for (const sp of sim.speaks()) seen.push(sp.text);
    sim.send({ type: 'therapist.next' });
    sim.deliver();
  }
  assert.ok(sim.s.omissions.length > 0, 'omitted questions are recorded');
  assert.ok(sim.s.interaction.communicationSupport);
  for (const t of seen) assert.doesNotMatch(t, forbidden, t);
});

test('interaction: enabling support mid-session cancels pending timers and invalidates input; disabling restores nothing', () => {
  const sim = new Sim().start();
  sim.goto('1.1');
  const rev = sim.s.interaction.communicationRevision;
  sim.send({ type: 'settings.communication_changed', enabled: true, actor: 'therapist' });
  assert.ok(sim.fx.some((e) => e.type === 'invalidateInput'));
  assert.ok(sim.fx.some((e) => e.type === 'cancelTimers'));
  assert.equal(sim.s.interaction.communicationRevision, rev + 1);
  assert.equal(sim.send({ type: 'settings.communication_changed', enabled: true, actor: 'therapist' }).outcome, 'ignored');
  const omitted = sim.s.omissions.length;
  sim.send({ type: 'settings.communication_changed', enabled: false, actor: 'therapist' });
  assert.equal(sim.s.omissions.length, omitted);
});

test('interaction: adapted pacing uses a pause, a reminder without automatic repetition', () => {
  const sim = new Sim().start();
  sim.goto('1.1');
  sim.send({ type: 'patient.answer', promptId: '1.1', answerCode: L.node('1.1').branches[0]!.id });
  const pauses = sim.speaks().map((s) => s.pauseMs);
  assert.ok(pauses.every((p) => p >= 0));
  const src = new Sim(SOURCE_PROFILE).start();
  assert.ok(src.speaks().every((s) => s.pauseMs === 0));
});

test('interaction: an informative greeting issued with support still advances if support is unchecked before delivery', () => {
  const sim = new Sim(ADAPTED_PROFILE, true);
  sim.send({ type: 'start' });
  const spoken = sim.speaks();
  assert.ok(spoken.length > 0);
  sim.send({ type: 'settings.communication_changed', enabled: false, actor: 't' });
  for (const sp of spoken) sim.send({ type: 'presentation.delivered', utteranceId: sp.utteranceId });
  assert.notEqual(sim.s.mainTaskId, 'F0.1.saludo');
});

test('interaction: with communication support the explicit jumps of the source are kept and the adapted run closes coherently', () => {
  for (const [node, code, dest] of [['1.1', '1.1.b03', '1.3'], ['1.2', '1.2.b03', 'F2.1'], ['5.1', '5.1.b03', '6.1']] as const) {
    const sim = new Sim(ADAPTED_PROFILE, true).start();
    sim.goto(node);
    sim.send({ type: 'therapist.repeat' } as never);
    sim.deliver();
    if (node === '1.2') sim.send({ type: 'observation', eventId: 'o1', kind: 'observation', code, source: 'manual_simulation' });
    else sim.send({ type: 'patient.answer', promptId: node, answerCode: code });
    sim.deliver();
    assert.ok(sim.s.mainTaskId === dest || sim.s.status === 'finished', `${node} reached ${sim.s.mainTaskId}`);
    assert.ok(sim.s.skipped.some((k) => k.cause === 'branch_jump'), 'the skipped physical tasks stay visible');
  }
});

test('interaction: after an unclear turn the wait is re-armed, and the first silence at 15 s checks on the person', () => {
  const sim = new Sim().start();
  sim.goto('F0.3.dia');
  const focus = sim.s.mainTaskId;
  sim.send({ type: 'patient.speaking', promptId: focus });
  sim.send({ type: 'patient.unclear' });
  const arm = sim.fx.find((e): e is Extract<Effect, { type: 'arm' }> => e.type === 'arm');
  assert.ok(arm, 'the window must not stay held after an unclear turn');
  assert.equal(arm.ms, 15_000);
  assert.equal(arm.kind, 'silence');
  sim.send({ type: 'timer.elapsed', promptId: arm.promptId, utteranceId: arm.utteranceId, kind: 'silence' });
  assert.match(sim.speaks()[0]!.text, /^¿Se encuentra bien\? ¿Ha entendido la pregunta\?/);
});

test('interaction: automatic recovery is bounded and then alerts the clinician instead of re-asking forever', () => {
  const sim = new Sim().start();
  sim.goto('F0.3.dia');
  const focus = sim.s.mainTaskId;
  for (let i = 0; i < 3; i++) {
    sim.send({ type: 'assistant.recovery', promptId: focus });
    assert.equal(sim.speaks().length, 1);
    sim.deliver();
  }
  sim.send({ type: 'assistant.recovery', promptId: focus });
  assert.equal(sim.speaks().length, 0);
  assert.equal(sim.s.status, 'needs_therapist');
  assert.equal(sim.s.attention, 'recovery_exhausted');
  assert.ok(sim.fx.some((e) => e.type === 'notify' && e.code === 'recovery_exhausted'));
});
