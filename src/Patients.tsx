import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  Plus,
  Search,
  SlidersHorizontal,
  ChevronRight,
  ArrowLeft,
  Pencil,
  Archive,
  ClipboardList,
  Play,
  MessageSquare,
  Brain,
  Ear,
  Hand,
  BatteryMedium,
  RotateCcw,
  ShieldCheck,
} from 'lucide-react';
import {
  adaptations,
  difficultyKeys,
  patientInput,
  type Patient,
  type PatientInput,
  type Evaluation,
  type Settings,
} from '../shared/domain';
import { api, navigate, formatDate } from './api';
import { useCapabilities } from './hooks/useCapabilities';
import { Avatar, Button, Empty, EvaluationRows, Modal, PageTitle } from './components';

const difficultyNames = {
  comunicacion: 'Comunicación',
  cognicion: 'Cognición',
  audicion: 'Audición',
  motricidad: 'Motricidad',
  fatiga: 'Fatiga',
};
const difficultyIcons = {
  comunicacion: MessageSquare,
  cognicion: Brain,
  audicion: Ear,
  motricidad: Hand,
  fatiga: BatteryMedium,
};
export function Patients({
  patients,
  evaluations,
  newPatient,
}: {
  patients: Patient[];
  evaluations: Evaluation[];
  newPatient: () => void;
}) {
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('active');
  const [difficulties, setDifficulties] = useState(false);
  const filtered = patients.filter(
    (p) =>
      (filter === 'all' || (filter === 'archived' ? p.archived : !p.archived)) &&
      (!difficulties || p.difficulties.length > 0) &&
      `${p.alias} ${p.code} ${p.context}`
        .toLocaleLowerCase('es')
        .includes(search.toLocaleLowerCase('es')),
  );
  return (
    <>
      <PageTitle
        eyebrow="ATENCIÓN PERSONALIZADA"
        title="Pacientes"
        description="Una visión completa de cada persona y su recorrido."
      >
        <Button onClick={newPatient}>
          <Plus size={19} />
          Nuevo paciente
        </Button>
      </PageTitle>
      <section className="panel patients-panel">
        <div className="list-toolbar">
          <div className="search-field">
            <Search size={20} />
            <input
              aria-label="Buscar pacientes"
              placeholder="Buscar por alias, código o contexto…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <button
            className={`button secondary ${difficulties ? 'selected' : ''}`}
            aria-pressed={difficulties}
            onClick={() => setDifficulties(!difficulties)}
          >
            <SlidersHorizontal size={18} />
            <span>Con dificultades registradas</span>
          </button>
        </div>
        <div className="tabs" role="group" aria-label="Filtrar pacientes">
          {[
            ['active', 'Activos', patients.filter((p) => !p.archived).length],
            ['all', 'Todos', patients.length],
            ['archived', 'Archivados', patients.filter((p) => p.archived).length],
          ].map(([key, title, n]) => (
            <button
              key={key}
              className={filter === key ? 'active' : ''}
              onClick={() => setFilter(String(key))}
            >
              {title}
              <span>{n}</span>
            </button>
          ))}
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Paciente</th>
                <th>Contexto</th>
                <th>Estado</th>
                <th>Última evaluación</th>
                <th>
                  <span className="sr-only">Abrir ficha</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((p) => {
                const last = evaluations.find((e) => e.patientId === p.id);
                return (
                  <tr key={p.id}>
                    <td>
                      <button
                        className="patient-name"
                        onClick={() => navigate(`/patients/${p.id}`)}
                      >
                        <Avatar name={p.alias} />
                        <span>
                          <strong>{p.alias}</strong>
                          <small>
                            {p.code} · {p.ageRange}
                          </small>
                        </span>
                      </button>
                    </td>
                    <td>
                      <span className="context-cell">{p.context || 'Sin contexto registrado'}</span>
                    </td>
                    <td>
                      <span className={`badge ${p.archived ? 'interrupted' : 'completed'}`}>
                        <span />
                        {p.archived ? 'Archivado' : 'Activo'}
                      </span>
                    </td>
                    <td>
                      {last ? (
                        <span className="date-cell">
                          {formatDate(last.startedAt, true)}
                          <small>{last.scaleTitle}</small>
                        </span>
                      ) : (
                        <span className="muted">Sin evaluaciones</span>
                      )}
                    </td>
                    <td>
                      <button
                        className="icon-button"
                        aria-label={`Abrir ficha de ${p.alias}`}
                        onClick={() => navigate(`/patients/${p.id}`)}
                      >
                        <ChevronRight size={21} />
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {!filtered.length ? (
          <Empty
            title={patients.length ? 'Sin coincidencias' : 'Tu primer paciente, el primer paso'}
            action={
              !patients.length ? (
                <Button onClick={newPatient}>
                  <Plus size={18} />
                  Crear paciente
                </Button>
              ) : undefined
            }
          >
            {patients.length
              ? 'Prueba con otro término o cambia los filtros.'
              : 'Registra solo un código y un alias. Los demás datos son opcionales.'}
          </Empty>
        ) : (
          <div className="table-footer">
            {filtered.length} {filtered.length === 1 ? 'paciente' : 'pacientes'}
            <span>Datos de demostración · Uso en investigación</span>
          </div>
        )}
      </section>
      <p className="privacy-hint">
        <ShieldCheck size={17} /> Usa alias y códigos seudónimos. No registres datos personales
        innecesarios.
      </p>
    </>
  );
}

export function PatientForm({
  patient,
  close,
  saved,
}: {
  patient?: Patient;
  close: () => void;
  saved: (patient: Patient) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError('');
    const form = new FormData(e.currentTarget);
    const value = patientInput.safeParse({
      code: form.get('code'),
      alias: form.get('alias'),
      ageRange: form.get('ageRange'),
      context: form.get('context'),
      observations: form.get('observations'),
      difficulties: form.getAll('difficulties'),
      adaptations: form.getAll('adaptations'),
    });
    if (!value.success) {
      setError(value.error.issues[0]?.message ?? 'Revisa los datos.');
      return;
    }
    setBusy(true);
    try {
      const result = await api<Patient>(
        `/patients${patient ? `/${patient.id}` : ''}`,
        patient ? 'PUT' : 'POST',
        value.data satisfies PatientInput,
      );
      await saved(result);
      close();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      title={patient ? 'Editar paciente' : 'Nuevo paciente'}
      close={() => {
        if (!busy) close();
      }}
    >
      <form onSubmit={submit} className="patient-form">
        <p className="form-intro">
          Crea una ficha con la información mínima necesaria. Utiliza exclusivamente datos ficticios
          en este prototipo.
        </p>
        <div className="form-grid">
          <label>
            Código seudónimo *
            <input
              name="code"
              required
              minLength={2}
              maxLength={32}
              pattern="[A-Za-z0-9_\-]+"
              defaultValue={patient?.code}
              placeholder="TO-005"
            />
          </label>
          <label>
            Alias del paciente *
            <input
              name="alias"
              required
              minLength={2}
              maxLength={70}
              defaultValue={patient?.alias}
              placeholder="Alias de investigación"
            />
          </label>
          <label>
            Franja de edad
            <select name="ageRange" defaultValue={patient?.ageRange ?? 'No indicado'}>
              {['No indicado', '18–39', '40–59', '60–79', '80 o más'].map((a) => (
                <option key={a}>{a}</option>
              ))}
            </select>
          </label>
          <label>
            Contexto relevante
            <input
              name="context"
              maxLength={800}
              defaultValue={patient?.context}
              placeholder="Opcional · información mínima"
            />
          </label>
        </div>
        <fieldset>
          <legend>Dificultades observadas</legend>
          <p className="field-help">
            Marca solo las registradas por la terapeuta. No implican un diagnóstico.
          </p>
          <div className="check-grid">
            {difficultyKeys.map((key) => (
              <label className="check-option" key={key}>
                <input
                  type="checkbox"
                  name="difficulties"
                  value={key}
                  defaultChecked={patient?.difficulties.includes(key)}
                />
                {difficultyNames[key]}
              </label>
            ))}
          </div>
        </fieldset>
        <fieldset>
          <legend>Adaptaciones comunicativas autorizadas</legend>
          <p className="field-help">
            Su aplicación requiere compatibilidad con el futuro protocolo de la escala.
          </p>
          <div className="check-grid">
            {adaptations.map((a) => (
              <label className="check-option" key={a}>
                <input
                  type="checkbox"
                  name="adaptations"
                  value={a}
                  defaultChecked={patient?.adaptations.includes(a)}
                />
                {a}
              </label>
            ))}
          </div>
        </fieldset>
        <label>
          Observaciones de la terapeuta
          <textarea
            name="observations"
            rows={3}
            maxLength={2000}
            defaultValue={patient?.observations}
            placeholder="Observaciones relevantes para acompañar la sesión…"
          />
        </label>
        {error ? (
          <p role="alert" className="error-box">
            {error}
          </p>
        ) : null}
        <div className="modal-footer">
          <Button type="button" variant="secondary" disabled={busy} onClick={close}>
            Cancelar
          </Button>
          <Button type="submit" busy={busy}>
            {patient ? 'Guardar cambios' : 'Crear paciente'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

export function PatientDetail({
  patient,
  evaluations,
  edit,
  refresh,
  start,
}: {
  patient: Patient;
  evaluations: Evaluation[];
  edit: () => void;
  refresh: () => Promise<void>;
  start: () => void;
}) {
  const [tab, setTab] = useState('summary');
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const history = evaluations.filter((e) => e.patientId === patient.id);
  async function archive() {
    setBusy(true);
    try {
      await api(`/patients/${patient.id}/archive`, 'POST', { archived: !patient.archived });
      await refresh();
      setConfirm(false);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <button className="back-link" onClick={() => navigate('/patients')}>
        <ArrowLeft size={17} />
        Pacientes
      </button>
      <div className="profile-header">
        <Avatar name={patient.alias} large />
        <div>
          <p className="eyebrow">FICHA DEL PACIENTE</p>
          <h1>{patient.alias}</h1>
          <p>
            {patient.code} <span>·</span>{' '}
            {patient.ageRange === 'No indicado' ? 'Edad no indicada' : `${patient.ageRange} años`}{' '}
            <span>·</span>{' '}
            <span className={`badge ${patient.archived ? 'interrupted' : 'completed'}`}>
              {patient.archived ? 'Archivado' : 'Activo'}
            </span>
          </p>
        </div>
        <div className="profile-actions">
          <Button variant="secondary" onClick={edit}>
            <Pencil size={17} />
            Editar ficha
          </Button>
          <Button disabled={patient.archived} onClick={start}>
            <Play size={17} fill="currentColor" />
            Iniciar prueba
          </Button>
        </div>
      </div>
      <div className="tabs profile-tabs">
        <button className={tab === 'summary' ? 'active' : ''} onClick={() => setTab('summary')}>
          Resumen
        </button>
        <button className={tab === 'history' ? 'active' : ''} onClick={() => setTab('history')}>
          Historial de evaluaciones<span>{history.length}</span>
        </button>
      </div>
      {tab === 'summary' ? (
        <div className="profile-grid">
          <div>
            <section className="panel padded">
              <h2>Información general</h2>
              <dl className="info-grid">
                <div>
                  <dt>Código seudónimo</dt>
                  <dd>{patient.code}</dd>
                </div>
                <div>
                  <dt>Fecha de registro</dt>
                  <dd>{formatDate(patient.createdAt, true)}</dd>
                </div>
                <div className="wide">
                  <dt>Contexto relevante</dt>
                  <dd>{patient.context || 'Sin contexto registrado.'}</dd>
                </div>
              </dl>
            </section>
            <section className="panel padded">
              <h2>Comunicación y acompañamiento</h2>
              <p className="section-description">
                Información registrada para adaptar la interacción con respeto.
              </p>
              {patient.difficulties.length ? (
                <div className="difficulty-list">
                  {patient.difficulties.map((key) => {
                    const Icon = difficultyIcons[key];
                    return (
                      <div key={key}>
                        <span>
                          <Icon size={20} />
                        </span>
                        <strong>{difficultyNames[key]}</strong>
                        <small>Dificultad registrada</small>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <p className="muted">
                  No se han registrado dificultades. No se presupone ningún déficit.
                </p>
              )}
              <h3 className="subheading">Adaptaciones autorizadas</h3>
              {patient.adaptations.length ? (
                <div className="chips">
                  {patient.adaptations.map((a) => (
                    <span key={a}>{a}</span>
                  ))}
                </div>
              ) : (
                <p className="muted">Sin adaptaciones específicas registradas.</p>
              )}
              <p className="field-help">
                Cualquier adaptación debe respetar el protocolo de la escala.
              </p>
            </section>
            <section className="panel">
              <div className="panel-heading">
                <h2>Últimas evaluaciones</h2>
                <button className="text-link" onClick={() => setTab('history')}>
                  Ver historial
                </button>
              </div>
              {history.length ? (
                <EvaluationRows evaluations={history.slice(0, 3)} patients={[patient]} />
              ) : (
                <Empty title="Su recorrido empieza aquí">
                  Inicia una demostración para comprobar el flujo completo.
                </Empty>
              )}
            </section>
          </div>
          <aside>
            <section className="panel padded note-panel">
              <span className="note-icon">
                <ClipboardList size={23} />
              </span>
              <h2>Notas de la terapeuta</h2>
              <p className="pre-wrap">
                {patient.observations ||
                  'Todavía no hay observaciones. Puedes añadirlas al editar la ficha.'}
              </p>
              <Button variant="ghost" onClick={edit}>
                <Pencil size={16} />
                Editar observaciones
              </Button>
            </section>
            <div className="patient-care-note">
              <ShieldCheck size={23} />
              <h3>La terapeuta mantiene el control</h3>
              <p>El asistente no interpreta dificultades comunicativas como déficits cognitivos.</p>
            </div>
            <Button variant="ghost" className="archive-button" onClick={() => setConfirm(true)}>
              {patient.archived ? <RotateCcw size={17} /> : <Archive size={17} />}
              {patient.archived ? 'Restaurar paciente' : 'Archivar paciente'}
            </Button>
          </aside>
        </div>
      ) : (
        <section className="panel">
          <div className="panel-heading">
            <h2>Historial de evaluaciones</h2>
            <span className="muted">{history.length} registros</span>
          </div>
          {history.length ? (
            <EvaluationRows evaluations={history} patients={[patient]} />
          ) : (
            <Empty title="Aún no hay evaluaciones">
              Las sesiones finalizadas, canceladas o interrumpidas se conservan aquí.
            </Empty>
          )}
        </section>
      )}
      {confirm ? (
        <Modal
          title={patient.archived ? 'Restaurar paciente' : 'Archivar paciente'}
          close={() => {
            if (!busy) setConfirm(false);
          }}
        >
          <p>
            {patient.archived
              ? 'El paciente volverá al listado de activos.'
              : 'La ficha y su historial se conservarán. Podrás restaurar al paciente desde el filtro Archivados.'}
          </p>
          {error ? (
            <p role="alert" className="error-box">
              {error}
            </p>
          ) : null}
          <div className="modal-footer">
            <Button variant="secondary" onClick={() => setConfirm(false)} disabled={busy}>
              Volver
            </Button>
            <Button onClick={archive} busy={busy}>
              {patient.archived ? 'Restaurar' : 'Archivar'}
            </Button>
          </div>
        </Modal>
      ) : null}
    </>
  );
}

/** Numeric comparison of x.y.z versions (1.10.0 > 1.9.0). */
function compareVersions(a: string, b: string) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

export function StartEvaluation({
  patient,
  settings,
  close,
  started,
}: {
  patient: Patient;
  settings: Settings;
  close: () => void;
  started: (evaluation: Evaluation) => Promise<void>;
}) {
  const [storeTranscript, setStoreTranscript] = useState(settings.storeTranscripts);
  const recordingAllowed = settings.recordAudio !== false;
  const [recordAudio, setRecordAudio] = useState(recordingAllowed);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const voiceMode = useCapabilities()?.voiceAvailable === true;
  const [scales, setScales] = useState<{ id: string; title: string; version: string; protocolVersion?: string; mode: string }[]>([]);
  const [scaleId, setScaleId] = useState('technical-demo');
  const scaleTouched = useRef(false);
  useEffect(() => {
    api<typeof scales>('/scales')
      .then((list) => {
        const available = list.filter((x) => x.mode !== 'clinical');
        setScales(available);
        if (!scaleTouched.current) {
          // Several versions of a protocol may be offered; the newest one is preselected.
          const newest = available
            .filter((x) => x.mode === 'protocol')
            .sort((a, b) => compareVersions(b.protocolVersion ?? b.version, a.protocolVersion ?? a.version))[0];
          const preferred = newest ?? available[0];
          if (preferred) setScaleId(preferred.id);
        }
      })
      .catch(() => {});
  }, []);
  const isProtocol = scales.find((x) => x.id === scaleId)?.mode === 'protocol';
  async function start() {
    setBusy(true);
    try {
      const e = await api<Evaluation>('/evaluations', 'POST', {
        patientId: patient.id,
        scaleId,
        storeTranscript,
        recordAudio: voiceMode && recordAudio,
      });
      await started(e);
      close();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      title="Preparar evaluación"
      close={() => {
        if (!busy) close();
      }}
    >
      <div className="start-patient">
        <Avatar name={patient.alias} />
        <span>
          <strong>{patient.alias}</strong>
          <small>{patient.code}</small>
        </span>
      </div>
      <label>
        Prueba disponible
        <select
          aria-label="Prueba disponible"
          value={scaleId}
          onChange={(e) => {
            scaleTouched.current = true;
            setScaleId(e.target.value);
          }}
          disabled={scales.length < 2}
        >
          {scales.length ? (
            scales.map((x) => (
              <option key={x.id} value={x.id}>
                {x.title} · v{x.protocolVersion ?? x.version}
              </option>
            ))
          ) : (
            <option value="technical-demo">Demostración conversacional · v1.0.0</option>
          )}
        </select>
      </label>
      <div className="info-box">
        <strong>
          {isProtocol
            ? 'Recorrido guiado'
            : `${voiceMode ? 'Asistente conversacional' : 'Asistente simulado'} · Sin escala clínica`}
        </strong>
        <p>
          {voiceMode
            ? 'El micrófono permanece apagado hasta que pulses «Activar voz» dentro de la sesión.'
            : 'Prueba el intercambio de mensajes y los controles de sesión. No se capturará audio ni se generarán puntuaciones.'}
        </p>
      </div>
      <label className="check-option">
        <input
          type="checkbox"
          checked={storeTranscript}
          disabled={!settings.storeTranscripts}
          onChange={(e) => setStoreTranscript(e.target.checked)}
        />
        Conservar transcripción de esta evaluación
      </label>
      <p className="field-help">
        {settings.storeTranscripts
          ? 'Puedes desmarcarla: entonces solo se conservará el resultado estructurado. Utiliza datos ficticios.'
          : 'La conservación está desactivada en Configuración. La conversación se eliminará al cerrar la sesión.'}
      </p>
      {voiceMode ? (
        <>
          <label className="check-option">
            <input
              type="checkbox"
              checked={recordAudio}
              disabled={!recordingAllowed}
              onChange={(e) => setRecordAudio(e.target.checked)}
            />
            Grabar el audio de esta evaluación
          </label>
          <p className="field-help">
            {recordingAllowed
              ? 'Se graban la voz de la persona y la del asistente mientras la voz esté activa, para escucharlas después en la evaluación. Puedes desmarcarla.'
              : 'La grabación de audio está desactivada en Configuración.'}
          </p>
        </>
      ) : null}
      {error ? (
        <p className="error-box" role="alert">
          {error}
        </p>
      ) : null}
      <div className="modal-footer">
        <Button variant="secondary" disabled={busy} onClick={close}>
          Volver a la ficha
        </Button>
        <Button onClick={start} busy={busy}>
          <Play size={17} />
          Iniciar prueba
        </Button>
      </div>
    </Modal>
  );
}
