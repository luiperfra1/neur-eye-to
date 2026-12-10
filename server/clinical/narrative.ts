import type { ClinicalFindings, Coverage, SectionId, SessionSnapshot } from '../../shared/clinical';
import { marks, monthsBetween, num, outcomeText } from './findings';

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const cov = (c: Coverage | null) => (c ? `${c.evaluated} de ${c.total} tareas que pueden marcarla` : 'cobertura desconocida');
const ago = (from: string, to: string) => {
  const m = monthsBetween(from, to);
  return m === 0 ? 'este mes' : `hace ${plural(m, 'mes', 'meses')}`;
};
const minutes = (s: number) => Math.max(1, Math.round(s / 60));
const change = (delta: number) => (delta > 0 ? `${num(delta)} más de marcas` : delta < 0 ? `${num(-delta)} menos de marcas` : 'sin cambios');

/** Rule-based wording of every section: always available, and the fallback for any section the model fails. */
export function templateSections(f: ClinicalFindings): Record<SectionId, string> {
  const c = f.current;
  const prev = f.evolution.previous;
  const marked = f.domains.filter((d) => d.observed);

  const sintesis = [
    `Valoración ${outcomeText(c.outcome)} de la actividad «Poner la mesa» (protocolo v${c.protocolVersion}): se alcanzaron ${c.tasks.reached} de ${c.tasks.total} tareas en unos ${plural(minutes(c.durationSeconds), 'minuto', 'minutos')} de actividad.`,
    marked.length
      ? `Se observaron marcas en ${plural(marked.length, 'variable', 'variables')} de 16: ${marked.map((d) => `${d.name} (${marks(d.sum)})`).join(', ')}.`
      : 'No se observaron marcas en ninguna variable.',
    f.domains.some((d) => d.unknown) ? `Quedaron ${plural(f.domains.reduce((n, d) => n + d.unknown, 0), 'observación', 'observaciones')} sin determinar, pendientes del juicio de la terapeuta.` : '',
    c.pain.length ? `Dolor referido en la escala de 0 a 5: ${c.pain.join(' → ')}.` : '',
    prev.length
      ? `Se compara con ${plural(prev.length, 'valoración anterior', 'valoraciones anteriores')} de los últimos ${f.evolution.windowMonths} meses${f.evolution.versions.length > 1 ? `, con distintas versiones del protocolo (${f.evolution.versions.map((v) => `v${v}`).join(', ')})` : ''}.`
      : `No hay valoraciones anteriores en los últimos ${f.evolution.windowMonths} meses.`,
  ]
    .filter(Boolean)
    .join(' ');

  const dominios = f.domains.length
    ? f.domains
        .map((d) => {
          const head = `${d.name} (variable ${d.variable} · referencia: ${d.instrumentName}): ${plural(d.observed, 'marca observada', 'marcas observadas')} (${marks(d.sum)}) en ${cov(d.coverage)}.`;
          const lines = d.marks.map(
            (m) =>
              `«${m.title}»: ${m.description || 'observación registrada'}${m.status === 'unknown' ? ' (sin determinar)' : m.status === 'simulated' ? ' (simulada, no se suma)' : ''}${m.item ? `; correspondencia: ${m.item}` : ''}.`,
          );
          return [head, ...lines].join(' ');
        })
        .join('\n\n')
    : 'No hay hallazgos en ningún dominio.';

  const motor = c.motor;
  const interaccion = [
    c.conversation === 'voice' ? 'La conversación se hizo por voz con el asistente.' : 'La conversación se hizo en modo simulado, sin voz.',
    `Respondió a ${plural(c.answered, 'pregunta', 'preguntas')}${c.presentedWithoutAnswer ? `; ${plural(c.presentedWithoutAnswer, 'se presentó', 'se presentaron')} sin respuesta` : ''}${c.invalidExhausted ? ` y ${c.invalidExhausted} ${c.invalidExhausted === 1 ? 'agotó' : 'agotaron'} los intentos válidos` : ''}${c.invalidAttempts ? ` (${plural(c.invalidAttempts, 'respuesta no válida', 'respuestas no válidas')} en total)` : ''}.`,
    c.repetitions.requested || c.repetitions.automatic
      ? `Pidió ${plural(c.repetitions.requested, 'repetición', 'repeticiones')} y el asistente repitió ${plural(c.repetitions.automatic, 'vez', 'veces')} por falta de respuesta.`
      : 'No pidió repeticiones ni hizo falta repetir ninguna instrucción por falta de respuesta.',
    motor.total
      ? `Tareas físicas: ${motor.completed} de ${motor.total} completadas (${[
          motor.byVision ? `${motor.byVision} confirmadas por visión` : '',
          motor.declared ? `${motor.declared} declaradas por la persona` : '',
          motor.manual ? `${motor.manual} registradas manualmente` : '',
        ]
          .filter(Boolean)
          .join(', ') || 'ninguna confirmada'})${c.motorNotCompleted ? `; ${plural(c.motorNotCompleted, 'quedó', 'quedaron')} sin completar` : ''}.`
      : '',
    c.communicationSupport ? 'Se utilizó la adaptación de comunicación.' : '',
    c.withdrawn ? 'La persona pidió retirarse en algún momento.' : '',
  ]
    .filter(Boolean)
    .join(' ');

  let evolucion: string;
  if (!prev.length) evolucion = `No hay valoraciones anteriores de esta persona en los últimos ${f.evolution.windowMonths} meses.`;
  else {
    const list = prev
      .map((p) => `${ago(p.startedAt, c.startedAt)}, v${p.protocolVersion}, ${outcomeText(p.outcome)} (${p.tasks.reached} de ${p.tasks.total} tareas)`)
      .join('; ');
    const moved = f.evolution.changes.filter((x) => x.delta);
    const still = f.evolution.changes.filter((x) => !x.delta);
    evolucion = [
      `Se compara con ${plural(prev.length, 'valoración', 'valoraciones')} de los últimos ${f.evolution.windowMonths} meses: ${list}.`,
      f.evolution.versions.length > 1 ? `Atención: las valoraciones usan distintas versiones del protocolo (${f.evolution.versions.map((v) => `v${v}`).join(', ')}).` : '',
      moved.length
        ? `Respecto a la anterior: ${moved.map((x) => `${x.name} de ${marks(x.from)} a ${marks(x.to)} (${change(x.delta)}${x.coverageChanged ? ', con distinta cobertura' : ''})`).join('; ')}.`
        : 'Respecto a la anterior no cambia ninguna variable con marcas.',
      still.length ? `Sin cambios: ${still.map((x) => `${x.name} (${marks(x.to)})`).join(', ')}.` : '',
      prev.length > 1 && moved.some((x) => x.fromFirst !== null)
        ? `Desde la primera valoración del periodo: ${f.evolution.changes.filter((x) => x.fromFirst).map((x) => `${x.name} ${change(x.fromFirst!)}`).join('; ') || 'sin cambios'}.`
        : '',
      f.evolution.painChange
        ? `Dolor máximo referido (0–5): de ${f.evolution.painChange.from ?? 'sin medida'} a ${f.evolution.painChange.to ?? 'sin medida'}.`
        : '',
    ]
      .filter(Boolean)
      .join(' ');
  }

  return {
    sintesis,
    dominios,
    interaccion,
    evolucion,
    recomendaciones: f.recommendations.length ? f.recommendations.map((r) => `• ${r}`).join('\n') : 'Sin recomendaciones derivadas de las marcas.',
    limitaciones: f.limitations.map((l) => `• ${l}`).join('\n'),
  };
}

