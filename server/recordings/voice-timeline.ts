import type { Store } from '../database';
import type { TimelineSegment, VoiceLabel, VoiceSpan } from '../../shared/voice';

/** Segments kept per evaluation: far above a long session (one per answer, a few hundred). */
const MAX_SEGMENTS = 20_000;

type SegmentRow = {
  connection_id: string;
  segment: number;
  start_ms: number;
  end_ms: number;
  label: string;
  score: number | null;
  mixed: number;
  spans: string;
};

/**
 * Where the patient's voice and other voices are in each recording.
 *
 * The voice service times every speech segment on the audio of its media connection (milliseconds since the first
 * sample that connection received) and says whose voice it was. The browser tells, for each recording, the
 * recording time of that first sample (`recording.align`). Both are kept here, so a recording's timeline is
 * the segments of its connection moved by that offset. Labels, times and scores only: no audio, no voiceprint.
 * Kept only when the evaluation records audio, and deleted with it.
 */
export class VoiceTimeline {
  constructor(private store: Store) {}

  /** The recording `recordingId` began `pcmOffsetMs` before the first sample sent on connection `connectionId`. */
  link(evaluationId: string, recordingId: string, connectionId: string, pcmOffsetMs: number, now = new Date()) {
    this.store.db
      .prepare(
        'INSERT INTO recording_links (recording_id,evaluation_id,connection_id,pcm_offset_ms,created_at) VALUES (?,?,?,?,?) ON CONFLICT(recording_id) DO NOTHING',
      )
      .run(recordingId, evaluationId, connectionId, Math.round(pcmOffsetMs), now.toISOString());
  }

  /** A segment, or a new label for one already kept (the voice was learned from it). */
  segment(
    evaluationId: string,
    s: { connectionId: string; segment: number; startMs: number; endMs: number; label: VoiceLabel; score: number | null; mixed: boolean; spans: VoiceSpan[] },
  ) {
    const count = Number(
      (this.store.db.prepare('SELECT COUNT(*) AS n FROM voice_segments WHERE evaluation_id=?').get(evaluationId) as { n: number }).n,
    );
    const exists = this.store.db
      .prepare('SELECT 1 FROM voice_segments WHERE evaluation_id=? AND connection_id=? AND segment=?')
      .get(evaluationId, s.connectionId, s.segment);
    if (!exists && count >= MAX_SEGMENTS) return;
    this.store.db
      .prepare(
        `INSERT INTO voice_segments (evaluation_id,connection_id,segment,start_ms,end_ms,label,score,mixed,spans) VALUES (?,?,?,?,?,?,?,?,?)
         ON CONFLICT(evaluation_id,connection_id,segment) DO UPDATE SET start_ms=excluded.start_ms, end_ms=excluded.end_ms,
           label=excluded.label, score=excluded.score, mixed=excluded.mixed,
           spans=CASE WHEN excluded.spans='[]' AND excluded.label=voice_segments.label THEN voice_segments.spans ELSE excluded.spans END`,
      )
      .run(evaluationId, s.connectionId, s.segment, s.startMs, s.endMs, s.label, s.score, s.mixed ? 1 : 0, JSON.stringify(s.spans));
  }

  /** The segments of one recording on its own clock, in order; null when it was never aligned or has no segments. */
  forRecording(evaluationId: string, recordingId: string): TimelineSegment[] | null {
    const link = this.store.db
      .prepare('SELECT connection_id, pcm_offset_ms FROM recording_links WHERE evaluation_id=? AND recording_id=?')
      .get(evaluationId, recordingId) as { connection_id: string; pcm_offset_ms: number } | undefined;
    if (!link) return null;
    const offset = Number(link.pcm_offset_ms);
    const rows = this.store.db
      .prepare('SELECT * FROM voice_segments WHERE evaluation_id=? AND connection_id=? ORDER BY start_ms, segment')
      .all(evaluationId, link.connection_id) as unknown as SegmentRow[];
    // Aligned but never judged (separation off in the service): nothing to split the recording by.
    if (!rows.length) return null;
    const shift = (ms: number) => Math.max(0, Math.round(ms + offset));
    return rows.map((r) => ({
      startMs: shift(r.start_ms),
      endMs: shift(r.end_ms),
      label: r.label as VoiceLabel,
      score: r.score === null ? null : Number(r.score),
      mixed: !!r.mixed,
      spans: (JSON.parse(r.spans) as VoiceSpan[]).map((p) => ({ ...p, startMs: shift(p.startMs), endMs: shift(p.endMs) })),
    }));
  }
}
