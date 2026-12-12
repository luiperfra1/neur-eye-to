import { useCallback, useEffect, useRef, useState } from 'react';
import workletUrl from '../audio/pcm-capture.worklet.ts?worker&url';
import { api, ApiError, publicWebSocketUrl } from '../api';
import { FRAME_BYTES, INPUT_RATE, OUTPUT_RATE, Pcm16Decoder } from '../audio/pcm';
import { PlaybackQueue } from '../audio/playback';
import { recordingFormat, SessionRecorder } from '../audio/recorder';

export const VOICE_STOP_EVENT = 'neur-eye-voice-stop';
const NOISE_SUPPRESSION_KEY = 'neur-eye-noise-suppression';
const READY_TIMEOUT_MS = 20000;
// About two seconds of 16 kHz PCM16: beyond this the socket is not keeping up and audio would be lost.
const MAX_BUFFERED_BYTES = 64 * 1024;
const METER_INTERVAL_MS = 70;
const SILENT_FRAME = new Uint8Array(FRAME_BYTES);
/** Audio in one PCM frame (16-bit samples at the input rate). */
const FRAME_MS = (FRAME_BYTES / 2 / INPUT_RATE) * 1000;

export type VoiceStatus = 'idle' | 'starting' | 'live';
export type VoiceInputState = 'silent' | 'ambient' | 'speech';
export type VoiceIssue = { code: string; message: string };
export type VoiceFatal = { code: string; pause: boolean };

function readNoiseSuppression(): boolean {
  try {
    const raw = window.localStorage.getItem(NOISE_SUPPRESSION_KEY);
    if (raw === 'false') return false;
    if (raw === 'true') return true;
  } catch {
    // Storage may be unavailable in restricted contexts.
  }
  return true;
}

function measurePcmRms(bytes: Uint8Array): number {
  const count = bytes.byteLength >> 1;
  if (!count) return 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let sumSq = 0;
  for (let i = 0; i < count; i++) {
    const sample = view.getInt16(i * 2, true) / 32768;
    sumSq += sample * sample;
  }
  return Math.sqrt(sumSq / count);
}

const messages: Record<string, string> = {
  MIC_DENIED:
    'El navegador ha denegado el permiso del micrófono. Puedes concederlo desde los ajustes del sitio y pulsar «Activar voz» de nuevo.',
  MIC_NOT_FOUND: 'No se ha encontrado ningún micrófono disponible en este dispositivo.',
  MIC_REMOVED:
    'El micrófono se ha desconectado o ha dejado de estar disponible. La voz se ha detenido.',
  MIC_ERROR: 'No se ha podido acceder al micrófono. La voz no se ha activado.',
  WS_1006:
    'La conexión de voz se ha cortado de forma inesperada (código 1006). Comprueba la red y vuelve a activar la voz.',
  WS_CLOSED: 'El canal de voz se ha cerrado. Puedes volver a activarlo cuando quieras.',
  READY_TIMEOUT: 'El servicio de voz no ha respondido a tiempo. La voz no se ha activado.',
  BACKPRESSURE:
    'La conexión no consigue enviar el audio al ritmo necesario. Se ha detenido la captura y se ha pausado la sesión.',
  RATE_LIMIT:
    'Se ha superado el ritmo de audio permitido. La voz se ha detenido y la sesión está en pausa.',
  INVALID_AUDIO: 'El audio enviado no tenía el formato esperado. La voz se ha detenido.',
  SESSION_EXPIRED: 'La sesión de acceso ha caducado. La voz se ha detenido.',
  CLIENT_TIMEOUT: 'El canal de voz dejó de responder. La voz se ha detenido.',
  MEDIA_UNAVAILABLE: 'El servicio de voz no está disponible ahora mismo. La voz no se ha activado.',
  SERVICE_DISCONNECTED: 'Se ha perdido la conexión con el servicio de voz.',
  MEDIA_BUSY: 'La voz ya está activa en otra pestaña o ventana.',
  TEARDOWN_UNCONFIRMED:
    'El micrófono está apagado, pero el servicio de voz no ha confirmado el cierre. Vuelve a activar la voz para reintentar el cierre.',
  PROTOCOL: 'El canal de voz ha enviado datos no válidos y se ha cerrado.',
};
const describe = (code: string) => messages[code] ?? `El canal de voz se ha detenido (${code}).`;

