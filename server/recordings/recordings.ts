import { accessSync, appendFileSync, closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { AppError, terminal, type Evaluation, type RecordingPart } from '../../shared/domain';
import type { Store } from '../database';
import { setWebmDuration } from './webm';

/** Container types the browser may record in (MediaRecorder: WebM in Chrome/Firefox, MP4 in Safari). */
const MIME = { 'audio/webm': 'webm', 'audio/mp4': 'm4a', 'audio/ogg': 'ogg' } as const;
export type RecordingMime = keyof typeof MIME;
export const isRecordingMime = (value: string): value is RecordingMime => value in MIME;

export const RECORDING_LIMITS = {
  /** Bytes of one uploaded piece (the browser sends one every few seconds). */
  chunkBytes: 1024 * 1024,
  /** Bytes of all the recordings of one evaluation (a 2-hour stereo Opus session is about 45 MB). */
  evaluationBytes: 300 * 1024 * 1024,
  /** The last piece and the end of a part may arrive just after the evaluation closes. */
  lateMs: 3 * 60 * 1000,
  /** A part without pieces for this long is closed as incomplete. */
  staleMs: 2 * 60 * 1000,
  /** Bytes read to find and patch the WebM header. */
  headBytes: 64 * 1024,
};

/** Why recordings cannot be kept in `dir` (created if missing), or null when they can. Checked at start-up. */
export function recordingsDirProblem(dir: string): string | null {
  try {
    mkdirSync(dir, { recursive: true });
    accessSync(dir, constants.W_OK);
    return null;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code ?? (error as Error).message;
  }
}

/** A file-system failure told as what it is (and logged for the administrator), instead of a bare «error 500». */
function storageError(error: unknown, dir: string): unknown {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOSPC' || code === 'EDQUOT') {
    console.error(`Grabaciones: no queda espacio en el disco de ${dir} (${code}).`);
    return new AppError(507, 'No queda espacio en el disco del servidor.');
  }
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS' || code === 'ENOENT' || code === 'ENOTDIR') {
    console.error(`Grabaciones: no se puede escribir en ${dir} (${code}). Revisa RECORDINGS_DIR.`);
    return new AppError(500, 'El servidor no puede escribir en su carpeta de grabaciones (RECORDINGS_DIR).');
  }
  return error;
}

type Row = {
  id: string;
  evaluation_id: string;
  part: number;
  mime: string;
  file: string;
  started_at: string;
  last_chunk_at: string;
  chunks: number;
  bytes: number;
  duration_ms: number | null;
  finished: number;
};

/**
 * Audio of voice sessions, recorded in the browser (patient and assistant on separate channels) and uploaded in
 * pieces while the session runs. Files live beside the database; SQLite keeps what each file is.
 */
export class Recordings {
  constructor(
    private store: Store,
    private dir: string,
    private evaluation: (id: string) => Evaluation,
  ) {}

  private row(evaluationId: string, id: string): Row | undefined {
    return this.store.db.prepare('SELECT * FROM recordings WHERE evaluation_id=? AND id=?').get(evaluationId, id) as Row | undefined;
  }
  private path(row: Pick<Row, 'evaluation_id' | 'file'>) {
    return join(this.dir, row.evaluation_id, row.file);
  }

  /** Appends piece `seq` of part `id`; a repeated piece (a retry after a lost answer) is accepted once. */
  append(evaluationId: string, id: string, seq: number, mime: string, data: Buffer, actor: string, now = Date.now()) {
    const e = this.evaluation(evaluationId);
    if (!e.recordAudio) throw new AppError(403, 'Esta evaluación no tiene autorizada la grabación de audio.');
    if (terminal(e.status) && e.endedAt && now - Date.parse(e.endedAt) > RECORDING_LIMITS.lateMs)
      throw new AppError(409, 'La evaluación ya está cerrada.');
    if (!data.length || data.length > RECORDING_LIMITS.chunkBytes) throw new AppError(413, 'Fragmento de audio no válido.');
    if (!isRecordingMime(mime)) throw new AppError(415, 'Formato de grabación no admitido.');
    const row = this.row(evaluationId, id);
    if (!row && terminal(e.status)) throw new AppError(409, 'La evaluación ya está cerrada.');
    const used = Number(
      (this.store.db.prepare('SELECT COALESCE(SUM(bytes),0) AS n FROM recordings WHERE evaluation_id=?').get(evaluationId) as { n: number }).n,
    );
    if (used + data.length > RECORDING_LIMITS.evaluationBytes) throw new AppError(413, 'Se ha alcanzado el tamaño máximo de grabación de esta evaluación.');
    const at = new Date(now).toISOString();
    if (!row) {
      if (seq !== 0) throw new AppError(409, 'Falta el comienzo de la grabación.');
      const part = Number(
        (this.store.db.prepare('SELECT COALESCE(MAX(part),0)+1 AS n FROM recordings WHERE evaluation_id=?').get(evaluationId) as { n: number }).n,
      );
      const file = `${String(part).padStart(3, '0')}-${id}.${MIME[mime]}`;
      try {
        mkdirSync(join(this.dir, evaluationId), { recursive: true });
        writeFileSync(join(this.dir, evaluationId, file), data, { flag: 'wx' });
      } catch (error) {
        throw storageError(error, this.dir);
      }
      this.store.db
        .prepare(
          'INSERT INTO recordings (id,evaluation_id,part,mime,file,started_at,last_chunk_at,chunks,bytes,duration_ms,finished) VALUES (?,?,?,?,?,?,?,?,?,NULL,0)',
        )
        .run(id, evaluationId, part, mime, file, at, at, 1, data.length);
      this.store.audit(actor, 'recording.started', evaluationId);
      return;
    }
    if (row.mime !== mime) throw new AppError(409, 'El formato de la grabación no coincide.');
    if (row.finished) throw new AppError(409, 'Esta parte de la grabación ya está cerrada.');
    if (seq < row.chunks) return;
    if (seq > row.chunks) throw new AppError(409, 'Falta un fragmento anterior de la grabación.');
    try {
      appendFileSync(this.path(row), data);
    } catch (error) {
      throw storageError(error, this.dir);
    }
    this.store.db
      .prepare('UPDATE recordings SET chunks=chunks+1, bytes=bytes+?, last_chunk_at=? WHERE id=?')
      .run(data.length, at, id);
  }

