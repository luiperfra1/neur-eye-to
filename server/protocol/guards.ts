import type { AnswerFacts } from '../../shared/protocol';

export type GuardResult = 'applies' | 'not_applicable' | 'unknown';
export type GuardContext = { facts?: AnswerFacts; referenceDate: string; clarifyCount: number };

const fold = (t: string) => t.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');

/** Weekday of the frozen reference date in Europe/Madrid, folded to plain lowercase. */
export function weekdayOf(referenceDate: string): string | null {
  const date = new Date(`${referenceDate}T12:00:00Z`);
  if (Number.isNaN(date.getTime())) return null;
  return fold(new Intl.DateTimeFormat('es-ES', { weekday: 'long', timeZone: 'Europe/Madrid' }).format(date));
}

/**
 * Conditions of the annex that depend on a fact beyond the branch that was taken. Every other
 * condition only names the outcome that selected the branch, so it holds by selection.
 * A condition without enough information never becomes a positive observation.
 */
export function evaluateGuard(condition: string | null | undefined, ctx: GuardContext): GuardResult {
  if (!condition) return 'applies';
  if (condition === 'Si el día no es correcto') {
    const expected = weekdayOf(ctx.referenceDate);
    if (!expected || !ctx.facts?.day) return 'unknown';
    return fold(ctx.facts.day) === expected ? 'not_applicable' : 'applies';
  }
  if (condition === 'Si el contenido no es positivo') {
    if (!ctx.facts?.mood) return 'unknown';
    return ctx.facts.mood === 'positive' ? 'not_applicable' : 'applies';
  }
  // The text alone cannot say whether the person remembers or sits in the right place.
  // Neither can it say where the person looked (F0.2: it needs the gaze of the vision system or the therapist).
  if (
    condition === 'Si no recuerda la silla o no se sienta en la misma' ||
    condition === 'Si no recuerda dónde los dejó' ||
    condition === 'Si dirige la mirada hacia el imán'
  )
    return 'unknown';
  if (condition.startsWith('Si se repite 2 veces')) return ctx.clarifyCount >= 2 ? 'applies' : 'not_applicable';
  return 'applies';
}
