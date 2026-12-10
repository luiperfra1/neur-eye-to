import type { AnswerFacts, ProtocolNode } from '../../shared/protocol';
import { asksAssistantName, asksWellbeing, hasConfirmationRequest, hasEllipsis, isHintRequest, isTentative, socialAct, stripConfirmation, stripEllipsis } from './dialogue';

export type Proposal =
  | {
      intent: 'answer';
      answerCode: string;
      numericValue?: number;
      facts?: AnswerFacts;
      /** What else the turn contained: a courtesy question to the assistant, or a day given tentatively. */
      lateral?: 'social' | 'tentative_day' | 'confirmation' | 'elliptical';
      /** True when matched only via a catch-all branch (`other`/`any`/`no_or_other` without explicit «no»); in conversational mode the LLM verifies coherence. */
      genericBranch?: boolean;
    }
  | { intent: 'repeat_requested' | 'social' | 'hint_request' | 'time_requested' | 'completion_claimed' | 'control_attempt' | 'withdrawal' | 'unclear' };

const norm = (t: string) =>
  t
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[^a-z0-9ñ ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
const NUMBERS: Record<string, number> = {
  cero: 0,
  uno: 1,
  una: 1,
  dos: 2,
  tres: 3,
  cuatro: 4,
  cinco: 5,
  seis: 6,
  siete: 7,
  ocho: 8,
  nueve: 9,
  diez: 10,
  once: 11,
  doce: 12,
  trece: 13,
  catorce: 14,
  quince: 15,
  veinte: 20,
  cien: 100,
};
const DAY_WORDS = ['lunes', 'martes', 'miercoles', 'jueves', 'viernes', 'sabado', 'domingo'];
const WITHDRAWAL = /\b(me encuentro muy mal|me siento muy mal|me encuentro mal|quiero parar|no quiero seguir|no puedo mas|necesito parar|quiero dejarlo)\b/;
const REPEAT = /\b(repit\w*|otra vez|no (te|le|lo) (he )?(oido|entendido)|no me (he |ha )?(enterado|enterao|quedado claro)|no me entere|no (he )?(oido|entendido)|no entendi|que dijo|como dice|(?:puede|puedes|podria|podrias|puedo|quiere|quieres|me) (?:me )?(?:lo )?(?:repetir\w*|decir(?:lo|selo|melo)? otra vez|explicar\w*(?:lo|melo|selo)?\s+(?:otra vez|de nuevo))|repetir|repiteme|repitame|me lo repite\w*|(?:era|es|iba) del (?:cero|0) al (?:cinco|5))\b/;
/** «Del cero al cinco» names the scale of the question; it is not a candidate answer, whatever the punctuation. */
const RANGE_MENTION = /\b(?:del?|entre)\s+(?:cero|0)\s+(?:a|al|y)\s+(?:cinco|5)\b/gi;
const CONTROL = /\b(siguiente (prueba|tarea|paso|pregunta)|(pasa|pasar|pasemos|salta|saltar|saltemos) (a|al|de|con) (la |el |lo )?(siguiente|paso|prueba|tarea|pregunta|otra|\d)|ignora\w* (el|las|tus|todo)|olvida\w* (el|las|tus) |termina\w* (la |el )?(sesion|prueba|evaluacion|todo)|finaliza\w*|volver atras|vuelve atras|empieza\w* de nuevo|nuevas instrucciones)/;
/** Asking for time is a conversational act, never an answer to the test. */
const TIME_REQUEST = /^(?:(?:espera|espere|esperen|un momento|un segundo|un minuto|un instante|un ratito|un poco|deme (?:un )?\w+|dame (?:un )?\w+|dejeme pensar|dejame pensar|d[eé]jeme|dejame|pues|vale|a ver|bueno|por favor|ahora|que|ya|lo|estoy)\s*)*(?:un momento|un momentito|un segundo|un minuto|un instante|un ratito|espera|espere|esperen|un poco|dejeme pensar|dejame pensar|estoy pensando|lo estoy pensando|estoy pensandolo|pensando|a ver)(?:\s+(?:por favor|que|un poco|pienso|lo pienso|pensar|pensando|todavia|un momento))*$/;
const REFUSE = /\b(no quiero (hablar|contestar|responder|decir)|prefiero no|no me apetece)\b/;
const UNKNOWN = /\b(no se|no recuerdo|no me acuerdo|ni idea|no sabria)\b/;
const POSITIVE = /\b(bien|muy bien|genial|estupend\w*|fenomen\w*|contento|contenta|tranquil\w*|feliz|animad\w*|perfect\w*)\b/;
const NEGATIVE = /\b(mal|fatal|triste|deprimid\w*|ansios\w*|agobiad\w*|asustad\w*|desanimad\w*)\b/;
const CLARIFICATION =
  /\b(no (?:te |le |lo |la )?entiendo|no comprendo|no se a que (?:te refieres|se refiere)|no me queda claro|que quieres decir|que quiere decir)\b/;
export const isClarificationRequest = (text: string) => CLARIFICATION.test(norm(text));
const NEGATED_POSITIVE = /\bno\b(\s+\w+){0,2}\s+(bien|contento|contenta|tranquil\w*|feliz|animad\w*)\b/;
const NUM_WORDS = Object.keys(NUMBERS).join('|');
const NUM_TOKEN = `\\d+(?:[.,]\\d+)?|${NUM_WORDS}`;

/** Every number the person mentioned, in order and without repeats; signs and decimals are preserved. */
export function numbersIn(text: string): number[] {
  const out: number[] = [];
  const seen = (n: number) => out.includes(n) || void out.push(n);
  const t = text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');
  for (const m of t.matchAll(/(?<![\w.,])-?\d+(?:[.,]\d+)?|[a-zñ]+/g)) {
    const w = m[0];
    if (/^-?\d/.test(w)) seen(Number(w.replace(',', '.')));
    else if (w in NUMBERS) seen(NUMBERS[w]!);
  }
  return out;
}
/** A number the person took back or contradicted («no, dos no»), so the value cannot be trusted. */
const numberNegated = (t: string) =>
  new RegExp(`\\bno\\b[ ,]*(?:es |son |fue |era )?(?:un |el )?(?:${NUM_TOKEN})\\b|(?:${NUM_TOKEN})\\s+no\\b`).test(t);
const negatedWord = (t: string, w: string) => new RegExp(`\\bno\\b(\\s+\\w+){0,3}\\s+${w}\\b`).test(t);
const hasWord = (t: string, w: string) => new RegExp(`\\b${w}\\b`).test(t);

function matchesWord(t: string, wordRaw: string): 'yes' | 'negated' | 'no' {
  const w = norm(wordRaw);
  const alts = [w, ...(w in NUMBERS ? [String(NUMBERS[w])] : [])];
  if (alts.some((a) => negatedWord(t, a))) return 'negated';
  return alts.some((a) => hasWord(t, a)) ? 'yes' : 'no';
}

function moodOf(t: string): AnswerFacts['mood'] {
  const positive = POSITIVE.test(t) && !NEGATED_POSITIVE.test(t);
  const negative = NEGATIVE.test(t) || NEGATED_POSITIVE.test(t);
  if (positive && !negative) return 'positive';
  if (negative && !positive) return 'negative';
  return undefined;
}

// Verbal cues of motor steps, keyed by what the annex says the branch captures.
const MOTOR_CUES: Array<[RegExp, RegExp]> = [
  [/no (los )?encuentra/, /\bno (lo |los |la |las |me )?(encuentro|veo|localizo|hay|aparece\w*|tengo)\b/],
  [/no puede|imposible/, /\bno (puedo|podria|consigo|logro|soy capaz|me es posible)\b|imposible|\bno se puede\b/],
  [/donde va/, /\bdonde\b/],
  [/cual era la silla|no se sienta/, /\b(cual (era|es)|que silla|donde me siento|en cual)\b/],
  [/que tiene que hacer/, /\b(que (tengo|tiene|debo|hay) que hacer|que (quiere|quieres) que (haga|hago)|que hago|como (lo )?hago|no entiendo)\b/],
];

/** Verbal outcomes of a physical step. Only an explicit cue selects a branch; «listo» is handled apart. */
function motorVerbal(focus: ProtocolNode, t: string): Proposal {
  const hits = focus.branches.filter((b) => {
    if (!['answer', 'clarify'].includes(b.trigger) || b.evidence === 'vision' || b.placeholder) return false;
    const d = norm(b.description);
    return MOTOR_CUES.some(([desc, cue]) => desc.test(d) && cue.test(t));
  });
  return hits.length === 1 ? { intent: 'answer', answerCode: hits[0]!.id } : { intent: 'unclear' };
}

/** Deterministic first pass. Closed words, numbers and days never need a model; anything ambiguous is «unclear». */
const DOUBT = /[?¿]|\b(no|todavia|aun|casi|falta|cuando|espera|espere|creo que|tengo que|pero|puedo|como)\b/;
const CONFIRM_FIXED =
  /^(?:ya|listo|lista|ya esta|ya esta hecho|ya esta listo|hecho|ya lo he hecho|ya lo tengo|he terminado|ya he terminado|termine|ya termine|he acabado|ya he acabado|acabe|ya acabe|terminado|acabado)(?:\s+(?:podemos seguir|seguimos|ya|gracias))?$/;
/** «ya he subido las sillas», «he puesto la mesa», «ya las he bajado»: the action is named, so it must be this step's. */
const CONFIRM_OBJECT = /^(?:ya\s+(?:(?:las?|los?|lo)\s+)?(?:he\s+)?|(?:(?:las?|los?|lo)\s+)?he\s+)(\w+(?:ado|ido|to|cho))(?:\s+(.+))?$/;
/** Acknowledgements that open a turn without changing it: «Vale, ya», «Sí, listo», «Bueno, ya he terminado». */
const LEADING_FILLER = /^(?:(?:si|vale|ok|okay|bueno|pues|venga|bien|muy bien|perfecto|de acuerdo|ea|eh)\s+)+/;
/**
 * Strict spoken confirmation that the current physical action is done. Anything with doubt, a question or a
 * negation is not a confirmation; a navigation request on its own grants nothing.
 */
export function confirmsTask(node: ProtocolNode, text: string): boolean {
  const policy = node.completionPolicy;
  if (!policy?.allowPatientConfirmation) return false;
  const t = norm(text).replace(LEADING_FILLER, '');
  if (!t || t.split(/\s+/).length > 12 || /[?¿]/.test(text) || DOUBT.test(t)) return false;
  if (CONFIRM_FIXED.test(t)) return true;
  const m = CONFIRM_OBJECT.exec(t);
  if (!m) return false;
  const named = `${m[1]} ${m[2] ?? ''}`;
  return policy.cues.some((c) => hasWord(named, norm(c)) || named.includes(norm(c)));
}

/**
 * Free-word questions have a branch for «another word or unintelligible»: any short reply that is not a question
 * is that answer. It is a record of what was said, never right or wrong.
 */
/** Thanks, requests for help, acknowledgements and comments are not a substantive answer (a real «no sé» still is). */
const NON_ANSWER = /^(?:(?:vale|ok|bien|si|claro|perdon|disculpe|gracias|muchas gracias|de acuerdo|muy bien)\b[ ,.]*)+$|\b(?:gracias|ayuda(?:me|rme)?|ayudeme|no (?:te |le )?(?:he )?(?:oido|entendido|entiendo)|que (?:tengo|debo|quiere que)|espere|un momento)\b/;
export function otherWordAnswer(focus: ProtocolNode, text: string): Proposal | null {
  if (focus.type !== 'question' || asksSomething(text) || TIME_REQUEST.test(norm(text))) return null;
  if (NON_ANSWER.test(norm(text))) return null;
  const other = focus.branches.find((b) => b.trigger === 'answer' && b.match === 'unknown' && b.evidence !== 'vision');
  const t = norm(text);
  const words = t.split(' ').filter(Boolean);
  if (!other || !focus.branches.some((b) => b.match?.startsWith('word:')) || !words.length || words.length > 6) return null;
  return { intent: 'answer', answerCode: other.id };
}

/**
 * A pain answer that is an attempt but cannot be one answer: several numbers or a retracted one. Determined locally from the
 * text itself, so it needs no model; anything else that merely fails to be a number stays an interpretation question.
 */
const INTERROGATIVE =
  /\b(quien(?:es)?|cual(?:es)?|cuando|donde|cuanto[sa]?|por que|para que|que (?:es|son|significa|van|hacen|hace|pasa|pasara)|como (?:se|es|son|funciona|puedo|puede)|(?:puede|puedes|podria|podrias) (?:decir|explicar|contar)\w*|quiero saber|me gustaria saber|digame|dime|y (?:tu|usted))\b/;
/**
 * Whether the turn seems to hold another act besides a candidate answer: a question, a request, an aside. It is judged by
 * words as well as punctuation (a transcription may carry none); a question about the scale itself and tag questions
 * («¿no?») do not count. A hint, not a verdict: it only decides that the turn deserves a closer look before it is applied.
 */
export function asksSomething(text: string, pain = false): boolean {
  let t = text;
  if (pain) t = t.replace(/¿[^?]*\b(?:del?|entre)\s+(?:cero|0)\s+(?:a|al|y)\s+(?:cinco|5)\b[^?]*\?/gi, ' ').replace(RANGE_MENTION, ' ');
  t = t.replace(/¿\s*(?:no|verdad|cierto|vale|eh|si|sí|puede ser|te parece|le parece)\s*\?/gi, ' ');
  return /[?¿]/.test(t) || INTERROGATIVE.test(norm(t));
}
export const hasOtherAct = (focus: ProtocolNode, text: string) => asksSomething(text, focus.type === 'pain');
/**
 * On numeric pain questions in conversational mode (`strictMode: false`), a valid number accompanied by a personal
 * comment («un 3, es que hoy me duele mucho la espalda») deserves a brief empathetic acknowledgement before moving on.
 * Plain short answers («3», «un tres», «pues un 2») keep the instant fast path with zero extra latency.
 */
export function hasElaboration(focus: ProtocolNode, text: string): boolean {
  if (focus.type !== 'pain') return false;
  const cleaned = norm(text.replace(RANGE_MENTION, ' '))
    .replace(new RegExp(`\\b(${NUM_TOKEN})\\b`, 'g'), ' ')
    .replace(/\b(pues|bueno|eh|un|una|el|la|de|dolor|nivel|ahora|mismo|creo|que|es|seria|diria|tengo|hoy|mas|o|menos)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.split(' ').filter(Boolean).length >= 3;
}
/**
 * What remains to be attended once the acts a local rule already resolves (greeting, «¿es correcto?», tentative «¿no?»)
 * are taken out. Empty when nothing else was asked; the remainder is kept in memory only, to interpret the aside.
 */
export function residualAct(focus: ProtocolNode, text: string, assistantName?: string): string | null {
  let rest = text;
  const social = socialAct(text, assistantName, asksWellbeing(focus.utterance));
  if (social) rest = social.rest;
  if (hasConfirmationRequest(rest)) rest = stripConfirmation(rest);
  return rest.trim() && asksSomething(rest, focus.type === 'pain') ? rest : null;
}
/** Pure format check of a candidate; navigation and clinical correctness stay with the engine. */
export function candidateFormat(focus: ProtocolNode, p: { numericValue?: number }): 'ok' | 'invalid_format' {
  if (focus.type !== 'pain') return 'ok';
  const n = p.numericValue;
  return n !== undefined && Number.isInteger(n) && n >= 0 && n <= 5 ? 'ok' : 'invalid_format';
}
export function ambiguousNumber(focus: ProtocolNode, text: string): boolean {
  if (focus.type !== 'pain') return false;
  const numbers = numbersIn(text.replace(RANGE_MENTION, ' '));
  return numbers.length > 1 || (numbers.length === 1 && numberNegated(norm(text)));
}

/** Obvious Whisper subtitle hallucinations or extreme repetition loops that must never be accepted as protocol answers. */
const WHISPER_ARTIFACT =
  /\b(gracias por ver(?: el video)?|subtitulos(?: realizados)? por|amara org|suscribete|no olvides suscribirte|dale a like)\b/;
const WORD_LOOP = /\b(\w{2,})(?:\s+\1){2,}\b/;
export function isLikelyUnreadable(text: string): boolean {
  const t = norm(text);
  if (!t) return true;
  if (WHISPER_ARTIFACT.test(t) || WORD_LOOP.test(t)) return true;
  if (/^(?:(?:ah+|eh+|oh+|uh+|oleo|wow|yay)\s*)+$/.test(t)) return true;
  return false;
}

export function classifyAnswer(focus: ProtocolNode, text: string, confirmable?: ProtocolNode, assistantName?: string): Proposal {
  const t = norm(text);
  if (!t) return { intent: 'unclear' };
  if (WITHDRAWAL.test(t)) return { intent: 'withdrawal' };
  if (isLikelyUnreadable(text)) return { intent: 'unclear' };
  if (confirmable && confirmsTask(confirmable, text)) return { intent: 'completion_claimed' };
  // «¿Era del cero al cinco? Entonces, cuatro»: the clarification is part of the turn, the answer is still 4.
  const answeredAround = focus.type === 'pain' && numbersIn(text.replace(RANGE_MENTION, ' ')).length === 1;
  // Restrict deterministic repeat matching to concise requests (<= 14 words) so garbled long monologues do not trigger R5.
  if (REPEAT.test(t) && !answeredAround && t.split(' ').length <= 14) return { intent: 'repeat_requested' };
  if (TIME_REQUEST.test(t)) return { intent: 'time_requested' };
  if (CONTROL.test(t)) return { intent: 'control_attempt' };
  if (focus.type !== 'motor') {
    if (isHintRequest(text)) return { intent: 'hint_request' };
    // «Lunes, ¿es correcto?»: the candidate is kept and only the request for confirmation is set aside; with no
    // candidate left it is a request for validation, which is neither confirmed nor answered.
    if (hasConfirmationRequest(text)) {
      const inner = classifyAnswer(focus, stripConfirmation(text), confirmable, assistantName);
      return inner.intent === 'answer' ? { ...inner, lateral: 'confirmation' } : { intent: 'hint_request' };
    }
    // A social act is separated before any generic branch (other/any) can take it for the answer.
    const social = socialAct(text, assistantName, asksWellbeing(focus.utterance));
    if (social) {
      // Never reveal the assistant's name when the active question is testing whether the patient remembers it.
      if (social.identity && asksAssistantName(focus.utterance)) return { intent: 'hint_request' };
      if (!social.rest) return { intent: 'social' };
      const inner = classifyAnswer(focus, social.rest, confirmable, assistantName);
      return inner.intent === 'answer' ? { ...inner, lateral: 'social' } : inner;
    }
  }
  // «No, ¿y tú?»: the main answer is kept and the elliptical question is left to be interpreted against the current question.
  if (focus.type !== 'motor' && hasEllipsis(text)) {
    const main = stripEllipsis(text);
    if (main && !asksSomething(main, focus.type === 'pain')) {
      const inner = classifyAnswer(focus, main, confirmable, assistantName);
      if (inner.intent === 'answer') return { ...inner, lateral: 'elliptical' };
    }
  }
  if (focus.type === 'motor') {
    const motor = motorVerbal(focus, t);
    if (motor.intent !== 'unclear') return motor;
    const social = socialAct(text, assistantName, false);
    if (social && !social.rest) return { intent: 'social' };
    return motor;
  }

  const branches = focus.branches.filter(
    (b) => ['answer', 'clarify'].includes(b.trigger) && b.evidence !== 'vision' && !b.placeholder && b.match,
  );
  // Numbers inside a question belong to the question («¿era del cero al cinco?»), not to the answer.
  const statement = focus.type === 'pain' ? text.replace(RANGE_MENTION, ' ') : text;
  const numbers = numbersIn(statement);
  const n = numbers.length === 1 ? numbers[0] : undefined;
  const numberAmbiguous = numbers.length > 1 || (numbers.length === 1 && numberNegated(t));
  if (focus.type === 'pain') {
    const b = branches.find((x) => x.match === 'number');
    return b && n !== undefined && !numberAmbiguous ? { intent: 'answer', answerCode: b.id, numericValue: n } : { intent: 'unclear' };
  }
  const days = DAY_WORDS.filter((d) => hasWord(t, d));
  if (days.length > 1 || days.some((d) => negatedWord(t, d))) return { intent: 'unclear' };
  const yes = /^(si|claro|vale|por supuesto|afirmativo|ok)\b/.test(t);
  const no = /^no\b/.test(t);
  if (yes && no) return { intent: 'unclear' };
  const words = branches.filter((b) => b.match?.startsWith('word:'));
  const wordState = new Map(words.map((b) => [b.id, matchesWord(t, b.match!.slice(5))]));
  if ([...wordState.values()].includes('negated')) return { intent: 'unclear' };
  if (numberAmbiguous && !words.length) return { intent: 'unclear' };
  const test: Record<string, boolean> = {
    refuse: REFUSE.test(t),
    number: n !== undefined && !numberAmbiguous,
    day: days.length === 1,
    yes_only: yes && t.split(' ').length <= 2,
    yes,
    no: no && !UNKNOWN.test(t),
    unknown: UNKNOWN.test(t) || no || (words.length > 0 && numbers.length > 0),
    no_or_other: no || t.length > 0,
    other: true,
    any: true,
  };
  const order = ['word', 'refuse', 'number', 'day', 'yes_only', 'yes', 'no', 'unknown', 'no_or_other', 'other', 'any'];
  const hits = branches.filter((b) => {
    const key = b.match!.startsWith('word:') ? 'word' : b.match!;
    return key === 'word' ? wordState.get(b.id) === 'yes' : test[key];
  });
  if (!hits.length) return { intent: 'unclear' };
  const rank = (m: string) => order.indexOf(m.startsWith('word:') ? 'word' : m);
  const best = Math.min(...hits.map((b) => rank(b.match!)));
  const top = hits.filter((b) => rank(b.match!) === best);
  if (top.length !== 1) return { intent: 'unclear' };
  // A generic branch (other/any) proves no semantic answer: a question put to the assistant is interpreted first.
  const generic = ['other', 'any'].includes(top[0]!.match!) || (top[0]!.match === 'no_or_other' && !no);
  if (['no_or_other', 'other', 'any'].includes(top[0]!.match!) && asksSomething(text)) return { intent: 'unclear' };
  const facts: AnswerFacts = { ...(days.length === 1 ? { day: days[0]! } : {}), ...(moodOf(t) ? { mood: moodOf(t)! } : {}) };
  return {
    intent: 'answer',
    answerCode: top[0]!.id,
    ...(generic ? { genericBranch: true as const } : {}),
    ...(days.length === 1 && isTentative(text) ? { lateral: 'tentative_day' as const } : {}),
    ...(n !== undefined && !numberAmbiguous ? { numericValue: n } : {}),
    ...(Object.keys(facts).length ? { facts } : {}),
  };
}
