// MQTT transport only: connects and counts messages. Payloads are never parsed, stored or turned into protocol
// events; MQTT_PROCESS_EVENTS=true is rejected at startup until the topic/payload contract is agreed.
import mqtt, { type MqttClient } from 'mqtt';

export type MqttConfig = {
  enabled: boolean;
  url: string;
  topics: string[];
  clientId: string;
  username?: string;
  password?: string;
  maxPayloadBytes: number;
};
export type MqttStatus = {
  enabled: boolean;
  status: 'disabled' | 'connecting' | 'connected' | 'error';
  processingEnabled: false;
  received: number;
  oversized: number;
  lastReceivedAt: string | null;
};

export function readMqttConfig(env: NodeJS.ProcessEnv = process.env): MqttConfig {
  const flag = (name: string) => {
    const v = env[name];
    if (v === undefined || v === '' || v === 'false') return false;
    if (v === 'true') return true;
    throw new Error(`${name} debe ser «true» o «false».`);
  };
  if (flag('MQTT_PROCESS_EVENTS'))
    throw new Error('MQTT_PROCESS_EVENTS=true no está soportado: el transporte MQTT no procesa eventos todavía.');
  const enabled = flag('MQTT_ENABLED');
  const topics = (env.MQTT_TOPICS ?? '').split(',').map((t) => t.trim()).filter(Boolean);
  const url = env.MQTT_URL ?? '';
  if (enabled) {
    if (!url) throw new Error('MQTT_URL es obligatoria con MQTT_ENABLED=true.');
    if (!/^(mqtts?|wss?):\/\//.test(url)) throw new Error('MQTT_URL debe empezar por mqtt://, mqtts://, ws:// o wss://.');
    if (!topics.length) throw new Error('MQTT_TOPICS es obligatoria con MQTT_ENABLED=true (lista separada por comas, sin comodín «#»).');
    if (topics.some((t) => t === '#' || t.startsWith('#'))) throw new Error('MQTT_TOPICS no admite suscripción global «#».');
  }
  const max = env.MQTT_MAX_PAYLOAD_BYTES === undefined || env.MQTT_MAX_PAYLOAD_BYTES === '' ? 65536 : Number(env.MQTT_MAX_PAYLOAD_BYTES);
  if (!Number.isInteger(max) || max < 1 || max > 1_048_576) throw new Error('MQTT_MAX_PAYLOAD_BYTES debe ser un entero entre 1 y 1048576.');
  return {
    enabled,
    url,
    topics,
    clientId: env.MQTT_CLIENT_ID || `neur-eye-to-${process.pid}`,
    username: env.MQTT_USERNAME || undefined,
    password: env.MQTT_PASSWORD || undefined,
    maxPayloadBytes: max,
  };
}

export class MqttTransport {
  private client: MqttClient | null = null;
  private state: MqttStatus['status'];
  private received = 0;
  private oversized = 0;
  private last: string | null = null;
  constructor(private cfg: MqttConfig) {
    this.state = cfg.enabled ? 'connecting' : 'disabled';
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
    client.on('message', (_topic, payload) => {
      if (payload.length > this.cfg.maxPayloadBytes) this.oversized++;
      else this.received++;
      this.last = new Date().toISOString();
    });
  }
  status(): MqttStatus {
    return {
      enabled: this.cfg.enabled,
      status: this.state,
      processingEnabled: false,
      received: this.received,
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
