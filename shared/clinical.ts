import { z } from 'zod';
import type { EventSource, EvidenceStatus, ProtocolResult } from './protocol';

// ---------- Findings: computed by rules from the result, never by a model ----------

/** How many of the steps able to mark a variable were actually resolved in the session. */
export type Coverage = { evaluated: number; total: number };

export type VariableFinding = {
  variable: number;
  name: string;
  domain: string;
  instrument: string;
  instrumentName: string;
  /** Marks observed (simulation excluded) and what they take off: −1 or −0,5 each, stored as a positive sum. */
  observed: number;
  sum: number;
  unknown: number;
  simulated: number;
  coverage: Coverage | null;
  marks: Array<{
    nodeId: string;
    title: string;
    status: EvidenceStatus;
    weight: number;
    source: EventSource;
    description: string;
    criterion?: string;
    /** Item of the reference instrument this step resembles, from the variable mapping. */
    item?: string;
  }>;
  /** What to apply to confirm it, from the variable mapping. */
  recommendation: string;
  notes: string[];
  timeframe: string | null;
};

/** One evaluation reduced to what can be compared across time. */
export type SessionSnapshot = {
  evaluationId: string;
  startedAt: string;
  protocolVersion: string;
  outcome: ProtocolResult['outcome'];
  reconstructed: boolean;
  tasks: { reached: number; total: number };
  variables: Record<number, { observed: number; sum: number; unknown: number; coverage: Coverage | null }>;
  /** Valid pain values on the 0–5 scale, in order. */
  pain: number[];
  repetitions: { requested: number; automatic: number };
  motor: { completed: number; byVision: number; declared: number; manual: number; total: number };
};

export type VariableChange = {
  variable: number;
  name: string;
  /** Positive: more marks than before (−sum is what the report shows). */
  from: number;
  to: number;
  delta: number;
  fromFirst: number | null;
  /** The steps evaluated differ between both sessions: the change may come from coverage, not from the person. */
  coverageChanged: boolean;
};

// ---------- How the person speaks (not what they say) ----------

export type SpeechProfileId = 'animo' | 'articulacion' | 'lenguaje';
/** «toward»: the change goes the way the literature links to the profile's condition; «stable»: within the margin. */
export type SpeechTrend = 'toward' | 'away' | 'stable';
export type SpeechIndicator = {
  id: string;
  profile: SpeechProfileId;
  label: string;
  unit: string;
  decimals: number;
  direction: 'up' | 'down';
  /** Null when this session does not allow it (too little speech, noise…): `reason` says why. */
  value: number | null;
  reason: string | null;
  /** What the value rests on («31 respuestas», «4 min de voz»). */
  basis: string | null;
  /** Last and first earlier evaluation in the window that had this measure. */
  previous: number | null;
  first: number | null;
  change: number | null;
  changeFromFirst: number | null;
  trend: SpeechTrend | null;
  /** Outside the configured reference range (only when one is configured). */
  outOfReference: boolean;
};
export type SpeechProfile = {
  id: SpeechProfileId;
  title: string;
  relatesTo: string;
  literature: string;
  note: string;
  indicators: SpeechIndicator[];
  /** Indicators that changed the way the literature links to the condition, out of those that could be compared. */
  toward: number;
  compared: number;
  /** Marks of the related variables in this session (what the person said), to set beside how they said it. */
  content: Array<{ variable: number; name: string; observed: number; sum: number }>;
  sources: Array<{ id: string; cite: string; doi: string | null }>;
};
export type SpeechFindings = {
  rulesVersion: 'speech-indicators-1';
  status: 'available' | 'insufficient' | 'not_available';
  reason: string | null;
  sample: {
    turns: number;
    transcribed: number;
    voiceWithoutText: number;
    speechSeconds: number;
    words: number;
    openAnswers: number;
    snrDb: number | null;
    noisy: boolean;
    dropped: number;
    /** Answers the classifier found ambiguous or not pertinent to the question. */
    offTarget: number;
  };
  /** Earlier evaluations in the window with speech measures, oldest first. */
  history: Array<{ evaluationId: string; startedAt: string; status: SpeechFindings['status'] }>;
  profiles: SpeechProfile[];
};

/** A speech value with its own precision and the decimal comma: «4,1 síl/s», «23 %», «0,78». */
export const speechValue = (i: Pick<SpeechIndicator, 'decimals' | 'unit'>, x: number) =>
  `${x.toFixed(i.decimals).replace('.', ',')}${i.unit ? (i.unit === '%' ? ' %' : ` ${i.unit}`) : ''}`;
