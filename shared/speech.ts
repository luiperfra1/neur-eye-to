import { z } from 'zod';

/**
 * How the person spoke in one logical turn, as the voice service measures it: numbers only, never audio,
 * never words. Times in milliseconds; F0 variability in semitones; levels in dB.
 */
const count = z.number().int().min(0).max(100_000);
const ms = z.number().int().min(0).max(3_600_000);
export const speechSummary = z
  .object({
    v: z.literal(1),
    /** VAD segments of the turn, those with measurable voice, and those Whisper turned into text. */
    segments: count,
    voicedSegments: count,
    transcribedSegments: count,
    /** From the first to the last speech of the turn, pauses included. */
    speechMs: ms,
    /** Speaking time without the pauses (≥ 250 ms). */
    articulationMs: ms,
    pauses: count,
    pauseMs: ms,
    pauseMaxMs: ms,
    /** Pauses of 2 s or more. */
    longPauses: count,
    /** From the end of what the assistant said (as the browser played it) to the start of the answer. */
    latencyMs: z.number().int().min(0).max(60_000).nullable(),
    /** The person started while the assistant was still speaking. */
    overlap: z.boolean(),
    f0Frames: count,
    f0SdSt: z.number().min(0).max(48).nullable(),
    hnrDb: z.number().min(-30).max(80).nullable(),
    levelFrames: count,
    levelSdDb: z.number().min(0).max(120).nullable(),
    snrDb: z.number().min(-30).max(160).nullable(),
    /** Mean log-probability of Whisper's kept segments: how sure the recognizer was. */
    asrLogprob: z.number().min(-30).max(1).nullable(),
    /** Voiced syllable nuclei found in the signal (de Jong & Wempe 2009): a rate that needs no transcript. */
    nuclei: count.optional(),
    /** Envelope modulation spectrum (Liss et al. 2010): speech span measured and the share of its energy in the
     * slow (0.5–3 Hz), syllabic (3–6 Hz) and fast (6–10 Hz) bands. Absent from services that predate it. */
    emsMs: ms.optional(),
    emsSlow: z.number().min(0).max(1).nullable().optional(),
    emsSyllabic: z.number().min(0).max(1).nullable().optional(),
    emsFast: z.number().min(0).max(1).nullable().optional(),
    /** Places where a sound, syllable or short word was said three times or more in a row, and how long they
     * lasted together (the recognizer tends to leave these iterations out of the text). */
    repeats: count.optional(),
    repeatMs: ms.optional(),
  })
  .strict();
export type SpeechSummary = z.infer<typeof speechSummary>;

/** What the live screening heard in how the person speaks (server/speech/difficulty.ts). */
export type DifficultyMarker =
  | 'slow_modulation'
  | 'slow_rate'
  | 'fast_rate'
  | 'sound_repetition'
  | 'long_pause'
  | 'low_confidence'
  | 'unintelligible';
export const DIFFICULTY_MARKER_LABEL: Record<DifficultyMarker, string> = {
  slow_modulation: 'ritmo del habla alterado',
  slow_rate: 'habla muy lenta',
  fast_rate: 'habla muy rápida',
  sound_repetition: 'repite sonidos, sílabas o palabras',
  long_pause: 'pausas largas al responder',
  low_confidence: 'voz difícil de reconocer',
  unintelligible: 'respuestas que no se entienden',
};

/** Counts taken from the transcript when the turn arrives; the words themselves are never stored here. */
export type TextMeasures = {
  words: number;
  syllables: number;
  fillers: number;
  /** The same word twice in a row, emphatic doubles («no, no», «sí, sí») excluded. */
  repetitions: number;
  /** A fragment followed by the word it begins («ca casa», «t-t-tengo»). Absent before it was counted. */
  partWords?: number;
  /** A word or a phrase of two or three words said three times or more in a row («la mesa la mesa la mesa»). */
  iterations?: number;
  /** Emphatic doubles («no, no», «sí, sí»): they explain a repetition the voice service hears. */
  emphatic?: number;
};

export type SpeechTurn = {
  /** Step where the turn began (null outside a guided protocol). */
  nodeId: string | null;
  nodeType: 'question' | 'pain' | 'motor' | null;
  answerLength: 'short' | 'open' | null;
  /** Memory or recall question: the time to answer includes searching the memory. */
  memory: boolean;
  at: string;
  /** False when the voice could not be turned into text (the turn closed empty). */
  transcribed: boolean;
  acoustic: SpeechSummary;
  /** Null when there was no text, or when another voice spoke in the turn (its words would count as the patient's). */
  text: TextMeasures | null;
  /** Another voice spoke inside this turn: the numbers are the patient's segments only, the text is not counted. */
  otherVoice?: boolean;
};

/** Every number needed for the speech indicators of an evaluation. Kept with the evaluation, not with the transcript. */
export type SpeechRecord = {
  schemaVersion: 1;
  turns: SpeechTurn[];
  /** Turns not kept beyond the limit. */
  dropped: number;
  /** Moving-average type-token ratio over the open answers, accumulated turn by turn (the words stay in memory only). */
  lexical: { window: number; windows: number; ttrSum: number; tokens: number };
  /** Transcripts spoken entirely in another voice than the patient's (ids only): left out of every speech measure. */
  otherVoice?: string[];
};
