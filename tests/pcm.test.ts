import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CapturePipeline,
  Framer,
  Pcm16Decoder,
  Resampler,
  floatToInt16,
  int16ToLittleEndian,
} from '../src/audio/pcm';

const sine = (rate: number, hz: number, seconds: number, amplitude = 0.5) =>
  Float32Array.from(
    { length: Math.round(rate * seconds) },
    (_, i) => amplitude * Math.sin((2 * Math.PI * hz * i) / rate),
  );
const rms = (data: ArrayLike<number>, from = 0, to = data.length) => {
  let sum = 0;
  for (let i = from; i < to; i++) sum += data[i]! ** 2;
  return Math.sqrt(sum / (to - from));
};
function chunked(resampler: Resampler, input: Float32Array, size: number) {
  const parts: Float32Array[] = [];
  for (let i = 0; i < input.length; i += size)
    parts.push(resampler.process(input.subarray(i, i + size)));
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

for (const rate of [44100, 48000, 16000]) {
  test(`resampling ${rate} Hz -> 16 kHz keeps duration and tone amplitude`, () => {
    const output = chunked(new Resampler(rate, 16000), sine(rate, 440, 2), 128);
    assert.ok(Math.abs(output.length - 32000) <= 40, `got ${output.length} samples`);
    const body = rms(output, 800, output.length - 800);
    assert.ok(Math.abs(body - 0.5 / Math.SQRT2) < 0.01, `rms ${body}`);
  });
}

test('chunking does not change the output (phase and remainder carry over)', () => {
  const input = sine(44100, 1000, 0.5);
  const whole = new Resampler(44100, 16000).process(input);
  const pieces = chunked(new Resampler(44100, 16000), input, 113);
  assert.equal(pieces.length, whole.length);
  for (let i = 0; i < whole.length; i++) assert.ok(Math.abs(whole[i]! - pieces[i]!) < 1e-6);
});

test('output is continuous across buffer boundaries', () => {
  const output = chunked(new Resampler(48000, 16000), sine(48000, 300, 1), 128);
  let worst = 0;
  for (let i = 1; i < output.length; i++)
    worst = Math.max(worst, Math.abs(output[i]! - output[i - 1]!));
  // A 300 Hz sine at 16 kHz moves at most 0.5 * 2π * 300 / 16000 ≈ 0.059 per sample.
  assert.ok(worst < 0.07, `largest step ${worst}`);
});

test('content above the new Nyquist frequency is attenuated, not aliased', () => {
  const output = new Resampler(48000, 16000).process(sine(48000, 12000, 1));
  assert.ok(rms(output, 500, output.length - 500) < 0.005);
});

test('int16 conversion clamps to the full range', () => {
  assert.deepEqual(
    [...floatToInt16([1, -1, 2, -2, 0, 0.5])],
    [32767, -32768, 32767, -32768, 0, 16384],
  );
});

test('serialization is little endian mono PCM16 in 640-byte frames', () => {
  assert.deepEqual([...int16ToLittleEndian(Int16Array.of(0x0102, -2))], [0x02, 0x01, 0xfe, 0xff]);
  const pipeline = new CapturePipeline(48000);
  const frames = [...pipeline.push(sine(48000, 440, 0.5)), ...pipeline.push(sine(48000, 440, 0.5))];
  assert.ok(frames.length >= 49 && frames.length <= 50, `frames ${frames.length}`);
  for (const frame of frames) assert.equal(frame.length, 640);
  const peak = Math.max(...frames.flatMap((f) => [...new Int16Array(f.buffer)].map(Math.abs)));
  assert.ok(peak > 14000 && peak < 17000);
});

test('framer keeps remainders between pushes', () => {
  const framer = new Framer(4);
  assert.equal(framer.push(Uint8Array.of(1, 2, 3)).length, 0);
  assert.deepEqual(
    framer.push(Uint8Array.of(4, 5, 6, 7, 8, 9)).map((f) => [...f]),
    [
      [1, 2, 3, 4],
      [5, 6, 7, 8],
    ],
  );
});

test('decoder reads little endian and handles split samples', () => {
  const decoder = new Pcm16Decoder();
  const first = decoder.push(Uint8Array.of(0xff, 0x7f, 0x00));
  const second = decoder.push(Uint8Array.of(0x80));
  assert.equal(first.length, 1);
  assert.equal(first[0], 1);
  assert.equal(second[0], -1);
});
