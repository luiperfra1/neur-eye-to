/** Contract for any vision source (manual simulation today, MQTT later). Never carries free text. */
export type VisionObservation = {
  eventId: string;
  kind: 'milestone_reached' | 'task_completed' | 'task_not_completed' | 'observation';
  code: string;
  source: 'manual_simulation' | 'mqtt';
  observedAt?: string;
};
export interface VisionPort {
  readonly mode: 'manual' | 'mqtt';
}
