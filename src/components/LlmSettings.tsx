import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Cpu } from 'lucide-react';
import { OLLAMA_MODEL, type LlmStatus } from '../../shared/llm';
import { api } from '../api';
import { Button } from '../components';

const RUNNING = new Set(['checking', 'pulling', 'switching']);
const OTHER = '__other__';
const providerName = (p: string) => (p === 'gemini' ? 'Gemini (Google)' : 'Modelo local (Ollama)');

/** Conversation model of the voice service: Gemini or a local Ollama model, installed on demand. */
export function LlmSettings() {
  const [status, setStatus] = useState<LlmStatus | null>(null);
  const [provider, setProvider] = useState<'gemini' | 'ollama'>('ollama');
  const [choice, setChoice] = useState('');
  const [other, setOther] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const touched = useRef(false);

  const load = useCallback(async () => {
    try {
      const next = await api<LlmStatus>('/conversation/llm');
      setStatus(next);
      if (!touched.current) {
        setProvider(next.active.provider === 'gemini' ? 'gemini' : 'ollama');
        setChoice(next.localModel);
      }
      return next;
    } catch (e) {
      setError((e as Error).message);
      return null;
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  // While a model is checked, downloaded or switched, the status is read again every second and a half.
  const running = status ? RUNNING.has(status.job.state) : false;
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => void load(), 1500);
    return () => window.clearInterval(timer);
  }, [running, load]);

  const models = status ? [...new Set([status.localModel, ...(status.installed ?? [])])].sort() : [];
  const model = choice === OTHER ? other.trim() : choice;
  const valid = OLLAMA_MODEL.test(model);
  const installed = (name: string) => (status?.installed ?? []).some((m) => m === name || m === `${name}:latest`);

  function pick(next: 'gemini' | 'ollama') {
    touched.current = true;
    setProvider(next);
  }

  async function apply(e: FormEvent) {
    e.preventDefault();
    if (!valid) return setError('Escribe un nombre de modelo de Ollama válido, por ejemplo qwen3.5:9b.');
    setBusy(true);
    setError('');
    try {
      setStatus(await api<LlmStatus>('/conversation/llm', 'PUT', { provider, ollamaModel: model }));
      touched.current = false;
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (!status)
    return (
      <section className="panel padded llm-settings">
        <div className="section-icon-title">
          <Cpu size={23} />
          <h2>Modelo de lenguaje</h2>
        </div>
        {error ? <p className="error-box" role="alert">{error}</p> : <p className="muted">Consultando el servicio de voz…</p>}
      </section>
    );

  const job = status.job;
  return (
    <section className="panel padded llm-settings" aria-labelledby="llm-title">
      <div className="section-icon-title">
        <Cpu size={23} />
        <h2 id="llm-title">Modelo de lenguaje</h2>
      </div>
      <p className="llm-active" data-testid="llm-active">
        En uso: <strong>{providerName(status.active.provider)}</strong> · {status.active.model}
        {status.geminiPausedSecs ? ` · Gemini en pausa ${status.geminiPausedSecs} s tras un fallo` : ''}
      </p>
      <form onSubmit={apply}>
        <fieldset disabled={running || busy}>
          <legend>Quién conduce la conversación</legend>
          <div className="check-grid">
            <label className="check-option">
              <input type="radio" name="llm-provider" checked={provider === 'ollama'} onChange={() => pick('ollama')} />
              Modelo local (Ollama): nada sale del servidor
            </label>
            <label className="check-option">
              <input
                type="radio"
                name="llm-provider"
                checked={provider === 'gemini'}
                disabled={!status.gemini.available}
                onChange={() => pick('gemini')}
              />
              Gemini ({status.gemini.model}): las frases van a Google
            </label>
          </div>
          {!status.gemini.available ? (
            <p className="field-help">Para usar Gemini hace falta una GEMINI_API_KEY válida en el .env del servicio de voz.</p>
          ) : provider === 'gemini' ? (
            <p className="field-help">Solo con datos ficticios. Si Gemini falla durante una sesión, responde el modelo local.</p>
          ) : null}
          <label>
            Modelo local {provider === 'gemini' ? '(respaldo de Gemini y redacción de informes)' : ''}
            <select
              value={choice}
              onChange={(e) => {
                touched.current = true;
                setChoice(e.target.value);
              }}
            >
              {models.map((m) => (
                <option key={m} value={m}>
                  {m}
                  {installed(m) ? '' : ' · no instalado'}
                </option>
              ))}
              <option value={OTHER}>Otro modelo de Ollama…</option>
            </select>
          </label>
          {choice === OTHER ? (
            <label>
              Nombre del modelo en Ollama
              <input value={other} onChange={(e) => setOther(e.target.value)} placeholder="por ejemplo, qwen3.5:9b o llama3.2" maxLength={180} />
            </label>
          ) : null}
          {status.ollamaReachable ? (
            model && valid && !installed(model) ? (
              <p className="field-help">Este modelo no está instalado: se descargará en Ollama al aplicar (puede tardar varios minutos).</p>
            ) : null
          ) : (
            <p className="field-help">Ollama no responde en el servidor: no se pueden instalar ni usar modelos locales.</p>
          )}
        </fieldset>
        {running ? (
          <div className="llm-job" role="status" aria-live="polite">
            <span>
              {job.state === 'pulling' ? `Descargando ${job.model}` : job.state === 'switching' ? 'Activando el modelo' : 'Comprobando Ollama'}
              {job.percent !== null ? ` · ${job.percent} %` : ''}
            </span>
            <div className="llm-progress" aria-hidden="true">
              <div style={{ width: `${job.percent ?? 5}%` }} />
            </div>
            <small className="muted">{job.status}</small>
          </div>
        ) : null}
        {job.state === 'error' && job.error ? (
          <p className="error-box" role="alert">
            No se pudo cambiar el modelo: {job.error}. Sigue en uso el anterior.
          </p>
        ) : null}
        {job.state === 'idle' && job.warning ? <p className="report-note">{job.warning}</p> : null}
        {error ? (
          <p className="error-box" role="alert">
            {error}
          </p>
        ) : null}
        <div className="settings-save">
          <Button type="submit" busy={busy} disabled={running}>
            Aplicar modelo
          </Button>
        </div>
        <p className="field-help">
          El cambio se aplica al momento a las sesiones nuevas (no con una evaluación en curso) y se mantiene aunque se reinicie el servicio.
        </p>
      </form>
    </section>
  );
}
