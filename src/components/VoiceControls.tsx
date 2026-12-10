import { Mic, MicOff, Volume2, VolumeX, CircleAlert } from 'lucide-react';
import { Button } from '../components';
import type { VoiceInputState, VoiceIssue, VoiceStatus } from '../hooks/useConversationAudio';

const INPUT_STATE_LABEL: Record<VoiceInputState, string> = {
  silent: 'Sin señal',
  ambient: 'Ruido ambiente',
  speech: 'Voz detectada',
};

const TTS_PACE_PRESETS = [
  { id: 'normal', label: 'Normal', delta: 0.0 },
  { id: 'calm', label: 'Pausada', delta: 0.5 },
  { id: 'slow', label: 'Muy pausada', delta: 1.0 },
] as const;

function activePaceId(delta: number): (typeof TTS_PACE_PRESETS)[number]['id'] {
  if (delta < 0.15) return 'normal';
  if (delta < 0.55) return 'calm';
  return 'slow';
}

export function VoiceControls({
  status,
  issue,
  playing,
  audioBlocked,
  supported,
  disabled,
  disabledReason,
  micMuted,
  onToggleMicMute,
  inputLevel,
  inputState,
  noiseSuppression,
  onNoiseSuppressionChange,
  ttsDurationDelta,
  ttsPaceBusy,
  onTtsDurationDeltaChange,
  onStart,
  onStop,
  onResumeAudio,
  recording = false,
  recordingIssue = null,
}: {
  status: VoiceStatus;
  issue: VoiceIssue | null;
  playing: boolean;
  audioBlocked: boolean;
  supported: boolean;
  disabled: boolean;
  disabledReason: string;
  micMuted: boolean;
  onToggleMicMute: () => void;
  inputLevel: number;
  inputState: VoiceInputState;
  noiseSuppression: boolean;
  onNoiseSuppressionChange: (enabled: boolean) => void;
  ttsDurationDelta: number;
  ttsPaceBusy?: boolean;
  onTtsDurationDeltaChange: (delta: number) => void;
  onStart: () => void;
  onStop: () => void;
  onResumeAudio: () => void;
  /** The audio of this activation is being recorded (consent given when the evaluation started). */
  recording?: boolean;
  recordingIssue?: string | null;
}) {
  const live = status === 'live';
  const starting = status === 'starting';
  const paceId = activePaceId(ttsDurationDelta);
  const levelPct = micMuted ? 0 : Math.round(Math.max(0, Math.min(1, inputLevel)) * 100);
  const summary = !supported
    ? 'Voz no disponible en este navegador · usa la entrada escrita'
    : starting
      ? 'Activando voz · responde a la solicitud del navegador si aparece'
      : live
        ? micMuted
          ? 'Micrófono silenciado · voz del asistente activa'
          : 'Micrófono activo'
        : 'Voz preparada · micrófono apagado';
  return (
    <div className={`voice-controls ${live ? 'is-live' : ''} ${live && micMuted ? 'is-muted' : ''}`}>
      <div className="voice-status" role="status" aria-live="polite">
        <span className="voice-indicator" aria-hidden="true">
          {live && !micMuted ? <Mic size={18} /> : <MicOff size={18} />}
        </span>
        <div>
          <strong data-testid="voice-status">{summary}</strong>
          {live ? (
            <small data-testid="voice-playback">
              {recording ? (
                <span className="voice-recording" data-testid="voice-recording">
                  <span aria-hidden="true" />
                  Grabando audio ·{' '}
                </span>
              ) : null}
              {playing
                ? 'Reproduciendo respuesta'
                : micMuted
                  ? 'Solo entrada por texto · TTS activo'
                  : 'Sin reproducción en curso'}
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
        {live ? (
          <Button
            variant={micMuted ? 'primary' : 'secondary'}
            onClick={onToggleMicMute}
            aria-pressed={micMuted}
            data-testid="voice-mute-toggle"
          >
            {micMuted ? <Mic size={18} /> : <MicOff size={18} />}
            {micMuted ? 'Activar micro' : 'Silenciar micro'}
          </Button>
        ) : null}
        {live || starting ? (
          <Button variant="secondary" onClick={onStop}>
            <VolumeX size={18} />
            {live ? 'Detener voz' : 'Cancelar activación'}
          </Button>
        ) : (
          <Button onClick={onStart} disabled={!supported || disabled}>
            <Volume2 size={18} />
            Activar voz
          </Button>
        )}
      </div>
      {live ? (
        <div className="voice-meter" data-state={micMuted ? 'muted' : inputState}>
          <span className="voice-meter-label">Entrada de micrófono</span>
          <div
            className="voice-meter-track"
            role="meter"
            aria-label="Nivel de entrada del micrófono"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={levelPct}
          >
            <div className="voice-meter-fill" style={{ width: `${levelPct}%` }} />
          </div>
          <span className="voice-meter-badge" data-testid="voice-input-state">
            {micMuted ? 'Silenciado' : INPUT_STATE_LABEL[inputState]}
          </span>
        </div>
      ) : null}
      <div className="voice-pace" role="group" aria-label="Velocidad de la voz del asistente">
        <span className="voice-pace-label">Ritmo de voz</span>
        <div className="voice-pace-pills">
          {TTS_PACE_PRESETS.map((preset) => {
            const active = paceId === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                className={`voice-pace-pill ${active ? 'is-active' : ''}`}
                aria-pressed={active}
                disabled={ttsPaceBusy}
                data-testid={`voice-pace-${preset.id}`}
                onClick={() => onTtsDurationDeltaChange(preset.delta)}
              >
                {preset.label}
              </button>
            );
          })}
        </div>
      </div>
      {supported ? (
        <label className="voice-noise-toggle">
          <input
            type="checkbox"
            checked={noiseSuppression}
            onChange={(e) => onNoiseSuppressionChange(e.target.checked)}
          />
          <span>
            Supresión de ruido del navegador{' '}
            <small>(desactívala con voz suave o disartria en sala tranquila)</small>
          </span>
        </label>
      ) : null}
      {audioBlocked ? (
        <p className="voice-note" role="alert">
          <CircleAlert size={16} />
          El navegador ha suspendido la reproducción de audio. Pulsa «Reactivar audio» para escuchar
          al asistente.
        </p>
      ) : null}
      {recordingIssue ? (
        <p className="voice-note voice-error" role="alert">
          <CircleAlert size={16} />
          <span>{recordingIssue}</span>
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
