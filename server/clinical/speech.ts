import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import type { SpeechFindings, SpeechIndicator, SpeechProfile, SpeechProfileId, SpeechTrend } from '../../shared/clinical';
import type { Evaluation } from '../../shared/domain';
import type { ProtocolResult } from '../../shared/protocol';
import type { SpeechRecord, SpeechTurn } from '../../shared/speech';
import { variableNames } from '../../shared/variables';
import { DIFFICULTY_LIMITS, rushed, turnRepetitions } from '../speech/difficulty';

/**
 * Indicators of how the person spoke, computed only by rules from the numbers the voice service measured.
 * There are no validated reference values for this population and device: unless the configuration sets a
 * range, the first evaluation is the person's baseline and the signals come from their own evolution.
 */
const root = resolve(import.meta.dirname, '../..');
const profileIds = ['animo', 'articulacion', 'lenguaje'] as const;
const configSchema = z
  .object({
    version: z.string(),
    description: z.string(),
    /** Whether the report derives recommendations from these indicators. Off until a study justifies the rule. */
    recommendations: z.boolean(),
    quality: z
      .object({
        minVoicedTurns: z.number().int().min(1),
        minSpeechSeconds: z.number().min(0),
        minSnrDb: z.number(),
        rateMinWords: z.number().int().min(1),
        rateMinSpeechMs: z.number().int().min(0),
        rateMinTurns: z.number().int().min(1),
        minPauses: z.number().int().min(1),
        minLatencies: z.number().int().min(1),
        minVoiceFrames: z.number().int().min(1),
        minAsrTurns: z.number().int().min(1),
        minOpenAnswers: z.number().int().min(1),
        minLexicalWindows: z.number().int().min(1),
        minWordsForRates: z.number().int().min(1),
        minSecondsForLongPauses: z.number().min(1),
      })
      .strict(),
    profiles: z.array(
      z
        .object({
          id: z.enum(profileIds),
          title: z.string(),
          relatesTo: z.string(),
          literature: z.string(),
          variables: z.array(z.number().int().min(1)),
          note: z.string(),
          sources: z.array(z.string()),
        })
        .strict(),
    ),
    indicators: z.array(
      z
        .object({
          id: z.string(),
          profile: z.enum(profileIds),
          label: z.string(),
          unit: z.string(),
          decimals: z.number().int().min(0).max(3),
          direction: z.enum(['up', 'down']),
          minChange: z.number().min(0),
          reference: z.object({ low: z.number().nullable(), high: z.number().nullable(), source: z.string() }).strict().nullable(),
          sources: z.array(z.string()),
        })
        .strict(),
    ),
    sources: z.record(z.string(), z.object({ cite: z.string(), doi: z.string().nullable() }).strict()),
  })
  .strict();
export type SpeechConfig = z.infer<typeof configSchema>;
type Quality = SpeechConfig['quality'];
type Computed = { value: number | null; reason: string | null; basis: string | null };
type Session = { e: Evaluation; result: ProtocolResult };

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};
const nn = <T>(x: T | null | undefined): x is T => x !== null && x !== undefined;
export const duration = (s: number) => {
  const total = Math.round(s);
  return total >= 90 ? `${Math.floor(total / 60)} min${total % 60 ? ` ${total % 60} s` : ''}` : `${total} s`;
};
const seconds = (ms: number) => duration(ms / 1000);
const answers = (n: number) => `${n} ${n === 1 ? 'respuesta' : 'respuestas'}`;
const ok = (value: number, basis: string): Computed => ({ value, reason: null, basis });
const no = (reason: string): Computed => ({ value: null, reason, basis: null });
/** Timing measures leave out the physical tasks: speaking while moving is not comparable. */
const spoken = (t: SpeechTurn) => t.nodeType !== 'motor';

/** Pooled within-turn standard deviation: a change of level between turns (or of speaker) does not inflate it. */
function pooledSd(items: Array<{ n: number; sd: number }>): number | null {
  const df = sum(items.map((i) => i.n - 1));
  return df > 0 ? Math.sqrt(sum(items.map((i) => (i.n - 1) * i.sd * i.sd)) / df) : null;
}

