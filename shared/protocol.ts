import { z } from 'zod';

// ---------- Definition (config/protocols/*.json, produced by scripts/build-urjc-definition.mjs) ----------

export const branchTriggers = [
  'answer',
  'clarify',
  'complete',
  'observation',
  'repeat',
  'silence1',
  'silence2',
  'silence_final',
  'stop',
] as const;
export type BranchTrigger = (typeof branchTriggers)[number];
export const sourceRef = z.object({ document: z.string(), tableIndex0: z.number(), dataRowIndex1: z.number() });
export const markSchema = z
  .object({
    variable: z.number().int().min(1).max(16),
    weight: z.union([z.literal(1), z.literal(0.5)]),
    text: z.string(),
    condition: z.string().nullable(),
    /** Scoring criterion of the UAH document (its red «marcar (-1)/(-0,5)» text). The mark scores −weight. */
    criterion: z.string().nullable().optional(),
    /** The mark only applies when an earlier step ended this way (e.g. «no recuerda dónde los dejó» needs 1.3 done). */
    requires: z.object({ node: z.string(), outcome: z.literal('completed') }).strict().optional(),
  })
  .strict();
export const branchSchema = z
  .object({
    id: z.string(),
    trigger: z.enum(branchTriggers),
    evidence: z.enum(['verbal', 'vision', 'either']),
    match: z.string().nullable(),
    description: z.string(),
    reply: z.string().nullable(),
    silent: z.boolean(),
    placeholder: z.boolean(),
    to: z.string().nullable(),
    jump: z.boolean(),
    rule: z.string().nullable(),
    marks: z.array(markSchema),
    observationsSource: z.string(),
    conditionSource: z.string(),
    nextSource: z.string(),
    sourceRef,
    /** An observation that keeps the step open but ends it at the next silence («Esperar 10 s; si no continúa → 2.1»). */
    afterSilence: z.object({ to: z.string(), jump: z.boolean() }).strict().optional(),
  })
  .strict();
/** How a step depends on an earlier one: it needs it (and is skipped otherwise), recalls what it said, or uses its result. */
export const dependencySchema = z
  .object({
    node: z.string(),
    kind: z.enum(['requires', 'recall', 'context']),
    note: z.string(),
    /** Expected answer, for a recall of something said earlier («izquierda», «Marta»…). */
    expected: z.string().optional(),
    /** Only with kind «requires»: the step is skipped when the earlier one was never presented. */
    onUnmet: z.literal('skip').optional(),
  })
  .strict();
export const nodeVisionSchema = z
  .object({
    phases: z.array(z.string().min(1)).min(1),
    detectors: z.array(z.string().min(1)),
    rescueMs: z.number().int().min(0).max(600_000).optional(),
  })
  .strict();
export const nodeSchema = z
  .object({
    id: z.string(),
    phase: z.number().int().min(0).max(3),
    title: z.string(),
    lane: z.enum(['main', 'dialogue']),
    type: z.enum(['motor', 'question', 'pain']),
    parent: z.string().nullable(),
    utterance: z.string().min(1),
    repetition1: z.string().nullable(),
    repetition2: z.string().nullable(),
    next: z.string(),
    branches: z.array(branchSchema),
    notes: z.array(z.string()),
    source: z.object({ locutionTable: z.number(), pdfPages: z.array(z.number()) }),
    /** From the interaction overlay: a patient's «ya está» may end this physical task. */
    completionPolicy: z.object({ allowPatientConfirmation: z.boolean(), cues: z.array(z.string()) }).optional(),
    /** From the interaction overlay: how this node is delivered when the clinician enables communication support. */
    communicationSupport: z
      .object({
        mode: z.enum(['omit', 'inform', 'motor']),
        utterance: z.string().nullable(),
        replies: z.record(z.string(), z.string()),
      })
      .optional(),
    /** Optional per-node override for strict scripted flow (true) vs. natural conversational freedom (false). */
    strictMode: z.boolean().optional(),
    /** When true (e.g. F0.2 prospective memory), silence never repeats the instruction aloud (test condition). */
    noAutoRepeat: z.boolean().optional(),
    /** ENG-UAH Vision subsystem metadata (phase codes, active detectors and motor rescue window). */
    vision: nodeVisionSchema.optional(),
    /** Code of the step in the UAH document (F0.1.L1, F1.1.1, F1.2.2.L3…). */
    code: z.string().optional(),
    /** Step of the table-setting phase it belongs to (P1–P7). */
    step: z.string().optional(),
    /** Earlier steps this one depends on. */
    dependsOn: z.array(dependencySchema).optional(),
  })
  .strict();
