import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import type { ClinicalFindings, Coverage, SessionSnapshot, VariableChange, VariableFinding } from '../../shared/clinical';
import type { Evaluation } from '../../shared/domain';
import { terminal } from '../../shared/domain';
import type { ProtocolResult } from '../../shared/protocol';
import { DIFFICULTY_MARKER_LABEL, type DifficultyMarker } from '../../shared/speech';
import { variableNames } from '../../shared/variables';
import { loadDefinitionFor, type LoadedDefinition } from '../protocol/definition';
import { buildSpeechFindings, loadSpeechConfig, speechNotes } from './speech';

/**
 * Findings of the clinical report, computed only by rules from the frozen results. A model never decides
 * a finding: it can only word these facts, and every figure it writes is checked against them.
 */
export const WINDOW_MONTHS = 24;
const root = resolve(import.meta.dirname, '../..');

const mappingSchema = z
  .object({
    version: z.string(),
    description: z.string(),
    sources: z.array(z.string()),
    variables: z.array(
      z
        .object({
          variable: z.number().int().min(1),
          domain: z.string(),
          instrumentName: z.string(),
          recommendation: z.string(),
          timeframe: z.string().nullable(),
          items: z.record(z.string(), z.string()),
          notes: z.array(z.union([z.string(), z.object({ text: z.string(), nodes: z.array(z.string()).min(1) }).strict()])),
        })
        .strict(),
    ),
  })
  .strict();
export type VariableMapping = z.infer<typeof mappingSchema>;
let mapping: VariableMapping | null = null;
export function loadMapping(): VariableMapping {
  mapping ??= mappingSchema.parse(JSON.parse(readFileSync(resolve(root, 'config/clinical/variable-mapping.v1.json'), 'utf8')));
  return mapping;
}

/** Steps whose branches can mark each variable, in the definition the session ran with. */
function markingNodes(loaded: LoadedDefinition | null): Map<number, Set<string>> | null {
  if (!loaded) return null;
  const by = new Map<number, Set<string>>();
  for (const n of loaded.definition.nodes)
    for (const b of n.branches) for (const m of b.marks ?? []) by.set(m.variable, (by.get(m.variable) ?? new Set()).add(n.id));
  return by;
}
const RESOLVED = new Set(['completed', 'answered']);
function coverage(result: ProtocolResult, nodes: Set<string> | undefined): Coverage | null {
  if (!nodes) return null;
  const resolved = new Set(result.tasks.filter((t) => RESOLVED.has(t.status)).map((t) => t.nodeId));
  return { evaluated: [...nodes].filter((id) => resolved.has(id)).length, total: nodes.size };
}
function definitionOf(result: ProtocolResult): LoadedDefinition | null {
  try {
    return loadDefinitionFor({ protocolId: result.protocol.id, definitionVersion: result.protocol.definitionVersion });
  } catch {
    return null;
  }
}

function snapshot(e: Evaluation, result: ProtocolResult): SessionSnapshot {
  const loaded = definitionOf(result);
  const marking = markingNodes(loaded);
  const ids = [...variableNames(result.variables).keys()];
  const variables: SessionSnapshot['variables'] = {};
  for (const id of ids) {
    const mine = result.evidence.filter((ev) => ev.variable === id);
    const observed = mine.filter((ev) => ev.status === 'observed');
    variables[id] = {
      observed: observed.length,
      sum: observed.reduce((s, ev) => s + ev.weight, 0),
      unknown: mine.filter((ev) => ev.status === 'unknown').length,
      coverage: marking ? coverage(result, marking.get(id) ?? new Set()) : null,
    };
  }
  const motor = result.tasks.filter((t) => t.type === 'motor');
  const done = motor.filter((t) => t.status === 'completed');
  const reached = new Set(result.tasks.filter((t) => t.lane === 'main').map((t) => t.nodeId)).size;
  return {
    evaluationId: e.id,
    startedAt: e.startedAt,
    protocolVersion: result.protocol.definitionVersion,
    outcome: result.outcome,
    reconstructed: result.reconstructed,
    tasks: { reached, total: reached + result.notReached.length },
    variables,
    pain: result.pain.filter((p) => p.valid && p.value !== null).map((p) => p.value!),
    repetitions: {
      requested: result.tasks.reduce((n, t) => n + t.repetitions.requested, 0),
      automatic: result.tasks.reduce((n, t) => n + t.repetitions.automatic, 0),
    },
    motor: {
      completed: done.length,
      byVision: done.filter((t) => t.resolution === 'vision_observed').length,
      declared: done.filter((t) => t.resolution === 'patient_reported').length,
      manual: done.filter((t) => t.resolution === 'manual_simulation').length,
      total: motor.length,
    },
  };
}

