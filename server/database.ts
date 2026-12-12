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
  type Message,
  type Settings,
  type Audit,
  type User,
} from '../shared/domain';

/** Messages loaded or published at once; the full history stays in the messages table. */
export const MESSAGE_PAGE = 200;
// Historic documents predate the voice fields: read them as mock evaluations without rewriting.
const normalize = (e: Evaluation): Evaluation => ({
  ...e,
  conversationMode: e.conversationMode ?? 'mock',
  captureState: e.captureState ?? 'off',
  playbackState: e.playbackState ?? 'idle',
});
export class Store {
  readonly db: DatabaseSync;
  /** Called for each evaluation retention deletes, so files stored beside the database (recordings) go too. */
  onEvaluationDeleted: ((evaluationId: string) => void) | null = null;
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
      CREATE TABLE IF NOT EXISTS messages (
        evaluation_id TEXT NOT NULL REFERENCES evaluations(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        id TEXT NOT NULL,
        document TEXT NOT NULL,
        PRIMARY KEY (evaluation_id, id),
        UNIQUE (evaluation_id, seq)
      );
      CREATE TABLE IF NOT EXISTS recordings (
        id TEXT PRIMARY KEY,
        evaluation_id TEXT NOT NULL REFERENCES evaluations(id) ON DELETE CASCADE,
        part INTEGER NOT NULL,
        mime TEXT NOT NULL,
        file TEXT NOT NULL,
        started_at TEXT NOT NULL,
        last_chunk_at TEXT NOT NULL,
        chunks INTEGER NOT NULL,
        bytes INTEGER NOT NULL,
        duration_ms INTEGER,
        finished INTEGER NOT NULL DEFAULT 0,
        UNIQUE (evaluation_id, part)
      );
      CREATE TABLE IF NOT EXISTS recording_links (
        recording_id TEXT PRIMARY KEY,
        evaluation_id TEXT NOT NULL REFERENCES evaluations(id) ON DELETE CASCADE,
        connection_id TEXT NOT NULL,
        pcm_offset_ms INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS voice_segments (
        evaluation_id TEXT NOT NULL REFERENCES evaluations(id) ON DELETE CASCADE,
        connection_id TEXT NOT NULL,
        segment INTEGER NOT NULL,
        start_ms INTEGER NOT NULL,
        end_ms INTEGER NOT NULL,
        label TEXT NOT NULL,
        score REAL,
        mixed INTEGER NOT NULL,
        spans TEXT NOT NULL,
        PRIMARY KEY (evaluation_id, connection_id, segment)
      );`);
    this.db
      .prepare('INSERT OR IGNORE INTO settings VALUES (1, ?)')
      .run(JSON.stringify({ storeTranscripts: true, retentionDays: null, transcriptPolicy: 1, retentionPolicy: 1, recordAudio: true }));
    this.migrateTranscriptDefault();
    this.migrateRetentionDefault();
    this.migrateMessages();
  }
  /** Idempotent: authorized transcripts embedded in old evaluation documents move to the messages table, once. */
  private migrateMessages() {
    const version = Number(this.db.prepare('PRAGMA user_version').get()!.user_version);
    if (version >= 2) return;
    this.transaction(() => {
      for (const row of this.db.prepare('SELECT id, document FROM evaluations').all()) {
        const e = JSON.parse(String(row.document)) as Evaluation;
        if (!e.storeTranscript || !Array.isArray(e.messages) || !e.messages.length) continue;
        this.upsertMessages(String(row.id), e.messages);
        this.db.prepare('UPDATE evaluations SET document=? WHERE id=?').run(JSON.stringify({ ...e, messages: [] }), String(row.id));
      }
      this.db.exec('PRAGMA user_version=2');
    });
  }
  /** Stable order by first insertion; an existing message (same id) is updated in place, never duplicated. */
  private upsertMessages(evaluationId: string, messages: Message[]) {
    const next = this.db.prepare('SELECT COALESCE(MAX(seq),0)+1 AS n FROM messages WHERE evaluation_id=?');
    const insert = this.db.prepare(
      'INSERT INTO messages (evaluation_id, seq, id, document) VALUES (?,?,?,?) ON CONFLICT(evaluation_id,id) DO UPDATE SET document=excluded.document',
    );
    for (const m of messages) insert.run(evaluationId, Number(next.get(evaluationId)!.n), m.id, JSON.stringify(m));
  }
  /** Most recent messages in order, plus whether older ones exist. */
  recentMessages(evaluationId: string, limit = MESSAGE_PAGE): Message[] {
    return this.db
      .prepare('SELECT document FROM (SELECT seq, document FROM messages WHERE evaluation_id=? ORDER BY seq DESC LIMIT ?) ORDER BY seq')
      .all(evaluationId, limit)
      .map((r) => JSON.parse(String(r.document)) as Message);
  }
  messagesBefore(evaluationId: string, beforeId: string, limit = MESSAGE_PAGE): { messages: Message[]; hasMore: boolean } {
    const at = this.db.prepare('SELECT seq FROM messages WHERE evaluation_id=? AND id=?').get(evaluationId, beforeId);
    if (!at) return { messages: [], hasMore: false };
    const rows = this.db
      .prepare('SELECT seq, document FROM messages WHERE evaluation_id=? AND seq<? ORDER BY seq DESC LIMIT ?')
      .all(evaluationId, Number(at.seq), limit + 1);
    const page = rows.slice(0, limit).reverse().map((r) => JSON.parse(String(r.document)) as Message);
    return { messages: page, hasMore: rows.length > limit };
  }
  hasEarlierMessages(evaluationId: string, firstId: string | undefined): boolean {
    const first = firstId ? this.db.prepare('SELECT seq FROM messages WHERE evaluation_id=? AND id=?').get(evaluationId, firstId) : undefined;
    const row = first
      ? this.db.prepare('SELECT 1 AS x FROM messages WHERE evaluation_id=? AND seq<? LIMIT 1').get(evaluationId, Number(first.seq))
      : undefined;
    return !!row;
  }
  /** A streaming reply cut by a restart is marked, not erased. */
  interruptStreamingMessages(evaluationId: string) {
    for (const r of this.db.prepare("SELECT id, document FROM messages WHERE evaluation_id=? AND document LIKE '%\"streaming\"%'").all(evaluationId)) {
      const m = JSON.parse(String(r.document)) as Message;
      if (m.status !== 'streaming') continue;
      m.status = 'interrupted';
      this.db.prepare('UPDATE messages SET document=? WHERE evaluation_id=? AND id=?').run(JSON.stringify(m), evaluationId, String(r.id));
    }
  }
  private hydrate(e: Evaluation): Evaluation {
    if (!e.storeTranscript) return e;
    const recent = this.recentMessages(e.id);
    return recent.length ? { ...e, messages: recent } : e;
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
  /**
   * One-time: the old default retention (30 days) becomes indefinite. Another period was chosen on purpose and
   * is kept; so is any value saved after this migration.
   */
  private migrateRetentionDefault() {
    const row = this.db.prepare('SELECT document FROM settings WHERE id=1').get()!;
    const doc = JSON.parse(String(row.document)) as Settings;
    if (doc.retentionPolicy) return;
    if (doc.retentionDays === 30) doc.retentionDays = null;
    doc.retentionPolicy = 1;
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
    return this.hydrate(normalize(JSON.parse(String(row.document)) as Evaluation));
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
    // The document never embeds messages: they live in their own table and only when authorized.
    const stored = { ...evaluation, messages: [] };
    // A savepoint nests inside the caller's transaction and is atomic on its own: no document without its messages.
    this.db.exec('SAVEPOINT save_evaluation');
    try {
      this.db
        .prepare('UPDATE evaluations SET status=?, document=? WHERE id=?')
        .run(stored.status, JSON.stringify(stored), stored.id);
      if (evaluation.storeTranscript) this.upsertMessages(stored.id, evaluation.messages);
      this.db.exec('RELEASE save_evaluation');
    } catch (error) {
      this.db.exec('ROLLBACK TO save_evaluation; RELEASE save_evaluation');
      throw error;
    }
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
        .run(JSON.stringify({ ...settings, transcriptPolicy: 1, retentionPolicy: 1 }));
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
  /**
   * Retention: closed evaluations older than the configured period, archived patients left without history,
   * old audit entries and expired sessions. An evaluation with a signed clinical report is a clinical record
   * and is kept whatever its age, with the audit of its report (generation, edits, signature, annexes).
   */
  purge(apply = false, now = Date.now()) {
    const days = this.settings().retentionDays;
    if (days === null) {
      // Indefinite retention: nothing clinical is deleted; expired sign-in sessions still go.
      if (apply) this.db.prepare('DELETE FROM auth_sessions WHERE expires<?').run(now);
      return { evaluations: 0, archivedPatients: 0, keptSigned: 0, applied: apply };
    }
    const cutoff = now - days * 86400000;
    const old = this.evaluations().filter((e) => terminal(e.status) && e.endedAt && Date.parse(e.endedAt) < cutoff);
    const signed = old.filter((e) => e.clinicalReport?.status === 'signed');
    const evaluations = old.filter((e) => e.clinicalReport?.status !== 'signed');
    const evaluationIds = new Set(evaluations.map((e) => e.id));
    const patients = this.patients().filter(
      (p) =>
        p.archived &&
        Date.parse(p.updatedAt) < cutoff &&
        !this.evaluations().some((e) => e.patientId === p.id && !evaluationIds.has(e.id)),
    );
    if (apply)
      this.transaction(() => {
        for (const e of evaluations) {
          this.db.prepare('DELETE FROM evaluations WHERE id=?').run(e.id);
          this.onEvaluationDeleted?.(e.id);
        }
        for (const p of patients) this.db.prepare('DELETE FROM patients WHERE id=?').run(p.id);
        const reports = this.evaluations()
          .filter((e) => e.clinicalReport?.status === 'signed')
          .map((e) => e.id);
        this.db
          .prepare(
            `DELETE FROM audit WHERE at<? AND NOT (action LIKE 'clinical\\_report.%' ESCAPE '\\' AND entity_id IN (SELECT value FROM json_each(?)))`,
          )
          .run(new Date(cutoff).toISOString(), JSON.stringify(reports));
        this.db.prepare('DELETE FROM auth_sessions WHERE expires<?').run(now);
        this.audit('system', 'retention.applied', 'retention');
      });
    return { evaluations: evaluations.length, archivedPatients: patients.length, keptSigned: signed.length, applied: apply };
  }
  close() {
    this.db.close();
  }
}
