import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { VisionObservation } from './vision-port';

/**
 * Inbound MQTT message contract from the ENG-UAH Vision subsystem.
 * Matches «Tabla MQTT completa por fase» (HAR, POSE, GE, HOI, OD) plus optional
 * correlation identifiers and explicit task-state overrides.
 */
export const visionMessageSchema = z
  .object({
    time: z.string().max(80).optional(),
    timestamp: z.string().max(80).optional(),
    phase: z.string().min(1).max(32),
    evaluationId: z.string().uuid().optional(),
    sessionId: z.string().uuid().optional(),
    eventId: z.string().min(1).max(80).optional(),
    HAR: z
      .object({
        action: z.string().min(1).max(64),
        confidence: z.number().min(0).max(1).optional(),
      })
      .passthrough()
      .optional(),
    POSE: z
      .object({
        zone: z.string().min(1).max(64).optional(),
        body_position: z.string().min(1).max(64).optional(),
      })
      .passthrough()
      .optional(),
    GE: z
      .object({
        target: z.string().min(1).max(64),
      })
      .passthrough()
      .optional(),
    HOI: z
      .object({
        interaction: z.string().min(1).max(64),
        object: z.string().min(1).max(64),
        object_id: z.string().min(1).max(64).optional(),
      })
      .passthrough()
      .optional(),
    OD: z
      .object({
        object: z.string().min(1).max(64),
        count: z.number().int().min(0).max(100),
      })
      .passthrough()
      .optional(),
    // Optional explicit signals for direct milestone/completion/inactivity reporting
    completed: z.boolean().optional(),
    inactive: z.boolean().optional(),
    status: z.enum(['in_progress', 'completed', 'inactive']).optional(),
    milestone: z.string().min(1).max(64).optional(),
    observation: z.string().min(1).max(64).optional(),
  })
  .passthrough();

export type VisionMessage = z.infer<typeof visionMessageSchema>;

export type NodeVisionSpec = {
  /** Primary ENG-UAH phase code published to Vision when this step becomes active. */
  primaryPhase: string;
  /** Phase code published once the dual-task milestone is reached (e.g. F1.5.1 -> F1.5.2 on node 4.1). */
  postMilestonePhase?: string;
  /** All phase codes accepted as belonging to this assistant node (including nodeId itself as an alias). */
  acceptedPhases: string[];
  /** Detectors expected from ENG-UAH during this step. */
  detectors: string[];
  /** Inactivity rescue window (ms) in MQTT vision mode for motor steps (0 = not a timed motor step). */
  defaultRescueMs: number;
};

