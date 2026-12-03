import type { ProtocolResult, TaskResultStatus, VisitDetail } from '../../shared/protocol';

const STATUS: Record<TaskResultStatus, string> = {
  completed: 'Completada',
  answered: 'Respondida',
  invalid_exhausted: 'Sin respuesta válida · intentos agotados',
  presented: 'Presentada, sin respuesta',
  omitted_communication: 'No evaluable · Adaptación de comunicación',
  skipped_manual: 'Omitida por la terapeuta',
  skipped_branch: 'Omitida por el recorrido',
  withdrawn: 'Retirada del paciente',
  not_reached: 'No alcanzada',
};
const REASON: Record<NonNullable<VisitDetail['reason']>, string> = {
  communication_support: 'Omitida por la adaptación de comunicación',
  branch_jump: 'Omitida por un salto del recorrido',
  manual_skip: 'Omitida por la terapeuta',
};
const ORIGIN: Record<string, string> = {
  patient_reported: 'declarado por la persona',
  manual_simulation: 'simulación manual',
  vision_observed: 'visión',
  patient: 'persona',
  therapist: 'terapeuta',
  vision: 'visión',
};
function Visit({ v }: { v: VisitDetail }) {
  return (
    <li>
      Visita {v.ordinal}
      {v.presenting ? ' · se está presentando ahora' : ''} — {STATUS[v.status]}
      {v.reason ? <div>{REASON[v.reason]}</div> : null}
      {v.variants && v.variants.length > 1 ? (
        <div>La adaptación de comunicación cambió durante esta visita: {v.variants.map((x) => (x === 'supported' ? 'adaptada' : 'estándar')).join(' → ')}</div>
      ) : v.variant === 'supported' ? (
        <div>Presentada con adaptación de comunicación</div>
      ) : null}
      {v.response ? <div>{v.response.description}</div> : null}
      {v.answers.map((a) => (
        <div key={a.id}>
          Respuesta registrada: {a.description ?? a.branchId}
          {a.numericValue !== null ? ` · valor ${a.numericValue}` : ''}
          {a.facts?.day ? ` · día ${a.facts.day}` : ''} · origen {ORIGIN[a.source] ?? a.source}
          <small className="muted"> ({a.branchId})</small>
        </div>
      ))}
      {v.resolution ? <div>Origen de la evidencia: {ORIGIN[v.resolution] ?? v.resolution}</div> : null}
    </li>
  );
}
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
      {result.reconstructionNote ? <p>{result.reconstructionNote}</p> : null}
      <p>
        Cada tarea muestra una fila principal (la visita más concluyente; la más reciente si hay empate). Es un criterio
        de presentación, no clínico: abra «Visitas» para ver todas.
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
                  {t.visitDetails && t.visitDetails.length > 1 ? (
                    <details>
                      <summary>Visitas ({t.visitDetails.length}) · principal: visita {t.visitDetails.find((v) => v.visitId === t.selection?.selectedVisitId)?.ordinal ?? '?'}</summary>
                      <ul>
                        {t.visitDetails.map((v) => (
                          <Visit key={v.visitId} v={v} />
                        ))}
                      </ul>
                    </details>
                  ) : t.visitDetails?.[0] && (t.visitDetails[0].reason || t.visitDetails[0].answers.length || t.visitDetails[0].variants) ? (
                    <details open>
                      <summary>Detalle de la visita</summary>
                      <ul>
                        <Visit v={t.visitDetails[0]} />
                      </ul>
                    </details>
                  ) : null}
                </li>
              ))}
          </ul>
        </details>
      ))}
      {result.invalidAttempts?.length ? (
        <details>
          <summary>Respuestas no válidas ({result.invalidAttempts.length})</summary>
          <ul>
            {result.invalidAttempts.map((a) => (
              <li key={a.id}>
                {a.nodeId} · intento {a.position}: {a.candidate !== null ? `valor ${a.candidate} ` : ''}({a.reason === 'out_of_range' ? 'fuera de rango' : a.reason})
                {a.resolution === 'exhausted' ? ' · intentos agotados' : a.resolution === 'clarified' ? ' · aclarado' : ''}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      {result.pain.length ? (
        <details>
          <summary>Dolor ({result.pain.length})</summary>
          <ul>
            {result.pain.map((p, i) => (
              <li key={i}>
                Medida {p.index}: {p.valid && p.value !== null ? p.value : p.exhausted ? 'Sin respuesta válida · intentos agotados' : 'No válida / no evaluable'}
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
