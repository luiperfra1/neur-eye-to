import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { ProtocolResultView } from './components/ProtocolResultView';
import { ClinicalReportView } from './components/ClinicalReportView';
import {
  ArrowLeft,
  BrainCircuit,
  Clock3,
  Send,
  Pause,
  Play,
  Square,
  WifiOff,
  RotateCcw,
  ShieldCheck,
  MessageSquare,
  Search,
  CircleAlert,
  X,
  OctagonPause,
  Download,
  FileSpreadsheet,
  Printer,
} from 'lucide-react';
import {
  labels,
  terminal,
  type AssistantState,
  type Evaluation,
  type Patient,
} from '../shared/domain';
import { api, duration, formatDate, navigate, publicUrl } from './api';
import {
  buildResultExportCsv,
  buildResultExportJson,
  downloadTextFile,
  exportFilename,
} from './protocolExport';
import { useConversationAudio } from './hooks/useConversationAudio';
import { useCapabilities } from './hooks/useCapabilities';
import { ProtocolTaskPanel } from './components/ProtocolTaskPanel';
import { VoiceControls } from './components/VoiceControls';
import { SessionRecordings } from './components/SessionRecordings';
import { Avatar, Badge, Button, Empty, EvaluationRows, Modal, PageTitle } from './components';

const stateLabels: Record<AssistantState, string> = {
  inactive: 'Inactivo',
  listening: 'Escuchando',
  processing: 'Procesando',
  speaking: 'Hablando',
  paused: 'En pausa',
  ended: 'Finalizado',
  error: 'Requiere atención',
  disconnected: 'Desconectado',
};
/** A patient turn in which the voice service heard another voice (a clinician in the room, for example). */
function OtherVoiceFlag({ speaker }: { speaker: 'other' | 'mixed' }) {
  return (
    <span
      className="message-flag message-voice"
      data-testid="message-other-voice"
      title="No cuenta en las medidas del habla del paciente. Se ha procesado igualmente como respuesta."
    >
      {speaker === 'other' ? 'Otra voz' : 'Incluye otra voz'}
    </span>
  );
}

export function History({
  evaluations,
  patients,
}: {
  evaluations: Evaluation[];
  patients: Patient[];
}) {
  const [filter, setFilter] = useState('all');
  const [query, setQuery] = useState('');
  const filtered = evaluations.filter(
    (e) =>
      (filter === 'all' || (filter === 'open' ? !terminal(e.status) : e.status === filter)) &&
      `${patients.find((p) => p.id === e.patientId)?.alias ?? e.patientAlias} ${e.patientCode} ${e.scaleTitle}`
        .toLowerCase()
        .includes(query.toLowerCase()),
  );
  return (
    <>
      <PageTitle
        eyebrow="TRAZABILIDAD Y SEGUIMIENTO"
        title="Evaluaciones"
        description="Cada sesión, su contexto y su recorrido, en un mismo lugar."
      />
      <section className="panel">
        <div className="list-toolbar">
          <div className="search-field">
            <Search size={20} />
            <input
              aria-label="Buscar evaluaciones"
              placeholder="Buscar por paciente, código o prueba…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          <label className="inline-label">
            Estado
            <select
              aria-label="Estado de evaluación"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            >
              <option value="all">Todos los estados</option>
              <option value="open">Abiertas</option>
              <option value="completed">Finalizadas</option>
              <option value="cancelled">Canceladas</option>
              <option value="interrupted">Interrumpidas</option>
            </select>
          </label>
        </div>
        {filtered.length ? (
          <EvaluationRows evaluations={filtered} patients={patients} />
        ) : (
          <Empty title="No hay evaluaciones para mostrar">
            Inicia una demostración desde la ficha de un paciente o ajusta los filtros.
          </Empty>
        )}
        <div className="table-footer">
          {filtered.length} registros
        </div>
      </section>
      <div className="info-box">
        <strong>Puntuación clínica no configurada</strong>
        <p>
          Este historial registra la actividad y los resultados estructurados del recorrido guiado;
          no genera puntuaciones clínicas validadas.
        </p>
      </div>
    </>
  );
}

