import assert from 'node:assert/strict';
import test from 'node:test';
import { loadDefinition } from '../server/protocol/definition';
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
