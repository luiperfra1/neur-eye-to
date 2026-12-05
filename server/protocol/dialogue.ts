import type { ProtocolNode } from '../../shared/protocol';

/** Version of the conversational rules below (social acts, local acknowledgements, link filtering). */
export const DIALOGUE_RULES_VERSION = 'urjc-dialogue-rules-2';

export const norm = (t: string) =>
  t
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[^a-z0-9ñ ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const GREETING = /\b(hola|buenas|buenos dias|buenas tardes|buenas noches|hey)\b/g;
const WELLBEING = /\b(como (?:estas|esta usted|te encuentras|te va|le va|andas)|que tal(?: estas| esta usted| tu| usted)?)\b/g;
/** «¿Y tú?» is elliptical: it is a courtesy only when the pending question asked how the person is; otherwise it refers to that question. */
const ELLIPSIS = /\by (?:tu|usted)\b/g;
export const hasEllipsis = (text: string) => new RegExp(ELLIPSIS.source).test(norm(text));
export const stripEllipsis = (text: string) => norm(text).replace(ELLIPSIS, ' ').replace(/\s+/g, ' ').trim();
/** Whether a question asks how the person is (the only case where a bare «¿y tú?» returns a courtesy). */
export const asksWellbeing = (question: string) => /\bcomo (?:se encuentra|se siente|esta usted|te encuentras|te sientes|estas)\b/.test(norm(question));
/** Whether a question is testing if the person remembers the assistant's name (e.g. node 6.3). */
export const asksAssistantName = (question: string) => /\b(como me llamo|mi nombre|se acuerda de mi nombre)\b/.test(norm(question));
/** Whether a node evaluates memory/recall: the assistant must never reveal or validate the target answer. */
export const isMemoryNode = (node: ProtocolNode) =>
  node.branches.some((b) => b.rule !== 'R5' && b.marks.some((m) => m.variable === 1)) ||
  /\b(recuerda|se acuerda)\b/.test(norm(node.utterance));
const IDENTITY =
  /\b(como te llamas|como te llamabas|como se llama(?:ba)?(?: usted)?|cual (?:es|era) (?:tu|su) nombre|como era (?:tu|su) nombre|quien eres|quien es usted)\b/g;
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Thanks that close a courtesy exchange: never part of an answer. */
const THANKS = /\b(muchas gracias|muy amable|de nada|gracias)\b/g;

export type SocialAct = {
  kind: 'greeting' | 'ask' | 'thanks';
  greeted: boolean;
  rest: string;
  /** Who is being asked about: «cómo te llamas»/«quién eres» (`who`) or «eres X» (`claimed` is the name offered). */
  identity?: { who: true } | { claimed: string };
};
/**
 * A greeting or a courtesy question addressed to the assistant. It is detected by its meaning, not by punctuation
 * (a transcription may carry no question marks): `rest` is whatever is left once the social part is removed.
 */
export function socialAct(text: string, assistantName = 'Marta', wellbeingAsked = false): SocialAct | null {
  const t = norm(text);
  const name = norm(assistantName);
  const nameRe = name ? new RegExp(`\\b(?:${escape(name)}|senorita)\\b`, 'g') : /\bsenorita\b/g;
  const claim = name ? new RegExp(`\\b(?:eres|es usted)\\s+(${escape(name)})\\b`).exec(t) : null;
  const greeted = new RegExp(GREETING.source).test(t);
  const wellbeing = new RegExp(WELLBEING.source).test(t) || (wellbeingAsked && new RegExp(ELLIPSIS.source).test(t));
  const who = new RegExp(IDENTITY.source).test(t);
  const thanks = new RegExp(THANKS.source).test(t);
  if (!greeted && !wellbeing && !who && !claim) {
    // Thanks alone is courtesy, not an answer: no generic branch may take it.
    return thanks && !t.replace(THANKS, ' ').replace(/\b(vale|ok|perfecto|pues|entonces)\b/g, ' ').trim()
      ? { kind: 'thanks', greeted: false, rest: '' }
      : null;
  }
  const rest = t
    .replace(GREETING, ' ')
    .replace(WELLBEING, ' ')
    .replace(wellbeingAsked ? ELLIPSIS : /$^/, ' ')
    .replace(IDENTITY, ' ')
    .replace(claim ? new RegExp(claim[0]) : /$^/, ' ')
    .replace(nameRe, ' ')
    .replace(THANKS, ' ')
    .replace(/\b(pues|oye|eh|y)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return {
    kind: wellbeing || who || claim ? 'ask' : 'greeting',
    greeted,
    rest,
    ...(claim ? { identity: { claimed: claim[1]! } } : who ? { identity: { who: true as const } } : {}),
  };
}

/** Local courtesy; it claims no personal experience and invents no data. Identity comes only from the configured name. */
export function socialLead(act: SocialAct, assistantName = '') {
  if (act.identity) {
    const own = assistantName
      ? `Me llamo ${assistantName} y estoy aquí para acompañarle en toda la actividad.`
      : 'Soy su asistente y estoy aquí para acompañarle en toda la actividad.';
    return 'claimed' in act.identity && assistantName
      ? `Sí, soy ${assistantName}. Aquí sigo con usted para acompañarle.`
      : own;
  }
  if (act.kind === 'thanks') return 'De nada, faltaría más. Aquí sigo con usted.';
  if (act.kind === 'ask')
    return `${act.greeted ? '¡Hola! Muchas g' : 'Muchas g'}racias por preguntar. Aquí sigo con usted para acompañarle.`;
  return '¡Hola! Aquí sigo con usted, no se preocupe.';
}

/** A direct request for the answer itself: never revealed. */
const HINT = /\b(cual es la respuesta|dime la respuesta|me (?:puede|puedes) (?:decir|dar) la respuesta)\b/;
export const isHintRequest = (text: string) => HINT.test(norm(text));
/** «¿Es correcto?» asked about an answer the person just gave: the answer is kept, its correctness is never confirmed. */
const CONFIRMATION = /\b(es correcto|esta bien|lo (?:he )?(?:dicho|hecho) bien|acerte)\b/g;
export const hasConfirmationRequest = (text: string) => new RegExp(CONFIRMATION.source).test(norm(text));
export const stripConfirmation = (text: string) => norm(text).replace(CONFIRMATION, ' ').replace(/\s+/g, ' ').trim();
/** A format-only acknowledgement of what was noted; it says nothing about whether it is right. */
export const noted = (what: string | number | null | undefined) => `Gracias, he anotado ${what ?? 'su respuesta'}.`;
export const HINT_LEAD = 'Prefiero no orientarle sobre la respuesta; dígame lo que usted piense o recuerde.';

/** A day the person gave tentatively («lunes, creo, ¿no?»): acknowledged in format only, never confirmed. */
const TENTATIVE = /\b(creo|supongo|me parece|puede ser)\b/;
export const isTentative = (text: string) => TENTATIVE.test(norm(text));
export const dayAck = (day: string) => noted(day);

const FILLER =
  /^(?:(?:entiendo|entendido|vale|de acuerdo|claro|ok|bien|muy bien|perfecto|genial|ya|gracias|ah|mm+|aha|bueno)[ ,.!]*)+$/;
/** A link made only of fillers carries no function between two questions; a real reply is never filtered by this. */
export const usefulLink = (link: string | null | undefined) => (link && !FILLER.test(norm(link)) ? link : null);

/** The short form of the pending question: the node's own re-ask when it has one, otherwise its full text. */
export function shortQuestion(node: ProtocolNode, fullText: string, adapted: boolean) {
  if (adapted) return fullText;
  const own = node.branches.find((b) => b.trigger === 'silence2')?.reply;
  return own && /[?¿]/.test(own) ? own : fullText;
}
