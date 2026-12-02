import { useState, type FormEvent } from 'react';
import { ShieldCheck, BrainCircuit, LockKeyhole, Eye, EyeOff } from 'lucide-react';
import type { User } from '../shared/domain';
import { api } from './api';
import { Brand, Button } from './components';

export function AuthScreen({
  configured,
  onUser,
}: {
  configured: boolean;
  onUser: (user: User) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [visible, setVisible] = useState(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError('');
    const data = new FormData(event.currentTarget);
    try {
      onUser(
        await api<User>(configured ? '/auth/login' : '/auth/bootstrap', 'POST', {
          username: data.get('username'),
          password: data.get('password'),
          ...(!configured ? { name: data.get('name') } : {}),
        }),
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="auth-page">
      <section className="auth-story">
        <Brand />
        <div className="auth-orbit">
          <BrainCircuit size={100} />
        </div>
        <div>
          <p className="eyebrow">INVESTIGACIÓN CON PROPÓSITO</p>
          <h1>
            Más tiempo para
            <br />
            lo que importa.
          </h1>
          <p>
            Un espacio para acompañar, evaluar y comprender.
            <br />
            La tecnología al servicio de la terapia ocupacional.
          </p>
        </div>
        <small>NEUR-EYE · Universidad de Sevilla</small>
      </section>
      <section className="auth-form">
        <div className="auth-card">
          <span className="secure-icon">
            <LockKeyhole size={24} />
          </span>
          <p className="eyebrow">TU ESPACIO DE TRABAJO</p>
          <h1>{configured ? 'Te damos la bienvenida' : 'Prepara tu espacio'}</h1>
          <p>
            {configured
              ? 'Inicia sesión para continuar en NEUR-EYE TOS.'
              : 'Crea la cuenta local de la terapeuta para empezar.'}
          </p>
          <form onSubmit={submit}>
            {!configured ? (
              <label>
                Nombre de la terapeuta
                <input
                  name="name"
                  autoComplete="name"
                  required
                  minLength={2}
                  maxLength={70}
                  placeholder="Nombre o alias profesional"
                />
              </label>
            ) : null}
            <label>
              Usuario
              <input
                name="username"
                autoComplete="username"
                required
                minLength={3}
                maxLength={40}
                pattern="[a-zA-Z0-9._\-]+"
                placeholder="Tu usuario"
              />
            </label>
            <label>
              Contraseña
              <span className="password-field">
                <input
                  name="password"
                  type={visible ? 'text' : 'password'}
                  autoComplete={configured ? 'current-password' : 'new-password'}
                  required
                  minLength={12}
                  maxLength={128}
                  placeholder={configured ? 'Tu contraseña' : 'Al menos 12 caracteres'}
                />
                <button
                  type="button"
                  className="icon-button"
                  aria-label={visible ? 'Ocultar contraseña' : 'Mostrar contraseña'}
                  onClick={() => setVisible(!visible)}
                >
                  {visible ? <EyeOff size={19} /> : <Eye size={19} />}
                </button>
              </span>
            </label>
            {error ? (
              <p className="error-box" role="alert">
                {error}
              </p>
            ) : null}
            <Button busy={busy} type="submit">
              {configured ? 'Entrar en mi espacio' : 'Crear cuenta local'}
            </Button>
          </form>
          <p className="privacy-line">
            <ShieldCheck size={17} /> Acceso protegido · Datos en este equipo
          </p>
          <div className="research-note">
            <strong>Prototipo de investigación</strong>
            <p>
              Utiliza exclusivamente datos ficticios. El asistente es simulado y la aplicación está
              pendiente de validación clínica y de seguridad.
            </p>
          </div>
        </div>
      </section>
    </main>
  );
}
