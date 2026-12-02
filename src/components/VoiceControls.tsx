import { Mic, MicOff, Volume2, VolumeX, CircleAlert } from 'lucide-react';
import { Button } from '../components';
import type { VoiceIssue, VoiceStatus } from '../hooks/useConversationAudio';

export function VoiceControls({
  status,
  issue,
  playing,
  audioBlocked,
  supported,
  disabled,
  disabledReason,
  onStart,
  onStop,
  onResumeAudio,
}: {
  status: VoiceStatus;
  issue: VoiceIssue | null;
  playing: boolean;
  audioBlocked: boolean;
  supported: boolean;
  disabled: boolean;
  disabledReason: string;
  onStart: () => void;
  onStop: () => void;
  onResumeAudio: () => void;
}) {
  const live = status === 'live';
  const starting = status === 'starting';
  const summary = !supported
    ? 'Voz no disponible en este navegador · usa la entrada escrita'
    : starting
      ? 'Activando voz · responde a la solicitud del navegador si aparece'
      : live
        ? 'Micrófono activo'
        : 'Voz preparada · micrófono apagado';
  return (
    <div className={`voice-controls ${live ? 'is-live' : ''}`}>
      <div className="voice-status" role="status" aria-live="polite">
        <span className="voice-indicator" aria-hidden="true">
          {live ? <Mic size={18} /> : <MicOff size={18} />}
        </span>
        <div>
          <strong data-testid="voice-status">{summary}</strong>
          {live ? (
            <small data-testid="voice-playback">
              {playing ? 'Reproduciendo respuesta' : 'Sin reproducción en curso'}
            </small>
          ) : (
            <small>
              {disabled && disabledReason
                ? disabledReason
                : 'El micrófono solo se enciende cuando pulsas «Activar voz».'}
            </small>
          )}
        </div>
      </div>
      <div className="voice-actions">
        {audioBlocked ? (
          <Button variant="secondary" onClick={onResumeAudio}>
            <VolumeX size={18} />
            Reactivar audio
          </Button>
        ) : null}
        {live || starting ? (
          <Button variant="secondary" onClick={onStop}>
            <MicOff size={18} />
            {live ? 'Detener voz' : 'Cancelar activación'}
          </Button>
        ) : (
          <Button onClick={onStart} disabled={!supported || disabled}>
            <Volume2 size={18} />
            Activar voz
          </Button>
        )}
      </div>
      {audioBlocked ? (
        <p className="voice-note" role="alert">
          <CircleAlert size={16} />
          El navegador ha suspendido la reproducción de audio. Pulsa «Reactivar audio» para escuchar
          al asistente.
        </p>
      ) : null}
      {issue ? (
        <p className="voice-note voice-error" role="alert">
          <CircleAlert size={16} />
          <span>{issue.message} Puedes seguir con la entrada escrita.</span>
        </p>
      ) : null}
    </div>
  );
}
