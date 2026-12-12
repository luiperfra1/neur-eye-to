import { z } from 'zod';
import { speechSummary } from '../../shared/speech';
import { turnSpeaker, voiceLabel, voiceProfileSnapshot, voiceSpan } from '../../shared/voice';

export const PCM = {
  version: 'pcm-v1',
  inputRate: 16000,
  outputRate: 24000,
  frameBytes: 640,
  maxMessageBytes: 65536,
  maxInputBytesPerSecond: 40 * 1024,
  maxOutputBacklogBytes: 256 * 1024,
} as const;

const opaqueId = z.string().regex(/^[A-Za-z0-9_.:-]{1,80}$/);
const generation = z.number().int().min(0).max(1_000_000);
const errorCode = z.string().regex(/^[A-Z][A-Z0-9_]{2,40}$/);
const text = z.string().max(8000);

// Messages Python -> Node on the private WebSocket. Audio travels as binary frames, never JSON.
const base = { version: z.literal(1), generation };
export const internalEvent = z.discriminatedUnion('type', [
  // Private handshake: the pipeline is built and the transport is up. Never forwarded to the browser.
  z.object({ ...base, type: z.literal('media.ready'), connectionId: opaqueId, instanceId: opaqueId }).strict(),
  z
    .object({
      ...base,
      type: z.literal('patient.transcript'),
      eventId: opaqueId,
      turnId: opaqueId,
      /** Logical input turn this text closes; the same identity started and will close it. */
      inputTurnId: opaqueId,
      text: text.min(1),
      confidence: z.number().min(0).max(1).optional(),
      /** How the turn was spoken: numbers only (SPEECH_FEATURES in the voice service). */
      speech: speechSummary.optional(),
      /** Whose voice the turn was (SPEAKER_SEPARATION), once the patient's voice is learned. */
      speaker: turnSpeaker.optional(),
    })
    .strict(),
  // The person began to speak; carries no content, only lets Node bind the transcript to a step.
  z.object({ ...base, type: z.literal('patient.speech_started'), inputTurnId: opaqueId }).strict(),
  // Voice activity ended for this logical turn; the transcript (or an empty end) is still expected.
  z.object({ ...base, type: z.literal('patient.speech_stopped'), inputTurnId: opaqueId }).strict(),
  z
    .object({
      ...base,
      type: z.literal('patient.turn_empty'),
      inputTurnId: opaqueId,
      speech: speechSummary.optional(),
      speaker: turnSpeaker.optional(),
    })
    .strict(),
  // Whose voice one speech segment was, and where it lies in this media connection's audio (ms since its first
  // sample). Sent again when the label changes (the voice was learned from it). Never the voiceprint.
  z
    .object({
      ...base,
      type: z.literal('patient.voice_segment'),
      connectionId: opaqueId,
      segment: z.number().int().min(0).max(10_000_000),
      startMs: z.number().int().min(0).max(86_400_000),
      endMs: z.number().int().min(0).max(86_400_000),
      label: voiceLabel,
      score: z.number().min(-1).max(1).nullable(),
      mixed: z.boolean(),
      spans: z.array(voiceSpan).max(64),
    })
    .strict(),
  // Learning the patient's voice: its state for the console.
  z.object({ ...base, type: z.literal('voice.profile'), ...voiceProfileSnapshot.shape }).strict(),
  z
    .object({
      ...base,
      type: z.literal('assistant.final'),
      eventId: opaqueId,
      turnId: opaqueId,
      text: text.min(1),
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal('assistant.state'),
      state: z.enum(['listening', 'processing', 'speaking']),
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal('assistant.delta'),
      turnId: opaqueId,
      text: z.string().max(2000),
      // Timing metadata (identifiers and epoch milliseconds, never content).
      deltaSeq: z.number().int().min(0).max(1_000_000).optional(),
      tokenAt: z.number().int().min(0).optional(),
      emitAt: z.number().int().min(0).optional(),
    })
    .strict(),
  // The text of this turn stops here (or only its audio was cut when textComplete is true).
  z
    .object({
      ...base,
      type: z.literal('assistant.interrupted'),
      turnId: opaqueId,
      textComplete: z.boolean(),
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal('playback.begin'),
      turnId: opaqueId,
      utteranceId: opaqueId,
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal('playback.end'),
      turnId: opaqueId,
      utteranceId: opaqueId,
    })
    .strict(),
  z
    .object({ ...base, type: z.literal('playback.clear'), utteranceId: opaqueId.optional() })
    .strict(),
  z.object({ ...base, type: z.literal('service.error'), code: errorCode }).strict(),
]);
export type InternalEvent = z.infer<typeof internalEvent>;