export const definitionSchema = z
  .object({
    schemaVersion: z.literal(1),
    protocolId: z.string(),
    version: z.string(),
    title: z.string(),
    assistantName: z.string(),
    repeatLead: z.string(),
    /** When false, the assistant may respond naturally to user questions/remarks before returning to the pending step. */
    strictMode: z.boolean().default(true),
    window: z.object({ responseMs: z.number().int().positive(), automaticRepetitions: z.literal(2) }),
    source: z.object({ file: z.string(), sha256: z.string(), priority: z.string() }),
    start: z.string(),
    variables: z.array(z.object({ id: z.number(), name: z.string(), instrument: z.string(), steps: z.string() })),
    routes: z.array(z.object({ id: z.string(), description: z.string(), step: z.string() })),
    dualTasks: z.array(
      z.object({ parent: z.string(), trigger: z.string(), children: z.array(z.string()).min(1), triggerLabel: z.string() }),
    ),
    nodes: z.array(nodeSchema),
    /** Names of the phases (F0–F3) and of the table-setting steps (P1–P7). */
    phases: z.array(z.object({ id: z.number().int().min(0).max(3), code: z.string(), name: z.string() }).strict()).optional(),
    steps: z.array(z.object({ id: z.string(), name: z.string(), nodes: z.array(z.string()).min(1) }).strict()).optional(),
    /** Cross-cutting rules (R1–R5) and the population the activity is not meant for. */
    rules: z.array(z.object({ id: z.string(), description: z.string(), variables: z.array(z.number().int()) }).strict()).optional(),
    exclusions: z.array(z.string()).optional(),
    scoringNotes: z.array(z.string()).optional(),
    /** Further documents merged into the definition, besides the primary source. */
    sources: z.array(z.object({ file: z.string(), sha256: z.string(), author: z.string(), role: z.string() }).strict()).optional(),
  })
  .strict();
export const interactionOverlaySchema = z
  .object({
    schemaVersion: z.literal(1),
    protocolId: z.string(),
    version: z.string(),
    note: z.string(),
    nodes: z.record(
      z.string(),
      z.object({
        completion: z.object({ allowPatientConfirmation: z.boolean(), cues: z.array(z.string()) }).optional(),
        support: z
          .object({
            mode: z.enum(['omit', 'inform', 'motor']),
            utterance: z.string().nullable().optional(),
            replies: z.record(z.string(), z.string()).optional(),
          })
          .optional(),
      }),
    ),
  })
  .strict();
export type Branch = z.infer<typeof branchSchema>;
export type ProtocolNode = z.infer<typeof nodeSchema>;
export type ProtocolDefinition = z.infer<typeof definitionSchema>;
export const WAIT_PARENT = 'WAIT_PARENT';
export const COMPLETED = 'COMPLETED';
export const STOP = 'STOP';

// ---------- Execution state ----------

export type EventSource = 'patient' | 'therapist' | 'manual_simulation' | 'mqtt' | 'timer' | 'system';
export type EvidenceStatus = 'observed' | 'not_observed' | 'unknown' | 'simulated';
export type ExecutionStatus =
  | 'ready'
  | 'presenting'
  | 'waiting_answer'
  | 'waiting_observation'
  | 'waiting_motor_and_dialogue'
  | 'transitioning'
  | 'paused'
  | 'needs_therapist'
  | 'finished'
  | 'error';