type DetailTab = 'results' | 'conversation' | 'notes' | 'technical';
export function EvaluationDetail({
  id,
  patients,
  refresh,
}: {
  id: string;
  patients: Patient[];
  refresh: () => Promise<void>;
}) {
  const [evaluation, setEvaluation] = useState<Evaluation | null>(null);
  const [error, setError] = useState('');
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [olderSaved, setOlderSaved] = useState<import('../shared/domain').Message[]>([]);
  const [olderMore, setOlderMore] = useState<boolean | null>(null);
  const [tab, setTab] = useState<DetailTab | null>(null);
  async function loadOlderSaved() {
    const first = olderSaved[0] ?? evaluation?.messages[0];
    if (!first || busy) return;
    setBusy(true);
    try {
      const page = await api<{ messages: import('../shared/domain').Message[]; hasMore: boolean }>(
        `/evaluations/${id}/messages?before=${first.id}`,
      );
      setOlderSaved((old) => [...page.messages, ...old]);
      setOlderMore(page.hasMore);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'No se pudieron cargar los mensajes anteriores.');
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    let alive = true;
    api<Evaluation>(`/evaluations/${id}`)
      .then((e) => {
        if (alive) {
          setEvaluation(e);
          setNotes(e.notes);
        }
      })
      .catch((e) => {
        if (alive) setError(e.message);
      });
    return () => {
      alive = false;
    };
  }, [id]);
  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    setSaved(false);
    try {
      setEvaluation(await api<Evaluation>(`/evaluations/${id}/notes`, 'PUT', { notes }));
      await refresh();
      setSaved(true);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  if (!evaluation)
    return <p role={error ? 'alert' : 'status'}>{error || 'Cargando evaluación…'}</p>;
  const patient = patients.find((p) => p.id === evaluation.patientId);
  const result = evaluation.result;
  const messageCount = olderSaved.length + evaluation.messages.length;
  const tabs: Array<{ id: DetailTab; label: string }> = [
    { id: 'results', label: 'Resultados' },
    { id: 'conversation', label: evaluation.storeTranscript && messageCount ? `Conversación · ${messageCount} mensajes` : 'Conversación' },
    { id: 'notes', label: 'Observaciones de la terapeuta' },
    { id: 'technical', label: 'Datos técnicos' },
  ];
  const active = tab ?? (result || evaluation.protocolExecution ? 'results' : 'conversation');
  const exportAs = (kind: 'json' | 'csv') =>
    downloadTextFile(
      exportFilename(evaluation, kind),
      kind === 'json' ? buildResultExportJson(evaluation, result!) : buildResultExportCsv(evaluation, result!),
      kind === 'json' ? 'application/json;charset=utf-8' : 'text/csv;charset=utf-8',
    );
  // Arrow keys move between tabs, as in any tab list.
  const onTabKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    const i = tabs.findIndex((t) => t.id === active);
    const next = tabs[(i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length]!;
    setTab(next.id);
    document.getElementById(`detail-tab-${next.id}`)?.focus();
  };
  return (
    <>
      <button className="back-link" onClick={() => navigate('/evaluations')}>
        <ArrowLeft size={17} />
        Evaluaciones
      </button>
      <PageTitle
        eyebrow="INFORME DE LA SESIÓN"
        title={evaluation.scaleTitle}
        description={[
          `${patient?.alias ?? evaluation.patientAlias} · ${evaluation.patientCode}`,
          formatDate(evaluation.startedAt),
          `${duration(evaluation.durationSeconds)} activos`,
          `Terapeuta: ${evaluation.therapist}`,
        ].join(' · ')}
      >
        <Badge status={evaluation.status} />
        <div className="result-actions">
          <Button variant="ghost" onClick={() => navigate(`/patients/${evaluation.patientId}`)}>
            Ver ficha
          </Button>
          {result ? (
            <>
              <Button variant="ghost" type="button" onClick={() => window.print()}>
                <Printer size={16} />
                Imprimir
              </Button>
              <Button variant="secondary" type="button" onClick={() => exportAs('csv')}>
                <FileSpreadsheet size={16} />
                Exportar CSV
              </Button>
              <Button variant="secondary" type="button" onClick={() => exportAs('json')}>
                <Download size={16} />
                Exportar JSON
              </Button>
            </>
          ) : null}
        </div>
      </PageTitle>
      {evaluation.protocolExecution ? (
        <p className="report-disclaimer">
          <ShieldCheck size={17} aria-hidden="true" />
          <span>
            Sin validación clínica. Las observaciones son <strong>candidatas para revisión clínica</strong>: no son
            puntuaciones ni diagnóstico. Puntuación no configurada.
          </span>
        </p>
      ) : null}
      <div className="detail-tabs" role="tablist" aria-label="Secciones del informe" onKeyDown={onTabKey}>
        {tabs.map((t) => (
          <button
            key={t.id}
            id={`detail-tab-${t.id}`}
            type="button"
            role="tab"
            aria-selected={active === t.id}
            aria-controls={`detail-panel-${t.id}`}
            tabIndex={active === t.id ? 0 : -1}
            onClick={() => setTab(t.id)}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div
        className="detail-panel"
        role="tabpanel"
        id={`detail-panel-${active}`}
        aria-labelledby={`detail-tab-${active}`}
      >
        {active === 'results' ? (
          result ? (
            <>
              <ClinicalReportView evaluation={evaluation} changed={setEvaluation} />
              <ProtocolResultView result={result} />
            </>
          ) : (
            <section className="panel padded">
              <p>
                {evaluation.protocolExecution
                  ? 'Dato no disponible: esta evaluación se guardó sin resumen de resultado y no se pudo reconstruir. La ausencia de datos no es un resultado negativo.'
                  : 'La demostración no administra una escala ni genera puntuaciones.'}
              </p>
            </section>
          )
        ) : null}
        {active === 'conversation' ? (
          <section className="panel padded">
            <h2>Conversación de la sesión</h2>
            <SessionRecordings evaluation={evaluation} />
            {evaluation.storeTranscript ? (
              <div className="saved-messages">
                {evaluation.earlierMessages === 'stored' && olderMore !== false ? (
                  <button className="text-link" disabled={busy} onClick={() => void loadOlderSaved()}>
                    Cargar mensajes anteriores
                  </button>
                ) : null}
                {evaluation.messages.length ? (
                  [...olderSaved, ...evaluation.messages].map((m) => (
                    <div className={`saved-message ${m.role}`} key={m.id}>
                      <strong>{m.role === 'assistant' ? (evaluation.conversationMode === 'pipecat' ? 'Asistente conversacional' : 'Asistente simulado') : 'Paciente'}</strong>
                      <p>{m.text}</p>
                      {m.speaker ? <OtherVoiceFlag speaker={m.speaker} /> : null}
                      <small>{formatDate(m.at, true)}</small>
                    </div>
                  ))
                ) : (
                  <p className="muted">Sin mensajes almacenados.</p>
                )}
              </div>
            ) : (
              <div className="privacy-empty">
                <ShieldCheck size={26} />
                <p>
                  La conservación de transcripciones estaba desactivada.
                  <br />
                  No se ha almacenado el contenido de la conversación.
                </p>
              </div>
            )}
          </section>
        ) : null}
        {active === 'notes' ? (
          <section className="panel padded detail-notes">
            <h2>Observaciones de la terapeuta</h2>
            {terminal(evaluation.status) ? (
              <form onSubmit={save}>
                <label>
                  <span className="sr-only">Observaciones de la evaluación</span>
                  <textarea
                    rows={9}
                    maxLength={4000}
                    value={notes}
                    onChange={(e) => {
                      setNotes(e.target.value);
                      setSaved(false);
                    }}
                    placeholder="Anota incidencias técnicas u observaciones de esta evaluación…"
                  />
                </label>
                {error ? (
                  <p className="error-box" role="alert">
                    {error}
                  </p>
                ) : null}
                {saved ? (
                  <p className="success-message" role="status">
                    Observaciones guardadas.
                  </p>
                ) : null}
                <Button busy={busy} type="submit">
                  Guardar observaciones
                </Button>
              </form>
            ) : (
              <Button onClick={() => navigate(`/session/${id}`)}>Volver a la sesión</Button>
            )}
          </section>
        ) : null}
        {active === 'technical' ? (
          <section className="panel padded">
            <div className="detail-person">
              <Avatar name={patient?.alias ?? evaluation.patientAlias} />
              <div>
                <h2>{patient?.alias ?? evaluation.patientAlias}</h2>
                <p>{evaluation.patientCode}</p>
              </div>
            </div>
            <dl className="info-grid">
              <div>
                <dt>Terapeuta responsable</dt>
                <dd>{evaluation.therapist}</dd>
              </div>
              <div>
                <dt>Duración activa</dt>
                <dd>{duration(evaluation.durationSeconds)}</dd>
              </div>
              <div>
                <dt>Inicio</dt>
                <dd>{formatDate(evaluation.startedAt)}</dd>
              </div>
              <div>
                <dt>Cierre</dt>
                <dd>{evaluation.endedAt ? formatDate(evaluation.endedAt) : 'Sesión abierta'}</dd>
              </div>
              <div>
                <dt>Protocolo / prompts</dt>
                <dd>
                  {evaluation.protocolExecution
                    ? `${evaluation.scaleTitle} · v${evaluation.protocolExecution.definitionVersion} · Prompts ${evaluation.promptVersion} · Interacción ${evaluation.protocolExecution.interaction?.profile.version ?? '—'}`
                    : `Demo ${evaluation.scaleVersion} / ${evaluation.promptVersion}`}
                </dd>
              </div>
              <div>
                <dt>Estado</dt>
                <dd>{labels[evaluation.status]}</dd>
              </div>
              {result ? (
                <div className="wide">
                  <dt>Huella de la definición</dt>
                  <dd className="mono">{result.protocol.definitionHash}</dd>
                </div>
              ) : null}
              {result ? (
                <div>
                  <dt>Resumen generado</dt>
                  <dd>{formatDate(result.generatedAt)}</dd>
                </div>
              ) : null}
            </dl>
          </section>
        ) : null}
      </div>
    </>
  );
}

export function ActiveEvaluation({
  id,
  patients,
  refresh,
}: {
  id: string;
  patients: Patient[];
  refresh: () => Promise<void>;
}) {
  const [evaluation, setEvaluation] = useState<Evaluation | null>(null);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [text, setText] = useState('');
  const [now, setNow] = useState(Date.now());
  const [earlier, setEarlier] = useState<import('../shared/domain').Message[]>([]);
  const [earlierMore, setEarlierMore] = useState<boolean | null>(null);
  const [confirmation, setConfirmation] = useState<'complete' | 'cancel' | 'interrupt' | null>(
    null,
  );
  const lastUpdate = useRef(Date.now());
  const lastDuration = useRef<number | null>(null);
  const lastStatus = useRef<Evaluation['status'] | null>(null);
  const earlierRef = useRef<import('../shared/domain').Message[]>([]);
  earlierRef.current = earlier;
  const capabilities = useCapabilities();
  const [ttsDurationDelta, setTtsDurationDelta] = useState<number>(
    capabilities?.ttsDurationDelta ?? 0.25,
  );
  const [ttsPaceBusy, setTtsPaceBusy] = useState(false);
  const [relearning, setRelearning] = useState(false);
  useEffect(() => {
    if (typeof capabilities?.ttsDurationDelta === 'number') {
      setTtsDurationDelta(capabilities.ttsDurationDelta);
    }
  }, [capabilities?.ttsDurationDelta]);
  const updateTtsPace = useCallback(async (delta: number) => {
    setTtsPaceBusy(true);
    setError('');
    try {
      const updated = await api<{ durationDelta: number }>('/conversation/tts-pace', 'POST', {
        durationDelta: delta,
      });
      setTtsDurationDelta(updated.durationDelta);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'No se pudo cambiar el ritmo de la voz.');
    } finally {
      setTtsPaceBusy(false);
    }
  }, []);
  const voice = useConversationAudio(id, {
    onFatal: ({ pause }) => {
      if (pause) void control('pause');
    },
    record: evaluation?.recordAudio === true,
  });
  const voiceMode =
    capabilities?.voiceAvailable === true && evaluation?.conversationMode === 'pipecat';
  const conversationEnd = useRef<HTMLDivElement>(null);
  const pinnedToBottom = useRef(true);
  const [showJumpLatest, setShowJumpLatest] = useState(false);
  const acceptEvaluation = useCallback((next: Evaluation) => {
    setEvaluation((prev) => {
      if (prev && prev.revision > next.revision) return prev;
      // Preserve messages shifted out of the 200-message SSE window when earlier pages are open (F-10).
      if (prev && earlierRef.current.length > 0 && next.messages.length > 0) {
        const nextIds = new Set(next.messages.map((m) => m.id));
        const evicted: import('../shared/domain').Message[] = [];
        for (const m of prev.messages) {
          if (nextIds.has(m.id)) break;
          evicted.push(m);
        }
        if (evicted.length > 0) {
          setEarlier((old) => {
            const seen = new Set(old.map((m) => m.id));
            const extra = evicted.filter((m) => !seen.has(m.id));
            return extra.length ? [...old, ...extra] : old;
          });
        }
      }
      // Only reset the local sub-second timer anchor when durationSeconds or active status actually changes (F-15).
      if (lastDuration.current !== next.durationSeconds || lastStatus.current !== next.status) {
        lastDuration.current = next.durationSeconds;
        lastStatus.current = next.status;
        lastUpdate.current = Date.now();
      }
      return next;
    });
  }, []);
  useEffect(() => {
    let alive = true;
    let lastAuthProbe = 0;
    const accept = (e: Evaluation) => {
      if (alive) acceptEvaluation(e);
    };
    api<Evaluation>(`/evaluations/${id}`)
      .then(accept)
      .catch((e) => {
        if (alive) setError(e.message);
      });
    const source = new EventSource(publicUrl(`api/evaluations/${id}/events`));
    source.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data) as Evaluation;
        accept(data);
        setConnected(true);
        if (terminal(data.status)) {
          source.close();
          void refresh().catch(() => {});
        }
      } catch {
        setError('No se pudo interpretar un evento de la sesión.');
      }
    };
    source.onerror = () => {
      if (!alive) return;
      setConnected(false);
      // EventSource hides HTTP 401: probe /auth/status with backoff to detect expired sessions (F-11).
      const nowMs = Date.now();
      if (nowMs - lastAuthProbe < 3000) return;
      lastAuthProbe = nowMs;
      void api<{ configured: boolean; user: { id: string } | null }>('/auth/status')
        .then((status) => {
          if (alive && !status.user) {
            source.close();
            window.dispatchEvent(new Event('neur-eye-auth-expired'));
          }
        })
        .catch(() => {});
    };
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => {
      alive = false;
      source.close();
      clearInterval(tick);
    };
  }, [id, refresh, acceptEvaluation]);
  const voiceStopLocal = voice.stopLocal;
  const stoppedByState =
    !evaluation ||
    evaluation.status !== 'active' ||
    evaluation.assistantState === 'disconnected' ||
    !connected;
  useEffect(() => {
    // Without an active session and its control channel the microphone must not stay open.
    if (stoppedByState) voiceStopLocal();
  }, [stoppedByState, voiceStopLocal]);
  useEffect(() => {
    const container = conversationEnd.current?.parentElement;
    if (!container) return;
    if (pinnedToBottom.current) {
      container.scrollTop = container.scrollHeight;
      setShowJumpLatest(false);
    } else if (evaluation?.messages.length) {
      setShowJumpLatest(true);
    }
  }, [evaluation?.messages.length, evaluation?.assistantState]);
  useEffect(() => {
    const container = conversationEnd.current?.parentElement;
    if (!container) return;
    const observer = new ResizeObserver(() => {
      if (pinnedToBottom.current) container.scrollTop = container.scrollHeight;
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, [evaluation?.id]);
  function handleConversationScroll(el: HTMLDivElement) {
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
    pinnedToBottom.current = nearBottom;
    if (nearBottom) setShowJumpLatest(false);
  }
  function jumpToLatest() {
    const container = conversationEnd.current?.parentElement;
    pinnedToBottom.current = true;
    setShowJumpLatest(false);
    if (container) container.scrollTop = container.scrollHeight;
  }
  async function loadEarlier() {
    const first = earlier[0] ?? evaluation?.messages[0];
    if (!first || busy) return;
    setBusy(true);
    try {
      const page = await api<{ messages: import('../shared/domain').Message[]; hasMore: boolean }>(
        `/evaluations/${id}/messages?before=${first.id}`,
      );
      setEarlier((old) => {
        const seen = new Set(old.map((m) => m.id));
        return [...page.messages.filter((m) => !seen.has(m.id)), ...old];
      });
      setEarlierMore(page.hasMore);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'No se pudieron cargar los mensajes anteriores.');
    } finally {
      setBusy(false);
    }
  }
  async function control(action: string) {
    voice.stopLocal();
    setBusy(true);
    setError('');
    try {
      const e = await api<Evaluation>(`/evaluations/${id}/control`, 'POST', { action });
      acceptEvaluation(e);
      await refresh();
      setConfirmation(null);
      if (terminal(e.status)) navigate(`/evaluations/${id}`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function relearnVoice() {
    setRelearning(true);
    setError('');
    try {
      acceptEvaluation(await api<Evaluation>(`/evaluations/${id}/voice-profile`, 'POST', { action: 'relearn' }));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setRelearning(false);
    }
  }
  async function send(e: FormEvent) {
    e.preventDefault();
    if (!text.trim()) return;
    setBusy(true);
    setError('');
    try {
      const value = await api<Evaluation>(`/evaluations/${id}/messages`, 'POST', { text });
      acceptEvaluation(value);
      setText('');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  if (!evaluation)
    return <p role={error ? 'alert' : 'status'}>{error || 'Conectando con la sesión…'}</p>;
  if (terminal(evaluation.status))
    return (
      <section className="panel">
        <Empty
          title="La sesión ha finalizado"
          action={<Button onClick={() => navigate(`/evaluations/${id}`)}>Consultar detalle</Button>}
        >
          El asistente está detenido y el registro está disponible en el historial.
        </Empty>
      </section>
    );
  const patient = patients.find((p) => p.id === evaluation.patientId);
  const state = evaluation.assistantState;
  const elapsed =
    evaluation.durationSeconds +
    (evaluation.status === 'active'
      ? Math.max(0, Math.floor((now - lastUpdate.current) / 1000))
      : 0);
  const voiceNeedsMic =
    voiceMode && Boolean(evaluation.protocolExecution) && evaluation.captureState !== 'on';
  const canSend =
    connected && !busy && evaluation.status === 'active' && state === 'listening' && !voiceNeedsMic;
  const attention = evaluation.status === 'error' || state === 'disconnected';
  const assistantName = voiceMode ? 'Asistente conversacional' : 'Asistente simulado';
  const partial =
    voiceMode &&
    voice.partial &&
    !evaluation.messages.some((m) => m.role === 'assistant' && m.turnId === voice.partial?.turnId)
      ? voice.partial
      : null;
  return (
    <>
      <button className="back-link" onClick={() => navigate(`/patients/${evaluation.patientId}`)}>
        <ArrowLeft size={17} />
        Ficha del paciente
      </button>
      <PageTitle
        eyebrow="SESIÓN SUPERVISADA"
        title="Evaluación activa"
        description={`${patient?.alias ?? evaluation.patientAlias} · ${evaluation.patientCode} · Sesión supervisada`}
      >
        <span className="simulation-tag">
          <BrainCircuit size={17} />
          {assistantName}
        </span>
        <Badge status={evaluation.status} />
      </PageTitle>
      <div className="session-layout">
        <aside className="session-patient panel">
          <div className="session-person">
            <Avatar name={patient?.alias ?? evaluation.patientAlias} large />
            <h2>{patient?.alias ?? evaluation.patientAlias}</h2>
            <p>{evaluation.patientCode}</p>
          </div>
          <div className="session-info">
            <span className="eyebrow">PRUEBA ACTUAL</span>
            <strong>{evaluation.scaleTitle}</strong>
            <p>
              {evaluation.protocolExecution
                ? `Protocolo guiado · v${evaluation.protocolExecution.definitionVersion}`
                : 'Comprobación técnica del flujo. Sin protocolo clínico.'}
            </p>
          </div>
          <div className="session-info">
            <span className="eyebrow">ACOMPAÑAMIENTO</span>
            {patient?.adaptations.length ? (
              patient.adaptations.map((a) => (
                <p key={a} className="adaptation-item">
                  <ShieldCheck size={15} />
                  {a}
                </p>
              ))
            ) : (
              <p>Comunicación clara y respetuosa, sin adaptaciones específicas.</p>
            )}
          </div>
          <div className="session-info privacy-mini">
            <ShieldCheck size={20} />
            <p>
              {evaluation.storeTranscript
                ? 'Transcripción habilitada para esta sesión.'
                : 'Conversación temporal. Se elimina al cerrar la sesión.'}
            </p>
          </div>
        </aside>
        <div className="session-center">
        <section className="conversation-panel panel">
          <div className="conversation-heading">
            <div className="assistant-symbol">
              <BrainCircuit size={23} />
            </div>
            <div>
              <h2>Asistente NEUR-EYE TOS</h2>
              <p>
                {voiceMode
                  ? 'Prototipo de investigación · Texto y voz bajo supervisión'
                  : 'Modo demostración · Interacción por texto'}
              </p>
            </div>
            <span
              className={`connection-indicator ${connected ? 'online' : ''}`}
              title={connected ? 'Canal de eventos conectado' : 'Canal de eventos desconectado'}
              aria-label={connected ? 'Conectado' : 'Desconectado'}
            />
          </div>
          <div
            className="conversation"
            aria-label="Conversación de la sesión"
            role="log"
            aria-live="polite"
            aria-relevant="additions"
            onScroll={(e) => handleConversationScroll(e.currentTarget)}
          >
            {evaluation.earlierMessages === 'stored' && earlierMore !== false ? (
              <button className="text-link" disabled={busy} onClick={() => void loadEarlier()}>
                Cargar mensajes anteriores
              </button>
            ) : null}
            {evaluation.earlierMessages === 'discarded' ? (
              <p className="muted">
                Los mensajes anteriores ya no están disponibles: esta evaluación no conserva la transcripción y solo mantiene una ventana temporal.
              </p>
            ) : null}
            {(() => {
              const seen = new Set<string>();
              const combined: import('../shared/domain').Message[] = [];
              for (const m of [...earlier, ...evaluation.messages]) {
                if (seen.has(m.id)) continue;
                seen.add(m.id);
                combined.push(m);
              }
              return combined;
            })().map((m) => (
              <div key={m.id} className={`message ${m.role}`}>
                <span className="message-avatar">
                  {m.role === 'assistant' ? (
                    <BrainCircuit size={18} />
                  ) : (
                    <MessageSquare size={18} />
                  )}
                </span>
                <div>
                  <strong>
                    {m.role === 'assistant' ? assistantName : (patient?.alias ?? 'Paciente')}
                  </strong>
                  <div className="bubble">{m.text}</div>
                  {m.speaker ? <OtherVoiceFlag speaker={m.speaker} /> : null}
                  {m.role === 'assistant' && m.status === 'interrupted' ? (
                    <span className="message-flag" data-testid="message-interrupted">
                      Respuesta interrumpida
                    </span>
                  ) : m.audioFailure ? (
                    <span className="message-flag" data-testid="audio-failed">
                      Audio no entregado (
                      {{ tts: 'voz', connection: 'conexión', timeout: 'sin confirmación a tiempo', rejected: 'rechazado', not_confirmed: 'corte sin confirmar' }[m.audioFailure]}
                      ); el texto se conserva
                    </span>
                  ) : m.audioInterrupted ? (
                    <span className="message-flag" data-testid="audio-interrupted">
                      Audio interrumpido
                    </span>
                  ) : null}
                  <time>
                    {new Intl.DateTimeFormat('es-ES', {
                      hour: '2-digit',
                      minute: '2-digit',
                      timeZone: 'Europe/Madrid',
                    }).format(new Date(m.at))}
                  </time>
                </div>
              </div>
            ))}
            {partial ? (
              <div className="message assistant voice-partial" data-testid="assistant-partial">
                <span className="message-avatar">
                  <BrainCircuit size={18} />
                </span>
                <div>
                  <strong>{assistantName}</strong>
                  <div className="bubble">{partial.text}</div>
                </div>
              </div>
            ) : null}
            {['processing', 'speaking'].includes(state) ? (
              <div
                className="typing-indicator"
                aria-label={voiceMode ? 'Preparando respuesta' : 'Preparando respuesta simulada'}
              >
                <span />
                <span />
                <span />
              </div>
            ) : null}
            <div ref={conversationEnd} />
          </div>
          {showJumpLatest ? (
            <div className="scroll-latest">
              <button type="button" className="text-link" onClick={jumpToLatest}>
                Ir al último mensaje ↓
              </button>
            </div>
          ) : null}
          {!connected || attention ? (
            <div className="connection-warning" role="status">
              <WifiOff size={17} />
              <span>
                {!connected
                  ? 'Conexión perdida. El servidor pausa la interacción al perder el canal.'
                  : 'La interacción se ha detenido. Reconecta para continuar de forma supervisada.'}
              </span>
            </div>
          ) : null}
          {evaluation.status === 'paused' && !attention ? (
            <div className="paused-banner">
              <Pause size={17} />
              Sesión en pausa. El asistente está detenido.
            </div>
          ) : null}
          {voiceMode ? (
            <VoiceControls
              status={voice.status}
              issue={voice.issue}
              playing={voice.playing}
              audioBlocked={voice.audioBlocked}
              supported={voice.supported}
              disabled={busy || attention || !connected || evaluation.status !== 'active'}
              disabledReason="La voz solo se puede activar con la sesión en curso."
              micMuted={voice.micMuted}
              onToggleMicMute={voice.toggleMicMute}
              inputLevel={voice.inputLevel}
              inputState={voice.inputState}
              noiseSuppression={voice.noiseSuppression}
              onNoiseSuppressionChange={voice.setNoiseSuppression}
              ttsDurationDelta={ttsDurationDelta}
              ttsPaceBusy={ttsPaceBusy}
              onTtsDurationDeltaChange={(delta) => void updateTtsPace(delta)}
              onStart={() => void voice.start()}
              onStop={voice.stop}
              onResumeAudio={voice.resumeAudio}
              recording={voice.recording}
              recordingIssue={voice.recordingIssue}
              voiceProfile={evaluation.voiceProfile}
              onRelearnVoice={() => void relearnVoice()}
              relearnBusy={relearning || evaluation.status !== 'active'}
            />
          ) : null}
          <form className="message-form" onSubmit={send}>
            <label className="sr-only" htmlFor="patient-message">
              Mensaje del paciente
            </label>
            <input
              id="patient-message"
              maxLength={4000}
              placeholder={
                canSend
                  ? voiceMode && voice.status === 'live' && voice.micMuted
                    ? 'Micrófono silenciado · escribe aquí tu respuesta…'
                    : 'Escribe un mensaje para probar la interacción…'
                  : voiceNeedsMic
                    ? 'Activa la voz para iniciar o continuar el recorrido guiado…'
                    : 'La interacción está detenida o en proceso…'
              }
              value={text}
              onChange={(e) => setText(e.target.value)}
              disabled={!canSend}
            />
            <Button type="submit" disabled={!canSend || !text.trim()} aria-label="Enviar mensaje">
              <Send size={20} />
            </Button>
          </form>
          <p className="conversation-footnote">
            {voiceMode
              ? `${evaluation.protocolExecution ? 'Recorrido guiado de investigación, pendiente de validación clínica; puntuación no configurada.' : 'Prototipo de investigación sin protocolo clínico ni puntuación.'} El micrófono solo funciona mientras la voz está activada${evaluation.protocolExecution ? ' y puedes escribir cuando el asistente esté escuchando con la voz activa.' : ' y puedes escribir cuando el asistente esté escuchando.'}`
              : 'Sin micrófono ni grabación. «Escuchando» y «Hablando» representan estados simulados.'}
          </p>
        </section>
        {evaluation.protocolExecution ? (
            <ProtocolTaskPanel
              evaluationId={evaluation.id}
              revision={evaluation.revision}
              active={evaluation.status === 'active'}
              paused={evaluation.status === 'paused'}
              onError={setError}
            />
          ) : null}
        </div>
        <aside className="session-monitor">
          <section className="panel timer-card">
            <Clock3 size={21} />
            <p>Tiempo de sesión</p>
            <strong aria-label="Tiempo activo">{duration(elapsed)}</strong>
            <small>Tiempo activo · sin pausas</small>
          </section>
          <section className={`panel state-card state-${state}`}>
            <span className="eyebrow">ESTADO DEL ASISTENTE</span>
            <div className="state-orb">
              <BrainCircuit size={34} />
            </div>
            <h3 aria-live="polite">{stateLabels[state]}</h3>
            <span className="waveform" aria-hidden="true">
              {Array.from({ length: 15 }, (_, i) => (
                <i key={i} style={{ height: `${10 + (1 - Math.abs(7 - i) / 7) * 28}px` }} />
              ))}
            </span>
            <p>
              {state === 'listening'
                ? voiceMode
                  ? 'Listo para recibir texto o voz'
                  : 'Listo para recibir texto'
                : state === 'processing'
                  ? 'Preparando respuesta técnica'
                  : state === 'speaking'
                    ? voiceMode
                      ? 'Respondiendo al paciente'
                      : 'Mostrando respuesta simulada'
                    : 'Interacción detenida'}
            </p>
          </section>
          <div className="monitor-note">
            <ShieldCheck size={19} />
            <p>
              Sin puntuaciones.
              <br />
              Sin interpretación clínica.
              <br />
              Siempre bajo tu supervisión.
            </p>
          </div>
          <button
            className="text-link simulate-error"
            disabled={busy || evaluation.status !== 'active'}
            onClick={() => void control('simulate-error')}
          >
            <CircleAlert size={15} />
            Probar desconexión
          </button>
        </aside>
      </div>
      {error ? (
        <p role="alert" className="error-box">
          {error}
        </p>
      ) : null}
      {evaluation.continuityLost && !evaluation.closure ? (
        <p role="alert" className="protocol-alert" data-kind="technical">
          El servicio de voz se reinició y esta conversación no puede continuar ni reconectarse. Finalice la evaluación: quedará interrumpida, sin resultado confirmado.
        </p>
      ) : null}
      {evaluation.closure ? (
        <p role="alert" className="error-box">
          {evaluation.closure.state === 'pending' ? 'Cierre pendiente: ' : 'Cierre no confirmado: '}
          {evaluation.closure.message}
          {evaluation.closure.state === 'failed' && !['process_restart', 'service_restarted'].includes(evaluation.closure.cause ?? '')
            ? ' No se ha guardado ningún resultado confirmado todavía.'
            : ''}
          {evaluation.closure.state === 'failed' && evaluation.status !== 'interrupted' ? (
            <Button variant="secondary" busy={busy} disabled={busy} onClick={() => void control(evaluation.closure!.action)}>
              Reintentar cierre
            </Button>
          ) : null}
        </p>
      ) : null}
      <div className="session-controls">
        <div>
          <ShieldCheck size={18} />
          <span>Control de la terapeuta</span>
        </div>
        <div className="control-buttons">
          {attention ? (
            !evaluation.continuityLost ? (
              <Button
                variant="secondary"
                busy={busy}
                disabled={!connected || Boolean(evaluation.closure)}
                onClick={() => void control('reconnect')}
              >
                <RotateCcw size={19} />
                Reconectar
              </Button>
            ) : null
          ) : (
            <Button
              variant="secondary"
              busy={busy}
              disabled={!connected || Boolean(evaluation.closure)}
              onClick={() => void control(evaluation.status === 'paused' ? 'resume' : 'pause')}
            >
              {evaluation.status === 'paused' ? <Play size={19} /> : <Pause size={19} />}
              {evaluation.status === 'paused' ? 'Reanudar' : 'Pausar'}
            </Button>
          )}
          {evaluation.protocolExecution?.status === 'finished' ? (
            <span className="outline-pill">Recorrido completado · Pendiente de cierre</span>
          ) : null}
          <Button variant="danger" disabled={busy} onClick={() => setConfirmation('complete')}>
            <Square size={17} fill="currentColor" />
            {evaluation.protocolExecution?.status === 'finished'
              ? 'Finalizar y guardar evaluación'
              : 'Finalizar prueba'}
          </Button>
        </div>
      </div>
      <div className="session-other-actions">
        <button onClick={() => setConfirmation('interrupt')} disabled={busy}>
          <OctagonPause size={16} />
          Interrumpir sesión
        </button>
        <button onClick={() => setConfirmation('cancel')} disabled={busy}>
          <X size={16} />
          Cancelar evaluación
        </button>
      </div>
      {confirmation ? (
        <Modal
          title={
            confirmation === 'complete'
              ? 'Finalizar prueba'
              : confirmation === 'cancel'
                ? 'Cancelar evaluación'
                : 'Interrumpir sesión'
          }
          close={() => {
            if (!busy) setConfirmation(null);
          }}
        >
          <p>
            {confirmation === 'complete' && evaluation.protocolExecution && evaluation.protocolExecution.status !== 'finished' ? (
              <strong>La evaluación está incompleta: se guardará con un resultado parcial. </strong>
            ) : null}
            Se detendrá completamente el asistente y se cerrará la sesión. El registro quedará en el
            historial como{' '}
            {confirmation === 'complete'
              ? 'finalizado'
              : confirmation === 'cancel'
                ? 'cancelado'
                : 'interrumpido'}
            .
          </p>
          {!evaluation.storeTranscript ? (
            <p>La conversación temporal se eliminará al cerrar.</p>
          ) : null}
          {error ? (
            <p role="alert" className="error-box">
              {error}
            </p>
          ) : null}
          <div className="modal-footer">
            <Button variant="secondary" disabled={busy} onClick={() => setConfirmation(null)}>
              Volver a la sesión
            </Button>
            <Button variant="danger" busy={busy} onClick={() => void control(confirmation)}>
              Confirmar cierre
            </Button>
          </div>
        </Modal>
      ) : null}
    </>
  );
}
