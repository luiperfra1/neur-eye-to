import type { DifficultyMarker, SpeechSummary, TextMeasures } from '../../shared/speech';

/**
 * Live screening of speech difficulties, turn by turn, from how the person speaks rather than from what they say.
 * It decides nothing clinical: it only tells the session to listen with more tolerance and the therapist why.
 *
 * Markers of how the voice sounds (references in docs/speech-indicators.md):
 * - `slow_modulation`: the envelope modulation spectrum (Liss et al. 2010) keeps most of its energy below 3 Hz.
 *   Dysarthric speech loses the syllabic (≈ 4 Hz) rhythm; it was the strongest acoustic predictor of how easily
 *   Spanish speakers with dysarthria are understood (Moya-Galé et al. 2023).
 * - `slow_rate`: articulation rate far below any healthy speaker, from the transcript's syllables over the time
 *   spent speaking, or from the voiced nuclei in the signal when there is no usable transcript (Illner et al. 2022).
 * - `fast_rate`: rushed speech, 8.5 syllables or more per second of articulation in an answer with 1.5 s of
 *   articulation or more (Spanish is spoken at about 7.8 syllables per second, Pellegrino et al. 2011; in Parkinson's
 *   disease speech may speed up as it goes on, Skodda & Schlegel 2008, and repeated movements of the mouth rush,
 *   oral festination, Moreau et al. 2007). Shorter answers are not judged: where the first and last sounds are cut
 *   moves their rate by a fifth or more.
 * - `sound_repetition`: a sound, syllable or word said three times or more in a row (stuttering-like iterations or
 *   palilalia, Benke et al. 2000), heard by the voice service or written by the recognizer («ca casa», «t-t-tengo»).
 *   An emphatic «no, no, no» in the transcript explains what the voice service heard.
 * - `long_pause`: a pause of 1.5 s or more inside a short, non-memory answer.
 * Markers of how the recognizer coped, which only support the others:
 * - `low_confidence`: Whisper was unsure of what it wrote.
 * - `unintelligible`: the person spoke (voiced audio) and nothing usable came out of it.
 *
 * Thresholds were set on real sessions (a patient with dysarthria against the synthetic voice and a fluent speaker
 * with aphasia) and sit well outside healthy speech; they are provisional until validated with more recordings.
 */
export const DIFFICULTY_LIMITS = {
  /** Share of modulation energy below 3 Hz: 0.85–0.91 dysarthric, ≤ 0.78 synthetic voice, ≤ 0.69 fluent aphasia. */
  emsSlow: 0.82,
  emsMinMs: 1000,
  /** Syllables per second of articulation with three or more syllables (healthy Spanish speech is well above 4). */
  textRate: 2.5,
  /** One or two syllables stretched this long each (a single «tres» over 1.3 s). */
  slowSyllableMs: 700,
  /** Voiced nuclei per second when the transcript cannot be used: ≤ 3.0 dysarthric, ≥ 3.7 synthetic voice. */
  nucleiRate: 3.2,
  nucleiMin: 4,
  nucleiMinMs: 1200,
  /** Rushed speech: syllables per second of articulation (synthetic Spanish: ≤ 8.1 at a normal pace, ≥ 8.2 rushed). */
  fastRate: 8.5,
  fastMinSyllables: 8,
  /** All rushed synthetic answers had 1.5 s of articulation or more; a real 1.3 s phrase read 9.5 or 7.7 syl/s by its cut. */
  fastMinMs: 1500,
  longPauseMs: 1500,
  asrLogprob: -1.0,
  /** Points needed to switch on: each turn gives at most two, and at least one must come from the voice itself. */
  trigger: 2,
} as const;

export type { DifficultyMarker };
const VOICE: ReadonlySet<DifficultyMarker> = new Set(['slow_modulation', 'slow_rate', 'fast_rate', 'sound_repetition', 'long_pause']);