/** Canonical bidirectional mapping between assistant nodes and ENG-UAH Vision phases. */
export const NODE_VISION_SPECS: Record<string, NodeVisionSpec> = {
  'F0.1.saludo': {
    primaryPhase: 'F0.1',
    acceptedPhases: ['F0.1', 'F0.1.saludo'],
    detectors: ['HAR(sitting)', 'POSE(initial_chair)'],
    defaultRescueMs: 0,
  },
  'F0.1.dolor': {
    primaryPhase: 'F0.1',
    acceptedPhases: ['F0.1', 'F0.1.dolor'],
    detectors: ['HAR(sitting)', 'POSE(initial_chair)'],
    defaultRescueMs: 0,
  },
  'F0.2': {
    primaryPhase: 'F0.2',
    acceptedPhases: ['F0.2'],
    detectors: ['HAR', 'POSE', 'GE(fridge)'],
    defaultRescueMs: 0,
  },
  'F0.3.dia': {
    primaryPhase: 'F0.3',
    acceptedPhases: ['F0.3', 'F0.3.dia'],
    detectors: ['HAR', 'POSE'],
    defaultRescueMs: 0,
  },
  'F0.3.manana': {
    primaryPhase: 'F0.3',
    acceptedPhases: ['F0.3', 'F0.3.manana'],
    detectors: ['HAR', 'POSE'],
    defaultRescueMs: 0,
  },
  'F0.4.sopa': {
    primaryPhase: 'F0.4.1',
    acceptedPhases: ['F0.4.1', 'F0.4', 'F0.4.sopa'],
    detectors: ['HAR(eat_gesture)', 'POSE'],
    defaultRescueMs: 20_000,
  },
  'F0.4.pan': {
    primaryPhase: 'F0.4.2',
    acceptedPhases: ['F0.4.2', 'F0.4', 'F0.4.pan'],
    detectors: ['HAR(cutting_gesture)', 'POSE'],
    defaultRescueMs: 20_000,
  },
  'F0.4.explicacion': {
    primaryPhase: 'F0.4',
    acceptedPhases: ['F0.4', 'F0.4.explicacion'],
    detectors: ['HAR', 'POSE'],
    defaultRescueMs: 0,
  },
  '1.1': {
    primaryPhase: 'F1.1.1',
    acceptedPhases: ['F1.1.1', 'P1.1', '1.1'],
    detectors: ['HAR', 'HOI(raise,chair)', 'OD'],
    defaultRescueMs: 30_000,
  },
  '1.2': {
    primaryPhase: 'F1.1.2',
    acceptedPhases: ['F1.1.2', 'P1.1', '1.2'],
    detectors: ['HAR', 'HOI(lower,chair)', 'OD'],
    defaultRescueMs: 30_000,
  },
  '1.3': {
    primaryPhase: 'F1.1.3',
    acceptedPhases: ['F1.1.3', 'P1.2', '1.3'],
    detectors: ['HAR', 'POSE', 'GE(drawer_3)', 'HOI'],
    defaultRescueMs: 90_000,
  },
  '2.1': {
    primaryPhase: 'F1.2.1',
    acceptedPhases: ['F1.2.1', 'P2.1', 'P2.2', '2.1'],
    detectors: ['HAR', 'POSE', 'GE(drawer_1)', 'HOI'],
    defaultRescueMs: 90_000,
  },
  '3.1': {
    primaryPhase: 'F1.3.1',
    acceptedPhases: ['F1.3.1', 'P3.1', '3.1'],
    detectors: ['GE(cabinet_2)', 'HAR', 'POSE', 'HOI', 'OD'],
    defaultRescueMs: 90_000,
  },
  '3.2': {
    primaryPhase: 'F1.4.1',
    acceptedPhases: ['F1.4.1', 'P4.1', '3.2'],
    detectors: ['GE(cabinet_2)', 'HAR', 'POSE', 'HOI', 'OD'],
    defaultRescueMs: 90_000,
  },
  '4.1': {
    primaryPhase: 'F1.5.1',
    postMilestonePhase: 'F1.5.2',
    acceptedPhases: ['F1.5.1', 'F1.5.2', 'P5.1', 'P5.2', '4.1'],
    detectors: ['GE(drawer_3)', 'HAR', 'POSE', 'HOI', 'OD'],
    defaultRescueMs: 90_000,
  },
  '5.1': {
    primaryPhase: 'F1.6.1',
    acceptedPhases: ['F1.6.1', 'P6.1.1', '5.1'],
    detectors: ['HAR', 'POSE', 'HOI(open,drawer_1)'],
    defaultRescueMs: 90_000,
  },
  '5.2': {
    primaryPhase: 'F1.6.2',
    acceptedPhases: ['F1.6.2', 'P6.1.2', '5.2'],
    detectors: ['HAR', 'POSE', 'HOI(fold,napkin)', 'OD'],
    defaultRescueMs: 90_000,
  },
  '6.1': {
    primaryPhase: 'F1.7.1',
    acceptedPhases: ['F1.7.1', 'P7.1', 'P7.2', '6.1'],
    detectors: ['GE(cabinet_2)', 'HAR', 'POSE', 'HOI', 'OD'],
    defaultRescueMs: 90_000,
  },
  '7.1': {
    primaryPhase: 'F2.8.1',
    acceptedPhases: ['F2.8.1', 'P8.1', '7.1'],
    detectors: ['HAR(table_review)', 'POSE(initial_chair)', 'GE(table)', 'HOI', 'OD'],
    defaultRescueMs: 90_000,
  },
  'F2.1': { primaryPhase: 'F2.8.2', acceptedPhases: ['F2.8.2', 'F2.1'], detectors: ['HAR', 'POSE'], defaultRescueMs: 0 },
  'F2.2': { primaryPhase: 'F2.8.2', acceptedPhases: ['F2.8.2', 'F2.2'], detectors: ['HAR', 'POSE'], defaultRescueMs: 0 },
  'F2.3.compania': { primaryPhase: 'F2.8.2', acceptedPhases: ['F2.8.2', 'F2.3.compania'], detectors: ['HAR', 'POSE'], defaultRescueMs: 0 },
  'F2.3.salir': { primaryPhase: 'F2.8.2', acceptedPhases: ['F2.8.2', 'F2.3.salir'], detectors: ['HAR', 'POSE'], defaultRescueMs: 0 },
  'F2.4': { primaryPhase: 'F2.8.2', acceptedPhases: ['F2.8.2', 'F2.4'], detectors: ['HAR', 'POSE'], defaultRescueMs: 0 },
  'F2.5.ganas': { primaryPhase: 'F2.8.2', acceptedPhases: ['F2.8.2', 'F2.5.ganas'], detectors: ['HAR', 'POSE'], defaultRescueMs: 0 },
  'F2.5.esfuerzo': { primaryPhase: 'F2.8.2', acceptedPhases: ['F2.8.2', 'F2.5.esfuerzo'], detectors: ['HAR', 'POSE'], defaultRescueMs: 0 },
  'F3.1': {
    primaryPhase: 'F2.9.1',
    acceptedPhases: ['F2.9.1', 'F9.1', 'F3.1'],
    detectors: ['GE(fridge)'],
    defaultRescueMs: 0,
  },
};