const COMPUTE: Record<string, (s: { turns: SpeechTurn[]; record: SpeechRecord; result: ProtocolResult; q: Quality; noisy: boolean }) => Computed> = {
  speech_rate: ({ turns, q }) => {
    const r = rateTurns(turns, q);
    if (r.length < q.rateMinTurns) return no(`menos de ${q.rateMinTurns} respuestas con ${q.rateMinWords} palabras o más`);
    const ms = sum(r.map((t) => t.acoustic.speechMs));
    return ok((sum(r.map((t) => t.text!.syllables)) / ms) * 1000, `${answers(r.length)}, ${seconds(ms)} de habla`);
  },
  articulation_rate: ({ turns, q }) => {
    const r = rateTurns(turns, q).filter((t) => t.acoustic.articulationMs > 0);
    if (r.length < q.rateMinTurns) return no(`menos de ${q.rateMinTurns} respuestas con ${q.rateMinWords} palabras o más`);
    const ms = sum(r.map((t) => t.acoustic.articulationMs));
    return ok((sum(r.map((t) => t.text!.syllables)) / ms) * 1000, `${answers(r.length)}, ${seconds(ms)} articulando`);
  },
  pause_ratio: ({ turns, q }) => {
    const r = pauseTurns(turns, q);
    if (r.length < q.rateMinTurns) return no(`menos de ${q.rateMinTurns} respuestas con habla suficiente`);
    const ms = sum(r.map((t) => t.acoustic.speechMs));
    return ok((sum(r.map((t) => t.acoustic.pauseMs)) / ms) * 100, `${answers(r.length)}, ${seconds(ms)} de habla`);
  },
  pause_mean: ({ turns, q }) => {
    const r = pauseTurns(turns, q);
    const n = sum(r.map((t) => t.acoustic.pauses));
    if (n < q.minPauses) return no(`menos de ${q.minPauses} pausas`);
    return ok(sum(r.map((t) => t.acoustic.pauseMs)) / n / 1000, `${n} pausas`);
  },
  latency: ({ turns, q }) => {
    const asked = turns.filter((t) => (t.nodeType === 'question' || t.nodeType === 'pain') && !t.memory);
    const values = asked.map((t) => t.acoustic.latencyMs).filter(nn);
    const overlaps = asked.filter((t) => t.acoustic.overlap).length;
    if (values.length < q.minLatencies) return no(`menos de ${q.minLatencies} respuestas medibles tras la pregunta`);
    return ok(median(values)! / 1000, `${answers(values.length)}${overlaps ? `; ${overlaps} empezaron antes de que terminara la pregunta` : ''}`);
  },
  f0_sd: ({ turns, q, noisy }) => voiceSpread(turns, q, noisy, (t) => (t.acoustic.f0SdSt === null ? null : { n: t.acoustic.f0Frames, sd: t.acoustic.f0SdSt })),
  level_sd: ({ turns, q, noisy }) => voiceSpread(turns, q, noisy, (t) => (t.acoustic.levelSdDb === null ? null : { n: t.acoustic.levelFrames, sd: t.acoustic.levelSdDb })),
  fast_answers: ({ turns, q }) => {
    const judged = rateTurns(turns, q).filter((t) => rushed(t.acoustic, t.text) !== null);
    if (judged.length < q.rateMinTurns) return no(`menos de ${q.rateMinTurns} respuestas de ${seconds(DIFFICULTY_LIMITS.fastMinMs)} o más articulando`);
    const fast = judged.filter((t) => rushed(t.acoustic, t.text)).length;
    return ok((fast / judged.length) * 100, `${fast} de ${judged.length} respuestas`);
  },
  sound_repetitions: ({ turns, q, noisy }) => {
    const r = turns.filter((t) => spoken(t) && t.acoustic.voicedSegments > 0);
    // Evaluations from before this measure have neither count: an absence is not a zero.
    if (!r.some((t) => t.acoustic.repeats !== undefined || t.text?.partWords !== undefined)) return no('esta valoración es anterior a esta medida');
    // Noise hides repetitions from the voice service (fewer found, never more): a drop would read as an improvement.
    if (noisy) return no('ruido de fondo alto');
    const ms = sum(r.map((t) => t.acoustic.speechMs));
    if (ms < q.minSecondsForLongPauses * 1000) return no(`menos de ${q.minSecondsForLongPauses} s de habla`);
    const n = sum(r.map((t) => turnRepetitions(t.acoustic, t.text)));
    return ok(n / (ms / 60_000), `${n} en ${seconds(ms)} de habla`);
  },
  hnr: ({ turns, q, noisy }) => {
    if (noisy) return no('ruido de fondo alto');
    const r = turns.filter((t) => spoken(t) && t.acoustic.hnrDb !== null && t.acoustic.f0Frames > 0);
    const frames = sum(r.map((t) => t.acoustic.f0Frames));
    if (frames < q.minVoiceFrames) return no('poca voz sonora medible');
    return ok(sum(r.map((t) => t.acoustic.hnrDb! * t.acoustic.f0Frames)) / frames, `${seconds(frames * 10)} de voz sonora`);
  },
  asr_confidence: ({ turns, q }) => {
    const values = turns.filter((t) => t.transcribed && t.acoustic.asrLogprob !== null).map((t) => Math.exp(t.acoustic.asrLogprob!));
    if (values.length < q.minAsrTurns) return no(`menos de ${q.minAsrTurns} respuestas transcritas`);
    return ok((sum(values) / values.length) * 100, answers(values.length));
  },
  voice_without_text: ({ turns, q }) => {
    const voiced = turns.filter((t) => t.acoustic.voicedSegments > 0 && t.acoustic.articulationMs >= 500);
    if (voiced.length < q.minVoicedTurns) return no(`menos de ${q.minVoicedTurns} turnos con voz`);
    const lost = voiced.filter((t) => !t.transcribed).length;
    return ok((lost / voiced.length) * 100, `${lost} de ${voiced.length} turnos con voz`);
  },
  words_per_answer: ({ turns, q }) => {
    // A turn where another voice also spoke keeps no word counts (`text` null): it is not an answer to count here.
    const open = turns.filter((t) => t.transcribed && t.text && t.answerLength === 'open' && t.nodeType === 'question');
    if (open.length < q.minOpenAnswers) return no(`menos de ${q.minOpenAnswers} respuestas abiertas`);
    return ok(sum(open.map((t) => t.text!.words)) / open.length, `${open.length} respuestas abiertas`);
  },
  mattr: ({ record, q }) => {
    const l = record.lexical;
    if (l.windows < q.minLexicalWindows) return no(`menos de ${l.window + q.minLexicalWindows - 1} palabras en respuestas abiertas`);
    return ok(l.ttrSum / l.windows, `${l.tokens} palabras en respuestas abiertas`);
  },
  fillers: ({ turns, q }) => perHundredWords(turns, q, (t) => t.text!.fillers),
  repetitions: ({ turns, q }) => perHundredWords(turns, q, (t) => t.text!.repetitions),
  long_pauses: ({ turns, q }) => {
    const r = turns.filter((t) => spoken(t) && t.acoustic.voicedSegments > 0);
    const ms = sum(r.map((t) => t.acoustic.speechMs));
    if (ms < q.minSecondsForLongPauses * 1000) return no(`menos de ${q.minSecondsForLongPauses} s de habla`);
    const n = sum(r.map((t) => t.acoustic.longPauses));
    return ok(n / (ms / 60_000), `${n} en ${seconds(ms)} de habla`);
  },
  off_target: ({ record, result }) => {
    const off = offTarget(record, result);
    const total = (result.answers ?? []).filter((a) => a.source === 'patient').length + off;
    if (total < 5) return no('menos de 5 respuestas de la persona');
    return ok((off / total) * 100, `${off} de ${total} respuestas`);
  },
  repeat_requests: ({ result }) => {
    const n = sum(result.tasks.map((t) => t.repetitions.requested));
    return ok(n, `${result.tasks.length} tareas presentadas`);
  },
};
/** Answers that did not fit the question, leaving out those spoken in another voice than the patient's. */
function offTarget(record: SpeechRecord | undefined, result: ProtocolResult) {
  const other = new Set(record?.otherVoice ?? []);
  return (result.invalidAttempts ?? []).filter(
    (a) => (a.reason === 'ambiguous' || a.reason === 'not_pertinent') && !(a.inputTurnId && other.has(a.inputTurnId)),
  ).length;
}
function rateTurns(turns: SpeechTurn[], q: Quality) {
  return turns.filter(
    (t) => spoken(t) && t.transcribed && t.text && t.text.words >= q.rateMinWords && t.acoustic.speechMs >= q.rateMinSpeechMs && t.acoustic.voicedSegments > 0,
  );
}
function pauseTurns(turns: SpeechTurn[], q: Quality) {
  return turns.filter((t) => spoken(t) && t.acoustic.voicedSegments > 0 && t.acoustic.speechMs >= q.rateMinSpeechMs);
}
function voiceSpread(turns: SpeechTurn[], q: Quality, noisy: boolean, pick: (t: SpeechTurn) => { n: number; sd: number } | null): Computed {
  if (noisy) return no('ruido de fondo alto');
  const items = turns.filter(spoken).map(pick).filter(nn).filter((i) => i.n >= 50);
  const frames = sum(items.map((i) => i.n));
  if (frames < q.minVoiceFrames) return no('poca voz medible');
  return ok(pooledSd(items)!, `${answers(items.length)}, ${seconds(frames * 10)} de voz`);
}
function perHundredWords(turns: SpeechTurn[], q: Quality, count: (t: SpeechTurn) => number): Computed {
  const r = turns.filter((t) => t.transcribed && t.text);
  const words = sum(r.map((t) => t.text!.words));
  if (words < q.minWordsForRates) return no(`menos de ${q.minWordsForRates} palabras transcritas`);
  const n = sum(r.map(count));
  return ok((n / words) * 100, `${n} en ${words} palabras`);
}

