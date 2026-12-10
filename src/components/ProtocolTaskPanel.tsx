import { useEffect, useState } from 'react';
import { api } from '../api';
import { Button } from '../components';
import type { ProtocolPublicState } from '../../shared/protocol';
import { DIFFICULTY_MARKER_LABEL, type DifficultyMarker } from '../../shared/speech';

const STATUS: Record<string, string> = {
  ready: 'Preparado',
  presenting: 'Presentando instrucción',
  waiting_answer: 'Esperando respuesta',
  waiting_observation: 'Esperando observación',
  waiting_motor_and_dialogue: 'Acción y preguntas en curso',
  transitioning: 'Cambiando de tarea',
  paused: 'En pausa',
  needs_therapist: 'Requiere intervención del terapeuta',
  finished: 'Protocolo finalizado',
  error: 'Error',
};

export function ProtocolTaskPanel({
  evaluationId,
  revision,
  active,
  paused = false,
  onError,
}: {
  evaluationId: string;
  revision: number;
  active: boolean;
  /** The adaptation can be edited while paused; physical navigation cannot. */
  paused?: boolean;
  onError: (message: string) => void;
}) {
  const [state, setState] = useState<ProtocolPublicState | null>(null);
  const [busy, setBusy] = useState(false);
  const [picked, setPicked] = useState<{ visitId: string; code: string } | null>(null);
  useEffect(() => {
    let live = true;
    api<ProtocolPublicState | null>(`/evaluations/${evaluationId}/protocol`)
      .then((s) => live && setState(s))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [evaluationId, revision]);
  if (!state) return null;
  if (!state.current)
    return (
      <section className="protocol-panel" aria-label="Protocolo guiado">
        <p className="protocol-status">
          Recorrido guardado ({STATUS[state.execution.status] ?? state.execution.status}). La definición de
          la versión {state.execution.definitionVersion} ya no está disponible para mostrarlo.
        </p>
      </section>
    );
  const { execution, current } = state;
  const post = (action: string, ex: ProtocolPublicState['execution'], code?: string) =>
    api<ProtocolPublicState>(`/evaluations/${evaluationId}/protocol/control`, 'POST', {
      action,
      requestId: crypto.randomUUID(),
      expectedRevision: ex.revision,
      expectedTaskEpoch: ex.taskEpoch,
      expectedVisitId: ex.visitId,
      ...(code ? { code } : {}),
    });
  async function act(action: string, code?: string) {
    setBusy(true);
    onError('');
    try {
      setState(await post(action, execution, code));
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  /** Nothing advances on its own: a marked outcome is recorded when «Siguiente tarea» is pressed, and that same press moves on. */
  async function next() {
    const mine = picked?.visitId === execution.visitId ? picked.code : null;
    // One request: the server records the selected outcome and advances atomically, idempotently and against the same revision.
    return act('next', mine ?? undefined);
  }
  async function setInteraction(change: { communicationSupportEnabled: boolean } | { speechToleranceEnabled: boolean }) {
    setBusy(true);
    onError('');
    try {
      setState(
        await api<ProtocolPublicState>(`/evaluations/${evaluationId}/interaction-settings`, 'PATCH', {
          requestId: crypto.randomUUID(),
          expectedRevision: revision,
          ...change,
        }),
      );
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const support = execution.interaction?.communicationSupport === true;
  const tolerance = execution.interaction?.speechTolerance;
  const heard = (tolerance?.reasons ?? [])
    .map((r) => DIFFICULTY_MARKER_LABEL[r as DifficultyMarker])
    .filter(Boolean)
    .join(', ');
  const off = busy || !active || state.readOnly === true;
  const motor = current.type === 'motor';
  return (
    <section className="protocol-panel" aria-label="Protocolo guiado">
      <p className="protocol-phase">
        Fase {current.phase} · {current.title}
      </p>
      <p className="protocol-status" role="status" aria-live="polite">
        {STATUS[execution.status] ?? execution.status} · {current.strictMode ? 'Modo estricto' : 'Modo conversacional'}
      </p>
      <blockquote className="protocol-instruction">{current.instruction}</blockquote>
      {current.dual ? (
        <p className="protocol-dual">
          Doble tarea: acción física y pregunta {current.dual.index || '–'} de {current.dual.total}
          {current.dual.questionTitle ? ` (${current.dual.questionTitle})` : ''}
        </p>
      ) : null}
      {execution.attention === 'recovery_exhausted' ? (
        <p role="alert" className="protocol-alert" data-kind="clinical">
          El asistente no ha conseguido retomar la espera tras varios intentos. Atienda a la persona y use «Repetir» o «Siguiente».
        </p>
      ) : null}
      {execution.attention === 'presentation_failed' ? (
        <p role="alert" className="protocol-alert" data-kind="clinical">
          La persona no ha podido oír la instrucción (fallo de audio) tras reintentarla. El texto está en el chat. Use «Repetir» o «Siguiente».
        </p>
      ) : null}
      {execution.attention === 'presentation_interrupted' ? (
        <p className="protocol-status" role="status">
          La última locución se interrumpió; el asistente retomará la espera cuando la persona ceda la palabra.
        </p>
      ) : null}
      {execution.attention === 'speech_not_understood' ? (
        <p role="alert" className="protocol-alert" data-kind="clinical">
          No se ha entendido la respuesta ni tras preguntarla otra vez. El asistente no insistirá: use «Repetir instrucción» si
          cree que puede ayudar, o «Siguiente tarea» (la pregunta queda sin respuesta registrada).
        </p>
      ) : null}
      {tolerance?.active && tolerance.source === 'detected' ? (
        <p className="protocol-status" role="status" data-testid="speech-tolerance-detected">
          Se han notado dificultades al hablar{heard ? ` (${heard})` : ''}. El asistente acepta respuestas aproximadas, espera más y
          no insiste más de una vez.{support ? '' : ' Si la persona no puede responder de palabra, active «Problemas de comunicación».'}
        </p>
      ) : null}
      {execution.attention === 'waiting_response' || execution.attention === 'prolonged_wait' ? (
        <p className="protocol-status" role="status">
          {execution.attention === 'prolonged_wait' ? 'Espera prolongada' : 'Esperando respuesta'}
        </p>
      ) : null}
      {current.outcomes.length ? (
        <fieldset className="protocol-wizard" disabled={off}>
          <legend>Evaluación manual de actividad física (Hombre de paja)</legend>
          <div className="protocol-wizard-options">
            {current.outcomes.map((o) => {
              const selected = picked?.visitId === execution.visitId && picked.code === o.code;
              return (
                <label
                  key={o.code}
                  className={`protocol-wizard-option ${selected ? 'is-selected' : ''} kind-${o.result ?? 'observation'}`}
                >
                  <input
                    type="radio"
                    name={`wizard-outcome-${execution.visitId}`}
                    checked={selected}
                    onChange={() => setPicked({ visitId: execution.visitId, code: o.code })}
                  />
                  <span>{o.label}</span>
                </label>
              );
            })}
          </div>
          {picked?.visitId === execution.visitId &&
          current.outcomes.find((o) => o.code === picked.code)?.advances === false ? (
            <Button
              variant="secondary"
              className="protocol-wizard-observe"
              disabled={off}
              onClick={() => {
                const code = picked.code;
                setPicked(null);
                void act('simulate-outcome', code);
              }}
            >
              Solo registrar observación (sin avanzar)
            </Button>
          ) : null}
        </fieldset>
      ) : null}
      <div className="protocol-buttons">
        <Button variant="secondary" disabled={off || !state.canPrevious} onClick={() => void act('previous')}>
          Tarea anterior
        </Button>
        <Button variant="secondary" disabled={off || !state.canRepeat} onClick={() => void act('repeat')}>
          Repetir instrucción
        </Button>
        <Button disabled={off || !state.canNext} onClick={() => void next()}>
          {picked?.visitId === execution.visitId && picked.code ? 'Registrar y avanzar' : 'Siguiente tarea'}
        </Button>
      </div>
      <p className="protocol-help">
        {motor
          ? 'Marca cómo ha realizado la actividad física y pulsa «Registrar y avanzar» (también se publica por MQTT).'
          : '«Siguiente tarea» omite esta pregunta sin registrar respuesta.'}{' '}
        Volver atrás no restaura el entorno físico.
      </p>
      {current.milestone ? (
        <Button variant="secondary" disabled={off} onClick={() => void act('simulate-milestone', current.milestone!.code)}>
          Simular {current.milestone.label}
        </Button>
      ) : null}
      <label className="protocol-support">
        <input
          type="checkbox"
          checked={support}
          disabled={busy || !(active || paused) || state.readOnly === true}
          onChange={(e) => void setInteraction({ communicationSupportEnabled: e.target.checked })}
        />{' '}
        Problemas de comunicación
      </label>
      <p className="protocol-help">
        Si se activa, la guía omite preguntas verbales no esenciales y da las instrucciones físicas sin pedir
        confirmación oral. Se aplica a las siguientes intervenciones de la guía y no abre el micrófono.
      </p>
      <label className="protocol-support">
        <input
          type="checkbox"
          checked={tolerance?.active === true}
          disabled={busy || !(active || paused) || state.readOnly === true}
          onChange={(e) => void setInteraction({ speechToleranceEnabled: e.target.checked })}
        />{' '}
        Escucha adaptada al habla
        {tolerance?.active ? (tolerance.source === 'profile' ? ' (por la ficha del paciente)' : tolerance.source === 'detected' ? ' (detectada)' : '') : ''}
      </label>
      <p className="protocol-help">
        Para quien habla con dificultad: acepta respuestas aproximadas o mal pronunciadas, espera más antes de dar la
        respuesta por terminada y, si no la entiende, la pide una sola vez más. No cambia la puntuación ni omite preguntas.
        Se activa sola si la voz lo indica.
      </p>
      <p className="protocol-vision">
        {execution.visionMode === 'mqtt'
          ? 'Visión: subsistema MQTT activo (controles manuales disponibles como supervisión)'
          : 'Visión: simulación manual'}
      </p>
    </section>
  );
}
