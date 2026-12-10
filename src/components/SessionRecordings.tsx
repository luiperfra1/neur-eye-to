import { useEffect, useState } from 'react';
import { Mic } from 'lucide-react';
import type { Evaluation, RecordingPart } from '../../shared/domain';
import { api, formatDate, publicUrl } from '../api';

const length = (ms: number | null) => {
  if (ms === null) return 'duración desconocida';
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s`;
};
const size = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1).replace('.', ',')} MB`);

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
          <p className="muted">Paciente en el canal izquierdo y asistente en el derecho. Cada vez que se activó la voz hay una parte.</p>
          {parts.map((p) => (
            <div className="recording-part" key={p.id}>
              <strong>
                Parte {p.part} · {formatDate(p.startedAt)}
              </strong>
              <small>
                {length(p.durationMs)} · {size(p.bytes)}
                {p.finished ? '' : ' · incompleta: la grabación no se cerró con normalidad'}
              </small>
              <audio controls preload="metadata" src={publicUrl(`api/evaluations/${evaluation.id}/recordings/${p.id}/audio`)}>
                Este navegador no puede reproducir la grabación.
              </audio>
            </div>
          ))}
        </>
      )}
    </section>
  );
}
