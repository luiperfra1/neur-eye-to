import { useEffect, useRef, type ReactNode, type ButtonHTMLAttributes } from 'react';
import { ArrowUpRight, X, BrainCircuit, ChevronRight, LoaderCircle } from 'lucide-react';
import { labels, type Evaluation, type Patient } from '../shared/domain';
import { navigate, formatDate, duration, publicUrl } from './api';

export function Button({
  children,
  variant = 'primary',
  busy,
  className = '',
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger';
  busy?: boolean;
}) {
  return (
    <button
      className={`button ${variant} ${className}`}
      {...props}
      disabled={props.disabled || busy}
    >
      {busy ? <LoaderCircle size={18} className="spin" /> : null}
      {children}
    </button>
  );
}
export function Brand({ compact = false }: { compact?: boolean }) {
  return (
    <div className={`brand ${compact ? 'compact' : ''}`}>
      <img src={publicUrl('brand.png')} alt="" />
      <div>
        <strong>
          NEUR-EYE <span>TOS</span>
        </strong>
        <small>TERAPIA OCUPACIONAL</small>
      </div>
    </div>
  );
}
export function Avatar({ name, large = false }: { name: string; large?: boolean }) {
  const initials = name
    .replace('· demo', '')
    .trim()
    .split(' ')
    .map((w) => w[0])
    .slice(0, 2)
    .join('')
    .toUpperCase();
  return (
    <span
      aria-hidden="true"
      className={`avatar ${large ? 'large' : ''} tone-${name.charCodeAt(0) % 4}`}
    >
      {initials}
    </span>
  );
}
export function Badge({ status }: { status: Evaluation['status'] }) {
  return (
    <span className={`badge ${status}`}>
      <span />
      {labels[status]}
    </span>
  );
}
export function PageTitle({
  eyebrow,
  title,
  description,
  children,
}: {
  eyebrow?: string;
  title: string;
  description: string;
  children?: ReactNode;
}) {
  return (
    <div className="page-title">
      <div>
        {eyebrow ? <p className="eyebrow">{eyebrow}</p> : null}
        <h1>{title}</h1>
        <p>{description}</p>
      </div>
      <div className="page-actions">{children}</div>
    </div>
  );
}
export function Empty({
  title,
  children,
  action,
}: {
  title: string;
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="empty">
      <span className="empty-icon">
        <BrainCircuit size={30} />
      </span>
      <h3>{title}</h3>
      <p>{children}</p>
      {action}
    </div>
  );
}
export function Modal({
  title,
  children,
  close,
}: {
  title: string;
  children: ReactNode;
  close: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => {
      dialog.close();
    };
  }, []);
  return (
    <dialog
      ref={ref}
      className="modal"
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <div className="modal-heading">
        <h2>{title}</h2>
        <button className="icon-button" onClick={close} aria-label="Cerrar ventana">
          <X size={21} />
        </button>
      </div>
      {children}
    </dialog>
  );
}
export function EvaluationRows({
  evaluations,
  patients,
}: {
  evaluations: Evaluation[];
  patients: Patient[];
}) {
  return (
    <div className="evaluation-rows">
      {evaluations.map((e) => (
        <button
          className="evaluation-row"
          key={e.id}
          onClick={() =>
            navigate(
              `/${['active', 'paused', 'error'].includes(e.status) ? 'session' : 'evaluations'}/${e.id}`,
            )
          }
        >
          <Avatar name={patients.find((p) => p.id === e.patientId)?.alias ?? e.patientAlias} />
          <span className="row-main">
            <strong>{patients.find((p) => p.id === e.patientId)?.alias ?? e.patientAlias}</strong>
            <small>
              {e.scaleTitle} · {formatDate(e.startedAt, true)}
            </small>
          </span>
          <span className="row-duration">{duration(e.durationSeconds)}</span>
          <Badge status={e.status} />
          <ChevronRight size={17} />
        </button>
      ))}
    </div>
  );
}
export function PanelLink({ children, to }: { children: ReactNode; to: string }) {
  return (
    <button className="text-link" onClick={() => navigate(to)}>
      {children}
      <ArrowUpRight size={16} />
    </button>
  );
}
