import { z } from 'zod';

/**
 * Whose voice each stretch of speech was: the voice service learns the patient's voice from their first answers
 * and labels every segment. The voiceprint itself never leaves that service (it lives in its memory only):
 * what reaches Node, and is kept, are labels, times and similarity scores.
 */
export const voiceLabel = z.enum(['patient', 'other', 'uncertain', 'unknown']);
export type VoiceLabel = z.infer<typeof voiceLabel>;
/** One logical turn: all of it another voice, another voice inside it (`mixed`), the patient's, or not sure. */
export const turnSpeaker = z.enum(['patient', 'other', 'mixed', 'uncertain']);
export type TurnSpeaker = z.infer<typeof turnSpeaker>;

const ms = z.number().int().min(0).max(86_400_000);
export const voiceSpan = z.object({ startMs: ms, endMs: ms, label: voiceLabel }).strict();
export type VoiceSpan = z.infer<typeof voiceSpan>;

export const voiceProfileSnapshot = z
  .object({
    state: z.enum(['off', 'learning', 'learned']),
    /** Speech gathered to learn the voice, and how much is needed. */
    speechMs: ms,
    targetMs: ms,
    /** Several voices were heard while learning and none held most of the speech yet. */
    mixed: z.boolean(),
    /** Times the voice was learned again because the answers stopped matching it. */
    relearned: z.number().int().min(0).max(10_000),
  })
  .strict();
export type VoiceProfileSnapshot = z.infer<typeof voiceProfileSnapshot>;
/** Published with the evaluation while the session runs (the therapist's console shows it). */
export type VoiceProfile = VoiceProfileSnapshot & { at: string };

/** One speech segment on the clock of a recording. `spans` split a long segment where the voice changes. */
export type TimelineSegment = {
  startMs: number;
  endMs: number;
  label: VoiceLabel;
  score: number | null;
  /** The patient and another voice both speak inside the segment (overlap or a hand-over). */
  mixed: boolean;
  spans: VoiceSpan[];
};

export const RECORDING_TRACKS = ['paciente', 'asistente', 'resto'] as const;
export type RecordingTrack = (typeof RECORDING_TRACKS)[number];

/** Labels that count as the patient's voice in the patient's track: an unsure or unjudged segment is kept there. */
export const patientSide = (label: VoiceLabel) => label !== 'other';

/** The stretches of a recording that are the patient's voice, in milliseconds, merged and sorted. */
export function patientSpans(timeline: TimelineSegment[]): Array<{ startMs: number; endMs: number }> {
  const raw: Array<{ startMs: number; endMs: number }> = [];
  for (const s of timeline) {
    if (s.spans.length) {
      for (const p of s.spans) if (patientSide(p.label) && p.endMs > p.startMs) raw.push({ startMs: p.startMs, endMs: p.endMs });
    } else if (patientSide(s.label) && s.endMs > s.startMs) raw.push({ startMs: s.startMs, endMs: s.endMs });
  }
  raw.sort((a, b) => a.startMs - b.startMs);
  const out: Array<{ startMs: number; endMs: number }> = [];
  for (const r of raw) {
    const last = out[out.length - 1];
    if (last && r.startMs <= last.endMs) last.endMs = Math.max(last.endMs, r.endMs);
    else out.push({ ...r });
  }
  return out;
}
