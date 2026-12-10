import type { Evaluation } from '../shared/domain';
import type { EvidenceStatus, ProtocolResult, TaskResultStatus } from '../shared/protocol';
import { variableNames } from '../shared/variables';

const EVIDENCE_LABELS: Record<EvidenceStatus, string> = {
  observed: 'Observado',
  not_observed: 'No observado',
  unknown: 'Sin determinar',
  simulated: 'Simulado',
};

const STATUS_LABELS: Record<TaskResultStatus, string> = {
  completed: 'Completada',
  answered: 'Respondida',
  invalid_exhausted: 'Sin respuesta válida (intentos agotados)',
  presented: 'Presentada, sin respuesta',
  omitted_communication: 'No evaluable (adaptación de comunicación)',
  skipped_manual: 'Omitida por la terapeuta',
  skipped_branch: 'Omitida por el recorrido',
  withdrawn: 'Retirada del paciente',
  not_reached: 'No alcanzada',
};

function csvCell(value: unknown): string {
  const raw = value === null || value === undefined ? '' : String(value);
  if (/[",\r\n]/.test(raw)) return `"${raw.replace(/"/g, '""')}"`;
  return raw;
}

function safeSlug(input: string): string {
  return (
    input
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'evaluacion'
  );
}

export function exportFilename(evaluation: Evaluation, ext: 'json' | 'csv'): string {
  const date = evaluation.startedAt.slice(0, 10) || 'sesion';
  return `${safeSlug(evaluation.patientCode)}-${date}-resultado.${ext}`;
}

/** Structured research export: never includes free-text transcripts or personal identifiers beyond pseudonym code. */
export function buildResultExportJson(evaluation: Evaluation, result: ProtocolResult): string {
  const payload = {
    exportedAt: new Date().toISOString(),
    evaluation: {
      id: evaluation.id,
      patientCode: evaluation.patientCode,
      scaleId: evaluation.scaleId,
      scaleTitle: evaluation.scaleTitle,
      scaleVersion: evaluation.scaleVersion,
      promptVersion: evaluation.promptVersion,
      conversationMode: evaluation.conversationMode,
      status: evaluation.status,
      startedAt: evaluation.startedAt,
      endedAt: evaluation.endedAt,
      durationSeconds: evaluation.durationSeconds,
      therapist: evaluation.therapist,
    },
    result: withVariableNames(result),
    ...(evaluation.clinicalReport ? { clinicalReport: evaluation.clinicalReport } : {}),
  };
  return JSON.stringify(payload, null, 2);
}

/** The catalogue of variables and, on every mark, the name of its variable: a number alone means nothing to a reader. */
function withVariableNames(result: ProtocolResult) {
  const names = variableNames(result.variables);
  return {
    ...result,
    variables: [...names.values()],
    evidence: result.evidence.map((e) => ({ ...e, variableName: names.get(e.variable)?.name ?? null })),
  };
}

export function buildResultExportCsv(evaluation: Evaluation, result: ProtocolResult): string {
  const headers = [
    'codigo_paciente',
    'fecha_inicio',
    'protocolo',
    'version_protocolo',
    'resultado_sesion',
    'tipo_registro',
    'fase',
    'nodo',
    'titulo',
    'estado',
    'resolucion',
    'respuesta',
    'valor_numerico',
    'dia',
    'repeticiones_solicitadas',
    'repeticiones_automaticas',
    'visitas',
    'observaciones',
    'variable',
    'nombre_variable',
    'valor_marca',
    'criterio',
  ];
  const names = variableNames(result.variables);
  const none = ['', '', '', ''];
  const base = [
    evaluation.patientCode,
    evaluation.startedAt,
    result.protocol.id,
    result.protocol.definitionVersion,
    result.outcome,
  ];
  const rows: string[][] = [headers];
  const listedIds = new Set<string>();
  for (const t of result.tasks) {
    listedIds.add(t.nodeId);
    const primaryVisit =
      t.visitDetails?.find((v) => v.visitId === t.selection?.selectedVisitId) ??
      t.visitDetails?.[0];
    const lastAnswer = primaryVisit?.answers?.at(-1);
    const observations = [
      ...(t.observed?.map((o) => o.description) ?? []),
      ...(t.scoreNote === 'no_observation' ? ['Sin observación disponible'] : []),
    ].join(' | ');
    rows.push([
      ...base,
      'tarea',
      String(t.phase),
      t.nodeId,
      t.title,
      STATUS_LABELS[t.status] ?? t.status,
      t.resolution ?? '',
      t.response?.description ?? lastAnswer?.description ?? '',
      lastAnswer?.numericValue !== null && lastAnswer?.numericValue !== undefined
        ? String(lastAnswer.numericValue)
        : '',
      lastAnswer?.facts?.day ?? '',
      String(t.repetitions.requested),
      String(t.repetitions.automatic),
      String(t.visits ?? t.visitDetails?.length ?? 1),
      observations,
      ...none,
    ]);
  }
  for (const item of result.notReached) {
    if (listedIds.has(item.nodeId)) continue;
    rows.push([
      ...base,
      'tarea',
      String(item.phase),
      item.nodeId,
      item.title,
      STATUS_LABELS.not_reached,
      '',
      '',
      '',
      '',
      '0',
      '0',
      '0',
      '',
      ...none,
    ]);
  }
  for (const p of result.pain) {
    rows.push([
      ...base,
      'dolor',
      '',
      p.nodeId,
      `Medida de dolor ${p.index}`,
      p.valid ? 'Válida' : p.exhausted ? 'Intentos agotados' : 'No válida',
      p.source,
      '',
      p.value !== null ? String(p.value) : '',
      '',
      '0',
      '0',
      '1',
      '',
      ...none,
    ]);
  }
  const titles = new Map([...result.tasks, ...result.notReached].map((t) => [t.nodeId, t]));
  for (const e of result.evidence) {
    rows.push([
      ...base,
      'marca',
      titles.has(e.nodeId) ? String(titles.get(e.nodeId)!.phase) : '',
      e.nodeId,
      titles.get(e.nodeId)?.title ?? '',
      EVIDENCE_LABELS[e.status],
      e.source,
      e.text,
      '',
      '',
      '',
      '',
      '',
      e.rule ? `Regla ${e.rule}` : '',
      String(e.variable),
      names.get(e.variable)?.name ?? '',
      e.status === 'observed' ? String(-e.weight) : '',
      e.criterion ?? '',
    ]);
  }
  return '\uFEFF' + rows.map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

export function downloadTextFile(filename: string, content: string, mime: string) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
