import type { AssistantState } from '../../shared/domain';
import type { SpeechSummary } from '../../shared/speech';
import type { TurnSpeaker, VoiceLabel, VoiceProfileSnapshot, VoiceSpan } from '../../shared/voice';
import type { PromptBundle } from '../prompts';

export type AdapterEvent =
  | { type: 'state'; state: AssistantState }
  | { type: 'message'; text: string; eventId?: string; turnId?: string; generation?: number }
  | {
      type: 'patient-transcript';
      eventId: string;
      turnId: string;
      /** Identity of the logical input turn: a transcript or an empty end only ever refers to its own turn. */
      inputTurnId: string;
      generation: number;
      text: string;
      confidence?: number;
      /** How the turn was spoken (numbers only), when the voice service measures it. */
      speech?: SpeechSummary;
      /** Whose voice the turn was, once the voice service has learned the patient's. */
      speaker?: TurnSpeaker;
    }
  | {
      type: 'delta';
      turnId: string;
      generation: number;
      text: string;
    }
  | { type: 'speech-started'; generation: number; inputTurnId: string }
  | { type: 'speech-stopped'; generation: number; inputTurnId: string }
  | { type: 'turn-empty'; generation: number; inputTurnId: string; speech?: SpeechSummary; speaker?: TurnSpeaker }
  /** Whose voice one speech segment was, on the clock of one media connection's audio. */
  | {
      type: 'voice-segment';
      generation: number;
      connectionId: string;
      segment: number;
      startMs: number;
      endMs: number;
      label: VoiceLabel;
      score: number | null;
      mixed: boolean;
      spans: VoiceSpan[];
    }
  | ({ type: 'voice-profile'; generation: number } & VoiceProfileSnapshot)
  /** Python's playback of an utterance began / finished sending audio (not yet «heard»: that is the browser drain). */
  | { type: 'playback'; phase: 'begin' | 'end'; generation: number; utteranceId: string }
  | { type: 'interrupted'; turnId: string; generation: number; textComplete: boolean }
  | { type: 'error'; code: string };
export interface ConversationAdapter {
  /** Real adapters prepare heavy resources; Sessions then does not block the HTTP start on them. */
  readonly deferInitialization?: boolean;
  initialize(context: PromptBundle, emit: (event: AdapterEvent) => void): Promise<void>;
  send(text: string, turnId?: string): Promise<void>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  reconnect(): Promise<void>;
  stop(): Promise<void>;
  simulateFailure?(): Promise<void>;
}
export type AdapterFactory = () => ConversationAdapter;

/** Ephemeral media events relayed to the browser. They are never persisted or published over SSE. */
export type MediaEvent =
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
export type MediaSink = {
  audio(chunk: Buffer): void;
  event(event: MediaEvent): void;
  /** The adapter lost or closed the media channel; the sink must close the browser socket. */
  closed(reason: string): void;
};
export type ProtocolRef = {
  executionId: string;
  visitId: string;
  taskEpoch: number;
};
export type HistoryTurn = { role: 'assistant' | 'patient'; text: string };
export type BridgeArgs = {
  executionId: string;
  nextQuestion: string;
  natural?: boolean;
  previousQuestion?: string;
  patientAnswer?: string;
  memoryQuestion?: boolean;
  /** Time Node will wait for this answer; the service bounds its own model call to it. */
  budgetMs?: number;
};
export type AssistArgs = ProtocolRef & {
  instruction: string;
  text: string;
  aside?: boolean;
  natural?: boolean;
  assistantName?: string;
  protocolTitle?: string;
  stepTitle?: string;
  stepType?: 'motor' | 'question' | 'pain';
  memoryQuestion?: boolean;
  history?: HistoryTurn[];
  /** Time Node will wait for this answer; the service bounds its own model call to it. */
  budgetMs?: number;
};
export type ClassifyArgs = ProtocolRef & {
  transcriptId: string;
  taskId: string;
  question: string;
  allowedAnswers: Record<string, string>;
  facts: Record<string, string>;
  text: string;
  natural?: boolean;
  assistantName?: string;
  protocolTitle?: string;
  stepTitle?: string;
  stepType?: 'motor' | 'question' | 'pain';
  memoryQuestion?: boolean;
  history?: HistoryTurn[];
  /** Time Node will wait for this answer; the service bounds its own model call to it. */
  budgetMs?: number;
};
/** Private operations of the guided protocol. Node picks every word that is spoken. */
export interface ProtocolVoice {
  speakProtocolUtterance(
    args: ProtocolRef & { utteranceId: string; promptId: string; text: string; answerLength?: 'short' | 'open'; quickTurn?: boolean },
  ): Promise<void>;
  /** Narrator: a brief link sentence for the next literal question, or null. */
  bridgeProtocolTransition?(args: BridgeArgs): Promise<string | null>;
  /** Conversational reply to a turn the protocol could not route (or to an aside), or null. Carries no authority over the walkthrough. */
  assistProtocolTurn?(args: AssistArgs): Promise<string | null>;
  /** Stops and empties the audio; resolves only when the service confirmed it. */
  interruptOutput(): Promise<void>;
  classifyProtocolAnswer(args: ClassifyArgs): Promise<{
    intent: string;
    answerCode: string | null;
    numericValue: number | null;
    needsReview: boolean;
    status: 'ok' | 'unresolved' | 'technical_error';
    act: 'none' | 'question' | 'clarification' | 'comment' | 'incoherent' | 'greeting' | 'identity' | 'courtesy' | 'repetition' | 'time' | 'hint' | 'control' | 'withdrawal';
    candidate: 'none' | 'valid' | 'invalid_format';
    reply?: string | null;
    taskId: string;
    visitId: string;
    taskEpoch: number;
  }>;
}
export const hasProtocolVoice = (adapter: ConversationAdapter): adapter is ConversationAdapter & ProtocolVoice =>
  typeof (adapter as Partial<ProtocolVoice>).speakProtocolUtterance === 'function';

export interface VoiceConversationAdapter extends ConversationAdapter {
  readonly voice: true;
  readonly generation: number;
  attachMedia(sink: MediaSink): Promise<void>;
  /** Resolves only when the remote service confirmed the media connection was released. */
  detachMedia(): Promise<void>;
  readonly detachPending?: boolean;
  receivePcm(chunk: Buffer): void;
  playbackDrained(utteranceId: string, generation: number): void;
  /** The media connection in use (its audio is the clock of the voice segments), or null. */
  readonly mediaConnectionId?: string | null;
  /** Forget the patient's voice and learn it again from the next answers. */
  resetVoiceProfile?(): Promise<VoiceProfileSnapshot>;
}
export const isVoiceAdapter = (adapter: ConversationAdapter): adapter is VoiceConversationAdapter =>
  (adapter as Partial<VoiceConversationAdapter>).voice === true;

export class ConversationError extends Error {
  constructor(public code: string) {
    super(code);
  }
}