/** The change at the indicator's precision («+0,4 síl/s», «−5 puntos», «±0»): a percentage changes by points. */
export const speechChange = (i: Pick<SpeechIndicator, 'decimals' | 'unit'>, x: number) => {
  const r = Number(x.toFixed(i.decimals));
  if (r === 0) return '±0';
  const size = i.unit === '%' ? `${Math.abs(r).toFixed(i.decimals).replace('.', ',')} ${Math.abs(r) === 1 ? 'punto' : 'puntos'}` : speechValue(i, Math.abs(r));
  return `${r > 0 ? '+' : '−'}${size}`;
};
export const SPEECH_TREND: Record<SpeechTrend, string> = {
  toward: 'en la dirección descrita',
  away: 'en la dirección contraria',
  stable: 'dentro del margen de medida',
};

export type ClinicalFindings = {
  rulesVersion: 'clinical-findings-1' | 'clinical-findings-2';
  mappingVersion: string;
  current: SessionSnapshot & {
    durationSeconds: number;
    conversation: 'voice' | 'simulated';
    vision: 'mqtt' | 'manual';
    communicationSupport: boolean;
    /** Listening adapted to speech difficulties, and why; absent in findings computed before it existed. */
    speechTolerance?: { source: 'profile' | 'detected' | 'therapist'; reasons: string[] } | null;
    answered: number;
    presentedWithoutAnswer: number;
    invalidExhausted: number;
    invalidAttempts: number;
    omittedByCommunication: number;
    withdrawn: boolean;
    motorNotCompleted: number;
    painInvalid: number;
    simulatedObservations: number;
    patientSpoke: boolean;
  };
  domains: VariableFinding[];
  quiet: Array<{ variable: number; name: string; coverage: Coverage | null }>;
  evolution: {
    windowMonths: number;
    previous: SessionSnapshot[];
    versions: string[];
    changes: VariableChange[];
    painChange: { from: number | null; to: number | null } | null;
  };
  recommendations: string[];
  limitations: string[];
  /** Absent in findings computed before the speech indicators existed. */
  speech?: SpeechFindings;
};

// ---------- Report: findings plus the text the clinician reviews and signs ----------

export const SECTION_IDS = ['sintesis', 'dominios', 'interaccion', 'habla', 'evolucion', 'recomendaciones', 'limitaciones'] as const;
export type SectionId = (typeof SECTION_IDS)[number];
export const SECTION_TITLES: Record<SectionId, string> = {
  sintesis: 'Síntesis',
  dominios: 'Hallazgos por dominio',
  interaccion: 'Interacción con el asistente y la visión',
  habla: 'Habla y expresión',
  evolucion: 'Evolución',
  recomendaciones: 'Recomendaciones',
  limitaciones: 'Limitaciones',
};
/** Sections the model may word; the rest are always written by the rules (the speech section among them: its
 * wording is where an over-interpretation would do the most harm). */
export const MODEL_SECTIONS: SectionId[] = ['sintesis', 'dominios', 'interaccion', 'evolucion'];

export type ReportSection = { id: SectionId; title: string; text: string; origin: 'model' | 'template' | 'clinician' };

export const ADDENDUM_KINDS = { correction: 'Rectificación', addition: 'Ampliación' } as const;
export type AddendumKind = keyof typeof ADDENDUM_KINDS;
/**
 * Signed note added after the report was signed: the report itself never changes. Each hash covers the
 * report's own hash and the previous annex's, so removing or altering an earlier annex breaks the chain.
 */
export type ReportAddendum = {
  number: number;
  kind: AddendumKind;
  /** The section it refers to; null for the whole report. */
  section: SectionId | null;
  text: string;
  signature: { userId: string; name: string; at: string; contentHash: string };
};

export type ClinicalReport = {
  schemaVersion: 1;
  status: 'draft' | 'signed';
  revision: number;
  findings: ClinicalFindings;
  sections: ReportSection[];
  writer: {
    kind: 'hybrid' | 'template';
    provider: string | null;
    model: string | null;
    /** Sections the model wrote but the checks rejected (a figure not in the findings, a diagnosis…). */
    rejected: SectionId[];
    note: string | null;
  };
  generatedAt: string;
  generatedBy: string;
  editedAt: string | null;
  editedBy: string | null;
  signature: { userId: string; name: string; at: string; contentHash: string } | null;
  /** Only on a signed report; absent on reports signed before annexes existed. */
  addenda?: ReportAddendum[];
};

export const reportEditSchema = z
  .object({
    expectedRevision: z.number().int().min(0),
    sections: z
      .array(z.object({ id: z.enum(SECTION_IDS), text: z.string().trim().max(6000) }).strict())
      .min(1)
      .max(SECTION_IDS.length),
  })
  .strict();
export const reportSignSchema = z.object({ expectedRevision: z.number().int().min(0) }).strict();
export const reportGenerateSchema = z.object({ replaceEdited: z.boolean().default(false) }).strict();
export const reportAddendumSchema = z
  .object({
    expectedRevision: z.number().int().min(0),
    kind: z.enum(['correction', 'addition']),
    section: z.enum(SECTION_IDS).nullable(),
    text: z.string().trim().min(1, 'Escriba el texto del anexo.').max(4000),
  })
  .strict();
