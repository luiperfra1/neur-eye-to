import { useState } from 'react';
import type { Evidence, EvidenceStatus, ProtocolResult, TaskResult, TaskResultStatus, VisitDetail } from '../../shared/protocol';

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
/** Tone of each result chip: done, answered, needs a look, or simply not there. */
const TONE: Record<TaskResultStatus, 'done' | 'answered' | 'warn' | 'neutral'> = {
  completed: 'done',
  answered: 'answered',
  invalid_exhausted: 'warn',
  presented: 'warn',
  omitted_communication: 'neutral',
  skipped_manual: 'neutral',
  skipped_branch: 'neutral',
  withdrawn: 'warn',
  not_reached: 'neutral',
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
const EVIDENCE_STATUS: Record<EvidenceStatus, string> = {
  observed: 'Observado',
  not_observed: 'No observado',
  unknown: 'Sin determinar',
  simulated: 'Simulado',
};
/** Where an observation came from, in the therapist's words. */
const EVIDENCE_SOURCE: Record<string, string> = {
  patient: 'por la respuesta de la persona',
  therapist: 'registrado por la terapeuta',
  manual_simulation: 'simulación manual',
  mqtt: 'por visión',
  timer: 'por tiempo de espera',
  system: 'por el sistema',
};
const OUTCOME = { completed: 'Completo', partial: 'Parcial', cancelled: 'Cancelado', interrupted: 'Interrumpido' };

type Variable = { id: number; name: string; instrument: string };
const key = (t: { nodeId: string; visitId: string }) => `${t.nodeId}@${t.visitId}`;
/** «1 tarea», «3 tareas»: Spanish plurals of the counts shown. */
const n = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** How the step's result became known: what the clinician must weigh when reading it. */
function origin(t: TaskResult): { text: string; warn?: boolean } {
  if (t.type === 'motor') {
    if (t.resolution === 'vision_observed') return { text: 'Visión' };
    if (t.resolution === 'patient_reported') return { text: 'Declarada, sin visión', warn: true };
    if (t.resolution === 'manual_simulation') return { text: 'Terapeuta (manual)' };
    return { text: '—' };
  }
  if (t.status !== 'answered') return { text: '—' };
  const answer = t.visitDetails?.find((v) => v.visitId === t.visitId)?.answers.at(-1);
  return { text: answer?.source === 'therapist' ? 'Terapeuta' : 'Respuesta verbal' };
}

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
        </div>
      ))}
      {v.resolution ? <div>Origen de la evidencia: {ORIGIN[v.resolution] ?? v.resolution}</div> : null}
    </li>
  );
}

function Chip({ e, names }: { e: Evidence; names: Map<number, Variable> }) {
  return (
    <span className="evidence-chip" data-status={e.status}>
      {e.variable} · {names.get(e.variable)?.name ?? `Variable ${e.variable}`} · {EVIDENCE_STATUS[e.status].toLowerCase()}
    </span>
  );
}

function TaskRow({ t, result, names, evidence }: { t: TaskResult; result: ProtocolResult; names: Map<number, Variable>; evidence: Evidence[] }) {
  const pain = t.type === 'pain' ? result.pain.find((p) => p.nodeId === t.nodeId && p.visitId === t.visitId) : undefined;
  const from = origin(t);
  const reps = t.repetitions.requested + t.repetitions.automatic;
  const visits = t.visitDetails ?? [];
  const single = visits.length === 1 && (visits[0]!.reason || visits[0]!.answers.length || visits[0]!.variants);
  return (
    <tr>
      <th scope="row">
        {t.title}
        {t.current ? <small className="muted"> · en curso</small> : null}
      </th>
      <td>
        <span className="result-chip" data-tone={TONE[t.status]}>
          {STATUS[t.status]}
        </span>
      </td>
      <td>
        <div className="task-detail">
          {pain ? (
            <span>
              {pain.valid && pain.value !== null ? (
                <>
                  <strong>{pain.value}</strong> de 5
                </>
              ) : pain.exhausted ? (
                'Sin respuesta válida · intentos agotados'
              ) : (
                'No válida / no evaluable'
              )}
            </span>
          ) : null}
          {t.response && !pain ? <span>{t.response.description}</span> : null}
          {t.observed?.map((o) => <span key={o.branchId}>{o.description}</span>)}
          {reps > 0 ? (
            <span className="muted">
              Repeticiones:{' '}
              {[
                t.repetitions.requested ? n(t.repetitions.requested, 'pedida', 'pedidas') : '',
                t.repetitions.automatic ? n(t.repetitions.automatic, 'automática', 'automáticas') : '',
              ]
                .filter(Boolean)
                .join(', ')}
            </span>
          ) : null}
          {t.scoreNote === 'no_observation' ? <span className="muted">Sin observación disponible</span> : null}
          {evidence.length ? (
            <span className="evidence-chips">
              {evidence.map((e) => (
                <Chip key={e.id} e={e} names={names} />
              ))}
            </span>
          ) : null}
          {visits.length > 1 ? (
            <details>
              <summary>
                Visitas ({visits.length}) · principal: visita {visits.find((v) => v.visitId === t.selection?.selectedVisitId)?.ordinal ?? '?'}
              </summary>
              <ul>
                {visits.map((v) => (
                  <Visit key={v.visitId} v={v} />
                ))}
              </ul>
            </details>
          ) : single ? (
            <details>
              <summary>Detalle de la visita</summary>
              <ul>
                <Visit v={visits[0]!} />
              </ul>
            </details>
          ) : null}
        </div>
      </td>
      <td className={from.warn ? 'origin-warn' : 'muted'}>{from.text}</td>
    </tr>
  );
}