export type Evidence = {
  id: string;
  variable: number;
  weight: 1 | 0.5;
  nodeId: string;
  visitId: string;
  branchId: string;
  status: EvidenceStatus;
  source: EventSource;
  rule: string | null;
  /** The rule text of the source document, never the patient's words. */
  text: string;
  /** Scoring criterion of the UAH document, when it gives one. */
  criterion?: string;
  at: string;
};
export type PainMeasure = {
  nodeId: string;
  visitId: string;
  index: 1 | 2 | 3;
  value: number | null;
  valid: boolean;
  /** The invalid-answer budget ran out: no valid value exists (not the same as having said nothing). */
  exhausted?: boolean;
  source: EventSource;
  at: string;
};
/**
 * A valid answer held back while a reply to a remark in the same turn is delivered. It carries identities and the
 * normalized candidate only (never the patient's words) and is part of the checkpoint, so a restart can tell a pending
 * candidate from a final answer without confirming its branch.
 */
export type Continuation = {
  version: 1;
  id: string;
  inputTurnId: string;
  visitId: string;
  nodeId: string;
  taskEpoch: number;
  interactionEpoch: number;
  communicationRevision: number;
  candidate: { answerCode: string; numericValue?: number; facts?: AnswerFacts };
  action: 'apply_answer';
  state: 'pending' | 'delivered' | 'applied' | 'failed' | 'interrupted' | 'dropped' | 'superseded';
  cause?: string;
};
/** A final patient turn that could not be recorded as the requested answer. Out-of-range candidates live here, never as measures. */
export type InvalidAttempt = {
  id: string;
  nodeId: string;
  visitId: string;
  /** 1-based position among the invalid attempts of this question and visit. */
  position: number;
  inputTurnId: string | null;
  reason: 'out_of_range' | 'invalid_format' | 'ambiguous' | 'not_pertinent';
  candidate: number | null;
  source: EventSource;
  policyVersion: string;
  at: string;
  resolution?: 'clarified' | 'exhausted';
};
export type SkippedNode = { nodeId: string; visitId: string; cause: string };
export type LogEntry = {
  id: string;
  at: string;
  kind: string;
  nodeId: string;
  visitId: string;
  taskEpoch: number;
  code: string | null;
  source: EventSource;
  revision: number;
};
/** Technical timing profile of the interaction. It adapts the Word windows and is recorded with the execution. */
export type InteractionProfile = {
  version: string;
  /** Version of the supportive-phrase catalog in force when the evaluation started; absent in older checkpoints. */
  supportCatalogVersion?: string;
  turnGraceMs: number;
  reminderMs: number;
  attentionMs: number;
  interquestionPauseMs: number;
  autoReprompt: boolean;
  bridgeEnabled: boolean;
  bridgeTimeoutMs: number;
  /** Silence after which the person is asked whether they are well and understood. Absent: the Word's 10 s without that check. */
  responseWindowMs?: number;
  /** Brief supportive phrases during a long wait. Absent in checkpoints written before they existed. */
  encouragementEnabled?: boolean;
  encouragementDelayMs?: number;
  encouragementCooldownMs?: number;
  encouragementMaxPerPrompt?: number;
  /** Technical budgets: the time spent interpreting or helping is never silence from the person. */
  classifyBudgetMs?: number;
  assistBudgetMs?: number;
  /** Extra wait granted, counted from the acknowledgement's delivery, when the person asks for time. */
  timeGrantMs?: number;
  /** Technical wait for a transcript after the person stopped speaking (and the continuation grace). Not patient silence. */
  sttResultTimeoutMs?: number;
  /** Technical wait for an accepted utterance to start and finish playing before it counts as not delivered. */
  deliveryTimeoutMs?: number;
  /** Dialogue policy of this profile (absent in executions saved before it existed: they keep their behaviour). */
  dialoguePolicyVersion?: string;
  /** Invalid answers allowed per question and visit before it is resolved without a valid value. */
  maxInvalidAnswers?: number;
};
export type InteractionState = {
  profile: InteractionProfile;
  /** Clinician-selected adaptation: the assistant asks for no spoken answers or confirmations. */
  communicationSupport: boolean;
  communicationRevision: number;
  /** Bumped by every operation that invalidates pending work (pause, navigation, adaptation change). */
  interactionEpoch: number;
  /** The adaptation was selected while paused or stopped and applies on the next explicit resume. */
  adaptationPending: boolean;
  changes: Array<{ at: string; enabled: boolean; revision: number; actor: string }>;
  /** Listening adapted to speech difficulties (absent in executions saved before it existed). */
  speechTolerance?: SpeechTolerance;
};
/**
 * Listening adapted to a person who speaks with difficulty: approximate answers are accepted, the turn waits longer
 * and an answer that cannot be understood is asked for once more at most. It changes no score and omits nothing.
 */
