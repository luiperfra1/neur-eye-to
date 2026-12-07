// MQTT transport for the ENG-UAH Vision subsystem: connects with bounded backoff, subscribes to explicit
// vision topics, validates payload bounds, dispatches messages to registered handlers when MQTT_PROCESS_EVENTS=true,
// and optionally publishes privacy-safe step/phase state on MQTT_STATE_TOPIC so Vision knows which detectors to run.
import mqtt, { type MqttClient } from 'mqtt';

export type MqttConfig = {
  enabled: boolean;
  processEvents: boolean;
  url: string;
  topics: string[];
  stateTopic: string | null;
  outcomeTopic: string | null;
  clientId: string;
  username?: string;
  password?: string;
  maxPayloadBytes: number;
};
export type MqttStatus = {
  enabled: boolean;
  status: 'disabled' | 'connecting' | 'connected' | 'error';
  processingEnabled: boolean;
  topics: string[];
  stateTopic: string | null;
  outcomeTopic: string | null;
  received: number;
  processed: number;
  ignored: number;
  malformed: number;
  oversized: number;
  lastReceivedAt: string | null;
};
export type MqttMessageHandler = (topic: string, payload: Buffer) => 'processed' | 'ignored' | 'malformed';

export function readMqttConfig(env: NodeJS.ProcessEnv = process.env): MqttConfig {
  const flag = (name: string) => {
    const v = env[name]?.trim();
    if (v === undefined || v === '' || v === 'false') return false;
    if (v === 'true') return true;
    throw new Error(`${name} debe ser «true» o «false».`);
  };
  const enabled = flag('MQTT_ENABLED');
  const processEvents = enabled && flag('MQTT_PROCESS_EVENTS');
  const topics = (env.MQTT_TOPICS ?? '')
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
  const stateTopicRaw = (env.MQTT_STATE_TOPIC ?? 'neureye/assistant/state').trim();
  const stateTopic = stateTopicRaw ? stateTopicRaw : null;
  const outcomeTopicRaw = (env.MQTT_OUTCOME_TOPIC ?? 'neureye/assistant/outcomes').trim();
  const outcomeTopic = outcomeTopicRaw ? outcomeTopicRaw : null;
  const url = (env.MQTT_URL ?? '').trim();
  if (enabled) {
    if (!url) throw new Error('MQTT_URL es obligatoria con MQTT_ENABLED=true.');
    if (!/^(mqtts?|wss?):\/\//.test(url))
      throw new Error('MQTT_URL debe empezar por mqtt://, mqtts://, ws:// o wss://.');
    if (!topics.length)
      throw new Error('MQTT_TOPICS es obligatoria con MQTT_ENABLED=true (lista separada por comas, sin comodín global «#»).');
    if (topics.some((t) => t === '#' || t.startsWith('#')))
      throw new Error('MQTT_TOPICS no admite suscripción global «#».');
  }
  const max =
    env.MQTT_MAX_PAYLOAD_BYTES === undefined || env.MQTT_MAX_PAYLOAD_BYTES.trim() === ''
      ? 65536
      : Number(env.MQTT_MAX_PAYLOAD_BYTES);
  if (!Number.isInteger(max) || max < 1 || max > 1_048_576)
    throw new Error('MQTT_MAX_PAYLOAD_BYTES debe ser un entero entre 1 y 1048576.');
  return {
    enabled,
    processEvents,
    url,
    topics,
    stateTopic,
    outcomeTopic,
    clientId: env.MQTT_CLIENT_ID?.trim() || `neur-eye-to-${process.pid}`,
    username: env.MQTT_USERNAME?.trim() || undefined,
    password: env.MQTT_PASSWORD?.trim() || undefined,
    maxPayloadBytes: max,
  };
}

export class MqttTransport {
  private client: MqttClient | null = null;
  private state: MqttStatus['status'];
  private received = 0;
  private processed = 0;
  private ignored = 0;
  private malformed = 0;
  private oversized = 0;
  private last: string | null = null;
  private handlers = new Set<MqttMessageHandler>();
  private lastStatePayload: string | null = null;
  constructor(readonly cfg: MqttConfig) {
    this.state = cfg.enabled ? 'connecting' : 'disabled';
  }
  /** Registers a message consumer; returns an unsubscribe callback. */
  onMessage(handler: MqttMessageHandler): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }
  /** Feeds an incoming MQTT frame (also callable directly in unit tests without a live broker). */
  ingest(topic: string, payload: Buffer) {
    this.last = new Date().toISOString();
    if (payload.length > this.cfg.maxPayloadBytes) {
      this.oversized++;
      return;
    }
    this.received++;
    if (!this.cfg.processEvents || !this.handlers.size) return;
    for (const handler of this.handlers) {
      try {
        const outcome = handler(topic, payload);
        if (outcome === 'processed') this.processed++;
        else if (outcome === 'malformed') this.malformed++;
        else this.ignored++;
      } catch {
        this.malformed++;
      }
    }
  }
  /** Publishes current assistant phase/step state (retained) so Vision knows which detectors to run. */
  publishState(payload: Record<string, unknown>) {
    const serialized = JSON.stringify(payload);
    this.lastStatePayload = serialized;
    if (!this.cfg.enabled || !this.cfg.stateTopic || !this.client || this.state !== 'connected') return;
    this.client.publish(this.cfg.stateTopic, serialized, { qos: 0, retain: true });
  }
  /** Publishes a non-retained event when a physical action outcome or milestone is marked manually (Wizard of Oz). */
  publishOutcome(payload: Record<string, unknown>) {
    if (!this.cfg.enabled || !this.cfg.outcomeTopic || !this.client || this.state !== 'connected') return;
    this.client.publish(this.cfg.outcomeTopic, JSON.stringify(payload), { qos: 0, retain: false });
  }
  /** Idempotent; a broker that is down never blocks the app (the client retries with a bounded backoff). */
  start() {
    if (!this.cfg.enabled || this.client) return;
    const client = mqtt.connect(this.cfg.url, {
      clientId: this.cfg.clientId,
      username: this.cfg.username,
      password: this.cfg.password,
      reconnectPeriod: 5000,
      connectTimeout: 10000,
      rejectUnauthorized: true,
      clean: true,
    });
    this.client = client;
    client.on('connect', () => {
      this.state = 'connected';
      client.subscribe(this.cfg.topics, { qos: 0 }, (err) => {
        if (err) this.state = 'error';
      });
      if (this.cfg.stateTopic && this.lastStatePayload) {
        client.publish(this.cfg.stateTopic, this.lastStatePayload, { qos: 0, retain: true });
      }
    });
    client.on('reconnect', () => {
      if (this.state !== 'connected') this.state = 'connecting';
    });
    client.on('close', () => {
      if (this.state === 'connected') this.state = 'connecting';
    });
    client.on('error', () => {
      this.state = 'error';
    });
    client.on('message', (topic, payload) => {
      this.ingest(topic, payload);
    });
  }
  status(): MqttStatus {
    return {
      enabled: this.cfg.enabled,
      status: this.state,
      processingEnabled: this.cfg.processEvents,
      topics: this.cfg.topics,
      stateTopic: this.cfg.stateTopic,
      outcomeTopic: this.cfg.outcomeTopic,
      received: this.received,
      processed: this.processed,
      ignored: this.ignored,
      malformed: this.malformed,
      oversized: this.oversized,
      lastReceivedAt: this.last,
    };
  }
  async close() {
    const c = this.client;
    this.client = null;
    if (c) await new Promise<void>((r) => c.end(true, {}, () => r()));
  }
}
