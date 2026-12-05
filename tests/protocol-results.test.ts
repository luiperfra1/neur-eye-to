import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { loadDefinition, matchesDefinition, parseDefinition } from '../server/protocol/definition';
import { createExecution, reduce } from '../server/protocol/reducer';
import { buildProtocolResult } from '../server/protocol/result';
import { ADAPTED_PROFILE } from '../server/protocol/interaction-config';
import type { ProtocolEvent } from '../shared/protocol';

const L = loadDefinition('urjc-actividad01');

function run(events: ProtocolEvent[], support = false) {
  let n = 0;
  const ctx = () => ({ at: '2025-01-06T10:00:00.000Z', id: () => `id${++n}` });
  let s = createExecution(L, { id: 'e', referenceDate: '2025-01-06', profile: ADAPTED_PROFILE, communicationSupport: support }, ctx());
  for (const ev of events) {
    const r = reduce(L, s, ev, ctx());
    s = r.state;
    for (const e of r.effects)
      if (e.type === 'speak') s = reduce(L, s, { type: 'presentation.delivered', utteranceId: e.utteranceId }, ctx()).state;
  }
  return s;
}

test('result: partial walkthrough lists reached and unreached tasks, with no scores or patient text', () => {
  const s = run([{ type: 'start' }, { type: 'therapist.next' }]);
  const r = buildProtocolResult(L, s, 'partial', '2025-01-06T10:05:00.000Z');
  assert.equal(r.kind, 'protocol');
  assert.equal(r.outcome, 'partial');
  assert.equal(r.scoring.status, 'not_configured');
  assert.ok(r.tasks.length > 0 && r.notReached.length > 0);
  assert.ok(r.tasks.every((t) => t.score === null));
  assert.equal(r.protocol.definitionHash, L.hash);
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(r)));
});

test('result: a node that was jumped over and later completed is not also listed as skipped', () => {
  const s = run([{ type: 'start' }, { type: 'therapist.next' }]);
  const first = s.visitedMainTasks[0]!;
  s.skipped.push({ nodeId: first.taskId, visitId: 'earlier-visit', cause: 'branch_jump:x' });
  s.completions.push({ taskId: first.taskId, visitId: first.visitId, kind: 'manual_simulation', source: 'manual_simulation', inputTurnId: null, interactionEpoch: 0, at: 't' } as never);
  const r = buildProtocolResult(L, s, 'partial', 't');
  const rows = r.tasks.filter((t) => t.nodeId === first.taskId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.status, 'completed');
});

test('result: going back and re-entering a node keeps a single row with the most conclusive visit', () => {
  const s = run([{ type: 'start' }, { type: 'therapist.next' }, { type: 'therapist.next' }, { type: 'therapist.previous' }, { type: 'therapist.previous' }]);
  const r = buildProtocolResult(L, s, 'partial', 't');
  const ids = r.tasks.map((t) => t.nodeId);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(r.tasks.some((t) => (t.visits ?? 1) > 1));
});

test('result: an observation that keeps the node open is kept next to the final completion', () => {
  const s = run([{ type: 'start' }]);
  const id = '5.2';
  const visitId = 'v-x';
  s.visitedMainTasks.push({ taskId: id, visitId });
  s.log.push({ nodeId: id, visitId, kind: 'observation', code: '5.2.b02', source: 'manual_simulation' } as never);
  s.log.push({ nodeId: id, visitId, kind: 'complete', code: '5.2.b01', source: 'manual_simulation' } as never);
  const row = buildProtocolResult(L, s, 'partial', 't').tasks.find((t) => t.nodeId === id)!;
  assert.equal(row.status, 'completed');
  assert.deepEqual(row.observed?.map((o) => o.branchId), ['5.2.b02']);
});