export type SpeechTolerance = {
  active: boolean;
  /** Why it is on: the patient record says so, the voice was heard to need it, or the therapist chose it. */
  source: 'profile' | 'detected' | 'therapist';
  /** What was heard (markers of server/speech/difficulty.ts), when detected. */
  reasons: string[];
  changes: Array<{ at: string; active: boolean; source: SpeechTolerance['source']; actor: string; reasons: string[] }>;
};
export type CompletionResolution = {
  taskId: string;
  visitId: string;
  inputTurnId: string | null;
  interactionEpoch: number;
  /** patient_reported is a declaration, never visual evidence of a correct execution. */
  kind: 'patient_reported' | 'manual_simulation' | 'vision_observed';
  source: EventSource;
  at: string;
};
export type Omission = {
  questionId: string;
  visitId: string;
  disposition: 'omitted_communication_support';
  actorId: string;
  at: string;
  communicationRevision: number;
};
/** Structured answer to a question or step, kept per visit and independent of the (bounded) event log. No free text. */
export type AnswerRecord = {
  id: string;
  nodeId: string;
  visitId: string;
  branchId: string;
  trigger: string;
  numericValue: number | null;
  /** Normalized facts the rules used (never the patient's words). */
  facts?: AnswerFacts;
  source: EventSource;
  at: string;
};
export type Exposure = { nodeId: string; visitId: string; variant: 'standard' | 'supported' };
export type ProtocolExecution = {
  id: string;
  protocolId: string;
  definitionVersion: string;
  definitionHash: string;
  definitionStructureHash?: string;
  revision: number;
  taskEpoch: number;
  phaseId: string;
  mainTaskId: string;
  visitId: string;
  dialogueTaskId: string | null;
  motorStatus: 'not_applicable' | 'waiting' | 'completed' | 'not_completed';
  dialogueStatus: 'not_applicable' | 'not_started' | 'active' | 'completed' | 'skipped';
  status: ExecutionStatus;
  activeUtteranceId: string | null;
  repetitionByPrompt: Record<string, { automatic: number; requested: number; recoveries?: number; deliveryRetries?: number }>;
  visitedMainTasks: Array<{ taskId: string; visitId: string }>;
  visionMode: 'manual' | 'mqtt';
  // Auxiliary state
  trail: Array<{ taskId: string; visitId: string }>;
  /** Utterance whose confirmed delivery opens the answer window. */
  window: { utteranceId: string; promptId: string; delivered: boolean; held?: boolean; variant?: 'standard' | 'supported' } | null;
  pendingUtterances: string[];
  exit: { to: string; jump: boolean; source: EventSource } | null;
  dialogueTrigger: { source: EventSource; milestoneUnobserved: boolean } | null;
  motorEndedBeforeDialogue: boolean;
  patientClaimedComplete: boolean;
  attention:
    | 'patient_withdrawal'
    | 'navigation_request'
    | 'presentation_failed'
    | 'presentation_interrupted'
    | 'recovery_exhausted'
    | 'unclear_answer'
    | 'speech_not_understood'
    | 'waiting_response'
    | 'prolonged_wait'
    | null;
  stopped: boolean;
  resumeStatus: ExecutionStatus | null;
  physicalStateUnknown: boolean;
  referenceDate: string;
  assistantName: string;
  evidence: Evidence[];
  pain: PainMeasure[];
  skipped: SkippedNode[];
  log: LogEntry[];
  seenEvents: string[];
  interaction: InteractionState;
  completions: CompletionResolution[];
  omissions: Omission[];
  exposures: Exposure[];
  /** Absent in executions saved before this field existed. */
  answers?: AnswerRecord[];
  /** Absent in executions saved before the dialogue policy: nothing is attributed to them. */
  invalidAttempts?: InvalidAttempt[];
  /** The last held answer (absent in older checkpoints). */
  continuation?: Continuation;
  /** Rotation of the script's stock phrases and the last thing said (absent in older checkpoints). */
  phrasing?: { uses: Record<string, number>; last?: { promptId: string; text: string } };
};

