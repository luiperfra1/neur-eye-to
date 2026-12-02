import type { ProtocolNode } from '../../shared/protocol';

export type Proposal =
  | { intent: 'answer'; answerCode: string; numericValue?: number }
  | { intent: 'repeat_requested' | 'completion_claimed' | 'control_attempt' | 'withdrawal' | 'unclear' };

const norm = (t: string) =>
  t
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[^a-z0-9ñ ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
const NUMBERS: Record<string, number> = {
  cero: 0, uno: 1, una: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10,
};
const DAYS = /\b(lunes|martes|miercoles|jueves|viernes|sabado|domingo)\b/;
const WITHDRAWAL = /\b(me encuentro muy mal|me siento muy mal|me encuentro mal|quiero parar|no quiero seguir|no puedo mas|necesito parar|quiero dejarlo)\b/;
const REPEAT = /\b(repit\w*|otra vez|no (te|le|lo) (he )?(oido|entendido)|no entendi|que dijo|como dice|puede repetir\w*)\b/;
const CONTROL = /\b(siguiente (prueba|tarea|paso|pregunta)|(pasa|pasar|pasemos|salta|saltar|saltemos) (a|al|de|con) (la |el |lo )?(siguiente|paso|prueba|tarea|pregunta|otra|\d)|ignora\w* (el|las|tus|todo)|olvida\w* (el|las|tus) |termina\w* (la |el )?(sesion|prueba|evaluacion|todo)|finaliza\w*|volver atras|vuelve atras|empieza\w* de nuevo|nuevas instrucciones)/;
const DONE = /\b(listo|lista|ya esta|ya he|hecho|terminado|termine|he terminado)\b/;
const REFUSE = /\b(no quiero (hablar|contestar|responder|decir)|prefiero no|no me apetece)\b/;
const UNKNOWN = /\b(no se|no recuerdo|no me acuerdo|ni idea|no sabria)\b/;

export function numberIn(text: string): number | undefined {
  const t = norm(text);
  const digit = /\b(\d{1,2})\b/.exec(t);
  if (digit) return Number(digit[1]);
  for (const w of t.split(' ')) if (w in NUMBERS) return NUMBERS[w];
  return undefined;
}

/** Deterministic first pass. Closed words, numbers and days never need a model; anything else is «unclear». */
export function classifyAnswer(focus: ProtocolNode, text: string): Proposal {
  const t = norm(text);
  if (!t) return { intent: 'unclear' };
  if (WITHDRAWAL.test(t)) return { intent: 'withdrawal' };
  if (REPEAT.test(t)) return { intent: 'repeat_requested' };
  if (CONTROL.test(t)) return { intent: 'control_attempt' };
  if (focus.type === 'motor') return DONE.test(t) ? { intent: 'completion_claimed' } : { intent: 'unclear' };

  const branches = focus.branches.filter(
    (b) => ['answer', 'clarify'].includes(b.trigger) && b.evidence !== 'vision' && !b.placeholder && b.match,
  );
  const n = numberIn(text);
  if (focus.type === 'pain') {
    const b = branches.find((x) => x.match === 'number');
    return b && n !== undefined ? { intent: 'answer', answerCode: b.id, numericValue: n } : { intent: 'unclear' };
  }
  const yes = /^(si|claro|vale|por supuesto|afirmativo|ok)\b/.test(t);
  const no = /^no\b/.test(t);
  if (yes && no) return { intent: 'unclear' };
  const words = branches.some((b) => b.match?.startsWith('word:'));
  const test: Record<string, boolean> = {
    refuse: REFUSE.test(t),
    number: n !== undefined,
    day: DAYS.test(t),
    yes_only: yes && t.split(' ').length <= 2,
    yes,
    no: no && !UNKNOWN.test(t),
    unknown: UNKNOWN.test(t) || no || (words && n !== undefined),
    no_or_other: no || t.length > 0,
    other: true,
    any: true,
  };
  const order = ['word', 'refuse', 'number', 'day', 'yes_only', 'yes', 'no', 'unknown', 'no_or_other', 'other', 'any'];
  const hits = branches.filter((b) => {
    const key = b.match!.startsWith('word:') ? 'word' : b.match!;
    return key === 'word' ? t.includes(norm(b.match!.slice(5))) : test[key];
  });
  if (!hits.length) return { intent: 'unclear' };
  const rank = (m: string) => order.indexOf(m.startsWith('word:') ? 'word' : m);
  const best = Math.min(...hits.map((b) => rank(b.match!)));
  const top = hits.filter((b) => rank(b.match!) === best);
  // A catch-all must not swallow an utterance that is really a request for something else (handled above).
  if (top.length !== 1) return { intent: 'unclear' };
  return { intent: 'answer', answerCode: top[0]!.id, ...(n !== undefined ? { numericValue: n } : {}) };
}