class VoiceError extends Error {
  constructor(public code: string) {
    super(code);
  }
}
type Lease = {
  generation: number;
  version: string;
  inputRate: number;
  outputRate: number;
  frameBytes: number;
  path: string;
};
// Everything one activation owns; `released` makes cleanup idempotent.
type Run = {
  cancelled: boolean;
  released: boolean;
  leased: boolean;
  ready: boolean;
  lastSeq: number;
  stream?: MediaStream;
  ctxIn?: AudioContext;
  ctxOut?: AudioContext;
  source?: MediaStreamAudioSourceNode;
  node?: AudioWorkletNode;
  mute?: GainNode;
  ws?: WebSocket;
  playback?: PlaybackQueue;
  /** Recording graph: the assistant's voice passes through `speaker`; both voices meet in `merger`. */
  speaker?: GainNode;
  merger?: ChannelMergerNode;
  recordSource?: MediaStreamAudioSourceNode;
  recorder?: SessionRecorder;
  /** The recording has been placed against the audio sent to the server (once per activation). */
  aligned?: boolean;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

export function useConversationAudio(
  evaluationId: string,
  options: { onFatal?: (fatal: VoiceFatal) => void; record?: boolean } = {},
) {
  const [status, setStatus] = useState<VoiceStatus>('idle');
  const [issue, setIssue] = useState<VoiceIssue | null>(null);
  const [playing, setPlaying] = useState(false);
  const [audioBlocked, setAudioBlocked] = useState(false);
  const [partial, setPartial] = useState<{ turnId: string; text: string } | null>(null);
  const [noiseSuppression, setNoiseSuppressionState] = useState<boolean>(readNoiseSuppression);
  const [micMuted, setMicMutedState] = useState(false);
  const [inputLevel, setInputLevel] = useState(0);
  const [inputState, setInputState] = useState<VoiceInputState>('silent');
  const [recording, setRecording] = useState(false);
  const [recordingIssue, setRecordingIssue] = useState<string | null>(null);
  const record = useRef(options.record ?? false);
  record.current = options.record ?? false;
  const noiseSuppressionRef = useRef(noiseSuppression);
  noiseSuppressionRef.current = noiseSuppression;
  const micMutedRef = useRef(false);
  micMutedRef.current = micMuted;
  const meterState = useRef({ level: 0, lastAt: 0 });
  const current = useRef<Run | null>(null);
  const mounted = useRef(true);
  const onFatal = useRef(options.onFatal);
  onFatal.current = options.onFatal;
  const supported =
    typeof navigator !== 'undefined' &&
    Boolean(navigator.mediaDevices?.getUserMedia) &&
    typeof AudioContext !== 'undefined' &&
    typeof AudioWorkletNode !== 'undefined' &&
    typeof WebSocket !== 'undefined';

  const closeSocket = (run: Run) => {
    const ws = run.ws;
    run.ws = undefined;
    if (!ws) return;
    ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
    if (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN) ws.close(1000);
  };
  // True while the service has not confirmed it released the last connection (capture is already off).
  const unconfirmed = useRef(false);
  const disableRemote = () =>
    api(`/evaluations/${evaluationId}/media`, 'POST', { action: 'disable' }).then(
      () => {
        unconfirmed.current = false;
      },
      () => {
        unconfirmed.current = true;
        if (mounted.current) setIssue({ code: 'TEARDOWN_UNCONFIRMED', message: describe('TEARDOWN_UNCONFIRMED') });
      },
    );

  /**
   * Local cleanup is synchronous and complete before any HTTP. `remote` asks the server to detach
   * (keeping the evaluation active) before the socket is closed; closing it first would pause it.
   */
  const release = useCallback(
    (run: Run, remote: boolean): Promise<void> => {
      if (run.released) return Promise.resolve();
      run.released = true;
      run.cancelled = true;
      run.ready = false;
      if (current.current === run) current.current = null;
      // Stopped before the contexts close, so its last piece is complete; the upload finishes on its own.
      void run.recorder?.stop();
      run.recordSource?.disconnect();
      run.merger?.disconnect();
      run.speaker?.disconnect();
      run.playback?.stop();
      if (run.node) {
        run.node.port.onmessage = null;
        try {
          run.node.port.postMessage({ type: 'stop' });
        } catch {
          // The port may already be closed.
        }
        run.node.disconnect();
      }
      run.source?.disconnect();
      run.mute?.disconnect();
      for (const track of run.stream?.getTracks() ?? []) {
        track.onended = null;
        track.stop();
      }
      if (run.ctxOut) run.ctxOut.onstatechange = null;
      void run.ctxIn?.close().catch(() => {});
      void run.ctxOut?.close().catch(() => {});
      let done: Promise<void> = Promise.resolve();
      if (remote && (run.leased || run.ws)) {
        if (run.ws) run.ws.onmessage = run.ws.onerror = run.ws.onclose = null;
        done = disableRemote().then(() => closeSocket(run));
      } else closeSocket(run);
      if (mounted.current) {
        setStatus('idle');
        setPlaying(false);
        setAudioBlocked(false);
        setPartial(null);
        setMicMutedState(false);
        setInputLevel(0);
        setInputState('silent');
        setRecording(false);
      }
      micMutedRef.current = false;
      meterState.current = { level: 0, lastAt: 0 };
      return done;
    },
    [evaluationId],
  );

  const fail = useCallback(
    (run: Run, code: string, config: { remote?: boolean; pause?: boolean } = {}) => {
      if (run.released) return;
      release(run, config.remote ?? false);
      if (mounted.current) setIssue({ code, message: describe(code) });
      onFatal.current?.({ code, pause: config.pause ?? false });
    },
    [release],
  );

  /** Immediate local release (pause, complete, cancel, logout, lost control channel). */
  const stopLocal = useCallback(() => {
    if (current.current) release(current.current, false);
  }, [release]);

  /** User-requested stop: local first, then the server detaches while the evaluation stays active. */
  const stop = useCallback(() => {
    if (current.current) release(current.current, true);
  }, [release]);

  useEffect(() => {
    mounted.current = true;
    const local = () => {
      if (current.current) release(current.current, false);
    };
    // Voluntary logout: media is disabled first so the server does not pause, and the caller can await it.
    const graceful = (event: Event) => {
      if (current.current)
        (event as CustomEvent<{ pending: Promise<void>[] }>).detail?.pending.push(
          release(current.current, true),
        );
    };
    window.addEventListener(VOICE_STOP_EVENT, graceful);
    window.addEventListener('neur-eye-auth-expired', local);
    window.addEventListener('pagehide', local);
    return () => {
      window.removeEventListener(VOICE_STOP_EVENT, graceful);
      window.removeEventListener('neur-eye-auth-expired', local);
      window.removeEventListener('pagehide', local);
      mounted.current = false;
      if (current.current) release(current.current, true);
    };
  }, [release]);

  function openSocket(run: Run, lease: Lease) {
    return new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(publicWebSocketUrl(lease.path));
      ws.binaryType = 'arraybuffer';
      run.ws = ws;
      let opened = false;
      const timer = window.setTimeout(
        () => reject(new VoiceError('READY_TIMEOUT')),
        READY_TIMEOUT_MS,
      );
      const settle = (error?: VoiceError) => {
        window.clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };
      ws.onopen = () => {
        opened = true;
      };
      ws.onerror = () => {};
      ws.onclose = (event) => {
        const code = event.code === 1006 ? 'WS_1006' : opened ? 'WS_CLOSED' : 'MEDIA_UNAVAILABLE';
        if (!run.ready) return settle(new VoiceError(code));
        fail(run, code);
      };
      ws.onmessage = (event) => {
        if (run.released) return;
        if (event.data instanceof ArrayBuffer) {
          if (run.ready) run.playback?.push(new Uint8Array(event.data));
          return;
        }
        let message: unknown;
        try {
          message = JSON.parse(String(event.data));
        } catch {
          return fail(run, 'PROTOCOL');
        }
        if (
          !isRecord(message) ||
          message.version !== 1 ||
          message.evaluationId !== evaluationId ||
          typeof message.seq !== 'number' ||
          message.seq <= run.lastSeq ||
          message.generation !== lease.generation
        )
          return fail(run, 'PROTOCOL');
        run.lastSeq = message.seq;
        if (message.type === 'media.ready') {
          if (message.inputRate !== INPUT_RATE || message.outputRate !== OUTPUT_RATE)
            return settle(new VoiceError('PROTOCOL'));
          run.ready = true;
          return settle();
        }
        if (message.type === 'media.error') {
          const code = String(message.code ?? 'MEDIA_UNAVAILABLE');
          return run.ready ? fail(run, code) : settle(new VoiceError(code));
        }
        if (!run.ready) return;
        const { utteranceId } = message;
        switch (message.type) {
          case 'assistant.delta':
            if (typeof message.turnId === 'string' && typeof message.text === 'string') {
              const { turnId, text } = message;
              // Timing only: identifiers and times, never the text.
              performance.mark('voice.delta', {
                detail: {
                  turnId,
                  deltaSeq: message.deltaSeq,
                  tokenAt: message.tokenAt,
                  emitAt: message.emitAt,
                  nodeAt: message.nodeAt,
                  browserAt: Date.now(),
                },
              });
              setPartial((prev) => ({
                turnId,
                text: prev?.turnId === turnId ? prev.text + text : text,
              }));
            }
            break;
          case 'playback.begin':
            if (typeof utteranceId === 'string') run.playback?.begin(utteranceId);
            break;
          case 'playback.end':
            if (typeof utteranceId === 'string') run.playback?.end(utteranceId);
            break;
          case 'playback.clear':
            run.playback?.clear(typeof utteranceId === 'string' ? utteranceId : undefined);
            break;
        }
      };
    });
  }

  const start = useCallback(async () => {
    // Double clicks and StrictMode re-entries never open a second microphone or socket.
    if (current.current || !supported) return;
    setIssue(null);
    if (unconfirmed.current) {
      // The same disable request retries the release of the previous connection only.
      await disableRemote();
      if (unconfirmed.current) return;
    }
    const run: Run = {
      cancelled: false,
      released: false,
      leased: false,
      ready: false,
      lastSeq: -1,
    };
    current.current = run;
    micMutedRef.current = false;
    setMicMutedState(false);
    setStatus('starting');
    try {
      // Contexts are created inside the click handler so the browser accepts them as user-initiated.
      // When recording, the output context runs at the device rate: the microphone joins it there, and some
      // browsers refuse a microphone in a context at another rate. Playback resamples the 24 kHz voice either way.
      const format = record.current ? recordingFormat() : null;
      run.ctxOut = format
        ? new AudioContext({ latencyHint: 'interactive' })
        : new AudioContext({ sampleRate: OUTPUT_RATE, latencyHint: 'interactive' });
      run.ctxIn = new AudioContext({ latencyHint: 'interactive' });
      void run.ctxOut.resume().catch(() => {});
      void run.ctxIn.resume().catch(() => {});
      const permission = navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: { ideal: 1 },
          echoCancellation: { ideal: true },
          noiseSuppression: { ideal: noiseSuppressionRef.current },
          autoGainControl: { ideal: true },
        },
        video: false,
      });
      let stream: MediaStream;
      try {
        stream = await permission;
      } catch (error) {
        const name = (error as DOMException).name;
        throw new VoiceError(
          name === 'NotAllowedError' || name === 'SecurityError'
            ? 'MIC_DENIED'
            : name === 'NotFoundError' || name === 'OverconstrainedError'
              ? 'MIC_NOT_FOUND'
              : 'MIC_ERROR',
        );
      }
      // Stopped while the permission prompt was open: the late tracks are closed right away.
      if (run.cancelled) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      run.stream = stream;
      for (const track of stream.getTracks())
        track.onended = () => fail(run, 'MIC_REMOVED', { remote: true });
      const ctxIn = run.ctxIn;
      await ctxIn.audioWorklet.addModule(workletUrl);
      if (run.cancelled) return;
      run.source = ctxIn.createMediaStreamSource(stream);
      run.node = new AudioWorkletNode(ctxIn, 'pcm-capture', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
      });
      // The microphone is never audible: the capture node only reaches the destination at zero gain.
      run.mute = ctxIn.createGain();
      run.mute.gain.value = 0;
      run.source.connect(run.node);
      run.node.connect(run.mute);
      run.mute.connect(ctxIn.destination);
      run.node.port.onmessage = (event: MessageEvent<Uint8Array>) => {
        const ws = run.ws;
        if (!run.ready || run.cancelled || !ws || ws.readyState !== WebSocket.OPEN) return;
        if (!(event.data instanceof Uint8Array) || event.data.byteLength !== FRAME_BYTES) return;
        if (ws.bufferedAmount > MAX_BUFFERED_BYTES)
          return fail(run, 'BACKPRESSURE', { pause: true });
        if (!run.aligned) {
          run.aligned = true;
          const recorder = run.recorder;
          if (recorder && recorder.startedAt > 0) {
            // This frame holds the 20 ms just captured: its first sample is the start of the audio the server
            // times the voice segments on. Its recording time lets them be placed on the recording.
            const pcmOffsetMs = Math.round(performance.now() - recorder.startedAt - FRAME_MS);
            ws.send(JSON.stringify({ version: 1, type: 'recording.align', recordingId: recorder.id, pcmOffsetMs }));
          }
        }
        if (micMutedRef.current) {
          // Keep sending pure silence frames so VAD closes cleanly and TTS playback stays live without pausing.
          ws.send(SILENT_FRAME);
          return;
        }
        ws.send(event.data);
        const nowMs = performance.now();
        const rms = measurePcmRms(event.data);
        const scaled = Math.min(1, Math.sqrt(rms) * 2.4);
        const prev = meterState.current.level;
        const smoothed = scaled > prev ? scaled : prev * 0.72 + scaled * 0.28;
        meterState.current.level = smoothed;
        if (nowMs - meterState.current.lastAt >= METER_INTERVAL_MS) {
          meterState.current.lastAt = nowMs;
          if (mounted.current) {
            setInputLevel(smoothed);
            setInputState(rms >= 0.025 ? 'speech' : rms >= 0.004 ? 'ambient' : 'silent');
          }
        }
      };

      let lease: Lease;
      try {
        run.leased = true;
        lease = await api<Lease>(`/evaluations/${evaluationId}/media`, 'POST', {
          action: 'enable',
        });
      } catch (error) {
        run.leased = false;
        throw new VoiceError(
          error instanceof ApiError && error.status === 409 ? 'MEDIA_BUSY' : 'MEDIA_UNAVAILABLE',
        );
      }
      if (run.cancelled) {
        void disableRemote();
        return;
      }
      if (
        lease.version !== 'pcm-v1' ||
        lease.inputRate !== INPUT_RATE ||
        lease.outputRate !== OUTPUT_RATE ||
        lease.frameBytes !== FRAME_BYTES ||
        typeof lease.path !== 'string'
      )
        throw new VoiceError('PROTOCOL');
      const out = run.ctxOut;
      // Autoplay policy: monitor output context state before the socket opens so early greetings are covered.
      out.onstatechange = () => {
        if (!run.cancelled && mounted.current) setAudioBlocked(out.state === 'suspended');
      };
      if (out.state === 'suspended') {
        await Promise.race([
          out.resume().catch(() => {}),
          new Promise<void>((resolve) => window.setTimeout(resolve, 300)),
        ]);
      }
      if (run.cancelled) return;
      if (out.state === 'suspended') setAudioBlocked(true);
      if (format) {
        run.speaker = out.createGain();
        run.speaker.connect(out.destination);
      }
      run.playback = new PlaybackQueue(
        out,
        OUTPUT_RATE,
        {
          drained(utteranceId) {
            const ws = run.ws;
            if (run.cancelled || !ws || ws.readyState !== WebSocket.OPEN) return;
            ws.send(
              JSON.stringify({
                version: 1,
                type: 'playback.drained',
                generation: lease.generation,
                utteranceId,
              }),
            );
          },
          activity: (value) => {
            if (!run.cancelled && mounted.current) setPlaying(value);
          },
        },
        () => {
          const decoder = new Pcm16Decoder();
          return (bytes) => decoder.push(bytes);
        },
        run.speaker,
      );
      await openSocket(run, lease);
      if (run.cancelled) return;
      if (mounted.current) setAudioBlocked(out.state === 'suspended');
      run.node.port.postMessage({ type: 'start' });
      if (format && run.speaker) {
        try {
          // Left: the microphone as captured (silent while muted). Right: the assistant as it was played.
          run.merger = out.createChannelMerger(2);
          run.recordSource = out.createMediaStreamSource(stream);
          run.recordSource.connect(run.merger, 0, 0);
          run.speaker.connect(run.merger, 0, 1);
          const sink = out.createMediaStreamDestination();
          run.merger.connect(sink);
          run.recorder = new SessionRecorder(evaluationId, sink.stream, format, (message) => {
            if (mounted.current) {
              setRecordingIssue(message);
              setRecording(false);
            }
          });
          run.recorder.start();
          setRecording(true);
          setRecordingIssue(null);
        } catch {
          // The session goes on without a recording; the clinician is told.
          setRecordingIssue('Este navegador no ha podido iniciar la grabación del audio. La sesión continúa sin grabarse.');
        }
      } else if (record.current) {
        setRecordingIssue('Este navegador no permite grabar el audio. La sesión continúa sin grabarse.');
      }
      setStatus('live');
    } catch (error) {
      if (run.cancelled) return;
      fail(run, error instanceof VoiceError ? error.code : 'MEDIA_UNAVAILABLE', { remote: true });
    }
  }, [evaluationId, fail, supported]);

  const resumeAudio = useCallback(() => {
    const out = current.current?.ctxOut;
    const input = current.current?.ctxIn;
    if (input?.state === 'suspended') void input.resume().catch(() => {});
    if (out)
      void out.resume().then(
        () => {
          if (mounted.current) setAudioBlocked(out.state === 'suspended');
        },
        () => {},
      );
  }, []);
  const setNoiseSuppression = useCallback((enabled: boolean) => {
    noiseSuppressionRef.current = enabled;
    setNoiseSuppressionState(enabled);
    try {
      window.localStorage.setItem(NOISE_SUPPRESSION_KEY, String(enabled));
    } catch {
      // Ignore storage errors in private contexts.
    }
    const tracks = current.current?.stream?.getAudioTracks() ?? [];
    for (const track of tracks) {
      void track.applyConstraints({ noiseSuppression: { ideal: enabled } }).catch(() => {});
    }
  }, []);
  const setMicMuted = useCallback((muted: boolean) => {
    micMutedRef.current = muted;
    setMicMutedState(muted);
    const tracks = current.current?.stream?.getAudioTracks() ?? [];
    for (const track of tracks) {
      track.enabled = !muted;
    }
    if (muted) {
      meterState.current = { level: 0, lastAt: 0 };
      if (mounted.current) {
        setInputLevel(0);
        setInputState('silent');
      }
    }
  }, []);
  const toggleMicMute = useCallback(() => {
    setMicMuted(!micMutedRef.current);
  }, [setMicMuted]);
  const dismissIssue = useCallback(() => setIssue(null), []);

  return {
    supported,
    status,
    issue,
    playing,
    audioBlocked,
    partial,
    micMuted,
    setMicMuted,
    toggleMicMute,
    inputLevel,
    inputState,
    recording,
    recordingIssue,
    noiseSuppression,
    setNoiseSuppression,
    start,
    stop,
    stopLocal,
    resumeAudio,
    dismissIssue,
  };
}
