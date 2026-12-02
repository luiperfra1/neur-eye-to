import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  AppError,
  terminal,
  type Patient,
  type PatientInput,
  type Evaluation,
  type Settings,
  type Audit,
  type User,
} from '../shared/domain';

// Historic documents predate the voice fields: read them as mock evaluations without rewriting.
const normalize = (e: Evaluation): Evaluation => ({
  ...e,
  conversationMode: e.conversationMode ?? 'mock',
  captureState: e.captureState ?? 'off',
  playbackState: e.playbackState ?? 'idle',
});
export class Store {
  readonly db: DatabaseSync;
  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS patients (id TEXT PRIMARY KEY, code TEXT UNIQUE NOT NULL, document TEXT NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS patient_code_case_insensitive ON patients(code COLLATE NOCASE);
      CREATE TABLE IF NOT EXISTS evaluations (id TEXT PRIMARY KEY, patient_id TEXT NOT NULL REFERENCES patients(id), status TEXT NOT NULL, document TEXT NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS one_live_session ON evaluations ((1)) WHERE status IN ('active','paused','error');
      CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY CHECK(id=1), document TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, name TEXT NOT NULL, hash TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS auth_sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS audit (id TEXT PRIMARY KEY, at TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, entity_id TEXT NOT NULL);
      PRAGMA user_version=1;`);
    this.db
      .prepare('INSERT OR IGNORE INTO settings VALUES (1, ?)')
      .run(JSON.stringify({ storeTranscripts: true, retentionDays: 30, transcriptPolicy: 1 }));
    this.migrateTranscriptDefault();
  }
  /** One-time: the legacy initial default (false) becomes true unless an explicit settings change exists. */
  private migrateTranscriptDefault() {
    const row = this.db.prepare('SELECT document FROM settings WHERE id=1').get()!;
    const doc = JSON.parse(String(row.document)) as Settings & { transcriptPolicy?: number };
    if (doc.transcriptPolicy) return;
    const explicit = this.db
      .prepare("SELECT 1 FROM audit WHERE action='settings.updated' LIMIT 1")
      .get();
    if (!explicit) doc.storeTranscripts = true;
    doc.transcriptPolicy = 1;
    this.db.prepare('UPDATE settings SET document=? WHERE id=1').run(JSON.stringify(doc));
  }
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  patients(): Patient[] {
    return this.db
      .prepare('SELECT document FROM patients ORDER BY rowid DESC')
      .all()
      .map((row) => JSON.parse(String(row.document)) as Patient);
  }
  patient(id: string): Patient {
    const row = this.db.prepare('SELECT document FROM patients WHERE id=?').get(id);
    if (!row) throw new AppError(404, 'Paciente no encontrado.');
    return JSON.parse(String(row.document)) as Patient;
  }
  savePatient(input: PatientInput, actor: string, id?: string): Patient {
    const old = id ? this.patient(id) : null;
    const now = new Date().toISOString();
    const patient: Patient = {
      ...input,
      id: old?.id ?? randomUUID(),
      archived: old?.archived ?? false,
      createdAt: old?.createdAt ?? now,
      updatedAt: now,
    };
    const duplicate = this.db
      .prepare('SELECT id FROM patients WHERE code=? COLLATE NOCASE AND id<>?')
      .get(input.code, patient.id);
    if (duplicate) throw new AppError(409, 'Ya existe un paciente con ese código.');
    return this.transaction(() => {
      this.db
        .prepare(
          'INSERT INTO patients VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET code=excluded.code,document=excluded.document',
        )
        .run(patient.id, patient.code, JSON.stringify(patient));
      this.audit(actor, old ? 'patient.updated' : 'patient.created', patient.id);
      return patient;
    });
  }
  archivePatient(id: string, archived: boolean, actor: string): Patient {
    const patient = this.patient(id);
    if (this.evaluations().some((e) => e.patientId === id && !terminal(e.status)))
      throw new AppError(409, 'Finaliza la sesión antes de archivar al paciente.');
    patient.archived = archived;
    patient.updatedAt = new Date().toISOString();
    this.transaction(() => {
      this.db.prepare('UPDATE patients SET document=? WHERE id=?').run(JSON.stringify(patient), id);
      this.audit(actor, archived ? 'patient.archived' : 'patient.restored', id);
    });
    return patient;
  }
  evaluations(): Evaluation[] {
    return this.db
      .prepare('SELECT document FROM evaluations ORDER BY rowid DESC')
      .all()
      .map((row) => normalize(JSON.parse(String(row.document)) as Evaluation));
  }
  evaluation(id: string): Evaluation {
    const row = this.db.prepare('SELECT document FROM evaluations WHERE id=?').get(id);
    if (!row) throw new AppError(404, 'Evaluación no encontrada.');
    return normalize(JSON.parse(String(row.document)) as Evaluation);
  }
  insertEvaluation(evaluation: Evaluation, actor: string) {
    this.transaction(() => {
      if (this.evaluations().some((e) => !terminal(e.status)))
        throw new AppError(
          409,
          'Ya hay una evaluación abierta. Reanúdala o finalízala antes de iniciar otra.',
        );
      this.db
        .prepare('INSERT INTO evaluations VALUES (?,?,?,?)')
        .run(evaluation.id, evaluation.patientId, evaluation.status, JSON.stringify(evaluation));
      this.audit(actor, 'evaluation.started', evaluation.id);
    });
  }
  saveEvaluation(evaluation: Evaluation) {
    // Transcriptions are volatile unless explicitly authorized at session creation.
    const stored = {
      ...evaluation,
      messages: evaluation.storeTranscript ? evaluation.messages : [],
    };
    this.db
      .prepare('UPDATE evaluations SET status=?, document=? WHERE id=?')
      .run(stored.status, JSON.stringify(stored), stored.id);
  }
  settings(): Settings {
    return JSON.parse(
      String(this.db.prepare('SELECT document FROM settings WHERE id=1').get()!.document),
    ) as Settings;
  }
  setSettings(settings: Settings, actor: string) {
    this.transaction(() => {
      this.db
        .prepare('UPDATE settings SET document=? WHERE id=1')
        .run(JSON.stringify({ ...settings, transcriptPolicy: 1 }));
      this.audit(actor, 'settings.updated', 'settings');
    });
  }
  audit(actor: string, action: string, entityId: string) {
    this.db
      .prepare('INSERT INTO audit VALUES (?,?,?,?,?)')
      .run(randomUUID(), new Date().toISOString(), actor, action, entityId);
  }
  audits(): Audit[] {
    return this.db
      .prepare(
        'SELECT id,at,actor,action,entity_id AS entityId FROM audit ORDER BY rowid DESC LIMIT 100',
      )
      .all() as unknown as Audit[];
  }
  userCount(): number {
    return Number(this.db.prepare('SELECT count(*) AS n FROM users').get()!.n);
  }
  publicUser(row: Record<string, unknown>): User {
    return {
      id: String(row.id),
      username: String(row.username),
      name: String(row.name),
      role: 'therapist',
    };
  }
  purge(apply = false, now = Date.now()) {
    const cutoff = now - this.settings().retentionDays * 86400000;
    const evaluations = this.evaluations().filter(
      (e) => terminal(e.status) && e.endedAt && Date.parse(e.endedAt) < cutoff,
    );
    const evaluationIds = new Set(evaluations.map((e) => e.id));
    const patients = this.patients().filter(
      (p) =>
        p.archived &&
        Date.parse(p.updatedAt) < cutoff &&
        !this.evaluations().some((e) => e.patientId === p.id && !evaluationIds.has(e.id)),
    );
    if (apply)
      this.transaction(() => {
        for (const e of evaluations)
          this.db.prepare('DELETE FROM evaluations WHERE id=?').run(e.id);
        for (const p of patients) this.db.prepare('DELETE FROM patients WHERE id=?').run(p.id);
        this.db.prepare('DELETE FROM audit WHERE at<?').run(new Date(cutoff).toISOString());
        this.db.prepare('DELETE FROM auth_sessions WHERE expires<?').run(now);
        this.audit('system', 'retention.applied', 'retention');
      });
    return { evaluations: evaluations.length, archivedPatients: patients.length, applied: apply };
  }
  close() {
    this.db.close();
  }
}