const snapshotFacts = (p: SessionSnapshot, now: string) => ({
  cuando: ago(p.startedAt, now),
  version_protocolo: p.protocolVersion,
  resultado: outcomeText(p.outcome),
  tareas: `${p.tasks.reached} de ${p.tasks.total}`,
});

/**
 * What the model receives: the findings in plain Spanish, already formatted, without names, codes,
 * dates or identifiers. It may only word them.
 */
export function factsForModel(f: ClinicalFindings): Record<string, unknown> {
  const c = f.current;
  return {
    actividad: 'Poner la mesa',
    total_variables: 16,
    valoracion: {
      version_protocolo: c.protocolVersion,
      resultado: outcomeText(c.outcome),
      tareas_alcanzadas: `${c.tasks.reached} de ${c.tasks.total}`,
      minutos: minutes(c.durationSeconds),
      conversacion: c.conversation === 'voice' ? 'por voz con el asistente' : 'simulada, sin voz',
      tareas_fisicas_por: c.vision === 'mqtt' ? 'visión automática' : 'registro manual',
      adaptacion_comunicacion: c.communicationSupport,
      reconstruida: c.reconstructed,
    },
    dominios: f.domains.map((d) => ({
      variable: d.variable,
      nombre: d.name,
      instrumento_de_referencia: d.instrumentName,
      marcas_observadas: d.observed,
      suma_de_marcas: marks(d.sum),
      sin_determinar: d.unknown,
      simuladas_no_sumadas: d.simulated,
      cobertura: cov(d.coverage),
      observaciones: d.marks.map((m) => ({
        tarea: m.title,
        observacion: m.description,
        estado: m.status === 'observed' ? 'observada' : m.status === 'unknown' ? 'sin determinar' : 'simulada',
        ...(m.criterion ? { criterio: m.criterion } : {}),
        ...(m.item ? { correspondencia: m.item } : {}),
      })),
    })),
    sin_marcas: f.quiet.map((q) => ({ nombre: q.name, cobertura: cov(q.coverage) })),
    dolor_escala_0_a_5: c.pain,
    interaccion: {
      preguntas_respondidas: c.answered,
      presentadas_sin_respuesta: c.presentedWithoutAnswer,
      intentos_agotados: c.invalidExhausted,
      respuestas_no_validas: c.invalidAttempts,
      repeticiones_pedidas: c.repetitions.requested,
      repeticiones_automaticas: c.repetitions.automatic,
      tareas_fisicas: {
        completadas: c.motor.completed,
        total: c.motor.total,
        confirmadas_por_vision: c.motor.byVision,
        declaradas_por_la_persona: c.motor.declared,
        registradas_manualmente: c.motor.manual,
        sin_completar: c.motorNotCompleted,
      },
      pidio_retirarse: c.withdrawn,
    },
    evolucion: {
      ventana_meses: f.evolution.windowMonths,
      valoraciones_anteriores: f.evolution.previous.map((p) => snapshotFacts(p, c.startedAt)),
      versiones_del_protocolo: f.evolution.versions,
      cambios_respecto_a_la_anterior: f.evolution.changes.map((x) => ({
        variable: x.name,
        antes: marks(x.from),
        ahora: marks(x.to),
        cambio: change(x.delta),
        ...(x.fromFirst !== null ? { desde_la_primera: change(x.fromFirst) } : {}),
        cobertura_distinta: x.coverageChanged,
      })),
      dolor_maximo: f.evolution.painChange ? { antes: f.evolution.painChange.from, ahora: f.evolution.painChange.to } : null,
    },
    limitaciones: f.limitations,
  };
}

