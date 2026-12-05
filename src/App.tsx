import { useCallback, useEffect, useState } from 'react';
import {
  LayoutDashboard,
  UsersRound,
  ClipboardList,
  Settings2,
  LogOut,
  Menu,
  X,
  ChevronRight,
  ShieldCheck,
  CircleHelp,
  Activity,
} from 'lucide-react';
import type { Evaluation, Patient, Settings as SettingsData, User } from '../shared/domain';
import { terminal } from '../shared/domain';
import { api, ApiError, navigate } from './api';
import { VOICE_STOP_EVENT } from './hooks/useConversationAudio';
import { resetCapabilitiesCache } from './hooks/useCapabilities';
import { Avatar, Brand, Button, Empty } from './components';
import { AuthScreen } from './Auth';
import { Dashboard } from './Dashboard';
import { Patients, PatientForm, PatientDetail, StartEvaluation } from './Patients';
import { ActiveEvaluation, EvaluationDetail, History } from './Evaluations';
import { Settings } from './Settings';

type Data = { patients: Patient[]; evaluations: Evaluation[]; settings: SettingsData };
const navItems = [
  { to: '/', title: 'Inicio', icon: LayoutDashboard },
  { to: '/patients', title: 'Pacientes', icon: UsersRound },
  { to: '/evaluations', title: 'Evaluaciones', icon: ClipboardList },
  { to: '/settings', title: 'Configuración', icon: Settings2 },
];
export default function App() {
  const [auth, setAuth] = useState<{ configured: boolean; user: User | null } | null>(null);
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState('');
  const [route, setRoute] = useState(window.location.hash.slice(1) || '/');
  const [menu, setMenu] = useState(false);
  const [form, setForm] = useState<Patient | 'new' | null>(null);
  const [startPatient, setStartPatient] = useState<Patient | null>(null);
  const [busy, setBusy] = useState(false);
  const [help, setHelp] = useState(false);
  const [compactNav, setCompactNav] = useState(window.matchMedia('(max-width: 1000px)').matches);
  useEffect(() => {
    const expired = () => {
      setAuth({ configured: true, user: null });
      setData(null);
      setMenu(false);
    };
    window.addEventListener('neur-eye-auth-expired', expired);
    return () => window.removeEventListener('neur-eye-auth-expired', expired);
  }, []);
  useEffect(() => {
    const media = window.matchMedia('(max-width: 1000px)');
    const changed = () => {
      setCompactNav(media.matches);
      setMenu(false);
    };
    media.addEventListener('change', changed);
    return () => media.removeEventListener('change', changed);
  }, []);
  useEffect(() => {
    const closeMenu = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenu(false);
    };
    window.addEventListener('keydown', closeMenu);
    return () => window.removeEventListener('keydown', closeMenu);
  }, []);
  useEffect(() => {
    document.getElementById('main-content')?.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }, [route, auth?.user]);
  const refresh = useCallback(async () => {
    try {
      const [patients, evaluations, settings] = await Promise.all([
        api<Patient[]>('/patients'),
        api<Evaluation[]>('/evaluations'),
        api<SettingsData>('/settings'),
      ]);
      setData({ patients, evaluations, settings });
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        setAuth({ configured: true, user: null });
        setData(null);
      }
      throw e;
    }
  }, []);
  useEffect(() => {
    void api<{ configured: boolean; user: User | null }>('/auth/status')
      .then(setAuth)
      .catch((e) => setError(e.message));
  }, []);
  useEffect(() => {
    if (auth?.user) void refresh().catch((e) => setError(e.message));
  }, [auth?.user, refresh]);
  useEffect(() => {
    const changed = () => {
      setRoute(window.location.hash.slice(1) || '/');
      setMenu(false);
      window.scrollTo(0, 0);
    };
    window.addEventListener('hashchange', changed);
    return () => window.removeEventListener('hashchange', changed);
  }, []);
  const section = route.startsWith('/patients')
    ? 'Pacientes'
    : route.startsWith('/evaluations') || route.startsWith('/session')
      ? 'Evaluaciones'
      : route.startsWith('/settings')
        ? 'Configuración'
        : 'Inicio';
  useEffect(() => {
    document.title = `${section} · NEUR-EYE TOS`;
  }, [section]);
  async function seed() {
    setBusy(true);
    setError('');
    try {
      await api('/demo/seed', 'POST', {});
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function logout() {
    // Microphone, sockets and playback close locally before the server is asked to end the session.
    const pending: Promise<void>[] = [];
    window.dispatchEvent(new CustomEvent(VOICE_STOP_EVENT, { detail: { pending } }));
    setBusy(true);
    try {
      await Promise.allSettled(pending);
      await api('/auth/logout', 'POST', {});
      resetCapabilitiesCache();
      setAuth({ configured: true, user: null });
      setData(null);
      navigate('/');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  if (!auth)
    return (
      <main className="loading-screen">
        <Brand />
        <p role={error ? 'alert' : 'status'}>{error || 'Preparando tu espacio…'}</p>
        {error ? <Button onClick={() => window.location.reload()}>Reintentar</Button> : null}
      </main>
    );
  if (!auth.user)
    return (
      <AuthScreen
        configured={auth.configured}
        onUser={(user) => {
          resetCapabilitiesCache();
          setAuth({ configured: true, user });
          setError('');
        }}
      />
    );
  const activeEvaluation = data?.evaluations.find((e) => !terminal(e.status));
  const id = route.split('/')[2] ?? '';
  const patient = data?.patients.find((p) => p.id === id);
  return (
    <div className="app-shell">
      <a
        className="skip-link"
        href="#main-content"
        onClick={(e) => {
          e.preventDefault();
          document.getElementById('main-content')?.focus();
        }}
      >
        Saltar al contenido
      </a>
      {menu ? <div className="menu-backdrop" onClick={() => setMenu(false)} /> : null}
      <aside className={`sidebar ${menu ? 'open' : ''}`} inert={compactNav && !menu}>
        <Brand />
        <button
          className="close-menu icon-button"
          aria-label="Cerrar navegación"
          onClick={() => setMenu(false)}
        >
          <X />
        </button>
        <div className="workspace-label">ESPACIO DE TRABAJO</div>
        <nav aria-label="Navegación principal">
          {navItems.map((n) => (
            <button
              key={n.to}
              onClick={() => navigate(n.to)}
              className={
                (
                  n.to === '/'
                    ? route === '/'
                    : route.startsWith(n.to) ||
                      (n.to === '/evaluations' && route.startsWith('/session'))
                )
                  ? 'nav-item active'
                  : 'nav-item'
              }
              aria-current={
                (n.to === '/' ? route === '/' : route.startsWith(n.to)) ? 'page' : undefined
              }
            >
              <n.icon size={21} />
              <span>{n.title}</span>
              {n.to === '/patients' && data?.patients.length ? (
                <small>{data.patients.filter((p) => !p.archived).length}</small>
              ) : null}
            </button>
          ))}
        </nav>
        {activeEvaluation ? (
          <button
            className="active-session-link"
            onClick={() => navigate(`/session/${activeEvaluation.id}`)}
          >
            <Activity size={20} />
            <span>
              Sesión abierta<small>Volver a los controles</small>
            </span>
            <ChevronRight size={17} />
          </button>
        ) : null}
        <div className="sidebar-bottom">
          <div className="sidebar-research">
            <span>
              <ShieldCheck size={18} />
              Entorno de investigación
            </span>
            <p>La atención sigue siendo humana.</p>
            <small>Prototipo · v0.1.0</small>
          </div>
          <button className="help-button" onClick={() => setHelp(!help)}>
            <CircleHelp size={18} />
            Acerca del prototipo
          </button>
          <div className="sidebar-user">
            <Avatar name={auth.user.name} />
            <span>
              <strong>{auth.user.name}</strong>
              <small>Terapeuta ocupacional</small>
            </span>
            <button
              aria-label="Cerrar sesión"
              className="icon-button"
              disabled={busy}
              onClick={() => void logout()}
            >
              <LogOut size={18} />
            </button>
          </div>
        </div>
      </aside>
      <div className="app-content">
        <header className="topbar">
          <div>
            <button
              className="icon-button menu-button"
              aria-label="Abrir navegación"
              onClick={() => setMenu(true)}
            >
              <Menu size={23} />
            </button>
            <span className="topbar-project">NEUR-EYE TOS</span>
            <ChevronRight size={14} />
            <span>{section}</span>
          </div>
          <div>
            <span className="top-date">
              {new Intl.DateTimeFormat('es-ES', {
                weekday: 'long',
                day: 'numeric',
                month: 'long',
                timeZone: 'Europe/Madrid',
              }).format(new Date())}
            </span>
            <span className="topbar-divider" />
            <Avatar name={auth.user.name} />
          </div>
        </header>
        <main
          id="main-content"
          className={route.startsWith('/session') ? 'main-content session-page' : 'main-content'}
          tabIndex={-1}
        >
          {error ? (
            <div className="global-error" role="alert">
              <span>{error}</span>
              <button
                aria-label="Cerrar aviso"
                className="icon-button"
                onClick={() => setError('')}
              >
                <X size={18} />
              </button>
            </div>
          ) : null}
          {help ? (
            <div className="info-box">
              <strong>NEUR-EYE TOS · Universidad de Sevilla</strong>
              <p>
                Prototipo de investigación pendiente de validación clínica y de seguridad. Crea un
                paciente ficticio, abre su ficha e inicia una evaluación guiada o de demostración.
                El micrófono solo se activa cuando lo habilitas en sesión y no se generan
                puntuaciones clínicas validadas. Al cerrar sesión se interrumpe cualquier evaluación
                abierta.
              </p>
              <button className="text-link" onClick={() => setHelp(false)}>
                Cerrar información
              </button>
            </div>
          ) : null}
          {!data ? (
            <p role="status">Cargando tu espacio de trabajo…</p>
          ) : route === '/' ? (
            <Dashboard
              {...data}
              user={auth.user}
              newPatient={() => setForm('new')}
              seed={() => void seed()}
              busy={busy}
            />
          ) : route === '/patients' ? (
            <Patients {...data} newPatient={() => setForm('new')} />
          ) : route.startsWith('/patients/') && patient ? (
            <PatientDetail
              patient={patient}
              evaluations={data.evaluations}
              edit={() => setForm(patient)}
              refresh={refresh}
              start={() => setStartPatient(patient)}
            />
          ) : route === '/evaluations' ? (
            <History {...data} />
          ) : route.startsWith('/evaluations/') ? (
            <EvaluationDetail key={id} id={id} patients={data.patients} refresh={refresh} />
          ) : route.startsWith('/session/') ? (
            <ActiveEvaluation key={id} id={id} patients={data.patients} refresh={refresh} />
          ) : route === '/settings' ? (
            <Settings settings={data.settings} refresh={refresh} />
          ) : (
            <Empty
              title="No encontramos esta página"
              action={<Button onClick={() => navigate('/')}>Volver al inicio</Button>}
            >
              Comprueba la dirección o vuelve a tu espacio de trabajo.
            </Empty>
          )}
        </main>
        <footer className="app-footer">
          <span>
            NEUR-EYE TOS <span>·</span> Terapia ocupacional
          </span>
          <span>Prototipo de investigación · Pendiente de validación clínica y de seguridad</span>
        </footer>
      </div>
      {form ? (
        <PatientForm
          patient={form === 'new' ? undefined : form}
          close={() => setForm(null)}
          saved={async (p) => {
            await refresh();
            navigate(`/patients/${p.id}`);
          }}
        />
      ) : null}
      {startPatient && data ? (
        <StartEvaluation
          patient={startPatient}
          settings={data.settings}
          close={() => setStartPatient(null)}
          started={async (e) => {
            await refresh();
            navigate(`/session/${e.id}`);
          }}
        />
      ) : null}
    </div>
  );
}
