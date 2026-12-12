import { readFileSync } from 'node:fs';
import { AppError } from '../../shared/domain';
import { patientSpans, type RecordingTrack, type TimelineSegment } from '../../shared/voice';
import type { ConversationConfig } from '../conversation/config';

const SERVICE_TRACK = { paciente: 'patient', resto: 'other', asistente: 'assistant' } as const;
/** Rendering decodes the whole recording: a long part takes a while on the voice server. */
const RENDER_TIMEOUT_MS = 180_000;

/**
 * One track of a recording, rendered by the voice service (it already decodes audio): the assistant's channel,
 * or the microphone kept only where the patient spoke («paciente») or only elsewhere («resto»). Sent and
 * received over the private network, in memory; nothing of it is stored.
 */
export async function renderTrack(
  config: ConversationConfig,
  path: string,
  track: RecordingTrack,
  timeline: TimelineSegment[] | null,
  http: typeof fetch = fetch,
): Promise<Buffer> {
  if (config.mode !== 'pipecat') throw new AppError(409, 'Separar las pistas requiere el servicio de voz (CONVERSATION_MODE=pipecat).');
  if (track !== 'asistente' && !timeline)
    throw new AppError(409, 'Esta grabación no tiene la separación de voces: solo se pueden descargar la grabación completa y la pista del asistente.');
  const meta = Buffer.from(JSON.stringify({ track: SERVICE_TRACK[track], patient: timeline ? patientSpans(timeline) : [] }));
  const head = Buffer.alloc(4);
  head.writeUInt32BE(meta.length);
  const body = Buffer.concat([head, meta, readFileSync(path)]);
  let response: globalThis.Response;
  try {
    response = await http(`${config.serviceUrl}/internal/recordings/track`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.token}`, 'Content-Type': 'application/octet-stream' },
      body,
      signal: AbortSignal.timeout(RENDER_TIMEOUT_MS),
    });
  } catch {
    throw new AppError(502, 'No se pudo conectar con el servicio de voz para separar la pista.');
  }
  if (response.status === 422) {
    const code = await response
      .json()
      .then((b: { code?: unknown }) => (typeof b?.code === 'string' ? b.code : ''))
      .catch(() => '');
    if (code === 'MONO_RECORDING') throw new AppError(409, 'Esta grabación tiene un solo canal: no contiene la pista del asistente por separado.');
    throw new AppError(422, 'El servicio de voz no pudo leer esta grabación.');
  }
  if (response.status === 413) throw new AppError(413, 'La grabación es demasiado grande para separar sus pistas.');
  if (!response.ok) throw new AppError(502, 'El servicio de voz no pudo separar la pista.');
  return Buffer.from(await response.arrayBuffer());
}