// ---------- Events and effects ----------

/** Facts extracted by Node's own parser (never by the model) that conditional marks depend on. */
export type AnswerFacts = { day?: string; mood?: 'positive' | 'negative' };
export type Target = { visitId?: string; taskEpoch?: number; interactionEpoch?: number; communicationRevision?: number };
export type ProtocolEvent =
  | { type: 'start' }
  | { type: 'presentation.delivered'; utteranceId: string }
  | { type: 'presentation.failed'; utteranceId: string; cause?: DeliveryFailure }
  | { type: 'presentation.interrupted'; utteranceId: string }
  | { type: 'patient.input_received'; promptId: string }
  | { type: 'patient.speaking'; promptId: string }
  | { type: 'patient.input_released'; promptId: string; windowMs?: number }
  | { type: 'patient.task_confirmed'; inputTurnId: string }
  | { type: 'settings.communication_changed'; enabled: boolean; actor: string }
  | { type: 'settings.speech_tolerance'; active: boolean; source: SpeechTolerance['source']; reasons?: string[]; actor: string }
  /** With adapted listening, an answer still not understood after one more try: the assistant stops asking. */
  | { type: 'patient.not_understood'; promptId: string }
  | { type: 'patient.answer'; promptId: string; answerCode: string; numericValue?: number; facts?: AnswerFacts; inputTurnId?: string; quiet?: boolean; continuationId?: string }
  | { type: 'continuation.prepared'; continuation: Omit<Continuation, 'state' | 'version' | 'cause'> }
  | { type: 'continuation.settled'; id: string; state: 'delivered' | 'failed' | 'interrupted' | 'dropped'; cause?: string; final?: boolean }
  /** A greeting, courtesy question or hint request: answered with a local lead and the pending question again. No attempt, no mark. */
  | { type: 'patient.lateral'; promptId: string; lead: string }
  /** A final turn that is interpretable but not a valid answer in the requested format. Consumes one attempt. */
  | { type: 'patient.invalid_answer'; promptId: string; reason: InvalidAttempt['reason']; candidate?: number | null; inputTurnId?: string; reply?: string }
  | { type: 'patient.repeat_requested'; promptId?: string }
  | { type: 'patient.completion_claimed' }
  | { type: 'patient.control_attempt' }
  | { type: 'patient.withdrawal' }
  | { type: 'patient.unclear'; technical?: boolean }
  /** The person asked for time: same task, no marks, no repetition counted. */
  | { type: 'patient.time_requested' }
  /** The assistant, not the person, re-asks after a technical failure: it counts as no requested repetition. */
  | { type: 'assistant.recovery'; promptId?: string; lead?: string }
  | {
      type: 'observation';
      eventId: string;
      kind: 'milestone_reached' | 'task_completed' | 'task_not_completed' | 'observation';
      code: string;
      source: 'manual_simulation' | 'mqtt';
      observedAt?: string;
    }
  | { type: 'timer.elapsed'; promptId: string; utteranceId: string; kind?: 'silence' | 'reminder' | 'attention' }
  /** `keepOutput`: a reply derived from the outcome applied in the same operation must finish before the next step. */
  | { type: 'therapist.next'; keepOutput?: boolean }
  | { type: 'therapist.previous' }
  | { type: 'therapist.repeat' }
  | { type: 'session.suspended'; reason: string }
  | { type: 'session.resumed' };