/** What the clinician should check before relying on the summary, derived only from the result. */
function reviewItems(result: ProtocolResult, names: Map<number, Variable>, titles: Map<string, string>): string[] {
  const items: string[] = [];
  if (result.reconstructed) items.push(result.reconstructionNote ?? 'El resumen se ha reconstruido a partir de un estado guardado antiguo.');
  for (const t of result.tasks) {
    if (t.type === 'motor' && t.status === 'completed' && t.resolution === 'patient_reported')
      items.push(`${t.title}: se dio por completada solo por lo que dijo la persona, sin confirmación visual.`);
    if (t.status === 'invalid_exhausted') items.push(`${t.title}: sin respuesta válida tras agotar los intentos.`);
    if (t.status === 'presented') items.push(`${t.title}: se presentó, pero no hubo respuesta.`);
    if (t.status === 'withdrawn') items.push(`${t.title}: la persona pidió retirarse.`);
  }
  const unknown = new Map<string, Evidence[]>();
  for (const e of result.evidence) if (e.status === 'unknown') unknown.set(e.nodeId, [...(unknown.get(e.nodeId) ?? []), e]);
  for (const [nodeId, list] of unknown) {
    const vars = [...new Set(list.map((e) => `${names.get(e.variable)?.name ?? 'Variable'} (${e.variable})`))].join(' y ');
    const why = list[0]!.rule ? `según la regla ${list[0]!.rule}` : list[0]!.text;
    items.push(`${vars} en «${titles.get(nodeId) ?? nodeId}»: observación sin determinar${why ? `; ${why}` : ''}.`);
  }
  const simulated = result.evidence.filter((e) => e.status === 'simulated').length;
  if (simulated) items.push(`${simulated} ${simulated === 1 ? 'observación procede' : 'observaciones proceden'} de simulación manual.`);
  return items;
}

