// Browser side of the PCM playback queue: AudioBufferSourceNodes scheduled back to back.

export type PlaybackSink = {
  drained(utteranceId: string): void;
  activity(playing: boolean): void;
};
type Segment = {
  id: string;
  decode: (bytes: Uint8Array) => Float32Array;
  sources: Set<AudioBufferSourceNode>;
  ended: boolean;
};
const LEAD_SECONDS = 0.04;

export class PlaybackQueue {
  private nextPlayTime = 0;
  private segments = new Map<string, Segment>();
  private open: Segment | null = null;
  private stopped = false;
  private playing = false;
  constructor(
    private ctx: AudioContext,
    private rate: number,
    private sink: PlaybackSink,
    private makeDecoder: () => (bytes: Uint8Array) => Float32Array,
    /** Where the voice goes: the speakers, or a node that also feeds the session recording. */
    private output: AudioNode = ctx.destination,
  ) {}

  begin(utteranceId: string) {
    if (this.stopped) return;
    if (this.ctx.state === 'suspended') void this.ctx.resume().catch(() => {});
    const segment: Segment = {
      id: utteranceId,
      decode: this.makeDecoder(),
      sources: new Set(),
      ended: false,
    };
    this.segments.set(utteranceId, segment);
    this.open = segment;
  }

  /** Audio outside an open segment is dropped, never played. */
  push(bytes: Uint8Array) {
    const segment = this.open;
    if (this.stopped || !segment) return;
    if (this.ctx.state === 'suspended') void this.ctx.resume().catch(() => {});
    const samples = segment.decode(bytes);
    if (!samples.length) return;
    const buffer = this.ctx.createBuffer(1, samples.length, this.rate);
    buffer.copyToChannel(Float32Array.from(samples), 0);
    const source = this.ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(this.output);
    const startAt = Math.max(this.nextPlayTime, this.ctx.currentTime + LEAD_SECONDS);
    this.nextPlayTime = startAt + buffer.duration;
    segment.sources.add(source);
    source.onended = () => {
      source.onended = null;
      segment.sources.delete(source);
      source.disconnect();
      this.settle(segment);
    };
    source.start(startAt);
    this.report();
  }

  /** playback.end only closes the segment; `drained` is sent when its last node has really finished. */
  end(utteranceId: string) {
    const segment = this.segments.get(utteranceId);
    if (!segment) return;
    segment.ended = true;
    if (this.open === segment) this.open = null;
    this.settle(segment);
  }

  clear(utteranceId?: string) {
    for (const segment of [...this.segments.values()]) {
      if (utteranceId && segment.id !== utteranceId) continue;
      for (const source of segment.sources) {
        source.onended = null;
        try {
          source.stop();
        } catch {
          // Already stopped.
        }
        source.disconnect();
      }
      segment.sources.clear();
      this.segments.delete(segment.id);
      if (this.open === segment) this.open = null;
    }
    if (!this.segments.size) this.nextPlayTime = 0;
    this.report();
  }

  /** Idempotent: stops every node and refuses further audio. */
  stop() {
    this.clear();
    this.stopped = true;
    this.open = null;
  }

  private settle(segment: Segment) {
    if (this.stopped || this.segments.get(segment.id) !== segment) return;
    if (segment.ended && !segment.sources.size) {
      this.segments.delete(segment.id);
      this.sink.drained(segment.id);
    }
    this.report();
  }
  private report() {
    const playing = [...this.segments.values()].some((s) => s.sources.size > 0);
    if (playing !== this.playing) {
      this.playing = playing;
      this.sink.activity(playing);
    }
  }
}