let config: SpeechConfig | null = null;
export function loadSpeechConfig(): SpeechConfig {
  if (config) return config;
  const parsed = configSchema.parse(JSON.parse(readFileSync(resolve(root, 'config/clinical/speech-indicators.v1.json'), 'utf8')));
  const unknown = parsed.indicators.filter((i) => !COMPUTE[i.id]).map((i) => i.id);
  const missing = Object.keys(COMPUTE).filter((id) => !parsed.indicators.some((i) => i.id === id));
  const sources = [...parsed.indicators.flatMap((i) => i.sources), ...parsed.profiles.flatMap((p) => p.sources)].filter((s) => !parsed.sources[s]);
  if (unknown.length || missing.length || sources.length)
    throw new Error(`speech-indicators: unknown ${unknown.join(',')} missing ${missing.join(',')} sources ${sources.join(',')}`);
  config = parsed;
  return parsed;
}

type SessionValues = { status: SpeechFindings['status']; reason: string | null; sample: SpeechFindings['sample']; values: Map<string, Computed> };

/** The indicators of one evaluation, without comparing it with anything. */
export function speechValues(e: Evaluation, result: ProtocolResult, cfg = loadSpeechConfig()): SessionValues {
  const record = e.speech;
  const turns = record?.turns ?? [];
  const voiced = turns.filter((t) => t.acoustic.voicedSegments > 0);
  const snr = median(voiced.map((t) => t.acoustic.snrDb).filter(nn));
  const sample: SpeechFindings['sample'] = {
    turns: turns.length,
    transcribed: turns.filter((t) => t.transcribed).length,
    voiceWithoutText: voiced.filter((t) => !t.transcribed).length,
    speechSeconds: Math.round(sum(voiced.map((t) => t.acoustic.speechMs)) / 1000),
    words: sum(turns.map((t) => t.text?.words ?? 0)),
    openAnswers: turns.filter((t) => t.transcribed && t.text && t.answerLength === 'open' && t.nodeType === 'question').length,
    snrDb: snr === null ? null : Math.round(snr),
    noisy: snr !== null && snr < cfg.quality.minSnrDb,
    dropped: record?.dropped ?? 0,
    offTarget: offTarget(record, result),
  };
  const values = new Map<string, Computed>();
  if (!record || !turns.length) {
    const reason =
      e.conversationMode !== 'pipecat'
        ? 'la conversación se hizo en modo simulado, sin voz'
        : 'el servicio de voz no registró medidas de habla en esta valoración';
    return { status: 'not_available', reason, sample, values };
  }
  const q = cfg.quality;
  if (voiced.length < q.minVoicedTurns || sample.speechSeconds < q.minSpeechSeconds)
    return {
      status: 'insufficient',
      reason: `muestra de habla insuficiente: ${voiced.length} ${voiced.length === 1 ? 'turno' : 'turnos'} con voz y ${sample.speechSeconds} s de habla (mínimo ${q.minVoicedTurns} turnos y ${q.minSpeechSeconds} s)`,
      sample,
      values,
    };
  for (const ind of cfg.indicators) values.set(ind.id, COMPUTE[ind.id]!({ turns, record, result, q, noisy: sample.noisy }));
  return { status: 'available', reason: null, sample, values };
}

