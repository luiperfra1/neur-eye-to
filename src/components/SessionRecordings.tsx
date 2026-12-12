import { useEffect, useRef, useState } from 'react';
import { Download, Mic } from 'lucide-react';
import type { Evaluation, RecordingPart } from '../../shared/domain';
import { patientSpans, type RecordingTrack } from '../../shared/voice';
import { api, formatDate, publicUrl } from '../api';

const length = (ms: number | null) => {
  if (ms === null) return 'duración desconocida';
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s`;
};
const size = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1).replace('.', ',')} MB`);

type View = 'todo' | RecordingTrack;
const VIEWS: Array<{ id: View; label: string }> = [
  { id: 'todo', label: 'Todo' },
  { id: 'paciente', label: 'Paciente' },
  { id: 'asistente', label: 'Asistente' },
  { id: 'resto', label: 'Resto' },
];
const LABEL_TEXT = { patient: 'paciente', other: 'otra voz', uncertain: 'dudoso', unknown: 'sin juzgar' } as const;

/** The audio of a voice session: one player per activation of the voice. */
export function SessionRecordings({ evaluation }: { evaluation: Evaluation }) {
  const [parts, setParts] = useState<RecordingPart[] | null>(null);
  const [error, setError] = useState('');
  const voice = evaluation.conversationMode === 'pipecat';
  useEffect(() => {
    if (!voice || !evaluation.recordAudio) return;
    let alive = true;
    api<RecordingPart[]>(`/evaluations/${evaluation.id}/recordings`)
      .then((list) => alive && setParts(list))
      .catch((e: Error) => alive && setError(e.message));
    return () => {
      alive = false;
    };
    // A part closes when the voice stops: the list is read again when the evaluation changes state.
  }, [voice, evaluation.id, evaluation.recordAudio, evaluation.status]);
  if (!voice) return null;
  return (
    <section className="session-recordings" aria-labelledby="session-recordings-title">
      <h3 id="session-recordings-title">
        <Mic size={17} aria-hidden="true" /> Grabación de la sesión
      </h3>
      {evaluation.recordAudio === undefined ? (
        <p className="muted">Esta evaluación es anterior a la grabación de audio.</p>
      ) : !evaluation.recordAudio ? (
        <p className="muted">No se grabó el audio: la grabación no se autorizó al iniciar la evaluación.</p>
      ) : error ? (
        <p className="error-box" role="alert">{error}</p>
      ) : parts === null ? (
        <p className="muted">Cargando la grabación…</p>
      ) : !parts.length ? (
        <p className="muted">No hay audio grabado: la voz no llegó a activarse en esta evaluación.</p>
      ) : (
        <>
          <p className="muted">
            Micrófono en el canal izquierdo y asistente en el derecho. Cada vez que se activó la voz hay una parte. Cuando el
            servicio de voz aprendió la voz del paciente, se puede escuchar o descargar por separado su voz, la del asistente
            y el resto de la sala (otras voces y ruidos).
          </p>
          {parts.map((p) => (
            <RecordingPlayer key={p.id} evaluationId={evaluation.id} part={p} />
          ))}
        </>
      )}
    </section>
  );
}

/**
 * One part with its three tracks. The player plays the stereo file and, for a track, routes it through Web Audio:
 * the assistant is the right channel; the patient's voice is the microphone (left) opened only inside the
 * patient's spans of the timeline, and the rest is the microphone everywhere else.
 */