/** Iterations in one turn: what the recognizer wrote, or what the voice service heard beyond the emphatic doubles. */
export function turnRepetitions(acoustic: SpeechSummary, text: TextMeasures | null): number {
  const written = (text?.partWords ?? 0) + (text?.iterations ?? 0);
  const heard = Math.max(0, (acoustic.repeats ?? 0) - (text?.emphatic ?? 0));
  return Math.max(written, heard);
}

/** Answer long enough to judge its pace, and whether it was rushed. Null when it cannot be judged. */
export function rushed(acoustic: SpeechSummary, text: TextMeasures | null): boolean | null {
  const L = DIFFICULTY_LIMITS;
  if (!text || text.syllables < L.fastMinSyllables || acoustic.articulationMs < L.fastMinMs) return null;
  return text.syllables / (acoustic.articulationMs / 1000) >= L.fastRate;
}

export type TurnContext = {
  acoustic: SpeechSummary;
  text: TextMeasures | null;
  /** The recognizer wrote something (the text may still be left out: another voice spoke in the turn). */
  transcribed?: boolean;
  /** Short answer to a question that is not testing memory: there a long pause is not searching. */
  shortAnswer: boolean;
};

/** Markers of one turn. A turn with no voice in it says nothing about speech. */
export function turnMarkers({ acoustic: a, text, transcribed, shortAnswer }: TurnContext): DifficultyMarker[] {
  if (!a.voicedSegments || !a.articulationMs) return [];
  const out: DifficultyMarker[] = [];
  const L = DIFFICULTY_LIMITS;
  if ((a.emsMs ?? 0) >= L.emsMinMs && a.emsSlow != null && a.emsSlow >= L.emsSlow) out.push('slow_modulation');
  const seconds = a.articulationMs / 1000;
  const syllables = text?.syllables ?? 0;
  const slow =
    syllables >= 3
      ? syllables / seconds < L.textRate
      : syllables > 0
        ? a.articulationMs / syllables >= L.slowSyllableMs
        : (a.nuclei ?? 0) >= L.nucleiMin && a.articulationMs >= L.nucleiMinMs && (a.nuclei ?? 0) / seconds < L.nucleiRate;
  if (slow) out.push('slow_rate');
  if (rushed(a, text)) out.push('fast_rate');
  if (turnRepetitions(a, text) > 0) out.push('sound_repetition');
  if (shortAnswer && a.pauseMaxMs >= L.longPauseMs) out.push('long_pause');
  if (text && a.asrLogprob !== null && a.asrLogprob <= L.asrLogprob) out.push('low_confidence');
  if (!text && !transcribed && a.speechMs >= 300) out.push('unintelligible');
  return out;
}

/** Collects markers over the session and says once when they are enough to adapt the listening. */
export class DifficultyMonitor {
  private turns = new Map<string, Set<DifficultyMarker>>();
  private fired = false;
  /** Adds markers to a turn (the same turn may get more once it is interpreted). True the first time it is enough. */
  add(turnId: string, markers: DifficultyMarker[]): boolean {
    if (!markers.length) return false;
    const set = this.turns.get(turnId) ?? new Set<DifficultyMarker>();
    for (const m of markers) set.add(m);
    this.turns.set(turnId, set);
    if (this.turns.size > 200) this.turns.delete(this.turns.keys().next().value!);
    if (this.fired) return false;
    let points = 0;
    let voice = false;
    for (const s of this.turns.values()) {
      points += Math.min(2, s.size);
      voice ||= [...s].some((m) => VOICE.has(m));
    }
    if (points >= DIFFICULTY_LIMITS.trigger && voice) this.fired = true;
    return this.fired;
  }
  /** What was heard, most frequent first, for the therapist and the record. */
  reasons(): DifficultyMarker[] {
    const counts = new Map<DifficultyMarker, number>();
    for (const s of this.turns.values()) for (const m of s) counts.set(m, (counts.get(m) ?? 0) + 1);
    return [...counts].sort((a, b) => b[1] - a[1]).map(([m]) => m);
  }
  /** The therapist switched the adaptation off: start counting again from nothing. */
  reset() {
    this.turns.clear();
    this.fired = false;
  }
}
