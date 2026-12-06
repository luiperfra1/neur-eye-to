import type { InteractionProfile } from '../../shared/protocol';
import { SUPPORT_CATALOG_VERSION } from './support-catalog';

/** Policy added by the user's request, not part of the Word source: two answers in total for a numeric question. */
export const DIALOGUE_POLICY_VERSION = 'urjc-dialogue-policy-2';
export const PROFILE_VERSION = 'urjc-interaction-adapted-7';

/** Technical starting point for testing the interaction; these are not clinically validated thresholds. */
export const ADAPTED_PROFILE: InteractionProfile = {
  version: PROFILE_VERSION,
  turnGraceMs: 1000,
  reminderMs: 30_000,
  attentionMs: 60_000,
  interquestionPauseMs: 1200,
  autoReprompt: true,
  bridgeEnabled: true,
  bridgeTimeoutMs: 2500,
  responseWindowMs: 15_000,
  encouragementEnabled: true,
  encouragementDelayMs: 35_000,
  encouragementCooldownMs: 60_000,
  encouragementMaxPerPrompt: 2,
  classifyBudgetMs: 15_000,
  assistBudgetMs: 15_000,
  timeGrantMs: 30_000,
  sttResultTimeoutMs: 8000,
  deliveryTimeoutMs: 20_000,
  supportCatalogVersion: SUPPORT_CATALOG_VERSION,
  dialoguePolicyVersion: DIALOGUE_POLICY_VERSION,
  maxInvalidAnswers: 2,
};
/** The windows of the Word source: three automatic prompts after 10 s of silence. Reference only. */
export const SOURCE_PROFILE: InteractionProfile = {
  ...ADAPTED_PROFILE,
  version: 'urjc-word-source-1',
  autoReprompt: true,
  bridgeEnabled: false,
  responseWindowMs: undefined,
  encouragementEnabled: false,
  dialoguePolicyVersion: undefined,
  maxInvalidAnswers: undefined,
};

const int = (env: NodeJS.ProcessEnv, key: string, fallback: number, min: number, max: number) => {
  const raw = env[key];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${key} debe ser un entero entre ${min} y ${max}.`);
  return n;
};
const bool = (env: NodeJS.ProcessEnv, key: string, fallback: boolean) => {
  const raw = env[key];
  if (raw === undefined || raw === '') return fallback;
  if (raw !== 'true' && raw !== 'false') throw new Error(`${key} debe ser true o false.`);
  return raw === 'true';
};

/** Reads and validates the profile; a wrong unit or an incoherent pair fails at startup, never mid-session. */
export function readInteractionProfile(env: NodeJS.ProcessEnv = process.env): InteractionProfile {
  const d = ADAPTED_PROFILE;
  const profile: InteractionProfile = {
    version: d.version,
    supportCatalogVersion: d.supportCatalogVersion,
    dialoguePolicyVersion: d.dialoguePolicyVersion,
    maxInvalidAnswers: int(env, 'PROTOCOL_MAX_INVALID_ANSWERS', d.maxInvalidAnswers!, 1, 5),
    turnGraceMs: int(env, 'PROTOCOL_USER_TURN_GRACE_MS', d.turnGraceMs, 0, 30_000),
    reminderMs: int(env, 'PROTOCOL_RESPONSE_REMINDER_MS', d.reminderMs, 1000, 600_000),
    attentionMs: int(env, 'PROTOCOL_RESPONSE_ATTENTION_MS', d.attentionMs, 1000, 1_200_000),
    interquestionPauseMs: int(env, 'PROTOCOL_INTERQUESTION_PAUSE_MS', d.interquestionPauseMs, 0, 10_000),
    autoReprompt: bool(env, 'PROTOCOL_AUTO_REPROMPT_ENABLED', d.autoReprompt),
    bridgeEnabled: bool(env, 'PROTOCOL_BRIDGE_ENABLED', d.bridgeEnabled),
    bridgeTimeoutMs: int(env, 'PROTOCOL_BRIDGE_TIMEOUT_MS', d.bridgeTimeoutMs, 100, 10_000),
    responseWindowMs: int(env, 'PROTOCOL_RESPONSE_WINDOW_MS', d.responseWindowMs!, 1000, 120_000),
    classifyBudgetMs: int(env, 'PROTOCOL_CLASSIFY_BUDGET_MS', d.classifyBudgetMs!, 200, 30_000),
    assistBudgetMs: int(env, 'PROTOCOL_ASSIST_BUDGET_MS', d.assistBudgetMs!, 200, 30_000),
    timeGrantMs: int(env, 'PROTOCOL_TIME_GRANT_MS', d.timeGrantMs!, 1000, 300_000),
    sttResultTimeoutMs: int(env, 'PROTOCOL_STT_RESULT_TIMEOUT_MS', d.sttResultTimeoutMs!, 1000, 60_000),
    deliveryTimeoutMs: int(env, 'PROTOCOL_DELIVERY_TIMEOUT_MS', d.deliveryTimeoutMs!, 2000, 120_000),
    encouragementEnabled: bool(env, 'PROTOCOL_ENCOURAGEMENT_ENABLED', d.encouragementEnabled!),
    encouragementDelayMs: int(env, 'PROTOCOL_ENCOURAGEMENT_DELAY_MS', d.encouragementDelayMs!, 1000, 600_000),
    encouragementCooldownMs: int(env, 'PROTOCOL_ENCOURAGEMENT_COOLDOWN_MS', d.encouragementCooldownMs!, 1000, 600_000),
    encouragementMaxPerPrompt: int(env, 'PROTOCOL_ENCOURAGEMENT_MAX_PER_PROMPT', d.encouragementMaxPerPrompt!, 0, 5),
  };
  if (profile.attentionMs <= profile.reminderMs)
    throw new Error('PROTOCOL_RESPONSE_ATTENTION_MS debe ser mayor que PROTOCOL_RESPONSE_REMINDER_MS.');
  return profile;
}

/** Fills the interaction fields of a checkpoint written before they existed, without rewriting history. */
export function defaultInteractionState() {
  return {
    profile: { ...SOURCE_PROFILE },
    communicationSupport: false,
    communicationRevision: 0,
    interactionEpoch: 0,
    adaptationPending: false,
    changes: [],
  };
}
