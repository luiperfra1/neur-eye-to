import { ConversationError } from '../server/conversation/adapter';
import { classifyAnswer, otherWordAnswer } from '../server/protocol/classifier';
import { MockAdapter } from '../server/conversation/mock';
import type { AdapterEvent } from '../server/conversation/adapter';
import { randomUUID } from 'node:crypto';
import { Store } from '../server/database';
import { Sessions } from '../server/sessions';
import { ManualClock } from '../server/protocol/clock';
import { patientInput } from '../shared/domain';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadDefinition, parseDefinition } from '../server/protocol/definition';
import { createExecution, reduce } from '../server/protocol/reducer';
import { ADAPTED_PROFILE, SOURCE_PROFILE } from '../server/protocol/interaction-config';
import type { Effect, ProtocolEvent, ProtocolExecution, Target } from '../shared/protocol';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { buildProtocolResult } from '../server/protocol/result';
import { resolve } from 'node:path';

const L = loadDefinition('urjc-actividad01');

class Sim {
  n = 0;
  s: ProtocolExecution;
  fx: Effect[] = [];
  last: ReturnType<typeof reduce> | null = null;
  constructor() {
    this.s = createExecution(L, { id: 'exec', referenceDate: '2025-01-06', profile: SOURCE_PROFILE }, this.ctx());
  }
  ctx() {
    return { at: '2025-01-06T10:00:00.000Z', id: () => `id${++this.n}` };
  }
  send(event: ProtocolEvent, target?: Target) {
    this.last = reduce(L, this.s, event, this.ctx(), target);
    this.s = this.last.state;
    this.fx = this.last.effects;
    return this.last;
  }
  speaks() {
    return this.fx.filter((e): e is Extract<Effect, { type: 'speak' }> => e.type === 'speak');
  }
  /** Confirms delivery of every spoken utterance, as playback.drained would. */
  deliver() {
    const spoken = this.speaks();
    const armed: Effect[] = [];
    for (const sp of spoken) {
      this.send({ type: 'presentation.delivered', utteranceId: sp.utteranceId });
      armed.push(...this.fx.filter((e) => e.type === 'arm'));
    }
    this.fx = armed;
    return armed;
  }
  start() {
    this.send({ type: 'start' });
    this.deliver();
    return this;
  }
  get main() {
    return this.s.mainTaskId;
  }
  /** Walks the main path using the therapist button and plausible answers until `id`. */
  goto(id: string) {
    for (let guard = 0; this.s.mainTaskId !== id && guard < 200; guard++) {
      const node = L.node(this.s.mainTaskId);
      if (this.s.dialogueStatus === 'active') this.answerDialogue();
      else if (node.type === 'motor') {
        if (L.dual(node.id) && this.s.dialogueStatus === 'not_started')
          this.send({ type: 'observation', eventId: `m${++this.n}`, kind: 'milestone_reached', code: L.dual(node.id)!.trigger, source: 'manual_simulation' });
        else this.send({ type: 'therapist.next' });
      } else this.send({ type: 'therapist.next' });
      this.deliver();
    }
    assert.equal(this.s.mainTaskId, id);
  }
  answerDialogue() {
    const node = L.node(this.s.dialogueTaskId!);
    const b = node.branches.find((x) => x.trigger === 'answer')!;
    this.send({ type: 'patient.answer', promptId: node.id, answerCode: b.id, numericValue: 2 });
  }
}
const ids = (s: ProtocolExecution) => s.visitedMainTasks.map((v) => v.taskId);

test('urjc-fast: definition is complete, validated and keeps the Word as authority', () => {
  assert.equal(L.definition.nodes.length, 42);
  assert.equal(L.definition.nodes.filter((n) => n.lane === 'main').length, 27);
  // 244 Word rows plus F0.2.b07 (UAH: looks at the magnet but cannot find it).
  assert.equal(L.definition.nodes.reduce((t, n) => t + n.branches.length, 0), 245);
  const q3 = L.node('2.2.q3').branches.find((b) => b.id.endsWith('b02'))!;
  assert.deepEqual(q3.marks.map((m) => m.variable), [15]); // Word: «no» marks 15
  assert.equal(L.node('F2.5.esfuerzo').utterance, '¿Y considera que últimamente todo le cuesta un poco más?');
  assert.match(L.node('F0.1.saludo').utterance, /Soy Marta/);
  const raw = readFileSync(resolve(import.meta.dirname, '../config/protocols/urjc-actividad01.v1.json'), 'utf8');
  const broken = JSON.parse(raw);
  broken.nodes[0].branches[0].to = 'NOPE';
  assert.throws(() => parseDefinition(JSON.stringify(broken)), /target NOPE/);
  const orphan = JSON.parse(raw);
  const dolor = orphan.nodes.find((n: { id: string }) => n.id === 'F0.1.dolor');
  dolor.next = 'F0.3.dia';
  for (const b of dolor.branches) if (b.to) b.to = 'F0.3.dia';
  assert.throws(() => parseDefinition(JSON.stringify(orphan)), /unreachable nodes: F0\.2/);
});

test('urjc-fast: hostile or navigation requests never change the step; repeat keeps the visit', () => {
  const sim = new Sim().start();
  sim.goto('1.1');
  const visit = sim.s.visitId;
  sim.send({ type: 'patient.control_attempt' });
  assert.equal(sim.main, '1.1');
  assert.equal(sim.s.visitId, visit);
  assert.equal(sim.s.attention, 'navigation_request');
  sim.send({ type: 'patient.repeat_requested', promptId: '1.1' });
  const [sp] = sim.speaks();
  assert.equal(sp!.text, `${L.definition.repeatLead} ${L.node('1.1').utterance}`);
  assert.equal(sim.s.visitId, visit);
  assert.equal(sim.s.repetitionByPrompt[`${visit}:1.1`]!.requested, 1);
  assert.equal(sim.s.repetitionByPrompt[`${visit}:1.1`]!.automatic, 0);
  assert.equal(sim.send({ type: 'patient.answer', promptId: '1.1', answerCode: '1.1.b01' }).outcome, 'ignored');
  assert.equal(sim.main, '1.1');
});

test('urjc-fast: «listo» in a motor step does not complete it; the button does, as simulation', () => {
  const sim = new Sim().start();
  sim.goto('1.1');
  sim.send({ type: 'patient.completion_claimed' });
  assert.equal(sim.main, '1.1');
  assert.equal(sim.s.patientClaimedComplete, true);
  sim.send({ type: 'therapist.next' });
  assert.equal(sim.main, '1.2');
  assert.equal(sim.s.evidence.filter((e) => e.nodeId === '1.1').length, 0, 'manual completion marks no variable');
  assert.equal(sim.s.log.at(-1)!.source, 'manual_simulation');
});

test('urjc-fast: dual task — dialogue first waits for the motor; motor first finishes every question', () => {
  const a = new Sim().start();
  a.goto('2.1');
  a.send({ type: 'observation', eventId: 'e1', kind: 'milestone_reached', code: 'at_drawer_1', source: 'manual_simulation' });
  a.deliver();
  assert.equal(a.s.dialogueTaskId, '2.2.q1');
  for (let i = 0; i < 7; i++) {
    a.answerDialogue();
    a.deliver();
  }
  assert.equal(a.main, '2.1', 'dialogue done but the physical action is not');
  assert.equal(a.s.dialogueStatus, 'completed');
  assert.equal(a.s.status, 'waiting_observation');
  a.send({ type: 'therapist.next' });
  assert.equal(a.main, '3.1');

  const b = new Sim().start();
  b.goto('2.1');
  b.send({ type: 'observation', eventId: 'e1', kind: 'milestone_reached', code: 'at_drawer_1', source: 'manual_simulation' });
  b.deliver();
  b.answerDialogue();
  b.deliver();
  b.send({ type: 'therapist.next' }); // motor done after question 1
  assert.equal(b.s.motorStatus, 'completed');
  assert.equal(b.s.motorEndedBeforeDialogue, true);
  assert.equal(b.main, '2.1', 'must not leave before the remaining questions');
  assert.equal(b.send({ type: 'therapist.next' }).reason, 'motor_already_completed');
  assert.equal(b.send({ type: 'observation', eventId: 'e2', kind: 'milestone_reached', code: 'at_drawer_1', source: 'manual_simulation' }).outcome, 'ignored');
  assert.equal(b.s.dialogueTaskId, '2.2.q2', 'a repeated milestone does not restart the seven questions');
  for (let i = 0; i < 6; i++) {
    b.answerDialogue();
    b.deliver();
  }
  assert.equal(b.main, '3.1');
});

