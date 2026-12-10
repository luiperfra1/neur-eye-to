import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  MODEL_SECTIONS,
  SECTION_IDS,
  SECTION_TITLES,
  reportEditSchema,
  reportGenerateSchema,
  reportSignSchema,
  type ClinicalReport,
  type SectionId,
} from '../../shared/clinical';
import { AppError, terminal, type Evaluation, type User } from '../../shared/domain';
import type { ConversationConfig } from '../conversation/config';
import type { Store } from '../database';
import { buildFindings } from './findings';
import { factsForModel, rejectReason, templateSections } from './narrative';

export type Narrative = {
  sections: Partial<Record<SectionId, string>> | null;
  provider: string | null;
  model: string | null;
  reason?: string | null;
};
/** Words the findings; null when no writer is available (the template covers every section). */
export type Narrator = (facts: Record<string, unknown>) => Promise<Narrative | null>;

const narrativeSchema = z.object({
  sections: z.record(z.string(), z.string()).nullable(),
  provider: z.string().nullable(),
  model: z.string().nullable(),
  reason: z.string().nullable().optional(),
});

/** The voice service writes the narrative with the model chosen by REPORT_LLM (local by default). */
export function serviceNarrator(config: ConversationConfig, timeoutMs = Number(process.env.CLINICAL_REPORT_TIMEOUT_MS) || 170_000): Narrator {
  if (config.mode !== 'pipecat') return async () => null;
  return async (facts) => {
    const response = await fetch(`${config.serviceUrl}/internal/reports/clinical`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.token}` },
      body: JSON.stringify({ requestId: randomUUID(), facts, budgetMs: Math.max(1000, timeoutMs - 10_000) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error(`report service ${response.status}`);
    return narrativeSchema.parse(await response.json()) as Narrative;
  };
}

const contentHash = (r: Pick<ClinicalReport, 'findings' | 'sections'>) =>
  createHash('sha256').update(JSON.stringify({ findings: r.findings, sections: r.sections })).digest('hex');

/**
 * Draft → signed clinical report of a closed evaluation. Findings come from rules; the model only words
 * them and any section it gets wrong falls back to the template. Once signed, nothing changes.
 */
export class ClinicalReports {
  private generating = new Set<string>();
  constructor(
    private store: Store,
    /** The evaluation as served (with a rebuilt result when the stored one is missing). */
    private read: (id: string) => Evaluation,
    private narrate: Narrator,
  ) {}

  private closed(id: string): Evaluation {
    const e = this.read(id);
    if (!terminal(e.status)) throw new AppError(409, 'El informe clínico se genera una vez cerrada la evaluación.');
    if (e.result?.kind !== 'protocol') throw new AppError(409, 'Esta evaluación no tiene un resultado del protocolo del que partir.');
    return e;
  }
  private save(
    id: string,
    report: ClinicalReport,
    actor: User,
    action: string,
    generation?: { expectedRevision: number | undefined },
  ) {
    this.store.transaction(() => {
      const stored = this.store.evaluation(id);
      if (generation) {
        const current = stored.clinicalReport;
        if (current?.status === 'signed')
          throw new AppError(409, 'El informe se firmó mientras se generaba el borrador.');
        // undefined is a real precondition: there must still be no report on first generation.
        if (current?.revision !== generation.expectedRevision)
          throw new AppError(409, 'El borrador cambió mientras se generaba. Recargue la página antes de volver a intentarlo.');
      }
      stored.clinicalReport = report;
      stored.revision++;
      this.store.saveEvaluation(stored);
      this.store.audit(actor.id, action, id);
    });
  }

  async generate(id: string, body: unknown, actor: User): Promise<Evaluation> {
    const { replaceEdited, expectedRevision: clientRevision } = reportGenerateSchema.parse(body ?? {});
    const e = this.closed(id);
    const old = e.clinicalReport;
    if (old?.status === 'signed') throw new AppError(409, 'El informe ya está firmado y no se puede regenerar.');
    if (clientRevision !== undefined && clientRevision !== (old?.revision ?? null))
      throw new AppError(409, 'El borrador ha cambiado desde que lo abrió. Recargue la página para ver la versión actual.');
    if (old?.sections.some((s) => s.origin === 'clinician') && !replaceEdited)
      throw new AppError(409, 'El borrador tiene cambios de la terapeuta. Confirme que desea reemplazarlos.', { edited: true });
    if (this.generating.has(id)) throw new AppError(409, 'Ya se está generando el borrador de esta evaluación.');
    const expectedRevision = old?.revision;
    this.generating.add(id);
    try {
      const history = this.store.evaluations().filter((x) => x.patientId === e.patientId && x.id !== id && terminal(x.status));
      const findings = buildFindings(e, history.map((x) => (x.result ? x : this.read(x.id))));
      const template = templateSections(findings);
      const facts = factsForModel(findings);
      let narrative: Narrative | null = null;
      let note: string | null = null;
      try {
        narrative = await this.narrate(facts);
      } catch {
        note = 'El servicio de redacción no respondió: el borrador usa la plantilla de reglas.';
      }
      if (narrative && !narrative.sections)
        note = narrative.reason === 'disabled' ? 'La redacción con modelo está desactivada (REPORT_LLM=off).' : 'El modelo no devolvió un texto utilizable: el borrador usa la plantilla de reglas.';
      const rejected: SectionId[] = [];
      const sections = SECTION_IDS.map((sid) => {
        const written = MODEL_SECTIONS.includes(sid) ? narrative?.sections?.[sid]?.trim() : undefined;
        if (written && !rejectReason(written, facts, template)) return { id: sid, title: SECTION_TITLES[sid], text: written, origin: 'model' as const };
        if (written) rejected.push(sid);
        return { id: sid, title: SECTION_TITLES[sid], text: template[sid], origin: 'template' as const };
      });
      const usedModel = sections.some((s) => s.origin === 'model');
      if (rejected.length)
        note = `${note ? `${note} ` : ''}Se sustituyó por la plantilla lo que el modelo escribió en: ${rejected.map((r) => SECTION_TITLES[r]).join(', ')}.`;
      const report: ClinicalReport = {
        schemaVersion: 1,
        status: 'draft',
        revision: (expectedRevision ?? 0) + 1,
        findings,
        sections,
        writer: {
          kind: usedModel ? 'hybrid' : 'template',
          provider: usedModel ? (narrative?.provider ?? null) : null,
          model: usedModel ? (narrative?.model ?? null) : null,
          rejected,
          note,
        },
        generatedAt: new Date().toISOString(),
        generatedBy: actor.name,
        editedAt: null,
        editedBy: null,
        signature: null,
      };
      this.save(id, report, actor, old ? 'clinical_report.regenerated' : 'clinical_report.generated', { expectedRevision });
      return this.read(id);
    } finally {
      this.generating.delete(id);
    }
  }

  private draft(id: string, expectedRevision: number): ClinicalReport {
    const report = this.closed(id).clinicalReport;
    if (!report) throw new AppError(404, 'Esta evaluación no tiene borrador de informe clínico.');
    if (report.status === 'signed') throw new AppError(409, 'El informe ya está firmado y no se puede modificar.');
    if (report.revision !== expectedRevision)
      throw new AppError(409, 'El borrador ha cambiado desde que lo abrió. Recargue la página para ver la versión actual.');
    return report;
  }

  edit(id: string, body: unknown, actor: User): Evaluation {
    const data = reportEditSchema.parse(body);
    const report = this.draft(id, data.expectedRevision);
    const changes = new Map(data.sections.map((s) => [s.id, s.text]));
    const next: ClinicalReport = {
      ...report,
      revision: report.revision + 1,
      sections: report.sections.map((s) => (changes.has(s.id) && changes.get(s.id) !== s.text ? { ...s, text: changes.get(s.id)!, origin: 'clinician' as const } : s)),
      editedAt: new Date().toISOString(),
      editedBy: actor.name,
    };
    this.save(id, next, actor, 'clinical_report.edited');
    return this.read(id);
  }

  sign(id: string, body: unknown, actor: User): Evaluation {
    const { expectedRevision } = reportSignSchema.parse(body);
    const report = this.draft(id, expectedRevision);
    const empty = report.sections.filter((s) => !s.text.trim());
    if (empty.length) throw new AppError(422, `Complete antes de firmar: ${empty.map((s) => s.title).join(', ')}.`);
    const at = new Date().toISOString();
    const signed: ClinicalReport = {
      ...report,
      status: 'signed',
      revision: report.revision + 1,
      signature: { userId: actor.id, name: actor.name, at, contentHash: contentHash(report) },
    };
    this.save(id, signed, actor, 'clinical_report.signed');
    return this.read(id);
  }
}
