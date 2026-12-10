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
  })
  .strict();
export type SpeechSummary = z.infer<typeof speechSummary>;

/** Counts taken from the transcript when the turn arrives; the words themselves are never stored here. */
export type TextMeasures = { words: number; syllables: number; fillers: number; repetitions: number };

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
  text: TextMeasures | null;
};

/** Every number needed for the speech indicators of an evaluation. Kept with the evaluation, not with the transcript. */
export type SpeechRecord = {
  schemaVersion: 1;
  turns: SpeechTurn[];
  /** Turns not kept beyond the limit. */
  dropped: number;
  /** Moving-average type-token ratio over the open answers, accumulated turn by turn (the words stay in memory only). */
  lexical: { window: number; windows: number; ttrSum: number; tokens: number };
};