  /** The browser confirms the end of a part and its duration; WebM gets the duration in its header. */
  finish(evaluationId: string, id: string, durationMs: number) {
    const row = this.row(evaluationId, id);
    if (!row) throw new AppError(404, 'Grabación no encontrada.');
    if (row.finished) return;
    this.close(row, Math.round(durationMs), true);
  }

  private close(row: Row, durationMs: number, finished: boolean) {
    if (row.mime === 'audio/webm' && durationMs > 0) this.patchDuration(row, durationMs);
    this.store.db.prepare('UPDATE recordings SET duration_ms=?, finished=? WHERE id=?').run(durationMs || null, finished ? 1 : 0, row.id);
  }

  private patchDuration(row: Row, durationMs: number) {
    const path = this.path(row);
    const size = statSync(path).size;
    const fd = openSync(path, 'r');
    const head = Buffer.alloc(Math.min(size, RECORDING_LIMITS.headBytes));
    try {
      readSync(fd, head, 0, head.length, 0);
    } finally {
      closeSync(fd);
    }
    const patched = setWebmDuration(head, durationMs);
    if (!patched) return;
    if (patched.length === head.length) {
      // Same length (the duration was already there): written in place.
      const out = openSync(path, 'r+');
      try {
        writeSync(out, patched, 0, patched.length, 0);
      } finally {
        closeSync(out);
      }
      return;
    }
    // The header grew: the file is rewritten once, at the end of the part, and replaced atomically.
    const rest = readFileSync(path).subarray(head.length);
    writeFileSync(`${path}.tmp`, Buffer.concat([patched, rest]));
    renameSync(`${path}.tmp`, path);
    this.store.db.prepare('UPDATE recordings SET bytes=? WHERE id=?').run(patched.length + rest.length, row.id);
  }

  /** The parts of an evaluation; a part left open (closed tab, lost connection) is closed as incomplete. */
  list(evaluationId: string, now = Date.now()): RecordingPart[] {
    const rows = this.store.db.prepare('SELECT * FROM recordings WHERE evaluation_id=? ORDER BY part').all(evaluationId) as unknown as Row[];
    return rows.map((row) => {
      if (!row.finished && row.duration_ms === null && now - Date.parse(row.last_chunk_at) > RECORDING_LIMITS.staleMs && existsSync(this.path(row))) {
        // Pieces arrive every few seconds from the start: the last one bounds the duration.
        const estimate = Date.parse(row.last_chunk_at) - Date.parse(row.started_at) + 4000;
        this.close(row, estimate, false);
        row = this.row(evaluationId, row.id)!;
      }
      return {
        id: row.id,
        part: row.part,
        mime: row.mime,
        startedAt: row.started_at,
        durationMs: row.duration_ms,
        bytes: row.bytes,
        finished: !!row.finished,
      };
    });
  }

  file(evaluationId: string, id: string): { path: string; mime: string } {
    const row = this.row(evaluationId, id);
    if (!row || !existsSync(this.path(row))) throw new AppError(404, 'Grabación no encontrada.');
    return { path: this.path(row), mime: row.mime };
  }

  /** Files of an evaluation that retention deleted (its rows went with it). */
  remove(evaluationId: string) {
    if (!/^[0-9a-f-]{36}$/i.test(evaluationId)) return;
    rmSync(join(this.dir, evaluationId), { recursive: true, force: true });
  }
}
