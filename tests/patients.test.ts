import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/database';
import { patientInput } from '../shared/domain';

export const input = () =>
  patientInput.parse({
    code: 'TEST-001',
    alias: 'Paciente ficticio',
    ageRange: 'No indicado',
    context: '',
    observations: '',
    difficulties: [],
    adaptations: [],
  });
test('create, update, case-insensitive code uniqueness, archive, restore and durable persistence', () => {
  const dir = mkdtempSync(join(tmpdir(), 'neur-eye-to-'));
  const path = join(dir, 'test.sqlite');
  let store = new Store(path);
  try {
    const patient = store.savePatient(input(), 'test');
    assert.equal(store.patients().length, 1);
    assert.throws(() => store.savePatient({ ...input(), code: 'test-001' }, 'test'), /código/);
    const updated = store.savePatient(
      { ...input(), alias: 'Alias actualizado', difficulties: ['audicion'] },
      'test',
      patient.id,
    );
    assert.equal(updated.alias, 'Alias actualizado');
    assert.deepEqual(updated.difficulties, ['audicion']);
    store.archivePatient(patient.id, true, 'test');
    assert.equal(store.patient(patient.id).archived, true);
    store.archivePatient(patient.id, false, 'test');
    assert.equal(store.patient(patient.id).archived, false);
    store.close();
    store = new Store(path);
    assert.equal(store.patient(patient.id).alias, 'Alias actualizado');
    assert.equal(store.audits().length, 4);
    assert.ok(store.audits().every((a) => !JSON.stringify(a).includes('Alias actualizado')));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
test('rejects unknown fields, invalid code, excessive text and invented difficulty', () => {
  assert.equal(
    patientInput.safeParse({ ...input(), email: 'unnecessary@example.test' }).success,
    false,
  );
  assert.equal(patientInput.safeParse({ ...input(), code: '<script>' }).success, false);
  assert.equal(
    patientInput.safeParse({ ...input(), observations: 'x'.repeat(2001) }).success,
    false,
  );
  assert.equal(patientInput.safeParse({ ...input(), difficulties: ['inventada'] }).success, false);
});
