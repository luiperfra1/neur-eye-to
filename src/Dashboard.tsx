import {
  UsersRound,
  ClipboardCheck,
  Activity,
  Plus,
  Play,
  BrainCircuit,
  ShieldCheck,
  Clock3,
  Sparkles,
} from 'lucide-react';
import type { Patient, Evaluation, User } from '../shared/domain';
import { navigate } from './api';
import { useCapabilities } from './hooks/useCapabilities';
import { Avatar, Button, Empty, EvaluationRows, PageTitle, PanelLink } from './components';

export function Dashboard({
  patients,
  evaluations,
  user,
  newPatient,
  seed,
  busy,
}: {
  patients: Patient[];
  evaluations: Evaluation[];
  user: User;
  newPatient: () => void;
  seed: () => void;
  busy: boolean;
}) {
  const active = patients.filter((p) => !p.archived);
  const recent = evaluations.filter((e) => Date.parse(e.startedAt) > Date.now() - 30 * 86400000);
  const finished = evaluations.filter((e) => e.status === 'completed');
  const voiceMode = useCapabilities()?.voiceAvailable === true;
  const stats = [
    {
      icon: UsersRound,
      value: active.length,
      title: 'Pacientes activos',
      foot: `${patients.filter((p) => p.archived).length} archivados`,
      color: 'teal',
    },
    {
      icon: ClipboardCheck,
      value: recent.length,
      title: 'Evaluaciones',
      foot: 'En los últimos 30 días',
      color: 'blue',
    },
    {
      icon: Activity,
      value: finished.length,
      title: 'Sesiones finalizadas',
      foot: 'Evaluaciones completadas',
      color: 'amber',
    },
  ];
  return (
    <>
      <PageTitle
        eyebrow="PANEL DE TRABAJO"
        title={`Hola, ${user.name.split(' ')[0]}.`}
        description="Cada pequeño avance empieza con una buena atención."
      >
        <Button variant="secondary" onClick={newPatient}>
          <Plus size={18} />
          Nuevo paciente
        </Button>
      </PageTitle>
      <section className="welcome-card">
        <div>
          <span className="welcome-kicker">
            <span /> TU APOYO EN CADA EVALUACIÓN
          </span>
          <h2>
            La persona, en el centro.
            <br />
            <span>La tecnología, a tu lado.</span>
          </h2>
          <p>
            Gestiona tus pacientes y acompaña cada sesión
            <br className="desktop-break" /> desde un mismo espacio, a tu ritmo.
          </p>
          <Button onClick={() => navigate('/patients')}>
            <Play size={16} fill="currentColor" />
            Preparar una evaluación
          </Button>
        </div>
        <div className="hero-art" aria-hidden="true">
          <div className="orbit o1" />
          <div className="orbit o2" />
          <div className="orbit o3" />
          <div className="brain-disc">
            <BrainCircuit size={78} strokeWidth={1.2} />
          </div>
          <span className="floating-label">
            <Sparkles size={16} />
            Asistencia conversacional
          </span>
          <span className="hero-dot d1" />
          <span className="hero-dot d2" />
        </div>
        <span className="hero-watermark">NEUR-EYE</span>
      </section>
      <div className="stats-grid">
        {stats.map((s) => (
          <section className="stat-card" key={s.title}>
            <span className={`stat-icon ${s.color}`}>
              <s.icon size={23} />
            </span>
            <div>
              <p>{s.title}</p>
              <strong>{s.value.toString().padStart(2, '0')}</strong>
            </div>
            <small>{s.foot}</small>
          </section>
        ))}
      </div>
      <div className="dashboard-grid">
        <section className="panel">
          <div className="panel-heading">
            <div>
              <h2>Evaluaciones recientes</h2>
              <p>La actividad de tu espacio de trabajo</p>
            </div>
            <PanelLink to="/evaluations">Ver todas</PanelLink>
          </div>
          {evaluations.length ? (
            <EvaluationRows evaluations={evaluations.slice(0, 4)} patients={patients} />
          ) : (
            <Empty
              title="Todo preparado para comenzar"
              action={
                <Button variant="secondary" onClick={() => navigate('/patients')}>
                  Ver pacientes
                </Button>
              }
            >
              Las sesiones aparecerán aquí cuando inicies tu primera demostración.
            </Empty>
          )}
        </section>
        <section className="panel patient-shortlist">
          <div className="panel-heading">
            <div>
              <h2>Tus pacientes</h2>
              <p>Continúa desde su ficha</p>
            </div>
            <PanelLink to="/patients">Ver todos</PanelLink>
          </div>
          {active.length ? (
            active.slice(0, 4).map((p) => (
              <button
                className="short-patient"
                key={p.id}
                onClick={() => navigate(`/patients/${p.id}`)}
              >
                <Avatar name={p.alias} />
                <span>
                  <strong>{p.alias}</strong>
                  <small>
                    {p.code} ·{' '}
                    {p.ageRange === 'No indicado' ? 'Edad no indicada' : `${p.ageRange} años`}
                  </small>
                </span>
                <span className="patient-status">Activo</span>
              </button>
            ))
          ) : (
            <Empty
              title="Un espacio por estrenar"
              action={
                <Button variant="secondary" busy={busy} onClick={seed}>
                  Cargar pacientes ficticios
                </Button>
              }
            >
              Crea tu primer paciente o explora con cuatro casos de ejemplo.
            </Empty>
          )}
        </section>
      </div>
      <div className="bottom-grid">
        <section className="research-card">
          <span className="research-symbol">
            <ShieldCheck size={24} />
          </span>
          <div>
            <h3>Un entorno de investigación, bajo tu control</h3>
            <p>
              {voiceMode
                ? 'Voz y protocolo guiado · Sin almacenamiento de audio · Sin resultados clínicos automáticos'
                : 'Asistente simulado · Sin audio · Sin resultados clínicos automáticos'}
            </p>
          </div>
          <span className="outline-pill">Prototipo v0.1</span>
        </section>
        <div className="quiet-note">
          <Clock3 size={20} />
          <span>
            Diseñado para acompañar
            <br />
            <strong>tu tiempo con cada persona.</strong>
          </span>
        </div>
      </div>
    </>
  );
}
