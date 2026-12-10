/**
 * Wording variants of the script's stock phrases (acknowledgements, «se lo repito», «pasamos a la siguiente tarea»).
 * Approved by the URJC team: these phrases may vary so the assistant does not sound mechanical; the questions,
 * instructions and branching of the protocol never change. The first use keeps the Word's wording; later uses rotate.
 * Deterministic: the rotation is counted in the execution state, never random.
 */
import type { ProtocolExecution } from '../../shared/protocol';

export const PHRASE_VARIANTS: ReadonlyArray<readonly [string, ...string[]]> = [
  ['Si no le importa, le repito la pregunta:', 'Se la repito:', 'Le hago otra vez la pregunta:'],
  ['No se preocupe, pasamos a la siguiente tarea.', 'No pasa nada, seguimos con la siguiente tarea.', 'No se preocupe, continuamos con otra tarea.'],
  ['No se preocupe, no pasa nada.', 'No hay ningún problema.', 'No se preocupe, está bien.'],
  ['Lo entiendo, no hay problema.', 'Entiendo, no se preocupe.', 'De acuerdo, no pasa nada.'],
  ['Gracias por contármelo.', 'Gracias por decírmelo.', 'Le agradezco que me lo cuente.'],
  ['Entendido, gracias por decírmelo.', 'De acuerdo, gracias por contármelo.', 'Muy bien, gracias.'],
  ['Vale, vamos a continuar.', 'Muy bien, seguimos.', 'De acuerdo, continuamos.'],
  ['Claro, se lo repito.', 'Por supuesto, se lo digo otra vez.', 'Claro, se lo vuelvo a decir.'],
  ['Genial.', 'Estupendo.', 'Perfecto.'],
];
/** Lead-ins for a reply that would otherwise be said twice in a row, word for word, on the same step. */
const AGAIN = ['Como le decía,', 'Le recuerdo:', 'Se lo digo de nuevo:'] as const;

type Phrasing = NonNullable<ProtocolExecution['phrasing']>;

const lowerFirst = (t: string) => (/^[A-ZÁÉÍÓÚÑ][a-záéíóúñ]/.test(t) ? t[0]!.toLowerCase() + t.slice(1) : t);

/** Returns the text to speak and records what was said; `state.phrasing` is created on first use. */
export function vary(state: ProtocolExecution, text: string, promptId: string, repeatable: boolean): string {
  const p: Phrasing = (state.phrasing ??= { uses: {} });
  let out = text;
  for (const [base, ...alts] of PHRASE_VARIANTS) {
    const at = out.indexOf(base);
    if (at < 0) continue;
    const n = p.uses[base] ?? 0;
    p.uses[base] = n + 1;
    const pick = n === 0 ? base : [base, ...alts][n % (alts.length + 1)]!;
    out = out.slice(0, at) + pick + out.slice(at + base.length);
  }
  if (repeatable && p.last && p.last.promptId === promptId && p.last.text === text) {
    const n = p.uses['#again'] ?? 0;
    p.uses['#again'] = n + 1;
    out = `${AGAIN[n % AGAIN.length]} ${lowerFirst(out)}`;
  }
  p.last = { promptId, text };
  return out;
}