export function buildAssistantVisionState(params: {
  evaluationId: string;
  status: 'active' | 'paused' | 'completed' | 'cancelled' | 'error';
  mainTaskId: string | null;
  dialogueTaskId: string | null;
  dialogueStatus: string;
  visitId: string | null;
  at: string;
}) {
  const spec = params.mainTaskId ? NODE_VISION_SPECS[params.mainTaskId] : undefined;
  const activePhase =
    spec && spec.postMilestonePhase && params.dialogueStatus !== 'not_started'
      ? spec.postMilestonePhase
      : (spec?.primaryPhase ?? params.mainTaskId);
  return {
    version: 1,
    evaluationId: params.evaluationId,
    status: params.status,
    phase: activePhase,
    acceptedPhases: spec?.acceptedPhases ?? (params.mainTaskId ? [params.mainTaskId] : []),
    nodeId: params.mainTaskId,
    dialogueNodeId: params.dialogueTaskId,
    visitId: params.visitId,
    detectors: spec?.detectors ?? [],
    time: params.at,
  };
}

export type VisionTranslation = {
  matched: boolean;
  activityDetected: boolean;
  firstActivityLatencyMs: number | null;
  events: Array<{
    eventId: string;
    kind: VisionObservation['kind'];
    code: string;
    observedAt?: string;
  }>;
  auditCodes: string[];
};

const normToken = (v: string | undefined) => (v ?? '').trim().toLowerCase();

/**
 * Stateful per-session vision interpreter. Accumulates multi-object interactions within each
 * step visit (`visitId`) so discrete detector frames (e.g. chair_1 + chair_2, or fork/knife/spoon counts)
 * translate deterministically into protocol observations (`milestone_reached`, `task_completed`,
 * `task_not_completed`, `observation`).
 */
export class VisionSessionTracker {
  seenVisionInSession = false;
  private visitId = '';
  private nodeId = '';
  private enteredAtMs = 0;
  private firstActivityAtMs: number | null = null;
  private raisedChairs = new Set<string>();
  private loweredChairs = new Set<string>();
  private openedDrawer1 = false;
  private openedDrawer3 = false;
  private tableReviewed = false;
  private placedCounts = new Map<string, number>();
  private odCounts = new Map<string, number>();
  private lookedAtFridge = false;
  private emittedMilestones = new Set<string>();
  private emittedObservations = new Set<string>();
  private completedVisit = false;

