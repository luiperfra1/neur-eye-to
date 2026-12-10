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

export type ClinicalFindings = {
  rulesVersion: 'clinical-findings-1';
  mappingVersion: string;
  current: SessionSnapshot & {
    durationSeconds: number;
    conversation: 'voice' | 'simulated';
    vision: 'mqtt' | 'manual';
    communicationSupport: boolean;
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
};

// ---------- Report: findings plus the text the clinician reviews and signs ----------

export const SECTION_IDS = ['sintesis', 'dominios', 'interaccion', 'evolucion', 'recomendaciones', 'limitaciones'] as const;
export type SectionId = (typeof SECTION_IDS)[number];
export const SECTION_TITLES: Record<SectionId, string> = {
  sintesis: 'Síntesis',
  dominios: 'Hallazgos por dominio',
  interaccion: 'Interacción con el asistente y la visión',
  evolucion: 'Evolución',
  recomendaciones: 'Recomendaciones',
  limitaciones: 'Limitaciones',
};
/** Sections the model may word; the rest are always written by the rules. */
export const MODEL_SECTIONS: SectionId[] = ['sintesis', 'dominios', 'interaccion', 'evolucion'];

export type ReportSection = { id: SectionId; title: string; text: string; origin: 'model' | 'template' | 'clinician' };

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
