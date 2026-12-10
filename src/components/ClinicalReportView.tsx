import { useRef, useState } from 'react';
import { BadgeCheck, FilePenLine, FilePlus2, FileText, RefreshCw } from 'lucide-react';
import {
  ADDENDUM_KINDS,
  SPEECH_TREND,
  speechChange,
  speechValue,
  type AddendumKind,
  type ClinicalReport,
  type ReportSection,
  type SectionId,
  type SpeechFindings,
} from '../../shared/clinical';
import { terminal, type Evaluation } from '../../shared/domain';
import { api, formatDate } from '../api';
import { Button, Modal } from '../components';

const OUTCOME = { completed: 'Completa', partial: 'Parcial', cancelled: 'Cancelada', interrupted: 'Interrumpida' } as const;
const ORIGIN: Record<ReportSection['origin'], string> = {
  model: 'Redactado por el modelo a partir de los hallazgos',
  template: 'Redactado por reglas',
  clinician: 'Editado por la terapeuta',
};
const day = (iso: string) =>
  new Intl.DateTimeFormat('es-ES', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Europe/Madrid' }).format(new Date(iso));
/** «−2,5» for a sum of marks, «0» when there is none. */
const marks = (sum: number) => (sum ? `−${String(Math.round(sum * 100) / 100).replace('.', ',')}` : '0');

/** Paragraphs separated by a blank line; lines starting with «• » become a list. */
function Text({ text }: { text: string }) {
  return (
    <>
      {text.split(/\n{2,}/).map((block, i) => {
        const lines = block.split('\n').filter((l) => l.trim());
        return lines.every((l) => l.startsWith('• ')) ? (
          <ul key={i}>
            {lines.map((l) => (
              <li key={l}>{l.slice(2)}</li>
            ))}
          </ul>
        ) : (
          <p key={i}>{lines.join(' ')}</p>
        );
      })}
    </>
  );
}

function writerLine(r: ClinicalReport) {
  if (r.writer.kind === 'template') return 'Redacción: plantilla de reglas';
  const who = [r.writer.provider === 'ollama' ? 'modelo local' : r.writer.provider, r.writer.model].filter(Boolean).join(' · ');
  return `Redacción: reglas + ${who || 'modelo'}, comprobada frente a los hallazgos`;
}

/** How the person spoke: one table per profile, with what each value rests on and why a value is missing. */
function SpeechData({ speech }: { speech: SpeechFindings }) {
  if (speech.status !== 'available') return <p className="muted">Habla y expresión: {speech.reason}.</p>;
  const last = speech.history.at(-1);
  const sources = [...new Map(speech.profiles.flatMap((p) => p.sources).map((s) => [s.id, s])).values()];
  return (
    <>
      {speech.profiles.map((p) => (
        <div className="table-scroll" key={p.id}>
          <table className="clinical-table speech-table">
            <caption>
              Habla · {p.title} (relacionado con {p.relatesTo})
            </caption>
            <thead>
              <tr>
                <th scope="col">Indicador</th>
                <th scope="col">Esta valoración</th>
                <th scope="col">{last ? `Anterior (${day(last.startedAt)})` : 'Anterior'}</th>
                <th scope="col">Cambio</th>
                <th scope="col">Base del cálculo</th>
              </tr>
            </thead>
            <tbody>
              {p.indicators.map((i) => (
                <tr key={i.id}>
                  <th scope="row">{i.label}</th>
                  <td>{i.value === null ? <span className="muted">No valorable</span> : speechValue(i, i.value)}</td>
                  <td>{i.previous === null ? '—' : speechValue(i, i.previous)}</td>
                  <td>
                    {i.change === null ? '—' : speechChange(i, i.change)}
                    {i.trend ? <small> {SPEECH_TREND[i.trend]}</small> : null}
                  </td>
                  <td>{i.value === null ? i.reason : i.basis}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ))}
      <details className="clinical-sources">
        <summary>Fuentes de los indicadores de habla</summary>
        <ul>
          {sources.map((s) => (
            <li key={s.id}>
              {s.cite}{' '}
              {s.doi ? (
                <a href={`https://doi.org/${s.doi}`} target="_blank" rel="noreferrer">
                  doi:{s.doi}
                </a>
              ) : null}
            </li>
          ))}
        </ul>
      </details>
    </>
  );
}

/** Deterministic data behind the text: what the rules found and how it changed. Never editable. */
function Data({ report }: { report: ClinicalReport }) {
  const f = report.findings;
  const prev = f.evolution.previous;
  const sessions = [...prev, f.current];
  const ids = [...new Set(sessions.flatMap((s) => Object.entries(s.variables).filter(([, v]) => v.sum || v.unknown).map(([id]) => Number(id))))].sort(
    (a, b) => a - b,
  );
  const name = (id: number) => f.domains.find((d) => d.variable === id)?.name ?? f.quiet.find((q) => q.variable === id)?.name ?? `Variable ${id}`;
  return (
    <details className="clinical-data">
      <summary>Datos en los que se basa el informe</summary>
      <div className="table-scroll">
        <table className="clinical-table">
          <caption>Variables con observaciones en esta valoración</caption>
          <thead>
            <tr>
              <th scope="col">Variable</th>
              <th scope="col">Marcas</th>
              <th scope="col">Suma</th>
              <th scope="col">Sin determinar</th>
              <th scope="col">Tareas evaluadas</th>
              <th scope="col">Referencia</th>
            </tr>
          </thead>
          <tbody>
            {f.domains.length ? (
              f.domains.map((d) => (
                <tr key={d.variable}>
                  <th scope="row">
                    {d.variable} · {d.name}
                  </th>
                  <td>{d.observed}</td>
                  <td>{marks(d.sum)}</td>
                  <td>{d.unknown || '—'}</td>
                  <td>{d.coverage ? `${d.coverage.evaluated} de ${d.coverage.total}` : '—'}</td>
                  <td>{d.instrumentName}</td>
                </tr>
              ))
            ) : (
              <tr>
                <td colSpan={6}>Ninguna variable tiene observaciones.</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {prev.length ? (
        <div className="table-scroll">
          <table className="clinical-table evolution-table">
            <caption>
              Evolución en los últimos {f.evolution.windowMonths} meses (suma de marcas; entre paréntesis, tareas evaluadas que podían marcar la variable)
            </caption>
            <thead>
              <tr>
                <th scope="col">Variable</th>
                {sessions.map((s, i) => (
                  <th scope="col" key={s.evaluationId}>
                    {day(s.startedAt)}
                    <small>
                      v{s.protocolVersion} · {OUTCOME[s.outcome]}
                      {i === sessions.length - 1 ? ' · actual' : ''}
                    </small>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {ids.map((id) => (
                <tr key={id}>
                  <th scope="row">
                    {id} · {name(id)}
                  </th>
                  {sessions.map((s) => {
                    const v = s.variables[id];
                    return (
                      <td key={s.evaluationId}>
                        {v ? marks(v.sum) : '—'}
                        {v?.coverage ? <small> ({v.coverage.evaluated}/{v.coverage.total})</small> : null}
                      </td>
                    );
                  })}
                </tr>
              ))}
              <tr>
                <th scope="row">Dolor referido (0–5)</th>
                {sessions.map((s) => (
                  <td key={s.evaluationId}>{s.pain.length ? s.pain.join(' → ') : '—'}</td>
                ))}
              </tr>
              <tr>
                <th scope="row">Tareas alcanzadas</th>
                {sessions.map((s) => (
                  <td key={s.evaluationId}>
                    {s.tasks.reached} de {s.tasks.total}
                  </td>
                ))}
              </tr>
            </tbody>
          </table>
        </div>
      ) : null}
      {f.speech ? <SpeechData speech={f.speech} /> : null}
      <p className="muted">
        Reglas {f.rulesVersion}{f.speech ? ` · ${f.speech.rulesVersion}` : ''} · correspondencias {f.mappingVersion}. Las marcas son orientativas: no son la puntuación del instrumento de referencia.
      </p>
    </details>
  );
}

type AddendumDraft = { kind: AddendumKind; section: SectionId | ''; text: string };

function Addenda({ report }: { report: ClinicalReport }) {
  if (!report.addenda?.length) return null;
  const title = (id: SectionId | null) => (id ? report.sections.find((s) => s.id === id)?.title ?? id : null);
  return (
    <div className="clinical-addenda">
      <h4>Anexos posteriores a la firma</h4>
      <p className="muted">El informe firmado no cambia: estas notas se añadieron después, cada una con su firma.</p>
      <ol>
        {report.addenda.map((a) => (
          <li key={a.number} className="clinical-addendum">
            <p className="clinical-addendum-head">
              <strong>
                Anexo {a.number} · {ADDENDUM_KINDS[a.kind]}
                {a.section ? ` de «${title(a.section)}»` : ' del informe'}
              </strong>{' '}
              <span className="muted">
                · firmado por {a.signature.name} el {formatDate(a.signature.at)}
              </span>
            </p>
            <Text text={a.text} />
          </li>
        ))}
      </ol>
    </div>
  );
}

/** Clinical report of a closed evaluation: generated as a draft, edited and signed by the clinician. */
export function ClinicalReportView({ evaluation, changed }: { evaluation: Evaluation; changed: (e: Evaluation) => void }) {
  const report = evaluation.clinicalReport;
  const [busy, setBusy] = useState<'generate' | 'save' | 'sign' | 'addendum' | null>(null);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<Record<SectionId, string> | null>(null);
  const [confirm, setConfirm] = useState<'sign' | 'regenerate' | 'addendum' | null>(null);
  const [addendum, setAddendum] = useState<AddendumDraft | null>(null);
  const closed = terminal(evaluation.status) && evaluation.result?.kind === 'protocol';
  const path = `/evaluations/${evaluation.id}/clinical-report`;
  // The button that started an action may disappear with it (signing removes them all): focus stays on the report.
  const heading = useRef<HTMLHeadingElement>(null);

  async function run(kind: 'generate' | 'save' | 'sign' | 'addendum', call: () => Promise<Evaluation>) {
    setBusy(kind);
    setError('');
    try {
      changed(await call());
      setEditing(null);
      setConfirm(null);
      setAddendum(null);
      requestAnimationFrame(() => heading.current?.focus());
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }
  const generate = (replaceEdited: boolean) => run('generate', () => api<Evaluation>(path, 'POST', { replaceEdited }));
  const save = () =>
    run('save', () =>
      api<Evaluation>(path, 'PUT', {
        expectedRevision: report!.revision,
        sections: Object.entries(editing!).map(([id, text]) => ({ id, text })),
      }),
    );
  const sign = () => run('sign', () => api<Evaluation>(`${path}/sign`, 'POST', { expectedRevision: report!.revision }));
  const signAddendum = () =>
    run('addendum', () =>
      api<Evaluation>(`${path}/addenda`, 'POST', {
        expectedRevision: report!.revision,
        kind: addendum!.kind,
        section: addendum!.section || null,
        text: addendum!.text,
      }),
    );
  const edited = report?.sections.some((s) => s.origin === 'clinician');

  if (!closed) return null;
  return (
    <section className="report-card clinical-report" aria-labelledby="clinical-report-title" aria-busy={busy === 'generate'}>
      <div className="clinical-heading">
        <FileText size={20} aria-hidden="true" />
        <h3 id="clinical-report-title" ref={heading} tabIndex={-1}>
          Informe clínico
        </h3>
        {report ? (
          <span className="result-chip" data-tone={report.status === 'signed' ? 'done' : 'warn'}>
            {report.status === 'signed' ? 'Definitivo' : 'Borrador · pendiente de firma'}
          </span>
        ) : null}
      </div>

      {!report ? (
        <div className="clinical-empty">
          <p>
            Genera un borrador con las conclusiones de esta valoración y su evolución respecto a las de los últimos 24 meses. Los hallazgos los
            calculan reglas fijas a partir de las variables y de la interacción con el asistente y la visión; el texto se redacta a partir de ellos.
            Revíselo, edítelo si hace falta y fírmelo para elevarlo a definitivo.
          </p>
          <Button onClick={() => generate(false)} busy={busy === 'generate'}>
            <FileText size={16} />
            Generar borrador
          </Button>
          {busy === 'generate' ? <p className="muted" role="status">Redactando el borrador… puede tardar hasta un par de minutos.</p> : null}
        </div>
      ) : (
        <>
          <p className="muted clinical-meta">
            {report.status === 'signed' && report.signature
              ? `Firmado por ${report.signature.name} el ${formatDate(report.signature.at)}. `
              : ''}
            Borrador generado por {report.generatedBy} el {formatDate(report.generatedAt)}
            {report.editedAt ? ` · editado por ${report.editedBy} el ${formatDate(report.editedAt)}` : ''} · {writerLine(report)}.
          </p>
          {report.writer.note && report.status === 'draft' ? <p className="report-note">{report.writer.note}</p> : null}

          {report.sections.map((s) => (
            <div key={s.id} className="clinical-section">
              <h4>
                {s.title}
                {report.status === 'draft' && !editing ? <small className="muted"> · {ORIGIN[s.origin]}</small> : null}
              </h4>
              {editing ? (
                <textarea
                  aria-label={s.title}
                  value={editing[s.id]}
                  rows={Math.min(14, Math.max(4, Math.ceil(editing[s.id].length / 90) + editing[s.id].split('\n').length))}
                  maxLength={8000}
                  onChange={(e) => setEditing({ ...editing, [s.id]: e.target.value })}
                />
              ) : (
                <Text text={s.text} />
              )}
            </div>
          ))}

          <Addenda report={report} />

          <Data report={report} />

          {report.status === 'draft' ? (
            <div className="clinical-actions">
              {editing ? (
                <>
                  <Button onClick={save} busy={busy === 'save'}>
                    Guardar cambios
                  </Button>
                  <Button variant="ghost" onClick={() => setEditing(null)} disabled={!!busy}>
                    Cancelar
                  </Button>
                </>
              ) : (
                <>
                  <Button onClick={() => setConfirm('sign')} disabled={!!busy}>
                    <BadgeCheck size={16} />
                    Firmar y elevar a definitivo
                  </Button>
                  <Button
                    variant="secondary"
                    onClick={() => setEditing(Object.fromEntries(report.sections.map((s) => [s.id, s.text])) as Record<SectionId, string>)}
                    disabled={!!busy}
                  >
                    <FilePenLine size={16} />
                    Editar borrador
                  </Button>
                  <Button variant="ghost" onClick={() => (edited ? setConfirm('regenerate') : generate(false))} busy={busy === 'generate'}>
                    <RefreshCw size={16} />
                    Regenerar
                  </Button>
                </>
              )}
            </div>
          ) : addendum ? (
            <form
              className="clinical-addendum-form"
              aria-label="Nuevo anexo"
              onSubmit={(e) => {
                e.preventDefault();
                if (addendum.text.trim()) setConfirm('addendum');
                else setError('Escriba el texto del anexo.');
              }}
            >
              <h4>Nuevo anexo</h4>
              <p className="muted">
                El informe firmado no se modifica. El anexo se añade a continuación con su nombre y la fecha, y tampoco se podrá cambiar después.
              </p>
              <fieldset>
                <legend>Tipo</legend>
                <div className="check-grid">
                  {(Object.keys(ADDENDUM_KINDS) as AddendumKind[]).map((k) => (
                    <label className="check-option" key={k}>
                      <input type="radio" name="addendum-kind" checked={addendum.kind === k} onChange={() => setAddendum({ ...addendum, kind: k })} />
                      {ADDENDUM_KINDS[k]}
                    </label>
                  ))}
                </div>
              </fieldset>
              <label>
                Se refiere a
                <select value={addendum.section} onChange={(e) => setAddendum({ ...addendum, section: e.target.value as SectionId | '' })}>
                  <option value="">Todo el informe</option>
                  {report.sections.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.title}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Texto del anexo
                <textarea
                  value={addendum.text}
                  rows={5}
                  maxLength={4000}
                  onChange={(e) => setAddendum({ ...addendum, text: e.target.value })}
                />
              </label>
              <div className="clinical-actions">
                <Button type="submit" disabled={!!busy}>
                  <BadgeCheck size={16} />
                  Firmar anexo
                </Button>
                <Button type="button" variant="ghost" onClick={() => setAddendum(null)} disabled={!!busy}>
                  Cancelar
                </Button>
              </div>
            </form>
          ) : (
            <div className="clinical-actions">
              <Button variant="secondary" onClick={() => setAddendum({ kind: 'correction', section: '', text: '' })}>
                <FilePlus2 size={16} />
                Añadir anexo
              </Button>
            </div>
          )}
          {busy === 'generate' ? <p className="muted" role="status">Redactando el borrador… puede tardar hasta un par de minutos.</p> : null}
        </>
      )}
      {error ? <p role="alert" className="error-box">{error}</p> : null}

      {confirm === 'sign' ? (
        <Modal title="Firmar el informe clínico" close={() => setConfirm(null)}>
          <p>
            Al firmar, el informe pasa a ser definitivo con su nombre y la fecha de hoy, y ya no se podrá editar ni regenerar. Compruebe que ha revisado
            todas las secciones.
          </p>
          <div className="modal-actions">
            <Button variant="ghost" onClick={() => setConfirm(null)} disabled={!!busy}>
              Volver
            </Button>
            <Button onClick={sign} busy={busy === 'sign'}>
              <BadgeCheck size={16} />
              Firmar
            </Button>
          </div>
        </Modal>
      ) : null}
      {confirm === 'addendum' && addendum ? (
        <Modal title="Firmar el anexo" close={() => setConfirm(null)}>
          <p>
            Se añadirá como anexo {(report?.addenda?.length ?? 0) + 1} ({ADDENDUM_KINDS[addendum.kind].toLowerCase()}
            {addendum.section ? ` de «${report?.sections.find((s) => s.id === addendum.section)?.title}»` : ' del informe'}) con su nombre y la fecha
            de hoy. El informe firmado no cambia y el anexo no se podrá modificar ni retirar.
          </p>
          <div className="modal-actions">
            <Button variant="ghost" onClick={() => setConfirm(null)} disabled={!!busy}>
              Volver
            </Button>
            <Button onClick={signAddendum} busy={busy === 'addendum'}>
              <BadgeCheck size={16} />
              Firmar anexo
            </Button>
          </div>
        </Modal>
      ) : null}
      {confirm === 'regenerate' ? (
        <Modal title="Regenerar el borrador" close={() => setConfirm(null)}>
          <p>El borrador tiene cambios suyos. Al regenerarlo se perderán y se volverá a redactar a partir de los hallazgos.</p>
          <div className="modal-actions">
            <Button variant="ghost" onClick={() => setConfirm(null)} disabled={!!busy}>
              Conservar mis cambios
            </Button>
            <Button variant="danger" onClick={() => generate(true)} busy={busy === 'generate'}>
              Regenerar
            </Button>
          </div>
        </Modal>
      ) : null}
    </section>
  );
}