function trendOf(change: number, ind: SpeechConfig['indicators'][number]): SpeechTrend {
  // At the precision the report shows: a change written as «+5» is not called stable against a margin of 5.
  const shown = Number(change.toFixed(ind.decimals));
  if (Math.abs(shown) < ind.minChange) return 'stable';
  return (change > 0) === (ind.direction === 'up') ? 'toward' : 'away';
}

/** Speech findings of the current evaluation, compared with the earlier ones of the window (oldest first). */
export function buildSpeechFindings(current: Session, previous: Session[], cfg = loadSpeechConfig()): SpeechFindings {
  const now = speechValues(current.e, current.result, cfg);
  const before = previous.map((p) => ({ e: p.e, v: speechValues(p.e, p.result, cfg) })).filter((p) => p.v.status !== 'not_available');
  const names = variableNames(current.result.variables);
  const profiles: SpeechProfile[] = cfg.profiles.map((p) => {
    const indicators: SpeechIndicator[] = cfg.indicators
      .filter((i) => i.profile === p.id)
      .map((i) => {
        const c = now.values.get(i.id) ?? { value: null, reason: now.reason, basis: null };
        const earlier = before.map((b) => b.v.values.get(i.id)?.value ?? null).filter(nn);
        const prev = earlier.at(-1) ?? null;
        const first = earlier.length > 1 ? earlier[0]! : null;
        const change = c.value !== null && prev !== null ? c.value - prev : null;
        const ref = i.reference;
        return {
          id: i.id,
          profile: i.profile,
          label: i.label,
          unit: i.unit,
          decimals: i.decimals,
          direction: i.direction,
          value: c.value,
          reason: c.reason,
          basis: c.basis,
          previous: prev,
          first,
          change,
          changeFromFirst: c.value !== null && first !== null ? c.value - first : null,
          trend: change === null ? null : trendOf(change, i),
          outOfReference: !!ref && c.value !== null && ((ref.low !== null && c.value < ref.low) || (ref.high !== null && c.value > ref.high)),
        };
      });
    const content = p.variables.map((v) => {
      const mine = current.result.evidence.filter((ev) => ev.variable === v && ev.status === 'observed');
      return { variable: v, name: names.get(v)?.name ?? `Variable ${v}`, observed: mine.length, sum: sum(mine.map((ev) => ev.weight)) };
    });
    return {
      id: p.id as SpeechProfileId,
      title: p.title,
      relatesTo: p.relatesTo,
      literature: p.literature,
      note: p.note,
      indicators,
      toward: indicators.filter((i) => i.trend === 'toward').length,
      compared: indicators.filter((i) => i.trend !== null).length,
      content,
      sources: [...new Set([...p.sources, ...indicators.flatMap((i) => cfg.indicators.find((x) => x.id === i.id)!.sources)])].map((id) => ({
        id,
        cite: cfg.sources[id]!.cite,
        doi: cfg.sources[id]!.doi,
      })),
    };
  });
  return {
    rulesVersion: 'speech-indicators-1',
    status: now.status,
    reason: now.reason,
    sample: now.sample,
    history: before.map((b) => ({ evaluationId: b.e.id, startedAt: b.e.startedAt, status: b.v.status })),
    profiles,
  };
}

