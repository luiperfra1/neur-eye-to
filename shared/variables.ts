/**
 * Names of the observed variables (1–16) of the URJC/UAH activity, as the Word (v15) and the UAH workbook
 * (ADL_v2, sheet «Variables») give them. The definition is the authority; this copy lets the client name the
 * variables of results saved before they carried their own catalogue. A test keeps both identical.
 */
export type VariableInfo = { id: number; name: string; instrument: string };

export const VARIABLE_CATALOGUE: readonly VariableInfo[] = [
  { id: 1, name: 'Memoria', instrument: 'RBMT' },
  { id: 2, name: 'Apraxia', instrument: 'TULIA' },
  { id: 3, name: 'Atención / funciones ejecutivas / velocidad de procesamiento', instrument: 'TMT A-B' },
  { id: 4, name: 'Dolor', instrument: 'BPI y Algometría' },
  { id: 5, name: 'Hemianopsia', instrument: 'FLASH' },
  { id: 6, name: 'Heminegligencia', instrument: 'Cancelación de estrellas' },
  { id: 7, name: 'Marcha', instrument: 'TUG' },
  { id: 8, name: 'Equilibrio estático', instrument: 'SOT/LOS' },
  { id: 9, name: 'Control motor grueso', instrument: 'BBT' },
  { id: 10, name: 'Control motor fino', instrument: 'NHPT' },
  { id: 11, name: 'Hemiplejia / hemiparesia (usa solo un lado)', instrument: 'Diagnóstico médico (Matilde/Áurea)' },
  { id: 12, name: 'Pérdida de fuerza', instrument: 'Dinamómetro (sillas)' },
  { id: 13, name: 'Disartria (articulación / tono)', instrument: 'Diagnóstico médico (Matilde)' },
  { id: 14, name: 'Afasia motora (lenguaje ininteligible)', instrument: 'QAB' },
  { id: 15, name: 'Anhedonia / apatía', instrument: 'LARS' },
  { id: 16, name: 'Ansiedad / depresión', instrument: 'Mini-DASS' },
];

/** The result's own catalogue when it has one; otherwise the activity's. */
export function variableNames(own?: readonly VariableInfo[]): Map<number, VariableInfo> {
  return new Map((own?.length ? own : VARIABLE_CATALOGUE).map((v) => [v.id, v]));
}

/** «Variable 7 (Marcha)», «Variable 13 · Disartria (articulación / tono)»: the number of the documents together with its name. */
export function variableLabel(id: number, names: Map<number, VariableInfo>): string {
  const name = names.get(id)?.name;
  if (!name) return `Variable ${id}`;
  // A name that already has a parenthesis («Hemiplejia / hemiparesia (usa solo un lado)») is not nested in another.
  return name.includes('(') ? `Variable ${id} · ${name}` : `Variable ${id} (${name})`;
}