function RecordingPlayer({ evaluationId, part }: { evaluationId: string; part: RecordingPart }) {
  const audio = useRef<HTMLAudioElement>(null);
  const graph = useRef<{ ctx: AudioContext; mic: GainNode; assistant: GainNode; merger: ChannelMergerNode } | null>(null);
  const [view, setView] = useState<View>('todo');
  const [unsupported, setUnsupported] = useState(false);
  const timeline = part.timeline ?? null;
  const spans = timeline ? patientSpans(timeline) : [];
  const spansRef = useRef(spans);
  spansRef.current = spans;
  const base = `api/evaluations/${evaluationId}/recordings/${part.id}`;

  useEffect(() => () => void graph.current?.ctx.close().catch(() => {}), []);

  // Builds the routing once, on the user's first choice of a track (a user gesture lets the context start).
  function ensureGraph() {
    if (graph.current || !audio.current) return graph.current;
    try {
      const ctx = new AudioContext();
      const source = ctx.createMediaElementSource(audio.current);
      const splitter = ctx.createChannelSplitter(2);
      const mic = ctx.createGain();
      const assistant = ctx.createGain();
      const merger = ctx.createChannelMerger(2);
      source.connect(splitter);
      splitter.connect(mic, 0);
      splitter.connect(assistant, 1);
      merger.connect(ctx.destination);
      graph.current = { ctx, mic, assistant, merger };
    } catch {
      setUnsupported(true);
    }
    return graph.current;
  }

  function route(next: View) {
    const g = ensureGraph();
    if (!g) return;
    void g.ctx.resume().catch(() => {});
    g.mic.disconnect();
    g.assistant.disconnect();
    if (next === 'todo') {
      g.mic.connect(g.merger, 0, 0);
      g.assistant.connect(g.merger, 0, 1);
      g.mic.gain.value = 1;
    } else if (next === 'asistente') {
      g.assistant.connect(g.merger, 0, 0);
      g.assistant.connect(g.merger, 0, 1);
    } else {
      g.mic.connect(g.merger, 0, 0);
      g.mic.connect(g.merger, 0, 1);
    }
  }

  function choose(next: View) {
    setView(next);
    if (next !== 'todo' || graph.current) route(next);
  }

  // While a voice track plays, the microphone opens and closes with the patient's spans.
  useEffect(() => {
    if (view !== 'paciente' && view !== 'resto') return;
    let frame = 0;
    const tick = () => {
      const g = graph.current;
      const el = audio.current;
      if (g && el) {
        const t = el.currentTime * 1000;
        const inside = spansRef.current.some((s) => t >= s.startMs && t < s.endMs);
        const target = (view === 'paciente') === inside ? 1 : 0;
        g.mic.gain.setTargetAtTime(target, g.ctx.currentTime, 0.005);
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [view]);

  const total = Math.max(part.durationMs ?? 0, ...(timeline ?? []).map((s) => s.endMs), 1);
  const others = (timeline ?? []).filter((s) => s.label === 'other' || s.mixed).length;
  return (
    <div className="recording-part" data-testid="recording-part">
      <strong>
        Parte {part.part} · {formatDate(part.startedAt)}
      </strong>
      <small>
        {length(part.durationMs)} · {size(part.bytes)}
        {part.finished ? '' : ' · incompleta: la grabación no se cerró con normalidad'}
      </small>
      <audio ref={audio} controls preload="metadata" src={publicUrl(`${base}/audio`)} onPlay={() => void graph.current?.ctx.resume().catch(() => {})}>
        Este navegador no puede reproducir la grabación.
      </audio>
      <div className="recording-tracks" role="group" aria-label="Pista que se escucha">
        {VIEWS.map((v) => {
          const needsTimeline = v.id === 'paciente' || v.id === 'resto';
          return (
            <button
              key={v.id}
              type="button"
              className={`voice-pace-pill ${view === v.id ? 'is-active' : ''}`}
              aria-pressed={view === v.id}
              disabled={unsupported || (needsTimeline && !timeline)}
              data-testid={`recording-view-${v.id}`}
              onClick={() => choose(v.id)}
            >
              {v.label}
            </button>
          );
        })}
      </div>
      {timeline ? (
        <>
          <div className="voice-timeline" data-testid="voice-timeline" role="img" aria-label={`Línea de voces: ${timeline.length} segmentos de habla, ${others} con otra voz`}>
            {timeline.flatMap((s, i) =>
              (s.spans.length ? s.spans : [{ startMs: s.startMs, endMs: s.endMs, label: s.label }]).map((p, j) => (
                <span
                  key={`${i}-${j}`}
                  data-label={p.label}
                  className={s.mixed ? 'is-mixed' : undefined}
                  style={{ left: `${(p.startMs / total) * 100}%`, width: `${Math.max(0.2, ((p.endMs - p.startMs) / total) * 100)}%` }}
                  title={`${LABEL_TEXT[p.label]}${s.score === null ? '' : ` · similitud ${s.score.toFixed(2)}`}${s.mixed ? ' · varias voces en el segmento' : ''}`}
                />
              )),
            )}
          </div>
          <small className="voice-timeline-legend">
            <span data-label="patient" /> paciente <span data-label="uncertain" /> dudoso (va con el paciente) <span data-label="other" /> otra
            voz{others ? ` · ${others} ${others === 1 ? 'segmento' : 'segmentos'} con otra voz` : ''}
          </small>
        </>
      ) : (
        <small>
          Sin separación de voces en esta parte (el servicio de voz no la tenía activa, o no llegó a aprender la voz del paciente):
          se puede descargar la pista del asistente.
        </small>
      )}
      {unsupported ? <small>Este navegador no permite escuchar las pistas por separado; se pueden descargar.</small> : null}
      <div className="recording-downloads">
        <span>Descargar (WAV):</span>
        {(['paciente', 'asistente', 'resto'] as const).map((track) =>
          track === 'asistente' || timeline ? (
            <a key={track} className="text-link" href={publicUrl(`${base}/tracks/${track}`)} download data-testid={`recording-download-${track}`}>
              <Download size={14} aria-hidden="true" /> {track}
            </a>
          ) : null,
        )}
      </div>
    </div>
  );
}