/** Indicators that point the way of the profile's condition: by evolution, or outside a configured range. */
export const signals = (p: SpeechProfile) => p.indicators.filter((i) => i.trend === 'toward' || (i.outOfReference && i.trend !== 'away'));

/**
 * Recommendations and limitations the speech findings add to the report (rules only). With `recommend` off (the
 * default in the configuration) the indicators are described and nothing is recommended from them: their relation
 * to a condition is not validated, and reading them is left to the clinician.
 */
export function speechNotes(
  s: SpeechFindings,
  instrumentOf: (variable: number) => string | null,
  recommend: boolean,
): { recommendations: string[]; limitations: string[] } {
  const recommendations: string[] = [];
  const limitations: string[] = [];
  if (s.status === 'not_available') return { recommendations, limitations };
  if (s.status === 'insufficient') {
    limitations.push(`Habla y expresión: ${s.reason}; los indicadores no se calcularon.`);
    return { recommendations, limitations };
  }
  if (!recommend)
    limitations.push(
      'Habla y expresión: de estos indicadores no se deriva ninguna recomendación, porque su relación con trastornos concretos no está validada; su interpretación corresponde a la terapeuta.',
    );
  const by = (id: SpeechProfileId) => s.profiles.find((p) => p.id === id)!;
  const ref = (v: number) => `variable ${v}${instrumentOf(v) ? ` · referencia: ${instrumentOf(v)}` : ''}`;
  const mood = signals(by('animo'));
  if (recommend && mood.length >= 2)
    recommendations.push(
      `Habla (ritmo y prosodia): ${mood.length} indicadores van en la dirección que la literatura asocia a síntomas depresivos (${mood.map((i) => i.label.toLowerCase()).join(', ')}); valorar el estado de ánimo (${ref(16)}).`,
    );
  const articulation = by('articulacion');
  const lost = articulation.indicators.find((i) => i.id === 'voice_without_text');
  const lostTurns = s.sample.voiceWithoutText;
  const motor = signals(articulation);
  if (recommend && (motor.length >= 2 || (lostTurns >= 2 && (lost?.value ?? 0) >= 10)))
    recommendations.push(
      `Habla (articulación y voz): ${[motor.length >= 2 ? `${motor.length} indicadores van en la dirección que la literatura asocia a la disartria` : '', lostTurns >= 2 ? `${lostTurns} turnos con voz no se pudieron transcribir` : ''].filter(Boolean).join('; ')}; valorar la inteligibilidad y la articulación (${ref(13)}).`,
    );
  const lang = signals(by('lenguaje'));
  const offCount = s.sample.offTarget;
  if (recommend && (lang.length >= 2 || offCount >= 3))
    recommendations.push(
      `Habla (lenguaje y coherencia): ${[lang.length >= 2 ? `${lang.length} indicadores van en la dirección que la literatura asocia a la afasia` : '', offCount >= 3 ? `${offCount} respuestas ambiguas o que no se ajustaban a la pregunta` : ''].filter(Boolean).join('; ')}; valorar el lenguaje (${ref(14)}).`,
    );

  const anyReference = s.profiles.some((p) => p.indicators.some((i) => i.outOfReference));
  limitations.push(
    anyReference
      ? 'Habla y expresión: los rangos de referencia configurados no están validados para esta población ni para este equipo; se interpretan sobre todo respecto a la propia persona.'
      : 'Habla y expresión: no hay valores de referencia validados para esta población ni para este equipo; los indicadores se interpretan respecto a la propia persona.',
    'Las medidas de habla dependen del micrófono, la distancia y el ruido de la sala: compare solo valoraciones hechas en condiciones parecidas.',
    'La lentitud, las pausas y la monotonía aparecen en la depresión, pero también en la disartria, la afasia, la fatiga, el deterioro cognitivo y con algunos fármacos: los indicadores de habla no permiten distinguirlas ni establecen un diagnóstico.',
    'El reconocimiento de voz tiende a omitir muletillas y repeticiones: sus recuentos son mínimos. El tiempo hasta responder incluye retardos técnicos del sistema, constantes entre valoraciones con el mismo equipo.',
  );
  if (s.sample.noisy)
    limitations.push(`La relación señal/ruido mediana fue de ${s.sample.snrDb} dB: no se valoran el tono, la intensidad ni la calidad de la voz.`);
  if (s.sample.dropped) limitations.push(`Se registraron más turnos de habla de los que se conservan: ${s.sample.dropped} no entran en los indicadores.`);
  const notComputed = s.profiles.flatMap((p) => p.indicators).filter((i) => i.value === null).length;
  if (notComputed) limitations.push(`${notComputed} ${notComputed === 1 ? 'indicador de habla no se pudo calcular' : 'indicadores de habla no se pudieron calcular'} con esta muestra (se indica el motivo en los datos).`);
  return { recommendations, limitations };
}