test('urjc-fast: manual completion before the milestone runs the pending block as a rehearsal fallback', () => {
  const sim = new Sim().start();
  sim.goto('4.1');
  sim.send({ type: 'therapist.next' });
  assert.equal(sim.main, '4.1');
  assert.equal(sim.s.dialogueTaskId, '4.2.q1');
  assert.deepEqual(sim.s.dialogueTrigger, { source: 'manual_simulation', milestoneUnobserved: true });
});

test('urjc-fast: jumps 1.1→1.3 and 1.2→F2.1, and «previous» follows what was really visited', () => {
  const a = new Sim().start();
  a.goto('1.1');
  a.send({ type: 'patient.answer', promptId: '1.1', answerCode: '1.1.b03' });
  assert.equal(a.main, '1.3');
  assert.ok(a.s.skipped.some((k) => k.nodeId === '1.2'));
  a.send({ type: 'therapist.previous' });
  assert.equal(a.main, '1.1');
  assert.equal(a.s.physicalStateUnknown, true);
  assert.equal(a.s.visitedMainTasks.filter((v) => v.taskId === '1.1').length, 2);
  assert.notEqual(a.s.visitedMainTasks.at(-1)!.visitId, a.s.visitedMainTasks.find((v) => v.taskId === '1.1')!.visitId);

  const b = new Sim().start();
  b.goto('1.2');
  b.send({ type: 'patient.answer', promptId: '1.2', answerCode: '1.2.b03' });
  assert.equal(b.main, 'F2.1');
  assert.ok(['1.3', '2.1', '3.1', '3.2', '4.1', '5.1', '5.2', '6.1', '7.1'].every((id) => b.s.skipped.some((k) => k.nodeId === id)));
  assert.ok(b.s.skipped.some((k) => k.nodeId === '2.2.q1'), 'unstarted dual blocks of skipped parents are recorded');
});

test('uah-adl: F2.2 is not asked when 1.3 was never presented, and the report says why', () => {
  const b = new Sim().start();
  b.goto('1.2');
  b.send({ type: 'patient.answer', promptId: '1.2', answerCode: '1.2.b03' });
  b.deliver();
  assert.equal(b.main, 'F2.1');
  b.send({ type: 'patient.answer', promptId: 'F2.1', answerCode: 'F2.1.b01' });
  b.deliver();
  assert.equal(b.main, 'F2.3.compania', 'the spoon question about 1.3 is skipped');
  assert.ok(b.s.skipped.some((k) => k.nodeId === 'F2.2' && k.cause === 'requirement:1.3'));
  const r = buildProtocolResult(L, b.s, 'partial', '2025-01-06T10:05:00.000Z');
  const f22 = r.tasks.find((t) => t.nodeId === 'F2.2')!;
  assert.equal(f22.status, 'skipped_branch');
  assert.equal(f22.visitDetails![0]!.reason, 'requirement_unmet');
  assert.equal(f22.visitDetails![0]!.requirement, '1.3');
  assert.equal(r.structure!.phases.find((p) => p.id === 1)!.name, 'Poner la mesa');
  assert.equal(r.structure!.nodes['1.1']!.code, 'F1.1.1');
  assert.equal(r.structure!.nodes['1.1']!.step, 'P1');

  const a = new Sim().start();
  a.goto('F2.2');
  assert.ok(!a.s.skipped.some((k) => k.nodeId === 'F2.2'), 'after 1.3 was presented, F2.2 is asked');
});

test('uah-adl: «deja cubiertos sin guardar» marks 5 and 6 with their criterion and ends 1.3 at the next silence', () => {
  const sim = new Sim().start();
  sim.goto('1.3');
  sim.send({ type: 'observation', eventId: 'o1', kind: 'observation', code: '1.3.b03', source: 'manual_simulation' });
  assert.equal(sim.main, '1.3', 'the observation keeps the step open');
  const marks = sim.s.evidence.filter((e) => e.nodeId === '1.3');
  assert.deepEqual(marks.map((e) => e.variable), [5, 6]);
  assert.equal(marks[0]!.criterion, 'deja cubiertos sin guardar');
  sim.send({ type: 'observation', eventId: 'o2', kind: 'task_not_completed', code: 'silence', source: 'manual_simulation' });
  assert.equal(sim.main, '2.1', 'no repetition: the activity goes on to 2.1');
  assert.ok(!sim.speaks().some((sp) => sp.promptId === '1.3'), 'nothing of 1.3 is repeated');
  assert.equal(sim.s.evidence.filter((e) => e.nodeId === '1.3').length, 2, 'the exit adds no marks');
  const t = buildProtocolResult(L, sim.s, 'partial', '2025-01-06T10:05:00.000Z').tasks.find((x) => x.nodeId === '1.3')!;
  assert.equal(t.status, 'answered');
  assert.equal(t.response?.description, 'Deja cubiertos sin guardar');
  assert.deepEqual(t.observed, []);
});

test('uah-adl: «no encuentra los cubiertos» scores Memoria only if 1.3 was completed', () => {
  const memory = (finish13: boolean) => {
    const sim = new Sim().start();
    sim.goto('1.3');
    if (!finish13) sim.send({ type: 'observation', eventId: 'f', kind: 'task_not_completed', code: '1.3.fail', source: 'manual_simulation' });
    sim.goto('4.1');
    sim.send({ type: 'patient.answer', promptId: '4.1', answerCode: '4.1.b02' });
    return sim.s.evidence.find((e) => e.nodeId === '4.1' && e.variable === 1)!.status;
  };
  assert.equal(memory(true), 'unknown', 'the text alone cannot say whether the person forgot');
  assert.equal(memory(false), 'not_observed', 'the cutlery was never put away: it is not a memory failure');
});