  syncVisit(nodeId: string, visitId: string, nowMs: number) {
    if (this.visitId === visitId && this.nodeId === nodeId) return;
    this.nodeId = nodeId;
    this.visitId = visitId;
    this.enteredAtMs = nowMs;
    this.firstActivityAtMs = null;
    this.raisedChairs.clear();
    this.loweredChairs.clear();
    this.openedDrawer1 = false;
    this.openedDrawer3 = false;
    this.tableReviewed = false;
    this.placedCounts.clear();
    this.odCounts.clear();
    this.lookedAtFridge = false;
    this.emittedMilestones.clear();
    this.emittedObservations.clear();
    this.completedVisit = false;
  }

  /**
   * Called right before F0.2 exits via verbal answer or final silence: if the camera was active
   * during the session and the patient never directed their gaze to the fridge, returns `F0.2.b01`.
   */
  pendingExitObservation(nodeId: string): { eventId: string; kind: 'observation'; code: string } | null {
    if (
      nodeId === 'F0.2' &&
      this.nodeId === 'F0.2' &&
      this.seenVisionInSession &&
      !this.lookedAtFridge &&
      !this.emittedObservations.has('F0.2.b01')
    ) {
      this.emittedObservations.add('F0.2.b01');
      return { eventId: `mqtt-f02-no-gaze-${this.visitId}`, kind: 'observation', code: 'F0.2.b01' };
    }
    return null;
  }

