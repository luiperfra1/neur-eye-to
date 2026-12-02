import type { AssistantState } from '../../shared/domain';
import type { PromptBundle } from '../prompts';

export type AdapterEvent =
  | { type: 'state'; state: AssistantState }
  | { type: 'message'; text: string }
  | { type: 'error'; code: string };
export interface ConversationAdapter {
  initialize(context: PromptBundle, emit: (event: AdapterEvent) => void): Promise<void>;
  send(text: string): Promise<void>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  reconnect(): Promise<void>;
  stop(): Promise<void>;
  simulateFailure?(): Promise<void>;
}
export type AdapterFactory = () => ConversationAdapter;