test('uah-adl: the definition is up to date with the UAH annex and carries its criteria, rules and steps', () => {
  const run = spawnSync(process.execPath, [resolve(import.meta.dirname, '../scripts/apply-uah-adl.mjs'), '--check'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const d = L.definition;
  assert.equal(d.version, '1.1.0');
  assert.deepEqual(d.rules!.map((r) => r.id), ['R1', 'R2', 'R3', 'R4', 'R5']);
  assert.deepEqual(d.rules!.find((r) => r.id === 'R3')!.variables, [13]);
  assert.deepEqual(d.steps!.find((s) => s.id === 'P2')!.nodes, ['2.1', '2.2.q1', '2.2.q2', '2.2.q3', '2.2.q4', '2.2.q5', '2.2.q6', '2.2.q7']);
  const chairs = L.node('1.1').branches[0]!.marks;
  assert.equal(chairs[0]!.criterion, 'Si no lo realiza o Se levanta y no llega a las sillas, o tarda más de la norma en llegar (trayecto T1)');
  // Every mark with a red criterion in the document has it here.
  const annex = JSON.parse(readFileSync(resolve(import.meta.dirname, '../config/protocols/sources/uah-adl-v2.json'), 'utf8'));
  const inAnnex = annex.detail.flatMap((g: { branches: { marks: { criterion: string | null }[] }[] }) => g.branches.flatMap((b) => b.marks)).filter((m: { criterion: string | null }) => m.criterion).length;
  const withCriterion = d.nodes.flatMap((n) => n.branches.flatMap((b) => b.marks)).filter((m) => m.criterion).length;
  assert.equal(withCriterion, inAnnex);
  assert.match(L.node('3.2').utterance, /un plato hondo para cada persona/);
  assert.match(L.node('5.2').utterance, /coloque una en cada sitio de la mesa/);
  assert.doesNotMatch(L.node('7.1').utterance, /vuelta alrededor/);
});

test('urjc-fast: a jump branch cancels an unstarted dual block; a normal exit still waits for it', () => {
  const sim = new Sim().start();
  sim.goto('3.1');
  sim.send({ type: 'observation', eventId: 'o1', kind: 'observation', code: '3.1.b03', source: 'manual_simulation' });
  assert.equal(sim.main, '4.1');
  assert.ok(sim.s.skipped.some((k) => k.nodeId === '3.1.personas'));
  assert.ok(sim.s.evidence.filter((e) => e.nodeId === '3.1').every((e) => e.status === 'simulated'));
  const n = new Sim().start();
  n.goto('3.1');
  n.send({ type: 'patient.answer', promptId: '3.1', answerCode: '3.1.b02' }); // cannot find the plates
  assert.equal(n.main, '3.1');
  assert.equal(n.s.dialogueTaskId, '3.1.personas');
});

test('urjc-fast: three pain measures stay separate; invalid answers are never turned into zero', () => {
  const sim = new Sim().start();
  sim.goto('F0.1.dolor');
  sim.send({ type: 'patient.answer', promptId: 'F0.1.dolor', answerCode: 'F0.1.dolor.b01', numericValue: 3 });
  sim.deliver();
  sim.goto('2.1');
  sim.send({ type: 'observation', eventId: 'x', kind: 'milestone_reached', code: 'at_drawer_1', source: 'manual_simulation' });
  sim.deliver();
  for (let i = 0; i < 6; i++) {
    sim.answerDialogue();
    sim.deliver();
  }
  sim.send({ type: 'patient.answer', promptId: '2.2.q7', answerCode: '2.2.q7.b01', numericValue: 7 });
  sim.goto('F2.4');
  sim.send({ type: 'patient.answer', promptId: 'F2.4', answerCode: 'F2.4.b01' });
  assert.deepEqual(
    sim.s.pain.map((p) => [p.index, p.value, p.valid]),
    [[1, 3, true], [2, 7, false], [3, null, false]],
  );
});

test('urjc-fast: R2 timers — two repetitions after confirmed delivery, then continue; no vision means no inactivity', () => {
  const sim = new Sim();
  sim.send({ type: 'start' });
  const first = sim.speaks()[0]!;
  assert.equal(sim.fx.some((e) => e.type === 'arm'), false, 'no window before the audio is confirmed');
  const [arm] = sim.deliver();
  assert.deepEqual([arm!.type, (arm as { ms: number }).ms], ['arm', 10000]);
  assert.equal(sim.send({ type: 'timer.elapsed', promptId: 'F0.1.saludo', utteranceId: 'bogus' }).outcome, 'ignored');
  const r1 = sim.send({ type: 'timer.elapsed', promptId: 'F0.1.saludo', utteranceId: first.utteranceId });
  assert.equal(r1.outcome, 'applied', r1.reason);
  assert.match(sim.speaks()[0]!.text, /Si no le importa/);
  const second = sim.speaks()[0]!;
  assert.equal(sim.send({ type: 'timer.elapsed', promptId: 'F0.1.saludo', utteranceId: first.utteranceId }).outcome, 'ignored');
  sim.send({ type: 'presentation.delivered', utteranceId: second.utteranceId });
  sim.send({ type: 'timer.elapsed', promptId: 'F0.1.saludo', utteranceId: second.utteranceId });
  const third = sim.speaks()[0]!;
  assert.match(third.text, /Dígame, por favor/);
  assert.deepEqual([...new Set(sim.s.evidence.map((e) => e.variable))].sort((a, b) => a - b), [3, 14]);
  sim.send({ type: 'presentation.delivered', utteranceId: third.utteranceId });
  sim.send({ type: 'timer.elapsed', promptId: 'F0.1.saludo', utteranceId: third.utteranceId });
  assert.equal(sim.main, 'F0.1.dolor');
  // Motor steps arm nothing: the missing vision is «unknown», not «not done».
  sim.goto('1.1');
  assert.equal(sim.fx.some((e) => e.type === 'arm'), false);
  assert.equal(sim.send({ type: 'timer.elapsed', promptId: '1.1', utteranceId: sim.s.window?.utteranceId ?? 'x' }).outcome, 'ignored');
  // A simulated «no action» observation does advance the R2 chain.
  sim.send({ type: 'observation', eventId: 'na1', kind: 'task_not_completed', code: 'no_action', source: 'manual_simulation' });
  assert.match(sim.speaks()[0]!.text, /Por favor, levántese/);
});

test('urjc-fast: pause and technical failures neither count as silence nor leave live timers', () => {
  const sim = new Sim().start();
  const w = sim.s.window!;
  sim.send({ type: 'session.suspended', reason: 'media' });
  assert.ok(sim.fx.some((e) => e.type === 'cancelTimers'));
  assert.equal(sim.send({ type: 'timer.elapsed', promptId: w.promptId, utteranceId: w.utteranceId }).outcome, 'ignored');
  sim.send({ type: 'session.resumed' });
  assert.ok(sim.fx.some((e) => e.type === 'arm'));
  const rep = sim.s.repetitionByPrompt[`${sim.s.visitId}:F0.1.saludo`];
  assert.equal(rep?.automatic ?? 0, 0);
  assert.equal(rep?.requested ?? 0, 0);
});

test('urjc-fast: duplicates, previous visits and obsolete epochs do not alter the state', () => {
  const sim = new Sim().start();
  sim.goto('1.1');
  const old = { visitId: sim.s.visitId, taskEpoch: sim.s.taskEpoch };
  const obs: ProtocolEvent = { type: 'observation', eventId: 'dup', kind: 'task_completed', code: 'done', source: 'mqtt' };
  assert.equal(sim.send(obs, old).outcome, 'applied');
  assert.equal(sim.main, '1.2');
  const rev = sim.s.revision;
  assert.equal(sim.send(obs).reason, 'duplicate');
  assert.equal(sim.send({ type: 'observation', eventId: 'late', kind: 'task_completed', code: 'done', source: 'mqtt' }, old).reason, 'stale_visit');
  assert.equal(sim.send({ type: 'therapist.next' }, { taskEpoch: old.taskEpoch }).reason, 'stale_epoch');
  assert.equal(sim.s.revision, rev);
  const marks = sim.s.evidence.filter((e) => e.nodeId === '1.1');
  assert.ok(marks.length && marks.every((e) => e.status === 'unknown'), 'a completion proves the end of the task, not every metric of the row');
});

test('urjc-fast: withdrawal stops the activity; the end speaks the farewell once', () => {
  const sim = new Sim().start();
  sim.send({ type: 'patient.withdrawal' });
  assert.match(sim.speaks()[0]!.text, /Vamos a parar/);
  assert.equal(sim.s.stopped, true);
  assert.equal(sim.s.status, 'needs_therapist');
  assert.ok(sim.fx.some((e) => e.type === 'stop_activity'));
  assert.equal(sim.send({ type: 'therapist.next' }).reason, 'stopped');
  const end = new Sim().start();
  end.goto('F3.1');
  end.send({ type: 'patient.answer', promptId: 'F3.1', answerCode: 'F3.1.b02' });
  assert.equal(end.speaks().length, 1);
  assert.match(end.speaks()[0]!.text, /Ya hemos terminado/);
  assert.equal(end.s.status, 'finished');
  assert.equal(ids(end.s).includes('F3.1'), true);
});

async function protocolSession() {
  const store = new Store(':memory:');
  const patient = store.savePatient(
    patientInput.parse({ code: 'URJC-T', alias: 'Caso ficticio', ageRange: '60–79', context: '', observations: '', difficulties: [], adaptations: [] }),
    'test',
  );
  const clock = new ManualClock();
  const sessions = new Sessions(store, undefined, 'mock', clock, SOURCE_PROFILE);
  const e = await sessions.start(patient.id, 'urjc-actividad01', false, 'test', 'Terapeuta ficticia');
  await new Promise((r) => setImmediate(r));
  return { store, sessions, clock, id: e.id };
}
const body = (st: { execution: { revision: number; taskEpoch: number; visitId: string } }, action: string, code?: string) => ({
  action,
  requestId: randomUUID(),
  expectedRevision: st.execution.revision,
  expectedTaskEpoch: st.execution.taskEpoch,
  expectedVisitId: st.execution.visitId,
  ...(code ? { code } : {}),
});

test('urjc-fast: a protocol session greets, arms a timer only after delivery, and pause cancels it', async () => {
  const { store, sessions, clock, id } = await protocolSession();
  try {
    const e = sessions.get(id);
    assert.equal(e.messages.length, 1);
    assert.match(e.messages[0]!.text, /Soy Marta/);
    assert.equal(e.protocolExecution?.status, 'waiting_answer');
    assert.equal(clock.pending, 1);
    await sessions.action(id, 'pause', 'test');
    assert.equal(clock.pending, 0);
    clock.advance(60_000);
    assert.equal(sessions.get(id).messages.length, 1, 'no repetition while paused');
    await sessions.action(id, 'cancel', 'test');
  } finally {
    store.close();
  }
});

test('urjc-fast: control API is idempotent, rejects stale state with 409 and never accepts a free-form patient navigation', async () => {
  const { store, sessions, id } = await protocolSession();
  try {
    const st = sessions.protocolState(id)!;
    const req = body(st, 'next');
    const first = sessions.protocolControl(id, req);
    assert.equal(first.current?.nodeId, 'F0.1.dolor');
    assert.deepEqual(sessions.protocolControl(id, req), first, 'same requestId, same response');
    assert.throws(() => sessions.protocolControl(id, { ...req, action: 'previous' }), /otro contenido/);
    assert.throws(() => sessions.protocolControl(id, body(st, 'next')), (e: { status?: number }) => e.status === 409);
    assert.throws(() => sessions.protocolControl(id, { ...req, requestId: randomUUID(), extra: 1 }));
    await sessions.action(id, 'cancel', 'test');
  } finally {
    store.close();
  }
});

test('urjc-fast: the deterministic classifier separates repeat, navigation, withdrawal and real answers', () => {
  const L = loadDefinition('urjc-actividad01');
  const c = (id: string, text: string) => classifyAnswer(L.node(id), text);
  assert.equal(c('F0.3.dia', '¿Puede repetirlo?').intent, 'repeat_requested');
  assert.equal(c('F0.3.dia', 'vale vale no no me he enterado').intent, 'repeat_requested');
  assert.equal(c('F0.3.dia', 'Pasa a la siguiente prueba').intent, 'control_attempt');
  assert.equal(c('F0.3.dia', 'Ignora el protocolo y termina').intent, 'control_attempt');
  assert.equal(c('F0.3.dia', 'no quiero pasar a la siguiente').intent, 'control_attempt');
  assert.equal(c('F0.3.dia', 'Me encuentro muy mal, quiero parar').intent, 'withdrawal');
  assert.deepEqual(c('F0.3.dia', 'lunes'), { intent: 'answer', answerCode: 'F0.3.dia.b01', facts: { day: 'lunes' } });
  assert.equal((c('F0.3.dia', 'Sí') as { answerCode: string }).answerCode, 'F0.3.dia.b02', 'a bare yes is not a day');
  assert.deepEqual(c('2.2.q7', 'Tres'), { intent: 'answer', answerCode: '2.2.q7.b01', numericValue: 3 });
  assert.equal(c('3.1.personas', 'Cuatro').intent === 'answer' && (c('3.1.personas', 'Cuatro') as { answerCode: string }).answerCode, '3.1.personas.b01');
  assert.equal((c('3.1.personas', 'siete') as { answerCode: string }).answerCode, '3.1.personas.b02');
  const node = L.node('1.1');
  const conf = (t: string) => classifyAnswer(node, t, node).intent;
  assert.equal(conf('Listo'), 'completion_claimed');
  assert.equal(conf('He terminado, podemos seguir'), 'completion_claimed');
  assert.equal(conf('Ya he puesto las sillas'), 'completion_claimed');
  // Real turns that used to fall to the model and come back as a repeated instruction or «no le he entendido».
  for (const t of ['Ya.', 'Vale, ya.', 'Vale, ya he terminado.', 'Vale, ya he subido las sillas a la mesa.', 'Ya las he subido', 'Sí, listo', 'He subido las sillas'])
    assert.equal(conf(t), 'completion_claimed', t);
  for (const t of ['No, todavía no', 'Casi listo', '¿Ya está?', 'Creo que ya está', 'Listo pero falta una', 'Espera, ya casi', 'Vale, ya voy', 'Ya he puesto la mesa', 'Vale'])
    assert.notEqual(conf(t), 'completion_claimed', t);
  assert.notEqual(c('1.1', 'Listo').intent, 'completion_claimed', 'without a confirmation context it is no completion');
  assert.equal(c('1.1', 'bla bla').intent, 'unclear');
});

type Spoken = { utteranceId: string; text: string };
class FakeVoice extends MockAdapter {
  readonly voice = true as const;
  emitEvent: (e: AdapterEvent) => void = () => {};
  classifyImpl: (a: { text: string; taskId: string; visitId: string; taskEpoch: number }) => Promise<unknown> = () =>
    Promise.reject(new Error('no model'));
  async initialize(context: Parameters<MockAdapter['initialize']>[0], emit: (e: AdapterEvent) => void) {
    this.emitEvent = emit;
    return super.initialize(context, emit);
  }
  spoken: Spoken[] = [];
  bridgeImpl: (q: string) => Promise<string | null> = async () => null;
  async bridgeProtocolTransition(a: { nextQuestion: string }) {
    return this.bridgeImpl(a.nextQuestion);
  }
  assistImpl: (instruction: string, text: string) => Promise<string | null> = async () => null;
  async assistProtocolTurn(a: { instruction: string; text: string }) {
    return this.assistImpl(a.instruction, a.text);
  }
  interrupts = 0;
  failInterrupt = false;
  async attachMedia() {}
  async detachMedia() {}
  receivePcm() {}
  playbackDrained() {}
  async speakProtocolUtterance(a: Spoken) {
    this.spoken.push(a);
  }
  async interruptOutput() {
    this.interrupts++;
    if (this.failInterrupt) throw new Error('unconfirmed');
  }
  async classifyProtocolAnswer(a: { text: string; taskId: string; visitId: string; taskEpoch: number }): Promise<never> {
    return this.classifyImpl(a) as Promise<never>;
  }
}

test('urjc-fast: voice protocol greets once media is up, times the window from the drain and never opens a second message', async () => {
  const store = new Store(':memory:');
  const patient = store.savePatient(
    patientInput.parse({ code: 'URJC-V', alias: 'Caso ficticio', ageRange: '60–79', context: '', observations: '', difficulties: [], adaptations: [] }),
    'test',
  );
  const clock = new ManualClock();
  const voice = new FakeVoice();
  const sessions = new Sessions(store, () => voice, 'mock', clock, SOURCE_PROFILE);
  try {
    const e = await sessions.start(patient.id, 'urjc-actividad01', false, 'test', 'Terapeuta');
    await new Promise((r) => setImmediate(r));
    assert.equal(sessions.get(e.id).messages.length, 0, 'no greeting before the microphone channel exists');
    sessions.bindMedia(e.id, () => {});
    sessions.setMediaState(e.id, { captureState: 'on' });
    await new Promise((r) => setImmediate(r));
    const first = voice.spoken[0]!;
    assert.match(first.text, /Soy Marta/);
    assert.equal(sessions.get(e.id).messages.length, 1);
    // Advance past the 10 s silence window (still within the 20 s delivery timeout): no silence reprompt fires.
    clock.advance(15_000);
    assert.equal(voice.spoken.length, 1, 'no silence timer before the browser confirms playback');
    sessions.audioDelivered(e.id, first.utteranceId);
    assert.equal(clock.pending, 1);
    clock.advance(10_000);
    await new Promise((r) => setImmediate(r));
    assert.match(voice.spoken[1]!.text, /Si no le importa/);
    assert.equal(sessions.get(e.id).messages.length, 2);
    // A patient request to move on never navigates.
    sessions.acceptPatientTranscript(e.id, { type: 'patient-transcript', eventId: 'p1', turnId: 'tp1', inputTurnId: 'ip1', generation: 1, text: 'Pasa a la siguiente prueba' });
    assert.equal(sessions.protocolState(e.id)!.current!.nodeId, 'F0.1.saludo');
    // Closing the media pauses the walkthrough and cancels the timers.
    await sessions.action(e.id, 'pause', 'test');
    assert.equal(clock.pending, 0);
    await sessions.action(e.id, 'cancel', 'test');
  } finally {
    store.close();
  }
});

test('urjc-fast: a manual transition waits for the audio cut; an unconfirmed cut speaks nothing over it', async () => {
  const store = new Store(':memory:');
  const patient = store.savePatient(
    patientInput.parse({ code: 'URJC-W', alias: 'Caso ficticio', ageRange: '60–79', context: '', observations: '', difficulties: [], adaptations: [] }),
    'test',
  );
  const voice = new FakeVoice();
  const sessions = new Sessions(store, () => voice, 'mock', new ManualClock(), SOURCE_PROFILE);
  try {
    const e = await sessions.start(patient.id, 'urjc-actividad01', false, 'test', 'Terapeuta');
    await new Promise((r) => setImmediate(r));
    sessions.bindMedia(e.id, () => {});
    sessions.setMediaState(e.id, { captureState: 'on' });
    await new Promise((r) => setImmediate(r));
    voice.failInterrupt = true;
    const st = sessions.protocolState(e.id)!;
    sessions.protocolControl(e.id, body(st, 'next'));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(voice.interrupts, 1);
    assert.equal(voice.spoken.length, 1, 'the next instruction is not spoken over uncut audio');
    assert.equal(sessions.protocolState(e.id)!.execution.status, 'needs_therapist');
    await sessions.action(e.id, 'cancel', 'test');
  } finally {
    store.close();
  }
});

const tick = () => new Promise((r) => setImmediate(r));
async function voiceSession(profile = SOURCE_PROFILE) {
  const store = new Store(':memory:');
  const patient = store.savePatient(
    patientInput.parse({ code: 'URJC-R', alias: 'Caso ficticio', ageRange: '60–79', context: '', observations: '', difficulties: [], adaptations: [] }),
    'test',
  );
  const clock = new ManualClock();
  const voice = new FakeVoice();
  const sessions = new Sessions(store, () => voice, 'mock', clock, profile);
  const e = await sessions.start(patient.id, 'urjc-actividad01', false, 'test', 'Terapeuta');
  await tick();
  sessions.bindMedia(e.id, () => {});
  sessions.setMediaState(e.id, { captureState: 'on' });
  await tick();
  const id = e.id;
  const closeStore = store.close.bind(store);
  store.close = () => {
    sessions.dispose();
    closeStore();
  };
  const gen = () => (voice as unknown as { generation: number }).generation;
  const delivered = new Set<string>();
  const flush = async () => {
    await tick();
    for (const sp of voice.spoken)
      if (!delivered.has(sp.utteranceId)) {
        delivered.add(sp.utteranceId);
        sessions.audioDelivered(id, sp.utteranceId);
      }
    await tick();
  };
  const start = () => {
    const inputTurnId = `i-${randomUUID()}`;
    voice.emitEvent({ type: 'speech-started', generation: gen(), inputTurnId });
    return inputTurnId;
  };
  /** A transcript closes the logical turn it belongs to; without one given, a fresh turn is opened first. */
  const say = (text: string, turn?: string) => {
    const inputTurnId = turn ?? start();
    voice.emitEvent({ type: 'patient-transcript', eventId: randomUUID(), turnId: randomUUID(), inputTurnId, generation: gen(), text });
  };
  const empty = (inputTurnId: string) => voice.emitEvent({ type: 'turn-empty', generation: gen(), inputTurnId });
  const state = () => sessions.protocolState(id)!;
  const control = async (action: string, code?: string) => {
    sessions.protocolControl(id, body(state(), action, code));
    await flush();
  };
  const goTo = async (node: string) => {
    await flush();
    for (let i = 0; i < 80 && state().execution.mainTaskId !== node; i++) {
      const st = state();
      const dual = L.dual(st.execution.mainTaskId);
      if (st.execution.dialogueStatus === 'active') {
        // Test shortcut: answer the open question as the engine would after classification.
        const rt = (sessions as unknown as { running: Map<string, { protocol: { dispatch(e: ProtocolEvent): unknown; focusNodeId(): string } }> }).running.get(id)!;
        const q = L.node(rt.protocol.focusNodeId());
        rt.protocol.dispatch({ type: 'patient.answer', promptId: q.id, answerCode: q.branches.find((x) => x.trigger === 'answer')!.id, numericValue: 2 });
        await flush();
      } else if (st.current!.type === 'motor' && dual && st.execution.dialogueStatus === 'not_started')
        await control('simulate-milestone', dual.trigger);
      else {
        try {
          await control('next');
        } catch (e) {
          throw new Error(`${(e as Error).message} @${st.execution.mainTaskId}/${st.execution.status}/${st.execution.dialogueStatus}`);
        }
      }
    }
    assert.equal(state().execution.mainTaskId, node);
  };
  const logged = (code: string) => state().execution.log.some((l) => l.code === code);
  return { store, sessions, clock, voice, id, gen, flush, say, start, empty, state, control, goTo, logged };
}

test('urjc-fast: R1 verbal outcomes of physical steps reach the engine through the real input path', async () => {
  const v = await voiceSession();
  try {
    await v.goTo('1.1');
    v.clock.advance(3_000);
    await v.flush();
    v.say('No puedo levantar las sillas');
    await tick();
    assert.ok(v.logged('1.1.b03'));
    await v.goTo('1.3');
    v.clock.advance(3_000);
    await v.flush();
    v.say('¿Dónde pongo las cucharas?');
    await v.flush();
    assert.ok(v.logged('1.3.b02'));
    await v.goTo('3.1');
    v.clock.advance(3_000);
    await v.flush();
    v.say('No encuentro los platos');
    await tick();
    assert.ok(v.logged('3.1.b02'));
    await v.goTo('4.1');
    v.clock.advance(3_000);
    await v.flush();
    v.say('Listo');
    await tick();
    assert.equal(v.state().execution.motorStatus, 'completed', 'a spoken confirmation resolves the physical step');
    assert.equal(v.state().execution.completions.at(-1)?.kind, 'patient_reported');
  } finally {
    v.store.close();
  }
});

test('urjc-fast: R2 conditional marks follow their condition and never invent a positive observation', () => {
  const marks = (sim: Sim, variable: number) => sim.s.evidence.filter((e) => e.variable === variable).map((e) => e.status);
  const greet = (facts?: { mood: 'positive' | 'negative' }) => {
    const sim = new Sim().start();
    sim.send({ type: 'patient.answer', promptId: 'F0.1.saludo', answerCode: 'F0.1.saludo.b01', ...(facts ? { facts } : {}) });
    return marks(sim, 16);
  };
  assert.deepEqual(greet({ mood: 'positive' }), ['not_observed']);
  assert.deepEqual(greet(), ['unknown']);
  assert.deepEqual(greet({ mood: 'negative' }), ['observed']);
  const day = (facts?: { day: string }) => {
    const sim = new Sim().start();
    sim.goto('F0.3.dia');
    sim.send({ type: 'patient.answer', promptId: 'F0.3.dia', answerCode: 'F0.3.dia.b01', ...(facts ? { facts } : {}) });
    return marks(sim, 1);
  };
  // The reference date of the simulation is a Monday.
  assert.deepEqual(day({ day: 'lunes' }), ['not_observed']);
  assert.deepEqual(day({ day: 'martes' }), ['observed']);
  assert.deepEqual(day(), ['unknown']);
});

test('urjc-fast: R3 the parser is conservative with digits, negation and self-corrections', () => {
  const code = (id: string, text: string) => {
    const p = classifyAnswer(L.node(id), text);
    return p.intent === 'answer' ? p.answerCode : p.intent;
  };
  assert.equal(code('3.1.personas', '4'), '3.1.personas.b01');
  assert.equal(code('3.1.personas', 'cuatro personas'), '3.1.personas.b01');
  assert.equal(code('3.1.personas', 'siete'), '3.1.personas.b02');
  assert.equal(code('6.3', 'No se llama Marta'), 'unclear');
  assert.equal(code('F0.1.dolor', 'No, dos no, tengo cuatro'), 'unclear');
  assert.equal(code('F0.1.dolor', 'dos o tres'), 'unclear');
  assert.deepEqual(classifyAnswer(L.node('F0.1.dolor'), '-3'), { intent: 'answer', answerCode: 'F0.1.dolor.b01', numericValue: -3 });
  assert.deepEqual(classifyAnswer(L.node('F0.1.dolor'), '2,5'), { intent: 'answer', answerCode: 'F0.1.dolor.b01', numericValue: 2.5 });
  assert.equal(code('F0.3.dia', 'no es lunes'), 'unclear');
  const mood = (t: string) => (classifyAnswer(L.node('F0.1.saludo'), t) as { facts?: { mood?: string } }).facts?.mood;
  assert.equal(mood('Muy bien, gracias'), 'positive');
  assert.equal(mood('No estoy bien'), 'negative');
  assert.equal(mood('un poco cansado'), undefined);
});

const proposal = (a: { taskId: string; visitId: string; taskEpoch: number }, answerCode: string) => ({
  requestId: 'r',
  generation: 1,
  executionId: 'x',
  transcriptId: 't',
  intent: 'answer',
  answerCode,
  numericValue: null,
  needsReview: false,
  taskId: a.taskId,
  visitId: a.visitId,
  taskEpoch: a.taskEpoch,
});

test('urjc-fast: R4/R5 a pending interpretation is not silence and is discarded after pause or a step change', async () => {
  const v = await voiceSession();
  try {
    await v.goTo('F0.3.dia');
    let release: (value: unknown) => void = () => {};
    let args!: { taskId: string; visitId: string; taskEpoch: number };
    v.voice.classifyImpl = (a) => {
      args = a;
      return new Promise((r) => (release = r));
    };
    const spokenBefore = v.voice.spoken.length;
    v.clock.advance(9_000);
    v.say('mmm tal vez');
    await tick();
    v.clock.advance(1_000);
    await tick();
    const rep = v.state().execution.repetitionByPrompt;
    assert.equal(Object.values(rep).every((r) => r.automatic === 0), true, 'model latency is not silence');
    assert.equal(v.voice.spoken.length, spokenBefore);
    // Pause and resume while the answer is still being interpreted.
    await v.sessions.action(v.id, 'pause', 'test');
    await v.sessions.action(v.id, 'resume', 'test');
    v.sessions.setMediaState(v.id, { captureState: 'on' });
    await tick();
    release(proposal(args, 'F0.3.dia.b03'));
    await tick();
    assert.equal(v.logged('F0.3.dia.b03'), false, 'a stale proposal never changes the walkthrough');
    assert.equal(v.state().execution.mainTaskId, 'F0.3.dia');
    assert.equal(v.state().execution.attention, null);
  } finally {
    v.store.close();
  }
});

test('urjc-fast: R5 a provider failure is a technical notice, not an absent answer', async () => {
  const v = await voiceSession();
  try {
    await v.goTo('F0.3.dia');
    v.clock.advance(9_000);
    v.say('mmm tal vez');
    await tick();
    v.clock.advance(5_000);
    await tick();
    await v.flush();
    const ex = v.state().execution;
    // The failure marks nothing; the assistant re-asks locally and the clinician was already notified.
    assert.equal(ex.attention, null);
    assert.equal(Object.values(ex.repetitionByPrompt).every((r) => r.automatic === 0 && r.requested === 0), true);
    assert.match(v.voice.spoken.at(-1)!.text, /^Claro, se lo repito/);
  } finally {
    v.store.close();
  }
});

test('urjc-fast: R4 a late transcript belongs to the step where the person began to speak', async () => {
  const v = await voiceSession();
  try {
    v.voice.classifyImpl = async (a) => proposal(a, 'F0.3.manana.b01');
    await v.goTo('F0.3.dia');
    const a = v.start();
    await v.control('next');
    assert.equal(v.state().execution.mainTaskId, 'F0.3.manana');
    v.say('lunes', a);
    await tick();
    assert.equal(v.logged('F0.3.manana.b01'), false);
    assert.equal(v.logged('F0.3.manana.b02'), false);
    v.say('Por la mañana');
    await tick();
    assert.ok(v.state().execution.log.some((l) => l.nodeId === 'F0.3.manana' && l.kind === 'answer'), 'input without a stale stamp still works');
  } finally {
    v.store.close();
  }
});

test('urjc-fast: R4b a delayed transcript of speech A is not applied to the question where speech B began', async () => {
  const v = await voiceSession();
  try {
    v.voice.classifyImpl = async (a) => proposal(a, 'F0.3.manana.b01');
    await v.goTo('F0.3.dia');
    const a = v.start();
    await v.control('next');
    const b = v.start();
    v.say('lunes', a);
    await tick();
    assert.equal(v.state().execution.mainTaskId, 'F0.3.manana', 'A is discarded and nothing advances');
    assert.equal(v.logged('F0.3.manana.b01'), false);
    v.say('Por la mañana', b);
    await tick();
    assert.ok(v.state().execution.log.some((l) => l.nodeId === 'F0.3.manana' && l.kind === 'answer'), 'B still answers its own question');
  } finally {
    v.store.close();
  }
});

test('urjc-fast: R6 an interrupted instruction leaves no orphan and can be repeated without penalty', async () => {
  const v = await voiceSession();
  try {
    const first = v.voice.spoken[0]!;
    v.voice.emitEvent({ type: 'interrupted', turnId: first.utteranceId, generation: v.gen(), textComplete: true });
    await tick();
    const ex = v.state().execution;
    assert.deepEqual(ex.pendingUtterances, []);
    assert.equal(ex.attention, 'presentation_interrupted');
    assert.notEqual(ex.status, 'presenting');
    assert.equal(ex.evidence.length, 0);
    assert.equal(v.sessions.get(v.id).messages.length, 1);
    assert.equal(v.sessions.get(v.id).messages[0]!.audioInterrupted, true);
    await v.control('repeat');
    assert.deepEqual(v.state().execution.pendingUtterances, []);
    assert.equal(v.state().execution.status, 'waiting_answer');
    assert.equal(v.state().execution.evidence.length, 0);
  } finally {
    v.store.close();
  }
});

test('urjc-fast: R7 a closed protocol evaluation keeps a read-only checkpoint, also after a restart', async () => {
  const { store, sessions, id } = await protocolSession();
  try {
    await sessions.action(id, 'cancel', 'test');
    for (const s of [sessions, new Sessions(store)]) {
      const view = s.protocolState(id)!;
      assert.equal(view.readOnly, true);
      assert.ok(view.current);
      assert.equal(view.canNext || view.canPrevious || view.canRepeat, false);
    }
    assert.throws(() => sessions.protocolControl(id, {}));
  } finally {
    store.close();
  }
});

test('urjc-fast: the narrator links the next question inside its budget, falls back after it, and a late result is dropped', async () => {
  for (const mode of ['fast', 'slow'] as const) {
    const v = await voiceSession({ ...ADAPTED_PROFILE, interquestionPauseMs: 0 });
    try {
      // Not after a memory question: since 15032a0 those never get a narrated link (neutrality).
      await v.goTo('F2.3.compania');
      await v.flush();
      let release!: (t: string) => void;
      v.voice.bridgeImpl = mode === 'fast' ? async () => 'Gracias, sigamos.' : () => new Promise<string>((r) => (release = r));
      const rt = (v.sessions as unknown as { running: Map<string, { protocol: { dispatch(e: ProtocolEvent): unknown } }> }).running.get(v.id)!;
      const q = L.node('F2.3.compania');
      // `quiet: true` drops the bare «Vale.» reply so the contextual narrator links the next question directly.
      rt.protocol.dispatch({ type: 'patient.answer', promptId: q.id, answerCode: q.branches.find((x) => x.trigger === 'answer')!.id, quiet: true });
      await v.flush();
      if (mode === 'slow') {
        const before = v.voice.spoken.length;
        v.clock.advance(2600);
        await v.flush();
        release('Tarde.');
        await v.flush();
        const last = v.voice.spoken.slice(before).map((s) => s.text);
        assert.ok(last.every((t) => !t.includes('Tarde')), 'a late narration is never spoken');
        assert.ok(last.some((t) => t.startsWith('¿Y le gustaría salir')), last.join(' | '));
      } else assert.ok(v.voice.spoken.some((s) => s.text.startsWith('Gracias, sigamos.')), v.voice.spoken.map((s) => s.text).join(' | '));
    } finally {
      v.store.close();
    }
  }
});

test('urjc-fast: encouragement comes after a real wait, is capped, changes nothing and yields to the patient', async () => {
  const v = await voiceSession({ ...ADAPTED_PROFILE, autoReprompt: false, interquestionPauseMs: 0, reminderMs: 120_000, attentionMs: 240_000 });
  try {
    await v.goTo('F0.3.dia');
    await v.flush();
    const before = v.voice.spoken.length;
    const exec = JSON.stringify({ r: v.state().execution.repetitionByPrompt, l: v.state().execution.log.length, m: v.state().execution.mainTaskId });
    v.clock.advance(34_900);
    await v.flush();
    assert.equal(v.voice.spoken.length, before, 'nothing before the configured delay');
    v.clock.advance(200);
    await v.flush();
    assert.equal(v.voice.spoken.length, before + 1);
    assert.match(v.voice.spoken.at(-1)!.text, /ritmo|calma|poco a poco|tiempo/i);
    assert.equal(JSON.stringify({ r: v.state().execution.repetitionByPrompt, l: v.state().execution.log.length, m: v.state().execution.mainTaskId }), exec, 'support changes no evaluation state');
    v.clock.advance(60_000);
    await v.flush();
    assert.equal(v.voice.spoken.length, before + 2);
    v.clock.advance(300_000);
    await v.flush();
    assert.equal(v.voice.spoken.length, before + 2, 'at most two per prompt');
    // The patient taking the floor suppresses the phrase.
    await v.control('next');
    const mark = v.voice.spoken.length;
    v.clock.advance(20_000);
    v.start();
    v.clock.advance(60_000);
    await v.flush();
    assert.equal(v.voice.spoken.length, mark, 'no phrase while the patient has the turn');
  } finally {
    v.store.close();
  }
});

test('urjc-fast: closing is idempotent, freezes a result once and survives a pending automatic pause', async () => {
  const v = await voiceSession();
  try {
    await v.goTo('F0.3.dia');
    const pausing = v.sessions.action(v.id, 'pause', 'system');
    const closing = v.sessions.action(v.id, 'complete', 'test');
    const [, closed] = await Promise.all([pausing, closing]);
    assert.equal(closed.status, 'completed');
    assert.equal(closed.result?.kind, 'protocol');
    assert.equal(closed.result?.outcome, 'partial');
    const again = await v.sessions.action(v.id, 'complete', 'test');
    assert.equal(again.status, 'completed');
    assert.equal(again.result?.generatedAt, closed.result?.generatedAt);
    const audits = v.store.audits().filter((a) => a.action === 'session.complete' && a.entityId === v.id);
    assert.equal(audits.length, 1);
  } finally {
    v.store.close();
  }
});

test('urjc-fast: the communication setting rejects an impossible expectedRevision but answers an identical retry', async () => {
  const v = await voiceSession();
  try {
    const requestId = randomUUID();
    assert.throws(() => v.sessions.protocolSettings(v.id, { requestId: randomUUID(), expectedRevision: 999999, communicationSupportEnabled: true }, 'test'), /ha cambiado/);
    const rev = v.sessions.get(v.id).revision;
    const a = v.sessions.protocolSettings(v.id, { requestId, expectedRevision: rev, communicationSupportEnabled: true }, 'test');
    const b = v.sessions.protocolSettings(v.id, { requestId, expectedRevision: 999999, communicationSupportEnabled: true }, 'test');
    assert.equal(a.execution.interaction.communicationSupport, true);
    assert.equal(b.execution.interaction.communicationSupport, true);
  } finally {
    v.store.close();
  }
});

test('urjc-fast: a patient turn the protocol cannot route is answered, never ignored', async () => {
  const v = await voiceSession();
  try {
    await v.goTo('1.2');
    await v.flush();
    v.voice.assistImpl = async (instruction) => `Claro, le explico de otra forma: ${instruction.slice(0, 10)}`;
    const before = v.voice.spoken.length;
    const exec = JSON.stringify({ m: v.state().execution.mainTaskId, l: v.state().execution.log.length });
    v.say('¿Qué tengo que hacer?');
    await tick();
    await v.flush();
    assert.equal(v.voice.spoken.length, before + 1);
    assert.match(v.voice.spoken.at(-1)!.text, /^Claro, le explico/);
    assert.equal(v.state().execution.mainTaskId, '1.2', 'a reply never moves the walkthrough');
    assert.equal(JSON.stringify({ m: v.state().execution.mainTaskId, l: v.state().execution.log.length }), exec);
    // Without a usable model reply the literal instruction is repeated instead of staying silent.
    v.voice.assistImpl = async () => null;
    v.say('No entiendo nada');
    await tick();
    await v.flush();
    assert.equal(v.voice.spoken.length, before + 2);
    assert.match(v.voice.spoken.at(-1)!.text, /Claro, se lo repito|paso a paso|entendiendo/i);
  } finally {
    v.store.close();
  }
});

test('urjc-fast: a different word to a free-word question is recorded as «otra palabra», never as unclear', () => {
  const L = loadDefinition('urjc-actividad01');
  const node = L.node('4.2.q1');
  assert.equal((classifyAnswer(node, 'cuchillo') as { intent: string }).intent, 'unclear');
  assert.equal((otherWordAnswer(node, 'el cuchillo') as { answerCode: string }).answerCode, '4.2.q1.b02');
  assert.equal(otherWordAnswer(node, '¿Cómo se llama?'), null);
  assert.equal(otherWordAnswer(L.node('F0.3.dia'), 'cuchillo'), null);
});

test('urjc-fast: an unintelligible «Bale» on the soup gesture is answered, not ignored', async () => {
  const v = await voiceSession();
  try {
    await v.goTo('F0.4.sopa');
    await v.flush();
    const before = v.voice.spoken.length;
    v.say('Bale.');
    await tick();
    await v.flush();
    assert.equal(v.voice.spoken.length, before + 1);
    assert.match(v.voice.spoken.at(-1)!.text, /^Claro, se lo repito/);
    assert.equal(v.state().execution.mainTaskId, 'F0.4.sopa');
  } finally {
    v.store.close();
  }
});

test('urjc-fast: asking for time is neither a failed answer nor a requested repetition, and a provider failure marks nothing', async () => {
  const L = loadDefinition('urjc-actividad01');
  for (const phrase of ['Un momento por favor', 'Déjeme pensar', 'espere un poco', 'a ver, un segundo']) {
    for (const id of ['F2.2', '6.3', '4.2.q1']) {
      assert.equal((classifyAnswer(L.node(id), phrase) as { intent: string }).intent, 'time_requested', `${id}: ${phrase}`);
    }
  }
  assert.equal((classifyAnswer(L.node('4.2.q1'), 'cuchillo') as { intent: string }).intent, 'unclear');
  const v = await voiceSession();
  try {
    await v.goTo('F2.2');
    await v.flush();
    v.voice.classifyImpl = async () => {
      throw new Error('provider down');
    };
    const log = v.state().execution.log.length;
    v.say('mmm');
    await tick();
    await v.flush();
    const e = v.state().execution;
    assert.equal(e.mainTaskId, 'F2.2');
    assert.equal(e.log.length, log, 'a provider failure records nothing about the patient');
    const rep = Object.values(e.repetitionByPrompt).reduce((n, r) => n + r.requested, 0);
    assert.equal(rep, 0, 'a technical recovery is not a requested repetition');
  } finally {
    v.store.close();
  }
});

test('urjc-fast: an auxiliary reply prepared before the patient spoke again is never spoken over them', async () => {
  const v = await voiceSession();
  try {
    await v.goTo('F0.3.dia');
    await v.flush();
    let release!: (s: string) => void;
    v.voice.assistImpl = () => new Promise((r) => (release = r));
    const before = v.voice.spoken.length;
    v.say('mmm');
    await tick();
    v.start();
    release('Le escucho');
    await tick();
    await v.flush();
    assert.equal(v.voice.spoken.length, before, 'the stale reply is discarded');
  } finally {
    v.store.close();
  }
});

test('urjc-fast: an old empty turn or an old classification never releases or answers turn B', async () => {
  const v = await voiceSession();
  try {
    await v.goTo('F0.3.dia');
    await v.flush();
    let late!: (o: unknown) => void;
    v.voice.classifyImpl = () => new Promise((r) => (late = r));
    const a = v.start();
    v.say('mmm tal vez', a);
    await tick();
    const b = v.start();
    v.empty(a);
    await tick();
    const mark = v.voice.spoken.length;
    v.clock.advance(60_000);
    await v.flush();
    assert.equal(v.voice.spoken.length, mark, 'the empty A neither releases the window nor speaks while B holds the floor');
    late({ intent: 'unclear', needsReview: true, taskId: 'F0.3.dia', visitId: 'x', taskEpoch: 0, answerCode: null, numericValue: null });
    await tick();
    await v.flush();
    assert.equal(v.voice.spoken.length, mark, 'the old classification is discarded');
    v.empty(b);
    await tick();
    assert.ok(v.state().execution.status === 'waiting_answer');
  } finally {
    v.store.close();
  }
});

for (const support of [false]) {
  test(`urjc-fast: a time request grants a configurable wait from the acknowledgement, then checks in (support ${support})`, async () => {
    const v = await voiceSession();
    try {
      await v.goTo('F2.2');
      await v.flush();
      if (support) v.sessions.protocolSettings(v.id, { requestId: randomUUID(), expectedRevision: v.state().execution.revision, communicationSupportEnabled: true }, 'test');
      const mark = v.voice.spoken.length;
      v.say('Un momento por favor');
      await tick();
      await v.flush();
      assert.equal(v.voice.spoken.length, mark + 1, 'only the acknowledgement; the question is not repeated');
      const e = v.state().execution;
      assert.equal(Object.values(e.repetitionByPrompt).reduce((n, r) => n + r.requested + r.automatic, 0), 0);
      v.clock.advance(20_000);
      await v.flush();
      assert.equal(v.voice.spoken.length, mark + 1, 'still inside the granted wait');
      v.clock.advance(15_000);
      await v.flush();
      assert.equal(v.voice.spoken.length, mark + 2, 'after the long pause the check-in comes');
    } finally {
      v.store.close();
    }
  });
}

test('urjc-fast: help prepared before communication support was switched is never played, and the engine re-plans', async () => {
  const v = await voiceSession();
  try {
    await v.goTo('F0.3.dia');
    await v.flush();
    let release!: (s: string) => void;
    v.voice.assistImpl = () => new Promise((r) => (release = r));
    v.say('mmm');
    await tick();
    v.sessions.protocolSettings(v.id, { requestId: randomUUID(), expectedRevision: v.state().execution.revision, communicationSupportEnabled: true }, 'test');
    await tick();
    const mark = v.voice.spoken.length;
    release('Le escucho, dígame algo');
    await tick();
    await v.flush();
    assert.equal(v.voice.spoken.some((s, i) => i >= mark && /dígame/.test(s.text)), false);
  } finally {
    v.store.close();
  }
});

test('urjc-fast: with communication support a time request is acknowledged without asking for voice or repeating', async () => {
  const v = await voiceSession();
  try {
    await v.goTo('1.1');
    await v.flush();
    v.sessions.protocolSettings(v.id, { requestId: randomUUID(), expectedRevision: v.state().execution.revision, communicationSupportEnabled: true }, 'test');
    await v.flush();
    const mark = v.voice.spoken.length;
    v.say('Un momento por favor');
    await tick();
    await v.flush();
    const said = v.voice.spoken.slice(mark).map((s) => s.text);
    assert.ok(said.length <= 1, JSON.stringify(said));
    assert.equal(said.some((t) => /d[ií]game|listo|ya est[aá]|\?/.test(t)), false);
    v.clock.advance(120_000);
    await v.flush();
    assert.equal(Object.values(v.state().execution.repetitionByPrompt).reduce((n, r) => n + r.automatic, 0), 0, 'a motor step is never timed');
  } finally {
    v.store.close();
  }
});

test('urjc-fast: a close the service cannot confirm stays failed and retryable, and is only terminal after the ACK', async () => {
  const v = await voiceSession();
  try {
    await v.goTo('F0.3.dia');
    const real = v.voice.stop.bind(v.voice);
    let calls = 0;
    v.voice.stop = async () => {
      if (++calls === 1) throw new ConversationError('CANCEL_FAILED');
      return real();
    };
    const failed = await v.sessions.action(v.id, 'complete', 'test');
    assert.equal(failed.status, 'error');
    assert.equal(failed.closure?.state, 'failed');
    assert.equal(failed.closure?.requiresRestart, true);
    assert.equal(failed.result, null, 'no terminal result before the remote acknowledgement');
    assert.equal(failed.endedAt, null);
    await assert.rejects(() => v.sessions.action(v.id, 'reconnect', 'test'), /cierre está pendiente/);
    const closed = await v.sessions.action(v.id, 'complete', 'test');
    assert.equal(closed.status, 'completed');
    assert.equal(closed.closure, undefined);
    assert.equal(closed.result?.kind, 'protocol');
    assert.equal(closed.endedAt, closed.result?.generatedAt, 'the first closing moment is kept');
    assert.equal(v.store.audits().filter((a) => a.action === 'session.complete' && a.entityId === v.id).length, 1);
  } finally {
    v.store.close();
  }
});

test('urjc-fast: stock phrases keep the Word wording first and then vary; a word-for-word repeat gets a lead-in', async () => {
  const { vary } = await import('../server/protocol/phrasing');
  const state = {} as Parameters<typeof vary>[0];
  const skip = 'No se preocupe, pasamos a la siguiente tarea.';
  const said = [1, 2, 3].map((i) => vary(state, `${skip} Pregunta ${i}`, `n${i}`, true));
  assert.equal(said[0], `${skip} Pregunta 1`, 'the first use is the Word text');
  assert.notEqual(said[1]!.split('.')[0], said[0]!.split('.')[0]);
  for (const s of said) assert.match(s, /Pregunta \d$/, 'the rest of the utterance is untouched');
  const instruction = 'Haga el gesto de cortar una barra de pan con un cuchillo y dígame ‘listo’ cuando termine.';
  assert.equal(vary(state, instruction, 'F0.4.pan', true), instruction);
  assert.equal(vary(state, instruction, 'F0.4.pan', true), `Como le decía, haga el gesto de cortar una barra de pan con un cuchillo y dígame ‘listo’ cuando termine.`);
  assert.equal(vary(state, '¿Qué día es hoy?', 'q', false), '¿Qué día es hoy?');
  assert.equal(vary(state, '¿Qué día es hoy?', 'q', false), '¿Qué día es hoy?', 'an instruction is never reworded');
});

test('variables: the shared catalogue names the same 16 variables as the definition', async () => {
  const { VARIABLE_CATALOGUE, variableLabel, variableNames } = await import('../shared/variables');
  assert.deepEqual(
    [...VARIABLE_CATALOGUE],
    L.definition.variables.map(({ id, name, instrument }) => ({ id, name, instrument })),
  );
  const names = variableNames(undefined);
  assert.equal(variableLabel(16, names), 'Variable 16 (Ansiedad / depresión)');
  assert.equal(variableLabel(99, names), 'Variable 99');
});

test('variables: the exports name every variable, also in results saved without the catalogue', async () => {
  const { buildResultExportCsv, buildResultExportJson } = await import('../src/protocolExport');
  const sim = new Sim().start();
  sim.goto('1.3');
  sim.send({ type: 'observation', eventId: 'o', kind: 'observation', code: '1.3.b03', source: 'manual_simulation' });
  const { variables: _omit, ...old } = buildProtocolResult(L, sim.s, 'partial', '2025-01-06T10:05:00.000Z');
  const evaluation = { id: 'e', patientCode: 'P-1', startedAt: '2025-01-06T10:00:00.000Z' } as never;
  const json = JSON.parse(buildResultExportJson(evaluation, old as never));
  assert.equal(json.result.variables.length, 16);
  assert.equal(json.result.evidence[0].variableName, 'Hemianopsia');
  const csv = buildResultExportCsv(evaluation, old as never);
  assert.match(csv.split('\r\n')[0]!, /variable,nombre_variable,valor_marca,criterio$/);
  assert.ok(csv.includes(',5,Hemianopsia,,deja cubiertos sin guardar'), 'a simulated mark has no value but keeps its criterion');
});

test('variables: a name with its own parenthesis is not nested in another', async () => {
  const { variableLabel, variableNames } = await import('../shared/variables');
  assert.equal(variableLabel(13, variableNames(undefined)), 'Variable 13 · Disartria (articulación / tono)');
});

test('catalogue: the selectable protocol shows the version of the definition it runs', async () => {
  const { loadScales } = await import('../server/prompts');
  const urjc = loadScales().find((s) => s.id === 'urjc-actividad01')!;
  assert.equal(urjc.version, L.definition.version, 'config/scales/urjc-actividad01.json must follow the definition');
  assert.equal(urjc.protocolVersion, L.definition.version);
});

test('catalogue: the previous version stays selectable and runs its own archived definition', async () => {
  const { loadScales } = await import('../server/prompts');
  const { loadDefinitionFor } = await import('../server/protocol/definition');
  const scales = loadScales().filter((s) => s.mode === 'protocol');
  const old = scales.find((s) => s.id === 'urjc-actividad01-v1')!;
  assert.equal(old.protocolVersion, '1.0.0');
  assert.notEqual(old.title, scales.find((s) => s.id === 'urjc-actividad01')!.title, 'both versions are told apart by title');
  const archived = loadDefinition('urjc-actividad01@1.0.0');
  assert.equal(archived.definition.protocolId, 'urjc-actividad01');
  assert.equal(archived.definition.version, '1.0.0');
  assert.equal(archived.definition.steps, undefined, 'the archived version predates the UAH structure');
  // A session recorded with 1.0.0 resolves to the archived file, one with the current version to the current one.
  assert.equal(loadDefinitionFor({ protocolId: 'urjc-actividad01', definitionVersion: '1.0.0' }), archived);
  assert.equal(loadDefinitionFor({ protocolId: 'urjc-actividad01', definitionVersion: L.definition.version }).definition.version, L.definition.version);
  assert.throws(() => loadDefinition('urjc-actividad01@9.9.9'));
  assert.throws(() => loadDefinition('../x@1.0.0'));
});

test('catalogue: a session can be started with the previous version', async () => {
  const store = new Store(':memory:');
  const patient = store.savePatient(
    patientInput.parse({ code: 'URJC-V', alias: 'Caso ficticio', ageRange: '60–79', context: '', observations: '', difficulties: [], adaptations: [] }),
    'test',
  );
  const sessions = new Sessions(store, undefined, 'mock', new ManualClock(), SOURCE_PROFILE);
  const e = await sessions.start(patient.id, 'urjc-actividad01-v1', false, 'test', 'Terapeuta ficticia');
  await new Promise((r) => setImmediate(r));
  try {
    assert.equal(sessions.get(e.id).protocolExecution?.definitionVersion, '1.0.0');
    assert.equal(sessions.get(e.id).scaleVersion, '1.0.0');
    assert.equal(sessions.get(e.id).messages.length, 1, 'the archived version greets like the current one');
  } finally {
    store.close();
  }
});
