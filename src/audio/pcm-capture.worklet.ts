import { CapturePipeline } from './pcm';

// Minimal typings: AudioWorkletGlobalScope is not part of the DOM lib.
declare const sampleRate: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: new () => AudioWorkletProcessor): void;

/** Captures the first microphone channel, resamples to 16 kHz and posts 640-byte PCM16LE frames. */
class PcmCaptureProcessor extends AudioWorkletProcessor {
  private pipeline = new CapturePipeline(sampleRate);
  private active = false;
  constructor() {
    super();
    this.port.onmessage = (event: MessageEvent<{ type: string }>) => {
      if (event.data.type === 'start') this.active = true;
      if (event.data.type === 'stop') this.active = false;
    };
  }
  process(inputs: Float32Array[][]) {
    const channel = inputs[0]?.[0];
    if (this.active && channel)
      for (const frame of this.pipeline.push(channel)) this.port.postMessage(frame, [frame.buffer]);
    return true;
  }
}
registerProcessor('pcm-capture', PcmCaptureProcessor);
