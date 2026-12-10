// Records one activation of the voice (patient on the left channel, assistant on the right) and uploads it in
// pieces while the session runs, so a closed tab loses at most the last few seconds.
import { publicUrl } from '../api';

export const RECORDING_SLICE_MS = 4000;
const BITRATE = 48_000;
const RETRIES = 4;
/** keepalive fetches survive the page closing, but only below this body size. */
const KEEPALIVE_BYTES = 60_000;

/** The first container this browser records audio in: WebM/Opus (Chrome, Firefox) or MP4 (Safari). */
export function recordingFormat(): { mimeType: string; mime: string } | null {
  if (typeof MediaRecorder === 'undefined') return null;
  for (const [mimeType, mime] of [
    ['audio/webm;codecs=opus', 'audio/webm'],
    ['audio/webm', 'audio/webm'],
    ['audio/mp4', 'audio/mp4'],
    ['audio/ogg;codecs=opus', 'audio/ogg'],
  ] as const)
    if (MediaRecorder.isTypeSupported(mimeType)) return { mimeType, mime };
  return null;
}

export class SessionRecorder {
  readonly id = crypto.randomUUID();
  private recorder: MediaRecorder;
  private seq = 0;
  private queue: Promise<void> = Promise.resolve();
  private startedAt = 0;
  private failed = false;
  private stopping: Promise<void> | null = null;

  constructor(
    private evaluationId: string,
    stream: MediaStream,
    private format: { mimeType: string; mime: string },
    private onFailure: (message: string) => void,
  ) {
    this.recorder = new MediaRecorder(stream, { mimeType: format.mimeType, audioBitsPerSecond: BITRATE });
    this.recorder.ondataavailable = (event) => {
      if (event.data.size) this.enqueue(event.data);
    };
  }

  start() {
    this.startedAt = performance.now();
    this.recorder.start(RECORDING_SLICE_MS);
  }

  /** Stops recording; resolves once every piece and the end have been sent (or given up). */
  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    if (this.recorder.state === 'inactive') return (this.stopping = this.queue);
    this.stopping = new Promise<void>((resolve) => {
      this.recorder.onstop = () => {
        const durationMs = Math.round(performance.now() - this.startedAt);
        this.queue = this.queue.then(() => this.finish(durationMs));
        void this.queue.then(resolve);
      };
    });
    this.recorder.stop();
    return this.stopping;
  }

  private enqueue(piece: Blob) {
    const seq = this.seq++;
    this.queue = this.queue.then(() => this.upload(seq, piece));
  }

  private async send(path: string, init: RequestInit, bytes: number): Promise<void> {
    if (this.failed) return;
    for (let attempt = 0; ; attempt++) {
      let status = 0;
      try {
        const res = await fetch(publicUrl(`api/evaluations/${this.evaluationId}/recordings/${this.id}/${path}`), {
          credentials: 'same-origin',
          keepalive: bytes < KEEPALIVE_BYTES,
          ...init,
        });
        if (res.ok) return;
        status = res.status;
      } catch {
        status = 0;
      }
      // A refusal (no consent, closed evaluation, wrong format) will not change on retry.
      const permanent = status >= 400 && status < 500 && status !== 408 && status !== 429;
      if (permanent || attempt >= RETRIES) {
        this.failed = true;
        this.onFailure(
          status === 403
            ? 'La grabación de audio no está autorizada para esta evaluación.'
            : 'No se pudo guardar la grabación del audio. La sesión continúa, pero la grabación quedará incompleta.',
        );
        return;
      }
      await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
    }
  }

  private upload(seq: number, piece: Blob) {
    return this.send(
      `chunks?seq=${seq}&mime=${encodeURIComponent(this.format.mime)}`,
      { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Neur-Eye': '1' }, body: piece },
      piece.size,
    );
  }

  private finish(durationMs: number) {
    if (this.seq === 0) return Promise.resolve();
    return this.send(
      'finish',
      { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Neur-Eye': '1' }, body: JSON.stringify({ durationMs }) },
      0,
    );
  }
}
