import type { ClinicalReport } from './clinical';
import type { ProtocolExecution, ProtocolResult } from './protocol';
import type { SpeechRecord } from './speech';
import type { TimelineSegment, VoiceProfile } from './voice';
import { z } from 'zod';

export const difficultyKeys = [
  'comunicacion',
  'cognicion',
  'audicion',
  'motricidad',
  'fatiga',
] as const;
export const adaptations = [
  'Tiempo de respuesta ampliado',
  'Repetir instrucciones autorizadas',
  'Apoyo visual autorizado',
  'Intervención de la terapeuta',
] as const;
export const patientInput = z
  .object({
    code: z
      .string()
      .trim()
      .min(2)
      .max(32)
      .regex(/^[A-Za-z0-9_-]+$/, 'Utiliza letras, números, guiones o guiones bajos.'),
    alias: z.string().trim().min(2).max(70),
    ageRange: z.enum(['No indicado', '18–39', '40–59', '60–79', '80 o más']),
    context: z.string().trim().max(800),
    observations: z.string().trim().max(2000),
    difficulties: z.array(z.enum(difficultyKeys)).max(5),
    adaptations: z.array(z.enum(adaptations)).max(4),
  })
  .strict();
export type PatientInput = z.infer<typeof patientInput>;
export type Patient = PatientInput & {
  id: string;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
};
export type EvaluationStatus =
  'active' | 'paused' | 'error' | 'completed' | 'cancelled' | 'interrupted';
export type AssistantState =
  | 'inactive'
  | 'listening'
  | 'processing'
  | 'speaking'
  | 'paused'
  | 'ended'
  | 'error'
  | 'disconnected';
export type ConversationMode = 'mock' | 'pipecat';
export type CaptureState = 'off' | 'ready' | 'on' | 'error';
export type PlaybackState = 'idle' | 'playing';
export type MessageStatus = 'streaming' | 'complete' | 'interrupted';
export type Message = {
  id: string;
  role: 'assistant' | 'patient';
  text: string;
  at: string;
  turnId?: string;
  /** Assistant replies only. Absent means a plain, complete text message. */
  status?: MessageStatus;
  /** The text is complete but its audio was cut before the browser confirmed it was played. */
  audioInterrupted?: boolean;
  /** The text stays in the chat but its audio was never delivered; the code names the technical cause. */
  audioFailure?: 'tts' | 'connection' | 'timeout' | 'rejected' | 'not_confirmed';
  /** Patient turns only: the voice service heard another voice than the patient's (all of it, or part of it). */
  speaker?: 'other' | 'mixed';
};
export type Scale = {
  id: string;
  version: string;
  title: string;
  description: string;
  mode: 'simulation' | 'clinical' | 'protocol';
  enabled: boolean;
  protocol: string | null;
  strictMode?: boolean;
  protocolVersion?: string;
};
export type Evaluation = {
  id: string;
  patientId: string;
  patientAlias: string;
  patientCode: string;
  therapist: string;
  scaleId: string;
  scaleTitle: string;
  scaleVersion: string;
  status: EvaluationStatus;
  assistantState: AssistantState;
  startedAt: string;
  endedAt: string | null;
  durationSeconds: number;
  notes: string;
  storeTranscript: boolean;
  /** Audio recording authorized when the evaluation started (absent: evaluations from before recordings existed). */
  recordAudio?: boolean;
  messages: Message[];
  /** Messages older than the published window: «stored» can be paged in, «discarded» were never persisted (transcripts not authorized). */
  earlierMessages?: 'stored' | 'discarded' | null;
  promptVersion: string;
  result: ProtocolResult | null;
  revision: number;
  conversationMode?: ConversationMode;
  transportVersion?: 'pcm-v1';
  captureState?: CaptureState;
  playbackState?: PlaybackState;
  /** Guided protocol state (protocol scales only). Codes and timings, never audio. */
  protocolExecution?: ProtocolExecution;
  /** Clinical report of a closed evaluation: a draft the clinician reviews, then signs into a final version. */
  clinicalReport?: ClinicalReport;
  /** How the person spoke, turn by turn: numbers measured by the voice service, never audio or words. */
  speech?: SpeechRecord;
  /** Learning the patient's voice (SPEAKER_SEPARATION) while the session runs; absent when the service does not do it. */
  voiceProfile?: VoiceProfile;
  /** The Python process that created the voice session is gone: this conversation can never continue or be confirmed closed. */
  continuityLost?: boolean;
  /** Present while a close is unconfirmed: «pending» until the voice service acknowledges, «failed» if it could not. */
  closure?: {
    state: 'pending' | 'failed';
    action: 'complete' | 'cancel' | 'interrupt';
    at: string;
    /** True when the service could not prove the voice pipeline stopped: only a service restart clears it. */
    requiresRestart: boolean;
    message: string;
    /** Why it failed, so the instruction matches the cause: the network, the service, or a restart of this process. */
    cause?: 'network' | 'service_cancel' | 'service_state' | 'process_restart' | 'service_restarted';
    /** Frozen candidate summary kept for diagnosis; it is never a confirmed result. */
    candidate?: ProtocolResult | null;
  };
};
export type Settings = {
  storeTranscripts: boolean;
  /** Days a closed evaluation is kept; null keeps everything indefinitely (the default). */
  retentionDays: number | null;
  transcriptPolicy?: number;
  retentionPolicy?: number;
  /** Allows recording the audio of voice sessions; absent counts as allowed (the default). */
  recordAudio?: boolean;
};

/** One continuous recording of a voice session (each activation of the voice is one part). */
export type RecordingPart = {
  id: string;
  part: number;
  mime: string;
  startedAt: string;
  durationMs: number | null;
  bytes: number;
  /** False when the browser never confirmed the end (closed tab, lost connection): playable up to the last piece. */
  finished: boolean;
  /** Whose voice each speech segment was, on this recording's clock; absent when it was not aligned. */
  timeline?: TimelineSegment[];
};
export type User = { id: string; username: string; name: string; role: 'therapist' };
export type Audit = { id: string; at: string; actor: string; action: string; entityId: string };
export const terminal = (status: EvaluationStatus) =>
  ['completed', 'cancelled', 'interrupted'].includes(status);
export class AppError extends Error {
  constructor(
    public status: number,
    message: string,
    public extra?: Record<string, unknown>,
  ) {
    super(message);
  }
}
export const labels: Record<EvaluationStatus, string> = {
  active: 'En curso',
  paused: 'Pausada',
  error: 'Requiere atención',
  completed: 'Finalizada',
  cancelled: 'Cancelada',
  interrupted: 'Interrumpida',
};
