import type { ProtocolNode } from '../../shared/protocol';

export type MotorOutcomeResult =
  | 'completed'
  | 'completed_with_errors'
  | 'wrong_object'
  | 'observation'
  | 'not_completed';

export type MotorOutcomeOption = {
  code: string;
  label: string;
  result: MotorOutcomeResult;
  kind: 'task_completed' | 'task_not_completed' | 'branch';
  branchId?: string;
  /** False for non-advancing clinical observations (e.g. standing up during napkins). */
  advances: boolean;
};

/**
 * Wizard-of-Oz ("Hombre de paja") outcome catalog for every physical (motor) step of the URJC v15
 * protocol, enabling the therapist to mark execution quality when Vision is unavailable or overridden.
 */
export const MOTOR_OUTCOMES: Record<string, MotorOutcomeOption[]> = {
  'F0.4.sopa': [
    { code: 'F0.4.sopa.ok', label: 'Realiza el gesto de tomar sopa correctamente', result: 'completed', kind: 'task_completed', advances: true },
    { code: 'F0.4.sopa.partial', label: 'Realiza el gesto de forma incompleta o con dificultad', result: 'completed_with_errors', kind: 'task_completed', advances: true },
    { code: 'F0.4.sopa.fail', label: 'No consigue realizar el gesto', result: 'not_completed', kind: 'task_not_completed', advances: true },
  ],
  'F0.4.pan': [
    { code: 'F0.4.pan.ok', label: 'Realiza el gesto de cortar pan correctamente', result: 'completed', kind: 'task_completed', advances: true },
    { code: 'F0.4.pan.partial', label: 'Realiza el gesto de forma incompleta o con dificultad', result: 'completed_with_errors', kind: 'task_completed', advances: true },
    { code: 'F0.4.pan.fail', label: 'No consigue realizar el gesto', result: 'not_completed', kind: 'task_not_completed', advances: true },
  ],
  '1.1': [
    { code: '1.1.ok', label: 'Sube las dos sillas correctamente sobre la mesa', result: 'completed', kind: 'task_completed', advances: true },
    { code: '1.1.partial', label: 'Sube solo una silla o con inestabilidad/dificultad', result: 'completed_with_errors', kind: 'task_completed', advances: true },
    { code: '1.1.fail', label: 'No consigue subir las sillas (salta a cubiertos)', result: 'not_completed', kind: 'task_not_completed', advances: true },
  ],
  '1.2': [
    { code: '1.2.ok', label: 'Baja y recoloca las dos sillas correctamente', result: 'completed', kind: 'task_completed', advances: true },
    { code: '1.2.partial', label: 'Baja las sillas parcialmente o mal colocadas', result: 'completed_with_errors', kind: 'task_completed', advances: true },
    { code: '1.2.b03', label: 'No puede bajarlas o dice «listo» sin haberlo hecho (salta a F2.1)', result: 'not_completed', kind: 'branch', branchId: '1.2.b03', advances: true },
  ],
  '1.3': [
    { code: '1.3.ok', label: 'Clasifica todos los cubiertos correctamente y cierra el cajón 3', result: 'completed', kind: 'task_completed', advances: true },
    { code: '1.3.wrong_order', label: 'Guarda los cubiertos en compartimentos/orden incorrecto', result: 'completed_with_errors', kind: 'task_completed', advances: true },
    { code: '1.3.b03', label: 'Deja cubiertos sin guardar en la encimera (observación)', result: 'observation', kind: 'branch', branchId: '1.3.b03', advances: false },
    { code: '1.3.fail', label: 'No consigue clasificar ni guardar los cubiertos', result: 'not_completed', kind: 'task_not_completed', advances: true },
  ],
  '2.1': [
    { code: '2.1.ok', label: 'Extiende el mantel correctamente cubriendo toda la mesa', result: 'completed', kind: 'task_completed', advances: true },
    { code: '2.1.wrinkled', label: 'Coloca el mantel con muchas arrugas o sin cubrir la mesa', result: 'completed_with_errors', kind: 'task_completed', advances: true },
    { code: '2.1.fail', label: 'No consigue encontrar o extender el mantel', result: 'not_completed', kind: 'task_not_completed', advances: true },
  ],
  '3.1': [
    { code: '3.1.ok', label: 'Coloca los 4 platos llanos correctamente (uno por sitio)', result: 'completed', kind: 'task_completed', advances: true },
    { code: '3.1.wrong_order', label: 'Coloca platos llanos en posición/orden incorrecto o incompletos', result: 'completed_with_errors', kind: 'task_completed', advances: true },
    { code: '3.1.b03', label: 'Pone platos hondos en vez de llanos (salta a cubiertos)', result: 'wrong_object', kind: 'branch', branchId: '3.1.b03', advances: true },
    { code: '3.1.fail', label: 'No consigue colocar los platos llanos', result: 'not_completed', kind: 'task_not_completed', advances: true },
  ],
  '3.2': [
    { code: '3.2.ok', label: 'Coloca los 4 platos hondos correctamente encima de los llanos', result: 'completed', kind: 'task_completed', advances: true },
    { code: '3.2.wrong_order', label: 'Coloca los platos hondos en orden/posición incorrecta o incompletos', result: 'completed_with_errors', kind: 'task_completed', advances: true },
    { code: '3.2.b03', label: 'Pone platos llanos en vez de hondos', result: 'wrong_object', kind: 'branch', branchId: '3.2.b03', advances: true },
    { code: '3.2.fail', label: 'No consigue colocar los platos hondos', result: 'not_completed', kind: 'task_not_completed', advances: true },
  ],
  '4.1': [
    { code: '4.1.ok', label: 'Coloca los 3 cubiertos por sitio con lateralidad correcta', result: 'completed', kind: 'task_completed', advances: true },
    { code: '4.1.wrong_order', label: 'Coloca los cubiertos con error de lateralidad o posición', result: 'completed_with_errors', kind: 'task_completed', advances: true },
    { code: '4.1.incomplete', label: 'Omite algún tipo de cubierto o no los distribuye por sitio', result: 'completed_with_errors', kind: 'task_completed', advances: true },
    { code: '4.1.fail', label: 'No consigue colocar los cubiertos', result: 'not_completed', kind: 'task_not_completed', advances: true },
  ],
  '5.1': [
    { code: '5.1.ok', label: 'Recoge las servilletas del cajón 1 y se sienta en la silla inicial', result: 'completed', kind: 'task_completed', advances: true },
    { code: '5.1.wrong_chair', label: 'Recoge las servilletas pero se sienta en otra silla o no se sienta', result: 'completed_with_errors', kind: 'task_completed', advances: true },
    { code: '5.1.fail', label: 'No consigue recoger las servilletas', result: 'not_completed', kind: 'task_not_completed', advances: true },
  ],
  '5.2': [
    { code: '5.2.ok', label: 'Dobla las 4 servilletas por la mitad y las coloca encima de cada plato hondo sentado', result: 'completed', kind: 'task_completed', advances: true },
    { code: '5.2.wrong_fold', label: 'Dobla de forma incorrecta o coloca en posición errónea/incompleta', result: 'completed_with_errors', kind: 'task_completed', advances: true },
    { code: '5.2.b02', label: 'Se levanta para colocar las servilletas (observación)', result: 'observation', kind: 'branch', branchId: '5.2.b02', advances: false },
    { code: '5.2.fail', label: 'No consigue doblar ni colocar las servilletas', result: 'not_completed', kind: 'task_not_completed', advances: true },
  ],
  '6.1': [
    { code: '6.1.ok', label: 'Coloca los 4 vasos correctamente (uno en cada sitio)', result: 'completed', kind: 'task_completed', advances: true },
    { code: '6.1.wrong_order', label: 'Coloca menos de 4 vasos o en posición incorrecta', result: 'completed_with_errors', kind: 'task_completed', advances: true },
    { code: '6.1.b03', label: 'Coloca otro objeto en vez de vasos (p. ej. jarra)', result: 'wrong_object', kind: 'branch', branchId: '6.1.b03', advances: true },
    { code: '6.1.fail', label: 'No consigue colocar los vasos', result: 'not_completed', kind: 'task_not_completed', advances: true },
  ],
  '7.1': [
    { code: '7.1.ok', label: 'Revisa alrededor de la mesa y vuelve a sentarse en la silla inicial', result: 'completed', kind: 'task_completed', advances: true },
    { code: '7.1.partial', label: 'Revisa parcialmente o se sienta en otra silla', result: 'completed_with_errors', kind: 'task_completed', advances: true },
    { code: '7.1.fail', label: 'No revisa la mesa ni vuelve a sentarse', result: 'not_completed', kind: 'task_not_completed', advances: true },
  ],
};

export function motorOutcomesFor(node: ProtocolNode): MotorOutcomeOption[] {
  if (node.type !== 'motor') return [];
  const configured = MOTOR_OUTCOMES[node.id];
  if (configured) return configured;
  const fromBranches: MotorOutcomeOption[] = node.branches
    .filter((b) => ['answer', 'observation', 'clarify'].includes(b.trigger) && b.evidence !== 'verbal' && !b.placeholder)
    .map((b) => ({
      code: b.id,
      label: b.description,
      result: b.trigger === 'observation' ? 'observation' : 'wrong_object',
      kind: 'branch',
      branchId: b.id,
      advances: b.to !== null,
    }));
  return [
    { code: `${node.id}.ok`, label: 'Realiza la actividad correctamente', result: 'completed', kind: 'task_completed', advances: true },
    ...fromBranches,
    { code: `${node.id}.fail`, label: 'No consigue realizar la actividad', result: 'not_completed', kind: 'task_not_completed', advances: true },
  ];
}

export function findMotorOutcome(node: ProtocolNode, code: string): MotorOutcomeOption | undefined {
  return motorOutcomesFor(node).find((o) => o.code === code || (o.branchId !== undefined && o.branchId === code));
}