// Browser -> Node. Evaluation controls always use authenticated HTTP, never this socket.
export const clientMessage = z.discriminatedUnion('type', [
  z
    .object({
      version: z.literal(1),
      type: z.literal('playback.drained'),
      generation,
      utteranceId: opaqueId,
    })
    .strict(),
  z.object({ version: z.literal(1), type: z.literal('heartbeat') }).strict(),
  // Where this activation's recording stands against the audio sent on this socket: the recording time of the
  // first PCM sample. With it, the speech segments the voice service times can be placed on the recording.
  z
    .object({
      version: z.literal(1),
      type: z.literal('recording.align'),
      recordingId: z.string().uuid(),
      pcmOffsetMs: z.number().int().min(-10_000).max(600_000),
    })
    .strict(),
]);
export type ClientMessage = z.infer<typeof clientMessage>;

// Node -> browser envelope: version, evaluationId and a monotonic seq are added by the gateway.
export type PublicMessage =
  | { type: 'media.ready'; generation: number; inputRate: number; outputRate: number }
  | { type: 'media.error'; generation: number; code: string }
  | {
      type: 'assistant.delta';
      generation: number;
      turnId: string;
      text: string;
      deltaSeq?: number;
      tokenAt?: number;
      emitAt?: number;
      nodeAt: number;
    }
  | { type: 'playback.begin'; generation: number; turnId: string; utteranceId: string }
  | { type: 'playback.end'; generation: number; turnId: string; utteranceId: string }
  | { type: 'playback.clear'; generation: number; utteranceId?: string };

// REST responses from the private Python service.
/** `instanceId` identifies the Python process that holds the in-memory session; any other process cannot continue it. */
export const sessionCreated = z.object({ ready: z.literal(true), generation, instanceId: opaqueId }).strict();
export const INSTANCE_HEADER = 'x-service-instance';
export const controlAck = z
  .object({
    requestId: opaqueId,
    generation,
    action: z.enum(['pause', 'resume', 'stop', 'interrupt-output']),
    ack: z.literal(true),
  })
  .strict();
export const detachAck = z
  .object({ requestId: opaqueId, generation, connectionId: opaqueId, ack: z.literal(true) })
  .strict();
export const voiceProfileAck = z
  .object({ requestId: opaqueId, generation, ...voiceProfileSnapshot.shape })
  .strict();
export const turnResult = z.union([
  z.object({ requestId: opaqueId, turnId: opaqueId, generation, text: text.min(1) }).strict(),
  // With media attached the answer is produced by the voice pipeline and arrives as assistant.final.
  z
    .object({ requestId: opaqueId, turnId: opaqueId, generation, accepted: z.literal(true) })
    .strict(),
]);
export const speakAck = z
  .object({ requestId: opaqueId, generation, utteranceId: opaqueId, accepted: z.literal(true) })
  .strict();
export const bridgeAck = z
  .object({ requestId: opaqueId, generation, executionId: opaqueId, transition: z.string().max(260).nullable() })
  .strict();
export const assistAck = z
  .object({
    requestId: opaqueId,
    generation,
    executionId: opaqueId,
    visitId: opaqueId,
    taskEpoch: z.number().int().min(0),
    reply: z.string().max(900).nullable(),
  })
  .strict();
export const answerProposal = z
  .object({
    requestId: opaqueId,
    generation,
    transcriptId: opaqueId,
    executionId: opaqueId,
    visitId: opaqueId,
    taskEpoch: z.number().int().min(0),
    taskId: opaqueId,
    intent: z.enum([
      'answer',
      'repeat_requested',
      'completion_claimed',
      'control_attempt',
      'withdrawal',
      'unclear',
    ]),
    answerCode: z.string().max(80).nullable(),
    numericValue: z.number().nullable(),
    needsReview: z.boolean(),
    /** `technical_error`: the model broke the contract, which says nothing about the person. `unresolved`: it could not tell. */
    status: z.enum(['ok', 'unresolved', 'technical_error']),
    act: z.enum(['none', 'question', 'clarification', 'comment', 'incoherent', 'greeting', 'identity', 'courtesy', 'repetition', 'time', 'hint', 'control', 'withdrawal']),
    candidate: z.enum(['none', 'valid', 'invalid_format']),
    /** Optional natural spoken reply produced in the same LLM pass when strictMode is false. */
    reply: z.string().max(900).nullable().optional(),
  })
  .strict();
export const serviceErrorBody = z.object({ code: errorCode }).passthrough();