export type SpeakRole = 'instruction' | 'reply' | 'repeat' | 'repetition';
export type Effect =
  | {
      type: 'speak';
      utteranceId: string;
      promptId: string;
      text: string;
      role: SpeakRole;
      opensWindow: boolean;
      /** Real pause to leave after the patient's turn and the previous utterance before this one. */
      pauseMs: number;
      /** Node already chose this next question; only then may a short linking phrase precede it. */
      bridge: null | { fromNodeId: string };
    }
  | { type: 'cancelSpeech' }
  | { type: 'invalidateInput' }
  | { type: 'arm'; utteranceId: string; promptId: string; ms: number; kind: 'silence' | 'reminder' | 'attention' }
  | { type: 'cancelTimers' }
  | { type: 'stop_activity' }
  | { type: 'notify'; code: string };
/** Why an utterance never reached the person. It is a technical cause, never an observation about them. */
export type DeliveryFailure = 'tts' | 'connection' | 'timeout' | 'rejected' | 'not_confirmed';
export type ReduceResult = {
  state: ProtocolExecution;
  effects: Effect[];
  outcome: 'applied' | 'ignored';
  reason?: string;
};

// ---------- Public controls ----------

export const protocolControlSchema = z
  .object({
    action: z.enum(['next', 'previous', 'repeat', 'simulate-milestone', 'simulate-outcome']),
    requestId: z.string().uuid(),
    expectedRevision: z.number().int().min(0),
    expectedTaskEpoch: z.number().int().min(0),
    expectedVisitId: z.string().min(1).max(64),
    code: z.string().min(1).max(64).optional(),
  })
  .strict();
export const interactionSettingsSchema = z
  .object({
    requestId: z.string().uuid(),
    expectedRevision: z.number().int().min(0),
    communicationSupportEnabled: z.boolean().optional(),
    speechToleranceEnabled: z.boolean().optional(),
  })
  .strict()
  .refine((b) => b.communicationSupportEnabled !== undefined || b.speechToleranceEnabled !== undefined, 'Indica qué ajuste cambia.');
export type InteractionSettings = z.infer<typeof interactionSettingsSchema>;
export type ProtocolControl = z.infer<typeof protocolControlSchema>;

// ---------- Result (frozen when the evaluation closes) ----------

export type TaskResultStatus =
  | 'completed'
  | 'answered'
  /** Two invalid answers: neither silence, nor a clinical zero, nor an omission by communication support. */
  | 'invalid_exhausted'
  | 'presented'
  | 'omitted_communication'
  | 'skipped_manual'
  | 'skipped_branch'
  | 'withdrawn'
  | 'not_reached';
