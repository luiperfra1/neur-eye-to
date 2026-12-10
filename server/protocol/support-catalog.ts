import type { LoadedDefinition } from './definition';

/** Version of the supportive-phrase catalog; it is recorded with every delivery so an old evaluation stays readable. */
export const SUPPORT_CATALOG_VERSION = 'urjc-support-2';

export type SupportReason =
  | 'motor_wait'
  | 'answer_wait'
  | 'time_grant'
  | 'technical_recovery'
  | 'technical_neutral'
  | 'completion_ack'
  | 'completion_needs_observation'
  | 'redirect_unclear';

type Category = 'motor' | 'memory' | 'experience' | 'pain';
type Phrase = { id: string; text: string };

/**
 * Phrases accompany the activity; none evaluates performance, none names an answer or option, none adds steps and none
 * promises an automatic check. Memory phrases never contain data a pending or open question could reveal.
 */
const BY_CATEGORY: Record<Category, Phrase[]> = {
  motor: [
    { id: 'motor.calm', text: 'Vamos con calma con esta actividad.' },
    { id: 'motor.noRush', text: 'Seguimos con esta actividad, sin prisa.' },
  ],
  memory: [
    { id: 'memory.think', text: 'Puede pensarlo con calma.' },
    { id: 'memory.time', text: 'No hay prisa; tómese el tiempo que necesite.' },
  ],
  experience: [
    { id: 'experience.listen', text: 'Le escucho; puede tomarse su tiempo.' },
    { id: 'experience.free', text: 'Cuando quiera, estoy aquí para escucharle.' },
  ],
  pain: [
    { id: 'pain.calm', text: 'Puede tomarse su tiempo para pensarlo.' },
    { id: 'pain.free', text: 'No hay prisa; cuando quiera me lo dice.' },
  ],
};
/** Texts for a motor step that name the activity already indicated in its own instruction, and nothing else. */
const BY_NODE: Record<string, Phrase[]> = {
  '1.1': [{ id: 'n.1.1.chairs', text: 'Vamos con calma con esta actividad de las sillas.' }, ...BY_CATEGORY.motor],
  '1.2': [{ id: 'n.1.2.chairs', text: 'Vamos con calma con esta actividad de las sillas.' }, ...BY_CATEGORY.motor],
  '1.3': [{ id: 'n.1.3.drawer', text: 'Con calma, sin prisa, con los cubiertos.' }, ...BY_CATEGORY.motor],
  '2.1': [{ id: 'n.2.1.cloth', text: 'Con calma, sin prisa, con el mantel.' }, ...BY_CATEGORY.motor],
  '3.1': [{ id: 'n.3.1.plates', text: 'Con calma, sin prisa, con los platos.' }, ...BY_CATEGORY.motor],
  '3.2': [{ id: 'n.3.2.plates', text: 'Con calma, sin prisa, con los platos.' }, ...BY_CATEGORY.motor],
  '4.1': [{ id: 'n.4.1.cutlery', text: 'Con calma, sin prisa, con los cubiertos.' }, ...BY_CATEGORY.motor],
  '5.2': [{ id: 'n.5.2.napkins', text: 'Con calma, sin prisa, con las servilletas.' }, ...BY_CATEGORY.motor],
  '6.1': [{ id: 'n.6.1.glasses', text: 'Con calma, sin prisa, con los vasos.' }, ...BY_CATEGORY.motor],
};
const MEMORY_NODES = new Set(['F0.2', 'F0.3.dia', 'F0.3.manana', 'F2.2', 'F3.1', '4.2.q1', '6.3', '3.1.personas']);
const FIXED: Record<Exclude<SupportReason, 'motor_wait' | 'answer_wait'>, Phrase[]> = {
  time_grant: [{ id: 'fixed.time', text: 'Claro, tómese el tiempo que necesite.' }],
  technical_recovery: [{ id: 'fixed.technical', text: 'Perdone, no le he oído bien.' }],
  // An output or interpretation failure says nothing about having heard the person.
  technical_neutral: [{ id: 'fixed.technical_neutral', text: 'Disculpe, un momento, por favor.' }],
  completion_ack: [{ id: 'fixed.ack', text: 'De acuerdo, gracias.' }],
  completion_needs_observation: [
    { id: 'fixed.observation', text: 'De acuerdo, gracias. La terapeuta lo confirmará.' },
  ],
  // Short: the pending question follows right after, so no «vamos paso a paso» filler before it. The therapist
  // is offered last, once the earlier variants were already used in this visit.
  redirect_unclear: [
    { id: 'redirect.calm', text: 'Perdone, no le he entendido bien.' },
    { id: 'redirect.mic', text: 'Disculpe, no he conseguido entenderle.' },
    { id: 'redirect.again', text: 'Perdone, no he podido entender lo que me ha dicho.' },
    { id: 'redirect.therapist', text: 'Disculpe, sigo sin poder entenderle bien; si lo necesita, la terapeuta puede ayudarle.' },
  ],
};

const validated = new WeakSet<LoadedDefinition>();
/** Every key and category must reference a real node, so a catalog out of step with the definition fails loudly. */
export function validateSupportCatalog(loaded: LoadedDefinition) {
  if (validated.has(loaded)) return;
  for (const id of [...Object.keys(BY_NODE), ...MEMORY_NODES]) {
    loaded.node(id); // throws for an unknown id
  }
  for (const [id, list] of Object.entries(BY_NODE)) {
    if (loaded.node(id).type !== 'motor') throw new Error(`Catálogo de apoyo: ${id} no es una tarea motora.`);
    if (!list.length) throw new Error(`Catálogo de apoyo: ${id} sin textos.`);
  }
  validated.add(loaded);
}

function categoryOf(loaded: LoadedDefinition, nodeId: string): Category {
  const type = loaded.node(nodeId).type;
  if (type === 'motor') return 'motor';
  if (type === 'pain') return 'pain';
  return MEMORY_NODES.has(nodeId) ? 'memory' : 'experience';
}

export type SupportContext = {
  loaded: LoadedDefinition;
  nodeId: string;
  reason: SupportReason;
  /** Catalog ids already delivered in this visit: the selector cycles instead of repeating a phrase. */
  delivered: string[];
};

/** Pure and deterministic: the same trusted context always yields the same phrase; patient text is never an input. */
export function selectSupport(ctx: SupportContext): { id: string; text: string; reason: SupportReason } {
  validateSupportCatalog(ctx.loaded);
  if (ctx.reason !== 'motor_wait' && ctx.reason !== 'answer_wait') {
    const list = FIXED[ctx.reason];
    const p = list.find((item) => !ctx.delivered.includes(item.id)) ?? list[ctx.delivered.length % list.length]!;
    return { ...p, reason: ctx.reason };
  }
  const cat = categoryOf(ctx.loaded, ctx.nodeId);
  const list = BY_NODE[ctx.nodeId] ?? BY_CATEGORY[cat];
  const next = list.find((p) => !ctx.delivered.includes(p.id)) ?? list[ctx.delivered.length % list.length]!;
  return { ...next, reason: ctx.reason };
}
