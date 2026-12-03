import type { ProtocolNode } from '../../shared/protocol';

/** Version of the conversational rules below (social acts, local acknowledgements, link filtering). */
export const DIALOGUE_RULES_VERSION = 'urjc-dialogue-rules-1';

export const norm = (t: string) =>
  t
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[^a-z0-9ñ ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const GREETING = /\b(hola|buenas|buenos dias|buenas tardes|buenas noches|hey)\b/g;
const SOCIAL_ASK =
  /\b(como (?:estas|esta usted|te encuentras|te va|le va|andas)|que tal(?: estas| esta usted| tu| usted)?|y tu|y usted|como te llamas|como se llama usted|quien eres|quien es usted|eres marta|es usted marta)\b/g;
const ADDRESS = /\b(marta|senorita)\b/g;

export type SocialAct = { kind: 'greeting' | 'ask'; greeted: boolean; rest: string };
/**
 * A greeting or a courtesy question addressed to the assistant. It is detected by its meaning, not by punctuation
 * (a transcription may carry no question marks): `rest` is whatever is left once the social part is removed.
 */
export function socialAct(text: string): SocialAct | null {
  const t = norm(text);
  const greeted = new RegExp(GREETING.source).test(t);
  const asks = new RegExp(SOCIAL_ASK.source).test(t);
  if (!greeted && !asks) return null;
  const rest = t
    .replace(GREETING, ' ')
    .replace(SOCIAL_ASK, ' ')
    .replace(ADDRESS, ' ')
    .replace(/\b(pues|oye|eh|y)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return { kind: asks ? 'ask' : 'greeting', greeted, rest };
}

/** Local courtesy; it claims no personal experience and invents no data about the system. */
export function socialLead(act: SocialAct) {
  if (act.kind === 'ask') return `${act.greeted ? 'Hola, g' : 'G'}racias por preguntar. Estoy aquí para acompañarle.`;
  return 'Hola, estoy aquí para acompañarle.';
}

const HINT =
  /\b(cual es la respuesta|dime la respuesta|me (?:puede|puedes) (?:decir|dar) la respuesta|es correcto|lo (?:he )?(?:dicho|hecho) bien|acerte)\b/;
/** Someone asking whether an answer is right or for the answer itself: neither is confirmed nor revealed. */
export const isHintRequest = (text: string) => HINT.test(norm(text));
export const HINT_LEAD = 'Prefiero no orientarle sobre la respuesta; dígame lo que usted piense o recuerde.';

/** A day the person gave tentatively («lunes, creo, ¿no?»): acknowledged in format only, never confirmed. */
const TENTATIVE = /\b(creo|supongo|me parece|puede ser)\b/;
export const isTentative = (text: string) => TENTATIVE.test(norm(text));
export const dayAck = (day: string) => `Gracias, he anotado ${day}.`;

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