/** One entry per time a node was entered; the row of the task shows the selected one, the rest stay inspectable. */
export type VisitDetail = Omit<TaskResult, 'visits' | 'visitDetails' | 'selection'> & {
  ordinal: number;
  invalidAttempts?: InvalidAttempt[];
  variant: 'standard' | 'supported' | null;
  /** Every variant presented inside this visit, in order, when the adaptation changed during it. */
  variants?: Array<'standard' | 'supported'>;
  /** Why the step was not asked or not evaluated, when it was not. */
  reason: 'communication_support' | 'branch_jump' | 'manual_skip' | 'requirement_unmet' | null;
  /** With reason «requirement_unmet»: the earlier step that was never presented. */
  requirement?: string;
  /** True while this visit is the one being presented. */
  presenting: boolean;
  answers: Array<AnswerRecord & { description: string | null }>;
};
export type TaskResult = {
  nodeId: string;
  visitId: string;
  phase: number;
  title: string;
  type: 'motor' | 'question' | 'pain';
  lane: 'main' | 'dialogue';
  status: TaskResultStatus;
  /** Only the Word's description of the branch taken: never the patient's words. */
  response: { branchId: string; description: string } | null;
  /** Observations and clarifications that kept the node open (for example «Se levanta para colocarlas»). */
  observed?: { branchId: string; description: string }[];
  resolution: 'patient_reported' | 'manual_simulation' | 'vision_observed' | null;
  repetitions: { requested: number; automatic: number };
  current: boolean;
  /** Number of times this node was entered; the row shows the most conclusive visit. */
  visits?: number;
  /** Every visit in order. The policy that picked the main row is visible, not clinical. */
  visitDetails?: VisitDetail[];
  selection?: { policy: 'most_conclusive_latest'; selectedVisitId: string };
  /** Null when the item cannot be evaluated; never zero. */
  score: null;
  scoreNote: 'not_configured' | 'not_evaluable_communication_support' | 'no_observation';
};
export type ProtocolResult = {
  kind: 'protocol';
  schemaVersion: 1;
  reconstructed: boolean;
  protocol: { id: string; title: string; definitionVersion: string; definitionHash: string; interactionProfileVersion: string };
  /** Catalogue of the observed variables (1–16) with their names; absent in results saved before it existed. */
  variables?: Array<{ id: number; name: string; instrument: string }>;
  /** Structure and rules of the protocol, to read the report; absent in results saved before it existed. */
  structure?: {
    phases: Array<{ id: number; code: string; name: string }>;
    steps: Array<{ id: string; name: string; nodes: string[] }>;
    rules: Array<{ id: string; description: string; variables: number[] }>;
    exclusions: string[];
    /** UAH code of every node, and the earlier steps it depends on. */
    nodes: Record<string, { code?: string; step?: string; dependsOn?: Array<{ node: string; kind: string; note: string; expected?: string }> }>;
  };
  outcome: 'completed' | 'partial' | 'cancelled' | 'interrupted';
  generatedAt: string;
  communicationSupport: { enabled: boolean; changes: InteractionState['changes'] };
  /** Listening adapted to speech difficulties; absent in results saved before it existed. */
  speechTolerance?: SpeechTolerance;
  tasks: TaskResult[];
  notReached: Array<{ nodeId: string; title: string; phase: number }>;
  pain: PainMeasure[];
  evidence: Evidence[];
  omissions: Omission[];
  /** Structured answers by question and visit; absent in results frozen before it existed. */
  answers?: AnswerRecord[];
  invalidAttempts?: InvalidAttempt[];
  /** Set on a rebuilt summary: what could not be recovered from an old checkpoint. */
  reconstructionNote?: string;
  scoring: { status: 'not_configured'; rulesVersion: null };
};

/** What the therapist UI renders: text-free except for the literal instruction of the active step. */
export type ProtocolPublicState = {
  execution: ProtocolExecution;
  current: {
    nodeId: string;
    phase: number;
    title: string;
    instruction: string;
    type: ProtocolNode['type'];
    strictMode: boolean;
    dual: null | { parent: string; triggerLabel: string; index: number; total: number; questionTitle: string | null };
    outcomes: Array<{
      code: string;
      label: string;
      result?: 'completed' | 'completed_with_errors' | 'wrong_object' | 'observation' | 'not_completed';
      advances?: boolean;
    }>;
    milestone: null | { code: string; label: string };
  } | null;
  canNext: boolean;
  canPrevious: boolean;
  canRepeat: boolean;
  /** True when no live runtime exists: a historical checkpoint that cannot be driven. */
  readOnly?: boolean;
};
