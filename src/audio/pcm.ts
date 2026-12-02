// Pure PCM helpers shared by the capture worklet, the playback queue and the unit tests.
// No DOM or Web Audio globals are used here.

export const INPUT_RATE = 16000;
export const OUTPUT_RATE = 24000;
export const FRAME_BYTES = 640;

const HALF_TAPS = 16;
const TABLE_STEPS = 256;

// Windowed-sinc kernel sampled once; the Blackman window gives a strong stop-band attenuation.
const kernel = (() => {
  const table = new Float64Array(HALF_TAPS * TABLE_STEPS + 2);
  for (let i = 0; i < table.length; i++) {
    const x = i / TABLE_STEPS;
    const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
    const t = Math.min(x / HALF_TAPS, 1);
    const window = 0.42 + 0.5 * Math.cos(Math.PI * t) + 0.08 * Math.cos(2 * Math.PI * t);
    table[i] = sinc * window;
  }
  return table;
})();
function kernelAt(x: number) {
  const position = Math.abs(x) * TABLE_STEPS;
  const index = Math.floor(position);
  if (index >= HALF_TAPS * TABLE_STEPS) return 0;
  const fraction = position - index;
  return kernel[index]! * (1 - fraction) + kernel[index + 1]! * fraction;
}

/**
 * Streaming band-limited resampler. Phase and unconsumed input carry over between calls, so
 * any chunking of the input yields the same output. When downsampling the kernel is widened
 * (cutoff = output/input) so content above the new Nyquist frequency is filtered out first.
 */
export class Resampler {
  private readonly step: number;
  private readonly cutoff: number;
  private readonly reach: number;
  private buffer = new Float32Array(0);
  private origin = 0;
  private position = 0;
  constructor(
    readonly inputRate: number,
    readonly outputRate: number,
  ) {
    if (!(inputRate > 0) || !(outputRate > 0)) throw new RangeError('Invalid sample rate');
    this.step = inputRate / outputRate;
    this.cutoff = Math.min(1, outputRate / inputRate);
    this.reach = Math.ceil(HALF_TAPS / this.cutoff);
  }
  process(input: Float32Array): Float32Array {
    if (this.inputRate === this.outputRate) return Float32Array.from(input);
    const merged = new Float32Array(this.buffer.length + input.length);
    merged.set(this.buffer);
    merged.set(input, this.buffer.length);
    const end = this.origin + merged.length;
    const out: number[] = [];
    // An output sample needs `reach` future input samples; the stream start is treated as silence.
    while (this.position + this.reach < end) {
      const centre = this.position;
      const first = Math.max(this.origin, Math.ceil(centre - this.reach));
      const last = Math.min(end - 1, Math.floor(centre + this.reach));
      let sum = 0;
      for (let n = first; n <= last; n++)
        sum += merged[n - this.origin]! * kernelAt((centre - n) * this.cutoff);
      out.push(sum * this.cutoff);
      this.position += this.step;
    }
    const keepFrom = Math.max(this.origin, Math.floor(this.position - this.reach));
    this.buffer = merged.slice(keepFrom - this.origin);
    this.origin = keepFrom;
    return Float32Array.from(out);
  }
}

export function floatToInt16(samples: ArrayLike<number>): Int16Array {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const value = Math.max(-1, Math.min(1, samples[i]!));
    out[i] = Math.round(value < 0 ? value * 0x8000 : value * 0x7fff);
  }
  return out;
}

/** Explicit little-endian serialization, independent of the host byte order. */
export function int16ToLittleEndian(samples: Int16Array): Uint8Array {
  const out = new Uint8Array(samples.length * 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < samples.length; i++) view.setInt16(i * 2, samples[i]!, true);
  return out;
}

/** Re-slices a byte stream into fixed-size frames, keeping the remainder for the next call. */
export class Framer {
  private pending = new Uint8Array(0);
  constructor(private readonly frameBytes = FRAME_BYTES) {}
  push(bytes: Uint8Array): Uint8Array[] {
    const merged = new Uint8Array(this.pending.length + bytes.length);
    merged.set(this.pending);
    merged.set(bytes, this.pending.length);
    const frames: Uint8Array[] = [];
    let offset = 0;
    for (; offset + this.frameBytes <= merged.length; offset += this.frameBytes)
      frames.push(merged.slice(offset, offset + this.frameBytes));
    this.pending = merged.slice(offset);
    return frames;
  }
}

/** Microphone float samples at the browser rate -> 640-byte PCM16LE mono frames at 16 kHz. */
export class CapturePipeline {
  private readonly resampler: Resampler;
  private readonly framer = new Framer();
  constructor(inputRate: number, outputRate = INPUT_RATE) {
    this.resampler = new Resampler(inputRate, outputRate);
  }
  push(samples: Float32Array): Uint8Array[] {
    return this.framer.push(int16ToLittleEndian(floatToInt16(this.resampler.process(samples))));
  }
}

/** PCM16LE bytes -> floats; a trailing odd byte waits for the next chunk. */
export class Pcm16Decoder {
  private carry: number | null = null;
  push(bytes: Uint8Array): Float32Array {
    let data = bytes;
    if (this.carry !== null) {
      data = new Uint8Array(bytes.length + 1);
      data[0] = this.carry;
      data.set(bytes, 1);
      this.carry = null;
    }
    if (data.length % 2) {
      this.carry = data[data.length - 1]!;
      data = data.subarray(0, data.length - 1);
    }
    const view = new DataView(data.buffer, data.byteOffset, data.length);
    const out = new Float32Array(data.length / 2);
    for (let i = 0; i < out.length; i++) {
      const value = view.getInt16(i * 2, true);
      out[i] = value < 0 ? value / 0x8000 : value / 0x7fff;
    }
    return out;
  }
}