  translate(msg: VisionMessage, mainTaskId: string, visitId: string, nowMs: number): VisionTranslation {
    this.syncVisit(mainTaskId, visitId, nowMs);
    const spec = NODE_VISION_SPECS[mainTaskId];
    const phaseNorm = msg.phase.trim().toUpperCase();
    const accepted = (spec?.acceptedPhases ?? [mainTaskId]).map((p) => p.toUpperCase());
    if (!accepted.includes(phaseNorm)) {
      return { matched: false, activityDetected: false, firstActivityLatencyMs: null, events: [], auditCodes: [] };
    }

    this.seenVisionInSession = true;
    const observedAt = msg.time ?? msg.timestamp;
    const baseId = msg.eventId ?? randomUUID();
    const events: VisionTranslation['events'] = [];
    const auditCodes: string[] = [];

    const harAction = normToken(msg.HAR?.action);
    const poseZone = normToken(msg.POSE?.zone);
    const poseBody = normToken(msg.POSE?.body_position);
    const geTarget = normToken(msg.GE?.target);
    const hoiAct = normToken(msg.HOI?.interaction);
    const hoiObj = normToken(msg.HOI?.object);
    const hoiId = normToken(msg.HOI?.object_id);
    const odObj = normToken(msg.OD?.object);
    const odCount = msg.OD?.count;

    if (odObj && typeof odCount === 'number') {
      this.odCounts.set(odObj, odCount);
    }

    const isExplicitInactive =
      msg.inactive === true ||
      msg.status === 'inactive' ||
      harAction === 'inactive' ||
      harAction === 'no_action';

    // Detect meaningful physical or gaze activity to measure latency-to-first-movement and reset rescue timer.
    const passiveSeated =
      !msg.HOI &&
      !msg.OD &&
      !msg.GE &&
      !msg.completed &&
      msg.status !== 'completed' &&
      (harAction === '' || harAction === 'sitting' || harAction === 'idle' || harAction === 'still') &&
      (mainTaskId !== '5.1' || !this.openedDrawer1) &&
      (mainTaskId !== '7.1' || !this.tableReviewed);

    const activityDetected = !isExplicitInactive && !passiveSeated;
    let firstActivityLatencyMs: number | null = null;
    if (activityDetected && this.firstActivityAtMs === null) {
      this.firstActivityAtMs = nowMs;
      firstActivityLatencyMs = Math.max(0, nowMs - this.enteredAtMs);
    }

    const pushMilestone = (code: string) => {
      if (this.emittedMilestones.has(code)) return;
      this.emittedMilestones.add(code);
      events.push({ eventId: `${baseId}:ms:${code}`, kind: 'milestone_reached', code, observedAt });
    };
    const pushObservation = (code: string) => {
      if (this.emittedObservations.has(code)) return;
      this.emittedObservations.add(code);
      events.push({ eventId: `${baseId}:obs:${code}`, kind: 'observation', code, observedAt });
    };
    const pushComplete = (code = 'done') => {
      if (this.completedVisit) return;
      this.completedVisit = true;
      events.push({ eventId: `${baseId}:done`, kind: 'task_completed', code, observedAt });
    };
    const pushOutcomeBranch = (branchId: string) => {
      if (this.completedVisit) return;
      this.completedVisit = true;
      events.push({ eventId: `${baseId}:branch:${branchId}`, kind: 'observation', code: branchId, observedAt });
    };

    // 1. Explicit protocol overrides if Vision sends them directly
    if (msg.milestone) pushMilestone(msg.milestone);
    if (msg.observation) {
      if (msg.observation === 'no_fridge_gaze' && mainTaskId === 'F0.2') pushObservation('F0.2.b01');
      else if (msg.observation === 'unclassified_cutlery' && mainTaskId === '1.3') pushObservation('1.3.b03');
      else if (msg.observation === 'stood_up' && mainTaskId === '5.2') pushObservation('5.2.b02');
      else pushObservation(msg.observation);
    }
    if (isExplicitInactive) {
      events.push({ eventId: `${baseId}:inactive`, kind: 'task_not_completed', code: 'inactivity', observedAt });
      return { matched: true, activityDetected: false, firstActivityLatencyMs, events, auditCodes };
    }
    if (msg.completed === true || msg.status === 'completed') {
      pushComplete();
      return { matched: true, activityDetected: true, firstActivityLatencyMs, events, auditCodes };
    }

    // 2. Phase-specific detector rules («Tabla MQTT completa por fase» — ENG-UAH)
    switch (mainTaskId) {
      case 'F0.1.saludo':
      case 'F0.1.dolor': {
        if (harAction === 'sitting' || poseBody === 'sitting' || poseZone === 'initial_chair') {
          auditCodes.push('vision.f01.seated');
        }
        break;
      }
      case 'F0.2': {
        if (geTarget === 'fridge') {
          this.lookedAtFridge = true;
          auditCodes.push('vision.f02.gaze_fridge');
        }
        break;
      }
      case 'F0.3.dia':
      case 'F0.3.manana': {
        if (harAction === 'standing' || poseBody === 'standing') {
          auditCodes.push('vision.f03.standing');
        }
        break;
      }
      case 'F0.4.sopa': {
        if (harAction === 'eat_gesture') pushComplete('eat_gesture');
        break;
      }
      case 'F0.4.pan': {
        if (harAction === 'cutting_gesture') pushComplete('cutting_gesture');
        break;
      }
      case '1.1': {
        // Subir dos sillas (F1.1.1): HOI { interaction: "raise", object: "chair", object_id: "chair_1" / "chair_2" } o OD count >= 2
        if (hoiAct === 'raise' && hoiObj === 'chair') {
          const key = hoiId || `chair_${this.raisedChairs.size + 1}`;
          this.raisedChairs.add(key);
        }
        if (this.raisedChairs.size >= 2 || (odObj === 'chair' && (odCount ?? 0) >= 2)) {
          pushComplete('chairs_raised');
        }
        break;
      }
      case '1.2': {
        // Bajar dos sillas (F1.1.2): HOI { interaction: "lower", object: "chair", object_id: "chair_1" / "chair_2" } o OD count >= 2
        if (hoiAct === 'lower' && hoiObj === 'chair') {
          const key = hoiId || `chair_${this.loweredChairs.size + 1}`;
          this.loweredChairs.add(key);
        }
        if (this.loweredChairs.size >= 2 || (odObj === 'chair' && (odCount ?? 0) >= 2)) {
          pushComplete('chairs_lowered');
        }
        break;
      }
      case '1.3': {
        // Guardar cubiertos en cajón 3 (F1.1.3): GE(drawer_3), HOI open drawer_3 -> close drawer_3
        if (geTarget === 'drawer_3' || (hoiAct === 'open' && (hoiId === 'drawer_3' || hoiObj === 'drawer'))) {
          this.openedDrawer3 = true;
        }
        if (hoiAct === 'close' && (hoiId === 'drawer_3' || (hoiObj === 'drawer' && this.openedDrawer3))) {
          pushComplete('cutlery_stored');
        }
        break;
      }
      case '2.1': {
        // Extender mantel (F1.2.1):
        // Hito doble tarea (`at_drawer_1`): GE(drawer_1) | HOI open drawer_1 | HOI carry tablecloth
        // Fin tarea motora: HOI spread tablecloth
        if (
          geTarget === 'drawer_1' ||
          (hoiAct === 'open' && (hoiId === 'drawer_1' || hoiObj === 'drawer')) ||
          (hoiAct === 'carry' && hoiObj === 'tablecloth')
        ) {
          pushMilestone('at_drawer_1');
        }
        if (hoiAct === 'spread' && hoiObj === 'tablecloth') {
          pushMilestone('at_drawer_1');
          pushComplete('tablecloth_spread');
        }
        break;
      }
      case '3.1': {
        // Platos llanos (F1.3.1):
        // Hito doble tarea (`opening_cabinet_2`): GE(cabinet_2) | HOI open cabinet_2
        // Fin tarea motora: 4× HOI place plate_flat o OD { object: "plate_flat", count: 4 }
        if (geTarget === 'cabinet_2' || (hoiAct === 'open' && (hoiId === 'cabinet_2' || hoiObj === 'cabinet'))) {
          pushMilestone('opening_cabinet_2');
        }
        if (hoiAct === 'place' && hoiObj === 'plate_flat') {
          pushMilestone('opening_cabinet_2');
          const next = (this.placedCounts.get('plate_flat') ?? 0) + 1;
          this.placedCounts.set('plate_flat', next);
        }
        const flatTotal = Math.max(this.placedCounts.get('plate_flat') ?? 0, this.odCounts.get('plate_flat') ?? 0);
        const deepTotal = this.odCounts.get('plate_deep') ?? 0;
        if (flatTotal >= 4) {
          pushComplete('plates_flat_placed');
        } else if (deepTotal >= 4 && flatTotal === 0) {
          pushOutcomeBranch('3.1.b03'); // Pone platos hondos en vez de llanos
        }
        break;
      }
      case '3.2': {
        // Platos hondos (F1.4.1): 4× HOI place plate_deep o OD { object: "plate_deep", count: 4 }
        if (hoiAct === 'place' && hoiObj === 'plate_deep') {
          const next = (this.placedCounts.get('plate_deep') ?? 0) + 1;
          this.placedCounts.set('plate_deep', next);
        }
        const deepTotal = Math.max(this.placedCounts.get('plate_deep') ?? 0, this.odCounts.get('plate_deep') ?? 0);
        if (deepTotal >= 4) {
          pushComplete('plates_deep_placed');
        }
        break;
      }
      case '4.1': {
        // Cubiertos (F1.5.1 búsqueda + F1.5.2 colocación):
        // Hito doble tarea (`at_cutlery_drawer`): GE(drawer_3) | HOI open drawer_3
        // Fin tarea motora: OD fork>=4 && knife>=4 && spoon>=4
        if (geTarget === 'drawer_3' || (hoiAct === 'open' && (hoiId === 'drawer_3' || hoiObj === 'drawer'))) {
          pushMilestone('at_cutlery_drawer');
        }
        if (hoiAct === 'place' && ['fork', 'knife', 'spoon'].includes(hoiObj)) {
          pushMilestone('at_cutlery_drawer');
          this.placedCounts.set(hoiObj, (this.placedCounts.get(hoiObj) ?? 0) + 1);
        }
        const forks = Math.max(this.placedCounts.get('fork') ?? 0, this.odCounts.get('fork') ?? 0);
        const knives = Math.max(this.placedCounts.get('knife') ?? 0, this.odCounts.get('knife') ?? 0);
        const spoons = Math.max(this.placedCounts.get('spoon') ?? 0, this.odCounts.get('spoon') ?? 0);
        if (forks >= 4 && knives >= 4 && spoons >= 4) {
          pushComplete('cutlery_placed');
        }
        break;
      }
      case '5.1': {
        // Recoger servilletas y sentarse (F1.6.1): HOI open drawer_1 / carry napkin -> HAR/POSE sitting
        if (
          (hoiAct === 'open' && (hoiId === 'drawer_1' || hoiObj === 'drawer')) ||
          (hoiAct === 'carry' && hoiObj === 'napkin')
        ) {
          this.openedDrawer1 = true;
        }
        if (this.openedDrawer1 && (harAction === 'sitting' || poseBody === 'sitting')) {
          pushComplete('napkins_fetched_and_seated');
        }
        break;
      }
      case '5.2': {
        // Doblar y colocar servilletas sentado (F1.6.2):
        // Si se levanta -> observación 5.2.b02 («Se levanta para colocarlas»)
        // Fin tarea motora -> OD { object: "napkin", count: 4 } o 4× HOI place napkin
        if (harAction === 'standing' || harAction === 'walking' || poseBody === 'standing') {
          pushObservation('5.2.b02');
        }
        if ((hoiAct === 'place' || hoiAct === 'fold') && hoiObj === 'napkin') {
          const key = hoiAct === 'place' ? 'napkin_place' : 'napkin_fold';
          this.placedCounts.set(key, (this.placedCounts.get(key) ?? 0) + 1);
        }
        const napkinsPlaced = Math.max(
          this.placedCounts.get('napkin_place') ?? 0,
          this.odCounts.get('napkin') ?? 0,
        );
        if (napkinsPlaced >= 4) {
          pushComplete('napkins_placed');
        }
        break;
      }
      case '6.1': {
        // Colocar vasos (F1.7.1):
        // Hito doble tarea (`at_cabinet_2`): GE(cabinet_2) | HOI open cabinet_2 | primer HOI place glass
        // Fin tarea motora: 4× HOI place glass o OD { object: "glass", count: 4 }
        if (geTarget === 'cabinet_2' || (hoiAct === 'open' && (hoiId === 'cabinet_2' || hoiObj === 'cabinet'))) {
          pushMilestone('at_cabinet_2');
        }
        if (hoiAct === 'place' && hoiObj === 'glass') {
          pushMilestone('at_cabinet_2');
          this.placedCounts.set('glass', (this.placedCounts.get('glass') ?? 0) + 1);
        }
        const glasses = Math.max(this.placedCounts.get('glass') ?? 0, this.odCounts.get('glass') ?? 0);
        if (glasses >= 4) {
          pushComplete('glasses_placed');
        }
        break;
      }
      case '7.1': {
        // Revisión perimetral de mesa y volver a sentarse (F2.8.1):
        // HAR table_review / GE table / HOI correct -> HAR/POSE sitting (initial_chair)
        if (harAction === 'table_review' || geTarget === 'table' || hoiAct === 'correct' || harAction === 'walking') {
          this.tableReviewed = true;
          if (hoiAct === 'correct') auditCodes.push(`vision.f281.correct_${hoiObj || 'item'}`);
        }
        const seatedInitial =
          (poseBody === 'sitting' && (!poseZone || poseZone === 'initial_chair')) ||
          (harAction === 'sitting' && (this.tableReviewed || poseZone === 'initial_chair'));
        if (seatedInitial) {
          pushComplete('table_reviewed_and_seated');
        }
        break;
      }
      case 'F3.1': {
        // Memoria prospectiva (F2.9.1): GE(fridge)
        if (geTarget === 'fridge') {
          this.lookedAtFridge = true;
          auditCodes.push('vision.f291.gaze_fridge');
        }
        break;
      }
    }

    return { matched: true, activityDetected, firstActivityLatencyMs, events, auditCodes };
  }
}
