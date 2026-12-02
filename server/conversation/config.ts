import { isIP } from 'node:net';
import type { ConversationMode } from '../../shared/domain';

export type ConversationConfig = {
  mode: ConversationMode;
  serviceUrl: string;
  token: string;
  connectTimeoutMs: number;
  initTimeoutMs: number;
  controlTimeoutMs: number;
  turnTimeoutMs: number;
  mediaLeaseTtlMs: number;
  mediaReadyTimeoutMs: number;
};
export const mockConfig: ConversationConfig = {
  mode: 'mock',
  serviceUrl: '',
  token: '',
  connectTimeoutMs: 10000,
  initTimeoutMs: 180000,
  controlTimeoutMs: 5000,
  turnTimeoutMs: 45000,
  mediaLeaseTtlMs: 30000,
  mediaReadyTimeoutMs: 30000,
};

function positive(env: NodeJS.ProcessEnv, name: string, fallback: number) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0 || value > 3_600_000)
    throw new Error(`${name} debe ser un entero positivo en milisegundos.`);
  return value;
}
// The Python service is private: loopback, RFC 1918 ranges or a single-label container hostname.
function privateHost(hostname: string) {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host === '::1') return true;
  if (isIP(host) === 4) {
    const [a = 0, b = 0] = host.split('.').map(Number);
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  if (isIP(host) === 6) return host.startsWith('fc') || host.startsWith('fd');
  return !host.includes('.') || host.endsWith('.internal') || host.endsWith('.local');
}
export function loadConversationConfig(env: NodeJS.ProcessEnv = process.env): ConversationConfig {
  const mode = env.CONVERSATION_MODE || 'mock';
  if (mode !== 'mock' && mode !== 'pipecat')
    throw new Error('CONVERSATION_MODE debe ser «mock» o «pipecat».');
  const timeouts = {
    connectTimeoutMs: positive(env, 'CONVERSATION_CONNECT_TIMEOUT_MS', 10000),
    initTimeoutMs: positive(env, 'CONVERSATION_INIT_TIMEOUT_MS', 180000),
    controlTimeoutMs: positive(env, 'CONVERSATION_CONTROL_TIMEOUT_MS', 5000),
    turnTimeoutMs: positive(env, 'CONVERSATION_TURN_TIMEOUT_MS', 45000),
    mediaLeaseTtlMs: positive(env, 'CONVERSATION_MEDIA_LEASE_TTL_MS', 30000),
    mediaReadyTimeoutMs: positive(env, 'CONVERSATION_MEDIA_READY_TIMEOUT_MS', 30000),
  };
  if (mode === 'mock') return { ...mockConfig, ...timeouts };
  const token = env.CONVERSATION_INTERNAL_TOKEN ?? '';
  if (token.length < 32)
    throw new Error('CONVERSATION_INTERNAL_TOKEN debe tener al menos 32 caracteres.');
  let url: URL;
  try {
    url = new URL(env.CONVERSATION_SERVICE_URL ?? '');
  } catch {
    throw new Error('CONVERSATION_SERVICE_URL no es una URL válida.');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search)
    throw new Error('CONVERSATION_SERVICE_URL debe ser http(s) sin credenciales ni consulta.');
  if (!privateHost(url.hostname))
    throw new Error('CONVERSATION_SERVICE_URL debe apuntar a una red privada o local.');
  return { mode, serviceUrl: url.origin, token, ...timeouts };
}
