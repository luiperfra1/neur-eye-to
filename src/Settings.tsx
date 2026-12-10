import { useEffect, useState, type FormEvent } from 'react';
import { ShieldCheck, LockKeyhole, BrainCircuit, Database, Check, FileText } from 'lucide-react';
import type { Scale, Settings as SettingsData, Audit } from '../shared/domain';
import { api, formatDate } from './api';
import { useCapabilities } from './hooks/useCapabilities';
import { Button, PageTitle } from './components';
import { LlmSettings } from './components/LlmSettings';

const MQTT_STATUS_LABELS: Record<'disabled' | 'connecting' | 'connected' | 'error', string> = {
  disabled: 'Desactivado',
  connecting: 'Conectando…',
  connected: 'Conectado',
  error: 'Error de conexión',
};

export function Settings({
  settings,
  refresh,
}: {
  settings: SettingsData;
  refresh: () => Promise<void>;
}) {
  const [transcripts, setTranscripts] = useState(settings.storeTranscripts);
  const [retention, setRetention] = useState(settings.retentionDays);
  const [recordAudio, setRecordAudio] = useState(settings.recordAudio !== false);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');
  const [audit, setAudit] = useState<Audit[]>([]);
  const [scales, setScales] = useState<Scale[]>([]);
  const capabilities = useCapabilities();
  const voiceMode = capabilities?.voiceAvailable === true;
  useEffect(() => {
    void api<Audit[]>('/audit')
      .then(setAudit)
      .catch((e) => setError(e.message));
    void api<Scale[]>('/scales')
      .then((list) => setScales(list.filter((x) => x.mode !== 'clinical')))
      .catch(() => {});
  }, []);
  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setSaved(false);
    setError('');
    try {
      await api('/settings', 'PUT', { storeTranscripts: transcripts, retentionDays: retention, recordAudio });
      await refresh();
      setAudit(await api<Audit[]>('/audit'));
      setSaved(true);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <PageTitle
        eyebrow="TU ENTORNO DE TRABAJO"
        title="Configuración"
        description="Privacidad, conservación y estado del prototipo."
      />
      <div className="settings-grid">
        <div>
          <section className="panel padded">
            <div className="section-icon-title">
              <ShieldCheck size={23} />
              <h2>Privacidad y conservación</h2>
            </div>
            <form onSubmit={save}>
              <div className="setting-row">
                <div>
                  <h3>Permitir conservar transcripciones</h3>
                  <p>
                    Habilita la opción en nuevas evaluaciones. Cada sesión requiere marcarla
                    expresamente.
                  </p>
                </div>
                <label className="switch">
                  <input
                    aria-label="Permitir conservar transcripciones"
                    type="checkbox"
                    checked={transcripts}
                    onChange={(e) => {
                      setTranscripts(e.target.checked);
                      setSaved(false);
                    }}
                  />
                  <span />
                </label>
              </div>
              <div className="setting-row">
                <div>
                  <h3>Permitir grabar el audio de las sesiones de voz</h3>
                  <p>
                    Al iniciar cada evaluación con voz aparece marcada la casilla «Grabar el audio»;
                    la terapeuta puede desmarcarla. Se graban la persona y el asistente.
                  </p>
                </div>
                <label className="switch">
                  <input
                    aria-label="Permitir grabar el audio de las sesiones de voz"
                    type="checkbox"
                    checked={recordAudio}
                    onChange={(e) => {
                      setRecordAudio(e.target.checked);
                      setSaved(false);
                    }}
                  />
                  <span />
                </label>
              </div>
              <label className="retention-label">
                Conservación de registros cerrados
                <select
                  value={retention ?? ''}
                  onChange={(e) => {
                    setRetention(e.target.value ? Number(e.target.value) : null);
                    setSaved(false);
                  }}
                >
                  <option value="">Indefinida</option>
                  {[1, 7, 30, 90, 180, 365].map((n) => (
                    <option value={n} key={n}>
                      {n} {n === 1 ? 'día' : 'días'}
                    </option>
                  ))}
                </select>
              </label>
              <p className="field-help">
                Por defecto, los datos se conservan indefinidamente. Con un plazo, al arrancar y
                cada hora se eliminan las evaluaciones cerradas anteriores a él y los pacientes
                archivados sin historial restante. Los pacientes activos permanecen. Las evaluaciones
                con informe clínico firmado se conservan siempre, con su paciente. El plazo también
                afecta a registros existentes.
              </p>
              <div className="info-box">
                <strong>{recordAudio ? 'Grabaciones de audio' : 'Sin grabaciones de audio'}</strong>
                <p>
                  {voiceMode
                    ? recordAudio
                      ? 'El micrófono solo se activa bajo tu control dentro de la sesión. Si la evaluación lo autoriza, el audio se guarda en el servidor junto a la base de datos y se escucha desde la pestaña «Conversación» de la evaluación; se conserva y se elimina con ella.'
                      : 'No se graba el audio: el micrófono solo se activa bajo tu control dentro de la sesión y el audio se procesa en tiempo real sin guardarse.'
                    : 'En modo simulado no se solicita acceso al micrófono ni se graba audio. La conversación sin conservación es temporal y se descarta al cerrar la sesión.'}
                </p>
              </div>
              {error ? (
                <p role="alert" className="error-box">
                  {error}
                </p>
              ) : null}
              <div className="settings-save">
                <Button type="submit" busy={busy}>
                  Guardar configuración
                </Button>
                {saved ? (
                  <span role="status" className="success-message">
                    <Check size={17} />
                    Cambios guardados
                  </span>
                ) : null}
              </div>
            </form>
          </section>
          {voiceMode ? <LlmSettings /> : null}
          <section className="panel">
            <div className="panel-heading">
              <div>
                <h2>Actividad y trazabilidad</h2>
                <p>Últimos 20 eventos · Sin contenido de las conversaciones</p>
              </div>
              <FileText size={22} />
            </div>
            <div className="audit-list">
              {audit.slice(0, 20).map((a) => (
                <div key={a.id}>
                  <span>{a.action}</span>
                  <time>{formatDate(a.at, true)}</time>
                </div>
              ))}
            </div>
          </section>
        </div>
        <aside>
          <section className="panel padded">
            <div className="section-icon-title">
              <BrainCircuit size={23} />
              <h2>Integración conversacional</h2>
            </div>
            <span className="simulation-tag">
              {voiceMode ? 'Servicio de voz (Pipecat)' : 'Adaptador simulado (Mock)'}
            </span>
            <p>
              {voiceMode
                ? `Conectado al servicio local de voz (${capabilities?.inputRate ?? 16000} Hz entrada / ${capabilities?.outputRate ?? 24000} Hz salida) y modelo conversacional bajo supervisión de la terapeuta.`
                : 'Sin proveedor de IA conectado. La integración externa está preparada mediante una interfaz independiente.'}
            </p>
            <dl className="stacked-info">
              <div>
                <dt>Modo conversacional</dt>
                <dd>{capabilities ? (voiceMode ? 'pipecat (voz y texto)' : 'mock (simulador por texto)') : 'Comprobando…'}</dd>
              </div>
              <div>
                <dt>Transporte MQTT</dt>
                <dd>
                  {capabilities?.mqtt ? (
                    <>
                      {MQTT_STATUS_LABELS[capabilities.mqtt.status]}
                      {capabilities.mqtt.enabled
                        ? ` · ${capabilities.mqtt.received ?? 0} recibidos (${capabilities.mqtt.processed ?? 0} procesados)`
                        : ''}
                      {capabilities.mqtt.processingEnabled
                        ? ' · procesamiento de eventos activo'
                        : ' · procesamiento de eventos desactivado'}
                    </>
                  ) : (
                    'Desactivado'
                  )}
                </dd>
              </div>
              <div>
                <dt>Protocolos y pruebas cargadas</dt>
                <dd>
                  {scales.length ? (
                    <ul className="settings-scale-list">
                      {scales.map((s) => (
                        <li key={s.id}>
                          <strong>{s.title}</strong> · v{s.protocolVersion ?? s.version}
                          {s.mode === 'protocol'
                            ? ` · ${s.strictMode === false ? 'Conversación natural (strictMode: false)' : 'Modo estricto (strictMode: true)'}`
                            : ' · Simulación'}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    'Demostración técnica v1.0.0'
                  )}
                </dd>
              </div>
              <div>
                <dt>Prompts</dt>
                <dd>Cinco módulos · versión 1.1.0</dd>
              </div>
              <div>
                <dt>Puntuaciones clínicas</dt>
                <dd>No habilitadas</dd>
              </div>
            </dl>
          </section>
          <section className="panel padded">
            <div className="section-icon-title">
              <Database size={22} />
              <h2>Datos en este equipo</h2>
            </div>
            <p>Persistencia SQLite local y acceso mediante una cuenta de terapeuta.</p>
            <p className="field-help">
              Sin cifrado de la base de datos en esta versión. Utiliza exclusivamente datos
              ficticios.
            </p>
          </section>
          <div className="patient-care-note">
            <LockKeyhole size={23} />
            <h3>Prototipo de investigación</h3>
            <p>
              Pendiente de validación clínica y de seguridad. No es una herramienta diagnóstica
              validada.
            </p>
          </div>
        </aside>
      </div>
    </>
  );
}