test('result: every visit stays inspectable, the selection policy is explicit and answers are kept per visit', () => {
  const s = run([{ type: 'start' }, { type: 'therapist.next' }, { type: 'therapist.next' }, { type: 'therapist.previous' }, { type: 'therapist.previous' }]);
  const dia = L.node('F0.3.dia');
  const visits = [{ taskId: 'F0.3.dia', visitId: 'va' }, { taskId: 'F0.3.dia', visitId: 'vb' }];
  s.visitedMainTasks.push(...visits);
  const b = dia.branches.find((x) => x.trigger === 'answer')!;
  s.answers = [
    { id: 'a1', nodeId: 'F0.3.dia', visitId: 'va', branchId: b.id, trigger: 'answer', numericValue: null, source: 'patient', at: 't' },
  ];
  s.log.push({ id: 'l1', at: 't', nodeId: 'F0.3.dia', visitId: 'va', taskEpoch: 0, kind: 'answer', code: b.id, source: 'patient', revision: 1 });
  const r = buildProtocolResult(L, s, 'partial', 't');
  const row = r.tasks.find((t) => t.nodeId === 'F0.3.dia')!;
  assert.equal(row.visitDetails?.length, 2);
  assert.equal(row.selection?.policy, 'most_conclusive_latest');
  assert.equal(row.selection?.selectedVisitId, 'va', 'the answered visit is selected, the other one is not hidden');
  assert.equal(row.visitDetails?.find((v) => v.visitId === 'va')?.answers.length, 1);
  assert.equal(row.visitDetails?.find((v) => v.visitId === 'vb')?.answers.length, 0);
  assert.equal(r.answers?.length, 1);
  assert.ok(r.tasks.every((t) => t.score === null), 'no score is invented');
});

test('result: the reducer records structured answers independently of the event log', () => {
  let n = 0;
  const ctx = () => ({ at: 't', id: () => `id${++n}` });
  let s = createExecution(L, { id: 'e', referenceDate: '2025-01-06', profile: ADAPTED_PROFILE }, ctx());
  const feed = (ev: ProtocolEvent) => {
    const r = reduce(L, s, ev, ctx());
    s = r.state;
    for (const e of r.effects) if (e.type === 'speak') s = reduce(L, s, { type: 'presentation.delivered', utteranceId: e.utteranceId }, ctx()).state;
  };
  feed({ type: 'start' });
  for (let g = 0; s.mainTaskId !== 'F0.3.dia' && g < 100; g++) {
    if (s.dialogueStatus === 'active') {
      const q = L.node(s.dialogueTaskId!);
      feed({ type: 'patient.answer', promptId: q.id, answerCode: q.branches.find((x) => x.trigger === 'answer')!.id });
    } else feed({ type: 'therapist.next' });
  }
  assert.equal(s.mainTaskId, 'F0.3.dia');
  const node = L.node(s.dialogueTaskId ?? s.mainTaskId);
  const b = node.branches.find((x) => x.trigger === 'answer' && x.evidence !== 'vision')!;
  s.log = [];
  const r = reduce(L, s, { type: 'patient.answer', promptId: node.id, answerCode: b.id }, ctx());
  assert.equal(r.state.answers?.at(-1)?.branchId, b.id);
});

test('result: matchesDefinition accepts strictMode tweaks but rejects structural changes', () => {
  const raw = readFileSync(resolve(import.meta.dirname, '../config/protocols/urjc-actividad01.v1.json'), 'utf8');
  const overlay = readFileSync(resolve(import.meta.dirname, '../config/protocols/urjc-actividad01.interaction.v1.json'), 'utf8');
  const s = run([{ type: 'start' }]);
  const toggled = JSON.parse(raw);
  toggled.strictMode = !toggled.strictMode;
  const reloaded = parseDefinition(JSON.stringify(toggled), overlay);
  assert.notEqual(reloaded.hash, L.hash);
  assert.equal(matchesDefinition(reloaded, s), true);

  const tampered = JSON.parse(raw);
  tampered.nodes[0].next = 'F0.2';
  const broken = parseDefinition(JSON.stringify(tampered), overlay);
  assert.equal(matchesDefinition(broken, s), false);
});