const NUMBER = /\d+(?:[.,]\d+)?/g;
const canonical = (s: string) => String(Number(s.replace(',', '.')));
/** A figure and what it counts («9 marcas», «1,5 más de marcas», «3 de 40 tareas»), singular and plural folded. */
const PAIR =
  /(\d+(?:[.,]\d+)?)\s+(?:(?:más|menos)\s+de\s+|de\s+(?:las\s+|los\s+)?\d+\s+)?(marcas?|tareas?|preguntas?|repetici(?:ón|on|ones)|vez|veces|mes(?:es)?|minutos?|valoraci(?:ón|on|ones)|variables?|observaci(?:ón|on|ones)|respuestas?|intentos?|medidas?)\b/gi;
const UNIT: Array<[RegExp, string]> = [
  [/^marca/i, 'marca'],
  [/^tarea/i, 'tarea'],
  [/^pregunta/i, 'pregunta'],
  [/^repetici/i, 'repeticion'],
  [/^ve[zc]/i, 'vez'],
  [/^mes/i, 'mes'],
  [/^minuto/i, 'minuto'],
  [/^valoraci/i, 'valoracion'],
  [/^variable/i, 'variable'],
  [/^observaci/i, 'observacion'],
  [/^respuesta/i, 'respuesta'],
  [/^intento/i, 'intento'],
  [/^medida/i, 'medida'],
];
const pairs = (text: string) =>
  new Set([...text.matchAll(PAIR)].map((m) => `${canonical(m[1]!)} ${UNIT.find(([re]) => re.test(m[2]!))?.[1] ?? m[2]!.toLowerCase()}`));
/** Words that would turn observations into a diagnosis or a prognosis, unless the findings already use them. */
const FORBIDDEN = /\b(demencia|alzh?eimer|parkinson|ictus|trastorno|deterioro cognitivo|diagnostica|diagnosticad[oa]|padece|sufre de|pron[oó]stico|grave|severo|severa|leve|moderad[oa])\b/gi;

/**
 * Why a section written by the model cannot be used, or null when it only words the findings. Every figure must
 * exist in the findings, and every counted figure («9 marcas») must count the same thing there or in the
 * rule-based wording of the same findings.
 */
export function rejectReason(text: string, facts: Record<string, unknown>, template: Partial<Record<SectionId, string>> = {}): string | null {
  if (!text.trim()) return 'vacía';
  const source = `${JSON.stringify(facts)}\n${Object.values(template).join('\n')}`;
  const allowed = new Set((source.match(NUMBER) ?? []).map(canonical));
  const extra = (text.match(NUMBER) ?? []).map(canonical).filter((n) => !allowed.has(n));
  if (extra.length) return `cifras que no están en los hallazgos: ${[...new Set(extra)].join(', ')}`;
  const known = pairs(source);
  const unknown = [...pairs(text)].filter((p) => !known.has(p));
  if (unknown.length) return `cifras que no cuentan lo mismo que en los hallazgos: ${unknown.join(', ')}`;
  const lower = source.toLowerCase();
  const words = [...new Set((text.match(FORBIDDEN) ?? []).map((w) => w.toLowerCase()))].filter((w) => !lower.includes(w));
  if (words.length) return `términos diagnósticos o de gravedad: ${words.join(', ')}`;
  return null;
}
