import type { ProtocolResult, TaskResultStatus } from '../../shared/protocol';

const STATUS: Record<TaskResultStatus, string> = {
  completed: 'Completada',
  answered: 'Respondida',
  presented: 'Presentada, sin respuesta',
  omitted_communication: 'No evaluable · Adaptación de comunicación',
  skipped_manual: 'Omitida por la terapeuta',
  skipped_branch: 'Omitida por el recorrido',
  withdrawn: 'Retirada del paciente',
  not_reached: 'No alcanzada',
};
const OUTCOME = { completed: 'Recorrido completo', partial: 'Recorrido parcial', cancelled: 'Cancelada', interrupted: 'Interrumpida' };

/** Structured summary of the guided walkthrough. It is not an instrument score: no scoring rule is configured. */
export function ProtocolResultView({ result }: { result: ProtocolResult }) {
  const phases = [...new Set(result.tasks.map((t) => t.phase))].sort();
  return (
    <div className="protocol-result">
      <p>
        <strong>{OUTCOME[result.outcome]}</strong>
        {result.reconstructed ? ' · Resumen reconstruido' : ''}
      </p>
      <p>
        {result.protocol.title} · v{result.protocol.definitionVersion} · Interacción{' '}
        {result.protocol.interactionProfileVersion}
      </p>
      <p>
        Puntuación no configurada. Los identificadores de variable (1–16) no son puntuaciones.
      </p>
      {result.communicationSupport.enabled || result.communicationSupport.changes.length ? (
        <p>Adaptación de comunicación utilizada durante la prueba.</p>
      ) : null}
      {phases.map((phase) => (
        <details key={phase} open>
          <summary>Fase {phase}</summary>
          <ul>
            {result.tasks
              .filter((t) => t.phase === phase)
              .map((t) => (
                <li key={`${t.nodeId}@${t.visitId}`}>
                  <strong>{t.title}</strong> — {STATUS[t.status]}
                  {t.response ? <div>{t.response.description}</div> : null}
                  {t.observed?.map((o) => (
                    <div key={o.branchId}>Observado: {o.description}</div>
                  ))}
                  {t.resolution ? <div>Resolución: {t.resolution}</div> : null}
                  {t.repetitions.requested + t.repetitions.automatic > 0 ? (
                    <div>
                      Repeticiones: {t.repetitions.requested} solicitadas, {t.repetitions.automatic} automáticas
                    </div>
                  ) : null}
                  {t.scoreNote === 'no_observation' ? <div>Sin observación disponible</div> : null}
                </li>
              ))}
          </ul>
        </details>
      ))}
      {result.pain.length ? (
        <details>
          <summary>Dolor ({result.pain.length})</summary>
          <ul>
            {result.pain.map((p, i) => (
              <li key={i}>
                Medida {p.index}: {p.valid && p.value !== null ? p.value : 'No válida / no evaluable'}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      {result.evidence.length ? (
        <details>
          <summary>Observaciones candidatas ({result.evidence.length})</summary>
          <ul>
            {result.evidence.map((x) => (
              <li key={x.id}>
                Variable {x.variable} · {x.status} · {x.source}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      {result.notReached.length ? <p>Sin alcanzar: {result.notReached.length} tareas.</p> : null}
    </div>
  );
}
