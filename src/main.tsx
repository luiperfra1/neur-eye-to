import { StrictMode, Component, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { openDetailsWhilePrinting } from './print';
import './styles.css';
import './accessibility.css';
class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? (
      <main className="loading-screen">
        <h1>No se pudo mostrar la aplicación</h1>
        <p>
          Recarga para recuperar el espacio. Si había una sesión, comprueba su estado antes de
          continuar.
        </p>
        <button className="button primary" onClick={() => window.location.reload()}>
          Recargar aplicación
        </button>
      </main>
    ) : (
      this.props.children
    );
  }
}
openDetailsWhilePrinting();
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