export const monthsBetween = (from: string, to: string) => {
  const a = new Date(from);
  const b = new Date(to);
  return Math.max(0, (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + b.getUTCMonth() - a.getUTCMonth() - (b.getUTCDate() < a.getUTCDate() ? 1 : 0));
};
const OUTCOME_TEXT: Record<ProtocolResult['outcome'], string> = {
  completed: 'completa',
  partial: 'parcial',
  interrupted: 'interrumpida',
  cancelled: 'cancelada',
};
export const outcomeText = (o: ProtocolResult['outcome']) => OUTCOME_TEXT[o];
/** «1,5»: the figures of the report use the decimal comma. */
export const num = (x: number) => String(Math.round(x * 100) / 100).replace('.', ',');
/** «−2,5» for a sum of marks, «0» when there is none. */
export const marks = (sum: number) => (sum ? `−${num(sum)}` : '0');

/** Previous evaluations of the same person and protocol, closed and with a result, inside the window. */
export function previousEvaluations(current: Evaluation, all: Evaluation[]): Array<{ e: Evaluation; result: ProtocolResult }> {
  const since = new Date(current.startedAt);
  since.setUTCMonth(since.getUTCMonth() - WINDOW_MONTHS);
  return all
    .filter(
      (x) =>
        x.id !== current.id &&
        x.patientId === current.patientId &&
        terminal(x.status) &&
        x.result?.kind === 'protocol' &&
        x.result.protocol.id === current.result?.protocol.id &&
        x.startedAt < current.startedAt &&
        new Date(x.startedAt) >= since,
    )
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
    .map((x) => ({ e: x, result: x.result! }));
}

export function buildFindings(
  current: Evaluation,
  history: Evaluation[],
  options: { speechRecommendations?: boolean } = {},
): ClinicalFindings {
  const recommendFromSpeech = options.speechRecommendations ?? loadSpeechConfig().recommendations;
  const result = current.result;
  if (!result || result.kind !== 'protocol') throw new Error('The evaluation has no protocol result');
  const map = loadMapping();
  const byVar = new Map(map.variables.map((v) => [v.variable, v]));
  const names = variableNames(result.variables);
  const snap = snapshot(current, result);
  const titles = new Map<string, string>([...result.notReached, ...result.tasks].map((t) => [t.nodeId, t.title]));
  const loaded = definitionOf(result);
  for (const n of loaded?.definition.nodes ?? []) if (!titles.has(n.id)) titles.set(n.id, n.title);

  const domains: VariableFinding[] = [];
  const quiet: ClinicalFindings['quiet'] = [];
  for (const [id, info] of names) {
    const m = byVar.get(id);
    const mine = result.evidence.filter((ev) => ev.variable === id && ev.status !== 'not_observed');
    const v = snap.variables[id]!;
    if (!mine.length) {
      quiet.push({ variable: id, name: info.name, coverage: v.coverage });
      continue;
    }
    domains.push({
      variable: id,
      name: info.name,
      domain: m?.domain ?? info.name,
      instrument: info.instrument,
      instrumentName: m?.instrumentName ?? info.instrument,
      observed: v.observed,
      sum: v.sum,
      unknown: v.unknown,
      simulated: mine.filter((ev) => ev.status === 'simulated').length,
      coverage: v.coverage,
      marks: mine.map((ev) => ({
        nodeId: ev.nodeId,
        title: titles.get(ev.nodeId) ?? ev.nodeId,
        status: ev.status,
        weight: ev.weight,
        source: ev.source,
        description: ev.text,
        ...(ev.criterion ? { criterion: ev.criterion } : {}),
        ...(m?.items[ev.nodeId] ? { item: m.items[ev.nodeId] } : {}),
      })),
      recommendation: m?.recommendation ?? `Confirmar con ${info.instrument}.`,
      notes: (m?.notes ?? []).flatMap((n) => (typeof n === 'string' ? [n] : n.nodes.some((id) => mine.some((ev) => ev.nodeId === id)) ? [n.text] : [])),
      timeframe: m?.timeframe ?? null,
    });
  }

  const tasks = result.tasks;
  const motor = tasks.filter((t) => t.type === 'motor');
  const currentFull: ClinicalFindings['current'] = {
    ...snap,
    durationSeconds: current.durationSeconds,
    conversation: current.conversationMode === 'pipecat' ? 'voice' : 'simulated',
    vision: current.protocolExecution?.visionMode === 'mqtt' ? 'mqtt' : 'manual',
    communicationSupport: result.communicationSupport.enabled || result.communicationSupport.changes.length > 0,
    speechTolerance: toleranceUsed(result.speechTolerance),
    answered: tasks.filter((t) => t.status === 'answered').length,
    presentedWithoutAnswer: tasks.filter((t) => t.status === 'presented').length,
    invalidExhausted: tasks.filter((t) => t.status === 'invalid_exhausted').length,
    invalidAttempts: result.invalidAttempts?.length ?? 0,
    omittedByCommunication: tasks.filter((t) => t.status === 'omitted_communication').length,
    withdrawn: tasks.some((t) => t.status === 'withdrawn'),
    motorNotCompleted: motor.filter((t) => t.status !== 'completed').length,
    painInvalid: result.pain.filter((p) => !p.valid || p.value === null).length,
    simulatedObservations: result.evidence.filter((ev) => ev.status === 'simulated').length,
    patientSpoke: (result.answers ?? []).some((a) => a.source === 'patient'),
  };

  // Evolution: every previous evaluation in the window, partial ones included and flagged.
  const earlier = previousEvaluations(current, history);
  const previous = earlier.map(({ e, result: r }) => snapshot(e, r));
  // How the person spoke, compared with the same earlier evaluations.
  const speech = buildSpeechFindings({ e: current, result }, earlier);
  const versions = [...new Set([...previous.map((p) => p.protocolVersion), snap.protocolVersion])];
  const changes: VariableChange[] = [];
  const last = previous.at(-1);
  const first = previous.length > 1 ? previous[0]! : null;
  if (last)
    for (const [id, info] of names) {
      const before = last.variables[id];
      const now = snap.variables[id]!;
      if (!before || (!before.sum && !now.sum)) continue;
      changes.push({
        variable: id,
        name: info.name,
        from: before.sum,
        to: now.sum,
        delta: now.sum - before.sum,
        fromFirst: first?.variables[id] ? now.sum - first.variables[id]!.sum : null,
        coverageChanged: !!before.coverage && !!now.coverage && before.coverage.evaluated !== now.coverage.evaluated,
      });
    }
  const maxPain = (p: number[]) => (p.length ? Math.max(...p) : null);
  const painChange = last && (last.pain.length || snap.pain.length) ? { from: maxPain(last.pain), to: maxPain(snap.pain) } : null;

  // Recommendations and limitations are fixed by rules: the model never writes them.
  const recommendations = domains.map((d) => `${d.name} (variable ${d.variable}): ${d.recommendation}`);
  const r3 = result.structure?.rules.find((r) => r.id === 'R3');
  if (currentFull.patientSpoke && !domains.some((d) => d.variable === 13))
    recommendations.push(
      `Disartria (variable 13): valorar la articulación en las respuestas de la persona${r3 ? ' (regla R3)' : ''}; el sistema no la marca de forma automática${recommendFromSpeech && speech.status === 'available' ? ', aunque los indicadores de «Habla y expresión» pueden orientar' : ''}.`,
    );
  const speechExtra = speechNotes(speech, (v) => byVar.get(v)?.instrumentName ?? names.get(v)?.instrument ?? null, recommendFromSpeech);
  recommendations.push(...speechExtra.recommendations);
  const missing = snap.tasks.total - snap.tasks.reached;
  if (result.outcome !== 'completed' && missing > 0)
    recommendations.push(`Completar la valoración en otra sesión: ${missing} de ${snap.tasks.total} tareas no se alcanzaron.`);

  const limitations = [
    'Borrador generado a partir de una actividad sin validación clínica: las marcas son orientativas y no equivalen a la puntuación de los instrumentos de referencia ni a un diagnóstico.',
  ];
  if (result.outcome !== 'completed')
    limitations.push(
      `La valoración quedó ${outcomeText(result.outcome)} (${snap.tasks.reached} de ${snap.tasks.total} tareas alcanzadas): la ausencia de marcas en las tareas no evaluadas no indica normalidad.`,
    );
  if (result.reconstructed) limitations.push('El resultado se reconstruyó a partir de un punto de control guardado y puede estar incompleto.');
  if (currentFull.conversation === 'simulated')
    limitations.push('La conversación se hizo en modo simulado: las respuestas no proceden de la voz de la persona.');
  if (snap.motor.declared)
    limitations.push(`${snap.motor.declared} ${snap.motor.declared === 1 ? 'tarea física se dio' : 'tareas físicas se dieron'} por completada${snap.motor.declared === 1 ? '' : 's'} solo por lo que declaró la persona, sin confirmación visual.`);
  if (snap.motor.manual)
    limitations.push(`${snap.motor.manual} ${snap.motor.manual === 1 ? 'tarea física se registró' : 'tareas físicas se registraron'} de forma manual, sin visión.`);
  if (currentFull.simulatedObservations)
    limitations.push(`${currentFull.simulatedObservations} ${currentFull.simulatedObservations === 1 ? 'observación procede' : 'observaciones proceden'} de simulación manual y no se suman.`);
  const unknown = domains.reduce((n, d) => n + d.unknown, 0);
  if (unknown) limitations.push(`${unknown} ${unknown === 1 ? 'observación quedó' : 'observaciones quedaron'} sin determinar y no se suman: requieren el juicio de la terapeuta.`);
  if (currentFull.speechTolerance)
    limitations.push(
      `Se usó la escucha adaptada al habla (${toleranceWhy(currentFull.speechTolerance)}): se aceptaron respuestas aproximadas o mal pronunciadas y no se insistió más de una vez.`,
    );
  if (currentFull.omittedByCommunication)
    limitations.push(`Se usó la adaptación de comunicación: ${currentFull.omittedByCommunication} ${currentFull.omittedByCommunication === 1 ? 'pregunta no se evaluó' : 'preguntas no se evaluaron'}.`);
  if (snap.pain.length) limitations.push('El dolor se recoge en una escala de 0 a 5; el BPI-SF usa 0 a 10 y no son intercambiables.');
  for (const d of domains) {
    if (d.timeframe) limitations.push(`${d.name}: ${d.timeframe}`);
    for (const note of d.notes) if (!limitations.includes(note)) limitations.push(note);
  }
  if (versions.length > 1)
    limitations.push(
      `Las valoraciones comparadas usan distintas versiones del protocolo (${versions.map((v) => `v${v}`).join(', ')}): las tareas y marcas posibles difieren entre versiones.`,
    );
  const partialBefore = previous.filter((p) => p.outcome !== 'completed').length;
  if (partialBefore)
    limitations.push(`${partialBefore} de las ${previous.length} valoraciones anteriores no se completaron; se comparan igualmente, indicando su cobertura.`);
  if (changes.some((c) => c.coverageChanged))
    limitations.push('En algunas variables cambió el número de tareas evaluadas entre valoraciones: parte de la diferencia puede deberse a la cobertura.');
  limitations.push(...speechExtra.limitations);

  return {
    rulesVersion: 'clinical-findings-2',
    mappingVersion: map.version,
    current: currentFull,
    domains,
    quiet,
    evolution: { windowMonths: WINDOW_MONTHS, previous, versions, changes, painChange },
    recommendations,
    limitations,
    speech,
  };
}

/** The adapted listening as the report needs it: whether it was on at any point, why, and what was heard. */
function toleranceUsed(t: ProtocolResult['speechTolerance']): ClinicalFindings['current']['speechTolerance'] {
  const on = t?.changes.find((c) => c.active);
  if (!t || !on) return null;
  return { source: on.source, reasons: [...new Set(t.changes.filter((c) => c.active).flatMap((c) => c.reasons))] };
}
export function toleranceWhy(t: NonNullable<ClinicalFindings['current']['speechTolerance']>): string {
  if (t.source === 'profile') return 'por la ficha del paciente';
  if (t.source === 'therapist') return 'activada por la terapeuta';
  const heard = t.reasons.map((r) => DIFFICULTY_MARKER_LABEL[r as DifficultyMarker]).filter(Boolean);
  return heard.length ? `se notó al hablar: ${heard.join(', ')}` : 'se notó al hablar';
}