/** Candidate observations grouped by variable, each with its name: never a score. */
function Variables({ result, names, titles, painVariable }: { result: ProtocolResult; names: Map<number, Variable>; titles: Map<string, string>; painVariable?: number }) {
  const groups = new Map<number, Evidence[]>();
  for (const e of result.evidence) groups.set(e.variable, [...(groups.get(e.variable) ?? []), e]);
  const ids = [...groups.keys()].sort((a, b) => a - b);
  const [open, setOpen] = useState<number | null>(ids[0] ?? null);
  const quiet = [...names.values()].filter((v) => !groups.has(v.id) && v.id !== painVariable);
  return (
    <section className="report-card" aria-labelledby="report-variables">
      <div>
        <h3 id="report-variables">Variables observadas</h3>
        <p className="muted">
          {ids.length ? 'Pulse una variable para ver en qué tareas se observó y por qué regla.' : 'No hay observaciones candidatas en esta sesión.'}
        </p>
      </div>
      {ids.map((id) => {
        const v = names.get(id);
        const items = groups.get(id)!;
        const seen = items.filter((e) => e.status === 'observed').length;
        const expanded = open === id;
        return (
          <div key={id} className="variable" data-open={expanded}>
            <button type="button" aria-expanded={expanded} onClick={() => setOpen(expanded ? null : id)}>
              <span className="variable-id">{id}</span>
              <span className="variable-name">
                <strong>{v?.name ?? `Variable ${id}`}</strong>
                {v?.instrument ? <small>Referencia: {v.instrument}</small> : null}
              </span>
              <span className="variable-count">
                {seen ? `${seen} observad${seen === 1 ? 'a' : 'as'}` : `${items.length} sin confirmar`}
              </span>
            </button>
            {expanded ? (
              <ul>
                {items.map((e) => (
                  <li key={e.id} data-status={e.status}>
                    <span>
                      <strong className="evidence-status">{EVIDENCE_STATUS[e.status]}</strong> · {titles.get(e.nodeId) ?? e.nodeId}
                    </span>
                    {e.text && !(e.rule && e.text.trim().toLowerCase() === `regla ${e.rule}`.toLowerCase()) ? <span>{e.text}</span> : null}
                    <small className="muted">
                      {EVIDENCE_SOURCE[e.source] ?? e.source}
                      {e.rule ? ` · regla ${e.rule}` : ''}
                      {e.weight === 0.5 ? ' · peso 0,5' : ''}
                    </small>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        );
      })}
      {quiet.length ? (
        <div className="variables-quiet">
          <h4>Sin observaciones ({quiet.length})</h4>
          <ul>
            {quiet.map((v) => (
              <li key={v.id}>
                {v.id} · {v.name}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}

/** Structured summary of the guided walkthrough. It is not an instrument score: no scoring rule is configured. */
export function ProtocolResultView({ result }: { result: ProtocolResult }) {
  const names = new Map((result.variables ?? []).map((v) => [v.id, v]));
  const titles = new Map<string, string>([...result.notReached, ...result.tasks].map((t) => [t.nodeId, t.title]));
  const byTask = new Map<string, Evidence[]>();
  for (const e of result.evidence) byTask.set(key(e), [...(byTask.get(key(e)) ?? []), e]);
  const phases = [...new Set([...result.tasks, ...result.notReached].map((t) => t.phase))].sort((a, b) => a - b);

  const mainReached = new Set(result.tasks.filter((t) => t.lane === 'main').map((t) => t.nodeId)).size;
  const motor = result.tasks.filter((t) => t.type === 'motor' && t.status === 'completed');
  const motorBy = (r: TaskResult['resolution']) => motor.filter((t) => t.resolution === r).length;
  const validPain = result.pain.filter((p) => p.valid && p.value !== null);
  const variablesSeen = new Set(result.evidence.map((e) => e.variable)).size;
  const requested = result.tasks.reduce((n, t) => n + t.repetitions.requested, 0);
  const automatic = result.tasks.reduce((n, t) => n + t.repetitions.automatic, 0);
  const painVariable = [...names.values()].find((v) => /^dolor\b/i.test(v.name))?.id;
  const review = reviewItems(result, names, titles);

  return (
    <div className="protocol-result">
      <div className="report-summary">
        <div>
          <span>Recorrido</span>
          <strong>{OUTCOME[result.outcome]}</strong>
          <small>
            {mainReached} de {n(mainReached + result.notReached.length, 'tarea', 'tareas')}
            {result.reconstructed ? ' · reconstruido' : ''}
          </small>
        </div>
        {motor.length || result.tasks.some((t) => t.type === 'motor') ? (
          <div>
            <span>Tareas físicas</span>
            <strong>{motor.length}</strong>
            <small>
              {n(motor.length, 'completada', 'completadas')}: {motorBy('vision_observed')} por visión · {n(motorBy('patient_reported'), 'declarada', 'declaradas')} · {n(motorBy('manual_simulation'), 'manual', 'manuales')}
            </small>
          </div>
        ) : null}
        <div>
          <span>Dolor (0–5)</span>
          <strong>{validPain.length ? validPain.map((p) => p.value).join(' → ') : '—'}</strong>
          <small>
            {validPain.length} de {n(result.pain.length, 'medida válida', 'medidas válidas')}
          </small>
        </div>
        <div>
          <span>Variables</span>
          <strong>
            {variablesSeen}
            {names.size ? ` de ${names.size}` : ''}
          </strong>
          <small>con observaciones candidatas</small>
        </div>
        <div>
          <span>Repeticiones</span>
          <strong>{requested + automatic}</strong>
          <small>
            {n(requested, 'pedida', 'pedidas')} · {n(automatic, 'automática', 'automáticas')}
          </small>
        </div>
      </div>

      {result.communicationSupport.enabled || result.communicationSupport.changes.length ? (
        <p className="report-note">Se utilizó la adaptación de comunicación durante la prueba.</p>
      ) : null}

      {review.length ? (
        <section className="report-review" aria-labelledby="report-review">
          <h3 id="report-review">Para revisar ({review.length})</h3>
          <ul>
            {review.map((r) => (
              <li key={r}>{r}</li>
            ))}
          </ul>
        </section>
      ) : null}

      <div className="report-body">
        <div className="report-phases">
          <p className="muted report-hint">
            Cada tarea muestra la visita más concluyente (la más reciente si hay empate). Es un criterio de presentación, no
            clínico: abra «Visitas» para verlas todas.
          </p>
          {phases.map((phase) => {
            const tasks = result.tasks.filter((t) => t.phase === phase);
            const missing = result.notReached.filter((t) => t.phase === phase);
            const done = tasks.filter((t) => t.status === 'completed' || t.status === 'answered').length;
            const flagged = tasks.filter((t) => byTask.has(key(t))).length;
            return (
              <details key={phase} className="report-card phase" open>
                <summary>
                  <h3>Fase {phase}</h3>
                  <span className="muted">
                    {n(tasks.length + missing.length, 'tarea', 'tareas')} · {n(done, 'resuelta', 'resueltas')}
                    {flagged ? ` · ${flagged} con observaciones` : ''}
                    {missing.length ? ` · ${missing.length} sin alcanzar` : ''}
                  </span>
                </summary>
                <div className="table-scroll">
                  <table className="report-table">
                    <thead>
                      <tr>
                        <th scope="col" style={{ width: '30%' }}>Tarea</th>
                        <th scope="col" style={{ width: '17%' }}>Resultado</th>
                        <th scope="col" style={{ width: '37%' }}>Detalle</th>
                        <th scope="col" style={{ width: '16%' }}>Origen</th>
                      </tr>
                    </thead>
                    <tbody>
                      {tasks.map((t) => (
                        <TaskRow key={key(t)} t={t} result={result} names={names} evidence={byTask.get(key(t)) ?? []} />
                      ))}
                      {missing.map((t) => (
                        <tr key={t.nodeId}>
                          <th scope="row">{t.title}</th>
                          <td>
                            <span className="result-chip" data-tone="neutral">
                              {STATUS.not_reached}
                            </span>
                          </td>
                          <td />
                          <td className="muted">—</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </details>
            );
          })}
        </div>

        <aside className="report-aside" aria-label="Variables y medidas">
          <Variables result={result} names={names} titles={titles} painVariable={result.pain.length ? painVariable : undefined} />
          {result.pain.length ? (
            <section className="report-card" aria-labelledby="report-pain">
              <div className="pain-heading">
                {painVariable ? <span className="variable-id">{painVariable}</span> : null}
                <div>
                  <h3 id="report-pain">Dolor</h3>
                  <small className="muted">
                    {painVariable && names.get(painVariable)?.instrument ? `Referencia: ${names.get(painVariable)!.instrument} · ` : ''}escala 0–5
                  </small>
                </div>
              </div>
              <ol className="pain-measures">
                {result.pain.map((p) => (
                  <li key={`${p.nodeId}@${p.visitId}`}>
                    <strong>{p.valid && p.value !== null ? p.value : '—'}</strong>
                    <small>
                      Medida {p.index} · {titles.get(p.nodeId) ?? p.nodeId}
                    </small>
                    {!p.valid ? <small>{p.exhausted ? 'Intentos agotados' : 'No válida / no evaluable'}</small> : null}
                  </li>
                ))}
              </ol>
            </section>
          ) : null}
          {result.invalidAttempts?.length ? (
            <section className="report-card" aria-labelledby="report-invalid">
              <h3 id="report-invalid">Respuestas no válidas ({result.invalidAttempts.length})</h3>
              <ul className="plain-list">
                {result.invalidAttempts.map((a) => (
                  <li key={a.id}>
                    {titles.get(a.nodeId) ?? a.nodeId} · intento {a.position}: {a.candidate !== null ? `valor ${a.candidate} ` : ''}(
                    {a.reason === 'out_of_range' ? 'fuera de rango' : a.reason === 'invalid_format' ? 'formato no válido' : a.reason === 'ambiguous' ? 'ambigua' : 'no pertinente'})
                    {a.resolution === 'exhausted' ? ' · intentos agotados' : a.resolution === 'clarified' ? ' · aclarado' : ''}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </aside>
      </div>
    </div>
  );
}
